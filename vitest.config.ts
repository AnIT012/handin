import { defineConfig } from "vitest/config";

// Many tests start real processes and watch real files. GitHub's Windows runners are slow enough
// that the default 5 s per test ran out on tests that pass in about 1 s here (a different one each run).
export default defineConfig({
  test: {
    testTimeout: 20_000,
  },
});
