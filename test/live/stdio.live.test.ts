import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { MongoClient } from "mongodb";
import { maskString } from "../../src/masking/mask.js";
import { startMongo, type MongoContainer } from "./mongo.js";

const ENTRYPOINT = resolve("dist/mcp/main.js");

let mongo: MongoContainer;
let dir: string;
let client: Client;
let transport: StdioClientTransport;
let stderr = "";

beforeAll(async () => {
  execFileSync("npx", ["tsc", "-p", "tsconfig.json"], { stdio: "pipe" });
  mongo = await startMongo();
  const driver = new MongoClient(mongo.uri);
  await driver.db("app").collection("people").insertOne({ _id: 1 as never, name: "Hong", email: "hong.gildong@example.com" });
  await driver.close();

  dir = mkdtempSync(join(tmpdir(), "mmcp-stdio-live-"));
  const config = join(dir, "config.yaml");
  writeFileSync(
    config,
    ["connections:", "  - name: local", "    uri: ${LOCAL_MONGO_URI}", "    databases:", "      app:", "        collections:", "          people: [email]", ""].join("\n"),
  );

  transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRYPOINT, "--config", config],
    env: { ...(process.env as Record<string, string>), LOCAL_MONGO_URI: mongo.uri },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  client = new Client({ name: "stdio-live-test", version: "0" });
  await client.connect(transport);
});

afterAll(async () => {
  await client?.close();
  await mongo?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const call = async (name: string, args: Record<string, unknown>) => {
  const result: any = await client.callTool({ name, arguments: args });
  return { isError: Boolean(result.isError), data: JSON.parse(result.content[0].text) };
};

describe("the built server over stdio", () => {
  test("lists every read tool", async () => {
    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
    expect(names).toEqual([
      "aggregate",
      "collection_stats",
      "count",
      "db_stats",
      "distinct",
      "find",
      "list_collections",
      "list_connections",
      "list_databases",
      "list_indexes",
      "schema",
    ]);
  });

  test("answers by connection name with masked values", async () => {
    const { isError, data } = await call("find", { connection: "local", database: "app", collection: "people" });
    expect(isError).toBe(false);
    expect(data.documents).toEqual([{ _id: 1, name: "Hong", email: maskString("hong.gildong@example.com") }]);
  });

  test("reports failures as isError results", async () => {
    const { isError, data } = await call("find", { connection: "nope", database: "app", collection: "people" });
    expect(isError).toBe(true);
    expect(data.error).toMatch(/Unknown connection "nope"/);
  });

  test("writes diagnostics to stderr, keeping stdout for MCP messages", () => {
    expect(stderr).toMatch(/mongo-masking-mcp ready on stdio \(connections: local\)/);
  });
});
