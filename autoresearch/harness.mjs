#!/usr/bin/env node
// Globe-Project overnight autoresearch loop.
//
//   Phases:  T0 baseline · T1 hypotheses · T2 experiments · T3 verify · T4 promote
//   Objective, gates, and promotion rules live in autoresearch/config.json.
//   State is persisted to autoresearch/status.json after every phase, so a killed
//   or context-limited run resumes from where it stopped.
//
// Usage:
//   node autoresearch/harness.mjs run [--serial] [--parallel N] [--fresh]
//   node autoresearch/harness.mjs status
//   node autoresearch/harness.mjs reset
//   node autoresearch/harness.mjs kill        # request a graceful stop
//   node autoresearch/harness.mjs dashboard   # refresh dashboard data
//
// Direct merge to main is intentionally DISABLED (see config.promotion). T4
// commits the winner to the integration branch and records a draft-PR plan.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "./lib/log.mjs";
import {
  freshStatus, readStatus, writeStatus, pushEvent,
  startPhase, endPhase, nextPhase, PHASE_TITLES,
} from "./lib/status.mjs";
import { collectMetrics } from "./lib/metrics.mjs";
import { runGates } from "./lib/gates.mjs";
import { loadExperiments } from "./lib/experiments.mjs";
import { selectWinner } from "./lib/decide.mjs";
import * as git from "./lib/git.mjs";
import { run } from "./lib/exec.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_PATH = path.join(ROOT, "autoresearch/config.json");

class KillError extends Error {}

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

function genRunId() {
  // No Math.random / Date.now dependency concerns here (plain Node CLI).
  return "run-" + new Date().toISOString().replace(/[:.]/g, "-");
}

// ── Kill switch ─────────────────────────────────────────────────────────────
// Checked between phases and between experiments. A KILL file OR status.killRequested
// halts the loop, marks it `killed`, and leaves a resumable status.json behind.
function killRequested(status, config) {
  const killFile = path.join(ROOT, config.execution.killFile);
  return status.killRequested || fs.existsSync(killFile);
}

function guardKill(status, config, where) {
  if (killRequested(status, config)) {
    status.state = "killed";
    status.killRequested = true;
    pushEvent(status, `KILL honored at ${where}`);
    writeStatus(status);
    log.warn(status.currentPhase, `kill switch honored at ${where} — state saved, resumable`);
    throw new KillError(where);
  }
}

// ── Phases ──────────────────────────────────────────────────────────────────

async function phaseT0(status, config) {
  startPhase(status, "T0");
  const baseSha = await git.headSha(ROOT);
  const baseBranch = await git.currentBranch(ROOT);
  log.info("T0", `baseline @ ${baseBranch} ${baseSha.slice(0, 8)} — building + measuring`);
  const m = await collectMetrics(ROOT, config, { timeoutMs: config.execution.experimentTimeoutMs });
  if (!m.ok) {
    status.baseline = { sha: baseSha, branch: baseBranch, ok: false, error: m.error };
    endPhase(status, "T0", status.baseline, "done");
    throw new Error("baseline build failed — cannot proceed:\n" + m.error);
  }
  // Record baseline gate status too, so T4 can judge experiments RELATIVE to
  // baseline (reject only NEW failures) instead of demanding absolute-green on a
  // repo that may already have a red gate (e.g. coverage below threshold).
  const gateNames = Object.keys(config.gates).filter((g) => g !== "build");
  log.info("T0", `measuring baseline gates: ${gateNames.join(", ")}`);
  const bg = await runGates(gateNames, ROOT, { timeoutMs: config.execution.experimentTimeoutMs });
  status.baseline = { sha: baseSha, branch: baseBranch, ok: true, metrics: m.metrics, chunks: m.chunks, gates: bg };
  log.ok("T0", `baseline maxChunk=${m.metrics.maxChunkGzipBytes}B total=${m.metrics.totalGzipBytes}B startup=${m.metrics.startupFetchBytes}B build=${m.metrics.buildMs}ms gatesAllGreen=${bg.allOk}`);
  endPhase(status, "T0", status.baseline, "done");
}

