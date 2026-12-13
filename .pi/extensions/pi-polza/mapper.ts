/**
 * Mapper: ResolvedModel → Pi ProviderModelConfig.
 *
 * Rules (ТЗ v2 §5, §10, §11, §14):
 *  - Only eligible models are projected.
 *  - The UNKNOWN output limit fallback is bounded, never a fabricated placeholder: the wire
 *    `maxTokens` is `Math.min(contextWindow, UNKNOWN_MAX_COMPLETION_TOKENS_CAP)`, so an unpublished
 *    limit can never request an absurd completion. Pi additionally clamps each request to the free
 *    room left by the prompt.
 *  - When Polza and OpenRouter disagree on the output limit, the WIRE value is the conservative
 *    minimum of the two. This is a transport safety choice only: `ResolvedModel.limits` keeps its
 *    honest provenance (Polza wins) and the conflict stays recorded — the mapper never rewrites
 *    metadata truth, it only picks a safe request knob.
 *  - An explicit verified override (`source === "override"`) is sent verbatim: it exists precisely
 *    because both catalogs were proven wrong for that model.
 *  - Unknown input modalities on a chat-completions model are offered as `text`: unknown is not a
 *    confirmed negative, and text is the only input Pi can send for a model whose modalities are
 *    not published.
 *  - Pi native input is limited to `text`/`image`. audio/video/file stay in internal metadata.
 *  - `cost` MUST be USD / 1M tokens in Pi. Polza prices are RUB, so they are NEVER written there.
 *    The safe technical representation is zeros; actual billed cost is `usage.cost_rub` (native
 *    RUB) and catalog RUB prices live in the internal registry / `/polza-model-info`.
 *  - `reasoning` is only true when metadata declares it.
 *  - `thinkingLevelMap` is written only when the catalog declares either a published effort
 *    allow-list or the `reasoning_effort` control; see `metadata/thinking-levels.ts`. It describes
 *    what Polza DECLARES, not verified level control, so it is omitted (never `undefined`) when there
 *    is nothing to declare.
 */
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { resolveThinkingLevelMap } from "./metadata/thinking-levels.ts";
import type { ResolvedModel } from "./metadata/types.ts";

export type PiInputModality = "text" | "image";

/**
 * Wire fallback for an UNKNOWN output limit. Purely a transport guard against absurd
 * `max_completion_tokens` values; it never claims the model accepts this much.
 */
export const UNKNOWN_MAX_COMPLETION_TOKENS_CAP = 131072;

/**
 * Explanation of the zero-cost choice, kept next to the code so it is never mistaken for "free".
 */
export const PI_COST_POLICY =
  "Pi cost is intentionally left at 0 (USD/1M): Polza catalog prices are RUB and must never be " +
  "written into Pi's USD cost. Actual billed cost is usage.cost_rub (native RUB). Never treat " +
  "these zeros as 'free'.";

/** Map resolved input modalities to Pi-native modalities. Returns null when nothing is mappable. */
export function mapInputModalitiesToPi(inputModalities: string[] | null): PiInputModality[] | null {
  if (!inputModalities) return null;
  const mapped: PiInputModality[] = [];
  if (inputModalities.includes("text")) mapped.push("text");
  if (inputModalities.includes("image")) mapped.push("image");
  return mapped.length > 0 ? mapped : null;
}

/**
 * Project a resolved model to Pi's config. Returns null when the model is not eligible or a
 * required Pi field cannot be established from real metadata.
 */
export function toProviderModelConfig(model: ResolvedModel): ProviderModelConfig | null {
  if (!model.piEligibility.eligible) return null;

  const contextWindow = model.limits.contextWindow.value;
  if (contextWindow === null) return null;

  // Wire maxTokens (provenance in `model.limits` stays untouched):
  //  a) a verified override is sent verbatim;
  //  b) conflicting positive catalog values send the conservative minimum;
  //  c) a known single-source value is sent as reported;
  //  d) unknown -> bounded fallback (see UNKNOWN_MAX_COMPLETION_TOKENS_CAP).
  const maxTokens = resolveWireMaxTokens(model, contextWindow);
  // Unknown modalities -> text only; a known non-text input was already rejected by eligibility.
  const input = mapInputModalitiesToPi(model.modalities.input.value) ?? ["text"];

  // Declared-only mapping: a non-reasoning model or an empty catalog declaration yields no field.
  const thinkingLevelMap = resolveThinkingLevelMap({
    reasoning: model.capabilities.reasoning.value === true,
    controlDeclared:
      model.raw.polza.top_provider?.supported_parameters?.includes("reasoning_effort") ?? false,
    supportedEfforts: model.supportedThinkingEfforts,
  });

  return {
    id: model.id,
    name: model.name,
    reasoning: model.capabilities.reasoning.value === true,
    input,
    // See PI_COST_POLICY. RUB is never placed here.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
  };
}

/**
 * Compute the wire `maxTokens` for one resolved model. See `toProviderModelConfig` rules.
 * Reads (never writes) the recorded Polza/OpenRouter conflict to stay conservative on the wire.
 */
export function resolveWireMaxTokens(model: ResolvedModel, contextWindow: number): number {
  const reported = model.limits.maxCompletionTokens;
  // a) explicit verified override -> verbatim.
  if (reported.source === "override" && reported.value !== null) return reported.value;

  // b) both catalogs positive and different -> conservative minimum.
  const conflict = model.conflicts.find((entry) => entry.field === "maxCompletionTokens");
  const polzaValue = conflict?.polza;
  const openRouterValue = conflict?.openrouter;
  if (
    typeof polzaValue === "number" && polzaValue > 0 &&
    typeof openRouterValue === "number" && openRouterValue > 0 &&
    polzaValue !== openRouterValue
  ) {
    return Math.min(polzaValue, openRouterValue);
  }

  // c) known value from whichever source provided one.
  if (reported.value !== null) return reported.value;

  // d) unknown -> bounded fallback, never the full (possibly 1M+) context window.
  return Math.min(contextWindow, UNKNOWN_MAX_COMPLETION_TOKENS_CAP);
}

export function toProviderModelConfigs(models: ResolvedModel[]): ProviderModelConfig[] {
  const out: ProviderModelConfig[] = [];
  for (const model of models) {
    const config = toProviderModelConfig(model);
    if (config) out.push(config);
  }
  return out;
}

/** Internal capability view kept alongside the Pi model (not representable in Pi's schema). */
export interface InternalModelCapabilities {
  tools: boolean | null;
  toolChoice: boolean | null;
  structuredOutputs: boolean | null;
  responseFormat: boolean | null;
  /** Modalities the underlying model understands but Pi cannot send natively. */
  internalInputModalities: string[];
  reasoningEffort: boolean | null;
}

export function extractInternalCapabilities(model: ResolvedModel): InternalModelCapabilities {
  const input = model.modalities.input.value ?? [];
  return {
    tools: model.capabilities.tools.value,
    toolChoice: model.capabilities.toolChoice.value,
    structuredOutputs: model.capabilities.structuredOutputs.value,
    responseFormat: model.capabilities.responseFormat.value,
    internalInputModalities: input.filter((m) => m !== "text" && m !== "image"),
    reasoningEffort: model.capabilities.reasoningEffort.value,
  };
}
