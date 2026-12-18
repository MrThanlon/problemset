import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  platform: "node",
  outDir: "dist",
  dts: true,
  sourcemap: true,
  clean: true,
  fixedExtension: false,
  copy: [
    {
      // Language runners (source, compiled binaries, cJSON vendor) live next
      // to the executors; copy them into dist so the packaged output resolves.
      // With `flatten: false` and `to` at outDir level the directory structure
      // is preserved: src/executors/runner -> dist/executors/runner.
      from: "src/executors/runner/",
      to: "dist",
      flatten: false,
    },
  ],
});
