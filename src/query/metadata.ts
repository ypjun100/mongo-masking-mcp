import type { Document, MongoClient } from "mongodb";
import type { DatabaseRules, Limits } from "../config/config.js";
import { isDocument, maskValue } from "../masking/mask.js";
import { isMaskedPath, type RuleTree } from "../masking/rules.js";
import { maskingStage } from "../masking/stage.js";
import { effectiveMaxTime } from "../output/format.js";
import { PolicyError, isPlainObject } from "../policy/rules.js";
import type { Target } from "../policy/target.js";

/**
 * Collections and registered views a connection may read, with their masked
 * fields. System collections and views that are not registered are left out,
 * since they cannot be read anyway.
 */
export async function listCollections(client: MongoClient, database: string, rules: DatabaseRules): Promise<object> {
  const infos = await client.db(database).listCollections({}, { nameOnly: false, authorizedCollections: true }).toArray();
  const collections = infos
    .filter((info) => !info.name.startsWith("system."))
    .filter((info) => info.type !== "view" || Object.hasOwn(rules.views, info.name))
    .map((info) => {
      const paths = Object.hasOwn(rules.collections, info.name)
        ? rules.collections[info.name]!
        : Object.hasOwn(rules.views, info.name)
          ? rules.views[info.name]!
          : [];
      return { name: info.name, type: info.type ?? "collection", maskedFields: paths };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { collections };
}

/** Operators whose operand describes a value's shape rather than data. */
const SHAPE_OPERATORS = new Set(["$exists", "$type"]);

/**
 * Masks the literal values a filter compares masked fields against, as found
 * in partial index filters. Only operands known to carry no data ($exists,
 * $type) stay as they are; every other operand on a masked field, and any
 * operator this function does not know, is masked.
 */
export function maskFilterLiterals(filter: unknown, rules: RuleTree): unknown {
  if (!isPlainObject(filter)) return filter;
  const out: Document = {};
  for (const [key, value] of Object.entries(filter)) {
    if (key === "$and" || key === "$or" || key === "$nor") {
      out[key] = Array.isArray(value) ? value.map((item) => maskFilterLiterals(item, rules)) : maskValue(value);
    } else if (key.startsWith("$")) {
      out[key] = maskValue(value);
    } else if (isMaskedPath(key, rules)) {
      out[key] = maskCondition(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function maskCondition(condition: unknown): unknown {
  if (!isPlainObject(condition) || !Object.keys(condition).some((key) => key.startsWith("$"))) return maskValue(condition);
  return Object.fromEntries(
    Object.entries(condition).map(([operator, value]) => [operator, SHAPE_OPERATORS.has(operator) ? value : maskValue(value)]),
  );
}

/** Index definitions, with the usage counts MongoDB keeps and without the host they come from. */
export async function listIndexes(client: MongoClient, target: Target): Promise<object> {
  if (target.kind === "view") throw new PolicyError(`"${target.collection}" is a view and has no indexes.`);
  const collection = client.db(target.database).collection(target.collection);
  const specs = await collection.listIndexes().toArray();
  const usage = new Map<string, unknown>();
  try {
    for (const stats of await collection.aggregate([{ $indexStats: {} }]).toArray()) usage.set(String(stats.name), stats.accesses);
  } catch {
    // Usage counts need a privilege this user may not have; the definitions are enough.
  }
  const indexes = specs.map((spec) => {
    const { v: _version, ns: _namespace, ...definition } = spec;
    if (definition.partialFilterExpression !== undefined) {
      definition.partialFilterExpression = maskFilterLiterals(definition.partialFilterExpression, target.rules);
    }
    return { ...definition, ...(usage.has(String(spec.name)) ? { accesses: usage.get(String(spec.name)) } : {}) };
  });
  return { indexes };
}

const STORAGE_FIELDS = ["size", "count", "avgObjSize", "storageSize", "totalIndexSize", "totalSize", "nindexes", "indexSizes", "capped", "max", "maxSize"];

/** Size and count figures for a collection, summed over shards, without hosts or storage engine internals. */
export async function collectionStats(client: MongoClient, target: Target, limits: Limits): Promise<object> {
  if (target.kind === "view") throw new PolicyError(`Statistics are not available for the view "${target.collection}".`);
  const rows = await client
    .db(target.database)
    .collection(target.collection)
    .aggregate([{ $collStats: { storageStats: {} } }], { maxTimeMS: limits.maxTimeMS })
    .toArray();
  const stats: Document = {};
  for (const row of rows) {
    const storage = (row.storageStats ?? {}) as Document;
    for (const field of STORAGE_FIELDS) {
      const value = storage[field];
      if (value === undefined) continue;
      if (typeof value === "number" && typeof stats[field] === "number" && field !== "avgObjSize" && field !== "nindexes") stats[field] += value;
      else stats[field] ??= value;
    }
  }
  return { collection: target.collection, type: target.kind, ...stats };
}

const DATABASE_FIELDS = ["collections", "views", "objects", "avgObjSize", "dataSize", "storageSize", "indexes", "indexSize", "totalSize"];

/** Database size figures, without per-shard entries (keyed by host) or file system figures. */
export async function databaseStats(client: MongoClient, database: string, limits: Limits): Promise<object> {
  const stats = await client.db(database).command({ dbStats: 1, maxTimeMS: limits.maxTimeMS });
  return { database, ...Object.fromEntries(DATABASE_FIELDS.filter((field) => stats[field] !== undefined).map((field) => [field, stats[field]])) };
}

/**
 * Field paths and value types from a random sample, taken after masking.
 * The sample comes first so MongoDB can draw it with a random cursor; it has
 * no condition from the agent, and the masking stage runs before anything
 * leaves the database.
 */
export async function schemaSummary(client: MongoClient, target: Target, sampleSize: number, limits: Limits): Promise<object> {
  const mask = maskingStage(target.rules);
  const docs = await client
    .db(target.database)
    .collection(target.collection)
    .aggregate([{ $sample: { size: sampleSize } }, ...(mask ? [mask] : [])], { maxTimeMS: effectiveMaxTime(undefined, limits) })
    .toArray();

  const fields = new Map<string, { count: number; types: Record<string, number> }>();
  const record = (path: string, value: unknown) => {
    const entry = fields.get(path) ?? { count: 0, types: {} };
    const type = typeName(value);
    entry.count += 1;
    entry.types[type] = (entry.types[type] ?? 0) + 1;
    fields.set(path, entry);
    if (isDocument(value)) for (const [key, item] of Object.entries(value)) record(`${path}.${key}`, item);
    if (Array.isArray(value)) for (const item of value) if (isDocument(item)) for (const [key, inner] of Object.entries(item)) record(`${path}.${key}`, inner);
  };
  for (const doc of docs) for (const [key, value] of Object.entries(doc)) record(key, value);

  return {
    collection: target.collection,
    sampled: docs.length,
    maskedFields: target.paths,
    fields: [...fields]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, entry]) => ({ path, seenIn: entry.count, types: entry.types, ...(isMaskedPath(path, target.rules) ? { masked: true } : {}) })),
  };
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (value instanceof Date) return "date";
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return Number.isInteger(value) ? "int" : "double";
    case "boolean":
      return "bool";
    case "bigint":
      return "long";
  }
  if (isDocument(value)) return "object";
  const bsonType = (value as { _bsontype?: string })._bsontype;
  return bsonType ? bsonType.charAt(0).toLowerCase() + bsonType.slice(1) : "unknown";
}
