import { describe, expect, test } from "vitest";
import { isMaskedPath, ruleTree } from "../src/masking/rules.js";
import { maskingStage } from "../src/masking/stage.js";
import { PolicyError } from "../src/policy/rules.js";
import type { Target } from "../src/policy/target.js";
import { preparePipeline } from "../src/query/pipeline.js";

function target(collection: string, paths: string[] = [], kind: Target["kind"] = "collection"): Target {
  return { connection: "c", database: "app", collection, kind, paths, rules: ruleTree(paths), masked: paths.length > 0 };
}

const targets: Record<string, Target> = {
  users: target("users", ["email", "contact.phone"]),
  orders: target("orders"),
  products: target("products"),
  user_summary: target("user_summary", ["email"], "view"),
};

const resolve = async (name: string) => {
  const found = targets[name];
  if (!found) throw new PolicyError(`The view "${name}" is not registered for reading on connection "c".`);
  return found;
};

const usersMask = maskingStage(targets.users!.rules)!;

describe("masked paths", () => {
  test.each([
    ["email", true],
    ["contact", true],
    ["contact.phone", true],
    ["contact.city", true],
    ["contact.0.phone", true],
    ["$contact.phone", true],
    ["name", false],
    ["emails", false],
  ])("%s → %s", (path, expected) => {
    expect(isMaskedPath(path, targets.users!.rules)).toBe(expected);
  });
});

describe("pipelines that read other collections", () => {
  test("a $lookup of a masked collection masks the joined documents first", async () => {
    const prepared = await preparePipeline(
      [{ $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "user" } }],
      targets.orders!,
      resolve,
    );
    expect(prepared).toEqual([{ $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "user", pipeline: [usersMask] } }]);
  });

  test("a $lookup sub-pipeline runs after the joined collection's masking stage", async () => {
    const prepared = await preparePipeline(
      [{ $lookup: { from: "users", as: "u", pipeline: [{ $match: { email: "x" } }] } }],
      targets.orders!,
      resolve,
    );
    expect(prepared[0]!.$lookup.pipeline).toEqual([usersMask, { $match: { email: "x" } }]);
  });

  test("a $lookup of a collection without rules is left alone", async () => {
    const stage = { $lookup: { from: "products", localField: "sku", foreignField: "sku", as: "p" } };
    expect(await preparePipeline([stage], targets.orders!, resolve)).toEqual([stage]);
  });

  test.each(["email", "contact", "contact.phone", "contact.0.phone"])("refuses joining on the masked path %s", async (path) => {
    await expect(
      preparePipeline([{ $lookup: { from: "users", localField: "x", foreignField: path, as: "u" } }], targets.orders!, resolve),
    ).rejects.toThrow(/Joining on .* masked fields of "users"/);
  });

  test("a registered view joins with its output rules", async () => {
    const prepared = await preparePipeline([{ $lookup: { from: "user_summary", as: "s", pipeline: [] } }], targets.orders!, resolve);
    expect(prepared[0]!.$lookup.pipeline).toEqual([maskingStage(targets.user_summary!.rules)]);
  });

  test("an unregistered view cannot be joined or unioned", async () => {
    await expect(preparePipeline([{ $lookup: { from: "secret_view", as: "s", pipeline: [] } }], targets.orders!, resolve)).rejects.toThrow(/not registered/);
    await expect(preparePipeline([{ $unionWith: "secret_view" }], targets.orders!, resolve)).rejects.toThrow(/not registered/);
  });

  test("a $lookup into another database is refused", async () => {
    await expect(
      preparePipeline([{ $lookup: { from: { db: "other", coll: "users" }, as: "u", pipeline: [] } }], targets.orders!, resolve),
    ).rejects.toThrow(/same database/);
  });

  test("$unionWith of a masked collection masks its documents first", async () => {
    expect(await preparePipeline([{ $unionWith: "users" }], targets.orders!, resolve)).toEqual([{ $unionWith: { coll: "users", pipeline: [usersMask] } }]);
    expect(await preparePipeline([{ $unionWith: { coll: "users", pipeline: [{ $limit: 1 }] } }], targets.orders!, resolve)).toEqual([
      { $unionWith: { coll: "users", pipeline: [usersMask, { $limit: 1 }] } },
    ]);
  });

  test("$graphLookup may only read collections without masking rules", async () => {
    const graph = (from: string) => ({ $graphLookup: { from, startWith: "$a", connectFromField: "a", connectToField: "b", as: "g" } });
    await expect(preparePipeline([graph("users")], targets.orders!, resolve)).rejects.toThrow(/\$graphLookup is not available/);
    expect(await preparePipeline([graph("products")], targets.orders!, resolve)).toEqual([graph("products")]);
  });

  test("checks sub-pipelines against the collection they read", async () => {
    // $meta is fine on a collection without rules, even when the outer collection has rules...
    await expect(
      preparePipeline([{ $lookup: { from: "products", as: "p", pipeline: [{ $project: { s: { $meta: "textScore" } } }] } }], targets.users!, resolve),
    ).resolves.toBeDefined();
    // ...and refused inside a sub-pipeline that reads a masked collection.
    await expect(
      preparePipeline([{ $lookup: { from: "users", as: "u", pipeline: [{ $project: { k: { $meta: "indexKey" } } }] } }], targets.orders!, resolve),
    ).rejects.toThrow(/\$meta/);
    await expect(
      preparePipeline([{ $lookup: { from: "users", as: "u", pipeline: [{ $out: "x" }] } }], targets.orders!, resolve),
    ).rejects.toThrow(/\$out/);
    await expect(
      preparePipeline([{ $unionWith: { coll: "products", pipeline: [{ $match: { $where: "1" } }] } }], targets.orders!, resolve),
    ).rejects.toThrow(/JavaScript/);
  });

  test("a $lookup inside $facet is prepared too", async () => {
    const prepared = await preparePipeline([{ $facet: { joined: [{ $lookup: { from: "users", as: "u", pipeline: [] } }] } }], targets.orders!, resolve);
    expect(prepared[0]!.$facet.joined[0].$lookup.pipeline).toEqual([usersMask]);
  });

  test("search stages stay first on targets without rules and are refused in masked sub-pipelines", async () => {
    await expect(preparePipeline([{ $search: { text: { query: "x", path: "name" } } }], targets.products!, resolve)).resolves.toBeDefined();
    await expect(
      preparePipeline([{ $lookup: { from: "users", as: "u", pipeline: [{ $search: {} }] } }], targets.orders!, resolve),
    ).rejects.toThrow(/not available on collections with masked fields/);
  });
});
