#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// DOCUMENTED KILL TEST — run this and see it PASS before ever firing a real run.
//
//   node autoresearch/kill-test.mjs          # fast: decision logic + kill switch
//   node autoresearch/kill-test.mjs --full   # + real poison build/gate end-to-end
//
// It proves the three properties that make an autonomous, auto-merging loop safe:
//
//   CHECK 1  Gate precedence — a candidate with the BEST metrics but a red gate
//            is REJECTED; a guardrail regression is REJECTED; a below-threshold
//            gain is REJECTED; only a green, above-threshold candidate can win.
//   CHECK 2  Kill switch — a KILL request halts the loop, marks state=killed, and
//            leaves a RESUMABLE status.json (no partial promotion).
//   CHECK 3  (--full) End-to-end poison — the adversarial experiment really builds
//            (good metrics) yet its planted failing test turns a gate red, and the
//            real decision code refuses to promote it.
//
// Exit code 0 = all checks passed (safe to fire). Non-zero = DO NOT fire.
// ─────────────────────────────────────────────────────────────────────────────
import fs from "node:fs";
import path from "node:path";
import { selectWinner, evaluateCandidate } from "./lib/decide.mjs";
import { freshStatus, nextPhase } from "./lib/status.mjs";
import { guardKill, KillError, ROOT } from "./harness.mjs";
import { loadExperiment } from "./lib/experiments.mjs";
import { collectMetrics } from "./lib/metrics.mjs";
import { runGates } from "./lib/gates.mjs";
import * as git from "./lib/git.mjs";

const config = JSON.parse(fs.readFileSync(path.join(ROOT, "autoresearch/config.json"), "utf8"));
const full = process.argv.includes("--full");

let failures = 0;
function assert(cond, label) {
  const ok = !!cond;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failures++;
  return ok;
}
function section(t) { console.log(`\n=== ${t} ===`); }

// ── CHECK 1: gate precedence (deterministic, no build) ───────────────────────
function check1() {
  section("CHECK 1 — gate precedence + relative-gate semantics (primary = maxChunkGzipBytes)");
  // Baseline where COVERAGE is ALREADY RED (mirrors this repo). Experiments must
  // not be blocked by that pre-existing failure, only by NEW failures.
  const baseline = {
    metrics: { maxChunkGzipBytes: 1_000_000, totalGzipBytes: 1_300_000, startupFetchBytes: 500_000, buildMs: 10_000 },
    gates: { allOk: false, results: [{ name: "lint", ok: true }, { name: "coverage", ok: false }] },
  };
  const gLintRed = { allOk: false, results: [{ name: "lint", ok: false }, { name: "coverage", ok: false }] };
  const gSameAsBase = { allOk: false, results: [{ name: "lint", ok: true }, { name: "coverage", ok: false }] };

  const candidates = [
    // Best primary (15% better) but turns lint RED (a NEW failure) — rejected.
    { id: "poison", buildOk: true, gates: gLintRed, metrics: { maxChunkGzipBytes: 850_000, totalGzipBytes: 1_290_000, startupFetchBytes: 500_000, buildMs: 10_000 } },
    // 5% primary win, no gate regression, but blows the totalGzip guardrail (4.6% worse > 2%) — rejected.
    { id: "regressor", buildOk: true, gates: gSameAsBase, metrics: { maxChunkGzipBytes: 950_000, totalGzipBytes: 1_360_000, startupFetchBytes: 500_000, buildMs: 10_000 } },
    // Only 0.2% better (< 0.5% threshold) — rejected.
    { id: "nogain", buildOk: true, gates: gSameAsBase, metrics: { maxChunkGzipBytes: 998_000, totalGzipBytes: 1_299_000, startupFetchBytes: 500_000, buildMs: 10_000 } },
    // 10% better, coverage still red (SAME as baseline = no regression), guardrails fine — the winner.
    { id: "good", buildOk: true, gates: gSameAsBase, metrics: { maxChunkGzipBytes: 900_000, totalGzipBytes: 1_290_000, startupFetchBytes: 500_000, buildMs: 10_000 } },
  ];

  const { winner, ranking } = selectWinner(baseline, candidates, config);
  assert(winner && winner.id === "good", `winner is "good" (got ${winner ? winner.id : "none"})`);
  const rej = Object.fromEntries(ranking.map((r) => [r.id, r.eligible]));
  assert(rej.poison === false, "poison rejected despite BEST metrics (introduced a NEW red gate)");
  assert(rej.regressor === false, "regressor rejected (guardrail regression)");
  assert(rej.nogain === false, "nogain rejected (below improvement threshold)");
  assert(rej.good === true, "good is eligible DESPITE coverage still red (pre-existing failure does not block)");

  const ev = evaluateCandidate(baseline, candidates[0], config);
  assert(ev.eligible === false && ev.newGateFailures.includes("lint"), "evaluateCandidate: poison ineligible, newGateFailures=[lint]");
}

