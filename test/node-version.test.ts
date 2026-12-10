import { describe, expect, test } from "vitest";
import { nodeVersionProblem } from "../src/mcp/node-version.js";

describe("Node version guard", () => {
  test("accepts Node 24 and newer", () => {
    expect(nodeVersionProblem("24.0.0")).toBeNull();
    expect(nodeVersionProblem("24.22.2")).toBeNull();
    expect(nodeVersionProblem("25.1.0")).toBeNull();
  });

  test("explains what to do when Node is older than 24", () => {
    const problem = nodeVersionProblem("20.16.0");
    expect(problem).toMatch(/Node 24/);
    expect(problem).toMatch(/20\.16\.0/);
  });

  test("rejects a version string it cannot read", () => {
    expect(nodeVersionProblem("not-a-version")).toMatch(/Node 24/);
  });
});
