/** Native observer + independent completion accounting; no HTTP tap or event consumer. */
import type { AssistantMessageEventStream, Model, ProviderStreams, StreamOptions } from "@earendil-works/pi-ai/compat";
import { recordFromUsage, type PolzaUsageRecord } from "./accounting.ts";
import {
  buildBadRequestDiagnostic,
  clampMaxTokensInBody,
  extractMaxTokensCeiling,
  extractRequestKnobs,
  extractTraceId,
  sentMaxTokens,
} from "./http-400.ts";
import { redactText } from "./http.ts";
import type { RawUsageLike } from "./usage.ts";

export type PolzaUsageSink = (record: PolzaUsageRecord) => void;
const REASONING_KEY = /reasoning|thinking|thinkingLevel|enable_thinking|chat_template/i;

/** Opt-in debugging logs reasoning keys only, never prompts, headers or credentials. */
function debugReasoningPayload(body: unknown): void {
  if (process.env.POLZA_DEBUG_PAYLOAD !== "1" || typeof body !== "string") return;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const picked: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (REASONING_KEY.test(key)) picked[key] = value;
    }
    process.stderr.write(`[polza-payload] ${JSON.stringify(picked)}\n`);
  } catch {
    // Debugging must not affect transport.
  }
}

function safeReadResponseText(response: Response): Promise<string> {
  try {
    return response.clone().text().catch(() => "");
  } catch {
    return Promise.resolve("");
  }
}

/** Delegate both native entry points, preserving the original stream, result and fetch response. */
export function createPolzaAccountingStreams(api: ProviderStreams, onRecord: PolzaUsageSink): ProviderStreams {
  /**
   * Upstream max-token ceilings learned from EXPLICIT 400 bodies, per `model.id`, for this session.
   * In-memory only — NEVER persisted anywhere (no hidden disk state), dies with the process.
   */
  const sessionMaxTokenCeilings = new Map<string, number>();

  const start = (method: "stream" | "streamSimple", model: Model<any>, context: Parameters<ProviderStreams["stream"]>[1], options?: StreamOptions): AssistantMessageEventStream => {
    let lastUsage: RawUsageLike = {};
    /** Compact secret-free diagnostic of a final 400, appended to this request's record. */
    let badRequestDiagnostic: string | null = null;
    const caller = options?.onProviderStreamEvent;
    const baseFetch = options?.fetch ?? globalThis.fetch;
    const stream = api[method](model, context, {
      ...options,
      fetch: async (input, init) => {
        debugReasoningPayload(init?.body);
        const originalBody = typeof init?.body === "string" ? init.body : undefined;
        let sentBody = originalBody;
        let sentInit = init;

        // A ceiling already learned this session is applied BEFORE sending (in-memory only).
        // The request object passes through untouched when there is nothing to clamp.
        const knownCeiling = sessionMaxTokenCeilings.get(model.id);
        if (knownCeiling !== undefined && originalBody !== undefined) {
          const clamped = clampMaxTokensInBody(originalBody, knownCeiling);
          if (clamped !== null) {
            sentBody = clamped;
            sentInit = { ...init, body: clamped };
          }
        }

        let response = await baseFetch(input, sentInit);
        // Success: zero overhead, the response (and its body) is never cloned or inspected.
        if (response.status !== 400) return response;

        let errorText = await safeReadResponseText(response);
        // Retry ONLY on an explicit upstream ceiling that passes the trust guard. A bare 400 is
        // never "repaired": no retry, and reasoning_effort / tools stay exactly as sent.
        const sent = sentMaxTokens(sentBody);
        const ceiling = sent === null ? null : extractMaxTokensCeiling(errorText, sent);
        if (ceiling !== null && sentBody !== undefined) {
          const retryBody = clampMaxTokensInBody(sentBody, ceiling);
          if (retryBody !== null) {
            const fieldName = extractRequestKnobs(sentBody).maxTokensField ?? "max_completion_tokens";
            sessionMaxTokenCeilings.set(model.id, ceiling);
            process.stderr.write(
              `[polza] ${model.id}: clamped ${fieldName} ${sent} -> ${ceiling} for this session (upstream ceiling); add verified override in overrides/models.ts\n`,
            );
            response = await baseFetch(input, { ...init, body: retryBody });
            sentBody = retryBody;
            if (response.status !== 400) return response;
            errorText = await safeReadResponseText(response);
          }
        }

        // Final 400 (not recovered): safe knobs + trace_id only — never prompts, headers or keys.
        const diagnostic = redactText(
          buildBadRequestDiagnostic({
            knobs: extractRequestKnobs(sentBody),
            traceId: extractTraceId(errorText),
          }),
        );
        badRequestDiagnostic = diagnostic;
        process.stderr.write(`[polza-400] ${diagnostic}\n`);
        return response;
      },
      onProviderStreamEvent: (data, eventModel) => {
        try {
          if (data && typeof data === "object" && "usage" in data) {
            const usage = (data as { usage: unknown }).usage;
            // Snapshot BEFORE the caller: retaining adapter-owned data permits later mutations.
            lastUsage = usage && typeof usage === "object" && !Array.isArray(usage)
              ? structuredClone(usage) as RawUsageLike : {};
          }
        } catch {
          lastUsage = {};
        }
        // Return the caller's promise unchanged; the native adapter awaits it and owns failures.
        return caller?.(data, eventModel);
      },
    });

    const record = (successful: boolean, stopReason?: string): void => {
      try {
        // A cost that already arrived is kept, even for an interrupted response: the request was
        // billed. Only a genuinely absent cost_rub stays unknown (normalizeUsage keeps it null).
        const value = recordFromUsage(model.id, lastUsage);
        if (!successful) {
          const reason = stopReason
            ? `request did not complete successfully (${stopReason})`
            : "request did not complete successfully";
          value.anomalies = [...(value.anomalies ?? []), reason];
        }
        if (badRequestDiagnostic) {
          value.anomalies = [...(value.anomalies ?? []), badRequestDiagnostic];
        }
        // A sink may throw (or return a rejected promise despite its void contract).
        void Promise.resolve(onRecord(value)).catch(() => {});
      } catch {
        // Own accounting/normalization failures must never break the provider response.
      }
    };
    // Register before exposing the ORIGINAL stream. result() does not consume its event queue;
    // native terminal push resolves it before delivering terminal events to waiting consumers.
    void stream.result().then(
      (message) =>
        record(
          message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse",
          message.stopReason,
        ),
      () => record(false, "rejected"),
    ).catch(() => {});
    return stream;
  };
  return {
    stream: (model, context, options) => start("stream", model, context, options),
    streamSimple: (model, context, options) => start("streamSimple", model, context, options),
  };
}
