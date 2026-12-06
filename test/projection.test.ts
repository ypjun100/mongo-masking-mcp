import { describe, expect, test } from "vitest";
import { ruleTree } from "../src/masking/rules.js";
import type { Target } from "../src/policy/target.js";
import { projectionStages } from "../src/query/projection.js";

const target = (kind: Target["kind"] = "collection"): Target => ({
  connection: "c",
  database: "app",
  collection: "people",
  kind,
  paths: ["email"],
  rules: ruleTree(["email"]),
  masked: true,
});

const stageNames = (stages: object[]) => stages.map((stage) => Object.keys(stage)[0]);

describe("find projections on masked targets", () => {
  test("plain inclusion and exclusion become $project", () => {
    expect(projectionStages({ name: 1 }, target())).toEqual([{ $project: { name: 1 } }]);
    expect(projectionStages({ email: 0 }, target())).toEqual([{ $project: { email: 0 } }]);
    expect(projectionStages({ a: { b: 1 } }, target())).toEqual([{ $project: { "a.b": 1 } }]);
  });

  test("a $slice on its own keeps every other field", () => {
    expect(stageNames(projectionStages({ tags: { $slice: 2 } }, target()))).toEqual(["$set"]);
  });

  test("a $slice next to an inclusion includes the sliced field", () => {
    const stages = projectionStages({ tags: { $slice: 2 }, name: 1 }, target());
    expect(stageNames(stages)).toEqual(["$set", "$project"]);
    expect(stages[1]).toEqual({ $project: { name: 1, tags: 1 } });
  });

  test("invalid $slice values fail the way MongoDB reports them", () => {
    expect(() => projectionStages({ tags: { $slice: "x" } }, target())).toThrow("The query failed with Location28667 (code 28667).");
    expect(() => projectionStages({ tags: { $slice: [1, 0] } }, target())).toThrow("The query failed with Location28724 (code 28724).");
  });

  test("the positional projection is refused", () => {
    expect(() => projectionStages({ "tags.$": 1 }, target())).toThrow(/positional/);
  });

  test("views refuse the array operators as MongoDB's find on a view does", () => {
    expect(() => projectionStages({ tags: { $slice: 1 } }, target("view"))).toThrow("The query failed with Location28667 (code 28667).");
    expect(() => projectionStages({ tags: { $elemMatch: { a: 1 } } }, target("view"))).toThrow("The query failed with InvalidPipelineOperator (code 168).");
    expect(() => projectionStages({ "tags.$": 1 }, target("view"))).toThrow("The query failed with Location31324 (code 31324).");
  });
});
