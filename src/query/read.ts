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
    const total = await collection.countDocuments(command.filter ?? {}, { ...options, ...optional("skip", command.skip), ...optional("limit", command.limit) });
    return { count: total };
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
      { $project: { _id: 0, value: `$${command.field}` } },
      { $unwind: { path: "$value", preserveNullAndEmptyArrays: true } },
      { $group: { _id: null, values: { $addToSet: "$value" } } },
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

/** Distinct values of a masked target, masked again the way the field's documents would be. */
function remaskValues(values: unknown[], field: string, target: Target): unknown[] {
  return values.map((value) => {
    const doc = field.split(".").reduceRight<unknown>((inner, segment) => ({ [segment]: inner }), value) as Document;
    const masked = remaskDocument(doc, target.rules);
    return field.split(".").reduce<unknown>((node, segment) => (node as Document)?.[segment], masked);
  });
}
