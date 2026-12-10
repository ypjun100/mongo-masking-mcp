import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface TestCertificates {
  dir: string;
  /** CA certificate a client must trust to accept the server. */
  caFile: string;
  /** Server key and certificate in one PEM file, as mongod expects. */
  serverPem: string;
  cleanup(): Promise<void>;
}

/** Creates a throwaway CA and a server certificate valid for the given host names. */
export async function createTestCertificates(hosts: string[]): Promise<TestCertificates> {
  const dir = await mkdtemp(join(tmpdir(), "mmcp-tls-"));
  const file = (name: string) => join(dir, name);

  await writeFile(
    file("ca.cnf"),
    [
      "[req]",
      "distinguished_name=dn",
      "x509_extensions=v3_ca",
      "prompt=no",
      "[dn]",
      "CN=mongo-masking-mcp test CA",
      "[v3_ca]",
      "basicConstraints=critical,CA:TRUE",
      "keyUsage=critical,keyCertSign,cRLSign",
      "subjectKeyIdentifier=hash",
      "",
    ].join("\n"),
  );
  await writeFile(
    file("server.ext"),
    [
      `subjectAltName=${hosts.map((host) => (/^\d+\.\d+\.\d+\.\d+$/.test(host) ? `IP:${host}` : `DNS:${host}`)).join(",")}`,
      "basicConstraints=CA:FALSE",
      "keyUsage=digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      "",
    ].join("\n"),
  );

  const openssl = (args: string[]) => exec("openssl", args, { cwd: dir });
  await openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-config", "ca.cnf"]);
  await openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", `/CN=${hosts[0]}`]);
  await openssl([
    "x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial",
    "-out", "server.crt", "-days", "2", "-extfile", "server.ext",
  ]);

  const pem = `${await readFile(file("server.key"), "utf8")}${await readFile(file("server.crt"), "utf8")}`;
  await writeFile(file("server.pem"), pem);
  // mongod runs as an unprivileged user inside the container and must read the test key.
  await chmod(file("server.pem"), 0o644);
  await chmod(dir, 0o755);

  return {
    dir,
    caFile: file("ca.crt"),
    serverPem: file("server.pem"),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
