/**
 * Verified, surgical model overrides.
 *
 * An override is ONLY justified when real evidence (live probe / official vendor source) contradicts
 * what the pipeline resolved. Rules (ТЗ §22):
 *
 *  - one entry = ONE model id + ONE field (never a copied catalog row),
 *  - every entry carries `reason`, `source` and `verifiedAt`,
 *  - priority is `override → Polza → OpenRouter → unknown` (resolver enforces this).
 *
 * Keep this list short and factual. If it grows, that is a signal the pipeline itself is wrong.
 *
 * Shipped entries are backed by recorded live evidence in the session notes (2026-12-13):
 * upstream MiniMax-M4 contradicts both catalogs on its output ceiling and effort vocabulary.
 */
import type { ResolveOverrides } from "../metadata/resolver.ts";
import { normalizeSupportedEfforts } from "../metadata/thinking-levels.ts";

export const OVERRIDE_FIELDS = [
  "contextWindow",
  "maxCompletionTokens",
  "inputModalities",
  "outputModalities",
  "supportsTools",
  "supportsToolChoice",
  "supportsReasoning",
  "supportsReasoningEffort",
  "supportedThinkingEfforts",
] as const;

export type OverrideField = (typeof OVERRIDE_FIELDS)[number];

export interface ModelOverride {
  modelId: string;
  field: OverrideField;
  value: number | string[] | boolean;
  /** Why this override exists (the observed wrong behaviour). */
  reason: string;
  /** Where the correct value came from (official docs, live probe, etc.). */
  source: string;
  /** ISO date of the verification. */
  verifiedAt: string;
}

/** Populated only when a concrete model is proven wrong by real evidence. */
export const MODEL_OVERRIDES: readonly ModelOverride[] = [
  {
    modelId: "minimax/minimax-m4",
    field: "maxCompletionTokens",
    value: 262144,
    reason:
      "Polza and OpenRouter catalogs declare 524288, but upstream MiniMax-M4 rejects max_completion_tokens > 262144 with HTTP 400",
    source: "live bisect probes 2026-12-13 (262145 -> 400, 262144 -> 200) + end-to-end pi -p",
    verifiedAt: "2026-12-13",
  },
  {
    modelId: "minimax/minimax-m4",
    field: "supportedThinkingEfforts",
    value: ["low", "high", "xhigh", "max"],
    reason:
      "Upstream MiniMax-M4 rejects reasoning_effort=medium and minimal with HTTP 400; off stays null until offVerified",
    source: "live effort matrix probes 2026-12-13",
    verifiedAt: "2026-12-13",
  },
];

const FIELD_TO_KEY: Record<OverrideField, keyof ResolveOverrides> = {
  contextWindow: "contextWindow",
  maxCompletionTokens: "maxCompletionTokens",
  inputModalities: "inputModalities",
  outputModalities: "outputModalities",
  supportsTools: "supportsTools",
  supportsToolChoice: "supportsToolChoice",
  supportsReasoning: "supportsReasoning",
  supportsReasoningEffort: "supportsReasoningEffort",
  supportedThinkingEfforts: "supportedThinkingEfforts",
};

/** Returns human-readable problems; empty means valid. */
export function validateOverrides(list: readonly ModelOverride[]): string[] {
  const errors: string[] = [];
  list.forEach((entry, index) => {
    const at = `#${index} (${entry.modelId || "?"})`;
    if (!entry.modelId?.trim()) errors.push(`${at}: missing modelId`);
    if (!(OVERRIDE_FIELDS as readonly string[]).includes(entry.field)) errors.push(`${at}: invalid field "${entry.field}"`);
    if (entry.value === undefined || entry.value === null) errors.push(`${at}: missing value`);
    if (entry.field === "supportedThinkingEfforts") {
      const validStrings = Array.isArray(entry.value) && entry.value.every((v) => typeof v === "string");
      if (!validStrings || normalizeSupportedEfforts(entry.value) === null) {
        errors.push(`${at}: supportedThinkingEfforts must be a non-empty array of known effort names`);
      }
    }
    if (!entry.reason?.trim()) errors.push(`${at}: missing reason`);
    if (!entry.source?.trim()) errors.push(`${at}: missing source`);
    if (!entry.verifiedAt?.trim()) errors.push(`${at}: missing verifiedAt`);
  });
  return errors;
}

/** Group overrides by model id into resolver-ready objects. */
export function buildOverrideMap(list: readonly ModelOverride[] = MODEL_OVERRIDES): Map<string, ResolveOverrides> {
  const map = new Map<string, ResolveOverrides>();
  for (const entry of list) {
    const target = map.get(entry.modelId) ?? {};
    (target as Record<string, unknown>)[FIELD_TO_KEY[entry.field]] = entry.value;
    map.set(entry.modelId, target);
  }
  return map;
}

/** All override entries for one model (for `/polza-model-info` explanations). */
export function overridesFor(modelId: string, list: readonly ModelOverride[] = MODEL_OVERRIDES): ModelOverride[] {
  return list.filter((entry) => entry.modelId === modelId);
}
