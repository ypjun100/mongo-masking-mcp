import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Decimal128, Double, Int32, Long, MongoClient, ObjectId, type Document } from "mongodb";
import { remaskDocument } from "../../src/masking/mask.js";
import { ruleTree } from "../../src/masking/rules.js";
import { maskingStage } from "../../src/masking/stage.js";
import { docker } from "./docker.js";
import { startMongo, type MongoContainer } from "./mongo.js";

let mongo: MongoContainer;
let client: MongoClient;

const rules = ruleTree([
  "s",
  "n",
  "other",
  "list",
  "contact.phone",
  "contact.email",
  "orders.card",
  "groups.phone",
  "whole",
  "whole.inner",
]);

function strings(): string[] {
  const out: string[] = [];
  for (let n = 0; n <= 40; n++) out.push("abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH".slice(0, n));
  out.push("윤준영", "김구", "김", "😀😀😀😀😀😀😀😀", "010-1234-5678", "hong.gildong@example.com", "x".repeat(300));
  return out;
}

const documents: Document[] = [
  ...strings().map((s, i) => ({ _id: `s${i}`, s })),
  { _id: "int", n: new Int32(12345678) },
  { _id: "small-int", n: new Int32(7) },
  { _id: "long", n: Long.fromString("9007199254740993") },
  { _id: "double", n: new Double(1234.5) },
  { _id: "decimal", n: Decimal128.fromString("1234.5678") },
  { _id: "whole-double", n: new Double(4111111111111111) },
  { _id: "negative-whole-double", n: new Double(-123456789) },
  { _id: "fraction", n: new Double(0.1) },
  { _id: "huge-double", n: new Double(1e21) },
  { _id: "nan", n: new Double(Number.NaN) },
  { _id: "infinity", n: new Double(Number.POSITIVE_INFINITY) },
  { _id: "others", other: [true, new Date(0), new ObjectId("0123456789abcdef01234567"), null, { a: 1 }] },
  { _id: "bool", other: false },
  { _id: "date", other: new Date(0) },
  { _id: "null", s: null },
  { _id: "missing", unrelated: 1 },
  { _id: "list", list: ["윤준영", 12345678, null, { a: 1 }, ["nested"], "", "a"] },
  { _id: "contact", contact: { city: "Seoul", phone: "010-1234-5678", email: "hong.gildong@example.com", zip: "04524" } },
  { _id: "contact-partial", contact: { city: "Busan" } },
  { _id: "contact-scalar", contact: "not a document" },
  { _id: "contact-array", contact: [{ phone: "010-1111-2222" }, "x", { email: "a@b.c" }] },
  { _id: "orders", orders: [{ card: "1234567812345678", total: 10 }, { total: 5 }, { card: 4111111111111111 }] },
  { _id: "groups", groups: [[{ phone: "010-1234-5678" }], [[{ phone: "010-9999-8888" }]], [[[[{ phone: "010-7777-6666" }]]]]] },
  { _id: "whole", whole: { inner: "secret-value", other: "also hidden" } },
];

beforeAll(async () => {
  mongo = await startMongo();
  client = new MongoClient(mongo.uri);
  await client.db("app").collection("people").insertMany(documents);
});

afterAll(async () => {
  await client?.close();
  await mongo?.stop();
});

async function masked(pipelineAfter: Document[] = []): Promise<Document[]> {
  return client
    .db("app")
    .collection("people")
    .aggregate([maskingStage(rules)!, ...pipelineAfter, { $sort: { _id: 1 } }])
    .toArray();
}

