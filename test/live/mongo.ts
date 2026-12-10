import { startContainer, waitForLog, type Container } from "./docker.js";

/**
 * Official image used when a live test does not ask for a specific version.
 * MongoDB 7.0 starts on every Docker kernel; 8.0 and newer refuse to start on
 * Linux 6.19 up to 7.0.13 (SERVER-121912), which some Docker Desktop releases ship.
 */
export const DEFAULT_MONGO_IMAGE = "mongo:7.0.34-jammy";

export interface MongoOptions {
  image?: string;
  network?: string;
  /** Hostname other containers (and proxies) use to reach this server. */
  alias?: string;
  /** Publish the server on a host loopback port (default true). */
  publish?: boolean;
  mounts?: Record<string, string>;
  /** Container environment, e.g. MONGO_INITDB_ROOT_USERNAME to turn on authentication. */
  env?: Record<string, string>;
  mongodArgs?: string[];
}

export interface MongoContainer {
  image: string;
  container: Container;
  /** Direct connection string through the host loopback port; empty when the server is not published. */
  uri: string;
  stop(): Promise<void>;
}

/** Starts a pinned MongoDB container and waits until it accepts connections. */
export async function startMongo(options: MongoOptions = {}): Promise<MongoContainer> {
  const image = options.image ?? process.env.MONGO_IMAGE ?? DEFAULT_MONGO_IMAGE;
  const publish = options.publish ?? true;
  const container = await startContainer({
    image,
    ...(options.network ? { network: options.network } : {}),
    ...(options.alias ? { alias: options.alias } : {}),
    ...(publish ? { publish: [27017] } : {}),
    ...(options.mounts ? { mounts: options.mounts } : {}),
    ...(options.env ? { env: options.env } : {}),
    args: options.mongodArgs ?? [],
  });

  try {
    // With a root user the image first runs a temporary server to create it, then restarts.
    await waitForLog(container, options.env?.MONGO_INITDB_ROOT_USERNAME ? "MongoDB init process complete" : "Waiting for connections");
    if (options.env?.MONGO_INITDB_ROOT_USERNAME) await waitForLog(container, "Waiting for connections", 120_000, 2);
    const uri = publish ? `mongodb://127.0.0.1:${await container.hostPort(27017)}/?directConnection=true` : "";
    return { image, container, uri, stop: () => container.stop() };
  } catch (error) {
    await container.stop();
    throw error;
  }
}
