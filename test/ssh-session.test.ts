import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { OpenSsh, classifySshFailure, generateSshConfig, redactPaths } from "../src/ssh/openssh.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/**
 * A stand-in ssh: answers -V, records -O exit requests, and for -W either
 * echoes its input (a working forward) or fails like OpenSSH does. Options
 * match as whole words only: the control directory has a random name, and
 * one such as /tmp/mmcp-ssh-V3x9Qa holds "-V".
 */
async function fakeSsh(forwardBehaviour: string): Promise<{ sshPath: string; calls: string }> {
  const dir = await mkdtemp(join(tmpdir(), "mmcp-fake-ssh-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const sshPath = join(dir, "ssh");
  const calls = join(dir, "calls");
  await writeFile(
    sshPath,
    [
      "#!/bin/sh",
      'case " $* " in',
      '  *" -V "*) echo "OpenSSH_9.6p1, OpenSSL 3.0.13" >&2; exit 0;;',
      `  *" -O exit "*) echo "exit $*" >> "${calls}"; exit 0;;`,
      `  *" -W "*) echo "forward $*" >> "${calls}"; ${forwardBehaviour};;`,
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(sshPath, 0o755);
  return { sshPath, calls };
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += chunk.toString();
  return text;
}

describe("session sharing settings", () => {
  test("shares one SSH session per destination from a private control directory", () => {
    const text = generateSshConfig({ controlDir: "/tmp/mmcp-ssh-abc", userConfig: "/u/config" });
    const enforced = text.split("\nInclude ")[0]!;
    expect(enforced).toMatch(/^ControlMaster auto$/m);
    expect(enforced).toMatch(/^ControlPath "\/tmp\/mmcp-ssh-abc\/%C"$/m);
    expect(enforced).toMatch(/^ControlPersist \d+$/m);
    expect(enforced).toMatch(/^ServerAliveInterval \d+$/m);
    expect(enforced).toMatch(/^ServerAliveCountMax \d+$/m);
  });

  test("keeps the control socket path short enough for a Unix socket", async () => {
    const ssh = await OpenSsh.create({});
    cleanups.push(() => ssh.close());
    // %C expands to 40 hex characters; macOS allows 104 bytes in a socket path.
    expect(`${ssh.controlDir}/`.length + 40).toBeLessThan(104);
  });
});

describe("ssh failure classification", () => {
  test.each([
    ["Host key verification failed.", "host-key"],
    ["@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.", "host-key"],
    ["No ED25519 host key is known for bastion and you have requested strict checking.\nHost key verification failed.", "host-key"],
    ["user@bastion: Permission denied (publickey,password).", "auth"],
    ["ssh: Could not resolve hostname bastion.internal: nodename nor servname provided", "unreachable"],
    ["ssh: connect to host 10.0.0.1 port 22: Connection refused", "unreachable"],
    ["ssh: connect to host 10.0.0.1 port 22: Operation timed out", "unreachable"],
    ["channel 0: open failed: connect failed: Connection refused\nstdio forwarding failed", "forward"],
    ["/Users/me/.ssh/config: line 4: Bad configuration option: foo", "config"],
    ["something unexpected", "unknown"],
  ])("%j is %s", (stderr, kind) => {
    expect(classifySshFailure(stderr).kind).toBe(kind);
  });

  test("gives each kind a fixed message without hosts", () => {
    const failure = classifySshFailure("ssh: connect to host 10.0.0.1 port 22: Connection refused");
    expect(failure.message).toBe("Could not reach the SSH jump host.");
  });
});

describe("diagnostic redaction", () => {
  test("hides key files, agent sockets and control sockets", () => {
    const text = [
      "Load key \"/Users/me/.ssh/id_ed25519\": incorrect passphrase supplied",
      "Error connecting to agent: /private/tmp/com.apple.launchd.x/Listeners: No such file",
      "muxclient: master hello exchange failed on /tmp/mmcp-ssh-abc/0123abcd",
      "identity file ~/.ssh/work_key type -1",
    ].join("\n");
    const redacted = redactPaths(text);
    expect(redacted).not.toMatch(/\/Users\/me|\/private\/tmp|\/tmp\/mmcp|~\/\.ssh/);
    expect(redacted).toContain("incorrect passphrase supplied");
    expect(redacted).toContain("<path>");
  });

  test("hides paths that contain spaces", () => {
    const lines = [
      ['Load key "/tmp/Example Keys/example": bad permissions', 'Load key "<path>": bad permissions'],
      ["no such identity: /tmp/Example Keys/example: No such file or directory", "no such identity: <path>: No such file or directory"],
      ["/Users/me/My Config/config line 3: Bad configuration option: foo", "<path> line 3: Bad configuration option: foo"],
      ["Offending ED25519 key in /Users/me/Known Hosts/hosts:3", "Offending ED25519 key in <path>:3"],
      ["Control socket connect(/tmp/mmcp ssh/0123abcd): No such file or directory", "Control socket connect(<path>): No such file or directory"],
      ["ssh: connect to host db.internal port 22: Connection refused", "ssh: connect to host db.internal port 22: Connection refused"],
    ];
    for (const [text, expected] of lines) expect(redactPaths(text!)).toBe(expected);
  });
});

describe("stand-in ssh", () => {
  test("does not read the -V in /tmp/mmcp-ssh-V3x9Qa as a version request", async () => {
    // OpenSsh.create names its control directory at random, and one name in 62 starts with "V".
    const { sshPath, calls } = await fakeSsh("exec cat");
    const controlDir = "/tmp/mmcp-ssh-V3x9Qa";
    const forwardArgs = ["-F", `${controlDir}/ssh_config`, "-W", "mongo-1:27017", "bastion"];
    const exitArgs = ["-F", `${controlDir}/ssh_config`, "-S", `${controlDir}/0123abcd`, "-O", "exit", "mmcp"];

    const forward = spawnSync(sshPath, forwardArgs, { input: "hello", encoding: "utf8" });
    spawnSync(sshPath, exitArgs);
    expect(forward.stdout).toBe("hello");
    expect(await readFile(calls, "utf8")).toBe(`forward ${forwardArgs.join(" ")}\nexit ${exitArgs.join(" ")}\n`);
  });
});

describe("forwarding processes", () => {
  test("forwards through `ssh -F <config> -W host:port <alias>`", async () => {
    const { sshPath, calls } = await fakeSsh("exec cat");
    const ssh = await OpenSsh.create({ sshPath });
    cleanups.push(() => ssh.close());

    const forward = ssh.forward("bastion", "mongo-1", 27017);
    forward.stream.end("hello");
    expect(await readAll(forward.stream)).toBe("hello");
    expect((await forward.done).failure).toBeUndefined();
    expect(await readFile(calls, "utf8")).toContain(`forward -F ${ssh.configPath} -W mongo-1:27017 bastion`);
  });

  test("brackets IPv6 destinations", async () => {
    const { sshPath, calls } = await fakeSsh("exec cat");
    const ssh = await OpenSsh.create({ sshPath });
    cleanups.push(() => ssh.close());
    const forward = ssh.forward("bastion", "fd00::1", 27017);
    forward.stream.end();
    await forward.done;
    expect(await readFile(calls, "utf8")).toContain("-W [fd00::1]:27017 bastion");
  });

  test("reports why a forward failed and remembers it for the destination", async () => {
    const { sshPath } = await fakeSsh('echo "Host key verification failed." >&2; exit 255');
    const lines: string[] = [];
    const ssh = await OpenSsh.create({ sshPath }, { log: (line) => lines.push(line) });
    cleanups.push(() => ssh.close());

    const forward = ssh.forward("bastion", "mongo-1", 27017);
    forward.stream.resume();
    const result = await forward.done;
    expect(result.failure?.kind).toBe("host-key");
    expect(ssh.lastFailure("bastion")?.message).toBe("SSH host key verification failed.");
    expect(lines.join("\n")).toMatch(/bastion.*host-key/);
  });

  test("fails at once while a recent failure cools down, without dialing again", async () => {
    const { sshPath, calls } = await fakeSsh('echo "Permission denied (publickey)." >&2; exit 255');
    const seen: string[] = [];
    const ssh = await OpenSsh.create({ sshPath }, { log: () => undefined });
    cleanups.push(() => ssh.close());
    const stop = ssh.onFailure((destination, failure) => seen.push(`${destination}:${failure.kind}`));

    const first = ssh.forward("bastion", "mongo-1", 27017);
    first.stream.resume();
    expect((await first.done).failure?.kind).toBe("auth");
    const second = ssh.forward("bastion", "mongo-1", 27017);
    expect((await second.done).failure?.kind).toBe("auth");
    stop();

    expect(seen).toEqual(["bastion:auth", "bastion:auth"]);
    const forwards = (await readFile(calls, "utf8")).split("\n").filter((line) => line.startsWith("forward"));
    expect(forwards).toHaveLength(1);
  });

  test("stops running forwards and every shared session when closed", async () => {
    const { sshPath, calls } = await fakeSsh("exec sleep 30");
    const ssh = await OpenSsh.create({ sshPath });
    const forward = ssh.forward("bastion", "mongo-1", 27017);
    forward.stream.resume();
    // Stands in for a control socket that a shared session (or a ProxyJump hop) created.
    await writeFile(join(ssh.controlDir, "0123abcd"), "");
    await ssh.close();
    const result = await forward.done;
    expect(result.signal ?? result.code).not.toBe(0);
    expect(await readFile(calls, "utf8")).toContain(`exit -F ${ssh.configPath} -S ${join(ssh.controlDir, "0123abcd")} -O exit mmcp`);
  });
});
