import { defineConfig } from "vitest/config";

/**
 * Vitest config — adds ONE guard: the noise-c.wasm emscripten glue installs
 * `process.on("unhandledRejection") -> process.exit(1)` at module evaluation,
 * so any late transport rejection kills the whole worker instead of failing
 * one test (observed as ERR_IPC_CHANNEL_CLOSED suite aborts; see TD-020).
 *
 * The setup file loads the glue ONCE (so its handlers register), then swaps
 * them for logging guards. Later lazy requires hit the module cache and
 * never re-register. No production code changes; no validation weakened.
 */
export default defineConfig({
  test: {
    globalSetup: ["./tests/global-setup-tmp.ts"],
    setupFiles: ["./tests/setup-noise-c-guard.ts"],
    // No test may bind the production sync port (47471) by omission; tests
    // that need a specific port set TIDE_SYNC_PORT themselves.
    env: { TIDE_SYNC_PORT: "0" },
    // Two projects, run one AFTER the other by `npm test` (never together):
    // "main" runs in parallel; "timing" holds wall-clock assertions and runs
    // alone, one file at a time (the npm scripts pass --no-file-parallelism: a
    // project-level option is ignored by vitest 3.2.7), so CPU/disk load from other tests cannot
    // fail a product that meets its budget (TD-136 follow-up).
    projects: [
      { extends: true, test: { name: "main", exclude: ["**/node_modules/**", "tests/timing/**"] } },
      { extends: true, test: { name: "timing", include: ["tests/timing/**/*.test.ts"] } },
    ],
  },
});
