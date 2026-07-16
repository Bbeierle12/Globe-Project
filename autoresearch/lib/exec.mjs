// Shared subprocess runner with timeout + captured output. Used by gates and
// the build/measure step. Never throws on non-zero exit — returns a result.
import { spawn } from "node:child_process";

export function run(cmd, args, opts = {}) {
  const { cwd = process.cwd(), timeoutMs = 20 * 60 * 1000, env = process.env } = opts;
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd, env, shell: false });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      stdout += d.toString();
      if (stdout.length > 2_000_000) stdout = stdout.slice(-1_000_000);
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
      if (stderr.length > 2_000_000) stderr = stderr.slice(-1_000_000);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, timedOut, durationMs: Date.now() - started, stdout, stderr: stderr + "\n" + err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, code, timedOut, durationMs: Date.now() - started, stdout, stderr });
    });
  });
}

// Short tail of combined output, for storing in status without bloating it.
export function tail(result, lines = 25) {
  const combined = (result.stdout + "\n" + result.stderr).trim().split("\n");
  return combined.slice(-lines).join("\n");
}
