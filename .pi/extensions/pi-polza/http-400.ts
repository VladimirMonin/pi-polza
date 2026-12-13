/**
 * Pure helpers for upstream HTTP 400 handling on chat completions.
 *
 * Rules (kept next to the code so they are never dropped):
 *  - A max-token ceiling is trusted ONLY when the error body states it explicitly. A bare 400
 *    (no explicit number) is never "repaired": no retry, no touching `reasoning_effort` or tools.
 *    Guessing from a bare 400 is exactly the failure mode this module exists to prevent.
 *  - Status codes, trace ids and echoed request JSON must never be read as a ceiling: the patterns
 *    require a max-tokens phrase followed by a comparison verb (`>`, `must be`, `cannot exceed`,
 *    `exceeds`, `<=`, `is`) before the number. `"max_tokens": 524288` and `trace_id` do not match.
 *  - Diagnostics carry non-content knobs only (`model`, max tokens, `reasoning_effort`, tools COUNT,
 *    `stream`) plus the upstream `trace_id`. Never messages, prompts, system prompts, headers,
 *    tool payloads or API keys.
 */

/** Below this a parsed "ceiling" is not a real upstream limit (status codes etc.). */
export const MIN_TRUSTED_MAX_TOKENS = 1024;

export type MaxTokensField = "max_completion_tokens" | "max_tokens";

/**
 * Strict ceiling patterns. First match wins (after the trust guard).
 * Deliberately narrow — a false negative just means "no retry", a false positive would send a
 * guessed limit to a paying API.
 */
const CEILING_PATTERNS: readonly RegExp[] = [
  // "does not support max tokens > 262144" / "does not support max_completion_tokens > 262144"
  /does not support max[_ ]?tokens?\s*>\s*(\d+)/i,
  // "max_completion_tokens must be at most 262144", "maximum tokens cannot exceed 262144",
  // "max_tokens exceeds 262144", "max completion tokens <= 262144", "max_tokens must be <= 262144"
  /max(?:imum)?[_ ]?(?:completion[_ ]?)?tokens?\s*(?:must be|cannot exceed|exceeds?|>|<=|is)\s*(?:at most\s*)?(?:<=)?\s*(\d+)/i,
];

function parseJsonObject(text: string | undefined): Record<string, unknown> | null {
  if (typeof text !== "string" || !text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function maxTokensFieldOf(parsed: Record<string, unknown>): MaxTokensField | null {
  if (typeof parsed.max_completion_tokens === "number") return "max_completion_tokens";
  if (typeof parsed.max_tokens === "number") return "max_tokens";
  return null;
}

/**
 * Extract an EXPLICIT upstream max-token ceiling from a 400 body.
 * Returns `null` unless the body states one unambiguously AND it passes the trust guard
 * `MIN_TRUSTED_MAX_TOKENS <= limit < sentMaxTokens` (a ceiling at/above what we sent, or a small
 * number like a status code, is never trusted).
 */
export function extractMaxTokensCeiling(errorBody: string, sentMaxTokens: number): number | null {
  if (!Number.isFinite(sentMaxTokens) || sentMaxTokens <= 0) return null;
  for (const pattern of CEILING_PATTERNS) {
    const match = pattern.exec(errorBody);
    if (!match) continue;
    const parsed = Number(match[1]);
    if (!Number.isFinite(parsed)) continue;
    const limit = Math.floor(parsed);
    if (limit >= MIN_TRUSTED_MAX_TOKENS && limit < sentMaxTokens) return limit;
  }
  return null;
}

/**
 * Rewrite the outgoing body with its max-token field clamped to `ceiling`.
 * Returns `null` (leave the request untouched) when the body is not a JSON object, carries no
 * numeric max-token field, or already sends `<= ceiling`.
 */
export function clampMaxTokensInBody(bodyText: string, ceiling: number): string | null {
  const parsed = parseJsonObject(bodyText);
  if (!parsed) return null;
  const field = maxTokensFieldOf(parsed);
  if (!field) return null;
  const current = parsed[field] as number;
  if (!(current > ceiling)) return null;
  return JSON.stringify({ ...parsed, [field]: ceiling });
}

/** The max-token value actually sent, or `null` when the body has none. */
export function sentMaxTokens(bodyText: string | undefined): number | null {
  const parsed = parseJsonObject(bodyText);
  if (!parsed) return null;
  const field = maxTokensFieldOf(parsed);
  return field === null ? null : (parsed[field] as number);
}

/** Safe non-content request knobs. Messages/prompts/headers/tool payloads are never read. */
export interface OutgoingRequestKnobs {
  model: string | null;
  maxTokensField: MaxTokensField | null;
  maxTokens: number | null;
  reasoningEffort: string | null;
  toolsCount: number | null;
  stream: boolean | null;
}

export function extractRequestKnobs(bodyText: string | undefined): OutgoingRequestKnobs {
  const parsed = parseJsonObject(bodyText);
  const field = parsed ? maxTokensFieldOf(parsed) : null;
  return {
    model: typeof parsed?.model === "string" ? parsed.model : null,
    maxTokensField: field,
    maxTokens: field && parsed ? (parsed[field] as number) : null,
    reasoningEffort: typeof parsed?.reasoning_effort === "string" ? parsed.reasoning_effort : null,
    toolsCount: Array.isArray(parsed?.tools) ? parsed.tools.length : null,
    stream: typeof parsed?.stream === "boolean" ? parsed.stream : null,
  };
}

function sanitizeIdValue(value: unknown): string {
  return String(value).replace(/[^A-Za-z0-9._:\/-]/g, "_").slice(0, 64);
}

/** `trace_id` from an upstream error body (opaque id, safe to record). Never other content. */
export function extractTraceId(errorBody: string): string | null {
  const findTraceId = (node: unknown, depth: number): string | null => {
    if (!node || typeof node !== "object" || depth > 6) return null;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key.toLowerCase() === "trace_id" || key.toLowerCase() === "traceid") {
        if (typeof value === "string" && value) return sanitizeIdValue(value);
        if (typeof value === "number" && Number.isFinite(value)) return sanitizeIdValue(value);
      }
    }
    for (const value of Object.values(node as Record<string, unknown>)) {
      const nested = findTraceId(value, depth + 1);
      if (nested) return nested;
    }
    return null;
  };

  const parsed = parseJsonObject(errorBody);
  if (parsed) {
    const fromJson = findTraceId(parsed, 0);
    if (fromJson) return fromJson;
  }
  const match = /"trace_?id"\s*:\s*"([^"]{1,64})"/i.exec(errorBody ?? "");
  return match ? sanitizeIdValue(match[1]) : null;
}

/**
 * One compact single-line diagnostic for a final 400: safe knobs + trace id only.
 * The caller runs it through `redactText` before printing/recording (belt and braces for the key).
 */
export function buildBadRequestDiagnostic(input: {
  knobs: OutgoingRequestKnobs;
  traceId?: string | null;
}): string {
  const { knobs } = input;
  const fmt = (value: unknown): string => (value === null || value === undefined ? "(absent)" : sanitizeIdValue(value));
  return [
    "http 400",
    `model=${fmt(knobs.model)}`,
    `${knobs.maxTokensField ?? "maxTokens"}=${fmt(knobs.maxTokens)}`,
    `reasoning_effort=${fmt(knobs.reasoningEffort)}`,
    `toolsCount=${fmt(knobs.toolsCount)}`,
    `stream=${fmt(knobs.stream)}`,
    `trace_id=${fmt(input.traceId ?? null)}`,
  ].join(" ");
}
