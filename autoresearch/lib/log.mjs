// Tiny structured logger. Writes human-readable lines to stderr and appends
// JSONL events to autoresearch/.work/harness.log for the dashboard/audit trail.
import fs from "node:fs";
import path from "node:path";

const LOG_DIR = path.resolve("autoresearch/.work");
const LOG_FILE = path.join(LOG_DIR, "harness.log");

function ts() {
  // Wall-clock is fine here (not inside a Workflow sandbox).
  return new Date().toISOString();
}

function ensureDir() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

export function event(level, phase, msg, data) {
  ensureDir();
  const line = { t: ts(), level, phase, msg, ...(data ? { data } : {}) };
  try {
    fs.appendFileSync(LOG_FILE, JSON.stringify(line) + "\n");
  } catch {
    /* logging must never crash the harness */
  }
  const tag = phase ? `[${phase}]` : "";
  process.stderr.write(`${line.t} ${level.toUpperCase().padEnd(5)} ${tag} ${msg}\n`);
}

export const log = {
  info: (phase, msg, data) => event("info", phase, msg, data),
  warn: (phase, msg, data) => event("warn", phase, msg, data),
  error: (phase, msg, data) => event("error", phase, msg, data),
  ok: (phase, msg, data) => event("ok", phase, msg, data),
};