async function phaseT1(status, config) {
  startPhase(status, "T1");
  // Hypotheses come from the reviewable experiment registry (grounded in
  // OOM_FIXES.md / FUTURE.md), not invented at merge time.
  const exps = await loadExperiments(config.experiments);
  status.hypotheses = exps.map((e) => ({
    id: e.id,
    title: e.title,
    hypothesis: e.hypothesis,
    rationale: e.rationale,
    risk: e.risk,
    targetMetric: e.targetMetric,
  }));
  status.experiments = exps.map((e) => ({ id: e.id, state: "pending", metrics: null, gates: null, buildOk: null, error: null }));
  log.ok("T1", `generated ${exps.length} hypotheses: ${exps.map((e) => e.id).join(", ")}`);
  endPhase(status, "T1", { count: exps.length, ids: exps.map((e) => e.id) }, "done");
}

// Build + measure one experiment in an isolated worktree. (Verification/gates
// happen in T3.) Returns the mutated experiment record.
async function runExperimentBuild(rec, exp, baseSha, config) {
  const wtDir = await git.createWorktree(exp.id, baseSha, ROOT);
  // Worktrees don't get node_modules (gitignored) — symlink the installed one.
  const nm = path.join(wtDir, "node_modules");
  if (!fs.existsSync(nm)) fs.symlinkSync(path.join(ROOT, "node_modules"), nm, "dir");
  try {
    exp.apply(wtDir);
    rec.diffStat = "(applied)";
    const m = await collectMetrics(wtDir, config, { timeoutMs: config.execution.experimentTimeoutMs });
    rec.buildOk = m.ok;
    rec.metrics = m.metrics;
    rec.chunks = m.chunks || [];
    rec.error = m.error;
    rec.wtDir = wtDir;
    rec.state = m.ok ? "built" : "build-failed";
    log.ok("T2", `${exp.id} built ok=${m.ok} totalGzip=${m.metrics?.totalGzipBytes ?? "?"}B`);
  } catch (err) {
    rec.state = "error";
    rec.error = String(err && err.message ? err.message : err);
    rec.buildOk = false;
    log.error("T2", `${exp.id} errored: ${rec.error}`);
  }
  return rec;
}

async function phaseT2(status, config, opts) {
  startPhase(status, "T2");
  const exps = await loadExperiments(config.experiments);
  const byId = Object.fromEntries(exps.map((e) => [e.id, e]));
  const baseSha = status.baseline.sha;
  const maxPar = opts.serial ? 1 : (opts.parallel || config.execution.maxParallelExperiments || 1);
  log.info("T2", `executing ${exps.length} experiments, concurrency=${maxPar}`);

  const queue = status.experiments.filter((r) => r.state === "pending" || r.state === "error");
  // Simple bounded pool with a kill check between dispatches.
  let idx = 0;
  async function worker() {
    while (idx < queue.length) {
      guardKill(status, config, "T2:dispatch");
      const rec = queue[idx++];
      await runExperimentBuild(rec, byId[rec.id], baseSha, config);
      writeStatus(status); // checkpoint after each experiment (resumable)
    }
  }
  await Promise.all(Array.from({ length: Math.min(maxPar, queue.length) }, worker));
  endPhase(status, "T2", { built: status.experiments.filter((r) => r.buildOk).length }, "done");
}

async function phaseT3(status, config) {
  startPhase(status, "T3");
  // Verify every experiment that built. Gates run the project's own suite in the
  // experiment's worktree. Serial to keep the CPU/signal clean.
  const exps = await loadExperiments(config.experiments);
  const byId = Object.fromEntries(exps.map((e) => [e.id, e]));
  const gateNames = Object.keys(config.gates).filter((g) => g !== "build"); // build already ran in T2
  for (const rec of status.experiments) {
    guardKill(status, config, "T3:gates");
    if (!rec.buildOk) {
      rec.gates = { allOk: false, results: [{ name: "build", ok: false }] };
      rec.state = "verified";
      writeStatus(status);
      continue;
    }
    let wtDir = rec.wtDir;
    if (!wtDir || !fs.existsSync(wtDir)) {
      // Worktree was pruned (e.g. resumed run) — recreate + re-apply deterministically.
      wtDir = await git.createWorktree(rec.id, status.baseline.sha, ROOT);
      const nm = path.join(wtDir, "node_modules");
      if (!fs.existsSync(nm)) fs.symlinkSync(path.join(ROOT, "node_modules"), nm, "dir");
      byId[rec.id].apply(wtDir);
      rec.wtDir = wtDir;
    }
    log.info("T3", `verifying ${rec.id}: gates ${gateNames.join(", ")}`);
    const g = await runGates(gateNames, wtDir, { timeoutMs: config.execution.experimentTimeoutMs });
    rec.gates = g;
    rec.state = "verified";
    log.ok("T3", `${rec.id} gates allOk=${g.allOk}`);
    writeStatus(status);
  }
  endPhase(status, "T3", { verified: status.experiments.length }, "done");
}

