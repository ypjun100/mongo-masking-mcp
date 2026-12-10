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

  test("a $slice next to an inclusion includes the sliced field and cuts it after the projection", () => {
    const stages = projectionStages({ tags: { $slice: 2 }, name: 1 }, target());
    expect(stageNames(stages)).toEqual(["$project", "$set"]);
    expect(stages[0]).toEqual({ $project: { tags: 1, name: 1 } });
  });

  test("invalid $slice values fail the way MongoDB reports them", () => {
    expect(() => projectionStages({ tags: { $slice: "x" } }, target())).toThrow("The query failed with Location28667 (code 28667).");
    expect(() => projectionStages({ tags: { $slice: [1, 0] } }, target())).toThrow("The query failed with Location28724 (code 28724).");
  });

  test("$elemMatch next to an inclusion is computed by the projection, in its own order", () => {
    const stages = projectionStages({ arr: { $elemMatch: { x: 2 } }, name: 1 }, target());
    expect(stageNames(stages)).toEqual(["$lookup", "$project"]);
    expect(Object.keys((stages[1] as any).$project)).toEqual(["arr", "name"]);
    expect((stages[1] as any).$project.name).toBe(1);
  });

  test("$elemMatch next to an exclusion replaces its array where it stands", () => {
    const stages = projectionStages({ arr: { $elemMatch: { x: 2 } }, name: 0 }, target());
    expect(stageNames(stages)).toEqual(["$lookup", "$set", "$project"]);
    expect((stages[0] as any).$lookup.as).toBe("arr");
  });

  test("the $elemMatch condition only sees this document's array after masking", () => {
    const [lookup] = projectionStages({ arr: { $elemMatch: { x: 2 } } }, target()) as any[];
    expect(lookup.$lookup.let).toEqual({ mmcpArray: { $getField: { field: { $literal: "arr" }, input: "$$CURRENT" } } });
    // The document the collection supplies is replaced by those elements before the condition runs.
    expect(lookup.$lookup.pipeline.slice(0, 2)).toEqual([{ $limit: 1 }, { $project: { _id: 0, element: "$$mmcpArray" } }]);
  });

  test("$elemMatch fails like MongoDB's find on a nested field or a non-document condition", () => {
    expect(() => projectionStages({ "a.b": { $elemMatch: { x: 1 } } }, target())).toThrow("The query failed with Location31275 (code 31275).");
    expect(() => projectionStages({ arr: { $elemMatch: 5 } }, target())).toThrow("The query failed with BadValue (code 2).");
  });

  test("$elemMatch conditions follow the read policy", () => {
    expect(() => projectionStages({ arr: { $elemMatch: { $where: "1" } } }, target())).toThrow(/JavaScript/);
  });

  test("$elemMatch is refused when _id is masked", () => {
    const masked = { ...target(), paths: ["_id"], rules: ruleTree(["_id"]) };
    expect(() => projectionStages({ arr: { $elemMatch: { x: 1 } } }, masked)).toThrow(/_id is masked/);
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
