import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { ConnectionConfig, Limits } from "../../src/config/config.js";
import { ConnectionRegistry } from "../../src/connection/registry.js";
import { createServer } from "../../src/mcp/server.js";

export const DEFAULT_TEST_LIMITS: Limits = { defaultLimit: 20, maxLimit: 100, maxResponseBytes: 100 * 1024, maxTimeMS: 30_000 };

export interface ToolClient {
  call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; data: any }>;
  close(): Promise<void>;
}

/** An MCP client connected in-process to a server over the given connections. */
export async function connectTools(connections: ConnectionConfig[], limits: Limits = DEFAULT_TEST_LIMITS): Promise<ToolClient> {
  const registry = new ConnectionRegistry(connections);
  const server = createServer({ registry, limits });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "live-test", version: "0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    async call(name, args) {
      const result: any = await client.callTool({ name, arguments: args });
      const text = result.content?.[0]?.text ?? "{}";
      return { isError: Boolean(result.isError), data: JSON.parse(text) };
    },
    async close() {
      await client.close();
      await registry.closeAll();
    },
  };
}
