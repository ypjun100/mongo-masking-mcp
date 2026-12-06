import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { ConfigError, loadConfig } from "../config/config.js";
import { ConnectionRegistry } from "../connection/registry.js";
import { createServer } from "./server.js";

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

  const server = createServer({ registry, limits: config.limits });
  const transport = new StdioServerTransport();

  // Open connections and SSH sessions would keep the process alive, so every
  // way the session can end closes them once and exits.
  let closing: Promise<void> | undefined;
  const shutdown = () => {
    closing ??= registry.closeAll().finally(() => process.exit(0));
    return closing;
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // The transport closes when the client closes stdin, which ends the session.
  transport.onclose = () => void shutdown();

  await server.connect(transport);
  process.stderr.write(`mongo-masking-mcp ready on stdio (connections: ${registry.names().join(", ")})\n`);
}
