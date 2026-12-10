import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import { OpenSsh, generateSshConfig, openSshVersionProblem } from "../src/ssh/openssh.js";

const exec = promisify(execFile);
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mmcp-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Writes an executable that prints `versionLine` for `ssh -V`. */
async function fakeSsh(versionLine: string): Promise<string> {
  const path = join(await tempDir(), "ssh");
  await writeFile(path, `#!/bin/sh\necho '${versionLine}' >&2\n`);
  await chmod(path, 0o755);
  return path;
}

/** Effective option values `ssh -G` computes for a host with the generated config. */
async function effectiveOptions(configPath: string, host: string): Promise<Map<string, string>> {
  const { stdout } = await exec("ssh", ["-F", configPath, "-G", host]);
  return new Map(stdout.split("\n").map((line) => [line.split(" ")[0] ?? "", line.slice(line.indexOf(" ") + 1)]));
}

describe("OpenSSH version", () => {
  test.each(["OpenSSH_7.3p1, OpenSSL 1.0.2g", "OpenSSH_10.2p1, LibreSSL 3.3.6", "OpenSSH_for_Windows_9.5p1, LibreSSL 3.8.2", "OpenSSH_8.9p1 Ubuntu-3ubuntu0.10"])(
    "accepts %s",
    (output) => {
      expect(openSshVersionProblem(output)).toBeNull();
    },
  );

  test.each(["OpenSSH_7.2p2 Ubuntu-4ubuntu2.10", "OpenSSH_6.6.1p1", "Sun_SSH_1.1", ""])("rejects %j", (output) => {
    expect(openSshVersionProblem(output)).toMatch(/OpenSSH 7\.3/);
  });
});

describe("generated ssh config", () => {
  test("puts the enforced options first, then the user and system config", () => {
    const text = generateSshConfig({ controlDir: "/tmp/mmcp-x", userConfig: "/Users/me/.ssh/config" });
    const lines = text.split("\n").filter((line) => line && !line.startsWith("#"));
    const firstInclude = lines.findIndex((line) => line.startsWith("Include"));
    for (const option of [
      "StrictHostKeyChecking yes",
      "UpdateHostKeys no",
      "BatchMode yes",
      "ForwardAgent no",
      "ForwardX11 no",
      "PermitLocalCommand no",
      "CheckHostIP no",
    ]) {
      const index = lines.indexOf(option);
      expect(index, option).toBeGreaterThanOrEqual(0);
      expect(index, option).toBeLessThan(firstInclude);
    }
    expect(lines.slice(firstInclude)).toEqual(['Include "/Users/me/.ssh/config"', 'Include "/etc/ssh/ssh_config"']);
    expect(text).not.toMatch(/UserKnownHostsFile/);
  });

  test("sets the known hosts file only when the server config names one", () => {
    const text = generateSshConfig({ controlDir: "/tmp/x", userConfig: "/u/config", knownHostsFile: "/srv/known_hosts" });
    expect(text).toMatch(/^UserKnownHostsFile "\/srv\/known_hosts"$/m);
  });
});

describe("OpenSsh runtime", () => {
  test("refuses a missing ssh executable with a hint", async () => {
    await expect(OpenSsh.create({ sshPath: "/nonexistent/bin/ssh" })).rejects.toThrow(
      /ssh executable "\/nonexistent\/bin\/ssh" was not found.*ssh\.sshPath/,
    );
  });

  test("refuses OpenSSH older than 7.3", async () => {
    const sshPath = await fakeSsh("OpenSSH_7.2p2 Ubuntu-4ubuntu2.10, OpenSSL 1.0.2g");
    await expect(OpenSsh.create({ sshPath })).rejects.toThrow(/OpenSSH 7\.3 or newer.*OpenSSH_7\.2p2/);
  });

  test("keeps its generated config private to the server account", async () => {
    const ssh = await OpenSsh.create({});
    cleanups.push(() => ssh.close());
    expect((await stat(ssh.configPath)).mode & 0o777).toBe(0o600);
    expect((await stat(ssh.controlDir)).mode & 0o777).toBe(0o700);
  });

  test("removes its generated files when closed", async () => {
    const ssh = await OpenSsh.create({});
    await ssh.close();
    await expect(stat(ssh.controlDir)).rejects.toThrow();
  });

  test("user settings cannot relax host key checking or turn on writes", async () => {
    const dir = await tempDir();
    const userConfig = join(dir, "config");
    await writeFile(
      userConfig,
      ["Host bastion", "  HostName 10.0.0.1", "  StrictHostKeyChecking no", "  CheckHostIP yes", "  BatchMode no", "  UpdateHostKeys yes", `  UserKnownHostsFile ${dir}/user_known_hosts`, ""].join("\n"),
    );
    const ssh = await OpenSsh.create({ configFile: userConfig });
    cleanups.push(() => ssh.close());

    const options = await effectiveOptions(ssh.configPath, "bastion");
    expect(options.get("hostname")).toBe("10.0.0.1");
    expect(options.get("stricthostkeychecking")).toBe("true");
    expect(options.get("batchmode")).toBe("yes");
    expect(options.get("checkhostip")).toBe("no");
    expect(options.get("updatehostkeys")).toBe("false");
    expect(options.get("forwardagent")).toBe("no");
    // Without a server-side override, the user's own known hosts file stays in charge.
    expect(options.get("userknownhostsfile")).toBe(`${dir}/user_known_hosts`);
  });

  test("a known hosts file from the server config takes precedence", async () => {
    const dir = await tempDir();
    const userConfig = join(dir, "config");
    await writeFile(userConfig, `Host bastion\n  UserKnownHostsFile ${dir}/user_known_hosts\n`);
    const ssh = await OpenSsh.create({ configFile: userConfig, knownHostsFile: `${dir}/server_known_hosts` });
    cleanups.push(() => ssh.close());
    expect((await effectiveOptions(ssh.configPath, "bastion")).get("userknownhostsfile")).toBe(`${dir}/server_known_hosts`);
  });

  test("expands ~ in configured paths", async () => {
    const ssh = await OpenSsh.create({ configFile: "~/.ssh/config" });
    cleanups.push(() => ssh.close());
    expect(await readFile(ssh.configPath, "utf8")).toContain(`Include "${join(homedir(), ".ssh/config")}"`);
  });

  test("puts the configured ssh first on PATH so ProxyJump hops run the same binary", async () => {
    const sshPath = await fakeSsh("OpenSSH_9.6p1, OpenSSL 3.0.13");
    const ssh = await OpenSsh.create({ sshPath });
    cleanups.push(() => ssh.close());
    const path = ssh.processEnv({ PATH: "/usr/bin:/bin" }).PATH;
    expect(path?.split(":")[0]).toBe(join(sshPath, ".."));
  });
});
