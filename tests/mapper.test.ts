/**
 * Mapper: ResolvedModel → Pi ProviderModelConfig, and the pricing rule (RUB is never USD).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { PI_COST_POLICY, UNKNOWN_MAX_COMPLETION_TOKENS_CAP, extractInternalCapabilities, mapInputModalitiesToPi, toProviderModelConfig, toProviderModelConfigs } from "../.pi/extensions/pi-polza/mapper.ts";
import { resolveModel } from "../.pi/extensions/pi-polza/metadata/resolver.ts";
import { openRouterModel, polzaModel } from "./fixtures.ts";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

test("eligible model projects real limits and zero USD cost", () => {
  const resolved = resolveModel(
    polzaModel({
      id: "google/gemini-2.5-flash",
      contextLength: 1048576,
      maxCompletionTokens: null,
      inputModalities: [], // Polza silent -> image comes from OpenRouter
      supportedParameters: ["max_tokens"],
      promptPerMillion: "5.8835",
      completionPerMillion: "23.534",
    }),
    openRouterModel({ id: "google/gemini-2.5-flash", contextLength: 1048576, maxCompletionTokens: 65535, inputModalities: ["text", "image"], supportedParameters: ["tools", "reasoning"] }),
  );

  const config = toProviderModelConfig(resolved);
  assert.ok(config);
  assert.equal(config.id, "google/gemini-2.5-flash");
  assert.equal(config.contextWindow, 1048576);
  assert.equal(config.maxTokens, 65535);
  assert.deepEqual(config.input, ["text", "image"]);
  assert.equal(config.reasoning, true);
  assert.deepEqual(config.cost, ZERO_COST);

  // RUB catalog price must NOT leak into Pi's USD cost.
  const costNumbers = Object.values(config.cost);
  assert.ok(costNumbers.every((n) => n === 0));
  assert.ok(!costNumbers.includes(5.8835));
  assert.ok(!costNumbers.includes(23.534));
  assert.match(PI_COST_POLICY, /never/i);
});

test("audio/video/file are not exposed as Pi-native input", () => {
  const resolved = resolveModel(
    polzaModel({ id: "amazon/nova-2-lite-v1", contextLength: 1000000, maxCompletionTokens: 65535, inputModalities: ["text", "image", "video", "file"] }),
    null,
  );
  const config = toProviderModelConfig(resolved);
  assert.ok(config);
  assert.deepEqual(config.input, ["text", "image"]);
  assert.deepEqual(extractInternalCapabilities(resolved).internalInputModalities.sort(), ["file", "video"]);
});

test("ineligible model maps to null", () => {
  const resolved = resolveModel(polzaModel({ id: "x/embed", contextLength: 512, maxCompletionTokens: 460, outputModalities: ["embeddings"] }), null);
  assert.equal(toProviderModelConfig(resolved), null);
});

test("model without max output is offered, bounded by min(contextWindow, cap)", () => {
  const resolved = resolveModel(polzaModel({ id: "sber/gigachat", contextLength: 32000, maxCompletionTokens: null }), null);
  assert.equal(resolved.limits.maxCompletionTokens.value, null, "metadata stays unknown");
  const config = toProviderModelConfig(resolved);
  assert.equal(config?.maxTokens, Math.min(32000, UNKNOWN_MAX_COMPLETION_TOKENS_CAP), "unknown output limit is capped, not the full window");
  assert.deepEqual(config?.input, ["text"]);
});

test("unknown output limit is capped at min(contextWindow, 131072), never the full huge window", () => {
  assert.equal(UNKNOWN_MAX_COMPLETION_TOKENS_CAP, 131072);
  const resolved = resolveModel(
    polzaModel({ id: "vendor/huge-window", contextLength: 1048576, maxCompletionTokens: null }),
    openRouterModel({ id: "vendor/huge-window", contextLength: 1048576, maxCompletionTokens: null }),
  );
  assert.equal(resolved.limits.maxCompletionTokens.value, null, "metadata stays unknown");
  assert.equal(toProviderModelConfig(resolved)?.maxTokens, 131072);
});

test("wire maxTokens: a verified override is sent verbatim (no conservative min)", () => {
  const resolved = resolveModel(
    polzaModel({ id: "minimax/minimax-m4", contextLength: 1048576, maxCompletionTokens: 524288 }),
    openRouterModel({ id: "minimax/minimax-m4", contextLength: 1048576, maxCompletionTokens: 524288 }),
    { overrides: { maxCompletionTokens: 262144 } },
  );
  assert.equal(resolved.limits.maxCompletionTokens.value, 262144);
  assert.equal(resolved.limits.maxCompletionTokens.source, "override");
  assert.equal(toProviderModelConfig(resolved)?.maxTokens, 262144);
});

test("wire maxTokens: conflict with Polza larger picks conservative min(polza, openRouter)", () => {
  const resolved = resolveModel(
    polzaModel({ id: "vendor/conflict-a", contextLength: 1048576, maxCompletionTokens: 524288 }),
    openRouterModel({ id: "vendor/conflict-a", contextLength: 1048576, maxCompletionTokens: 65535 }),
  );
  // Provenance and conflict recording stay honest and unchanged.
  assert.equal(resolved.limits.maxCompletionTokens.value, 524288);
  assert.equal(resolved.limits.maxCompletionTokens.source, "polza");
  assert.ok(resolved.conflicts.some((c) => c.field === "maxCompletionTokens"));
  // The wire value is the conservative minimum.
  assert.equal(toProviderModelConfig(resolved)?.maxTokens, 65535);
});

test("wire maxTokens: conflict with OpenRouter larger picks conservative min(polza, openRouter)", () => {
  const resolved = resolveModel(
    polzaModel({ id: "vendor/conflict-b", contextLength: 1048576, maxCompletionTokens: 4096 }),
    openRouterModel({ id: "vendor/conflict-b", contextLength: 1048576, maxCompletionTokens: 8192 }),
  );
  assert.equal(resolved.limits.maxCompletionTokens.value, 4096);
  assert.equal(resolved.limits.maxCompletionTokens.source, "polza");
  assert.ok(resolved.conflicts.some((c) => c.field === "maxCompletionTokens" && c.polza === 4096 && c.openrouter === 8192));
  assert.equal(toProviderModelConfig(resolved)?.maxTokens, 4096);
});

test("mapInputModalitiesToPi returns null when nothing is mappable", () => {
  assert.equal(mapInputModalitiesToPi(["audio"]), null);
  assert.equal(mapInputModalitiesToPi(null), null);
  assert.deepEqual(mapInputModalitiesToPi(["text"]), ["text"]);
});

test("toProviderModelConfigs filters ineligible models", () => {
  const good = resolveModel(polzaModel({ id: "a/good", contextLength: 1000, maxCompletionTokens: 100 }), null);
  const bad = resolveModel(polzaModel({ id: "a/bad", contextLength: null, maxCompletionTokens: null }), null);
  const configs = toProviderModelConfigs([good, bad]);
  assert.equal(configs.length, 1);
  assert.equal(configs[0]!.id, "a/good");
});

test("reasoning is only true when declared", () => {
  const noReasoning = resolveModel(polzaModel({ id: "a/plain", contextLength: 1000, maxCompletionTokens: 100, supportedParameters: ["max_tokens"] }), null);
  assert.equal(toProviderModelConfig(noReasoning)?.reasoning, false);
});

test("declared reasoning_effort produces a thinkingLevelMap that offers xhigh", () => {
  const resolved = resolveModel(
    polzaModel({
      id: "a/reasoner",
      contextLength: 1000,
      maxCompletionTokens: 100,
      supportedParameters: ["reasoning", "reasoning_effort"],
    }),
    null,
  );
  const config = toProviderModelConfig(resolved);
  assert.ok(config);
  assert.equal(config.thinkingLevelMap?.xhigh, "xhigh");
  assert.equal(config.thinkingLevelMap?.max, "max");
  assert.equal(config.thinkingLevelMap?.off, null);
});

test("published supported_efforts without xhigh hides xhigh in the map", () => {
  const resolved = resolveModel(
    polzaModel({
      id: "a/reasoner-listed",
      contextLength: 1000,
      maxCompletionTokens: 100,
      supportedParameters: ["reasoning", "reasoning_effort"],
      supportedEfforts: ["none", "low", "medium", "high"],
    }),
    null,
  );
  const config = toProviderModelConfig(resolved);
  assert.ok(config);
  assert.equal(config.thinkingLevelMap?.high, "high");
  assert.equal(config.thinkingLevelMap?.xhigh, null);
});

test("a non-reasoning model has no thinkingLevelMap field at all", () => {
  const resolved = resolveModel(
    polzaModel({ id: "a/plain-effort", contextLength: 1000, maxCompletionTokens: 100, supportedParameters: ["max_tokens"] }),
    null,
  );
  const config = toProviderModelConfig(resolved);
  assert.ok(config);
  assert.equal(config.thinkingLevelMap, undefined);
  assert.ok(!("thinkingLevelMap" in config), "the field is absent, not written as undefined");
});
