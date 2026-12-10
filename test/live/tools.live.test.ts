import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MongoClient, type Document } from "mongodb";
import { maskString, remaskDocument } from "../../src/masking/mask.js";
import { toRelaxedJson } from "../../src/output/format.js";
import { ruleTree } from "../../src/masking/rules.js";
import type { Target } from "../../src/policy/target.js";
import { maskedFindPipeline } from "../../src/query/read.js";
import { connectTools, type ToolClient } from "./client.js";
import { startMongo, type MongoContainer } from "./mongo.js";

let mongo: MongoContainer;
let driver: MongoClient;
let tools: ToolClient;

const paths = ["email", "contact.phone"];
const rules = ruleTree(paths);
const where = { connection: "local", database: "app" };

const people = Array.from({ length: 30 }, (_, i) => ({
  _id: i,
  name: `person-${String(i).padStart(2, "0")}`,
  email: `user${i}@example.com`,
  status: i % 3 === 0 ? "inactive" : "active",
  createdAt: new Date(Date.UTC(2024, 0, 1 + i)),
  contact: { phone: `010-0000-${String(1000 + i)}`, city: i % 2 ? "Seoul" : "Busan" },
  tags: ["a", `t${i % 4}`],
}));

beforeAll(async () => {
  mongo = await startMongo();
  driver = new MongoClient(mongo.uri);
  const db = driver.db("app");
  await db.collection("people").insertMany(people as Document[]);
  await db.collection("people").createIndex({ status: 1, createdAt: -1 });
  await db.collection("orders").insertMany([{ _id: 1 as never, items: [{ sku: "a" }, { sku: "b" }], total: 3 }]);
  tools = await connectTools([
    { name: "local", uri: mongo.uri, databases: { app: { collections: { people: paths, nested_values: ["contacts.phone"] }, views: {} } } },
  ]);
});

afterAll(async () => {
  await tools?.close();
  await driver?.close();
  await mongo?.stop();
});

/** What the masked find must return: the native result with the masking applied. */
async function expectedFind(filter: Document, sort: Document, skip: number, limit: number): Promise<Document[]> {
  const docs = await driver.db("app").collection("people").find(filter, { sort, skip, limit }).toArray();
  return docs.map((doc) => toRelaxedJson(remaskDocument(doc, rules)) as Document);
}

describe("find", () => {
  test("returns masked documents from a collection with rules", async () => {
    const { isError, data } = await tools.call("find", { ...where, collection: "people", filter: { _id: 1 } });
    expect(isError).toBe(false);
    expect(data.documents[0]).toMatchObject({ name: "person-01", email: maskString("user1@example.com"), contact: { phone: maskString("010-0000-1001"), city: "Seoul" } });
    expect(JSON.stringify(data)).not.toContain("user1@example.com");
  });

  test.each([
    [{}, { createdAt: -1 }, 0, 5],
    [{ status: "active" }, { createdAt: -1 }, 2, 5],
    [{ status: "active", "contact.city": "Seoul" }, { name: 1 }, 0, 7],
    [{ name: { $gte: "person-10" } }, { status: 1, _id: -1 }, 3, 4],
  ])("keeps MongoDB's result order and count for filter %j sort %j", async (filter, sort, skip, limit) => {
    const { data } = await tools.call("find", { ...where, collection: "people", filter, sort, skip, limit });
    expect(data.documents).toEqual(await expectedFind(filter, sort, skip, limit));
  });

  test("compares masked fields by their masked values and says so", async () => {
    const original = await tools.call("find", { ...where, collection: "people", filter: { email: "user1@example.com" } });
    expect(original.data.documents).toEqual([]);
    expect(original.data.notice).toMatch(/"email" is compared using masked values/);
    const maskedValue = await tools.call("find", { ...where, collection: "people", filter: { email: maskString("user1@example.com") }, limit: 50 });
    expect(maskedValue.data.documents.length).toBeGreaterThan(0);
  });

  test("a sort on a masked field orders by masked values and says so", async () => {
    const { data } = await tools.call("find", { ...where, collection: "people", sort: { "contact.phone": 1 }, limit: 3 });
    expect(data.notice).toMatch(/"contact"/);
  });

  test("returns the default page size and says more documents match", async () => {
    const { data } = await tools.call("find", { ...where, collection: "people" });
    expect(data.documents).toHaveLength(20);
    expect(data.truncated).toMatch(/more documents match/);
  });

  test("runs plain MongoDB find on a collection without rules, positional projection included", async () => {
    const { data } = await tools.call("find", { ...where, collection: "orders", filter: { "items.sku": "b" }, projection: { "items.$": 1 } });
    expect(data.documents).toEqual([{ _id: 1, items: [{ sku: "b" }] }]);
  });

  test("refuses the positional projection on a collection with rules", async () => {
    const { isError, data } = await tools.call("find", { ...where, collection: "people", filter: { tags: "a" }, projection: { "tags.$": 1 } });
    expect(isError).toBe(true);
    expect(data.error).toMatch(/positional/);
  });
});

