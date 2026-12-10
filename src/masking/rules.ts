/** One step of a masking path. A leaf masks its whole value, so its children no longer matter. */
export interface RuleNode {
  leaf: boolean;
  children: Map<string, RuleNode>;
}

/** Masking paths grouped by top-level field. */
export type RuleTree = Map<string, RuleNode>;

/**
 * How many levels of arrays inside arrays the masking follows along a path.
 * An element nested deeper is masked as a whole, so structure the masking
 * does not follow can never carry an original value out.
 */
export const MAX_NESTED_ARRAYS = 3;

/**
 * Whether a field path touches masked data: it shares its top-level field
 * with a masking rule. That covers the masked path itself, its parents, its
 * children and array positions under it (for a rule on `contact.phone`:
 * `contact`, `contact.phone.x`, `contact.0.phone`), which is the unit the
 * masking stage rewrites.
 */
export function isMaskedPath(path: string, rules: RuleTree): boolean {
  const top = path.startsWith("$") ? path.slice(1).split(".")[0]! : path.split(".")[0]!;
  return rules.has(top);
}

/** Builds the path tree for a collection's masking rules, e.g. ["email", "contact.phone"]. */
export function ruleTree(paths: readonly string[]): RuleTree {
  const root: RuleNode = { leaf: false, children: new Map() };
  for (const path of paths) {
    let node = root;
    for (const segment of path.split(".")) {
      let child = node.children.get(segment);
      if (!child) {
        child = { leaf: false, children: new Map() };
        node.children.set(segment, child);
      }
      node = child;
    }
    node.leaf = true;
  }
  return root.children;
}
