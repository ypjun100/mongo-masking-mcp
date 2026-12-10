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
 * Converts documents for a response. `moreMatched` says the query found more
 * documents than the count limit let through. Conversion stops once the
 * documents alone pass the response size limit, since the final text is
 * never smaller; success() then trims the list to what fits.
 */
export function fitDocuments(docs: Document[], limits: Limits, moreMatched: boolean): Fitted {
  const documents: unknown[] = [];
  // Brackets and commas of the surrounding array.
  let bytes = 2;
  for (const doc of docs) {
    const json = toRelaxedJson(doc);
    documents.push(json);
    bytes += Buffer.byteLength(JSON.stringify(json)) + 1;
    if (bytes > limits.maxResponseBytes) return { documents };
  }
  if (moreMatched) {
    return { documents, truncated: `Returned the first ${documents.length} documents; more documents match. Use skip and limit to page through them.` };
  }
  return { documents };
}

/** The list a tool result may carry, with the words a truncation note uses for its entries. */
const LISTS: Record<string, { one: string; many: string; advice: string }> = {
  documents: { one: "document", many: "documents", advice: " Use skip, limit or a projection to see the rest." },
  values: { one: "value", many: "values", advice: " Use a filter to narrow them down." },
  collections: { one: "collection", many: "collections", advice: "" },
  indexes: { one: "index", many: "indexes", advice: "" },
  fields: { one: "field", many: "fields", advice: "" },
};

const render = (payload: object) => JSON.stringify(payload, null, 2);
const byteSize = (text: string) => Buffer.byteLength(text, "utf8");

/**
 * A successful result, held to the response size limit as the agent receives
 * it: the final text in UTF-8, notes included. A result over the limit keeps
 * as many entries of its list as fit and says why the rest are missing.
 */
export function success(payload: object, limits: Limits): CallToolResult {
  const max = limits.maxResponseBytes;
  const full = render(payload);
  if (byteSize(full) <= max) return { content: [{ type: "text", text: full }] };

  const found = Object.entries(payload).find(([key, value]) => Object.hasOwn(LISTS, key) && Array.isArray(value));
  if (found) {
    const [key, list] = found as [string, unknown[]];
    const words = LISTS[key]!;
    const attempt = (count: number) =>
      render({
        ...payload,
        [key]: list.slice(0, count),
        truncated:
          count === 0
            ? `The first ${words.one} is larger than the response size limit (${max} bytes).${key === "documents" ? " Use a projection to return fewer fields." : ""}`
            : `Returned ${count} ${count === 1 ? words.one : words.many} to stay within the response size limit (${max} bytes).${words.advice}`,
      });
    // The largest count that fits; the text grows with every entry kept.
    let [low, high] = [0, list.length - 1];
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (byteSize(attempt(middle)) <= max) low = middle;
      else high = middle - 1;
    }
    const text = attempt(low);
    if (byteSize(text) <= max) return { content: [{ type: "text", text }] };
  }
  return { isError: true, content: [{ type: "text", text: render({ error: `The result is larger than the response size limit (${max} bytes).` }) }] };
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
