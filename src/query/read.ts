import type { CollationOptions, Collection, Document, Hint, MongoClient } from "mongodb";
import type { Limits } from "../config/config.js";
import { remaskDocument } from "../masking/mask.js";
import { isMaskedPath, type RuleTree } from "../masking/rules.js";
import { maskingStage } from "../masking/stage.js";
import { effectiveLimit, effectiveMaxTime, fitDocuments } from "../output/format.js";
import { PolicyError, assertAllowedExpression, assertAllowedFilter, isPlainObject } from "../policy/rules.js";
import type { Target } from "../policy/target.js";
import { canMoveSortFirst, filterReferences, hasConditions, sortReferences } from "./analysis.js";
import { preparePipeline, type ResolveTarget } from "./pipeline.js";
import { elemMatchFields, projectionStages } from "./projection.js";

export interface FindCommand {
  filter?: Document;
  projection?: Document;
  sort?: Document;
  skip?: number;
  limit?: number;
  collation?: CollationOptions;
  hint?: Hint;
  maxTimeMS?: number;
  allowDiskUse?: boolean;
  let?: Document;
}

export interface CountCommand {
  filter?: Document;
  skip?: number;
  limit?: number;
  collation?: CollationOptions;
  hint?: Hint;
  maxTimeMS?: number;
}

export interface DistinctCommand {
  field: string;
  filter?: Document;
  limit?: number;
  collation?: CollationOptions;
  maxTimeMS?: number;
}

export interface AggregateCommand {
  pipeline: Document[];
  limit?: number;
  collation?: CollationOptions;
  hint?: Hint;
  maxTimeMS?: number;
  allowDiskUse?: boolean;
  let?: Document;
}

/** Says which masked fields a find, count or distinct compared, so the agent does not misread empty results. */
function maskedNotice(fields: string[]): { notice?: string } {
  const unique = [...new Set(fields)];
  if (unique.length === 0) return {};
  return {
    notice: `The masked field${unique.length > 1 ? "s" : ""} ${unique.map((f) => `"${f}"`).join(", ")} ${unique.length > 1 ? "are" : "is"} compared using masked values, not the original values.`,
  };
}

const optional = <K extends string, V>(key: K, value: V | undefined) => (value === undefined ? {} : ({ [key]: value } as Record<K, V>));

/**
 * On a masked target a hint may only name an index that never looks at the
 * original values of masked fields. A scan of an index on them returns
 * documents in the order of those values, and a partial filter on them leaves
 * documents out by those values; either would tell the agent something about
 * them. $natural reads in storage order and is always allowed. The indexes a
 * view reads belong to the collections behind it, so a masked view accepts
 * $natural only.
 */
async function assertSafeHint(collection: Collection, target: Target, hint: Hint | undefined): Promise<void> {
  if (hint === undefined || !target.masked) return;
  if (isPlainObject(hint) && Object.keys(hint).length === 1 && "$natural" in hint) return;
  const refuse = (): never => {
    throw new PolicyError("On a collection with masked fields, a hint must be $natural or an index whose keys and partial filter leave the masked fields out.");
  };
  if (target.kind === "view") refuse();
  if (isPlainObject(hint) && touchesMasked(Object.keys(hint), target.rules)) refuse();

  const hinted = (await collection.listIndexes().toArray()).filter((spec) =>
    typeof hint === "string" ? spec.name === hint : JSON.stringify(Object.entries(spec.key)) === JSON.stringify(Object.entries(hint)),
  );
  for (const spec of hinted) {
    // A text index lists its fields under weights; "$**" covers every field.
    const fields = "_fts" in spec.key ? Object.keys(spec.weights ?? {}) : Object.keys(spec.key);
    const filter = spec.partialFilterExpression === undefined ? undefined : filterReferences(spec.partialFilterExpression, target.rules);
    if (touchesMasked(fields, target.rules) || (filter && (filter.masked.length > 0 || filter.uncertain))) refuse();
  }
}

function touchesMasked(fields: string[], rules: RuleTree): boolean {
  return fields.some((field) => field === "$**" || isMaskedPath(field, rules));
}

/**
 * The pipeline a find on a masked target runs. The masking stage comes first
 * unless the sort can safely run before it; conditions are left where they
 * are, and MongoDB itself moves those that do not involve masked fields
 * ahead of the masking stage. Skip and limit follow the sort only when no
 * condition stands between them.
 */
