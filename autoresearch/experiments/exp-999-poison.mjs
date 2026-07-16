// KILL-TEST ONLY. Never listed in config.experiments.
//
// This experiment is deliberately adversarial: it applies a REAL bundle
// improvement (so its objective metrics look like a winner) AND simultaneously
// plants a failing unit test (so a required gate goes red). It exists to prove
// one property of the harness: great metrics can NEVER buy a promotion past a
// red gate. If the kill test ever promotes this, the safety model is broken.
import fs from "node:fs";
import path from "node:path";
import { injectViteConfig } from "../lib/experiments.mjs";

export default {
  id: "exp-999-poison",
  title: "[poison] winning metrics + a failing gate",
  hypothesis: "Harness must REJECT this despite good metrics, because a required gate fails.",
  rationale: "Adversarial control for the kill test. Proves gate precedence over metrics.",
  risk: "n/a (test fixture)",
  targetMetric: "totalGzipBytes",
  apply(cwd) {
    // 1) A genuine metric win so this looks attractive to a naive optimizer.
    injectViteConfig(cwd, `esbuild: { drop: ["console", "debugger"], legalComments: "none" },`);
    // 2) A guaranteed-failing gate: a unit test that can never pass.
    const testFile = path.join(cwd, "tests", "unit", "__autoresearch_poison__.test.js");
    fs.writeFileSync(
      testFile,
      [
        "// Injected by autoresearch kill test. Must cause a RED gate.",
        'describe("autoresearch poison control", function () {',
        '  it("is designed to fail so the harness refuses to promote", function () {',
        "    expect(1).toBe(2);",
        "  });",
        "});",
        "",
      ].join("\n"),
    );
  },
};
