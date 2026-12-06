import { Decimal128, Long, ObjectId } from "mongodb";
import { describe, expect, test } from "vitest";
import { maskString, maskValue, remaskDocument } from "../src/masking/mask.js";
import { ruleTree } from "../src/masking/rules.js";

describe("masking a string", () => {
  test.each([
    ["", ""],
    ["a", "*"],
    ["김구", "김*"],
    ["윤준영", "윤*영"],
    ["1234", "1**4"],
    ["12345678", "12****78"],
    ["010-1234-5678", "010*******678"],
    ["hong.gildong@example.com", "hong****************.com"],
  ])("%j → %j", (input, expected) => {
    expect(maskString(input)).toBe(expected);
  });

  test("counts characters, not UTF-16 code units", () => {
    expect(maskString("😀😀😀😀😀😀😀😀")).toBe("😀😀****😀😀");
  });

  test("keeps at most four characters at each end and at most 32 stars", () => {
    const masked = maskString("x".repeat(200));
    expect(masked).toBe(`xxxx${"*".repeat(32)}xxxx`);
  });

  test("always hides at least one character", () => {
    for (let n = 1; n <= 60; n++) {
      const value = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".slice(0, n);
      expect(maskString(value)).toContain("*");
    }
  });

  test("gives the same result when applied again", () => {
    for (const value of ["a", "김구", "윤준영", "12345678", "x".repeat(200), "hong.gildong@example.com"]) {
      expect(maskString(maskString(value))).toBe(maskString(value));
    }
  });
});

describe("masking a value", () => {
  test("numbers become masked strings", () => {
    expect(maskValue(12345678)).toBe("12****78");
    expect(maskValue(7)).toBe("*");
    expect(maskValue(Long.fromString("9007199254740993"))).toBe(maskString("9007199254740993"));
    expect(maskValue(Decimal128.fromString("1234.5678"))).toBe(maskString("1234.5678"));
  });

  test("other types become ****", () => {
    for (const value of [true, new Date(0), new ObjectId(), { nested: "doc" }]) {
      expect(maskValue(value)).toBe("****");
    }
  });

  test("null and empty strings stay as they are", () => {
    expect(maskValue(null)).toBeNull();
    expect(maskValue("")).toBe("");
  });

  test("arrays are masked element by element, and arrays inside arrays become ****", () => {
    expect(maskValue(["윤준영", 12345678, null, { a: 1 }, ["x"]])).toEqual(["윤*영", "12****78", null, "****", "****"]);
  });
});

describe("re-masking a document", () => {
  test("masks configured paths through subdocuments and arrays and leaves the rest alone", () => {
    const doc = {
      _id: 1,
      name: "윤준영",
      email: "hong.gildong@example.com",
      contact: { phone: "010-1234-5678", city: "Seoul" },
      orders: [{ card: "1234567812345678", total: 10 }, { card: "8765432187654321", total: 20 }, "not-a-doc"],
    };
    const result = remaskDocument(doc, ruleTree(["email", "contact.phone", "orders.card"]));
    expect(result).toEqual({
      _id: 1,
      name: "윤준영",
      email: "hong****************.com",
      contact: { phone: "010*******678", city: "Seoul" },
      orders: [{ card: "1234********5678", total: 10 }, { card: "8765********4321", total: 20 }, "not-a-doc"],
    });
  });

  test("does not create missing fields", () => {
    expect(remaskDocument({ _id: 1, contact: { city: "Seoul" } }, ruleTree(["email", "contact.phone"]))).toEqual({
      _id: 1,
      contact: { city: "Seoul" },
    });
  });

  test("a rule on a parent masks the whole parent", () => {
    expect(remaskDocument({ contact: { phone: "010-1234-5678" } }, ruleTree(["contact", "contact.phone"]))).toEqual({ contact: "****" });
  });

  test("walks arrays nested inside arrays in the middle of a path", () => {
    const doc = { groups: [[{ phone: "010-1234-5678" }], [[{ phone: "010-9999-8888" }]]] };
    expect(remaskDocument(doc, ruleTree(["groups.phone"]))).toEqual({
      groups: [[{ phone: "010*******678" }], [[{ phone: "010*******888" }]]],
    });
  });

  test("masks a whole element when arrays nest deeper than it follows", () => {
    const deep = { groups: [[[[[{ phone: "010-1234-5678" }]]]]] };
    const masked = remaskDocument(deep, ruleTree(["groups.phone"]));
    expect(JSON.stringify(masked)).not.toContain("1234");
  });

  test("a numeric step names an array position and a field of that name, as in MongoDB paths", () => {
    const rules = ruleTree(["phones.0", "orders.1.card", "grid.0.1"]);
    expect(
      remaskDocument(
        {
          phones: ["010-1111-2222", "010-3333-4444", { 0: "010-5555-6666" }],
          orders: [{ card: "1111222233334444" }, { card: "5555666677778888", total: 3 }],
          grid: [["a1", "secret"], ["b1", "b2"]],
        },
        rules,
      ),
    ).toEqual({
      phones: [maskString("010-1111-2222"), "010-3333-4444", { 0: maskString("010-5555-6666") }],
      orders: [{ card: "1111222233334444" }, { card: maskString("5555666677778888"), total: 3 }],
      grid: [["a1", maskString("secret")], ["b1", "b2"]],
    });
    expect(remaskDocument({ phones: { 0: "010-1111-2222", 1: "kept" } }, rules)).toEqual({ phones: { 0: maskString("010-1111-2222"), 1: "kept" } });
  });

  test("a step with a leading zero is only a field name", () => {
    expect(remaskDocument({ phones: ["010-1111-2222", "x"] }, ruleTree(["phones.01"]))).toEqual({ phones: ["010-1111-2222", "x"] });
  });

  test("does not change its input", () => {
    const doc = { email: "hong.gildong@example.com" };
    remaskDocument(doc, ruleTree(["email"]));
    expect(doc.email).toBe("hong.gildong@example.com");
  });
});
