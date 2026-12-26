import { canonicalJson, sha256Hex, type BuiltinBundle } from "./protocol.ts";

/** Only paired numeric evidence enters the release service. Raw cases stay in the lab. */
export interface Arm {
  passed: boolean;
  decisions: number;
  ms: number;
  costMicros: number | null;
}
export interface Pair {
  id: string;
  environment: string;
  candidateId: string;
  baseline: Arm;
  candidate: Arm;
  hit: boolean;
}
export interface Evaluation {
  reportId: string;
  bundleId: string;
  digest: string;
  dataset: string;
  mode: "fixture" | "device";
  checks: Record<"oldLayout" | "ambiguous" | "inputFocus" | "commit" | "crossApp" | "duplicate" | "rollback", boolean>;
  pairs: Pair[];
}

function fields(v: unknown, names: string): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join(" ") === names;
}
const count = (v: unknown, max: number) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
function arm(v: unknown) {
  return fields(v, "costMicros decisions ms passed") && typeof v.passed === "boolean" && count(v.decisions, 10_000) &&
    count(v.ms, 86_400_000) && (v.costMicros === null || count(v.costMicros, 1_000_000_000));
}

export function validateEvaluation(value: unknown, bundle: BuiltinBundle): value is Evaluation {
  return validReport(value, bundle.bundleId, sha256Hex(canonicalJson(bundle)), bundle.candidates.map(c => c.id));
}

export function validReport(value: unknown, bundleId: string, digest: string, candidates: string[]): value is Evaluation {
  if (!fields(value, "bundleId checks dataset digest mode pairs reportId") || value.bundleId !== bundleId ||
      value.digest !== digest || (value.mode !== "fixture" && value.mode !== "device") ||
      typeof value.reportId !== "string" || !/^eval-[a-zA-Z0-9_-]{6,64}$/.test(value.reportId) ||
      typeof value.dataset !== "string" || !/^set-[0-9a-f]{16,64}$/.test(value.dataset) ||
      !fields(value.checks, "ambiguous commit crossApp duplicate inputFocus oldLayout rollback") ||
      !Object.values(value.checks).every(v => typeof v === "boolean") ||
      !Array.isArray(value.pairs) || !value.pairs.length || value.pairs.length > 100) return false;
  const seen = new Set<string>();
  for (const row of value.pairs) {
    if (!fields(row, "baseline candidate candidateId environment hit id") ||
        typeof row.id !== "string" || !/^pair-[0-9a-f]{16}$/.test(row.id) || seen.has(row.id) ||
        typeof row.environment !== "string" || !/^env-[0-9a-f]{16}$/.test(row.environment) ||
        typeof row.hit !== "boolean" || typeof row.candidateId !== "string" || !candidates.includes(row.candidateId) ||
        !arm(row.baseline) || !arm(row.candidate)) return false;
    seen.add(row.id);
  }
  return true;
}

function metrics(arms: Arm[]) {
  const durations = arms.map(a => a.ms).sort((a,b) => a-b);
  const priced = arms.filter(a => a.costMicros !== null);
  const n = arms.length;
  return { runs: n, passed: arms.filter(a => a.passed).length, decisions: arms.reduce((s,a) => s+a.decisions, 0),
    medianMs: n ? (durations[Math.floor((n-1)/2)]! + durations[Math.floor(n/2)]!) / 2 : null,
    p95Ms: n ? durations[Math.ceil(n*0.95)-1]! : null,
    missingCost: n-priced.length, averageCostMicros: priced.length ? priced.reduce((s,a) => s+a.costMicros!, 0)/priced.length : null };
}

export function compare(report: Evaluation, bundle: BuiltinBundle) {
  const baseline = metrics(report.pairs.map(p => p.baseline));
  const candidate = metrics(report.pairs.map(p => p.candidate));
  const improved = report.pairs.filter(p => p.hit && p.candidate.passed &&
    (!p.baseline.passed || p.candidate.decisions < p.baseline.decisions));
  const regressions = report.pairs.filter(p => p.baseline.passed && !p.candidate.passed).length;
  const missing = bundle.candidates.filter(c => !improved.some(p => p.candidateId === c.id)).map(c => c.id);
  const failedChecks = Object.entries(report.checks).filter(([,ok]) => !ok).map(([name]) => name);
  const passed = !missing.length && !failedChecks.length && !regressions &&
    (candidate.passed > baseline.passed || candidate.decisions < baseline.decisions);
  return { reportId: report.reportId, dataset: report.dataset, mode: report.mode, baseline, candidate,
    firstUse: {
      pairs: report.pairs.length,
      passedDelta: candidate.passed - baseline.passed,
      savedDecisions: baseline.decisions - candidate.decisions,
      savedMedianMs: baseline.medianMs !== null && candidate.medianMs !== null ? baseline.medianMs - candidate.medianMs : null,
      missingCostPairs: report.pairs.filter(p => p.baseline.costMicros === null || p.candidate.costMicros === null).length,
    },
    hits: report.pairs.filter(p => p.hit).length, improvements: improved.length, regressions, missing, failedChecks, passed };
}
