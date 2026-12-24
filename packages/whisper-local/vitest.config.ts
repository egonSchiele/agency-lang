import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // tests/ask.test.ts compiles index.agency to index.js. Finish each file
    // before another test can read that shared output half written.
    fileParallelism: false,
  },
});