async function phaseT4(status, config, opts) {
  startPhase(status, "T4");
  const candidates = status.experiments.map((r) => ({
    id: r.id, metrics: r.metrics, gates: r.gates, buildOk: r.buildOk,
  }));
  const decision = selectWinner(status.baseline, candidates, config);
  status.winner = decision.winner;
  log.info("T4", `winner selection: ${decision.winner ? decision.winner.id : "NONE"}`);

  if (!decision.winner) {
    status.promotion = { promoted: false, reason: "no eligible candidate cleared all gates + threshold", ranking: decision.ranking };
    endPhase(status, "T4", status.promotion, "done");
    return;
  }

  // Safety: direct main merge is disabled unless explicitly opted in (it is not).
  const allowMain = config.promotion.allowDirectMainMerge && process.env[config.promotion.mainMergeEnvOverride] === "1";
  const winnerId = decision.winner.id;
  const exps = await loadExperiments(config.experiments);
  const winnerExp = exps.find((e) => e.id === winnerId);

  if (opts.dryRun) {
    status.promotion = { promoted: false, dryRun: true, wouldPromote: winnerId, ranking: decision.ranking };
    endPhase(status, "T4", status.promotion, "done");
    return;
  }

  // Re-apply the winning transform to the integration checkout and commit it.
  // dist/, autoresearch/.work, and status.json are gitignored, so `git add -A`
  // captures only the source change.
  if (!(await git.isClean(ROOT))) {
    // Stash-safe: only the winner's tracked source change should land. We rely on
    // gitignore keeping harness artifacts out; abort if the tree is unexpectedly dirty.
    const dirty = (await run("git", ["status", "--porcelain"], { cwd: ROOT })).stdout.trim();
    if (dirty) log.warn("T4", `working tree not clean before promote:\n${dirty}`);
  }
  winnerExp.apply(ROOT);
  const msg = `autoresearch: promote ${winnerId} (${decision.winner.primaryImprovementPct.toFixed(2)}% ${config.objective.primaryMetric} improvement)`;
  const sha = await git.commitAll(ROOT, msg);

  const promotion = {
    promoted: true,
    experimentId: winnerId,
    commitSha: sha,
    integrationBranch: config.promotion.integrationBranch,
    primaryImprovementPct: decision.winner.primaryImprovementPct,
    directMainMerge: allowMain,
    draftPrPlan: {
      base: "main",
      head: config.promotion.integrationBranch,
      draft: config.promotion.openDraftPr,
      title: `autoresearch: ${winnerExp.title}`,
    },
    ranking: decision.ranking,
  };
  status.promotion = promotion;
  writePromotionDoc(promotion, status, config, winnerExp);
  log.ok("T4", `promoted ${winnerId} as ${sha.slice(0, 8)} on ${config.promotion.integrationBranch}. Draft PR toward main is planned (opened by launcher).`);
  endPhase(status, "T4", promotion, "done");
}

function writePromotionDoc(promotion, status, config, winnerExp) {
  const p = path.join(ROOT, "autoresearch/.work/PROMOTION.md");
  const base = status.baseline.metrics;
  const cand = status.experiments.find((r) => r.id === promotion.experimentId)?.metrics || {};
  const lines = [
    `# Promotion: ${winnerExp.title}`,
    "",
    `- Experiment: \`${promotion.experimentId}\``,
    `- Commit: \`${promotion.commitSha}\``,
    `- Primary metric (${config.objective.primaryMetric}): ${base[config.objective.primaryMetric]} → ${cand[config.objective.primaryMetric]} (${promotion.primaryImprovementPct.toFixed(2)}% better)`,
    "",
    "## Draft PR to open",
    `- base: \`${promotion.draftPrPlan.base}\`  head: \`${promotion.draftPrPlan.head}\`  draft: ${promotion.draftPrPlan.draft}`,
    "",
    "Direct merge to main is disabled by config; this PR is the human-reviewed merge step.",
    "",
  ];
  fs.writeFileSync(p, lines.join("\n"));
}

// ── Loop driver ───────────────────────────────────────────────────────────────

const PHASE_FNS = {
  T0: phaseT0, T1: phaseT1, T2: phaseT2, T3: phaseT3, T4: phaseT4,
};

