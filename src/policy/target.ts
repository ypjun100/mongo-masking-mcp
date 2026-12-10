import type { ConnectionRegistry } from "../connection/registry.js";
import { ruleTree, type RuleTree } from "../masking/rules.js";
import { PolicyError, assertCollectionName } from "./rules.js";

export type TargetKind = "collection" | "view" | "timeseries";

/** What a request reads, worked out from the server config and the database at request time. */
export interface Target {
  connection: string;
  database: string;
  collection: string;
  kind: TargetKind;
  /** Configured masking paths; empty for collections without rules and views approved with nothing to mask. */
  paths: string[];
  rules: RuleTree;
  masked: boolean;
}

const KNOWN_KINDS = new Set<string>(["collection", "view", "timeseries"]);

/**
 * Resolves a collection or view for one request. The kind is looked up every
 * time rather than cached, so a view created after startup is still caught
 * as an unregistered view instead of being read like a plain collection.
 */
export async function resolveTarget(
  registry: ConnectionRegistry,
  connection: string,
  database: string,
  collection: string,
): Promise<Target> {
  assertCollectionName(collection);
  const { rules } = registry.database(connection, database);
  const client = await registry.client(connection);
  const [info] = await client
    .db(database)
    .listCollections({ name: collection }, { nameOnly: false, authorizedCollections: true })
    .toArray();

  // A name that does not exist reads like an empty collection, as in MongoDB.
  const kind = (info?.type as string | undefined) ?? "collection";
  if (!KNOWN_KINDS.has(kind)) {
    throw new PolicyError(`"${collection}" is a ${kind}, which this server cannot read.`);
  }
  if (kind === "view" && !Object.hasOwn(rules.views, collection)) {
    throw new PolicyError(`The view "${collection}" is not registered for reading on connection "${connection}".`);
  }

  const paths = Object.hasOwn(rules.collections, collection)
    ? rules.collections[collection]!
    : Object.hasOwn(rules.views, collection)
      ? rules.views[collection]!
      : [];
  return {
    connection,
    database,
    collection,
    kind: kind as TargetKind,
    paths,
    rules: ruleTree(paths),
    masked: paths.length > 0,
  };
}
