import { describe, expect, test } from "vitest";
import { parseConfig } from "../src/config/config.js";

const SECRET = "s3cr3t-password";
const HOST = "db.internal.example.com";

const minimal = `
connections:
  - name: prod
    uri: mongodb://${HOST}:27017
    databases:
      app:
`;

describe("config", () => {
  test("reads named connections, their database scope and masking rules", () => {
    const config = parseConfig(
      `
connections:
  - name: prod
    uri: \${PROD_URI}
    databases:
      app:
        collections:
          users: [email, contact.phone]
        views:
          user_summary: [email]
          public_stats: []
      analytics:
  - name: staging
    uri: mongodb+srv://cluster.example.net
    databases:
      app:
`,
      { PROD_URI: `mongodb://admin:${SECRET}@${HOST}:27017` },
    );

    expect(config.connections.map((c) => c.name)).toEqual(["prod", "staging"]);
    const prod = config.connections[0]!;
    expect(prod.uri).toBe(`mongodb://admin:${SECRET}@${HOST}:27017`);
    expect(Object.keys(prod.databases)).toEqual(["app", "analytics"]);
    expect(prod.databases.app!.collections).toEqual({ users: ["email", "contact.phone"] });
    expect(prod.databases.app!.views).toEqual({ user_summary: ["email"], public_stats: [] });
    expect(prod.databases.analytics).toEqual({ collections: {}, views: {} });
  });

  test("applies the default result limits", () => {
    expect(parseConfig(minimal, {}).limits).toEqual({
      defaultLimit: 20,
      maxLimit: 100,
      maxResponseBytes: 100 * 1024,
      maxTimeMS: 30_000,
    });
  });

  test("lets the config override the result limits", () => {
    const config = parseConfig(`${minimal}limits:\n  maxLimit: 500\n  maxTimeMS: 5000\n`, {});
    expect(config.limits.maxLimit).toBe(500);
    expect(config.limits.maxTimeMS).toBe(5000);
    expect(config.limits.defaultLimit).toBe(20);
  });

  test("rejects duplicate connection names", () => {
    const text = `
connections:
  - name: prod
    uri: mongodb://a
    databases: { app: }
  - name: prod
    uri: mongodb://b
    databases: { app: }
`;
    expect(() => parseConfig(text, {})).toThrow(/duplicate connection name "prod"/i);
  });

  test("rejects an empty or blank connection name", () => {
    const blank = `
connections:
  - name: "  "
    uri: mongodb://a
    databases: { app: }
`;
    expect(() => parseConfig(blank, {})).toThrow(/name/);
  });

  test("names the missing environment variable without printing other values", () => {
    expect(() => parseConfig(`connections:\n  - name: prod\n    uri: \${MISSING_URI}\n    databases: { app: }\n`, {})).toThrow(
      /MISSING_URI/,
    );
  });

  test("never echoes the connection string or secrets in errors", () => {
    const text = `
connections:
  - name: prod
    uri: mongodb://admin:${SECRET}@${HOST}:27017
    databases: { app: }
    proxy:
      socks5: { host: ${HOST}, port: "not-a-port", password: ${SECRET} }
`;
    let message = "";
    try {
      parseConfig(text, {});
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/port/);
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain(HOST);
  });

  test("rejects a connection string that is not a MongoDB URI without echoing it", () => {
    const text = `connections:\n  - name: prod\n    uri: https://${HOST}/${SECRET}\n    databases: { app: }\n`;
    expect(() => parseConfig(text, {})).toThrow(/mongodb:\/\/ or mongodb\+srv:\/\//);
    try {
      parseConfig(text, {});
    } catch (error) {
      expect((error as Error).message).not.toContain(SECRET);
    }
  });

  test("refuses the admin, local and config databases", () => {
    for (const db of ["admin", "local", "config"]) {
      const text = `connections:\n  - name: prod\n    uri: mongodb://a\n    databases: { ${db}: }\n`;
      expect(() => parseConfig(text, {})).toThrow(new RegExp(db));
    }
  });

  test("refuses system collections in masking rules", () => {
    const text = `connections:\n  - name: prod\n    uri: mongodb://a\n    databases:\n      app:\n        collections:\n          system.views: [a]\n`;
    expect(() => parseConfig(text, {})).toThrow(/system\./);
  });

  test("rejects unknown keys so a typo cannot silently disable a rule", () => {
    const text = `connections:\n  - name: prod\n    uri: mongodb://a\n    databases:\n      app:\n        collection:\n          users: [email]\n`;
    expect(() => parseConfig(text, {})).toThrow(/collection/);
  });

  test("accepts an ssh proxy by Host name and refuses one that would read as an ssh option", () => {
    const withSsh = (host: string) =>
      `connections:\n  - name: prod\n    uri: mongodb://db:27017\n    databases: { app: }\n    proxy:\n      ssh: { host: "${host}" }\n`;
    expect(parseConfig(withSsh("bastion-prod"), {}).connections[0]!.proxy).toEqual({ kind: "ssh", host: "bastion-prod" });
    expect(() => parseConfig(withSsh("-oProxyCommand=evil"), {})).toThrow(/ssh host/);
    expect(() => parseConfig(withSsh("two words"), {})).toThrow(/ssh host/);
  });

  test("rejects a proxy that sets both socks5 and ssh", () => {
    const text = `connections:\n  - name: prod\n    uri: mongodb://db\n    databases: { app: }\n    proxy:\n      ssh: { host: b }\n      socks5: { host: h, port: 1080 }\n`;
    expect(() => parseConfig(text, {})).toThrow(/exactly one of socks5 or ssh/);
  });

  test("rejects masking paths that are empty or start with $", () => {
    const text = `connections:\n  - name: prod\n    uri: mongodb://a\n    databases:\n      app:\n        collections:\n          users: ["$email"]\n`;
    expect(() => parseConfig(text, {})).toThrow(/path/i);
  });

  test.each(["__proto__", "contact.__proto__"])("rejects the masking path %s", (path) => {
    const text = `connections:\n  - name: prod\n    uri: mongodb://a\n    databases:\n      app:\n        collections:\n          users: ["${path}"]\n`;
    expect(() => parseConfig(text, {})).toThrow(/"__proto__" as a field name/);
  });
});
