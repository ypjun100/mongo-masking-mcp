import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { BSON, type CollationOptions, type Document } from "mongodb";
import { z } from "zod";
import type { Limits } from "../config/config.js";
import type { ConnectionRegistry } from "../connection/registry.js";
import { failure, success } from "../output/format.js";
import { PolicyError } from "../policy/rules.js";
import { resolveTarget, type Target } from "../policy/target.js";
import { collectionStats, databaseStats, listCollections, listIndexes, schemaSummary } from "../query/metadata.js";
import { aggregate, count, distinct, find } from "../query/read.js";

export interface ServerDependencies {
  registry: ConnectionRegistry;
  limits: Limits;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const json = z.record(z.string(), z.unknown());
const where = {
  connection: z.string().describe("Connection name from list_connections."),
  database: z.string().describe("Database name."),
  collection: z.string().describe("Collection or registered view name."),
};
const maxTimeMS = z.number().int().positive().optional().describe("Time limit in milliseconds, capped by the server.");
const collation = z.object({ locale: z.string() }).catchall(z.unknown()).optional().describe("Collation document, as in MongoDB.");
const hint = z.union([z.string(), json]).optional().describe("Index name or key pattern to use.");

/** Agents send JSON; `{ "$oid": … }`, `{ "$date": … }` and the like become BSON values. */
function bson<T>(value: T | undefined, what: string): T | undefined {
  if (value === undefined) return undefined;
  try {
    return convertTypeWrappers(value) as T;
  } catch {
    throw new PolicyError(`The ${what} is not valid Extended JSON.`);
  }
}

/**
 * Extended JSON wrappers that stand for one BSON value. The legacy
 * `{ $regex, $options }` form is left out on purpose: in a query it is the
 * $regex operator, and turning it into a regular expression value changes
 * what some queries mean (inside $elemMatch, for one).
 */
const TYPE_WRAPPERS = [
  ["$oid"],
  ["$date"],
  ["$numberInt"],
  ["$numberLong"],
  ["$numberDouble"],
  ["$numberDecimal"],
  ["$binary"],
  ["$binary", "$type"],
  ["$uuid"],
  ["$timestamp"],
  ["$regularExpression"],
  ["$minKey"],
  ["$maxKey"],
  ["$symbol"],
  ["$code"],
  ["$code", "$scope"],
  ["$dbPointer"],
  ["$undefined"],
].map((keys) => keys.join(","));

function convertTypeWrappers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(convertTypeWrappers);
  if (typeof value !== "object" || value === null) return value;
  const keys = Object.keys(value).sort();
  if (TYPE_WRAPPERS.includes(keys.join(","))) return BSON.EJSON.deserialize(value as Document, { relaxed: true });
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, convertTypeWrappers(item)]));
}

