// Hypothesis: the default esbuild minify leaves production console/debugger calls
// and legal-comment banners in the bundle. Dropping them and disabling the
// compressed-size report shrinks shipped JS with zero behavioral risk (tests run
// against source, not the built bundle; only dist output changes).
import { injectViteConfig } from "../lib/experiments.mjs";

export default {
  id: "exp-002-build-minify-tuning",
  title: "Drop console/debugger + legal comments in production build",
  hypothesis: "esbuild `drop` + `legalComments:none` reduces totalGzipBytes without touching runtime behavior or tests.",
  rationale:
    "Production builds don't need console logging or third-party license banners inline. esbuild can strip both during minification. Source is untouched, so lint/unit/coverage are unaffected.",
  risk: "low",
  targetMetric: "totalGzipBytes",
  apply(cwd) {
    injectViteConfig(
      cwd,
      `esbuild: { drop: ["console", "debugger"], legalComments: "none" },
  build: { reportCompressedSize: false },`,
    );
  },
};
