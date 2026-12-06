import type { Document } from "mongodb";
import { isMaskedPath } from "../masking/rules.js";
import { maskingStage } from "../masking/stage.js";
import {
  PolicyError,
  assertAllowedFilter,
  assertAllowedPipeline,
  isPlainObject,
  stageName,
} from "../policy/rules.js";
import type { Target } from "../policy/target.js";

/** Resolves another collection or view of the same database, with the same checks as the main target. */
export type ResolveTarget = (collection: string) => Promise<Target>;

/**
 * Checks an agent's pipeline and rewrites the stages that read other
 * collections: a $lookup or $unionWith of a target with masking rules gets
 * that target's masking stage first in its sub-pipeline, joins on masked
 * paths are refused, and $graphLookup may only read targets without rules.
 * The masking stage of the main target itself is added by the caller.
 */
export async function preparePipeline(pipeline: unknown, target: Target, resolve: ResolveTarget): Promise<Document[]> {
  assertAllowedPipeline(pipeline, target);
  return transform(pipeline as Document[], target, resolve);
}

async function transform(pipeline: Document[], target: Target, resolve: ResolveTarget): Promise<Document[]> {
  const out: Document[] = [];
  for (const stage of pipeline) {
    const name = stageName(stage);
    const spec = stage[name];
    if (name === "$lookup") out.push({ $lookup: await prepareLookup(spec, resolve) });
    else if (name === "$unionWith") out.push({ $unionWith: await prepareUnionWith(spec, resolve) });
    else if (name === "$graphLookup") out.push({ $graphLookup: await prepareGraphLookup(spec, resolve) });
    else if (name === "$facet") {
      const facets: Document = {};
      for (const [key, sub] of Object.entries(spec as Document)) facets[key] = await transform(sub as Document[], target, resolve);
      out.push({ $facet: facets });
    } else out.push(stage);
  }
  return out;
}

async function foreignTarget(from: unknown, stage: string, resolve: ResolveTarget): Promise<Target> {
  if (typeof from !== "string") {
    throw new PolicyError(`${stage} must name a collection of the same database as a string.`);
  }
  return resolve(from);
}

/** The sub-pipeline that runs on a foreign target: its masking stage first when it has rules. */
async function foreignPipeline(pipeline: unknown, foreign: Target, resolve: ResolveTarget): Promise<Document[]> {
  const prepared = await preparePipeline(pipeline ?? [], foreign, resolve);
  const mask = maskingStage(foreign.rules);
  return mask ? [mask, ...prepared] : prepared;
}

async function prepareLookup(spec: unknown, resolve: ResolveTarget): Promise<Document> {
  if (!isPlainObject(spec)) throw new PolicyError("$lookup takes an object.");
  const foreign = await foreignTarget(spec.from, "$lookup", resolve);
  // The equality match of localField/foreignField runs on the foreign documents before any sub-pipeline.
  if (typeof spec.foreignField === "string" && isMaskedPath(spec.foreignField, foreign.rules)) {
    throw new PolicyError(`Joining on "${spec.foreignField}" is not allowed because it holds masked fields of "${foreign.collection}".`);
  }
  if (!foreign.masked && spec.pipeline === undefined) return spec;
  return { ...spec, pipeline: await foreignPipeline(spec.pipeline, foreign, resolve) };
}

async function prepareUnionWith(spec: unknown, resolve: ResolveTarget): Promise<Document> {
  const coll = typeof spec === "string" ? spec : isPlainObject(spec) ? spec.coll : undefined;
  const foreign = await foreignTarget(coll, "$unionWith", resolve);
  const pipeline = isPlainObject(spec) ? spec.pipeline : undefined;
  return { coll: foreign.collection, pipeline: await foreignPipeline(pipeline, foreign, resolve) };
}

async function prepareGraphLookup(spec: unknown, resolve: ResolveTarget): Promise<Document> {
  if (!isPlainObject(spec)) throw new PolicyError("$graphLookup takes an object.");
  const foreign = await foreignTarget(spec.from, "$graphLookup", resolve);
  // Its recursive matching cannot run behind a masking stage.
  if (foreign.masked) throw new PolicyError(`$graphLookup is not available on collections with masked fields such as "${foreign.collection}".`);
  if (spec.restrictSearchWithMatch !== undefined) assertAllowedFilter(spec.restrictSearchWithMatch, foreign);
  return spec;
}
