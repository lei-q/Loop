import { validNavigation, type NavigationSample } from "./navigation-sample.ts";

/** No executable steps or destination references are sent to the control arm. */
export interface Opportunity {
  installationId: string;
  appHash: string;
  bundleId: string;
  revision: number;
  arm: "update" | "control";
  expires: number;
  profiles: Array<{ version: string; language: string; layout: string }>;
}
export interface Effect {
  revision: number;
  version: string;
  language: string;
  layout: string;
  eligible: number;
  hit: number;
  independent: number;
  verified: number;
  fallback: number;
  human: number;
  aborted: number;
  environment: number;
  decisions: number;
  reviews: number;
  screenshots: number;
  steps: number;
  tokens: number;
  costMicros: number;
  priced: number;
  durationMs: number;
}

export interface SignedOpportunity extends Opportunity {
  keyId: string;
  signature: string;
}

export function validOpportunity(o: Opportunity, hash: string): boolean {
  return (
    o.appHash === hash &&
    /^bnd-[0-9a-f]{16}$/.test(o.bundleId) &&
    Number.isSafeInteger(o.revision) &&
    o.revision > 0 &&
    (o.arm === "control" || o.arm === "update") &&
    Number.isSafeInteger(o.expires) &&
    Array.isArray(o.profiles) &&
    o.profiles.length > 0 &&
    o.profiles.length <= 50 &&
    o.profiles.every(
      (p) =>
        p &&
        Object.keys(p).sort().join(" ") === "language layout version" &&
        typeof p.version === "string" &&
        /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(p.version) &&
        ["zh", "en"].includes(p.language) &&
        ["portrait", "landscape", "square"].includes(p.layout),
    )
  );
}

export function searchProfiles(candidates: readonly { navigation?: NavigationSample }[]): Opportunity["profiles"] {
  const unique = new Map<string, Opportunity["profiles"][number]>();
  for (const { navigation } of candidates) {
    if (!validNavigation(navigation)) continue;
    const row = { version: navigation.version, language: navigation.language, layout: navigation.from.layout };
    unique.set(JSON.stringify(row), row);
  }
  return [...unique.values()];
}

export function effectKey(value: Pick<Effect, "revision" | "version" | "language" | "layout">) {
  return [value.revision, value.version, value.language, value.layout].join("/");
}

export function validEffect(value: unknown): value is Effect {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Effect;
  if (
    Object.keys(value).sort().join(" ") !==
    "aborted costMicros decisions durationMs eligible environment fallback hit human independent language layout priced reviews revision screenshots steps tokens verified version"
  )
    return false;
  if (
    typeof row.version !== "string" ||
    !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(row.version) ||
    !["portrait", "landscape", "square"].includes(row.layout) ||
    !["zh", "en"].includes(row.language)
  )
    return false;
  for (const [k, n] of Object.entries(value)) {
    if (!["version", "language", "layout"].includes(k) && (!Number.isSafeInteger(n) || n < 0)) return false;
  }
  return (
    row.revision > 0 &&
    row.eligible > 0 &&
    row.eligible <= 1_000_000 &&
    row.hit <= row.eligible &&
    row.independent <= row.verified &&
    row.independent + row.fallback <= row.hit &&
    row.verified + row.aborted <= row.eligible &&
    row.human <= row.eligible &&
    row.environment <= row.eligible &&
    row.priced <= row.eligible &&
    row.costMicros <= row.priced * 1e9 &&
    row.durationMs <= row.eligible * 86_400_000 &&
    [row.decisions, row.reviews, row.screenshots, row.steps].every((n) => n <= row.eligible * 10000)
  );
}