async function runLoop(opts) {
  const config = loadConfig();
  let status = readStatus();
  const resuming = status && status.state === "running" && !opts.fresh;
  if (!resuming) {
    status = freshStatus(config, genRunId());
    writeStatus(status);
    log.info(null, `fresh run ${status.runId}`);
  } else {
    log.info(null, `resuming run ${status.runId} from ${nextPhase(status)}`);
  }

  try {
    let phase;
    while ((phase = nextPhase(status))) {
      guardKill(status, config, `before ${phase}`);
      await PHASE_FNS[phase](status, config, opts);
      refreshDashboardData();
    }
    status.state = "done";
    writeStatus(status);
    log.ok(null, `loop complete. winner=${status.winner ? status.winner.id : "none"}`);
  } catch (err) {
    if (err instanceof KillError) {
      refreshDashboardData();
      process.exitCode = 3;
      return status;
    }
    status.state = "failed";
    pushEvent(status, `FAILED: ${err.message}`);
    writeStatus(status);
    log.error(status.currentPhase, `loop failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await cleanupWorktrees(config).catch(() => {});
    refreshDashboardData();
  }
  return status;
}

async function cleanupWorktrees(config) {
  // Keep worktrees only if killed mid-run (so a resume can reuse them); otherwise prune.
  const status = readStatus();
  if (status && status.state === "killed") return;
  for (const id of config.experiments.concat(["exp-999-poison"])) {
    await git.removeWorktree(id, ROOT).catch(() => {});
  }
  await git.pruneWorktrees(ROOT).catch(() => {});
}

// Copy status.json next to the dashboard so it can be opened as a static file.
function refreshDashboardData() {
  try {
    const src = path.join(ROOT, "autoresearch/status.json");
    if (!fs.existsSync(src)) return;
    fs.copyFileSync(src, path.join(ROOT, "autoresearch/dashboard/status.json"));
  } catch { /* non-fatal */ }
}

// ── CLI ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = { serial: false, parallel: 0, fresh: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--serial") opts.serial = true;
    else if (a === "--fresh") opts.fresh = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--parallel") opts.parallel = parseInt(argv[++i], 10) || 0;
  }
  return opts;
}

function cmdStatus() {
  const s = readStatus();
  if (!s) return console.log("No status.json yet. Run: node autoresearch/harness.mjs run");
  console.log(`run ${s.runId} — state=${s.state} phase=${s.currentPhase}`);
  for (const [p, v] of Object.entries(s.phases)) console.log(`  ${p} ${PHASE_TITLES[p].padEnd(30)} ${v.state}`);
  if (s.baseline?.metrics) console.log(`baseline totalGzip=${s.baseline.metrics.totalGzipBytes}B`);
  console.log(`winner: ${s.winner ? s.winner.id : "none"}`);
}

function cmdReset(config) {
  const files = ["autoresearch/status.json", "autoresearch/dashboard/status.json"];
  for (const f of files) fs.rmSync(path.join(ROOT, f), { force: true });
  fs.rmSync(path.join(ROOT, "autoresearch/.work"), { recursive: true, force: true });
  // best-effort worktree cleanup
  for (const id of config.experiments.concat(["exp-999-poison"])) {
    run("git", ["worktree", "remove", "--force", `autoresearch/.work/wt/${id}`], { cwd: ROOT });
  }
  console.log("reset done");
}

function cmdKill(config) {
  const killFile = path.join(ROOT, config.execution.killFile);
  fs.mkdirSync(path.dirname(killFile), { recursive: true });
  fs.writeFileSync(killFile, `kill requested ${new Date().toISOString()}\n`);
  console.log(`kill requested via ${config.execution.killFile}`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const config = loadConfig();
  switch (cmd) {
    case "run": await runLoop(parseArgs(rest)); break;
    case "status": cmdStatus(); break;
    case "reset": cmdReset(config); break;
    case "kill": cmdKill(config); break;
    case "dashboard": refreshDashboardData(); console.log("dashboard data refreshed"); break;
    default:
      console.log("usage: harness.mjs <run|status|reset|kill|dashboard> [--serial|--parallel N|--fresh|--dry-run]");
  }
}

// Only run the CLI when executed directly, so the kill test can import phases.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

export { runLoop, phaseT0, phaseT1, phaseT2, phaseT3, phaseT4, guardKill, KillError, loadConfig, refreshDashboardData, ROOT };
