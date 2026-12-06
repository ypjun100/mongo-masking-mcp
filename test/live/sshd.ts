import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { docker, startContainer, waitForLog, waitForPort, type Container } from "./docker.js";

const exec = promisify(execFile);

/** Official Alpine image; sshd comes from its package repository. */
const ALPINE_IMAGE = "alpine:3.22";

export interface SshdOptions {
  network: string;
  alias: string;
  /** Public key line allowed to log in as `tester`. */
  authorizedKey: string;
  /** Publish port 22 on this host loopback port; a fixed port survives container restarts. */
  hostPort?: number;
  /** Host key (private, OpenSSH format) and its certificate, for host certificate tests. */
  hostKey?: { privateKey: string; certificate: string };
}

export interface Sshd {
  container: Container;
  hostPort: number | undefined;
  /** The server's public host keys by type, e.g. "ssh-ed25519" → "ssh-ed25519 AAAA…". */
  hostKeys(): Promise<Record<string, string>>;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

export async function startSshd(options: SshdOptions): Promise<Sshd> {
  const script = [
    "set -e",
    "command -v sshd >/dev/null || apk add --no-cache openssh-server >/dev/null",
    "ssh-keygen -A >/dev/null",
    // A locked account cannot log in even with a key, so give it a random password.
    'id tester >/dev/null 2>&1 || { adduser -D -s /bin/sh tester; echo "tester:$(head -c 18 /dev/urandom | base64)" | chpasswd >/dev/null; }',
    "mkdir -p /home/tester/.ssh",
    'printf "%s\\n" "$AUTHORIZED_KEY" > /home/tester/.ssh/authorized_keys',
    "chown -R tester:tester /home/tester/.ssh && chmod 700 /home/tester/.ssh && chmod 600 /home/tester/.ssh/authorized_keys",
    'if [ -n "$HOST_KEY_B64" ]; then',
    "  mkdir -p /etc/ssh/custom",
    '  echo "$HOST_KEY_B64" | base64 -d > /etc/ssh/custom/host_key && chmod 600 /etc/ssh/custom/host_key',
    '  echo "$HOST_CERT_B64" | base64 -d > /etc/ssh/custom/host_key-cert.pub',
    "fi",
    "if ! grep -q '# mmcp' /etc/ssh/sshd_config; then",
    "  { echo '# mmcp'; echo 'AllowTcpForwarding yes'; echo 'PasswordAuthentication no'; echo 'PermitRootLogin no';",
    '    if [ -n "$HOST_KEY_B64" ]; then echo "HostKey /etc/ssh/custom/host_key"; echo "HostCertificate /etc/ssh/custom/host_key-cert.pub"; fi;',
    "  } > /tmp/extra && cat /etc/ssh/sshd_config >> /tmp/extra && mv /tmp/extra /etc/ssh/sshd_config",
    "fi",
    "echo sshd-ready",
    "exec /usr/sbin/sshd -D -e",
  ].join("\n");

  const env: Record<string, string> = { AUTHORIZED_KEY: options.authorizedKey };
  if (options.hostKey) {
    env.HOST_KEY_B64 = Buffer.from(options.hostKey.privateKey).toString("base64");
    env.HOST_CERT_B64 = Buffer.from(options.hostKey.certificate).toString("base64");
  }

  const container = await startContainer({
    image: ALPINE_IMAGE,
    network: options.network,
    alias: options.alias,
    ...(options.hostPort ? { publishFixed: { [22]: options.hostPort } } : {}),
    env,
    entrypoint: "sh",
    args: ["-c", script],
  });

  const ready = async () => {
    await waitForLog(container, "Server listening on");
    if (options.hostPort) await waitForPort(options.hostPort);
  };

  try {
    await ready();
  } catch (error) {
    await container.stop();
    throw error;
  }

  return {
    container,
    hostPort: options.hostPort,
    async hostKeys() {
      const output = await docker(["exec", container.id, "sh", "-c", "cat /etc/ssh/ssh_host_*_key.pub"]);
      return Object.fromEntries(
        output
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [type, key] = line.split(" ");
            return [type!, `${type} ${key}`];
          }),
      );
    },
    async restart() {
      await docker(["restart", container.id]);
      // The log keeps the lines of the previous run, so wait for the port instead.
      if (options.hostPort) await waitForPort(options.hostPort);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    },
    stop: () => container.stop(),
  };
}

/** A loopback port that is free right now. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export interface KeyPair {
  privateKeyPath: string;
  publicKey: string;
}

/** Generates an ssh key pair without a passphrase in `dir`. */
export async function generateKeyPair(dir: string, name: string, type: "ed25519" | "ecdsa" = "ed25519"): Promise<KeyPair> {
  const privateKeyPath = join(dir, name);
  await exec("ssh-keygen", ["-q", "-t", type, "-N", "", "-C", name, "-f", privateKeyPath]);
  return { privateKeyPath, publicKey: (await readFile(`${privateKeyPath}.pub`, "utf8")).trim() };
}

/** Signs a host public key with a CA key, valid for the given host names. */
export async function signHostKey(caKeyPath: string, hostPublicKeyPath: string, principals: string[]): Promise<string> {
  await exec("ssh-keygen", ["-q", "-s", caKeyPath, "-I", "mmcp-test-host", "-h", "-n", principals.join(","), "-V", "-1h:+1d", hostPublicKeyPath]);
  return readFile(hostPublicKeyPath.replace(/\.pub$/, "-cert.pub"), "utf8");
}
