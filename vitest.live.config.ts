import { defineConfig } from "vitest/config";

/** Live checks start Docker containers (MongoDB, proxies), so they are opt-in and run one file at a time. */
export default defineConfig({
  test: {
    include: ["test/live/**/*.live.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 300_000,
    pool: "forks",
    fileParallelism: false,
  },
});
