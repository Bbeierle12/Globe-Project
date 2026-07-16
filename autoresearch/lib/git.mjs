// Git worktree isolation. Each experiment gets its own working tree branched
// from the integration HEAD, so experiments run in parallel without touching
// each other's files or the main checkout. Worktrees live under
// autoresearch/.work/wt/ and are torn down after measurement.
import { run } from "./exec.mjs";
import fs from "node:fs";
import path from "node:path";

const WT_ROOT = path.resolve("autoresearch/.work/wt");

async function git(args, cwd = process.cwd()) {
  const res = await run("git", args, { cwd, timeoutMs: 120000 });
  if (!res.ok) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

export async function headSha(cwd = process.cwd()) {
  return git(["rev-parse", "HEAD"], cwd);
}

export async function currentBranch(cwd = process.cwd()) {
  return git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
}

export async function isClean(cwd = process.cwd()) {
  const res = await run("git", ["status", "--porcelain"], { cwd });
  return res.stdout.trim() === "";
}

// Create an isolated worktree at autoresearch/.work/wt/<id> on a scratch branch.
export async function createWorktree(id, baseSha, cwd = process.cwd()) {
  fs.mkdirSync(WT_ROOT, { recursive: true });
  const dir = path.join(WT_ROOT, id);
  const branch = `autoresearch/wt/${id}`;
  await removeWorktree(id, cwd); // idempotent cleanup of a prior run
  await git(["worktree", "add", "--force", "-B", branch, dir, baseSha], cwd);
  return dir;
}

export async function removeWorktree(id, cwd = process.cwd()) {
  const dir = path.join(WT_ROOT, id);
  const branch = `autoresearch/wt/${id}`;
  await run("git", ["worktree", "remove", "--force", dir], { cwd });
  await run("git", ["branch", "-D", branch], { cwd });
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function pruneWorktrees(cwd = process.cwd()) {
  await run("git", ["worktree", "prune"], { cwd });
}

// Commit whatever the experiment changed in its worktree, so the diff can be
// cherry-picked / a PR opened from it later. Returns the commit sha.
export async function commitAll(dir, message) {
  await git(["add", "-A"], dir);
  await git(["commit", "-m", message, "--no-verify"], dir);
  return headSha(dir);
}

export async function diffStat(dir) {
  const res = await run("git", ["diff", "--stat", "HEAD~1", "HEAD"], { cwd: dir });
  return res.stdout.trim();
}
