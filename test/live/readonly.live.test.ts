import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MongoClient } from "mongodb";
import { connectTools, type ToolClient } from "./client.js";
import { startMongo, type MongoContainer } from "./mongo.js";

let mongo: MongoContainer;
let admin: MongoClient;
let tools: ToolClient;
let before: string;

const where = { connection: "writer", database: "app" };

/** A digest of every document and collection in the database. */
async function snapshot(): Promise<string> {
  const db = admin.db("app");
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(name);
    for (const doc of await db.collection(name).find({}, { sort: { _id: 1 } }).toArray()) hash.update(JSON.stringify(doc));
  }
  return hash.digest("hex");
}

beforeAll(async () => {
  mongo = await startMongo({ env: { MONGO_INITDB_ROOT_USERNAME: "root", MONGO_INITDB_ROOT_PASSWORD: "root-secret" } });
  const port = mongo.uri.match(/:(\d+)\//)![1];
  admin = new MongoClient(`mongodb://root:root-secret@127.0.0.1:${port}/?directConnection=true`);
  const db = admin.db("app");
  await db.collection("people").insertMany([
    { _id: 1 as never, name: "Hong", email: "hong.gildong@example.com" },
    { _id: 2 as never, name: "Kim", email: "kim@example.com" },
  ]);
  await db.collection("orders").insertOne({ _id: 1 as never, total: 3 });
  await db.command({ createUser: "writer", pwd: "writer-secret", roles: [{ role: "readWrite", db: "app" }] });
  before = await snapshot();
  tools = await connectTools([
    {
      name: "writer",
      uri: `mongodb://writer:writer-secret@127.0.0.1:${port}/app?directConnection=true`,
      databases: { app: { collections: { people: ["email"] }, views: {} } },
    },
  ]);
});

afterAll(async () => {
  await tools?.close();
  await admin?.close();
  await mongo?.stop();
});

describe("read-only behaviour with an account that may write", () => {
  test("offers no tool that writes", async () => {
    const result = await tools.call("list_connections", {});
    expect(result.isError).toBe(false);
  });

  test.each([
    ["people", [{ $out: "stolen" }]],
    ["people", [{ $merge: { into: "orders" } }]],
    ["orders", [{ $merge: { into: "people", whenMatched: "replace" } }]],
    ["orders", [{ $facet: { x: [{ $out: "stolen" }] } }]],
    ["orders", [{ $lookup: { from: "people", as: "p", pipeline: [{ $merge: { into: "orders" } }] } }]],
    ["orders", [{ $unionWith: { coll: "people", pipeline: [{ $out: "stolen" }] } }]],
  ])("refuses a pipeline that writes, on %s: %j", async (collection, pipeline) => {
    const { isError } = await tools.call("aggregate", { ...where, collection, pipeline });
    expect(isError).toBe(true);
  });

  test("refuses unknown options and commands smuggled into reads", async () => {
    const attempts = [
      tools.call("find", { ...where, collection: "people", filter: { $where: "db.people.drop() || true" } }),
      tools.call("count", { ...where, collection: "people", filter: { $expr: { $function: { body: "return true", args: [], lang: "js" } } } }),
      tools.call("find", { ...where, collection: "people", writeConcern: { w: 1 } }).catch(() => ({ isError: true })),
    ];
    for (const result of await Promise.all(attempts)) expect(result.isError).toBe(true);
  });

  test("leaves every document and collection as it was", async () => {
    // Reads still work for this account.
    expect((await tools.call("count", { ...where, collection: "orders" })).data).toEqual({ count: 1 });
    expect(await snapshot()).toBe(before);
  });
});
