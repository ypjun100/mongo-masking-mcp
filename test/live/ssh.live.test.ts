import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SocksClient } from "socks";
import type { ConnectionConfig } from "../../src/config/config.js";
import { ConnectionRegistry } from "../../src/connection/registry.js";
import { OpenSsh } from "../../src/ssh/openssh.js";
import { SshSocksBridge } from "../../src/ssh/socks-bridge.js";
import { createNetwork, docker, Resources, sleep } from "./docker.js";
import { startMongo } from "./mongo.js";
import { freePort, generateKeyPair, signHostKey, startSshd, type Sshd } from "./sshd.js";
import { createTestCertificates, type TestCertificates } from "./tls.js";

const exec = promisify(execFile);
const databases = { app: { collections: {}, views: {} } };
const resources = new Resources();
const registries: ConnectionRegistry[] = [];

let dir: string;
let certs: TestCertificates;
let bastion1: Sshd;
let bastion2: Sshd;
let bastionCert: Sshd;
let b1Keys: Record<string, string>;
let b2Keys: Record<string, string>;
let caPublicKey: string;
let userConfig: string;
let controlDirsBefore: Set<string>;

const rsUri = "mongodb://mongo-rs:27017/?replicaSet=rs0";

async function controlDirs(): Promise<Set<string>> {
  return new Set((await readdir("/tmp")).filter((name) => name.startsWith("mmcp-ssh-")));
}

/** A registry whose OpenSSH client trusts exactly `knownHosts`. */
async function registryWith(knownHosts: string[], connections: ConnectionConfig[]): Promise<{ registry: ConnectionRegistry; knownHostsFile: string }> {
  const knownHostsFile = join(dir, `known_hosts_${registries.length}`);
  await writeFile(knownHostsFile, knownHosts.map((line) => `${line}\n`).join(""));
  const registry = new ConnectionRegistry(connections, { ssh: { configFile: userConfig, knownHostsFile } });
  registries.push(registry);
  return { registry, knownHostsFile };
}

const viaSsh = (name: string, host: string, uri = rsUri): ConnectionConfig => ({
  name,
  uri,
  databases,
  proxy: { kind: "ssh", host },
});

async function ping(registry: ConnectionRegistry, name: string): Promise<number> {
  const client = await registry.client(name);
  return (await client.db("app").command({ ping: 1 })).ok;
}

async function sshdConnections(bastion: Sshd): Promise<number> {
  const output = await docker(["exec", bastion.container.id, "sh", "-c", "netstat -tn | grep ':22 ' | grep -c ESTABLISHED || true"]);
  return Number(output.trim());
}

beforeAll(async () => {
  controlDirsBefore = await controlDirs();
  dir = await mkdtemp(join(tmpdir(), "mmcp-ssh-test-"));
  resources.add(() => rm(dir, { recursive: true, force: true }));
  const network = await createNetwork();
  resources.add(() => network.remove());
  certs = await createTestCertificates(["mongo-tls"]);
  resources.add(() => certs.cleanup());

  const user = await generateKeyPair(dir, "id_user");
  const ca = await generateKeyPair(dir, "host_ca");
  caPublicKey = ca.publicKey;
  const certHost = await generateKeyPair(dir, "cert_host_key");
  const [p1, p3] = [await freePort(), await freePort()];
  const certificate = await signHostKey(ca.privateKeyPath, `${certHost.privateKeyPath}.pub`, ["127.0.0.1"]);

  let rs;
  [rs, , bastion1, bastion2, bastionCert] = await resources.all([
    startMongo({ network: network.name, alias: "mongo-rs", publish: false, mongodArgs: ["--replSet", "rs0", "--bind_ip_all"] }),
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
    startSshd({ network: network.name, alias: "bastion1", authorizedKey: user.publicKey, hostPort: p1 }),
    startSshd({ network: network.name, alias: "bastion2", authorizedKey: user.publicKey }),
    startSshd({
      network: network.name,
      alias: "bastion-cert",
      authorizedKey: user.publicKey,
      hostPort: p3,
      hostKey: { privateKey: await readFile(certHost.privateKeyPath, "utf8"), certificate },
    }),
  ] as const);

  await docker(["exec", rs.container.id, "mongosh", "--quiet", "--eval", 'rs.initiate({_id:"rs0",members:[{_id:0,host:"mongo-rs:27017"}]})']);
  for (let i = 0; ; i++) {
    const primary = await docker(["exec", rs.container.id, "mongosh", "--quiet", "--eval", "db.hello().isWritablePrimary"]).catch(() => "");
    if (primary.trim() === "true") break;
    if (i > 60) throw new Error("replica set did not elect a primary");
    await sleep(500);
  }

  b1Keys = await bastion1.hostKeys();
  b2Keys = await bastion2.hostKeys();

  const identity = [`  User tester`, `  IdentityFile ${user.privateKeyPath}`, `  IdentitiesOnly yes`];
  const hopConfig = join(dir, "hop_config");
  await writeFile(
    hopConfig,
    [`Host b1`, `  HostName 127.0.0.1`, `  Port ${p1}`, ...identity, `  StrictHostKeyChecking yes`, `  UserKnownHostsFile ${join(dir, "hop_known_hosts")}`, ""].join("\n"),
  );
  await writeFile(join(dir, "hop_known_hosts"), `[127.0.0.1]:${p1} ${b1Keys["ssh-ed25519"]}\n`);

  userConfig = join(dir, "config");
  await writeFile(
    userConfig,
    [
      `Host b1`, `  HostName 127.0.0.1`, `  Port ${p1}`, ...identity,
      `Host b1-lax`, `  HostName 127.0.0.1`, `  Port ${p1}`, ...identity, `  StrictHostKeyChecking no`,
      `Host b1-accept-new`, `  HostName 127.0.0.1`, `  Port ${p1}`, ...identity, `  StrictHostKeyChecking accept-new`,
      `Host b2`, `  HostName bastion2`, ...identity, `  ProxyJump b1`,
      `Host b2-command`, `  HostName bastion2`, ...identity, `  ProxyCommand ssh -F ${hopConfig} -W %h:%p b1`,
      `Host bcert`, `  HostName 127.0.0.1`, `  Port ${p3}`, ...identity,
      "",
    ].join("\n"),
  );
});

