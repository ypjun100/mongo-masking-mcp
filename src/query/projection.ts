import type { Document } from "mongodb";
import { isMaskedPath } from "../masking/rules.js";
import { PolicyError, assertAllowedFilter, isPlainObject } from "../policy/rules.js";
import type { Target } from "../policy/target.js";

/**
 * The stages that apply a find projection on a masked target, after the
 * masking stage, so the result matches what MongoDB's find returns for the
 * same (masked) documents. Plain inclusion, exclusion and expression
 * projections mean the same in find and in $project; $slice and $elemMatch
 * are translated.
 */
export function projectionStages(projection: Document | undefined, target: Target): Document[] {
  if (!projection || Object.keys(projection).length === 0) return [];
  const { slices, elemMatches, rest, operators, order } = splitProjection(projection);

  // MongoDB's find on a view (and on time-series collections, which are built on views)
  // refuses these operators; answer the same way.
  if (target.kind !== "collection") {
    if (operators.has("$slice")) throw nativeError(28667, "Location28667");
    if (operators.has("$elemMatch")) throw nativeError(168, "InvalidPipelineOperator");
    if (operators.has("positional")) throw nativeError(31324, "Location31324");
  }
  if (operators.has("positional")) throw new PolicyError("The positional $ projection is not available on collections with masked fields.");
  for (const [field, condition] of elemMatches) {
    // MongoDB's find refuses $elemMatch on a nested field.
    if (field.includes(".")) throw nativeError(31275, "Location31275");
    if (!isPlainObject(condition)) throw nativeError(2, "BadValue");
    assertAllowedFilter(condition, target);
  }
  if (elemMatches.size > 0 && isMaskedPath("_id", target.rules)) {
    throw new PolicyError("The $elemMatch projection is not available on collections whose _id is masked.");
  }
  assertNoPathCollision(order, slices, rest);

  const sliceStages: Document[] = [];
  if (slices.size > 0) {
    const fields: Document = {};
    for (const [path, spec] of slices) fields[path.split(".")[0]!] = sliceAtPath(path, spec, fields[path.split(".")[0]!]);
    sliceStages.push({ $set: fields });
  }
  const matches = [...elemMatches].map(([field, condition]) => ({ field, condition: condition as Document }));

  // As in find: an included field makes an inclusion projection; otherwise excluding a field
  // other than _id, or a $slice, keeps every other field; $elemMatch on its own includes only
  // its fields (with or without _id).
  const excludesOthers = Object.keys(rest).some((key) => key !== "_id");
  const mode = hasInclusion(rest)
    ? "inclusion"
    : excludesOthers || slices.size > 0
      ? "exclusion"
      : matches.length > 0
        ? "inclusion"
        : Object.keys(rest).length > 0
          ? "exclusion"
          : "none";

  if (mode === "inclusion") {
    // find computes $elemMatch results like other computed fields, in the projection's own
    // order. They are looked up first, under names the projection never mentions, so nothing
    // it includes or computes can see them. $slice runs after the projection, so computed
    // fields see the arrays before it cuts them, as in find.
    const text = JSON.stringify(projection);
    const temps = matches.map((_, index) => unusedName(`__mmcp_elemMatch${index}`, text));
    const spec: Document = {};
    for (const path of order) {
      const match = matches.findIndex((candidate) => candidate.field === path);
      spec[path] = match >= 0 ? firstMatch(temps[match]!) : slices.has(path) ? 1 : rest[path];
    }
    return [
      ...matches.map((match, index) => elemMatchLookup(target, fieldValue(match.field), match.condition, temps[index]!)),
      { $project: spec },
      ...sliceStages,
    ];
  }
  if (mode === "exclusion") {
    // Each $elemMatch result replaces its array where it stands, as in find.
    return [
      ...sliceStages,
      ...matches.map((match) => elemMatchLookup(target, fieldValue(match.field), match.condition, match.field)),
      ...(matches.length > 0 ? [{ $set: Object.fromEntries(matches.map((match) => [match.field, firstMatch(match.field)])) }] : []),
      ...(Object.keys(rest).length > 0 ? [{ $project: rest }] : []),
    ];
  }
  return [];
}

