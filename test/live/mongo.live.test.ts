import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MongoClient } from "mongodb";
import { DEFAULT_MONGO_IMAGE, startMongo, type MongoContainer } from "./mongo.js";

let mongo: MongoContainer;

beforeAll(async () => {
  mongo = await startMongo();
});

afterAll(async () => {
  await mongo?.stop();
});

describe("pinned MongoDB container", () => {
  test("serves the version its image tag names", async () => {
    const client = new MongoClient(mongo.uri);
    try {
      const info = await client.db("admin").command({ buildInfo: 1 });
      const tagVersion = (process.env.MONGO_IMAGE ?? DEFAULT_MONGO_IMAGE).split(":")[1]?.split("-")[0];
      expect(info.version).toBe(tagVersion);
    } finally {
      await client.close();
    }
  });
});
