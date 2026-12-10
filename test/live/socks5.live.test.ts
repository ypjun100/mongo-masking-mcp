import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { ConnectionConfig } from "../../src/config/config.js";
import { ConnectionRegistry } from "../../src/connection/registry.js";
import { createNetwork, Resources } from "./docker.js";
import { startMongo } from "./mongo.js";
import { startSocks5Proxy } from "./socks.js";
import { createTestCertificates } from "./tls.js";

const databases = { app: { collections: {}, views: {} } };
const resources = new Resources();
let registry: ConnectionRegistry;

beforeAll(async () => {
  const network = await createNetwork();
  resources.add(() => network.remove());
  const certs = await createTestCertificates(["mongo-tls"]);
  resources.add(() => certs.cleanup());

  const [plain, , proxy] = await resources.all([
    // Published so a direct connection can reach it too; its network alias only resolves through the proxy.
    startMongo({ network: network.name, alias: "mongo-plain" }),
    startMongo({
      network: network.name,
      alias: "mongo-tls",
      publish: false,
      mounts: { [certs.dir]: "/certs" },
      mongodArgs: [
        "--tlsMode", "requireTLS",
        "--tlsCertificateKeyFile", "/certs/server.pem",
        "--tlsCAFile", "/certs/ca.crt",
        "--tlsAllowConnectionsWithoutCertificates",
      ],
    }),
    startSocks5Proxy(network.name),
  ] as const);

  const viaProxy = (password = proxy.password) => ({
    kind: "socks5" as const,
    host: "127.0.0.1",
    port: proxy.port,
    username: proxy.username,
    password,
  });
  const connections: ConnectionConfig[] = [
    { name: "direct", uri: plain.uri, databases },
    { name: "proxied", uri: "mongodb://mongo-plain:27017/?directConnection=true", databases, proxy: viaProxy() },
    { name: "bad-proxy-password", uri: "mongodb://mongo-plain:27017/?directConnection=true", databases, proxy: viaProxy("wrong") },
    {
      name: "proxied-tls",
      uri: `mongodb://mongo-tls:27017/?directConnection=true&tls=true&tlsCAFile=${encodeURIComponent(certs.caFile)}`,
      databases,
      proxy: viaProxy(),
    },
    { name: "proxied-tls-untrusted", uri: "mongodb://mongo-tls:27017/?directConnection=true&tls=true", databases, proxy: viaProxy() },
  ];
  registry = new ConnectionRegistry(connections);
});

afterAll(async () => {
  await registry?.closeAll();
  await resources.release();
});

const ping = async (name: string) => (await (await registry.client(name)).db("app").command({ ping: 1 })).ok;

describe("SOCKS5 proxy per connection", () => {
  test("reaches a server that only the proxy can resolve", async () => {
    expect(await ping("proxied")).toBe(1);
  });

  test("keeps direct and proxied connections on their own paths", async () => {
    expect(await ping("direct")).toBe(1);
    expect(await ping("proxied")).toBe(1);
  });

  test("refuses to connect when the proxy rejects the credentials", async () => {
    await expect(ping("bad-proxy-password")).rejects.toThrow(/connection "bad-proxy-password"/);
  });

  test("verifies the MongoDB server certificate through the proxy", async () => {
    expect(await ping("proxied-tls")).toBe(1);
  });

  test("refuses a server certificate the client does not trust", async () => {
    await expect(ping("proxied-tls-untrusted")).rejects.toThrow(/connection "proxied-tls-untrusted"/);
  });
});
