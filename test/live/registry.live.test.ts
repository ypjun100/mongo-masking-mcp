import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ConnectionRegistry } from "../../src/connection/registry.js";
import { startMongo, type MongoContainer } from "./mongo.js";

let mongo: MongoContainer;
let registry: ConnectionRegistry;

beforeAll(async () => {
  mongo = await startMongo();
  registry = new ConnectionRegistry([
    { name: "local", uri: mongo.uri, databases: { app: { collections: {}, views: {} } } },
    { name: "nowhere", uri: "mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=500", databases: { app: { collections: {}, views: {} } } },
  ]);
});

afterAll(async () => {
  await registry?.closeAll();
  await mongo?.stop();
});

describe("connection registry against a real server", () => {
  test("opens a supported server by connection name", async () => {
    const client = await registry.client("local");
    const result = await client.db("app").command({ ping: 1 });
    expect(result.ok).toBe(1);
  });

  test("reports an unreachable server by name only", async () => {
    await expect(registry.client("nowhere")).rejects.toThrow(/^Could not reach the MongoDB server for connection "nowhere"\.$/);
  });
});
