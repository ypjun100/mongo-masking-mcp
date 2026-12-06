import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { ConfigError, loadConfig } from "../config/config.js";
import { ConnectionRegistry } from "../connection/registry.js";

/** The config file path comes from `--config <path>`; everything else lives in that file. */
export function configPathFromArgs(args: string[]): string {
  const index = args.indexOf("--config");
  const path = index >= 0 ? args[index + 1] : undefined;
  if (!path) throw new ConfigError("Pass the server config file with --config <path>.");
  return path;
}

export async function run(): Promise<void> {
  const config = loadConfig(configPathFromArgs(process.argv.slice(2)), process.env);
  const registry = new ConnectionRegistry(config.connections, { ssh: config.ssh });
  if (registry.usesSsh()) {
    const problem = await registry.prepareSsh();
    if (problem) process.stderr.write(`mongo-masking-mcp: ssh proxies are unavailable: ${problem}\n`);
  }

  const server = new McpServer({ name: "mongo-masking-mcp", version: "0.1.0" });

  const shutdown = async () => {
    await registry.closeAll();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(new StdioServerTransport());
  process.stderr.write(`mongo-masking-mcp ready on stdio (connections: ${registry.names().join(", ")})\n`);
}
