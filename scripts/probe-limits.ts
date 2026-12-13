/**
 * Diagnostic probe: real output-token ceiling + reasoning-effort acceptance for ONE model.
 *
 * Proves what the UPSTREAM accepts, not what the catalogs declare:
 *  1. sends the declared `max_completion_tokens` with a tiny prompt ("ok"); on HTTP 400 it reads an
 *     explicit error ceiling, otherwise bisects down to the largest accepted value,
 *  2. optionally probes each reasoning effort at `max_tokens: 16` (HTTP 200 vs 400),
 *  3. prints ready-to-paste `MODEL_OVERRIDES` and `models.json` `modelOverrides` snippets.
 *
 * WARNING: HTTP 200 on an effort proves TRANSPORT ACCEPTANCE ONLY — never `offVerified` /
 * `levelControlVerified` (those need reasoning-counter evidence, see reasoning.ts).
 *
 * This is a LIVE probe (costs money) — it is not part of `npm test` and runs ONLY when invoked
 * manually. The API key is resolved through the native `resolvePolzaKey` path and never logged.
 *
 * Run: npm run probe:limits -- <model-id> [--efforts=minimal,low,medium,high,xhigh,max] [--skip-efforts] [--help]
 */
import { resolvePolzaKey } from "../.pi/extensions/pi-polza/auth.ts";
import { formatRub, fetchBalance } from "../.pi/extensions/pi-polza/balance.ts";
import { fetchCatalog } from "../.pi/extensions/pi-polza/catalog.ts";
import { postChatCompletion, type ChatCompletionRequest } from "../.pi/extensions/pi-polza/chat.ts";
import { loadDotEnv } from "../.pi/extensions/pi-polza/env.ts";
import { extractMaxTokensCeiling, MIN_TRUSTED_MAX_TOKENS } from "../.pi/extensions/pi-polza/http-400.ts";
import { setRuntimePolzaApiKey } from "../.pi/extensions/pi-polza/http.ts";
import type { PolzaCatalogModel } from "../.pi/extensions/pi-polza/types.ts";

const DEFAULT_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const TINY_PROMPT = "ok";
const MAX_BISECT_PROBES = 32;

function argValue(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function positionalArgs(): string[] {
  return process.argv.slice(2).filter((a) => !a.startsWith("--"));
}

function printHelp(): void {
  console.log(
    [
      "probe-limits: real max-token ceiling + effort acceptance for ONE model (LIVE, costs money).",
      "",
      "Usage: npm run probe:limits -- <model-id> [options]",
      "",
      "Options:",
      "  --efforts=a,b,c   effort levels to probe (default: minimal,low,medium,high,xhigh,max)",
      "  --skip-efforts    probe only the max-token ceiling",
      "  --help            this text (no network, no requests)",
      "",
      "Notes:",
      "  - prompt is the tiny literal \"ok\"; every probe is a billed request.",
      "  - HTTP 200 on an effort proves transport acceptance ONLY, NOT offVerified / levelControlVerified.",
      "  - the API key is never printed; error bodies are redacted and truncated.",
    ].join("\n"),
  );
}

async function sendProbe(model: string, maxTokens: number, effort?: string): Promise<{ status: number; text: string }> {
  const body: ChatCompletionRequest = {
    model,
    messages: [{ role: "user", content: TINY_PROMPT }],
    max_tokens: maxTokens,
    temperature: 0,
  };
  if (effort) body.reasoning_effort = effort;
  const res = await postChatCompletion(body);
  return { status: res.status, text: res.text };
}

interface CeilingProbeResult {
  accepted: number | null;
  source: "accepted-as-declared" | "explicit-error-ceiling" | "bisect" | "none";
  probes: number;
}

/** Find the largest accepted `max_tokens`: declared first, explicit error ceiling, else bisect. */
async function probeCeiling(model: string, declared: number): Promise<CeilingProbeResult> {
  let probes = 0;

  const first = await sendProbe(model, declared);
  probes += 1;
  if (first.status === 200) {
    console.log(`  max_tokens=${declared} -> HTTP 200 (accepted as declared)`);
    return { accepted: declared, source: "accepted-as-declared", probes };
  }
  console.log(`  max_tokens=${declared} -> HTTP ${first.status}`);
  if (first.status !== 400) {
    return { accepted: null, source: "none", probes };
  }

  const explicit = extractMaxTokensCeiling(first.text, declared);
  if (explicit !== null) {
    const verify = await sendProbe(model, explicit);
    probes += 1;
    console.log(`  explicit error ceiling ${explicit} -> HTTP ${verify.status}`);
    return {
      accepted: verify.status === 200 ? explicit : null,
      source: "explicit-error-ceiling",
      probes,
    };
  }
  console.log("  no explicit ceiling in the error body -> bisecting");

  // Establish a working floor first; without it there is nothing to bisect against.
  let lo = MIN_TRUSTED_MAX_TOKENS;
  const floor = await sendProbe(model, lo);
  probes += 1;
  if (floor.status !== 200) {
    console.log(`  max_tokens=${lo} -> HTTP ${floor.status} (floor rejected, cannot bisect)`);
    return { accepted: null, source: "none", probes };
  }

  let hi = declared; // hi is rejected (or unprobed), lo is accepted
  while (hi - lo > 1 && probes < MAX_BISECT_PROBES) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    const attempt = await sendProbe(model, mid);
    probes += 1;
    const ceiling = attempt.status === 400 ? extractMaxTokensCeiling(attempt.text, mid) : null;
    console.log(`  max_tokens=${mid} -> HTTP ${attempt.status}${ceiling !== null ? ` (explicit ceiling ${ceiling})` : ""}`);
    if (ceiling !== null) {
      const verify = await sendProbe(model, ceiling);
      probes += 1;
      return {
        accepted: verify.status === 200 ? ceiling : null,
        source: "explicit-error-ceiling",
        probes,
      };
    }
    if (attempt.status === 200) lo = mid;
    else if (attempt.status === 400) hi = mid;
    else {
      console.log(`  aborting bisect on non-400 status HTTP ${attempt.status}`);
      return { accepted: null, source: "none", probes };
    }
  }
  return { accepted: lo, source: "bisect", probes };
}

