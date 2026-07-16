// Hypothesis: Cesium dominates the bundle and is currently merged into whatever
// chunk imports it. Splitting Cesium into its own manual chunk lets the browser
// cache the (rarely-changing) engine separately from app code and download it in
// parallel — reducing the largest single chunk even if total bytes barely move.
import { injectViteConfig } from "../lib/experiments.mjs";

export default {
  id: "exp-001-cesium-manual-chunk",
  title: "Split Cesium into its own manual chunk",
  hypothesis: "Isolating Cesium into a dedicated chunk lowers maxChunkGzipBytes and improves cache reuse across deploys.",
  rationale:
    "Cesium is by far the heaviest dependency. A manualChunks split keeps app-code edits from busting the Cesium cache entry and enables parallel download of engine vs app.",
  risk: "low",
  targetMetric: "maxChunkGzipBytes",
  apply(cwd) {
    injectViteConfig(
      cwd,
      `build: { rollupOptions: { output: { manualChunks: { cesium: ["cesium"] } } } },`,
    );
  },
};
