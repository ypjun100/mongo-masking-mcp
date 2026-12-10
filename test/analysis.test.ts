import { describe, expect, test } from "vitest";
import { ruleTree } from "../src/masking/rules.js";
import { canMoveSortFirst, filterReferences, sortReferences } from "../src/query/analysis.js";

const rules = ruleTree(["email", "contact.phone"]);

describe("filter references", () => {
  test("finds masked fields by path, inside logical operators too", () => {
    expect(filterReferences({ email: "x", name: "y" }, rules)).toEqual({ masked: ["email"], uncertain: false });
    expect(filterReferences({ $or: [{ "contact.city": "Seoul" }, { age: { $gt: 3 } }] }, rules)).toEqual({ masked: ["contact"], uncertain: false });
    expect(filterReferences({ $and: [{ name: "a" }, { $nor: [{ "contact.phone": { $exists: true } }] }] }, rules).masked).toEqual(["contact"]);
  });

  test("calls expressions and schema checks uncertain", () => {
    expect(filterReferences({ $expr: { $eq: ["$name", "a"] } }, rules).uncertain).toBe(true);
    expect(filterReferences({ $jsonSchema: {} }, rules).uncertain).toBe(true);
    expect(filterReferences({ name: "a", $comment: "why" }, rules)).toEqual({ masked: [], uncertain: false });
  });
});

describe("sort references", () => {
  test("lists masked top-level fields among sort keys", () => {
    expect(sortReferences({ "contact.zip": 1, name: -1 }, rules)).toEqual(["contact"]);
    expect(sortReferences(undefined, rules)).toEqual([]);
  });
});

describe("moving the sort before the masking stage", () => {
  test("moves a sort on unmasked fields when nothing comes before it", () => {
    expect(canMoveSortFirst(undefined, { createdAt: -1 }, rules)).toBe(true);
    expect(canMoveSortFirst({}, { createdAt: -1 }, rules)).toBe(true);
  });

  test("moves it past conditions that stay clear of masked fields", () => {
    expect(canMoveSortFirst({ status: "active" }, { createdAt: -1 }, rules)).toBe(true);
  });

  test("keeps it after conditions on masked fields or conditions it cannot read", () => {
    expect(canMoveSortFirst({ email: "x" }, { createdAt: -1 }, rules)).toBe(false);
    expect(canMoveSortFirst({ $expr: { $gt: ["$a", 1] } }, { createdAt: -1 }, rules)).toBe(false);
  });

  test("never moves a sort on a field that shares its top-level field with a rule", () => {
    expect(canMoveSortFirst(undefined, { email: 1 }, rules)).toBe(false);
    expect(canMoveSortFirst(undefined, { "contact.city": 1 }, rules)).toBe(false);
  });

  test("never moves a $meta sort", () => {
    expect(canMoveSortFirst(undefined, { score: { $meta: "textScore" } }, rules)).toBe(false);
  });
});
