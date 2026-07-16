// Promotion decision logic — the safety-critical core, isolated so the kill test
// can prove its properties deterministically without a multi-minute build.
//
// A candidate is eligible to win ONLY if ALL hold:
//   1. its build succeeded,
//   2. every required correctness gate is green,
//   3. no guardrail metric regressed beyond its tolerance,
//   4. the primary metric improved by at least config.promotion.minImprovementPct.
// Metrics can never override a red gate (property proven by the kill test).
import { improvementPct } from "./metrics.mjs";

export function evaluateCandidate(baseline, cand, config) {
  const reasons = [];
  const primaryId = config.objective.primaryMetric;
  const primarySpec = config.metrics[primaryId];

  const buildOk = cand.buildOk !== false && cand.metrics != null;
  if (!buildOk) reasons.push("build failed");

  const gatesGreen = !!(cand.gates && cand.gates.allOk);
  if (!gatesGreen) reasons.push("one or more required gates failed");

  // Guardrails: reject if any guardrail metric regressed past tolerance.
  let guardrailOk = true;
  const guardrailDetail = [];
  if (buildOk) {
    for (const [id, spec] of Object.entries(config.metrics)) {
      if (spec.role !== "guardrail") continue;
      const base = baseline.metrics?.[id];
      const now = cand.metrics?.[id];
      if (base == null || now == null) continue;
      const impPct = improvementPct(spec, base, now); // positive = better
      const tol = spec.regressionTolerancePct ?? 0;
      const regressed = impPct < -tol;
      if (regressed) {
        guardrailOk = false;
        reasons.push(`guardrail ${id} regressed ${(-impPct).toFixed(2)}% (tol ${tol}%)`);
      }
      guardrailDetail.push({ id, improvementPct: impPct, tolerancePct: tol, regressed });
    }
  }

  const primaryImprovementPct = buildOk
    ? improvementPct(primarySpec, baseline.metrics?.[primaryId], cand.metrics?.[primaryId])
    : 0;
  const minImp = config.promotion.minImprovementPct;
  const meetsThreshold = primaryImprovementPct >= minImp;
  if (buildOk && !meetsThreshold) {
    reasons.push(`primary ${primaryId} improved ${primaryImprovementPct.toFixed(2)}% < required ${minImp}%`);
  }

  const eligible = buildOk && gatesGreen && guardrailOk && meetsThreshold;
  return {
    id: cand.id,
    eligible,
    buildOk,
    gatesGreen,
    guardrailOk,
    primaryImprovementPct,
    guardrailDetail,
    reasons,
  };
}

export function selectWinner(baseline, candidates, config) {
  const evaluations = candidates.map((c) => ({ ...evaluateCandidate(baseline, c, config), _cand: c }));
  const eligible = evaluations.filter((e) => e.eligible);
  // Best = largest primary improvement among eligible candidates.
  eligible.sort((a, b) => b.primaryImprovementPct - a.primaryImprovementPct);
  const winner = eligible.length ? eligible[0] : null;
  return {
    winner: winner ? { id: winner.id, primaryImprovementPct: winner.primaryImprovementPct } : null,
    ranking: evaluations
      .map((e) => ({
        id: e.id,
        eligible: e.eligible,
        primaryImprovementPct: e.primaryImprovementPct,
        gatesGreen: e.gatesGreen,
        guardrailOk: e.guardrailOk,
        buildOk: e.buildOk,
        reasons: e.reasons,
      }))
      .sort((a, b) => b.primaryImprovementPct - a.primaryImprovementPct),
  };
}