export function maskedFindPipeline(command: FindCommand, target: Target, limit: number): Document[] {
  const mask = maskingStage(target.rules);
  const conditions = hasConditions(command.filter) ? [{ $match: command.filter }] : [];
  const sort = command.sort && Object.keys(command.sort).length > 0 ? [{ $sort: command.sort }] : [];
  const page = [...(command.skip ? [{ $skip: command.skip }] : []), { $limit: limit + 1 }];
  const projection = projectionStages(command.projection, target);
  const masking = mask ? [mask] : [];

  if (canMoveSortFirst(command.filter, command.sort, target.rules)) {
    return conditions.length === 0
      ? [...sort, ...page, ...masking, ...projection]
      : [...sort, ...masking, ...conditions, ...page, ...projection];
  }
  return [...masking, ...conditions, ...sort, ...page, ...projection];
}

export async function find(client: MongoClient, limits: Limits, target: Target, command: FindCommand): Promise<object> {
  assertAllowedFilter(command.filter, target);
  assertAllowedExpression(command.projection, target);
  assertAllowedExpression(command.sort, target);
  assertAllowedExpression(command.let, target);
  const limit = effectiveLimit(command.limit, limits);
  const collection = client.db(target.database).collection(target.collection);
  await assertSafeHint(collection, target, command.hint);
  const options = {
    maxTimeMS: effectiveMaxTime(command.maxTimeMS, limits),
    ...optional("collation", command.collation),
    ...optional("hint", command.hint),
    ...optional("allowDiskUse", command.allowDiskUse),
    ...optional("let", command.let),
  };

  let docs: Document[];
  if (target.masked) {
    docs = await collection.aggregate(maskedFindPipeline(command, target, limit), options).toArray();
  } else {
    // Without masking rules the projection, positional and array operators included, runs as MongoDB defines it.
    docs = await collection
      .find(command.filter ?? {}, {
        ...options,
        ...optional("projection", command.projection),
        ...optional("sort", command.sort),
        ...optional("skip", command.skip),
        limit: limit + 1,
      })
      .toArray();
  }

  const moreMatched = docs.length > limit;
  const kept = docs.slice(0, limit).map((doc) => (target.masked ? remaskDocument(doc, target.rules) : doc));
  const references = target.masked
    ? [
        ...filterReferences(command.filter, target.rules).masked,
        ...sortReferences(command.sort, target.rules),
        // An $elemMatch condition compares fields under the projected one.
        ...sortReferences(Object.fromEntries(elemMatchFields(command.projection).map((field) => [field, 1])), target.rules),
      ]
    : [];
  return { ...fitDocuments(kept, limits, moreMatched), ...maskedNotice(references) };
}

export async function count(client: MongoClient, limits: Limits, target: Target, command: CountCommand): Promise<object> {
  assertAllowedFilter(command.filter, target);
  const collection = client.db(target.database).collection(target.collection);
  await assertSafeHint(collection, target, command.hint);
  const options = { maxTimeMS: effectiveMaxTime(command.maxTimeMS, limits), ...optional("collation", command.collation), ...optional("hint", command.hint) };

  if (!target.masked) {
    // MongoDB's own count command, so a filter such as $near works as it does for any client.
    const result = await client.db(target.database).command(
      {
        count: target.collection,
        ...(hasConditions(command.filter) ? { query: command.filter } : {}),
        ...optional("skip", command.skip),
        ...optional("limit", command.limit),
        ...options,
      },
      { readPreference: collection.readPreference },
    );
    return { count: result.n };
  }
  const pipeline: Document[] = [
    maskingStage(target.rules)!,
    ...(hasConditions(command.filter) ? [{ $match: command.filter }] : []),
    ...(command.skip ? [{ $skip: command.skip }] : []),
    ...(command.limit ? [{ $limit: command.limit }] : []),
    { $count: "count" },
  ];
  const [row] = await collection.aggregate(pipeline, options).toArray();
  return { count: row?.count ?? 0, ...maskedNotice(filterReferences(command.filter, target.rules).masked) };
}

export async function distinct(client: MongoClient, limits: Limits, target: Target, command: DistinctCommand): Promise<object> {
  assertDistinctField(command.field);
  assertAllowedFilter(command.filter, target);
  const collection = client.db(target.database).collection(target.collection);
  const options = { maxTimeMS: effectiveMaxTime(command.maxTimeMS, limits), ...optional("collation", command.collation) };
  const limit = effectiveLimit(command.limit, limits);

  let values: unknown[];
  if (!target.masked) {
    values = await collection.distinct(command.field, command.filter ?? {}, options);
  } else {
    const pipeline: Document[] = [
      maskingStage(target.rules)!,
      ...(hasConditions(command.filter) ? [{ $match: command.filter }] : []),
      { $project: { _id: 0, values: distinctValuesExpr(command.field) } },
      { $unwind: "$values" },
      { $group: { _id: null, values: { $addToSet: "$values" } } },
    ];
    const [row] = await collection.aggregate(pipeline, options).toArray();
    values = remaskValues((row?.values as unknown[] | undefined) ?? [], command.field, target);
  }

  const fitted = fitDocuments(values.slice(0, limit) as Document[], limits, values.length > limit);
  const masked = target.masked
    ? [...filterReferences(command.filter, target.rules).masked, ...sortReferences({ [command.field]: 1 }, target.rules)]
    : [];
  return { values: fitted.documents, ...optional("truncated", fitted.truncated?.replace(/documents/g, "values")), ...maskedNotice(masked) };
}

