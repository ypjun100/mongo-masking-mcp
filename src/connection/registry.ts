import { MongoClient, MongoServerError, MongoServerSelectionError, type MongoClientOptions } from "mongodb";
import { ConfigError, FORBIDDEN_DATABASES, type ConnectionConfig, type DatabaseRules } from "../config/config.js";
import { serverVersionProblem } from "./version.js";

/** A connection problem worded for the agent: it never contains hosts, ports or credentials. */
export class ConnectionError extends Error {
  override name = "ConnectionError";
}

export interface RegistryOptions {
  /** Builds the driver client for a connection; tests replace it. */
  createClient?: (connection: ConnectionConfig) => MongoClient;
}

interface Entry {
  config: ConnectionConfig;
  client: Promise<MongoClient> | undefined;
}

/** Maps connection names to lazily opened, version-checked driver clients. */
export class ConnectionRegistry {
  readonly #entries = new Map<string, Entry>();
  readonly #createClient: (connection: ConnectionConfig) => MongoClient;

  constructor(connections: ConnectionConfig[], options: RegistryOptions = {}) {
    this.#createClient = options.createClient ?? defaultClient;
    connections.forEach((connection, index) => {
      assertParsableUri(connection, index);
      this.#entries.set(connection.name, { config: connection, client: undefined });
    });
  }

  names(): string[] {
    return [...this.#entries.keys()];
  }

  get(name: string): ConnectionConfig {
    const entry = this.#entries.get(name);
    if (!entry) {
      throw new ConnectionError(`Unknown connection "${name}". Available connections: ${this.names().join(", ")}.`);
    }
    return entry.config;
  }

  /** Returns a configured database of a connection, refusing everything outside its scope. */
  database(connectionName: string, db: string): { name: string; rules: DatabaseRules } {
    const config = this.get(connectionName);
    if (FORBIDDEN_DATABASES.has(db) || !Object.hasOwn(config.databases, db)) {
      throw new ConnectionError(
        `Database "${db}" is not available on connection "${connectionName}". ` +
          `Available databases: ${Object.keys(config.databases).join(", ")}.`,
      );
    }
    return { name: db, rules: config.databases[db]! };
  }

  /** Opens the connection on first use and checks the server version before handing it out. */
  client(connectionName: string): Promise<MongoClient> {
    const entry = this.#entries.get(connectionName);
    if (!entry) return Promise.reject(this.#unknown(connectionName));
    entry.client ??= this.#open(entry.config).catch((error: unknown) => {
      // Forget the failed attempt so the next request tries again.
      entry.client = undefined;
      throw error;
    });
    return entry.client;
  }

  async closeAll(): Promise<void> {
    const pending = [...this.#entries.values()].map(async (entry) => {
      const client = await entry.client?.catch(() => undefined);
      entry.client = undefined;
      await client?.close().catch(() => undefined);
    });
    await Promise.all(pending);
  }

  async #open(config: ConnectionConfig): Promise<MongoClient> {
    const client = this.#createClient(config);
    try {
      await client.connect();
      const info = await client.db("admin").command({ buildInfo: 1 });
      const problem = serverVersionProblem(String(info.version));
      if (problem) throw new ConnectionError(`Connection "${config.name}": ${problem}`);
      return client;
    } catch (error) {
      await client.close().catch(() => undefined);
      throw describeConnectFailure(config.name, error);
    }
  }

  #unknown(name: string): ConnectionError {
    try {
      this.get(name);
    } catch (error) {
      return error as ConnectionError;
    }
    return new ConnectionError(`Unknown connection "${name}".`);
  }
}

function defaultClient(connection: ConnectionConfig): MongoClient {
  return new MongoClient(connection.uri, clientOptions(connection));
}

/** Driver options for a connection. A SOCKS5 proxy carries every connection the driver opens, TLS included. */
export function clientOptions(connection: ConnectionConfig): MongoClientOptions {
  const options: MongoClientOptions = { appName: "mongo-masking-mcp", serverSelectionTimeoutMS: 10_000 };
  const proxy = connection.proxy;
  if (proxy?.kind === "socks5") {
    options.proxyHost = proxy.host;
    options.proxyPort = proxy.port;
    if (proxy.username !== undefined) options.proxyUsername = proxy.username;
    if (proxy.password !== undefined) options.proxyPassword = proxy.password;
  }
  return options;
}

/** Parsing happens at startup so a malformed URI is a config error, not a failure on first use. */
function assertParsableUri(connection: ConnectionConfig, index: number): void {
  try {
    new MongoClient(connection.uri);
  } catch {
    throw new ConfigError(`connections[${index}] ("${connection.name}"): the connection string is not a valid MongoDB URI.`);
  }
}

/** Driver messages carry hosts and ports, so they are replaced with fixed wording. */
function describeConnectFailure(name: string, error: unknown): ConnectionError {
  if (error instanceof ConnectionError) return error;
  if (error instanceof MongoServerSelectionError) {
    return new ConnectionError(`Could not reach the MongoDB server for connection "${name}".`);
  }
  if (error instanceof MongoServerError && error.code === 18) {
    return new ConnectionError(`Authentication failed for connection "${name}".`);
  }
  return new ConnectionError(`Could not connect to "${name}".`);
}
