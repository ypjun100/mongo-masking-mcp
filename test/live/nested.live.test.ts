import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MongoClient, type Document } from "mongodb";
import { ConnectionRegistry } from "../../src/connection/registry.js";
import { maskingStage } from "../../src/masking/stage.js";
import { resolveTarget } from "../../src/policy/target.js";
import { preparePipeline } from "../../src/query/pipeline.js";
import { aggregate as aggregateTool } from "../../src/query/read.js";
import { startMongo, type MongoContainer } from "./mongo.js";

let mongo: MongoContainer;
let client: MongoClient;
let registry: ConnectionRegistry;

const SECRETS = ["hong.gildong@example.com", "010-1234-5678"];

beforeAll(async () => {
  mongo = await startMongo();
  client = new MongoClient(mongo.uri);
  const db = client.db("app");
  await db.collection("users").insertOne({ _id: 1 as never, name: "Hong", email: SECRETS[0], contact: { phone: SECRETS[1], city: "Seoul" } });
  await db.collection("orders").insertMany([
    { _id: 10 as never, userId: 1, total: 5, parent: null },
    { _id: 11 as never, userId: 1, total: 7, parent: 10 },
  ]);
  await db.collection("places").insertMany([
    { name: "near", loc: { type: "Point", coordinates: [127.0, 37.5] } },
    { name: "far", loc: { type: "Point", coordinates: [129.0, 35.1] } },
  ]);
  await db.collection("places").createIndex({ loc: "2dsphere" });
  await db.createCollection("user_summary", { viewOn: "users", pipeline: [{ $project: { name: 1, email: 1 } }] });
  registry = new ConnectionRegistry([
    {
      name: "local",
      uri: mongo.uri,
      databases: { app: { collections: { users: ["email", "contact.phone"] }, views: { user_summary: ["email"] } } },
    },
  ]);
});

afterAll(async () => {
  await registry?.closeAll();
  await client?.close();
  await mongo?.stop();
});

/** Runs an agent pipeline the way the aggregate tool does: masking stage of the target first, then the prepared stages. */
async function aggregate(collection: string, pipeline: Document[]): Promise<Document[]> {
  const resolve = (name: string) => resolveTarget(registry, "local", "app", name);
  const target = await resolve(collection);
  const prepared = await preparePipeline(pipeline, target, resolve);
  const mask = maskingStage(target.rules);
  return client.db("app").collection(collection).aggregate(mask ? [mask, ...prepared] : prepared).toArray();
}

describe("nested reads on a real server", () => {
  test("$lookup of a masked collection returns masked documents", async () => {
    const result = await aggregate("orders", [{ $match: { _id: 10 } }, { $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "user" } }]);
    expect(result[0]!.user[0]).toMatchObject({ name: "Hong", email: "hong****************.com", contact: { phone: "010*******678", city: "Seoul" } });
  });

  test("$unionWith of a masked collection returns masked documents", async () => {
    const result = await aggregate("orders", [{ $unionWith: "users" }, { $match: { name: "Hong" } }]);
    expect(result[0]!.email).toBe("hong****************.com");
  });

  test("a registered view is masked by its output rules, including when joined", async () => {
    expect((await aggregate("user_summary", []))[0]!.email).toBe("hong****************.com");
    const joined = await aggregate("orders", [{ $match: { _id: 10 } }, { $lookup: { from: "user_summary", as: "s", pipeline: [] } }]);
    expect(joined[0]!.s[0].email).toBe("hong****************.com");
  });

  test("a registered view with rules accepts only $natural as a hint", async () => {
    const resolve = (name: string) => resolveTarget(registry, "local", "app", name);
    const view = await resolve("user_summary");
    const limits = { defaultLimit: 20, maxLimit: 100, maxResponseBytes: 102_400, maxTimeMS: 30_000 };
    await expect(aggregateTool(client, limits, view, { pipeline: [], hint: { name: 1 } }, resolve)).rejects.toThrow(/a hint must be \$natural/);
  });

  test("joining on a masked path is refused before reaching the server", async () => {
    await expect(aggregate("orders", [{ $lookup: { from: "users", localField: "x", foreignField: "contact", as: "u" } }])).rejects.toThrow(/Joining on "contact"/);
  });

  test("$graphLookup reads collections without rules", async () => {
    const result = await aggregate("orders", [
      { $match: { _id: 11 } },
      { $graphLookup: { from: "orders", startWith: "$parent", connectFromField: "parent", connectToField: "_id", as: "ancestors" } },
    ]);
    expect(result[0]!.ancestors.map((a: Document) => a._id)).toEqual([10]);
  });

  test("$geoNear runs first on a collection without rules", async () => {
    const result = await aggregate("places", [
      { $geoNear: { near: { type: "Point", coordinates: [127.0, 37.5] }, distanceField: "distance", spherical: true } },
    ]);
    expect(result.map((place) => place.name)).toEqual(["near", "far"]);
  });

  test("no original value comes back from any of these reads", async () => {
    const outputs = await Promise.all([
      aggregate("orders", [{ $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "u" } }, { $project: { all: "$$ROOT" } }]),
      aggregate("orders", [{ $unionWith: { coll: "users", pipeline: [{ $replaceWith: { copy: "$$ROOT" } }] } }]),
      aggregate("users", [{ $project: { pairs: { $objectToArray: "$$ROOT" } } }]),
    ]);
    const text = JSON.stringify(outputs);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  });
});
