import { MongoClient, MongoServerError, MongoServerSelectionError, type MongoClientOptions } from "mongodb";
import {
  ConfigError,
  FORBIDDEN_DATABASES,
  type ConnectionConfig,
  type DatabaseRules,
  type SshSettings,
} from "../config/config.js";
import { OpenSsh, PERMANENT_FAILURES, mostSevere, type SshFailure } from "../ssh/openssh.js";
import { SshSocksBridge } from "../ssh/socks-bridge.js";
import { serverVersionProblem } from "./version.js";

/** A connection problem worded for the agent: it never contains hosts, ports or credentials. */
export class ConnectionError extends Error {
  override name = "ConnectionError";
}

export interface RegistryOptions {
  /** Builds the driver client for a connection; tests replace it. */
  createClient?: (connection: ConnectionConfig) => MongoClient;
  /** Settings for the system OpenSSH client that ssh proxies use. */
  ssh?: SshSettings;
  /** Prepares the OpenSSH client; tests replace it. */
  createOpenSsh?: (settings: SshSettings) => Promise<OpenSsh>;
}

interface Entry {
  config: ConnectionConfig;
  client: Promise<MongoClient> | undefined;
  /** Loopback SOCKS5 listener feeding `ssh -W`, for connections behind an ssh proxy. */
  bridge: Promise<SshSocksBridge> | undefined;
}

/** Maps connection names to lazily opened, version-checked driver clients. */
export class ConnectionRegistry {
  readonly #entries = new Map<string, Entry>();
  readonly #createClient: (connection: ConnectionConfig) => MongoClient;
  readonly #sshSettings: SshSettings;
  readonly #createOpenSsh: (settings: SshSettings) => Promise<OpenSsh>;
  #openSsh: Promise<OpenSsh> | undefined;

  constructor(connections: ConnectionConfig[], options: RegistryOptions = {}) {
    this.#createClient = options.createClient ?? defaultClient;
    this.#sshSettings = options.ssh ?? {};
    this.#createOpenSsh = options.createOpenSsh ?? ((settings) => OpenSsh.create(settings));
    connections.forEach((connection, index) => {
      assertParsableUri(connection, index);
      this.#entries.set(connection.name, { config: connection, client: undefined, bridge: undefined });
    });
  }

  /** Whether any connection goes through an ssh proxy. */
  usesSsh(): boolean {
    return [...this.#entries.values()].some((entry) => entry.config.proxy?.kind === "ssh");
  }

  /**
   * Checks the OpenSSH client up front. A problem is kept out of startup so
   * other connections keep working; ssh connections report it when used.
   */
  async prepareSsh(): Promise<string | undefined> {
    return this.#ssh().then(
      () => undefined,
      (error: Error) => error.message,
    );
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
      const bridge = await entry.bridge?.catch(() => undefined);
      entry.bridge = undefined;
      await bridge?.close().catch(() => undefined);
    });
    await Promise.all(pending);
    const ssh = await this.#openSsh?.catch(() => undefined);
    this.#openSsh = undefined;
    await ssh?.close();
  }

  async #open(config: ConnectionConfig): Promise<MongoClient> {
    const proxy = config.proxy;
    let effective = config;
    let ssh: OpenSsh | undefined;
    if (proxy?.kind === "ssh") {
      ssh = await this.#ssh().catch((error: Error) => {
        throw new ConnectionError(`Connection "${config.name}": ${error.message}`);
      });
      const bridge = await this.#bridge(config, ssh, proxy.host);
      effective = {
        ...config,
        proxy: { kind: "socks5", host: bridge.host, port: bridge.port, username: bridge.username, password: bridge.password },
      };
    }

    // While connecting, watch the ssh forwards: a failure that retrying cannot
    // fix ends the attempt at once instead of waiting out server selection.
    let sshFailure: SshFailure | undefined;
    let stopWatching = () => {};
    const permanentFailure = new Promise<never>((_resolve, reject) => {
      if (!ssh || proxy?.kind !== "ssh") return;
      stopWatching = ssh.onFailure((destination, failure) => {
        if (destination !== proxy.host) return;
        sshFailure = mostSevere(sshFailure, failure);
        if (PERMANENT_FAILURES.has(failure.kind)) reject(new ConnectionError(`Connection "${config.name}": ${failure.message}`));
      });
    });
    permanentFailure.catch(() => undefined);

    const client = this.#createClient(effective);
    try {
      await Promise.race([client.connect(), permanentFailure]);
      const info = await client.db("admin").command({ buildInfo: 1 });
      const problem = serverVersionProblem(String(info.version));
      if (problem) throw new ConnectionError(`Connection "${config.name}": ${problem}`);
      return client;
    } catch (error) {
      await client.close().catch(() => undefined);
      throw describeConnectFailure(config.name, error, sshFailure);
    } finally {
      stopWatching();
    }
  }

  #ssh(): Promise<OpenSsh> {
    this.#openSsh ??= this.#createOpenSsh(this.#sshSettings).catch((error: unknown) => {
      // Try again on the next use, for example after OpenSSH is installed.
      this.#openSsh = undefined;
      throw error;
    });
    return this.#openSsh;
  }

  #bridge(config: ConnectionConfig, ssh: OpenSsh, destination: string): Promise<SshSocksBridge> {
    const entry = this.#entries.get(config.name)!;
    entry.bridge ??= SshSocksBridge.start(ssh, destination).catch((error: unknown) => {
      entry.bridge = undefined;
      throw error;
    });
    return entry.bridge;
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
function describeConnectFailure(name: string, error: unknown, sshFailure?: SshFailure): ConnectionError {
  if (error instanceof ConnectionError) return error;
  if (sshFailure) return new ConnectionError(`Connection "${name}": ${sshFailure.message}`);
  if (error instanceof MongoServerSelectionError) {
    return new ConnectionError(`Could not reach the MongoDB server for connection "${name}".`);
  }
  if (error instanceof MongoServerError && error.code === 18) {
    return new ConnectionError(`Authentication failed for connection "${name}".`);
  }
  return new ConnectionError(`Could not connect to "${name}".`);
}
