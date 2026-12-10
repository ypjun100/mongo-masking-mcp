import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MongoClient } from "mongodb";
import { ConnectionRegistry } from "../../src/connection/registry.js";
import { resolveTarget } from "../../src/policy/target.js";
import { startMongo, type MongoContainer } from "./mongo.js";

let mongo: MongoContainer;
let client: MongoClient;
let registry: ConnectionRegistry;

beforeAll(async () => {
  mongo = await startMongo();
  client = new MongoClient(mongo.uri);
  const db = client.db("app");
  await db.collection("users").insertOne({ email: "a@b.c" });
  await db.collection("orders").insertOne({ total: 1 });
  await db.createCollection("user_summary", { viewOn: "users", pipeline: [{ $project: { email: 1 } }] });
  await db.createCollection("public_stats", { viewOn: "orders", pipeline: [] });
  await db.createCollection("unregistered_view", { viewOn: "users", pipeline: [] });
  await db.createCollection("weather", { timeseries: { timeField: "ts", metaField: "station" } });
  registry = new ConnectionRegistry([
    {
      name: "local",
      uri: mongo.uri,
      databases: {
        app: {
          collections: { users: ["email"], weather: ["station"] },
          views: { user_summary: ["email"], public_stats: [] },
        },
      },
    },
  ]);
});

afterAll(async () => {
  await registry?.closeAll();
  await client?.close();
  await mongo?.stop();
});

const resolve = (collection: string, database = "app") => resolveTarget(registry, "local", database, collection);

describe("target resolution", () => {
  test("a collection with rules is masked", async () => {
    expect(await resolve("users")).toMatchObject({ kind: "collection", masked: true, paths: ["email"] });
  });

  test("a collection without rules is read as it is", async () => {
    expect(await resolve("orders")).toMatchObject({ kind: "collection", masked: false, paths: [] });
  });

  test("a registered view uses its output rules", async () => {
    expect(await resolve("user_summary")).toMatchObject({ kind: "view", masked: true, paths: ["email"] });
  });

  test("a view approved with an empty rule list is read without masking", async () => {
    expect(await resolve("public_stats")).toMatchObject({ kind: "view", masked: false });
  });

  test("an unregistered view is refused", async () => {
    await expect(resolve("unregistered_view")).rejects.toThrow(/view "unregistered_view" is not registered/);
  });

  test("a view created after startup is refused too", async () => {
    await client.db("app").createCollection("created_later", { viewOn: "users", pipeline: [] });
    await expect(resolve("created_later")).rejects.toThrow(/not registered/);
  });

  test("a time-series collection is resolved with its rules", async () => {
    expect(await resolve("weather")).toMatchObject({ kind: "timeseries", masked: true });
  });

  test("the raw buckets of a time-series collection are refused", async () => {
    await expect(resolve("system.buckets.weather")).rejects.toThrow(/System collections/);
  });

  test("a name that does not exist reads like an empty collection", async () => {
    expect(await resolve("nothing_here")).toMatchObject({ kind: "collection", masked: false });
  });

  test("databases outside the configured scope are refused", async () => {
    await expect(resolve("users", "admin")).rejects.toThrow(/not available/);
    await expect(resolve("users", "other")).rejects.toThrow(/not available/);
  });
});
