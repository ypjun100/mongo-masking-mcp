import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MongoClient, type Document } from "mongodb";
import { remaskDocument } from "../../src/masking/mask.js";
import { ruleTree } from "../../src/masking/rules.js";
import { connectTools, type ToolClient } from "./client.js";
import { startMongo, type MongoContainer } from "./mongo.js";

let mongo: MongoContainer;
let driver: MongoClient;
let tools: ToolClient;

const paths = ["email", "phones", "contact.phone", "orders.card"];
const where = { connection: "local", database: "app" };

const people: Document[] = [
  {
    _id: 1,
    name: "Hong",
    email: "hong.gildong@example.com",
    phones: ["010-1234-5678", "010-8765-4321", "02-123-4567"],
    contact: { phone: "010-1111-2222", city: "Seoul" },
    tags: ["a", "b", "c", "d", "e"],
    a: { b: [1, 2, 3], c: 1 },
    docs: [{ b: [1, 2, 3], x: 1 }, { b: [4, 5, 6] }, "scalar"],
    notArray: "text",
    arr: [{ x: 1, y: 2 }, { x: 2, y: 5 }, { x: 2, y: 9 }],
    last: "l",
    nums: [1, 5, 9],
    mixed: [1, "a", [2, 3], { x: 2 }],
    orders: [{ card: "1234567812345678", total: 3 }, { card: "8765432187654321", total: 9 }],
  },
  { _id: 2, name: "Kim", email: "kim@example.com", tags: "not-array", docs: [], contact: { city: "Busan" }, arr: [{ x: 9 }], nums: "not-array" },
  { _id: 3, name: "Lee" },
];

beforeAll(async () => {
  mongo = await startMongo();
  driver = new MongoClient(mongo.uri);
  const db = driver.db("app");
  await db.collection("people").insertMany(people);
  // The same documents already masked, in a collection without rules: MongoDB's own find on it is the reference.
  await db.collection("people_premasked").insertMany(people.map((doc) => remaskDocument(doc, ruleTree(paths))));
  await db.createCollection("people_view", { viewOn: "people", pipeline: [] });
  await db.createCollection("people_view_plain", { viewOn: "people_premasked", pipeline: [] });
  tools = await connectTools([
    {
      name: "local",
      uri: mongo.uri,
      databases: { app: { collections: { people: paths }, views: { people_view: ["email"], people_view_plain: [] } } },
    },
  ]);
});

afterAll(async () => {
  await tools?.close();
  await driver?.close();
  await mongo?.stop();
});

const findBoth = async (projection: Document) => {
  const masked = await tools.call("find", { ...where, collection: "people", projection, sort: { _id: 1 } });
  const reference = await tools.call("find", { ...where, collection: "people_premasked", projection, sort: { _id: 1 } });
  return { masked, reference };
};

describe("find projection on a masked collection", () => {
  test.each([
    [{ tags: { $slice: 2 } }],
    [{ tags: { $slice: -1 }, name: 1 }],
    [{ tags: { $slice: [1, 2] }, name: 0 }],
    [{ tags: { $slice: [-2, 5] } }],
    [{ tags: { $slice: [10, 2] } }],
    [{ "a.b": { $slice: 1 } }],
    [{ a: { b: { $slice: 1 } } }],
    [{ "docs.b": { $slice: 1 } }],
    [{ "docs.b": { $slice: 1 }, name: 1 }],
    [{ "a.b": { $slice: -1 }, "docs.b": { $slice: [1, 1] } }],
    [{ phones: { $slice: 1 } }],
    [{ phones: { $slice: -2 }, "contact.phone": 1 }],
    [{ "contact.phone": 1, name: 1 }],
    [{ email: 0 }],
    [{ name: 1, _id: 0 }],
    [{ notArray: { $slice: 1 } }],
    [{ missing: { $slice: 1 } }],
    [{ greeting: { $concat: ["$name", "!"] } }],
    [{ arr: { $elemMatch: { x: 2 } } }],
    [{ arr: { $elemMatch: { x: 2, y: { $gt: 6 } } }, name: 1, last: 1 }],
    [{ arr: { $elemMatch: { x: 2 } }, _id: 0 }],
    [{ arr: { $elemMatch: { x: 2 } }, name: 0 }],
    [{ nums: { $elemMatch: { $gt: 3 } } }],
    [{ mixed: { $elemMatch: { $gt: 1 } } }],
    [{ mixed: { $elemMatch: { x: 2 } } }],
    [{ arr: { $elemMatch: { x: 2 } }, nums: { $elemMatch: { $gt: 3 } } }],
    [{ arr: { $elemMatch: { x: 2 } }, tags: { $slice: 1 } }],
    [{ arr: { $elemMatch: {} } }],
    [{ arr: { $elemMatch: { $or: [{ y: { $lt: 3 } }, { y: { $gt: 8 } }] } } }],
    [{ phones: { $elemMatch: { $regex: "^010" } } }],
    [{ orders: { $elemMatch: { total: { $gt: 5 } } }, name: 1 }],
  ])("matches MongoDB's find for %j, field order included", async (projection) => {
    const { masked, reference } = await findBoth(projection);
    expect(masked.isError).toBe(false);
    expect(JSON.stringify(masked.data.documents)).toBe(JSON.stringify(reference.data.documents));
  });

  test.each([[{ tags: { $slice: "x" } }], [{ tags: { $slice: [1, 0] } }], [{ tags: 1, other: 0 }], [{ "a.b": { $elemMatch: { x: 1 } } }]])("fails like MongoDB's find for %j", async (projection) => {
    const { masked, reference } = await findBoth(projection);
    expect(masked.isError).toBe(true);
    expect(masked.data).toEqual(reference.data);
  });
});

describe("$elemMatch on masked fields", () => {
  test("compares masked values and says so", async () => {
    const { data } = await tools.call("find", { ...where, collection: "people", filter: { _id: 1 }, projection: { phones: { $elemMatch: { $regex: "^010" } } } });
    expect(data.documents[0].phones).toHaveLength(1);
    expect(data.documents[0].phones[0]).toContain("*");
    expect(data.notice).toMatch(/"phones"/);
  });
});

describe("find projection on a masked view", () => {
  test.each([
    [{ tags: { $slice: 1 } }, {}],
    [{ docs: { $elemMatch: { x: 1 } } }, {}],
    [{ "tags.$": 1 }, { tags: "a" }],
  ])("refuses %j with the same error as a view without rules", async (projection, filter) => {
    const masked = await tools.call("find", { ...where, collection: "people_view", projection, filter });
    const plain = await tools.call("find", { ...where, collection: "people_view_plain", projection, filter });
    expect(masked.isError).toBe(true);
    expect(masked.data).toEqual(plain.data);
  });
});
