// Experiment registry + shared patch helpers.
//
// An experiment is a small, reviewable, reversible code transform that encodes
// one hypothesis. It exports:
//   { id, title, hypothesis, rationale, risk, targetMetric, apply(cwd) }
// `apply` mutates files inside an isolated worktree; it must be deterministic.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const EXP_DIR = path.resolve("autoresearch/experiments");

export async function loadExperiment(id) {
  const file = path.join(EXP_DIR, `${id}.mjs`);
  if (!fs.existsSync(file)) throw new Error(`experiment not found: ${id}`);
  const mod = await import(pathToFileURL(file).href);
  const exp = mod.default;
  if (!exp || !exp.id || typeof exp.apply !== "function") {
    throw new Error(`experiment ${id} is malformed (needs id + apply())`);
  }
  return exp;
}

export async function loadExperiments(ids) {
  return Promise.all(ids.map(loadExperiment));
}

// Inject additional top-level keys into vite.config.js by splicing them in right
// after `defineConfig({`. Base config never defines `build`/`esbuild`, so this
// adds rather than clobbers. Throws if the anchor is missing (fail loud, not silent).
export function injectViteConfig(cwd, snippet) {
  const file = path.join(cwd, "vite.config.js");
  const src = fs.readFileSync(file, "utf8");
  const anchor = "export default defineConfig({";
  if (!src.includes(anchor)) throw new Error("vite.config.js anchor not found");
  const patched = src.replace(anchor, `${anchor}\n  ${snippet.trim()}`);
  fs.writeFileSync(file, patched);
}