async function probeEfforts(model: string, efforts: string[]): Promise<Map<string, number>> {
  const outcomes = new Map<string, number>();
  for (const effort of efforts) {
    const result = await sendProbe(model, 16, effort);
    outcomes.set(effort, result.status);
    console.log(`  reasoning_effort=${effort} max_tokens=16 -> HTTP ${result.status}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  return outcomes;
}

function printSnippets(
  model: string,
  declaredMax: number | null,
  ceiling: CeilingProbeResult,
  outcomes: Map<string, number> | null,
  today: string,
): void {
  console.log("\n=== ready-to-paste snippets (verify reason/source before committing!) ===\n");
  const contradictsCatalog =
    ceiling.accepted !== null &&
    declaredMax !== null &&
    ceiling.source !== "accepted-as-declared" &&
    ceiling.accepted < declaredMax;

  if (contradictsCatalog) {
    console.log(
      [
        "// overrides/models.ts -> MODEL_OVERRIDES entry",
        "  {",
        `    modelId: "${model}",`,
        '    field: "maxCompletionTokens",',
        `    value: ${ceiling.accepted},`,
        `    reason: "Catalog declares ${declaredMax}, but upstream rejects max_tokens > ${ceiling.accepted} with HTTP 400",`,
        `    source: "live probe-limits ${today} (max_tokens=${ceiling.accepted} -> 200 via ${ceiling.source})",`,
        `    verifiedAt: "${today}",`,
        "  },",
      ].join("\n"),
    );
  } else if (ceiling.accepted !== null && declaredMax === null) {
    console.log(`// catalog did not declare max_completion_tokens; probe proved lower bound >= ${ceiling.accepted} only (no ceiling override justified)`);
  } else if (ceiling.source === "accepted-as-declared") {
    console.log(`// declared max_completion_tokens=${declaredMax} was accepted (HTTP 200) — no maxCompletionTokens override needed`);
  } else {
    console.log("// no accepted max-token value established — NO maxCompletionTokens override justified");
  }

  if (outcomes && outcomes.size > 0) {
    const acceptedEfforts = [...outcomes.entries()].filter(([, status]) => status === 200).map(([effort]) => effort);
    const rejected400 = [...outcomes.entries()].filter(([, status]) => status === 400).map(([effort]) => effort);
    const otherErrors = [...outcomes.entries()].filter(([, status]) => status !== 200 && status !== 400).map(([e, s]) => `${e}:${s}`);
    if (otherErrors.length > 0) {
      console.log(`\n// WARNING: non-400 transient responses seen (${otherErrors.join(", ")}) — re-run before adding effort override`);
    }
    if (rejected400.length > 0 && acceptedEfforts.length > 0) {
      console.log(
        [
          "",
          "// overrides/models.ts -> MODEL_OVERRIDES entry (efforts; `off` stays out until offVerified)",
          "  {",
          `    modelId: "${model}",`,
          '    field: "supportedThinkingEfforts",',
          `    value: ${JSON.stringify(acceptedEfforts)},`,
          `    reason: "Upstream rejects reasoning_effort=${rejected400.join("/")} with HTTP 400; off stays null until offVerified",`,
          `    source: "live effort matrix probes ${today}",`,
          `    verifiedAt: "${today}",`,
          "  },",
        ].join("\n"),
      );
    }
  }

  const hiddenLevels = outcomes
    ? [...outcomes.entries()].filter(([, status]) => status === 400).map(([effort]) => `    "${effort}": null`)
    : [];
  if (contradictsCatalog || hiddenLevels.length > 0) {
    console.log(
      [
        "",
        "// models.json -> providers.polza.modelOverrides (user layer, survives catalog refresh)",
        '  "modelOverrides": {',
        `    "${model}": {`,
        ...(contradictsCatalog ? [`      "maxTokens": ${ceiling.accepted},`] : []),
        ...(hiddenLevels.length > 0
          ? ['      "thinkingLevelMap": {', hiddenLevels.join(",\n"), "      }"]
          : []),
        "    }",
        "  }",
      ].join("\n"),
    );
  }
}

async function main(): Promise<void> {
  if (hasFlag("help") || process.argv.length <= 2) {
    printHelp();
    return;
  }

  const modelId = positionalArgs()[0];
  if (!modelId) {
    printHelp();
    throw new Error("Missing <model-id>.");
  }
  const efforts = argValue("efforts", DEFAULT_EFFORTS.join(","))
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const skipEfforts = hasFlag("skip-efforts");
  const today = new Date().toISOString().slice(0, 10);

  loadDotEnv();
  const resolved = resolvePolzaKey({ envKey: process.env.POLZA_API_KEY });
  if (!resolved) {
    throw new Error("Polza API key is not configured (POLZA_API_KEY / .env). Nothing probed.");
  }
  setRuntimePolzaApiKey(resolved.apiKey); // value never printed; source label only
  console.log(`auth source: ${resolved.source}\n`);

  console.log("Fetching catalog to read the DECLARED limits...");
  const { models } = await fetchCatalog({ limit: 100 });
  const entry: PolzaCatalogModel | undefined = models.find((m) => m.id === modelId);
  if (!entry) throw new Error(`Model "${modelId}" is not in the Polza catalog (exact id required).`);
  const declaredContext = entry.top_provider?.context_length ?? null;
  const declaredMax = entry.top_provider?.max_completion_tokens ?? null;
  console.log(`model: ${modelId}`);
  console.log(`declared: context_length=${declaredContext ?? "(absent)"} max_completion_tokens=${declaredMax ?? "(absent)"}`);

  const before = await fetchBalance();
  console.log(`Balance before: ${formatRub(before.available)}\n`);

  console.log("== max-token ceiling (tiny prompt \"ok\") ==");
  const target = typeof declaredMax === "number" && declaredMax > 0 ? declaredMax : MIN_TRUSTED_MAX_TOKENS;
  const ceiling = await probeCeiling(modelId, target);
  console.log(`  => accepted ceiling ${ceiling.accepted ?? "(none)"} via ${ceiling.source} (${ceiling.probes} requests)\n`);

  let outcomes: Map<string, number> | null = null;
  if (!skipEfforts && efforts.length > 0) {
    console.log("== reasoning efforts (max_tokens=16, tiny prompt \"ok\") ==");
    outcomes = await probeEfforts(modelId, efforts);
    console.log(
      "  NOTE: HTTP 200 proves transport acceptance only — NOT offVerified / levelControlVerified.",
    );
    console.log("  `off` is not probed here: reasoning_tokens === 0 is no proof of disabled reasoning.\n");
  }

  printSnippets(modelId, declaredMax, ceiling, outcomes, today);

  const after = await fetchBalance();
  console.log(`\nBalance after: ${formatRub(after.available)} (delta ${formatRub(before.available - after.available)}, informational)`);
}

main().catch((error) => {
  console.error("probe-limits failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
