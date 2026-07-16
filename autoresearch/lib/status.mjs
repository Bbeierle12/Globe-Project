// Resumable status file. This is the single source of truth that lets the loop
// survive a killed process, a context limit, or an overnight restart: every
// phase writes its result here atomically, and `resume()` restarts from the
// first phase that is not yet `done`.
import fs from "node:fs";
import path from "node:path";

export const PHASES = ["T0", "T1", "T2", "T3", "T4"];

export const PHASE_TITLES = {
  T0: "Baseline measurement",
  T1: "Hypothesis generation",
  T2: "Parallel experiment execution",
  T3: "Verification against test suite",
  T4: "Promotion of the winner",
};

const STATUS_FILE = path.resolve("autoresearch/status.json");

export function freshStatus(config, runId) {
  const phases = {};
  for (const p of PHASES) {
    phases[p] = { state: "pending", title: PHASE_TITLES[p], startedAt: null, endedAt: null, result: null };
  }
  return {
    schema: 1,
    runId,
    objective: config.objective,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    state: "running", // running | done | failed | killed
    killRequested: false,
    currentPhase: "T0",
    phases,
    baseline: null,
    hypotheses: [],
    experiments: [], // { id, state, metrics, gates, delta, error }
    winner: null,
    promotion: null,
    events: [],
  };
}

export function readStatus() {
  if (!fs.existsSync(STATUS_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(STATUS_FILE, "utf8"));
  } catch {
    return null;
  }
}

// Atomic write: write to a temp file then rename, so a crash mid-write can never
// leave a half-written status.json that would break resume.
export function writeStatus(status) {
  status.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
  const tmp = STATUS_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(status, null, 2));
  fs.renameSync(tmp, STATUS_FILE);
  return status;
}

export function pushEvent(status, msg) {
  status.events.push({ t: new Date().toISOString(), msg });
  if (status.events.length > 500) status.events.shift();
}

export function startPhase(status, phase) {
  status.currentPhase = phase;
  status.phases[phase].state = "running";
  status.phases[phase].startedAt = new Date().toISOString();
  pushEvent(status, `${phase} (${PHASE_TITLES[phase]}) started`);
  writeStatus(status);
}

export function endPhase(status, phase, result, state = "done") {
  status.phases[phase].state = state;
  status.phases[phase].endedAt = new Date().toISOString();
  status.phases[phase].result = result || null;
  pushEvent(status, `${phase} ${state}`);
  writeStatus(status);
}

// The next phase to run, or null if all are done. This is what makes the loop
// resumable: on restart we skip every phase already marked `done`.
export function nextPhase(status) {
  for (const p of PHASES) {
    if (status.phases[p].state !== "done") return p;
  }
  return null;
}
