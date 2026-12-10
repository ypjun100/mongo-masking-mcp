#!/usr/bin/env node
import { nodeVersionProblem } from "./node-version.js";

// Check the runtime before loading anything else: the driver and the MCP SDK
// may fail to load on an older Node, and that failure would hide the cause.
const problem = nodeVersionProblem(process.versions.node);
if (problem) {
  process.stderr.write(`${problem}\n`);
  process.exit(1);
}

const { run } = await import("./run.js");

run().catch((error: unknown) => {
  // stdout is the MCP channel; diagnostics go to stderr only.
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
