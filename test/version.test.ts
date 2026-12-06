import { describe, expect, test } from "vitest";
import { serverVersionProblem } from "../src/connection/version.js";

describe("supported MongoDB versions", () => {
  test.each(["5.0.14", "5.0.31", "6.0.5", "6.0.28", "7.0.0", "7.3.4", "8.0.0", "8.2.5", "9.0.8"])("accepts %s", (version) => {
    expect(serverVersionProblem(version)).toBeNull();
  });

  test.each(["4.4.29", "5.0.0", "5.0.13", "5.1.1", "5.3.2", "6.0.0", "6.0.4", "6.1.1", "6.3.2"])("rejects %s", (version) => {
    const problem = serverVersionProblem(version);
    expect(problem).toContain(version);
    expect(problem).toMatch(/5\.0\.14/);
  });

  test("reads release-candidate suffixes by their numbers", () => {
    expect(serverVersionProblem("8.0.0-rc5")).toBeNull();
  });

  test("rejects a version string it cannot read", () => {
    expect(serverVersionProblem("unknown")).toMatch(/unknown/);
  });
});
