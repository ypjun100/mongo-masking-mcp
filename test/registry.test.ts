import { describe, expect, test } from "vitest";
import type { MongoClient } from "mongodb";
import { MongoServerSelectionError } from "mongodb";
import { ConnectionRegistry, clientOptions } from "../src/connection/registry.js";
import type { ConnectionConfig } from "../src/config/config.js";

const HOST = "db.internal.example.com";

function connection(name: string, databases: string[] = ["app"]): ConnectionConfig {
  return {
    name,
    uri: `mongodb://user:secret@${HOST}:27017`,
    databases: Object.fromEntries(databases.map((db) => [db, { collections: {}, views: {} }])),
  };
}

/** A stand-in client that reports a fixed server version, or fails to connect. */
function fakeClient(version: string, connectError?: Error) {
  let connects = 0;
  let closed = false;
  const client = {
    async connect() {
      connects += 1;
      if (connectError) throw connectError;
      return client;
    },
    db() {
      return { command: async () => ({ version }) };
    },
    async close() {
      closed = true;
    },
  };
  return {
    client: client as unknown as MongoClient,
    get connects() {
      return connects;
    },
    get closed() {
      return closed;
    },
  };
}

describe("driver options per connection", () => {
  test("a direct connection sets no proxy", () => {
    expect(clientOptions(connection("prod"))).not.toHaveProperty("proxyHost");
  });

  test("a SOCKS5 connection hands its proxy and credentials to the driver", () => {
    const options = clientOptions({
      ...connection("prod"),
      proxy: { kind: "socks5", host: "127.0.0.1", port: 1080, username: "tester", password: "secret" },
    });
    expect(options).toMatchObject({ proxyHost: "127.0.0.1", proxyPort: 1080, proxyUsername: "tester", proxyPassword: "secret" });
  });

  test("a SOCKS5 proxy without credentials sets none", () => {
    const options = clientOptions({ ...connection("prod"), proxy: { kind: "socks5", host: "127.0.0.1", port: 1080 } });
    expect(options).toMatchObject({ proxyHost: "127.0.0.1", proxyPort: 1080 });
    expect(options).not.toHaveProperty("proxyUsername");
    expect(options).not.toHaveProperty("proxyPassword");
  });
});

describe("connection registry", () => {
  test("lists connections by name and tells them apart", async () => {
    const clients = { prod: fakeClient("7.0.34"), staging: fakeClient("8.0.0") };
    const registry = new ConnectionRegistry([connection("prod"), connection("staging")], {
      createClient: (c) => clients[c.name as keyof typeof clients].client,
    });

    expect(registry.names()).toEqual(["prod", "staging"]);
    expect(await registry.client("staging")).toBe(clients.staging.client);
    expect(await registry.client("prod")).toBe(clients.prod.client);
  });

  test("connects once and reuses the client", async () => {
    const fake = fakeClient("7.0.34");
    const registry = new ConnectionRegistry([connection("prod")], { createClient: () => fake.client });
    await registry.client("prod");
    await registry.client("prod");
    expect(fake.connects).toBe(1);
  });

  test("rejects an unknown connection name and lists the available ones", () => {
    const registry = new ConnectionRegistry([connection("prod")], { createClient: () => fakeClient("7.0.0").client });
    expect(() => registry.get("production")).toThrow(/Unknown connection "production"\. Available connections: prod/);
  });

  test("allows only the configured databases", () => {
    const registry = new ConnectionRegistry([connection("prod", ["app"])], { createClient: () => fakeClient("7.0.0").client });
    expect(registry.database("prod", "app").name).toBe("app");
    expect(() => registry.database("prod", "billing")).toThrow(/"billing" is not available on connection "prod"/);
    expect(() => registry.database("prod", "admin")).toThrow(/"admin" is not available/);
  });

  test("refuses an unsupported server version and closes the client", async () => {
    const fake = fakeClient("6.0.4");
    const registry = new ConnectionRegistry([connection("prod")], { createClient: () => fake.client });
    await expect(registry.client("prod")).rejects.toThrow(/MongoDB 6\.0\.4 is not supported/);
    expect(fake.closed).toBe(true);
  });

  test("refuses an ssh connection with the reason when OpenSSH is unusable, and retries later", async () => {
    let attempts = 0;
    const registry = new ConnectionRegistry(
      [{ ...connection("behind-bastion"), proxy: { kind: "ssh", host: "bastion" } }, connection("direct")],
      {
        createClient: () => fakeClient("7.0.0").client,
        createOpenSsh: async () => {
          attempts += 1;
          throw new Error("SSH proxies need OpenSSH 7.3 or newer, but ssh reports OpenSSH_7.2p2.");
        },
      },
    );
    expect(registry.usesSsh()).toBe(true);
    expect(await registry.prepareSsh()).toMatch(/OpenSSH 7\.3/);
    await expect(registry.client("behind-bastion")).rejects.toThrow(/^Connection "behind-bastion": SSH proxies need OpenSSH 7\.3/);
    expect(attempts).toBe(2);
    // Connections without an ssh proxy are unaffected.
    expect(await registry.client("direct")).toBeDefined();
  });

  test("reports an unreachable server without its address and retries on the next call", async () => {
    const topology = { error: undefined, servers: new Map(), type: "Unknown" };
    const error = new MongoServerSelectionError(`connect ECONNREFUSED ${HOST}:27017`, topology as never);
    let fail = true;
    const failing = fakeClient("7.0.0", error);
    const working = fakeClient("7.0.0");
    const registry = new ConnectionRegistry([connection("prod")], {
      createClient: () => (fail ? failing.client : working.client),
    });

    const message = await registry.client("prod").then(
      () => "",
      (e: Error) => e.message,
    );
    expect(message).toMatch(/Could not reach the MongoDB server for connection "prod"/);
    expect(message).not.toContain(HOST);

    fail = false;
    expect(await registry.client("prod")).toBe(working.client);
  });
});
