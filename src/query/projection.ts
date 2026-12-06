import type { Document } from "mongodb";
import { PolicyError, isPlainObject } from "../policy/rules.js";
import type { Target } from "../policy/target.js";

/**
 * The stages that apply a find projection on a masked target, after the
 * masking stage, so the result matches what MongoDB's find returns for the
 * same (masked) documents. Plain inclusion, exclusion and expression
 * projections mean the same in find and in $project; $slice is translated.
 */
export function projectionStages(projection: Document | undefined, target: Target): Document[] {
  if (!projection || Object.keys(projection).length === 0) return [];
  const { slices, rest, operators } = splitProjection(projection);

  // MongoDB's find on a view (and on time-series collections, which are built on views)
  // refuses these operators; answer the same way.
  if (target.kind !== "collection") {
    if (operators.has("$slice")) throw nativeError(28667, "Location28667");
    if (operators.has("$elemMatch")) throw nativeError(168, "InvalidPipelineOperator");
    if (operators.has("positional")) throw nativeError(31324, "Location31324");
  }
  if (operators.has("positional")) throw new PolicyError("The positional $ projection is not available on collections with masked fields.");
  if (operators.has("$elemMatch")) throw new PolicyError("The $elemMatch projection operator is not supported yet.");

  const stages: Document[] = [];
  if (slices.size > 0) {
    const fields: Document = {};
    for (const [path, spec] of slices) fields[path.split(".")[0]!] = sliceAtPath(path, spec, fields[path.split(".")[0]!]);
    stages.push({ $set: fields });
  }
  const mode = projectionMode(rest);
  if (mode === "inclusion") {
    stages.push({ $project: { ...rest, ...Object.fromEntries([...slices.keys()].map((path) => [path, 1])) } });
  } else if (mode === "exclusion") {
    stages.push({ $project: rest });
  }
  return stages;
}

/** An error worded the way the server reports MongoDB errors for the same request. */
function nativeError(code: number, codeName: string): PolicyError {
  return new PolicyError(`The query failed with ${codeName} (code ${code}).`);
}

interface SplitProjection {
  /** $slice specs by dotted path. */
  slices: Map<string, SliceSpec>;
  /** Everything else, flattened to dotted paths. */
  rest: Document;
  operators: Set<string>;
}

type SliceSpec = { count: number } | { skip: number; limit: number };

function splitProjection(projection: Document): SplitProjection {
  const slices = new Map<string, SliceSpec>();
  const rest: Document = {};
  const operators = new Set<string>();
  const visit = (node: Document, prefix: string) => {
    for (const [key, value] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (key.endsWith(".$")) {
        operators.add("positional");
        continue;
      }
      if (isPlainObject(value) && Object.keys(value).length === 1 && "$slice" in value) {
        operators.add("$slice");
        slices.set(path, parseSlice(value.$slice));
      } else if (isPlainObject(value) && Object.keys(value).length === 1 && "$elemMatch" in value) {
        operators.add("$elemMatch");
      } else if (isPlainObject(value) && Object.keys(value).length > 0 && Object.keys(value).every((k) => !k.startsWith("$"))) {
        visit(value, path);
      } else {
        rest[path] = value;
      }
    }
  };
  visit(projection, "");
  return { slices, rest, operators };
}

function parseSlice(spec: unknown): SliceSpec {
  const integer = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
  if (integer(spec)) return { count: spec };
  if (Array.isArray(spec) && spec.length === 2 && integer(spec[0]) && integer(spec[1])) {
    // MongoDB reads [skip, limit] with a limit below 1 as the $slice expression, which then fails.
    if (spec[1] <= 0) throw nativeError(28724, "Location28724");
    return { skip: spec[0], limit: spec[1] };
  }
  throw nativeError(28667, "Location28667");
}

function projectionMode(rest: Document): "inclusion" | "exclusion" | "none" {
  const entries = Object.entries(rest);
  if (entries.length === 0) return "none";
  const includes = entries.some(([key, value]) => (value !== 0 && value !== false) || (key !== "_id" && isPlainObject(value)));
  return includes ? "inclusion" : "exclusion";
}

const isType = (value: unknown, type: string) => ({ $eq: [{ $type: value }, type] });

function sliceExpr(value: unknown, spec: SliceSpec): unknown {
  const sliced = "count" in spec ? { $slice: [value, spec.count] } : { $slice: [value, spec.skip, spec.limit] };
  // find leaves values that are not arrays as they are.
  return { $cond: [{ $isArray: [value] }, sliced, value] };
}

/**
 * Applies a $slice at a dotted path the way find does: through subdocuments,
 * and through arrays of subdocuments element by element. `existing` is an
 * expression already built for the same top-level field by another slice.
 */
function sliceAtPath(path: string, spec: SliceSpec, existing: unknown): unknown {
  const [top, ...rest] = path.split(".");
  const input = existing ?? { $getField: { field: { $literal: top! }, input: "$$CURRENT" } };
  return { $cond: [isType(input, "missing"), "$$REMOVE", rewrite(input, rest, spec, 0)] };
}

function rewrite(value: unknown, rest: string[], spec: SliceSpec, depth: number): unknown {
  if (rest.length === 0) return sliceExpr(value, spec);
  const [field, ...deeper] = rest;
  const doc = `p${depth}`;
  const element = `e${depth}`;
  const inDocument = (input: unknown) => ({
    $let: {
      vars: { [doc]: input },
      in: {
        $cond: [
          isType({ $getField: { field: { $literal: field! }, input: `$$${doc}` } }, "missing"),
          `$$${doc}`,
          {
            $setField: {
              field: { $literal: field! },
              input: `$$${doc}`,
              value: rewrite({ $getField: { field: { $literal: field! }, input: `$$${doc}` } }, deeper, spec, depth + 1),
            },
          },
        ],
      },
    },
  });
  return {
    $switch: {
      branches: [
        { case: isType(value, "object"), then: inDocument(value) },
        {
          case: isType(value, "array"),
          then: { $map: { input: value, as: element, in: { $cond: [isType(`$$${element}`, "object"), inDocument(`$$${element}`), `$$${element}`] } } },
        },
      ],
      default: value,
    },
  };
}
