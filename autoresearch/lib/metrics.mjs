// Objective measurement. Everything here is deterministic and headless — no GPU,
// no real browser — so a baseline and an experiment measured on different nights
// are directly comparable.
//
//   totalGzipBytes    sum of gzipped JS+CSS emitted by `vite build`  (cold-load latency proxy, PRIMARY)
//   maxChunkGzipBytes largest single gzipped chunk                   (caching / parallel-download proxy)
//   buildMs           wall-clock production build time
//   startupFetchBytes on-disk size of assets fetched before first interaction (runtime data payload)
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { run, tail } from "./exec.mjs";

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function gzipSize(file) {
  return zlib.gzipSync(fs.readFileSync(file), { level: 9 }).length;
}

// Builds the project and measures the emitted bundle. Build success/failure is
// itself the "build" gate, so this returns {ok, error} alongside the metrics.
export async function buildAndMeasure(cwd, opts = {}) {
  const distDir = path.join(cwd, "dist");
  fs.rmSync(distDir, { recursive: true, force: true });

  const res = await run("npm", ["run", "build"], {
    cwd,
    timeoutMs: opts.timeoutMs || 15 * 60 * 1000,
    env: { ...process.env, VITE_CESIUM_ION_TOKEN: process.env.VITE_CESIUM_ION_TOKEN || "" },
  });

  if (!res.ok) {
    return { ok: false, error: tail(res, 40), metrics: null, buildMs: res.durationMs };
  }

  const assetsDir = path.join(distDir, "assets");
  const files = walk(assetsDir).filter((f) => /\.(js|css)$/.test(f));
  const chunks = files.map((f) => ({
    name: path.relative(distDir, f),
    rawBytes: fs.statSync(f).size,
    gzipBytes: gzipSize(f),
  }));
  chunks.sort((a, b) => b.gzipBytes - a.gzipBytes);

  const totalGzipBytes = chunks.reduce((s, c) => s + c.gzipBytes, 0);
  const maxChunkGzipBytes = chunks.length ? chunks[0].gzipBytes : 0;

  return {
    ok: true,
    error: null,
    buildMs: res.durationMs,
    metrics: { totalGzipBytes, maxChunkGzipBytes, buildMs: res.durationMs, chunkCount: chunks.length },
    chunks: chunks.slice(0, 20),
  };
}

// Deterministic size of the assets the app fetches before first interaction.
// The set is declared in config.startupAssets so an experiment that trims one of
// them (e.g. downsampling cities.geojson) moves this guardrail measurably.
export function measureStartupFootprint(cwd, config) {
  let startupFetchBytes = 0;
  const breakdown = [];
  for (const asset of config.startupAssets || []) {
    const full = path.join(cwd, asset.path);
    const bytes = fs.existsSync(full) ? fs.statSync(full).size : 0;
    startupFetchBytes += bytes;
    breakdown.push({ id: asset.id, path: asset.path, bytes });
  }
  return { startupFetchBytes, breakdown };
}

// Full metric collection for one working tree (baseline or an experiment).
export async function collectMetrics(cwd, config, opts = {}) {
  const build = await buildAndMeasure(cwd, opts);
  const startup = measureStartupFootprint(cwd, config);
  if (!build.ok) {
    return { ok: false, error: build.error, metrics: { ...startup, buildMs: build.buildMs }, chunks: [] };
  }
  return {
    ok: true,
    error: null,
    metrics: { ...build.metrics, ...startup },
    chunks: build.chunks,
    startupBreakdown: startup.breakdown,
  };
}

// Signed improvement of a candidate vs baseline for one metric, as a percentage
// where positive = better (accounts for minimize vs maximize).
export function improvementPct(metricSpec, baselineVal, candidateVal) {
  if (baselineVal == null || candidateVal == null || baselineVal === 0) return 0;
  const raw = ((candidateVal - baselineVal) / baselineVal) * 100;
  return metricSpec.direction === "minimize" ? -raw : raw;
}