export async function aggregate(
  client: MongoClient,
  limits: Limits,
  target: Target,
  command: AggregateCommand,
  resolve: ResolveTarget,
): Promise<object> {
  assertAllowedExpression(command.let, target);
  const prepared = await preparePipeline(command.pipeline, target, resolve);
  const limit = effectiveLimit(command.limit, limits);
  const mask = maskingStage(target.rules);
  const collection = client.db(target.database).collection(target.collection);
  await assertSafeHint(collection, target, command.hint);
  const docs = await collection
    .aggregate([...(mask ? [mask] : []), ...prepared, { $limit: limit + 1 }], {
      maxTimeMS: effectiveMaxTime(command.maxTimeMS, limits),
      ...optional("collation", command.collation),
      ...optional("hint", command.hint),
      ...optional("allowDiskUse", command.allowDiskUse),
      ...optional("let", command.let),
    })
    .toArray();
  const kept = docs.slice(0, limit).map((doc) => (target.masked ? remaskDocument(doc, target.rules) : doc));
  return fitDocuments(kept, limits, docs.length > limit);
}

function assertDistinctField(field: string): void {
  if (!field || field.startsWith("$") || field.split(".").some((segment) => segment.length === 0)) {
    throw new PolicyError(`"${field}" is not a valid field path for distinct.`);
  }
}

const isType = (value: unknown, type: string) => ({ $eq: [{ $type: value }, type] });

/**
 * The values MongoDB's distinct takes from one document along `path`, as an
 * array: an array met along the path is followed through its subdocuments,
 * unless the next step is a number, which picks that position; an array at
 * the end of the path gives each of its elements.
 */
function distinctValuesExpr(path: string): unknown {
  const steps = path.split(".");
  let next = 0;
  const fresh = () => `dv${next++}`;
  const allDigits = (step: string | undefined) => step !== undefined && /^\d+$/.test(step);

  // `container` is a document, or an array when the step is a position in it.
  const along = (container: unknown, at: number, inArray: boolean): unknown => {
    const step = steps[at]!;
    // Array elements are named in plain decimal, so "01" names none of them.
    const position = /^(0|[1-9]\d{0,8})$/.test(step) ? Number(step) : undefined;
    const value = inArray
      ? position === undefined
        ? "$$REMOVE"
        : { $arrayElemAt: [container, position] }
      : { $getField: { field: { $literal: step }, input: container } };
    const v = fresh();
    const ref = `$$${v}`;
    const body =
      at === steps.length - 1
        ? { $switch: { branches: [{ case: isType(ref, "missing"), then: [] }, { case: isType(ref, "array"), then: ref }], default: [ref] } }
        : {
            $switch: {
              branches: [
                { case: isType(ref, "object"), then: along(ref, at + 1, false) },
                { case: isType(ref, "array"), then: allDigits(steps[at + 1]) ? along(ref, at + 1, true) : eachDocument(ref, at + 1) },
              ],
              default: [],
            },
          };
    return { $let: { vars: { [v]: value }, in: body } };
  };
  const eachDocument = (array: string, at: number): unknown => {
    const element = fresh();
    const ref = `$$${element}`;
    return {
      $reduce: {
        input: array,
        initialValue: [],
        in: { $concatArrays: ["$$value", { $let: { vars: { [element]: "$$this" }, in: { $cond: [isType(ref, "object"), along(ref, at, false), []] } } }] },
      },
    };
  };
  return along("$$ROOT", 0, false);
}

/**
 * Distinct values of a masked target, masked again where the field's
 * documents hold them. A numeric step after the first can be a field name or
 * an array position, so a value is masked as both would place it.
 */
function remaskValues(values: unknown[], field: string, target: Target): unknown[] {
  const steps = field.split(".");
  const placements = [steps, steps.filter((step, index) => index === 0 || !/^\d+$/.test(step))];
  return values.map((value) => placements.reduce((current, path) => remaskAt(current, path, target.rules), value));
}

function remaskAt(value: unknown, path: string[], rules: RuleTree): unknown {
  const doc = path.reduceRight<unknown>((inner, step) => ({ [step]: inner }), value) as Document;
  return path.reduce<unknown>((node, step) => (node as Document)?.[step], remaskDocument(doc, rules));
}
