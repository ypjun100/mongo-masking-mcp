import { startContainer, waitForLog, waitForPort, type Container } from "./docker.js";

/** Official Alpine image; the SOCKS5 server (Dante) comes from its package repository. */
const ALPINE_IMAGE = "alpine:3.22";

export interface Socks5Proxy {
  container: Container;
  /** Loopback port on the host where the proxy listens. */
  port: number;
  username: string;
  password: string;
  stop(): Promise<void>;
}

/** Starts a username/password SOCKS5 proxy that can reach containers on `network`. */
export async function startSocks5Proxy(network: string): Promise<Socks5Proxy> {
  const username = "tester";
  const password = "proxy-secret";
  const config = [
    "logoutput: stderr",
    "internal: 0.0.0.0 port = 1080",
    "external: eth0",
    "socksmethod: username",
    "clientmethod: none",
    "user.privileged: root",
    "user.unprivileged: nobody",
    "client pass { from: 0.0.0.0/0 to: 0.0.0.0/0 }",
    "socks pass { from: 0.0.0.0/0 to: 0.0.0.0/0 }",
  ].join("\n");
  const script = [
    "set -e",
    "apk add --no-cache dante-server >/dev/null",
    `adduser -D -H ${username}`,
    `echo '${username}:${password}' | chpasswd`,
    `printf '%s\\n' '${config.replaceAll("\n", "' '")}' > /etc/sockd.conf`,
    "echo socks-ready",
    "exec sockd -f /etc/sockd.conf",
  ].join("\n");

  const container = await startContainer({
    image: ALPINE_IMAGE,
    network,
    publish: [1080],
    entrypoint: "sh",
    args: ["-c", script],
  });
  try {
    await waitForLog(container, "socks-ready");
    const port = await container.hostPort(1080);
    await waitForPort(port);
    return { container, port, username, password, stop: () => container.stop() };
  } catch (error) {
    await container.stop();
    throw error;
  }
}