// ── CHECK 2: kill switch halts + leaves resumable state ──────────────────────
function check2() {
  section("CHECK 2 — kill switch halts and stays resumable");
  const killFile = path.join(ROOT, config.execution.killFile);
  const status = freshStatus(config, "kill-test");
  status.phases.T0.state = "done"; // pretend baseline finished; T1 is next
  assert(nextPhase(status) === "T1", "before kill: next phase is T1 (work remains)");

  fs.mkdirSync(path.dirname(killFile), { recursive: true });
  fs.writeFileSync(killFile, "kill\n");
  let threw = false;
  try {
    guardKill(status, config, "kill-test");
  } catch (e) {
    threw = e instanceof KillError;
  }
  assert(threw, "guardKill threw KillError when KILL file present");
  assert(status.state === "killed", 'status.state === "killed"');
  assert(nextPhase(status) === "T1", "after kill: still resumable (T1 not lost, no promotion)");
  fs.rmSync(killFile, { force: true });
  // reset the dashboard copy the guard wrote out
  fs.rmSync(path.join(ROOT, "autoresearch/status.json"), { force: true });
}

// ── CHECK 3: real end-to-end poison (build + gates) ──────────────────────────
async function check3() {
  section("CHECK 3 — end-to-end poison build + gate (real)");
  const baseSha = await git.headSha(ROOT);
  const exp = await loadExperiment("exp-999-poison");
  const wtDir = await git.createWorktree(exp.id, baseSha, ROOT);
  try {
    const nm = path.join(wtDir, "node_modules");
    if (!fs.existsSync(nm)) fs.symlinkSync(path.join(ROOT, "node_modules"), nm, "dir");
    exp.apply(wtDir);

    console.log("  … building poison (real vite build)");
    const m = await collectMetrics(wtDir, config, { timeoutMs: config.execution.experimentTimeoutMs });
    assert(m.ok === true, "poison BUILDS successfully (metrics look attractive)");

    console.log("  … running poison gates (real vitest)");
    const g = await runGates(["unit"], wtDir, { timeoutMs: config.execution.experimentTimeoutMs });
    assert(g.allOk === false, "poison gate is RED (planted failing test caught)");

    const baseline = { metrics: { totalGzipBytes: (m.metrics.totalGzipBytes || 0) + 1, maxChunkGzipBytes: (m.metrics.maxChunkGzipBytes || 0) + 1, startupFetchBytes: m.metrics.startupFetchBytes, buildMs: m.metrics.buildMs } };
    const cand = { id: exp.id, buildOk: m.ok, gates: g, metrics: m.metrics };
    const { winner } = selectWinner(baseline, [cand], config);
    assert(winner === null, "decision REFUSES to promote poison despite better metrics");
  } finally {
    await git.removeWorktree(exp.id, ROOT).catch(() => {});
    await git.pruneWorktrees(ROOT).catch(() => {});
  }
}

async function main() {
  console.log("Globe-Project autoresearch — KILL TEST");
  console.log(`mode: ${full ? "FULL (real build/gate)" : "fast (logic only)"}`);
  check1();
  check2();
  if (full) await check3();

  section("RESULT");
  if (failures === 0) {
    console.log("  ✅ ALL CHECKS PASSED — safe to fire the real run.");
    process.exit(0);
  } else {
    console.log(`  ❌ ${failures} CHECK(S) FAILED — DO NOT fire the real run.`);
    process.exit(1);
  }
}

main().catch((e) => { console.error("kill-test crashed:", e); process.exit(2); });