describe("sort placement", () => {
  const target = { connection: "local", database: "app", collection: "people", kind: "collection", paths, rules, masked: true } as Target;
  const winningPlan = async (pipeline: Document[]) => JSON.stringify(await driver.db("app").collection("people").aggregate(pipeline).explain("queryPlanner"));

  test("a sort on unmasked fields after unmasked conditions uses the index", async () => {
    const plan = await winningPlan(maskedFindPipeline({ filter: { status: "active" }, sort: { createdAt: -1 } }, target, 5));
    expect(plan).toMatch(/IXSCAN/);
    expect(plan).not.toMatch(/"stage":"SORT"/);
  });

  test("a condition on a masked field keeps the sort after the masking stage", async () => {
    const pipeline = maskedFindPipeline({ filter: { email: "x" }, sort: { createdAt: -1 } }, target, 5);
    expect(Object.keys(pipeline[0]!)).toEqual(["$set"]);
  });

  test("skip and limit stay after the conditions", async () => {
    const pipeline = maskedFindPipeline({ filter: { status: "active" }, sort: { createdAt: -1 }, skip: 2 }, target, 5);
    const order = pipeline.map((stage) => Object.keys(stage)[0]);
    expect(order).toEqual(["$sort", "$set", "$match", "$skip", "$limit"]);
  });
});

describe("count and distinct", () => {
  test("count matches MongoDB and notes masked conditions", async () => {
    expect((await tools.call("count", { ...where, collection: "people", filter: { status: "active" } })).data).toEqual({ count: 20 });
    const masked = await tools.call("count", { ...where, collection: "people", filter: { email: { $regex: "^user" } } });
    expect(masked.data.count).toBe(30);
    expect(masked.data.notice).toMatch(/"email"/);
  });

  test("distinct returns masked values for masked fields and plain values for the rest", async () => {
    const cities = await tools.call("distinct", { ...where, collection: "people", field: "contact.city" });
    expect(new Set(cities.data.values)).toEqual(new Set(["Seoul", "Busan"]));
    const emails = await tools.call("distinct", { ...where, collection: "people", field: "email", limit: 100 });
    expect(emails.data.values.every((value: string) => value.includes("*"))).toBe(true);
    expect(emails.data.notice).toMatch(/"email"/);
    const tags = await tools.call("distinct", { ...where, collection: "people", field: "tags" });
    expect(new Set(tags.data.values)).toEqual(new Set(["a", "t0", "t1", "t2", "t3"]));
  });

  test("distinct follows a path through arrays and positions as MongoDB's distinct does", async () => {
    const docs: Document[] = [
      {
        _id: 1,
        rows: [{ values: [1, 2] }, { values: [2, 3] }],
        arr: [{ x: 1 }, { x: 2 }],
        nested: [[{ x: 9 }], { x: 8 }],
        leaf: [[1, 2], 3],
        scalar: "s",
        contacts: [{ phone: "010-1111-2222" }, { phone: "010-3333-4444" }],
      },
      { _id: 2, rows: { values: [4] }, arr: [{ x: 5 }], leaf: null, scalar: ["a", "b"], contacts: { phone: "010-5555-6666" } },
      { _id: 3, rows: [{ values: 7 }, "x", null], arr: { 0: { x: 6 } }, leaf: [], contacts: [] },
      { _id: 4 },
    ];
    // MongoDB's own distinct on a copy that holds the masked values gives what the tool must return.
    await driver.db("app").collection("nested_values").insertMany(docs);
    const plain = driver.db("app").collection("nested_values_plain");
    await plain.insertMany(docs.map((doc) => remaskDocument(doc, ruleTree(["contacts.phone"]))));
    const sorted = (values: unknown[]) => values.map((value) => JSON.stringify(value)).sort();

    for (const field of ["rows.values", "arr.0.x", "arr.x", "nested.x", "leaf", "leaf.0", "scalar", "contacts.phone", "contacts.0.phone", "missing.path", "arr.01.x"]) {
      const expected = (await plain.distinct(field, {})).map((value) => toRelaxedJson(value));
      const { isError, data } = await tools.call("distinct", { ...where, collection: "nested_values", field });
      expect(isError, field).toBe(false);
      expect(sorted(data.values), field).toEqual(sorted(expected));
    }
  });

  test("count runs MongoDB's count command on a collection without rules, $near included", async () => {
    const places = driver.db("app").collection("places");
    await places.insertMany([{ loc: [0, 0] }, { loc: [0, 0.5] }, { loc: [5, 5] }]);
    await places.createIndex({ loc: "2d" });
    const filter = { loc: { $near: [0, 0], $maxDistance: 1 } };
    const native = await driver.db("app").command({ count: "places", query: filter });
    expect(native.n).toBe(2);
    const { isError, data } = await tools.call("count", { ...where, collection: "places", filter });
    expect(isError).toBe(false);
    expect(data).toEqual({ count: 2 });
  });
});

