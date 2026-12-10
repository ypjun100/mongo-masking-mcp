import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { MongoClient } from "mongodb";
import { maskString } from "../../src/masking/mask.js";
import { startMongo, type MongoContainer } from "./mongo.js";

const ENTRYPOINT = resolve("dist/mcp/main.js");

let mongo: MongoContainer;
let dir: string;
let configPath: string;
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
  configPath = join(dir, "config.yaml");
  writeFileSync(
    configPath,
    ["connections:", "  - name: local", "    uri: ${LOCAL_MONGO_URI}", "    databases:", "      app:", "        collections:", "          people: [email]", ""].join("\n"),
  );

  transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRYPOINT, "--config", configPath],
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

  test("exits on its own when the client closes stdin after a query", async () => {
    // A client of its own, so closing stdin is the only signal the server gets.
    const child = spawn(process.execPath, [ENTRYPOINT, "--config", configPath], {
      env: { ...process.env, LOCAL_MONGO_URI: mongo.uri },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const waiting = new Map<number, (message: any) => void>();
    createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
    });
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const request = (id: number, method: string, params: object) =>
      new Promise<any>((resolve) => {
        waiting.set(id, resolve);
        send({ jsonrpc: "2.0", id, method, params });
      });

    await request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "eof-test", version: "0" } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const found = await request(2, "tools/call", { name: "find", arguments: { connection: "local", database: "app", collection: "people" } });
    expect(found.result.isError).toBeFalsy();

    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    child.stdin.end();
    const outcome = await Promise.race([exited, sleep(5_000, "still running")]);
    if (outcome === "still running") child.kill("SIGKILL");
    expect(outcome).toEqual({ code: 0, signal: null });
  });
});
