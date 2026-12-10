import { isMaskedPath, type RuleTree } from "../masking/rules.js";
import { isPlainObject } from "../policy/rules.js";

const LOGICAL = new Set(["$and", "$or", "$nor"]);
const HARMLESS = new Set(["$comment"]);

export interface FilterReferences {
  /** Top-level masked fields the filter refers to by path. */
  masked: string[];
  /**
   * True when the filter has parts whose field references are not plain
   * paths ($expr, $jsonSchema, $text and the like), so it cannot be shown to
   * stay clear of masked fields.
   */
  uncertain: boolean;
}

/** Finds which masked fields a query filter refers to. */
export function filterReferences(filter: unknown, rules: RuleTree): FilterReferences {
  const masked = new Set<string>();
  let uncertain = false;
  const visit = (node: unknown) => {
    if (!isPlainObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (LOGICAL.has(key) && Array.isArray(value)) value.forEach(visit);
      else if (HARMLESS.has(key)) continue;
      else if (key.startsWith("$")) uncertain = true;
      else if (isMaskedPath(key, rules)) masked.add(key.split(".")[0]!);
    }
  };
  visit(filter);
  return { masked: [...masked], uncertain };
}

/** Top-level masked fields among the keys of a find sort. */
export function sortReferences(sort: Record<string, unknown> | undefined, rules: RuleTree): string[] {
  return Object.keys(sort ?? {})
    .filter((key) => isMaskedPath(key, rules))
    .map((key) => key.split(".")[0]!);
}

export function hasConditions(filter: Record<string, unknown> | undefined): boolean {
  return filter !== undefined && Object.keys(filter).length > 0;
}

/**
 * Whether a find's sort can run before the masking stage. Sorting on fields
 * the masking leaves alone gives the same order either way; it is moved only
 * when no condition comes before it or the conditions stay clear of masked
 * fields, because sorting a whole collection without an index before a
 * condition on masked fields would be slow. This decides speed only: moving
 * or not, no original value is involved.
 */
export function canMoveSortFirst(
  filter: Record<string, unknown> | undefined,
  sort: Record<string, unknown> | undefined,
  rules: RuleTree,
): boolean {
  if (!sort || Object.keys(sort).length === 0) return false;
  if (sortReferences(sort, rules).length > 0) return false;
  if (Object.values(sort).some((direction) => typeof direction !== "number")) return false;
  if (!hasConditions(filter)) return true;
  const references = filterReferences(filter, rules);
  return references.masked.length === 0 && !references.uncertain;
}