const fieldValue = (field: string) => ({ $getField: { field: { $literal: field }, input: "$$CURRENT" } });

/** A field name that does not occur anywhere in `text`. */
function unusedName(base: string, text: string): string {
  let name = base;
  while (text.includes(name)) name = `${name}_`;
  return name;
}

/**
 * Finds the first element of an array that matches `condition`, with
 * MongoDB's own query semantics: each element in turn is tested as the only
 * element of an array against { $elemMatch: condition }. The array is the
 * one this document holds after the masking stage, passed in as a variable,
 * so the condition only sees masked values and only this document's
 * elements. The collection only supplies one document to start from, which
 * is replaced by those elements before the condition runs.
 */
function elemMatchLookup(target: Target, array: unknown, condition: Document, as: string): Document {
  return {
    $lookup: {
      from: target.collection,
      let: { mmcpArray: array },
      pipeline: [
        { $limit: 1 },
        { $project: { _id: 0, element: "$$mmcpArray" } },
        { $match: { $expr: { $isArray: "$element" } } },
        { $unwind: "$element" },
        { $project: { element: ["$element"] } },
        { $match: { element: { $elemMatch: condition } } },
        { $limit: 1 },
      ],
      as,
    },
  };
}

/** The matched element as a one-element array, or no field when nothing matched. */
function firstMatch(field: string): Document {
  const lookup = { $getField: { field: { $literal: field }, input: "$$CURRENT" } };
  return { $cond: [{ $gt: [{ $size: lookup }, 0] }, { $arrayElemAt: [{ $map: { input: lookup, as: "m", in: "$$m.element" } }, 0] }, "$$REMOVE"] };
}

/**
 * Refuses paths that collide the way find's projection parser does, in the
 * order the projection lists them: a path below a field already projected
 * whole (31249), or a field projected whole after paths below it (31250).
 * For a $slice in that second case find goes on to read it as the $slice
 * expression, which fails with 28667, or 31252 once fields are excluded.
 */
function assertNoPathCollision(order: string[], slices: Map<string, SliceSpec>, rest: Document): void {
  type Node = Map<string, Node | "leaf">;
  const root: Node = new Map();
  let excluding = false;
  for (const path of order) {
    const steps = path.split(".");
    let node = root;
    steps.forEach((step, index) => {
      const child = node.get(step);
      if (index === steps.length - 1) {
        if (child !== undefined) {
          if (slices.has(path)) throw excluding ? nativeError(31252, "Location31252") : nativeError(28667, "Location28667");
          throw nativeError(31250, "Location31250");
        }
        node.set(step, "leaf");
      } else if (child === "leaf") {
        throw nativeError(31249, "Location31249");
      } else {
        const next: Node = child ?? new Map();
        node.set(step, next);
        node = next;
      }
    });
    if (path !== "_id" && (rest[path] === 0 || rest[path] === false)) excluding = true;
  }
}

/** Fields a find projection applies $elemMatch to. */
export function elemMatchFields(projection: Document | undefined): string[] {
  return projection ? [...splitProjection(projection).elemMatches.keys()] : [];
}

/** An error worded the way the server reports MongoDB errors for the same request. */
function nativeError(code: number, codeName: string): PolicyError {
  return new PolicyError(`The query failed with ${codeName} (code ${code}).`);
}

interface SplitProjection {
  /** $slice specs by dotted path. */
  slices: Map<string, SliceSpec>;
  /** $elemMatch conditions by field. */
  elemMatches: Map<string, unknown>;
  /** Everything else, flattened to dotted paths. */
  rest: Document;
  operators: Set<string>;
  /** Every projected path in the order the projection lists it. */
  order: string[];
}

type SliceSpec = { count: number } | { skip: number; limit: number };