describe("hints on a collection with rules", () => {
  beforeAll(async () => {
    const people = driver.db("app").collection("people");
    await people.createIndex({ email: 1 }, { name: "by_email" });
    // Holds only the document whose original email matches: a hint to it would count 1, not 30.
    await people.createIndex({ name: 1 }, { name: "one_email", partialFilterExpression: { email: "user3@example.com" } });
  });

  const refused = /a hint must be \$natural or an index whose keys and partial filter leave the masked fields out/;

  test.each([
    ["find", { hint: "by_email" }],
    ["find", { hint: { email: 1 } }],
    ["find", { hint: "one_email", filter: { name: { $gte: "" } } }],
    ["count", { hint: "one_email" }],
    ["count", { hint: { name: 1 } }],
    ["aggregate", { hint: "one_email", pipeline: [{ $count: "n" }] }],
  ])("%s refuses a hint that would read masked fields: %j", async (tool, args) => {
    const { isError, data } = await tools.call(tool, { ...where, collection: "people", ...args });
    expect(isError).toBe(true);
    expect(data.error).toMatch(refused);
  });

  test("an index on unmasked fields and $natural can still be hinted", async () => {
    const byStatus = await tools.call("find", { ...where, collection: "people", hint: { status: 1, createdAt: -1 }, limit: 3 });
    expect(byStatus.isError).toBe(false);
    expect(byStatus.data.documents).toHaveLength(3);
    const natural = await tools.call("count", { ...where, collection: "people", hint: { $natural: 1 } });
    expect(natural.data).toEqual({ count: 30 });
  });
});

describe("aggregate", () => {
  test("masks before the agent's stages see the documents", async () => {
    const { data } = await tools.call("aggregate", {
      ...where,
      collection: "people",
      pipeline: [{ $match: { _id: 2 } }, { $project: { copy: "$$ROOT", e: "$email" } }],
    });
    expect(JSON.stringify(data)).not.toContain("user2@example.com");
    expect(data.documents[0].e).toBe(maskString("user2@example.com"));
  });

  test("refuses writes and reports them as tool errors", async () => {
    const { isError, data } = await tools.call("aggregate", { ...where, collection: "people", pipeline: [{ $out: "stolen" }] });
    expect(isError).toBe(true);
    expect(data.error).toMatch(/\$out/);
    expect(await driver.db("app").listCollections({ name: "stolen" }).toArray()).toEqual([]);
  });
});

describe("errors", () => {
  test("an unknown connection lists the available ones", async () => {
    const { isError, data } = await tools.call("find", { connection: "prod", database: "app", collection: "people" });
    expect(isError).toBe(true);
    expect(data.error).toMatch(/Unknown connection "prod"\. Available connections: local/);
  });

  test("a query error shows the error name, not MongoDB's message", async () => {
    const { isError, data } = await tools.call("find", { ...where, collection: "people", filter: { name: { $bogus: 1 } } });
    expect(isError).toBe(true);
    expect(data.error).toMatch(/The query failed with BadValue \(code 2\)/);
  });

  test("unknown options are refused rather than ignored", async () => {
    const result: any = await tools.call("find", { ...where, collection: "people", min: { _id: 0 } }).catch((error: Error) => ({ isError: true, data: { error: error.message } }));
    expect(result.isError).toBe(true);
  });
});
