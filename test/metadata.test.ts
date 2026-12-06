import { describe, expect, test } from "vitest";
import { maskString } from "../src/masking/mask.js";
import { ruleTree } from "../src/masking/rules.js";
import { maskFilterLiterals } from "../src/query/metadata.js";

const rules = ruleTree(["email", "contact.phone"]);

describe("partial index filters", () => {
  test("mask the values compared against masked fields", () => {
    expect(maskFilterLiterals({ email: "admin@example.com", status: "vip" }, rules)).toEqual({
      email: maskString("admin@example.com"),
      status: "vip",
    });
    expect(maskFilterLiterals({ "contact.phone": { $in: ["010-1234-5678"] }, age: { $gt: 18 } }, rules)).toEqual({
      "contact.phone": { $in: [maskString("010-1234-5678")] },
      age: { $gt: 18 },
    });
  });

  test("leave operators that carry no data alone", () => {
    expect(maskFilterLiterals({ email: { $exists: true, $type: "string" } }, rules)).toEqual({ email: { $exists: true, $type: "string" } });
  });

  test("follow logical operators", () => {
    expect(maskFilterLiterals({ $or: [{ email: "a@b.c" }, { name: "x" }] }, rules)).toEqual({ $or: [{ email: maskString("a@b.c") }, { name: "x" }] });
  });
});
