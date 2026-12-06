import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MongoClient } from "mongodb";
import { connectTools, type ToolClient } from "./client.js";
import { startMongo, type MongoContainer } from "./mongo.js";

let mongo: MongoContainer;
let driver: MongoClient;
let tools: ToolClient;

const where = { connection: "local", database: "app" };
const SECRETS = ["admin@example.com", "010-1234-5678"];

beforeAll(async () => {
  mongo = await startMongo();
  driver = new MongoClient(mongo.uri);
  const db = driver.db("app");
  await db.collection("people").insertMany(
    Array.from({ length: 40 }, (_, i) => ({ name: `p${i}`, email: i === 0 ? SECRETS[0] : `user${i}@example.com`, contact: { phone: SECRETS[1], city: "Seoul" }, age: i })),
  );
  await db.collection("people").createIndex({ email: 1 }, { name: "admin_email", partialFilterExpression: { email: SECRETS[0] } });
  await db.collection("people").createIndex({ age: 1 }, { partialFilterExpression: { age: { $gt: 18 } } });
  await db.collection("orders").insertOne({ total: 1 });
  await db.createCollection("people_view", { viewOn: "people", pipeline: [] });
  await db.createCollection("hidden_view", { viewOn: "people", pipeline: [] });
  tools = await connectTools([
    {
      name: "local",
      uri: mongo.uri,
      databases: { app: { collections: { people: ["email", "contact.phone"] }, views: { people_view: ["email", "contact.phone"] } }, reports: {} },
    },
  ]);
});

afterAll(async () => {
  await tools?.close();
  await driver?.close();
  await mongo?.stop();
});

describe("listing tools", () => {
  test("list_connections shows names only, not addresses", async () => {
    const { data } = await tools.call("list_connections", {});
    expect(data).toEqual({ connections: [{ name: "local" }] });
    expect(JSON.stringify(data)).not.toMatch(/127\.0\.0\.1|mongodb:/);
  });

  test("list_databases shows the configured scope", async () => {
    expect((await tools.call("list_databases", { connection: "local" })).data).toEqual({ databases: ["app", "reports"] });
  });

  test("list_collections shows readable targets with their masked fields", async () => {
    const { data } = await tools.call("list_collections", where);
    expect(data.collections).toEqual([
      { name: "orders", type: "collection", maskedFields: [] },
      { name: "people", type: "collection", maskedFields: ["email", "contact.phone"] },
      { name: "people_view", type: "view", maskedFields: ["email", "contact.phone"] },
    ]);
  });
});

describe("index and statistics tools", () => {
  test("list_indexes masks values compared against masked fields and shows no host", async () => {
    const { data } = await tools.call("list_indexes", { ...where, collection: "people" });
    const byName = Object.fromEntries(data.indexes.map((index: { name: string }) => [index.name, index]));
    expect(byName.admin_email.partialFilterExpression.email).toContain("*");
    expect(byName.age_1.partialFilterExpression).toEqual({ age: { $gt: 18 } });
    expect(byName._id_.accesses).toBeDefined();
    const text = JSON.stringify(data);
    expect(text).not.toContain(SECRETS[0]);
    expect(text).not.toMatch(/"host"|127\.0\.0\.1|:27017/);
  });

  test("collection_stats and db_stats report sizes without hosts", async () => {
    const collection = await tools.call("collection_stats", { ...where, collection: "people" });
    expect(collection.data).toMatchObject({ collection: "people", count: 40 });
    expect(collection.data.size).toBeGreaterThan(0);
    const database = await tools.call("db_stats", where);
    expect(database.data).toMatchObject({ database: "app" });
    expect(database.data.objects).toBeGreaterThanOrEqual(41);
    expect(JSON.stringify([collection.data, database.data])).not.toMatch(/"host"|"raw"|wiredTiger|fsTotalSize/);
  });

  test("statistics of a view are refused", async () => {
    const { isError } = await tools.call("collection_stats", { ...where, collection: "people_view" });
    expect(isError).toBe(true);
  });

  test("an unregistered view stays out of reach of every tool", async () => {
    for (const tool of ["list_indexes", "collection_stats", "schema", "find"]) {
      const { isError, data } = await tools.call(tool, { ...where, collection: "hidden_view" });
      expect(isError, tool).toBe(true);
      expect(data.error, tool).toMatch(/not registered/);
    }
  });
});

describe("schema", () => {
  test("summarizes fields from masked samples and marks masked fields", async () => {
    const { data } = await tools.call("schema", { ...where, collection: "people", sampleSize: 40 });
    expect(data.sampled).toBe(40);
    expect(data.maskedFields).toEqual(["email", "contact.phone"]);
    const byPath = Object.fromEntries(data.fields.map((field: { path: string }) => [field.path, field]));
    expect(byPath.email).toMatchObject({ masked: true, types: { string: 40 } });
    expect(byPath["contact.phone"]).toMatchObject({ masked: true });
    expect(byPath.age).toMatchObject({ types: { int: 40 } });
    expect(byPath.age.masked).toBeUndefined();
    expect(JSON.stringify(data)).not.toMatch(new RegExp(SECRETS.join("|")));
  });
});

describe("the response size limit", () => {
  test("holds for every tool's final text, the schema summary included", async () => {
    // Forty fields make a schema summary well over the limit.
    await driver.db("app").collection("wide").insertMany(Array.from({ length: 5 }, () => Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`field${i}`, i]))));
    const small = await connectTools(
      [{ name: "local", uri: mongo.uri, databases: { app: { collections: { people: ["email", "contact.phone"] }, views: {} } } }],
      { defaultLimit: 20, maxLimit: 100, maxResponseBytes: 1_000, maxTimeMS: 30_000 },
    );
    try {
      for (const [tool, args] of [
        ["find", { ...where, collection: "people" }],
        ["schema", { ...where, collection: "wide" }],
      ] as const) {
        const { isError, data } = await small.call(tool, args);
        expect(isError).toBe(false);
        // The server renders results this way; the agent receives this text.
        expect(Buffer.byteLength(JSON.stringify(data, null, 2), "utf8"), tool).toBeLessThanOrEqual(1_000);
        expect(data.truncated, tool).toMatch(/to stay within the response size limit \(1000 bytes\)/);
      }
    } finally {
      await small.close();
    }
  });
});
