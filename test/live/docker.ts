import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function docker(args: string[]): Promise<string> {
  const { stdout } = await exec("docker", args, { maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

export function uniqueName(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

export interface Network {
  name: string;
  remove(): Promise<void>;
}

export async function createNetwork(): Promise<Network> {
  const name = uniqueName("mmcp-net");
  await docker(["network", "create", name]);
  return { name, remove: () => docker(["network", "rm", name]).then(() => undefined, () => undefined) };
}

export interface ContainerOptions {
  image: string;
  network?: string;
  /** Name other containers on the network use to reach this one. */
  alias?: string;
  /** Container ports to publish on a random loopback port of the host. */
  publish?: number[];
  /** Container port → fixed host loopback port, kept across container restarts. */
  publishFixed?: Record<number, number>;
  /** Host path → container path bind mounts. */
  mounts?: Record<string, string>;
  env?: Record<string, string>;
  entrypoint?: string;
  args?: string[];
}

export interface Container {
  id: string;
  /** Loopback port on the host that forwards to a published container port. */
  hostPort(containerPort: number): Promise<number>;
  logs(): Promise<string>;
  stop(): Promise<void>;
}

export async function startContainer(options: ContainerOptions): Promise<Container> {
  const args = ["run", "-d"];
  if (options.network) args.push("--network", options.network);
  if (options.alias) args.push("--network-alias", options.alias);
  for (const port of options.publish ?? []) args.push("-p", `127.0.0.1::${port}`);
  for (const [port, hostPort] of Object.entries(options.publishFixed ?? {})) args.push("-p", `127.0.0.1:${hostPort}:${port}`);
  for (const [host, target] of Object.entries(options.mounts ?? {})) args.push("-v", `${host}:${target}`);
  for (const [key, value] of Object.entries(options.env ?? {})) args.push("-e", `${key}=${value}`);
  if (options.entrypoint) args.push("--entrypoint", options.entrypoint);
  args.push(options.image, ...(options.args ?? []));

  const id = await docker(args);
  return {
    id,
    async hostPort(containerPort) {
      const mapping = await docker(["port", id, `${containerPort}/tcp`]);
      const port = Number(mapping.split("\n")[0]?.split(":").pop());
      if (!Number.isInteger(port)) throw new Error(`container ${id} does not publish ${containerPort}`);
      return port;
    },
    async logs() {
      const { stdout, stderr } = await exec("docker", ["logs", id], { maxBuffer: 16 * 1024 * 1024 });
      return `${stdout}${stderr}`;
    },
    // -v also removes the anonymous volumes the image declares (mongo: /data/db and /data/configdb).
    stop: () => docker(["rm", "-f", "-v", id]).then(() => undefined, () => undefined),
  };
}

/** Polls the container log until `text` shows up; fails early if the container exits. */
export async function waitForLog(container: Container, text: string, timeoutMs = 120_000, occurrences = 1): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const logs = await container.logs().catch(() => "");
    if (logs.split(text).length - 1 >= occurrences) return;
    const state = await docker(["inspect", "-f", "{{.State.Running}}", container.id]).catch(() => "false");
    if (state !== "true") throw new Error(`container exited before "${text}":\n${logs.slice(-2000)}`);
    if (Date.now() > deadline) throw new Error(`timed out waiting for "${text}":\n${logs.slice(-2000)}`);
    await sleep(300);
  }
}

/** Waits until a TCP port on the host accepts connections. */
export async function waitForPort(port: number, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port }, () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (open) return;
    if (Date.now() > deadline) throw new Error(`port ${port} did not open`);
    await sleep(300);
  }
}

/**
 * Collects the cleanup of every started resource as soon as it starts, so a
 * setup that fails halfway still leaves no container, network or file behind.
 */
export class Resources {
  readonly #cleanups: Array<() => Promise<unknown>> = [];

  add(cleanup: () => Promise<unknown>): void {
    this.#cleanups.push(cleanup);
  }

  async track<T extends { stop(): Promise<void> }>(started: Promise<T>): Promise<T> {
    const resource = await started;
    this.add(() => resource.stop());
    return resource;
  }

  /** Starts several resources at once and waits for all to settle before reporting a failure. */
  async all<T extends readonly { stop(): Promise<void> }[]>(starts: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
    const results = await Promise.allSettled(starts.map((start) => this.track(start)));
    const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failure) throw failure.reason;
    return results.map((result) => (result as PromiseFulfilledResult<unknown>).value) as unknown as T;
  }

  /** Releases everything in reverse start order: containers before the networks and files they use. */
  async release(): Promise<void> {
    for (const cleanup of this.#cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
