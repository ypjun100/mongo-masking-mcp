import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

export async function run(): Promise<void> {
  const server = new McpServer({ name: "mongo-masking-mcp", version: "0.1.0" });
  await server.connect(new StdioServerTransport());
  process.stderr.write("mongo-masking-mcp ready on stdio\n");
}
