import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

/** The built entry point is what an MCP client actually launches. */
const ENTRYPOINT = resolve("dist/mcp/main.js");
let dir: string;

beforeAll(() => {
  execFileSync("npx", ["tsc", "-p", "tsconfig.json"], { stdio: "pipe" });
  dir = mkdtempSync(join(tmpdir(), "mmcp-stdio-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const launch = (args: string[]) => spawnSync(process.execPath, [ENTRYPOINT, ...args], { input: "", encoding: "utf8", timeout: 15_000 });

describe("stdio entry point startup failures", () => {
  test("exits with code 1 and explains a missing --config on stderr only", () => {
    const result = launch([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/--config/);
    expect(result.stdout).toBe("");
  });

  test("exits with code 1 on an invalid config without printing its secrets", () => {
    const path = join(dir, "bad.yaml");
    writeFileSync(path, "connections:\n  - name: prod\n    uri: mongodb://admin:hunter2@db.internal:27017\n    databases: { admin: }\n");
    const result = launch(["--config", path]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/"admin" database cannot be configured/);
    expect(result.stderr).not.toMatch(/hunter2|db\.internal/);
    expect(result.stdout).toBe("");
  });

  test("exits with code 1 when the config file cannot be read", () => {
    const result = launch(["--config", join(dir, "missing.yaml")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Cannot read the config file/);
  });
});