/** Exposes the read tools over MCP. */
export function createServer({ registry, limits }: ServerDependencies): McpServer {
  const server = new McpServer({ name: "mongo-masking-mcp", version: "0.1.0" });
  const masked = "Fields with masking rules come back masked, and conditions or sorts on them compare the masked values.";
  const paging = `Returns up to ${limits.defaultLimit} results by default and at most ${limits.maxLimit} per call.`;

  const handle =
    <A extends { connection: string; database: string; collection: string }>(run: (target: Target, args: A) => Promise<object>) =>
    async (args: A): Promise<CallToolResult> => {
      try {
        const target = await resolveTarget(registry, args.connection, args.database, args.collection);
        return success(await run(target, args));
      } catch (error) {
        return failure(error, limits);
      }
    };

  server.registerTool(
    "find",
    {
      title: "Find documents",
      description: `Finds documents in a collection or registered view, like MongoDB's find. ${masked} ${paging} Use skip and limit to page.`,
      annotations: READ_ONLY,
      inputSchema: z.strictObject({
        ...where,
        filter: json.optional().describe("Query filter, as in MongoDB."),
        projection: json.optional().describe("Projection, as in MongoDB."),
        sort: json.optional().describe("Sort specification, as in MongoDB."),
        skip: z.number().int().min(0).optional(),
        limit: z.number().int().min(0).optional(),
        collation,
        hint,
        maxTimeMS,
        allowDiskUse: z.boolean().optional(),
        let: json.optional().describe("Variables for $expr in the filter."),
      }),
    },
    handle(async (target, args) =>
      find(await registry.client(target.connection), limits, target, {
        ...withDefined({
          filter: bson(args.filter, "filter"),
          projection: bson(args.projection, "projection"),
          sort: bson(args.sort, "sort"),
          skip: args.skip,
          limit: args.limit,
          collation: args.collation as CollationOptions | undefined,
          hint: args.hint,
          maxTimeMS: args.maxTimeMS,
          allowDiskUse: args.allowDiskUse,
          let: bson(args.let, "let"),
        }),
      }),
    ),
  );

  server.registerTool(
    "count",
    {
      title: "Count documents",
      description: `Counts the documents that match a filter in a collection or registered view. ${masked}`,
      annotations: READ_ONLY,
      inputSchema: z.strictObject({
        ...where,
        filter: json.optional().describe("Query filter, as in MongoDB."),
        skip: z.number().int().min(0).optional(),
        limit: z.number().int().min(0).optional(),
        collation,
        hint,
        maxTimeMS,
      }),
    },
    handle(async (target, args) =>
      count(await registry.client(target.connection), limits, target, {
        ...withDefined({ filter: bson(args.filter, "filter"), skip: args.skip, limit: args.limit, collation: args.collation as CollationOptions | undefined, hint: args.hint, maxTimeMS: args.maxTimeMS }),
      }),
    ),
  );

  server.registerTool(
    "distinct",
    {
      title: "Distinct values",
      description: `Lists the distinct values of a field in a collection or registered view. ${masked} ${paging}`,
      annotations: READ_ONLY,
      inputSchema: z.strictObject({
        ...where,
        field: z.string().describe("Field path, e.g. address.city."),
        filter: json.optional().describe("Query filter, as in MongoDB."),
        limit: z.number().int().min(0).optional(),
        collation,
        maxTimeMS,
      }),
    },
    handle(async (target, args) =>
      distinct(await registry.client(target.connection), limits, target, {
        field: args.field,
        ...withDefined({ filter: bson(args.filter, "filter"), limit: args.limit, collation: args.collation as CollationOptions | undefined, maxTimeMS: args.maxTimeMS }),
      }),
    ),
  );

  server.registerTool(
    "aggregate",
    {
      title: "Run an aggregation pipeline",
      description:
        "Runs an aggregation pipeline on a collection or registered view. Only stages that read are allowed. " +
        "Fields with masking rules are already masked when your pipeline sees them, including documents read with $lookup or $unionWith. " +
        paging,
      annotations: READ_ONLY,
      inputSchema: z.strictObject({
        ...where,
        pipeline: z.array(json).describe("Aggregation stages, as in MongoDB."),
        limit: z.number().int().min(0).optional().describe("How many result documents to return."),
        collation,
        hint,
        maxTimeMS,
        allowDiskUse: z.boolean().optional(),
        let: json.optional().describe("Variables available in the pipeline."),
      }),
    },
    handle(async (target, args) =>
      aggregate(
        await registry.client(target.connection),
        limits,
        target,
        {
          pipeline: args.pipeline.map((stage) => bson(stage, "pipeline")!),
          ...withDefined({ limit: args.limit, collation: args.collation as CollationOptions | undefined, hint: args.hint, maxTimeMS: args.maxTimeMS, allowDiskUse: args.allowDiskUse, let: bson(args.let, "let") }),
        },
        (name) => resolveTarget(registry, target.connection, target.database, name),
      ),
    ),
  );

  const respond = async (run: () => Promise<object>): Promise<CallToolResult> => {
    try {
      return success(await run());
    } catch (error) {
      return failure(error, limits);
    }
  };
  const connectionArg = { connection: z.string().describe("Connection name from list_connections.") };

  server.registerTool(
    "list_connections",
    {
      title: "List connections",
      description: "Lists the configured connections by name, with the databases each one may read.",
      annotations: READ_ONLY,
      inputSchema: z.strictObject({}),
    },
    async () =>
      respond(async () => ({
        connections: registry.names().map((name) => ({ name, databases: Object.keys(registry.get(name).databases) })),
      })),
  );

  server.registerTool(
    "list_databases",
    {
      title: "List databases",
      description: "Lists the databases a connection may read.",
      annotations: READ_ONLY,
      inputSchema: z.strictObject(connectionArg),
    },
    async (args) => respond(async () => ({ databases: Object.keys(registry.get(args.connection).databases) })),
  );

  server.registerTool(
    "list_collections",
    {
      title: "List collections",
      description: "Lists the collections and registered views of a database, with the fields that come back masked in each.",
      annotations: READ_ONLY,
      inputSchema: z.strictObject({ ...connectionArg, database: where.database }),
    },
    async (args) =>
      respond(async () => {
        const { rules } = registry.database(args.connection, args.database);
        return listCollections(await registry.client(args.connection), args.database, rules);
      }),
  );

  server.registerTool(
    "list_indexes",
    {
      title: "List indexes",
      description: "Lists the indexes of a collection with their usage counts. Values compared against masked fields in partial index filters come back masked.",
      annotations: READ_ONLY,
      inputSchema: z.strictObject(where),
    },
    handle(async (target) => listIndexes(await registry.client(target.connection), target)),
  );

  server.registerTool(
    "collection_stats",
    {
      title: "Collection statistics",
      description: "Shows the document count and storage sizes of a collection.",
      annotations: READ_ONLY,
      inputSchema: z.strictObject(where),
    },
    handle(async (target) => collectionStats(await registry.client(target.connection), target, limits)),
  );

  server.registerTool(
    "db_stats",
    {
      title: "Database statistics",
      description: "Shows the collection count, document count and storage sizes of a database.",
      annotations: READ_ONLY,
      inputSchema: z.strictObject({ ...connectionArg, database: where.database }),
    },
    async (args) =>
      respond(async () => {
        registry.database(args.connection, args.database);
        return databaseStats(await registry.client(args.connection), args.database, limits);
      }),
  );

  server.registerTool(
    "schema",
    {
      title: "Summarize fields",
      description:
        "Summarizes the field paths and value types of a collection or registered view from a random sample. " +
        "Masked fields are marked; their types are those of the masked values.",
      annotations: READ_ONLY,
      inputSchema: z.strictObject({ ...where, sampleSize: z.number().int().min(1).max(1000).optional().describe("Documents to sample (default 50).") }),
    },
    handle(async (target, args) => schemaSummary(await registry.client(target.connection), target, args.sampleSize ?? 50, limits)),
  );

  return server;
}

/** Drops undefined entries so optional settings are simply absent. */
function withDefined<T extends Record<string, unknown>>(values: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
}
