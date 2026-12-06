import type { CallToolResult } from "@modelcontextprotocol/server";
import { BSON, MongoError, MongoNetworkError, MongoServerError, MongoServerSelectionError, type Document } from "mongodb";
import type { Limits } from "../config/config.js";
import { ConfigError } from "../config/config.js";
import { ConnectionError } from "../connection/registry.js";
import { PolicyError } from "../policy/rules.js";
import { OpenSshError } from "../ssh/openssh.js";

/** BSON values as relaxed Extended JSON: plain numbers where safe, `$oid`, `$date` and the like elsewhere. */
export function toRelaxedJson(value: unknown): unknown {
  return BSON.EJSON.serialize(value, { relaxed: true });
}

/** How many documents to return: the requested limit, or the default, never above the configured maximum. */
export function effectiveLimit(requested: number | undefined, limits: Limits): number {
  return Math.min(requested && requested > 0 ? requested : limits.defaultLimit, limits.maxLimit);
}

/** The time limit for one operation: the requested one, never above the configured maximum. */
export function effectiveMaxTime(requested: number | undefined, limits: Limits): number {
  return Math.min(requested && requested > 0 ? requested : limits.maxTimeMS, limits.maxTimeMS);
}

export interface Fitted {
  documents: unknown[];
  /** Why fewer documents than matched are returned, when that is the case. */
  truncated?: string;
}

/**
 * Serializes documents until the response size limit. `moreMatched` says the
 * query found more documents than the count limit let through.
 */
export function fitDocuments(docs: Document[], limits: Limits, moreMatched: boolean): Fitted {
  const documents: unknown[] = [];
  // Brackets and commas of the surrounding array.
  let bytes = 2;
  for (const doc of docs) {
    const json = toRelaxedJson(doc);
    const size = Buffer.byteLength(JSON.stringify(json)) + 1;
    if (bytes + size > limits.maxResponseBytes) {
      if (documents.length === 0) {
        return {
          documents,
          truncated: `The first document is larger than the response size limit (${limits.maxResponseBytes} bytes). Use a projection to return fewer fields.`,
        };
      }
      return {
        documents,
        truncated: `Returned ${documents.length} documents to stay within the response size limit (${limits.maxResponseBytes} bytes). Use skip, limit or a projection to see the rest.`,
      };
    }
    bytes += size;
    documents.push(json);
  }
  if (moreMatched) {
    return { documents, truncated: `Returned the first ${documents.length} documents; more documents match. Use skip and limit to page through them.` };
  }
  return { documents };
}

export function success(payload: object): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

export function failure(error: unknown, limits: Limits): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: describeError(error, limits) }, null, 2) }] };
}

/**
 * The message the agent sees for a failure. The server's own errors are
 * worded to be safe; driver and server messages are never passed through,
 * because they can quote document values, hosts or internal pipeline stages.
 */
export function describeError(error: unknown, limits: Limits): string {
  if (error instanceof PolicyError || error instanceof ConnectionError || error instanceof ConfigError || error instanceof OpenSshError) {
    return error.message;
  }
  if (error instanceof MongoServerError) {
    switch (error.code) {
      case 50:
        return `The operation exceeded the time limit of ${limits.maxTimeMS} ms. Narrow the query or add an index.`;
      case 292:
        return "The operation needed more memory than MongoDB allows for one stage. Set allowDiskUse or narrow the query.";
      case 13:
        return "The MongoDB user of this connection is not authorized for this read.";
      default:
        return `The query failed with ${error.codeName ?? "a server error"}${error.code !== undefined ? ` (code ${error.code})` : ""}.`;
    }
  }
  if (error instanceof MongoServerSelectionError || error instanceof MongoNetworkError) {
    return "Lost the connection to the MongoDB server. Try again.";
  }
  if (error instanceof MongoError) return "The query failed.";
  return "The request failed.";
}
