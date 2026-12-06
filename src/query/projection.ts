import type { Document } from "mongodb";
import { PolicyError, walk } from "../policy/rules.js";
import type { Target } from "../policy/target.js";

/**
 * The stages that apply a find projection after the masking stage. Plain
 * inclusion, exclusion and expression projections mean the same in find and
 * in $project.
 */
export function projectionStages(projection: Document | undefined, target: Target): Document[] {
  if (!projection || Object.keys(projection).length === 0) return [];
  walk(projection, (key) => {
    if (key === "$slice" || key === "$elemMatch") {
      throw new PolicyError(`The ${key} projection operator is not supported yet.`);
    }
  });
  if (Object.keys(projection).some((key) => key.endsWith(".$"))) {
    throw new PolicyError(target.masked ? "The positional $ projection is not available on collections with masked fields." : "The positional $ projection is not supported yet.");
  }
  return [{ $project: projection }];
}
