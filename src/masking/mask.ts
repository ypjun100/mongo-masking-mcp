import { MAX_NESTED_ARRAYS, type RuleNode, type RuleTree } from "./rules.js";

/** Stand-in for values that cannot be partly shown: dates, ids, booleans, binaries, subdocuments. */
export const FIXED_MASK = "****";

const MAX_KEPT = 4;
const MAX_STARS = 32;

/**
 * Keeps a few characters at each end and replaces the middle with `*`.
 *
 * With n code points: one character is fully hidden, two keep the first, and
 * longer values keep floor(n/4) characters at each end (at least 1, at most 4)
 * with at most 32 stars between them. Applying it again changes nothing.
 * The database-side expression in stage.ts must stay identical to this.
 */
export function maskString(value: string): string {
  const chars = Array.from(value);
  const n = chars.length;
  if (n === 0) return value;
  if (n === 1) return "*";
  if (n === 2) return `${chars[0]}*`;
  const keep = Math.max(1, Math.min(MAX_KEPT, Math.floor(n / 4)));
  const stars = Math.min(MAX_STARS, n - 2 * keep);
  return `${chars.slice(0, keep).join("")}${"*".repeat(stars)}${chars.slice(n - keep).join("")}`;
}

/** Masks a value at the end of a masking path. */
export function maskValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskElement);
  return maskElement(value);
}

function maskElement(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return maskString(value);
  const digits = numberText(value);
  if (digits !== undefined) return maskString(digits);
  return FIXED_MASK;
}

function numberText(value: unknown): string | undefined {
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  const type = bsonType(value);
  if (type === "Long" || type === "Int32" || type === "Double" || type === "Decimal128") return String(value);
  return undefined;
}

function bsonType(value: unknown): string | undefined {
  return typeof value === "object" && value !== null && "_bsontype" in value ? String(value._bsontype) : undefined;
}

/** A plain document as the driver returns it, as opposed to a BSON value such as an ObjectId or a Date. */
export function isDocument(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && bsonType(value) === undefined;
}

/**
 * Applies the masking rules to a result document right before it is returned.
 * The database already masked these paths; this is the second layer.
 */
export function remaskDocument(doc: Record<string, unknown>, rules: RuleTree): Record<string, unknown> {
  return rewriteDocument(doc, rules);
}

function rewriteDocument(doc: Record<string, unknown>, children: Map<string, RuleNode>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...doc };
  for (const [name, node] of children) {
    if (!Object.hasOwn(doc, name)) continue;
    out[name] = rewriteField(doc[name], node);
  }
  return out;
}

function rewriteField(value: unknown, node: RuleNode): unknown {
  if (node.leaf) return maskValue(value);
  return rewriteInside(value, node, 0);
}

/**
 * Follows a path that continues below this value. `nested` counts arrays
 * entered at this step. As in MongoDB paths, a step such as "0" names both
 * the element at that position of an array and a field of that name.
 */
function rewriteInside(value: unknown, node: RuleNode, nested: number): unknown {
  if (isDocument(value)) return rewriteDocument(value, node.children);
  if (Array.isArray(value)) {
    return value.map((element, index) => {
      const position = node.children.get(String(index));
      const placed = position ? rewriteField(element, position) : element;
      if (Array.isArray(placed)) return nested + 1 < MAX_NESTED_ARRAYS ? rewriteInside(placed, node, nested + 1) : FIXED_MASK;
      return isDocument(placed) ? rewriteDocument(placed, node.children) : placed;
    });
  }
  return value;
}
