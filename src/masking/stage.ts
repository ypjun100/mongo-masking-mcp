import type { Document } from "mongodb";
import { FIXED_MASK } from "./mask.js";
import { MAX_NESTED_ARRAYS, type RuleNode, type RuleTree } from "./rules.js";

type Expr = unknown;

const STARS = "*".repeat(32);
const NUMBER_TYPES = ["int", "long", "double", "decimal"];

/**
 * Builds the masking stage the server puts first in a pipeline: one `$set`
 * keyed by top-level field, so MongoDB still sees which fields each later
 * stage depends on and can run filters on other fields before it.
 *
 * Every value is type-checked before an operator touches it, so no input can
 * make the expression fail (and put a value in an error message). It mirrors
 * mask.ts exactly; the live tests compare the two.
 */
export function maskingStage(rules: RuleTree): Document | null {
  if (rules.size === 0) return null;
  const names = new VariableNames();
  const fields: Document = {};
  for (const [name, node] of rules) {
    const value = { $getField: { field: { $literal: name }, input: "$$CURRENT" } };
    fields[name] = keepMissing(value, fieldExpr(value, node, names));
  }
  return { $set: fields };
}

class VariableNames {
  #next = 0;
  fresh(): string {
    return `mmcp${this.#next++}`;
  }
}

const typeOf = (value: Expr) => ({ $type: value });
const isType = (value: Expr, type: string) => ({ $eq: [typeOf(value), type] });
const ref = (name: string) => `$$${name}`;

/** A missing field stays missing. */
function keepMissing(value: Expr, expr: Expr): Expr {
  return { $cond: [isType(value, "missing"), "$$REMOVE", expr] };
}

function fieldExpr(value: Expr, node: RuleNode, names: VariableNames): Expr {
  return node.leaf ? leafExpr(value, names) : insideExpr(value, node, 0, names);
}

function leafExpr(value: Expr, names: VariableNames): Expr {
  const element = names.fresh();
  return {
    $switch: {
      branches: [{ case: isType(value, "array"), then: { $map: { input: value, as: element, in: elementExpr(ref(element), names) } } }],
      default: elementExpr(value, names),
    },
  };
}

function elementExpr(value: Expr, names: VariableNames): Expr {
  return {
    $switch: {
      branches: [
        { case: { $in: [typeOf(value), ["null", "undefined"]] }, then: value },
        { case: isType(value, "string"), then: maskStringExpr(value, names) },
        { case: isType(value, "double"), then: maskStringExpr(doubleText(value), names) },
        { case: { $in: [typeOf(value), NUMBER_TYPES] }, then: maskStringExpr({ $toString: value }, names) },
      ],
      default: FIXED_MASK,
    },
  };
}

/** 2^53: below it every integral double is exact as a long. */
const SAFE_INTEGER = 9007199254740992;

/**
 * Text of a double. Releases before 6.0.28 and 7.0.34 write large whole
 * doubles in exponent form (4.111111111111111e+15), so whole values that fit
 * a long are written as integers, as newer releases and mask.ts do. NaN and
 * infinities fail the range check and keep $toString.
 */
function doubleText(value: Expr): Expr {
  const wholeAndSafe = {
    $and: [{ $gt: [value, -SAFE_INTEGER] }, { $lt: [value, SAFE_INTEGER] }, { $eq: [{ $trunc: [value] }, value] }],
  };
  return { $cond: [wholeAndSafe, { $toString: { $toLong: value } }, { $toString: value }] };
}

function maskStringExpr(input: Expr, names: VariableNames): Expr {
  const s = names.fresh();
  const n = names.fresh();
  const k = names.fresh();
  const keep = { $toInt: { $max: [1, { $min: [4, { $floor: { $divide: [ref(n), 4] } }] }] } };
  return {
    $let: {
      vars: { [s]: input },
      in: {
        $let: {
          vars: { [n]: { $strLenCP: ref(s) } },
          in: {
            $switch: {
              branches: [
                { case: { $eq: [ref(n), 0] }, then: ref(s) },
                { case: { $eq: [ref(n), 1] }, then: "*" },
                { case: { $eq: [ref(n), 2] }, then: { $concat: [{ $substrCP: [ref(s), 0, 1] }, "*"] } },
              ],
              default: {
                $let: {
                  vars: { [k]: keep },
                  in: {
                    $concat: [
                      { $substrCP: [ref(s), 0, ref(k)] },
                      { $substrCP: [STARS, 0, { $min: [32, { $subtract: [ref(n), { $multiply: [2, ref(k)] }] }] }] },
                      { $substrCP: [ref(s), { $subtract: [ref(n), ref(k)] }, ref(k)] },
                    ],
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

/** Follows a path that continues below this value. `nested` counts arrays entered at this step. */
function insideExpr(value: Expr, node: RuleNode, nested: number, names: VariableNames): Expr {
  return {
    $switch: {
      branches: [
        { case: isType(value, "object"), then: documentExpr(value, node, names) },
        { case: isType(value, "array"), then: arrayExpr(value, node, nested, names) },
      ],
      default: value,
    },
  };
}

/**
 * Rewrites each element of an array. As in MongoDB paths (and mask.ts), a
 * step such as "0" names both the element at that position and a field of
 * that name, so a positional rule applies to its element first and the
 * element is then followed like any other.
 */
function arrayExpr(value: Expr, node: RuleNode, nested: number, names: VariableNames): Expr {
  const element = names.fresh();
  const each = (item: Expr) => {
    const deeper = nested + 1 < MAX_NESTED_ARRAYS ? arrayExpr(item, node, nested + 1, names) : FIXED_MASK;
    return {
      $switch: {
        branches: [
          { case: isType(item, "array"), then: deeper },
          { case: isType(item, "object"), then: documentExpr(item, node, names) },
        ],
        default: item,
      },
    };
  };

  // Array positions are written in plain decimal, as mask.ts compares them ("01" is only a field name).
  const positions = [...node.children].filter(([name]) => /^(0|[1-9]\d*)$/.test(name) && Number.isSafeInteger(Number(name)));
  if (positions.length === 0) return { $map: { input: value, as: element, in: each(ref(element)) } };

  const index = names.fresh();
  const placed = names.fresh();
  const atPosition = {
    $let: {
      vars: { [element]: { $arrayElemAt: [value, ref(index)] } },
      in: {
        $switch: {
          branches: positions.map(([name, child]) => ({ case: { $eq: [ref(index), Number(name)] }, then: fieldExpr(ref(element), child, names) })),
          default: ref(element),
        },
      },
    },
  };
  return {
    $map: {
      input: { $range: [0, { $size: value }] },
      as: index,
      in: { $let: { vars: { [placed]: atPosition }, in: each(ref(placed)) } },
    },
  };
}

function documentExpr(value: Expr, node: RuleNode, names: VariableNames): Expr {
  const doc = names.fresh();
  let current: Expr = ref(doc);
  for (const [name, child] of node.children) {
    const childValue = { $getField: { field: { $literal: name }, input: ref(doc) } };
    current = {
      $setField: { field: { $literal: name }, input: current, value: keepMissing(childValue, fieldExpr(childValue, child, names)) },
    };
  }
  return { $let: { vars: { [doc]: value }, in: current } };
}
