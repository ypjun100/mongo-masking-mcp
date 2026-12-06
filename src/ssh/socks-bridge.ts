import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo, Socket } from "node:net";
import socks from "@mongodb-js/socksv5";
import type { OpenSsh } from "./openssh.js";

/**
 * A SOCKS5 listener on a loopback port that hands each connection the driver
 * opens to `ssh -W` through one ssh destination. The driver only speaks
 * SOCKS5, so this is how replica set members and every pooled connection
 * reach the network behind the jump host.
 *
 * Any local process can reach a loopback port, so the listener requires a
 * username and password generated for this process alone.
 */
export class SshSocksBridge {
  readonly host = "127.0.0.1";

  private constructor(
    readonly port: number,
    readonly username: string,
    readonly password: string,
    private readonly server: ReturnType<typeof socks.createServer>,
    private readonly sockets: Set<Socket>,
  ) {}

  static async start(ssh: OpenSsh, destination: string): Promise<SshSocksBridge> {
    const secret = randomBytes(64);
    const username = secret.subarray(0, 32).toString("base64url");
    const password = secret.subarray(32).toString("base64url");
    const sockets = new Set<Socket>();

    const server = socks.createServer((info, accept) => {
      const forward = ssh.forward(destination, info.dstAddr, info.dstPort);
      const socket = accept(true);
      sockets.add(socket);
      socket.once("close", () => {
        sockets.delete(socket);
        forward.close();
      });
      socket.on("error", () => socket.destroy());
      // When ssh ends (or fails), the driver sees the connection close.
      void forward.done.then(() => socket.destroy());
      socket.pipe(forward.stream).pipe(socket);
    });
    server.useAuth(
      socks.auth.UserPassword((user, pass, done) => done(sameSecret(user, username) && sameSecret(pass, password))),
    );

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return new SshSocksBridge((server.address() as AddressInfo).port, username, password, server, sockets);
  }

  /** Stops listening and closes every forwarded connection. */
  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