afterAll(async () => {
  for (const registry of registries) await registry.closeAll();
  await resources.release();
});

describe("ssh proxy through the system OpenSSH client", () => {
  let trusted: ConnectionRegistry;
  let trustedKnownHosts: string;

  beforeAll(async () => {
    const created = await registryWith(
      [`[127.0.0.1]:${bastion1.hostPort} ${b1Keys["ssh-ed25519"]}`, `bastion2 ${b2Keys["ssh-ed25519"]}`],
      [
        viaSsh("rs-via-b1", "b1"),
        viaSsh("tls-via-b1", "b1", `mongodb://mongo-tls:27017/?directConnection=true&tls=true&tlsCAFile=${encodeURIComponent(certs.caFile)}`),
        viaSsh("tls-untrusted-via-b1", "b1", "mongodb://mongo-tls:27017/?directConnection=true&tls=true"),
        viaSsh("rs-via-b2", "b2"),
        viaSsh("rs-via-command", "b2-command"),
      ],
    );
    trusted = created.registry;
    trustedKnownHosts = created.knownHostsFile;
  });

  test("discovers the replica set behind the jump host", async () => {
    const client = await trusted.client("rs-via-b1");
    const hello = await client.db("app").command({ hello: 1 });
    expect(hello.setName).toBe("rs0");
    expect(hello.isWritablePrimary).toBe(true);
  });

  test("verifies the MongoDB server certificate through the tunnel", async () => {
    expect(await ping(trusted, "tls-via-b1")).toBe(1);
    await expect(ping(trusted, "tls-untrusted-via-b1")).rejects.toThrow(/connection "tls-untrusted-via-b1"/);
  });

  test("goes through two ProxyJump hops and through a ProxyCommand hop", async () => {
    expect(await ping(trusted, "rs-via-b2")).toBe(1);
    expect(await ping(trusted, "rs-via-command")).toBe(1);
  });

  test("shares one SSH session for every connection to the same jump host", async () => {
    const client = await trusted.client("rs-via-b1");
    const collection = client.db("app").collection("sharing");
    await collection.insertOne({ n: 1 });
    const before = await sshdConnections(bastion1);
    // Slow parallel queries make the driver open more pooled connections through the tunnel.
    await Promise.all(Array.from({ length: 8 }, () => collection.find({ $where: "sleep(300) || true" }).toArray()));
    expect(await sshdConnections(bastion1)).toBe(before);
  });

  test("never writes to known_hosts", async () => {
    expect(await readFile(trustedKnownHosts, "utf8")).toBe(`[127.0.0.1]:${bastion1.hostPort} ${b1Keys["ssh-ed25519"]}\nbastion2 ${b2Keys["ssh-ed25519"]}\n`);
  });

  test("recovers on the next query after the jump host restarts", async () => {
    expect(await ping(trusted, "rs-via-b1")).toBe(1);
    await bastion1.restart();
    let result: number | undefined;
    for (let attempt = 0; attempt < 5 && result === undefined; attempt++) {
      result = await ping(trusted, "rs-via-b1").catch(async () => {
        await sleep(2_000);
        return undefined;
      });
    }
    expect(result).toBe(1);
  });
});

