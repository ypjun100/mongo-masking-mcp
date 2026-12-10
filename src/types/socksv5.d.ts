declare module "@mongodb-js/socksv5" {
  import type { Server, Socket } from "node:net";

  interface ConnectionInfo {
    cmd: string;
    srcAddr: string;
    srcPort: number;
    dstAddr: string;
    dstPort: number;
  }

  interface SocksServer extends Server {
    useAuth(handler: unknown): this;
  }

  const socks: {
    createServer(
      onConnection: (info: ConnectionInfo, accept: (intercept: true) => Socket, deny: () => void) => void,
    ): SocksServer;
    auth: {
      None(): unknown;
      UserPassword(check: (user: string, password: string, done: (ok: boolean) => void) => void): unknown;
    };
  };

  export default socks;
}
