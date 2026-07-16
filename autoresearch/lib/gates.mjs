// Correctness gates. These run the project's OWN test suite and linter — the
// harness never invents its own notion of "passing". A candidate that fails any
// required gate is disqualified from promotion no matter how good its metrics are.
//
// The `build` gate is measured inside metrics.buildAndMeasure (one build serves
// both the gate and the numbers), so it is reported by the orchestrator rather
// than run here.
import { run, tail } from "./exec.mjs";

// Gate command table. Kept in sync with config.gates but defined here so the
// harness has a safe default even if config is trimmed.
const GATE_CMDS = {
  lint: ["npm", "run", "lint"],
  unit: ["npm", "run", "test"],
  coverage: ["npm", "run", "test:coverage"],
};

export async function runGate(name, cwd, opts = {}) {
  const cmd = GATE_CMDS[name];
  if (!cmd) return { name, ok: false, skipped: true, reason: `unknown gate ${name}` };
  const res = await run(cmd[0], cmd.slice(1), {
    cwd,
    timeoutMs: opts.timeoutMs || 15 * 60 * 1000,
    env: { ...process.env, VITE_CESIUM_ION_TOKEN: process.env.VITE_CESIUM_ION_TOKEN || "", CI: "true" },
  });
  return {
    name,
    ok: res.ok,
    durationMs: res.durationMs,
    timedOut: res.timedOut,
    code: res.code,
    tail: res.ok ? null : tail(res, 30),
  };
}

// Run the non-build gates in sequence (they contend for CPU; serial keeps the
// signal clean and memory bounded). Stops reporting `ok:false` but always runs
// all so the dashboard shows every gate's status.
export async function runGates(names, cwd, opts = {}) {
  const results = [];
  for (const name of names) {
    results.push(await runGate(name, cwd, opts));
  }
  const allOk = results.every((r) => r.ok);
  return { allOk, results };
}
