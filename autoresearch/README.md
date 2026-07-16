# Globe-Project Autoresearch Loop

An unattended, resumable optimization harness. It measures a baseline, generates
hypotheses, runs experiments in isolated worktrees, verifies each against the
project's own test suite, and promotes the winner — refusing to promote anything
that fails a gate. Designed to run overnight and survive being killed or hitting a
context limit.

```
T0 ──▶ T1 ──▶ T2 ──▶ T3 ──▶ T4
baseline  hypotheses  experiments  verify  promote
```

## Objective (measurable)

**Minimize cold-load footprint** — the bytes a first-time visitor downloads and
parses before the globe is interactive. Chosen because it is real (the repo's
[`OOM_FIXES.md`](../OOM_FIXES.md) documents load/memory pain), it is measurable
**headlessly and deterministically** (no GPU, no flaky browser timing), and the
project ships a real test suite to gate against.

| Metric | Role | Source | Meaning |
|---|---|---|---|
| `totalGzipBytes` | **primary** | `vite build` | Gzipped JS+CSS — cold-load latency proxy |
| `maxChunkGzipBytes` | guardrail (≤5% regress) | `vite build` | Largest chunk — caching / parallel-download |
| `startupFetchBytes` | guardrail (0% regress) | on-disk | Data fetched before first interaction |
| `buildMs` | guardrail (≤50% regress) | `vite build` | Production build time |

All metric/gate/promotion parameters live in [`config.json`](./config.json).

## Phases

- **T0 — Baseline.** Build + measure the integration checkout. Records metrics and
  the base commit SHA. Aborts the run if the baseline can't even build.
- **T1 — Hypotheses.** Loaded from the reviewable experiment registry
  ([`experiments/`](./experiments)), which is grounded in `OOM_FIXES.md` /
  `FUTURE.md`. Hypotheses are code, reviewed like code — never invented at merge time.
- **T2 — Experiments.** Each experiment runs in its own `git worktree` (parallel,
  bounded concurrency), applies its transform, and is built + measured. Checkpointed
  after every experiment.
- **T3 — Verify.** Each experiment's worktree is run through the project's real
  gates (`lint`, `test`, `test:coverage`; build already ran in T2). A red gate
  disqualifies the candidate regardless of its metrics.
- **T4 — Promote.** The winner = the eligible candidate with the largest primary
  improvement. Eligible ⇔ build ok **and** all required gates green **and** no
  guardrail regressed past tolerance **and** primary improved ≥
  `minImprovementPct`. The winner's transform is committed to the integration
  branch and a **draft PR toward `main`** is planned. If nothing is eligible, the
  run promotes nothing and says so.

## Resumability

After every phase (and every experiment) the harness writes
[`status.json`](./status.json) atomically (temp-file + rename). On restart it
resumes from the first phase not marked `done`:

```bash
node autoresearch/harness.mjs run            # start or resume automatically
node autoresearch/harness.mjs run --fresh    # force a new run
node autoresearch/harness.mjs status         # print current state
```

This is what lets the loop survive a killed process, an overnight container
recycle, or a context limit — no phase is ever repeated once `done`, and no
partial promotion can be left behind.

## Kill test (run BEFORE firing a real run)

```bash
npm run autoresearch:kill-test            # fast: decision logic + kill switch
node autoresearch/kill-test.mjs --full    # + real poison build/gate end-to-end
```

It proves the three properties that make an auto-merging loop safe:

1. **Gate precedence** — a candidate with the *best* metrics but a red gate is
   rejected; a guardrail regression is rejected; a sub-threshold gain is rejected;
   only a green, above-threshold candidate can win.
2. **Kill switch** — a `KILL` request halts the loop, marks `state=killed`, and
   leaves a *resumable* `status.json` with **no partial promotion**.
3. **End-to-end poison** (`--full`) — [`exp-999-poison`](./experiments/exp-999-poison.mjs)
   really builds with attractive metrics, yet its planted failing test turns a gate
   red and the real decision code refuses to promote it.

Exit code `0` = safe to fire. Non-zero = do **not** fire.

### Killing a live run

```bash
npm run autoresearch:kill      # writes autoresearch/.work/KILL
```

The harness checks for the kill signal before each phase and between experiments,
saves state, and exits cleanly. Re-run `node autoresearch/harness.mjs run` to resume.

## Dashboard

```bash
npm run autoresearch:dashboard   # serves http://localhost:4173
```

Live view of phase progress, baseline metrics, the experiment leaderboard (per-metric
deltas, build/gate status, eligibility + rejection reasons), and the promotion
decision. It reads `status.json`, which the harness refreshes after every phase, and
auto-refreshes every 4s. Theme-aware (light/dark).

## Safety model — "merge to main"

Direct, silent merge into `main` is **disabled**. T4's automated git step commits
the winner to the **integration branch** (`claude/globe-autoresearch-loop-xoazcv`)
and records a **draft PR** plan toward `main` (written to
`autoresearch/.work/PROMOTION.md`). The human review + merge of that draft PR is the
real merge-to-main step.

Re-enabling direct main merge requires **both** `promotion.allowDirectMainMerge:
true` in `config.json` **and** the env override `GLOBE_AUTORESEARCH_ALLOW_MAIN=1` —
intentionally left off. This keeps an autonomous overnight process from pushing
unreviewed code to `main`, while still fully automating everything up to the PR.

## Adding an experiment

Create `experiments/exp-NNN-name.mjs` exporting
`{ id, title, hypothesis, rationale, risk, targetMetric, apply(cwd) }` where
`apply` deterministically edits files in the given worktree, then add its id to
`config.experiments`. Keep transforms small, reversible, and reviewable — T4 can
promote them.

## Files

```
autoresearch/
  config.json              objective, metrics, gates, promotion rules
  harness.mjs              phase orchestrator (run/status/reset/kill/dashboard)
  kill-test.mjs            documented pre-flight safety test
  status.json              resumable run state (gitignored)
  lib/                     status · metrics · gates · decide · git · experiments · exec · log
  experiments/             one file per hypothesis (+ exp-999-poison for the kill test)
  dashboard/               static dashboard + tiny static server
  .work/                   worktrees, logs, PROMOTION.md (gitignored)
```
