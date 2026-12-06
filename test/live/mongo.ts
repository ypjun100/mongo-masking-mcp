import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MongoClient } from "mongodb";

const exec = promisify(execFile);

/**
 * Official image used when a live test does not ask for a specific version.
 * MongoDB 7.0 starts on every Docker kernel; 8.0 and newer refuse to start on
 * Linux 6.19 up to 7.0.13 (SERVER-121912), which some Docker Desktop releases ship.
 */
export const DEFAULT_MONGO_IMAGE = "mongo:7.0.34-jammy";

export interface MongoContainer {
  image: string;
  /** Direct connection string to the container through a loopback port. */
  uri: string;
  stop(): Promise<void>;
}

/** Starts a pinned MongoDB container on a random loopback port and waits until it answers. */
export async function startMongo(
  image: string = process.env.MONGO_IMAGE ?? DEFAULT_MONGO_IMAGE,
  mongodArgs: string[] = [],
): Promise<MongoContainer> {
  const { stdout } = await exec("docker", ["run", "-d", "--rm", "-p", "127.0.0.1::27017", image, ...mongodArgs]);
  const id = stdout.trim();
  const stop = async () => {
    await exec("docker", ["rm", "-f", id]).catch(() => undefined);
  };

  try {
    const { stdout: mapping } = await exec("docker", ["port", id, "27017/tcp"]);
    const port = mapping.trim().split("\n")[0]?.split(":").pop();
    if (!port) throw new Error(`docker did not report a port for ${image}`);
    const uri = `mongodb://127.0.0.1:${port}/?directConnection=true`;
    await waitUntilReady(uri);
    return { image, uri, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function waitUntilReady(uri: string, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 1_000 });
    try {
      await client.db("admin").command({ ping: 1 });
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      await client.close().catch(() => undefined);
    }
  }
}
