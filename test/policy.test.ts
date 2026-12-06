import { describe, expect, test } from "vitest";
import {
  PolicyError,
  assertAllowedFilter,
  assertAllowedPipeline,
  assertCollectionName,
} from "../src/policy/rules.js";

const masked = { masked: true };
const plain = { masked: false };

describe("collection names", () => {
  test.each(["system.views", "system.profile", "system.js", "system.buckets.weather"])("refuses %s", (name) => {
    expect(() => assertCollectionName(name)).toThrow(PolicyError);
  });

  test.each(["", "bad$name", "nul\0name"])("refuses the invalid name %j", (name) => {
    expect(() => assertCollectionName(name)).toThrow(PolicyError);
  });

  test("accepts an ordinary name", () => {
    expect(() => assertCollectionName("users")).not.toThrow();
  });
});

describe("aggregation stages", () => {
  test.each(["$out", "$merge", "$collStats", "$indexStats", "$planCacheStats", "$currentOp", "$changeStream", "$listSampledQueries", "$documents", "$queryStats", "$listSearchIndexes"])(
    "refuses %s anywhere",
    (stage) => {
      expect(() => assertAllowedPipeline([{ [stage]: {} }], plain)).toThrow(new RegExp(`\\${stage}`));
      expect(() => assertAllowedPipeline([{ $facet: { inner: [{ [stage]: {} }] } }], plain)).toThrow(PolicyError);
    },
  );

  test("accepts the read stages", () => {
    const pipeline = [
      { $match: { a: 1 } },
      { $project: { a: 1 } },
      { $addFields: { b: 1 } },
      { $set: { c: 1 } },
      { $unset: "c" },
      { $sort: { a: 1 } },
      { $skip: 1 },
      { $limit: 5 },
      { $group: { _id: "$a", n: { $sum: 1 } } },
      { $unwind: "$n" },
      { $count: "n" },
    ];
    expect(() => assertAllowedPipeline(pipeline, masked)).not.toThrow();
  });

  test("refuses a stage that is not a single-key object", () => {
    expect(() => assertAllowedPipeline([{ $match: {}, $limit: 1 }], plain)).toThrow(PolicyError);
    expect(() => assertAllowedPipeline(["$match"], plain)).toThrow(PolicyError);
  });

  test("keeps search and geo stages to the first position of targets without masking rules", () => {
    for (const stage of ["$geoNear", "$search", "$searchMeta", "$vectorSearch"]) {
      expect(() => assertAllowedPipeline([{ [stage]: {} }, { $limit: 1 }], plain)).not.toThrow();
      expect(() => assertAllowedPipeline([{ $limit: 1 }, { [stage]: {} }], plain)).toThrow(PolicyError);
      expect(() => assertAllowedPipeline([{ [stage]: {} }], masked)).toThrow(/masked fields/);
    }
  });

  test("refuses text search on a target with masking rules", () => {
    expect(() => assertAllowedPipeline([{ $match: { $text: { $search: "x" } } }], masked)).toThrow(/\$text/);
    expect(() => assertAllowedPipeline([{ $match: { $text: { $search: "x" } } }], plain)).not.toThrow();
  });
});

describe("server-side JavaScript", () => {
  test.each([
    [{ $match: { $where: "true" } }],
    [{ $match: { $expr: { $function: { body: "function(){return true}", args: [], lang: "js" } } } }],
    [{ $group: { _id: null, v: { $accumulator: {} } } }],
    [{ $facet: { x: [{ $project: { y: { $function: {} } } }] } }],
  ])("is refused in %j", (stage) => {
    expect(() => assertAllowedPipeline([stage], plain)).toThrow(/JavaScript/);
  });

  test("is refused in a find filter", () => {
    expect(() => assertAllowedFilter({ $where: "sleep(100)" }, plain)).toThrow(/JavaScript/);
  });
});

describe("$meta", () => {
  test("is refused on a target with masking rules", () => {
    expect(() => assertAllowedPipeline([{ $project: { k: { $meta: "indexKey" } } }], masked)).toThrow(/\$meta/);
  });

  test("allows documented keywords on targets without masking rules", () => {
    expect(() => assertAllowedPipeline([{ $project: { k: { $meta: "textScore" } } }], plain)).not.toThrow();
    expect(() => assertAllowedPipeline([{ $project: { k: { $meta: "indexKey" } } }], plain)).not.toThrow();
  });

  test("refuses keywords outside the allow-list everywhere", () => {
    for (const keyword of ["recordId", "timeseriesBucketMinTime", "notAKeyword"]) {
      expect(() => assertAllowedPipeline([{ $project: { k: { $meta: keyword } } }], plain)).toThrow(/\$meta/);
    }
  });
});

describe("find filters", () => {
  test.each(["$text", "$near", "$nearSphere"])("refuses %s on a target with masking rules", (operator) => {
    expect(() => assertAllowedFilter({ [operator]: {} }, masked)).toThrow(PolicyError);
    expect(() => assertAllowedFilter({ loc: { [operator]: {} } }, masked)).toThrow(PolicyError);
  });

  test("allows them on targets without masking rules", () => {
    expect(() => assertAllowedFilter({ loc: { $near: { $geometry: { type: "Point", coordinates: [0, 0] } } } }, plain)).not.toThrow();
  });

  test("allows ordinary query operators on masked targets", () => {
    expect(() => assertAllowedFilter({ a: { $gt: 1 }, $or: [{ b: "x" }, { c: { $in: [1, 2] } }], $expr: { $eq: ["$a", 1] } }, masked)).not.toThrow();
  });
});