describe("database masking stage", () => {
  test("matches the masking applied before results are returned, document by document", async () => {
    const fromDb = await masked();
    const expected = documents.map((doc) => remaskDocument(doc, rules));
    const byId = new Map(expected.map((doc) => [String(doc._id), doc]));
    expect(fromDb).toHaveLength(documents.length);
    for (const doc of fromDb) {
      const want = byId.get(String(doc._id));
      expect(JSON.stringify(doc), String(doc._id)).toBe(JSON.stringify(normalize(want!)));
    }
  });

  test("never lets an original value through", async () => {
    const text = JSON.stringify(await masked());
    for (const secret of ["010-1234-5678", "hong.gildong@example.com", "1234567812345678", "4111111111111111", "secret-value", "also hidden", "12345678"]) {
      expect(text).not.toContain(secret);
    }
  });

  test("gives the same result when the stage runs twice", async () => {
    expect(await masked([maskingStage(rules)!])).toEqual(await masked());
  });

  test("results stay the same when masked again before they are returned", async () => {
    for (const doc of await masked()) expect(remaskDocument(doc, rules)).toEqual(doc);
  });

  test("keeps field order", async () => {
    const [contact] = await client
      .db("app")
      .collection("people")
      .aggregate([{ $match: { _id: "contact" } }, maskingStage(rules)!])
      .toArray();
    expect(Object.keys(contact!)).toEqual(["_id", "contact"]);
    expect(Object.keys(contact!.contact)).toEqual(["city", "phone", "email", "zip"]);
  });

  test("lets filters on other fields run before it and use an index", async () => {
    const people = client.db("app").collection("people");
    await people.createIndex({ unrelated: 1 });
    const explain = await people.aggregate([maskingStage(rules)!, { $match: { unrelated: 1 } }]).explain("queryPlanner");
    expect(JSON.stringify(explain)).toMatch(/IXSCAN/);
  });
});

describe("numeric steps in masking paths", () => {
  const positional = ruleTree(["phones.0", "orders.1.card", "grid.0.1", "deep.0.0.0"]);
  const docs: Document[] = [
    { _id: 1, phones: ["010-1111-2222", "010-3333-4444", { 0: "010-5555-6666" }] },
    { _id: 2, phones: { 0: "010-7777-8888", 1: "kept" } },
    { _id: 3, orders: [{ card: "1111222233334444" }, { card: "5555666677778888", total: 3 }, { card: "9999000011112222" }] },
    { _id: 4, grid: [["a1", "grid-secret"], ["b1", "b2"]], deep: [[["deep-secret", "x"]]] },
    { _id: 5, phones: [], orders: "not an array", grid: [[]] },
  ];

  test("mask the element at that position and a field of that name, in the database as before returning", async () => {
    const collection = client.db("app").collection("positions");
    await collection.insertMany(docs);
    const fromDb = await collection.aggregate([maskingStage(positional)!, { $sort: { _id: 1 } }]).toArray();
    expect(normalize(fromDb)).toEqual(normalize(docs.map((doc) => remaskDocument(doc, positional))));

    const text = JSON.stringify(fromDb);
    for (const secret of ["010-1111-2222", "010-5555-6666", "010-7777-8888", "5555666677778888", "grid-secret", "deep-secret"]) {
      expect(text).not.toContain(secret);
    }
    // Other positions stay as they are.
    for (const kept of ["010-3333-4444", "1111222233334444", "9999000011112222", "b2"]) expect(text).toContain(kept);
  });
});

describe("documents with duplicate field names", () => {
  test("cannot leak an original value through whole-document copies", async () => {
    // Drivers refuse to build such documents; mongoimport writes them as given.
    const json = '[{"_id":"dup","s":"first-secret-value","s":"second-secret-value"}]';
    await docker(["exec", mongo.container.id, "sh", "-c", `echo '${json}' | mongoimport --quiet --db app --collection dups --jsonArray`]);
    const dups = client.db("app").collection("dups");
    const [stored] = await dups.aggregate([{ $project: { _id: 0, keys: { $map: { input: { $objectToArray: "$$ROOT" }, in: "$$this.k" } } } }]).toArray();
    expect(stored!.keys, "the test document really holds the field twice").toEqual(["_id", "s", "s"]);
    const stage = maskingStage(ruleTree(["s"]))!;
    const results = await Promise.all([
      dups.aggregate([stage]).toArray(),
      dups.aggregate([stage, { $project: { copy: "$$ROOT" } }]).toArray(),
      dups.aggregate([stage, { $project: { pairs: { $objectToArray: "$$ROOT" } } }]).toArray(),
      dups.aggregate([stage, { $replaceWith: { wrapped: "$$CURRENT" } }]).toArray(),
    ]);
    const text = JSON.stringify(results);
    expect(text).not.toContain("first-secret-value");
    expect(text).not.toContain("second-secret-value");
  });
});

/** What the driver returns for these values: numbers and dates as JSON sees them after a round trip. */
function normalize(doc: Document): Document {
  return JSON.parse(JSON.stringify(doc));
}