function splitProjection(projection: Document): SplitProjection {
  const slices = new Map<string, SliceSpec>();
  const elemMatches = new Map<string, unknown>();
  const rest: Document = {};
  const operators = new Set<string>();
  const order: string[] = [];
  const visit = (node: Document, prefix: string) => {
    for (const [key, value] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (key.endsWith(".$")) {
        operators.add("positional");
        continue;
      }
      if (isPlainObject(value) && Object.keys(value).length === 1 && "$slice" in value) {
        operators.add("$slice");
        slices.set(path, parseSlice(value.$slice));
        order.push(path);
      } else if (isPlainObject(value) && Object.keys(value).length === 1 && "$elemMatch" in value) {
        operators.add("$elemMatch");
        elemMatches.set(path, value.$elemMatch);
        order.push(path);
      } else if (isPlainObject(value) && Object.keys(value).length > 0 && Object.keys(value).every((k) => !k.startsWith("$"))) {
        visit(value, path);
      } else {
        rest[path] = value;
        order.push(path);
      }
    }
  };
  visit(projection, "");
  return { slices, elemMatches, rest, operators, order };
}

function parseSlice(spec: unknown): SliceSpec {
  const integer = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
  if (integer(spec)) return { count: spec };
  if (Array.isArray(spec) && spec.length === 2 && integer(spec[0]) && integer(spec[1])) {
    // MongoDB reads [skip, limit] with a limit below 1 as the $slice expression, which then fails.
    if (spec[1] <= 0) throw nativeError(28724, "Location28724");
    return { skip: spec[0], limit: spec[1] };
  }
  throw nativeError(28667, "Location28667");
}

/** Whether a find projection (without its $slice and $elemMatch parts) includes a field. */
function hasInclusion(rest: Document): boolean {
  return Object.entries(rest).some(([key, value]) => (value !== 0 && value !== false) || (key !== "_id" && isPlainObject(value)));
}

const isType = (value: unknown, type: string) => ({ $eq: [{ $type: value }, type] });

function sliceExpr(value: unknown, spec: SliceSpec): unknown {
  const sliced = "count" in spec ? { $slice: [value, spec.count] } : { $slice: [value, spec.skip, spec.limit] };
  // find leaves values that are not arrays as they are.
  return { $cond: [{ $isArray: [value] }, sliced, value] };
}

/**
 * Applies a $slice at a dotted path the way find does: through subdocuments,
 * and through arrays of subdocuments element by element. `existing` is an
 * expression already built for the same top-level field by another slice.
 */
function sliceAtPath(path: string, spec: SliceSpec, existing: unknown): unknown {
  const [top, ...rest] = path.split(".");
  const input = existing ?? { $getField: { field: { $literal: top! }, input: "$$CURRENT" } };
  return { $cond: [isType(input, "missing"), "$$REMOVE", rewrite(input, rest, spec, 0)] };
}

function rewrite(value: unknown, rest: string[], spec: SliceSpec, depth: number): unknown {
  if (rest.length === 0) return sliceExpr(value, spec);
  const [field, ...deeper] = rest;
  const doc = `p${depth}`;
  const element = `e${depth}`;
  const inDocument = (input: unknown) => ({
    $let: {
      vars: { [doc]: input },
      in: {
        $cond: [
          isType({ $getField: { field: { $literal: field! }, input: `$$${doc}` } }, "missing"),
          `$$${doc}`,
          {
            $setField: {
              field: { $literal: field! },
              input: `$$${doc}`,
              value: rewrite({ $getField: { field: { $literal: field! }, input: `$$${doc}` } }, deeper, spec, depth + 1),
            },
          },
        ],
      },
    },
  });
  // Where an inclusion projection drops an array element that is not a document, some releases
  // leave a missing value, which find never returns; $map would turn it into null, so skip it.
  const present = { $filter: { input: value, as: element, cond: { $ne: [{ $type: `$$${element}` }, "missing"] } } };
  return {
    $switch: {
      branches: [
        { case: isType(value, "object"), then: inDocument(value) },
        {
          case: isType(value, "array"),
          then: { $map: { input: present, as: element, in: { $cond: [isType(`$$${element}`, "object"), inDocument(`$$${element}`), `$$${element}`] } } },
        },
      ],
      default: value,
    },
  };
}
