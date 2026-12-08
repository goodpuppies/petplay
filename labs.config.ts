import { defineConfig } from "@pmndrs/labs";

export default defineConfig({
  benchDir: "benches",
  benchMatch: "**/*.bench.ts",
  resultsDir: ".labs",
  runtime: "node",
  blocks: 4,
  blockTime: 0.15,
  gc: true,
});
