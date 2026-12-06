import { readFileSync } from "node:fs";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { z } from "zod";

/** Masking rules for one database: collections by name, and the views registered for reading. */
export interface DatabaseRules {
  /** Field paths to mask per collection. Collections not listed are read unmasked. */
  collections: Record<string, string[]>;
  /** Registered views and the output fields to mask; an empty list means approved with nothing to mask. */
  views: Record<string, string[]>;
}

export type ProxyConfig =
  | { kind: "socks5"; host: string; port: number; username?: string; password?: string }
  | { kind: "ssh"; host: string };

export interface ConnectionConfig {
  /** User-chosen name; tools select the connection by this exact name. */
  name: string;
  uri: string;
  /** The databases this connection may read, with their masking rules. */
  databases: Record<string, DatabaseRules>;
  proxy?: ProxyConfig;
}

export interface Limits {
  defaultLimit: number;
  maxLimit: number;
  maxResponseBytes: number;
  maxTimeMS: number;
}

export interface SshSettings {
  sshPath?: string;
  configFile?: string;
  knownHostsFile?: string;
}

export interface ServerConfig {
  connections: ConnectionConfig[];
  limits: Limits;
  ssh: SshSettings;
}

/** A config problem worded so it never repeats connection strings, hosts or secrets. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

const DEFAULT_LIMITS: Limits = {
  defaultLimit: 20,
  maxLimit: 100,
  maxResponseBytes: 100 * 1024,
  maxTimeMS: 30_000,
};

/** Databases that hold server internals; reading them is never allowed, whatever the config says. */
export const FORBIDDEN_DATABASES = new Set(["admin", "local", "config"]);

const fieldPath = z
  .string()
  .refine((path) => path.split(".").every((segment) => segment.length > 0 && !segment.startsWith("$")), {
    message: "a masking path must be dot-separated field names that do not start with $",
  })
  // The masking stage is built from plain objects, where this name sets the prototype instead of a field.
  .refine((path) => !path.split(".").includes("__proto__"), { message: 'a masking path cannot use "__proto__" as a field name' });

const ruleMap = z.record(z.string().min(1), z.array(fieldPath));

const databaseSchema = z
  .strictObject({
    collections: ruleMap.optional(),
    views: ruleMap.optional(),
  })
  .nullable();

const port = z.number().int().min(1).max(65_535);

// One object with two optional members (rather than a union) so a mistake in
// either member is reported precisely instead of as a generic union failure.
const proxySchema = z
  .strictObject({
    socks5: z
      .strictObject({
        host: z.string().min(1),
        port,
        username: z.string().optional(),
        password: z.string().optional(),
      })
      .optional(),
    ssh: z
      .strictObject({
        // Passed to ssh as the destination argument, so it must not read as an option.
        host: z.string().regex(/^[^\s-][^\s]*$/, "the ssh host must be a Host name from the ssh config, without spaces or a leading -"),
      })
      .optional(),
  })
  .refine((proxy) => (proxy.socks5 ? 1 : 0) + (proxy.ssh ? 1 : 0) === 1, {
    message: "set exactly one of socks5 or ssh",
  });

const connectionSchema = z.strictObject({
  name: z.string().refine((name) => name.trim().length > 0, { message: "a connection name must not be empty" }),
  uri: z.string().refine((uri) => /^mongodb(\+srv)?:\/\//.test(uri), {
    message: "the connection string must start with mongodb:// or mongodb+srv://",
  }),
  databases: z.record(z.string().min(1), databaseSchema),
  proxy: proxySchema.optional(),
});

const positiveInt = z.number().int().positive();

// MCP clients start the server from an unpredictable working directory, so relative paths would be ambiguous.
const localPath = z.string().regex(/^(\/|~\/)/, "use an absolute path or one that starts with ~/");