describe("host key checks", () => {
  test("refuses a jump host whose key is not in known_hosts, whatever the user config says", async () => {
    const { registry, knownHostsFile } = await registryWith([], [viaSsh("strict", "b1"), viaSsh("lax", "b1-lax"), viaSsh("accept-new", "b1-accept-new")]);
    for (const name of ["strict", "lax", "accept-new"]) {
      await expect(registry.client(name)).rejects.toThrow(`Connection "${name}": SSH host key verification failed.`);
    }
    expect(await readFile(knownHostsFile, "utf8")).toBe("");
  });

  test("refuses a jump host whose key changed", async () => {
    const other = await generateKeyPair(dir, "other_host_key");
    const { registry } = await registryWith([`[127.0.0.1]:${bastion1.hostPort} ${other.publicKey.split(" ").slice(0, 2).join(" ")}`], [viaSsh("changed", "b1")]);
    await expect(registry.client("changed")).rejects.toThrow("SSH host key verification failed.");
  });

  test("refuses a revoked host key", async () => {
    const key = b1Keys["ssh-ed25519"]!;
    const { registry } = await registryWith([`[127.0.0.1]:${bastion1.hostPort} ${key}`, `@revoked * ${key}`], [viaSsh("revoked", "b1")]);
    await expect(registry.client("revoked")).rejects.toThrow("SSH host key verification failed.");
  });

  test("accepts a host certificate signed by a trusted CA", async () => {
    const { registry } = await registryWith([`@cert-authority [127.0.0.1]:${bastionCert.hostPort} ${caPublicKey.split(" ").slice(0, 2).join(" ")}`], [viaSsh("cert", "bcert")]);
    expect(await ping(registry, "cert")).toBe(1);
  });

  test("connects when known_hosts holds only an ECDSA key for a server that also offers Ed25519", async () => {
    const { registry } = await registryWith([`[127.0.0.1]:${bastion1.hostPort} ${b1Keys["ecdsa-sha2-nistp256"]}`], [viaSsh("ecdsa-only", "b1")]);
    expect(await ping(registry, "ecdsa-only")).toBe(1);
  });

  test("checks the host key at every ProxyJump hop", async () => {
    const { registry } = await registryWith([`[127.0.0.1]:${bastion1.hostPort} ${b1Keys["ssh-ed25519"]}`], [viaSsh("second-hop-unknown", "b2")]);
    await expect(registry.client("second-hop-unknown")).rejects.toThrow("SSH host key verification failed.");
  });
});

describe("internal SOCKS5 listener", () => {
  test("refuses connections without the per-process credentials", async () => {
    const ssh = await OpenSsh.create({ configFile: userConfig });
    const bridge = await SshSocksBridge.start(ssh, "b1");
    try {
      const attempt = (userId?: string, password?: string) =>
        SocksClient.createConnection({
          proxy: { host: bridge.host, port: bridge.port, type: 5, ...(userId ? { userId, password } : {}) },
          command: "connect",
          destination: { host: "mongo-rs", port: 27017 },
          timeout: 5_000,
        });
      await expect(attempt()).rejects.toThrow();
      await expect(attempt("guess", "wrong")).rejects.toThrow();
      const ok = await attempt(bridge.username, bridge.password);
      ok.socket.destroy();
    } finally {
      await bridge.close();
      await ssh.close();
    }
  });
});

describe("cleanup", () => {
  test("leaves no ssh process, control socket or generated file behind", async () => {
    for (const registry of registries) await registry.closeAll();
    await sleep(500);
    const { stdout } = await exec("ps", ["-axo", "command"]);
    // Forwards run as `ssh -F /tmp/mmcp-ssh-…`; shared sessions show up as `ssh: /tmp/mmcp-ssh-… [mux]`.
    const sshProcesses = stdout.split("\n").filter((line) => /^(\S*\/)?ssh[:\s]/.test(line) && line.includes("/tmp/mmcp-ssh-"));
    expect(sshProcesses).toEqual([]);
    const leftover = [...(await controlDirs())].filter((name) => !controlDirsBefore.has(name));
    expect(leftover).toEqual([]);
  });
});
