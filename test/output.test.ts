import { describe, expect, test } from "vitest";
import { Binary, Decimal128, Long, MongoServerError, ObjectId } from "mongodb";
import { ConnectionError } from "../src/connection/registry.js";
import { describeError, effectiveLimit, effectiveMaxTime, failure, fitDocuments, success, toRelaxedJson } from "../src/output/format.js";
import { PolicyError } from "../src/policy/rules.js";

const limits = { defaultLimit: 20, maxLimit: 100, maxResponseBytes: 1_000, maxTimeMS: 30_000 };

describe("relaxed Extended JSON", () => {
  test("keeps BSON types readable", () => {
    const value = toRelaxedJson({
      id: new ObjectId("0123456789abcdef01234567"),
      when: new Date("2024-01-02T03:04:05Z"),
      count: Long.fromNumber(42),
      price: Decimal128.fromString("9.99"),
      blob: new Binary(Buffer.from("hi")),
      n: 1.5,
    });
    expect(value).toEqual({
      id: { $oid: "0123456789abcdef01234567" },
      when: { $date: "2024-01-02T03:04:05Z" },
      count: 42,
      price: { $numberDecimal: "9.99" },
      blob: { $binary: { base64: "aGk=", subType: "00" } },
      n: 1.5,
    });
  });
});

describe("limits", () => {
  test("uses the default count, the requested one, and never more than the maximum", () => {
    expect(effectiveLimit(undefined, limits)).toBe(20);
    expect(effectiveLimit(0, limits)).toBe(20);
    expect(effectiveLimit(5, limits)).toBe(5);
    expect(effectiveLimit(500, limits)).toBe(100);
  });

  test("caps the time limit at the configured maximum", () => {
    expect(effectiveMaxTime(undefined, limits)).toBe(30_000);
    expect(effectiveMaxTime(1_000, limits)).toBe(1_000);
    expect(effectiveMaxTime(600_000, limits)).toBe(30_000);
  });
});

describe("fitting documents into a response", () => {
  test("returns everything that fits", () => {
    expect(fitDocuments([{ a: 1 }, { a: 2 }], limits, false)).toEqual({ documents: [{ a: 1 }, { a: 2 }] });
  });

  test("says when more documents matched than the limit returns", () => {
    const result = fitDocuments([{ a: 1 }, { a: 2 }], limits, true);
    expect(result.truncated).toMatch(/more documents match/i);
  });

  test("stops converting once the documents alone pass the byte limit", () => {
    const docs = Array.from({ length: 50 }, (_, i) => ({ i, filler: "x".repeat(100) }));
    const result = fitDocuments(docs, limits, true);
    expect(result.documents.length).toBeLessThan(50);
    expect(result.truncated).toBeUndefined();
  });
});

describe("the response size limit", () => {
  const text = (result: ReturnType<typeof success>) => (result.content[0] as { text: string }).text;

  test("holds for the final text, indentation, notes and multi-byte characters included", () => {
    const docs = Array.from({ length: 40 }, (_, i) => ({ i, name: "윤준영".repeat(5), filler: "x".repeat(20) }));
    const result = success({ ...fitDocuments(docs, limits, false), notice: "The masked field \"email\" is compared using masked values." }, limits);
    expect(Buffer.byteLength(text(result), "utf8")).toBeLessThanOrEqual(1_000);
    const data = JSON.parse(text(result));
    expect(data.documents.length).toBeGreaterThan(0);
    expect(data.documents.length).toBeLessThan(40);
    expect(data.truncated).toBe(`Returned ${data.documents.length} documents to stay within the response size limit (1000 bytes). Use skip, limit or a projection to see the rest.`);
    expect(data.notice).toMatch(/masked values/);
  });

  test("explains when even one document is too large", () => {
    const data = JSON.parse(text(success(fitDocuments([{ filler: "x".repeat(5_000) }], limits, false), limits)));
    expect(data).toEqual({ documents: [], truncated: "The first document is larger than the response size limit (1000 bytes). Use a projection to return fewer fields." });
  });

  test("trims the lists of other tools too", () => {
    const fields = Array.from({ length: 30 }, (_, i) => ({ path: `field${i}`, seenIn: 50, types: { string: 50 } }));
    const result = success({ collection: "people", sampled: 50, fields }, limits);
    expect(Buffer.byteLength(text(result), "utf8")).toBeLessThanOrEqual(1_000);
    expect(JSON.parse(text(result)).truncated).toMatch(/^Returned \d+ fields to stay within the response size limit/);
  });

  test("fails a result without a list that is still too large", () => {
    const result = success({ note: "x".repeat(2_000) }, limits);
    expect(result.isError).toBe(true);
    expect(JSON.parse(text(result))).toEqual({ error: "The result is larger than the response size limit (1000 bytes)." });
  });
});

describe("tool results", () => {
  test("success is JSON text", () => {
    const result = success({ count: 3 }, limits);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({ count: 3 });
  });

  test("failure is an isError result with the vetted message", () => {
    const result = failure(new PolicyError("The $out stage is not allowed."), limits);
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({ error: "The $out stage is not allowed." });
  });
});

describe("error messages", () => {
  test("pass the server's own vetted errors through", () => {
    expect(describeError(new PolicyError("refused"), limits)).toBe("refused");
    expect(describeError(new ConnectionError('Could not reach the MongoDB server for connection "prod".'), limits)).toMatch(/"prod"/);
  });

  test("never pass a driver message through, since it can carry values or hosts", () => {
    const error = new MongoServerError({ message: "Failed to parse number 'hong.gildong@example.com' at db.internal:27017", code: 241, codeName: "ConversionFailure" });
    const message = describeError(error, limits);
    expect(message).not.toContain("hong.gildong");
    expect(message).not.toContain("db.internal");
    expect(message).toMatch(/ConversionFailure/);
  });

  test("explain time and memory limits", () => {
    expect(describeError(new MongoServerError({ message: "x", code: 50, codeName: "MaxTimeMSExpired" }), limits)).toMatch(/30000 ms/);
    expect(describeError(new MongoServerError({ message: "x", code: 292, codeName: "QueryExceededMemoryLimitNoDiskUseAllowed" }), limits)).toMatch(/memory/);
  });

  test("hide anything unexpected", () => {
    expect(describeError(new Error("secret detail at 10.0.0.1"), limits)).toBe("The request failed.");
  });
});