const configSchema = z.strictObject({
  connections: z.array(connectionSchema).min(1),
  limits: z
    .strictObject({
      defaultLimit: positiveInt.optional(),
      maxLimit: positiveInt.optional(),
      maxResponseBytes: positiveInt.optional(),
      maxTimeMS: positiveInt.optional(),
    })
    .optional(),
  ssh: z
    .strictObject({
      sshPath: localPath.optional(),
      configFile: localPath.optional(),
      knownHostsFile: localPath.optional(),
    })
    .optional(),
});

/** Reads and validates the server config file. */
export function loadConfig(path: string, env: Record<string, string | undefined>): ServerConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ConfigError(`Cannot read the config file at ${path}.`);
  }
  return parseConfig(text, env);
}

/** Parses config text, filling `${NAME}` references from the environment. */
export function parseConfig(text: string, env: Record<string, string | undefined>): ServerConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    // The YAML library quotes the offending source line, which may hold a secret.
    const where = error instanceof YAMLParseError && error.linePos ? ` (line ${error.linePos[0].line})` : "";
    throw new ConfigError(`The config file is not valid YAML${where}.`);
  }

  const parsed = configSchema.safeParse(interpolate(raw, env));
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${formatPath(issue.path)}: ${issue.message}`);
    throw new ConfigError(`The config file is invalid:\n- ${problems.join("\n- ")}`);
  }

  const seen = new Set<string>();
  const connections = parsed.data.connections.map((connection, index): ConnectionConfig => {
    if (seen.has(connection.name)) throw new ConfigError(`Duplicate connection name "${connection.name}".`);
    seen.add(connection.name);

    const databases: Record<string, DatabaseRules> = {};
    for (const [db, rules] of Object.entries(connection.databases)) {
      if (FORBIDDEN_DATABASES.has(db)) {
        throw new ConfigError(`connections[${index}] ("${connection.name}"): the "${db}" database cannot be configured.`);
      }
      const collections = rules?.collections ?? {};
      const views = rules?.views ?? {};
      for (const name of [...Object.keys(collections), ...Object.keys(views)]) {
        if (name.startsWith("system.")) {
          throw new ConfigError(`connections[${index}] ("${connection.name}"): "${db}.${name}" is a system collection and cannot be configured.`);
        }
        if (name in collections && name in views) {
          throw new ConfigError(`connections[${index}] ("${connection.name}"): "${db}.${name}" is listed as both a collection and a view.`);
        }
      }
      databases[db] = { collections, views };
    }

    const proxy: ProxyConfig | undefined = connection.proxy?.socks5
      ? { kind: "socks5", ...definedOnly(connection.proxy.socks5) }
      : connection.proxy?.ssh
        ? { kind: "ssh", host: connection.proxy.ssh.host }
        : undefined;
    return { name: connection.name, uri: connection.uri, databases, ...(proxy ? { proxy } : {}) };
  });

  const limits = { ...DEFAULT_LIMITS, ...definedOnly(parsed.data.limits ?? {}) };
  if (limits.defaultLimit > limits.maxLimit) {
    throw new ConfigError("limits.defaultLimit must not be larger than limits.maxLimit.");
  }

  return { connections, limits, ssh: definedOnly(parsed.data.ssh ?? {}) };
}

function interpolate(value: unknown, env: Record<string, string | undefined>): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
      const resolved = env[name];
      if (resolved === undefined) {
        throw new ConfigError(`The config refers to the environment variable ${name}, which is not set.`);
      }
      return resolved;
    });
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, env));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        // A plain object cannot hold this key as data; a rule under it would be dropped silently.
        if (key === "__proto__") throw new ConfigError('The config uses "__proto__" as a name, which is not supported.');
        return [key, interpolate(item, env)];
      }),
    );
  }
  return value;
}

function formatPath(path: PropertyKey[]): string {
  return path.reduce<string>(
    (out, key) => (typeof key === "number" ? `${out}[${key}]` : out ? `${out}.${String(key)}` : String(key)),
    "",
  ) || "(root)";
}

function definedOnly<T extends object>(value: T): { [K in keyof T]-?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as {
    [K in keyof T]-?: Exclude<T[K], undefined>;
  };
}
