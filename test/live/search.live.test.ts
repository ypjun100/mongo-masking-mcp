import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MongoClient } from "mongodb";
import { connectTools, type ToolClient } from "./client.js";
import { sleep, startContainer, waitForLog, type Container } from "./docker.js";

/**
 * Atlas Search and Vector Search need mongot, which only the Atlas Local
 * image ships. The version matrix sets ATLAS_LOCAL_IMAGE; without it these
 * tests are skipped.
 */
const image = process.env.ATLAS_LOCAL_IMAGE;

let container: Container;
let driver: MongoClient;
let tools: ToolClient;
const where = { connection: "atlas", database: "app" };

async function waitForSearchIndexes(collection: string, names: string[]): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt++) {
    const indexes = await driver.db("app").collection(collection).listSearchIndexes().toArray();
    if (names.every((name) => indexes.some((index) => index.name === name && index.queryable))) return;
    await sleep(1_000);
  }
  throw new Error("search indexes did not become queryable");
}

describe.skipIf(!image)("search stages on a collection without masking rules", () => {
  beforeAll(async () => {
    container = await startContainer({ image: image!, publish: [27017] });
    await waitForLog(container, "Waiting for connections", 300_000);
    const uri = `mongodb://127.0.0.1:${await container.hostPort(27017)}/?directConnection=true`;
    for (let attempt = 0; ; attempt++) {
      driver = new MongoClient(uri);
      try {
        await driver.db("admin").command({ ping: 1 });
        break;
      } catch (error) {
        await driver.close();
        if (attempt > 60) throw error;
        await sleep(2_000);
      }
    }
    const products = driver.db("app").collection("products");
    await products.insertMany([
      { name: "red apple", embedding: [1, 0, 0] },
      { name: "green pear", embedding: [0, 1, 0] },
      { name: "red cherry", embedding: [0.9, 0.1, 0] },
    ]);
    await products.createSearchIndex({ name: "default", definition: { mappings: { dynamic: true } } });
    await products.createSearchIndex({
      name: "vectors",
      type: "vectorSearch",
      definition: { fields: [{ type: "vector", path: "embedding", numDimensions: 3, similarity: "cosine" }] },
    });
    await driver.db("app").collection("people").insertOne({ name: "Hong", email: "hong.gildong@example.com" });
    await waitForSearchIndexes("products", ["default", "vectors"]);
    tools = await connectTools([
      { name: "atlas", uri, databases: { app: { collections: { people: ["email"] }, views: {} } } },
    ]);
  });

  afterAll(async () => {
    await tools?.close();
    await driver?.close();
    await container?.stop();
  });

  test("$search runs first on a collection without rules", async () => {
    const { isError, data } = await tools.call("aggregate", {
      ...where,
      collection: "products",
      pipeline: [{ $search: { text: { query: "red", path: "name" } } }, { $project: { _id: 0, name: 1 } }],
    });
    expect(isError).toBe(false);
    expect(data.documents.map((doc: { name: string }) => doc.name).sort()).toEqual(["red apple", "red cherry"]);
  });

  test("$vectorSearch runs first on a collection without rules", async () => {
    const { isError, data } = await tools.call("aggregate", {
      ...where,
      collection: "products",
      pipeline: [
        { $vectorSearch: { index: "vectors", path: "embedding", queryVector: [1, 0, 0], numCandidates: 10, limit: 2 } },
        { $project: { _id: 0, name: 1 } },
      ],
    });
    expect(isError).toBe(false);
    expect(data.documents.map((doc: { name: string }) => doc.name)).toEqual(["red apple", "red cherry"]);
  });

  test("search stages stay refused on a collection with masking rules", async () => {
    const { isError } = await tools.call("aggregate", { ...where, collection: "people", pipeline: [{ $search: { text: { query: "Hong", path: "name" } } }] });
    expect(isError).toBe(true);
  });
});
