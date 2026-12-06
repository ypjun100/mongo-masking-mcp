#!/usr/bin/env node
// Runs the Docker-backed tests against every supported MongoDB line: the
// lowest supported release and the latest patch of each. Pass image names to
// run only some of them, e.g. `npm run test:matrix -- mongo:7.0.0-jammy`.
import { spawnSync } from "node:child_process";

const MONGO_IMAGES = [
  "mongo:5.0.14-focal",
  "mongo:6.0.5-jammy",
  "mongo:6.0.28-jammy",
  "mongo:7.0.0-jammy",
  "mongo:7.0.34-jammy",
  "mongo:8.0.0-noble",
  "mongo:8.0.34-noble",
  // The last 8.2 release before 8.2.6.
  "mongo:8.2.5-noble",
  "mongo:8.3.13-noble",
  "mongo:9.0.8-resolute",
];

const ATLAS_LOCAL_IMAGES = ["mongodb/mongodb-atlas-local:8.0.38-20261124T121746Z", "mongodb/mongodb-atlas-local:9.0.4"];

/** The tests whose behaviour depends on the server version. Proxy tests do not and run in `npm run test:live`. */
const VERSIONED_TESTS = [
  "test/live/mongo.live.test.ts",
  "test/live/registry.live.test.ts",
  "test/live/target.live.test.ts",
  "test/live/masking.live.test.ts",
  "test/live/nested.live.test.ts",
  "test/live/tools.live.test.ts",
  "test/live/projection.live.test.ts",
  "test/live/metadata.live.test.ts",
  "test/live/readonly.live.test.ts",
];

const selected = process.argv.slice(2);
const pick = (images) => (selected.length === 0 ? images : images.filter((image) => selected.includes(image)));

const run = (env, files) =>
  spawnSync("npx", ["vitest", "run", "--config", "vitest.live.config.ts", ...files], { env: { ...process.env, ...env }, stdio: "inherit" }).status === 0;

const results = [];
for (const image of pick(MONGO_IMAGES)) {
  console.log(`\n=== ${image}`);
  results.push([image, run({ MONGO_IMAGE: image }, VERSIONED_TESTS)]);
}
for (const image of pick(ATLAS_LOCAL_IMAGES)) {
  console.log(`\n=== ${image}`);
  results.push([image, run({ ATLAS_LOCAL_IMAGE: image }, ["test/live/search.live.test.ts"])]);
}

console.log("\nVersion matrix:");
for (const [image, passed] of results) console.log(`  ${passed ? "pass" : "FAIL"}  ${image}`);
process.exit(results.every(([, passed]) => passed) ? 0 : 1);
