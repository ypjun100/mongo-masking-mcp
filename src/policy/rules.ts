/** A request the server refuses. The message is written for the agent and holds no data values. */
export class PolicyError extends Error {
  override name = "PolicyError";
}

export interface TargetPolicy {
  /** Whether the collection or view being read has masking rules. */
  masked: boolean;
}

/** Stages that only read. Anything else (writes, server metadata, change streams) is refused. */
const READ_STAGES = new Set([
  "$match",
  "$project",
  "$addFields",
  "$set",
  "$unset",
  "$sort",
  "$skip",
  "$limit",
  "$group",
  "$bucket",
  "$bucketAuto",
  "$count",
  "$facet",
  "$lookup",
  "$unionWith",
  "$graphLookup",
  "$unwind",
  "$replaceRoot",
  "$replaceWith",
  "$sample",
  "$sortByCount",
  "$densify",
  "$fill",
  "$setWindowFields",
  "$redact",
  "$geoNear",
  "$search",
  "$searchMeta",
  "$vectorSearch",
]);

/**
 * Stages MongoDB only accepts first. On a target with masking rules the
 * masking stage must come first, so these are only for targets without rules.
 */
export const FIRST_STAGE_ONLY = new Set(["$geoNear", "$search", "$searchMeta", "$vectorSearch"]);

/** Query operators that need special indexes and cannot run after the masking stage. */
const SPECIAL_QUERY_OPERATORS = new Set(["$text", "$near", "$nearSphere"]);

const SERVER_SIDE_JS = new Set(["$where", "$function", "$accumulator"]);

/** Documented `$meta` keywords, allowed only on targets without masking rules. */
const META_KEYWORDS = new Set([
  "textScore",
  "indexKey",
  "searchScore",
  "searchHighlights",
  "searchScoreDetails",
  "vectorSearchScore",
  "searchSequenceToken",
  "geoNearDistance",
  "geoNearPoint",
]);

const MASKED = "collections with masked fields";

export function assertCollectionName(name: string): void {
  if (name.length === 0 || name.includes("\0") || name.includes("$")) {
    throw new PolicyError(`"${name}" is not a valid collection name.`);
  }
  if (name.startsWith("system.")) {
    throw new PolicyError(`System collections such as "${name}" cannot be read.`);
  }
}

/** Checks a find, count or distinct filter. */
export function assertAllowedFilter(filter: unknown, target: TargetPolicy): void {
  assertNoServerSideJs(filter);
  assertMeta(filter, target);
  if (target.masked) assertNoSpecialQueryOperators(filter);
}

/** Checks a pipeline's stages and the operators inside them. */
export function assertAllowedPipeline(pipeline: unknown, target: TargetPolicy): void {
  if (!Array.isArray(pipeline)) throw new PolicyError("The pipeline must be an array of stages.");
  pipeline.forEach((stage, index) => {
    const name = stageName(stage);
    if (!READ_STAGES.has(name)) {
      throw new PolicyError(`The ${name} stage is not allowed. This server only reads documents.`);
    }
    if (FIRST_STAGE_ONLY.has(name)) {
      if (target.masked) throw new PolicyError(`${name} is not available on ${MASKED}.`);
      if (index !== 0) throw new PolicyError(`${name} must be the first stage of the pipeline.`);
    }
    const spec = (stage as Record<string, unknown>)[name];
    if (name === "$match" && target.masked) assertNoSpecialQueryOperators(spec);
    if (name === "$facet" && isPlainObject(spec)) {
      for (const sub of Object.values(spec)) assertAllowedPipeline(sub, target);
    }
  });
  assertNoServerSideJs(pipeline);
  assertMeta(pipeline, target);
}

/** The name of a stage, which must be an object with exactly one `$` key. */
export function stageName(stage: unknown): string {
  if (!isPlainObject(stage)) throw new PolicyError("Each pipeline stage must be an object.");
  const keys = Object.keys(stage);
  if (keys.length !== 1 || !keys[0]!.startsWith("$")) {
    throw new PolicyError("Each pipeline stage must have exactly one field naming the stage, such as $match.");
  }
  return keys[0]!;
}

function assertNoServerSideJs(value: unknown): void {
  walk(value, (key) => {
    if (SERVER_SIDE_JS.has(key)) {
      throw new PolicyError("Server-side JavaScript ($where, $function, $accumulator) is not allowed.");
    }
  });
}

function assertMeta(value: unknown, target: TargetPolicy): void {
  walk(value, (key, item) => {
    if (key !== "$meta") return;
    if (target.masked) throw new PolicyError(`$meta is not available on ${MASKED}.`);
    if (typeof item !== "string" || !META_KEYWORDS.has(item)) {
      throw new PolicyError(`$meta ${JSON.stringify(item)} is not supported.`);
    }
  });
}

function assertNoSpecialQueryOperators(value: unknown): void {
  walk(value, (key) => {
    if (SPECIAL_QUERY_OPERATORS.has(key)) throw new PolicyError(`The ${key} operator is not available on ${MASKED}.`);
  });
}

/** Visits every key of every object in a JSON-like value. */
export function walk(value: unknown, visit: (key: string, item: unknown) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      visit(key, item);
      walk(item, visit);
    }
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
