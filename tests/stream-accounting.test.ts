/** Mock injection checks wiring/identity only; native transport evidence lives in stream-native. */
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { createPolzaAccountingStreams } from "../.pi/extensions/pi-polza/stream-accounting.ts";
import { extractMaxTokensCeiling, extractRequestKnobs, extractTraceId } from "../.pi/extensions/pi-polza/http-400.ts";
import type { PolzaUsageRecord } from "../.pi/extensions/pi-polza/accounting.ts";

const originalFetch = globalThis.fetch;
before(() => { globalThis.fetch = async () => { throw new Error("Network fetch forbidden in offline wiring tests"); }; });
after(() => { globalThis.fetch = originalFetch; });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

for (const method of ["stream", "streamSimple"] as const) {
  test(`${method} wiring: original stream/result, callback return, custom fetch and options preserved`, async () => {
    let resolve!: (message: any) => void;
    const result = new Promise<any>((r) => { resolve = r; });
    let resultCalls = 0;
    const original = { result: () => { resultCalls++; return result; }, [Symbol.asyncIterator]: () => { throw new Error("Observer must never consume events"); } };
    const model = { id: "offline/model" };
    const context = { messages: [] };
    const response = new Response("synthetic");
    const input = "https://offline.invalid";
    const init = { method: "POST", body: JSON.stringify({ messages: ["private prompt"], reasoning_effort: "high" }) };
    let fetches = 0;
    const fetch = async (i: any, o: any) => { assert.equal(i, input); assert.equal(o, init); fetches++; return response; };
    const callbackReturn = Promise.resolve();
    let observed = 0;
    let received: any;
    const api = {
      [method]: (m: any, c: any, o: any) => { assert.equal(m, model); assert.equal(c, context); received = o; return original; },
      [method === "stream" ? "streamSimple" : "stream"]: () => { throw new Error("Wrong entry point"); },
    };
    const records: PolzaUsageRecord[] = [];
    const streams = createPolzaAccountingStreams(api as any, (r) => records.push(r));
    const signal = new AbortController().signal;
    const onPayload = () => {};
    const options = { fetch, signal, onPayload, reasoning: "high", temperature: 0.2, onProviderStreamEvent: (d: any, m: any) => {
      assert.equal(m, model); observed++; d.usage.cost_rub = 999; return callbackReturn;
    } };
    const s = streams[method](model as any, context, options as any);
    assert.equal(s, original);
    assert.equal(s.result, original.result);
    assert.equal(resultCalls, 1, "continuation registered before return");
    assert.equal(received.signal, signal);
    assert.equal(received.onPayload, onPayload);
    assert.equal(received.reasoning, "high");
    assert.equal(received.temperature, 0.2);
    assert.equal(await received.fetch(input, init), response, "response is not wrapped/tapped");
    assert.equal(fetches, 1);
    const d = { usage: { cost_rub: 0.25 } };
    assert.equal(received.onProviderStreamEvent(d, model), callbackReturn, "original callback promise, no swallowed errors");
    assert.equal(observed, 1);
    assert.equal(d.usage.cost_rub, 999);
    assert.equal(records.length, 0);
    resolve({ stopReason: "stop" });
    await result;
    assert.deepEqual(records.map((r) => r.costRub), [0.25]);
    assert.equal(s.result(), result);
    await tick();
    assert.equal(records.length, 1);
  });

  test(`${method} wiring: an interrupted response keeps a cost that already arrived`, async () => {
    for (const terminal of ["pending", "rejected", "uncloneable"] as const) {
      const records: PolzaUsageRecord[] = [];
      let received: any;
      let resolve!: (message: any) => void;
      let reject!: (error: any) => void;
      const result = new Promise<any>((r, e) => { resolve = r; reject = e; });
      const original = { result: () => result };
      const start = (_m: any, _c: any, o: any) => { received = o; return original; };
      const s = createPolzaAccountingStreams({ stream: start, streamSimple: start } as any, (r) => records.push(r))[method]({ id: "offline/model" } as any, { messages: [] });
      received.onProviderStreamEvent({ usage: terminal === "uncloneable" ? { cost_rub: 9, fn: () => {} } : { cost_rub: 9 } }, {});
      if (terminal === "rejected") reject(new Error("synthetic rejected result"));
      else resolve({ stopReason: terminal === "pending" ? "pending" : "stop" });
      await s.result().catch(() => {});
      // A cost that arrived before the interruption is real spend: it must survive. Only a missing
      // cost_rub becomes unknown, so the uncloneable payload (usage dropped) stays null.
      assert.deepEqual(records.map((r) => r.costRub), [terminal === "uncloneable" ? null : 9]);
    }
  });
}

test("reasoning debug output remains opt-in and excludes prompt/header fields", async () => {
  const previous = process.env.POLZA_DEBUG_PAYLOAD;
  const write = process.stderr.write;
  const output: string[] = [];
  let options: any;
  const api = { stream: (_m: any, _c: any, o: any) => { options = o; return { result: () => new Promise(() => {}) }; }, streamSimple: () => { throw new Error("wrong method"); } };
  const init = { body: JSON.stringify({ reasoning_effort: "high", chat_template_kwargs: { enable_thinking: true }, messages: ["private prompt"], headers: { authorization: "private placeholder" } }) };
  try {
    process.stderr.write = ((s: any) => { output.push(String(s)); return true; }) as any;
    process.env.POLZA_DEBUG_PAYLOAD = "1";
    createPolzaAccountingStreams(api as any, () => {}).stream({ id: "x" } as any, { messages: [] }, { fetch: async () => new Response("ok") });
    await options.fetch("https://offline.invalid", init);
    assert.deepEqual(output, ['[polza-payload] {"reasoning_effort":"high","chat_template_kwargs":{"enable_thinking":true}}\n']);
    process.env.POLZA_DEBUG_PAYLOAD = "0";
    await options.fetch("https://offline.invalid", init);
    assert.equal(output.length, 1);
  } finally {
    process.stderr.write = write;
    if (previous === undefined) delete process.env.POLZA_DEBUG_PAYLOAD;
    else process.env.POLZA_DEBUG_PAYLOAD = previous;
  }
});

const NOTICE_262144 =
  "[polza] minimax/minimax-m4: clamped max_completion_tokens 524288 -> 262144 for this session (upstream ceiling); add verified override in overrides/models.ts\n";

function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((s: any) => {
    lines.push(String(s));
    return true;
  }) as any;
  return { lines, restore: () => { process.stderr.write = write; } };
}

test("400 with an explicit max-token ceiling: one retry, then the in-memory session cap clamps silently", async () => {
  const captured: any[] = [];
  const start = (_m: any, _c: any, o: any) => {
    captured.push(o);
    return { result: () => new Promise(() => {}) };
  };
  const model = { id: "minimax/minimax-m4" };
  const streams = createPolzaAccountingStreams({ stream: start, streamSimple: start } as any, () => {});

  const sentBodies: any[] = [];
  let calls = 0;
  const baseFetch = async (_i: any, o: any) => {
    calls++;
    sentBodies.push(JSON.parse(o.body));
    return calls === 1
      ? new Response(JSON.stringify({ error: { message: "Invalid parameter: does not support max tokens > 262144" } }), { status: 400 })
      : new Response("ok", { status: 200 });
  };

  const stderr = captureStderr();
  try {
    streams.stream(model as any, { messages: [] }, { fetch: baseFetch } as any);
    const wrapper = captured[0].fetch;
    const prompt = "SECRET_PROMPT_SENTINEL";
    const response1 = await wrapper("https://offline.invalid", {
      method: "POST",
      headers: { authorization: "Bearer SECRET_KEY_SENTINEL" },
      body: JSON.stringify({ model: model.id, messages: [{ role: "user", content: prompt }], max_completion_tokens: 524288 }),
    });
    assert.equal(response1.status, 200, "recovered by exactly one retry");
    assert.equal(calls, 2, "exactly one retry");
    assert.equal(sentBodies[0].max_completion_tokens, 524288);
    assert.equal(sentBodies[1].max_completion_tokens, 262144, "retry sends the explicitly extracted ceiling");
    assert.deepEqual(sentBodies[1].messages, [{ role: "user", content: prompt }], "the payload is never rewritten");
    assert.ok(stderr.lines.includes(NOTICE_262144), "single-line clamp notice: " + JSON.stringify(stderr.lines));

    // Second request in the SAME session (same createPolzaAccountingStreams instance) is clamped
    // BEFORE sending — the cap lives in memory only, never on disk, and needs no second 400.
    streams.streamSimple(model as any, { messages: [] }, { fetch: baseFetch } as any);
    const response2 = await captured[1].fetch("https://offline.invalid", {
      method: "POST",
      body: JSON.stringify({ model: model.id, messages: [], max_completion_tokens: 524288 }),
    });
    assert.equal(response2.status, 200);
    assert.equal(calls, 3, "second request: one fetch, no second 400");
    assert.equal(sentBodies[2].max_completion_tokens, 262144, "session cap applied from memory");
    for (const line of stderr.lines) {
      assert.ok(!line.includes("SECRET_PROMPT_SENTINEL") && !line.includes("SECRET_KEY_SENTINEL"), "stderr leaks content/keys");
    }
  } finally {
    stderr.restore();
  }
});

test("a bare 400 without an explicit ceiling is never retried and yields a secret-free diagnostic", async () => {
  const records: PolzaUsageRecord[] = [];
  let received: any;
  let reject!: (error: any) => void;
  const result = new Promise<any>((_r, j) => { reject = j; });
  const start = (_m: any, _c: any, o: any) => {
    received = o;
    return { result: () => result };
  };
  const model = { id: "minimax/minimax-m4" };
  const streams = createPolzaAccountingStreams({ stream: start, streamSimple: start } as any, (r) => records.push(r));

  let calls = 0;
  const baseFetch = async (_i: any, _o: any) => {
    calls++;
    return new Response(JSON.stringify({ error: { message: "invalid request parameters", trace_id: "trc-42" } }), { status: 400 });
  };

  const stderr = captureStderr();
  try {
    streams.stream(model as any, { messages: [] }, { fetch: baseFetch } as any);
    const response = await received.fetch("https://offline.invalid", {
      method: "POST",
      headers: { authorization: "Bearer SECRET_KEY_SENTINEL" },
      body: JSON.stringify({
        model: model.id,
        messages: [{ role: "user", content: "SECRET_PROMPT_SENTINEL" }],
        max_completion_tokens: 524288,
        reasoning_effort: "high",
        tools: [{ type: "function" }, { type: "function" }, { type: "function" }],
        stream: true,
      }),
    });
    assert.equal(response.status, 400, "the failing response is returned unchanged");
    assert.equal(calls, 1, "bare 400 -> NO retry, reasoning_effort and tools untouched");

    reject(new Error("upstream HTTP 400"));
    await result.catch(() => {});
    await tick();
    assert.equal(records.length, 1);
    const anomalies = records[0].anomalies ?? [];
    const diagnostic = anomalies.find((a) => a.startsWith("http 400"));
    assert.ok(diagnostic, "diagnostic anomaly recorded: " + JSON.stringify(anomalies));
    assert.match(diagnostic, /model=minimax\/minimax-m4/);
    assert.match(diagnostic, /max_completion_tokens=524288/);
    assert.match(diagnostic, /reasoning_effort=high/);
    assert.match(diagnostic, /toolsCount=3/);
    assert.match(diagnostic, /stream=true/);
    assert.match(diagnostic, /trace_id=trc-42/);
    const joined = anomalies.join("\n") + "\n" + stderr.lines.join("");
    for (const sentinel of ["SECRET_PROMPT_SENTINEL", "SECRET_KEY_SENTINEL", "Bearer", "authorization", "type\":\"function"]) {
      assert.ok(!joined.includes(sentinel), `diagnostics leak ${sentinel}`);
    }
    const lines400 = stderr.lines.filter((l) => l.startsWith("[polza-400] "));
    assert.equal(lines400.length, 1, "exactly one short stderr line");
    assert.ok(lines400[0]!.includes("trace_id=trc-42"));
  } finally {
    stderr.restore();
  }
});

test("a 200 response is returned untouched: identical init, body never cloned, zero stderr", async () => {
  let received: any;
  const start = (_m: any, _c: any, o: any) => {
    received = o;
    return { result: () => new Promise(() => {}) };
  };
  const streams = createPolzaAccountingStreams({ stream: start, streamSimple: start } as any, () => {});
  const init = { method: "POST", body: JSON.stringify({ model: "x/y", max_completion_tokens: 1000, messages: [] }) };
  const response200 = {
    status: 200,
    ok: true,
    clone: () => {
      throw new Error("a 200 body must never be cloned");
    },
  };
  let seen: any;
  const baseFetch = async (_i: any, o: any) => {
    seen = o;
    return response200 as any;
  };
  const stderr = captureStderr();
  try {
    streams.stream({ id: "offline/ok" } as any, { messages: [] }, { fetch: baseFetch } as any);
    const out = await received.fetch("https://offline.invalid", init);
    assert.equal(out, response200, "the exact response object is returned");
    assert.equal(seen, init, "init passes through untouched — no body parse/rewrite overhead");
    assert.equal(seen.body, init.body);
    assert.deepEqual(stderr.lines, [], "zero noise on 200");
  } finally {
    stderr.restore();
  }
});

test("a 400 ceiling failing the trust guard (>= sent or < 1024) is ignored: no retry", async () => {
  for (const scenario of [
    { label: "ceiling >= sentMaxTokens", message: "max_completion_tokens must be at most 524288" },
    { label: "ceiling < 1024", message: "does not support max tokens > 512" },
    { label: "no ceiling at all", message: "invalid request parameters" },
  ]) {
    let received: any;
    let reject!: (error: any) => void;
    const result = new Promise<any>((_r, j) => { reject = j; });
    const start = (_m: any, _c: any, o: any) => {
      received = o;
      return { result: () => result };
    };
    const records: PolzaUsageRecord[] = [];
    const streams = createPolzaAccountingStreams({ stream: start, streamSimple: start } as any, (r) => records.push(r));
    let calls = 0;
    const baseFetch = async (_i: any, _o: any) => {
      calls++;
      return new Response(JSON.stringify({ error: { message: scenario.message } }), { status: 400 });
    };
    const stderr = captureStderr();
    try {
      streams.stream({ id: "minimax/minimax-m4" } as any, { messages: [] }, { fetch: baseFetch } as any);
      const response = await received.fetch("https://offline.invalid", {
        method: "POST",
        body: JSON.stringify({ model: "minimax/minimax-m4", max_completion_tokens: 524288 }),
      });
      assert.equal(response.status, 400, scenario.label);
      assert.equal(calls, 1, `${scenario.label}: no retry`);
      assert.ok(!stderr.lines.some((l) => l.startsWith("[polza] ")), `${scenario.label}: no clamp notice`);
      reject(new Error("upstream HTTP 400"));
      await result.catch(() => {});
      await tick();
    } finally {
      stderr.restore();
    }
  }
});

test("http-400 helpers are strict: status codes, trace ids and echoed JSON are never ceilings", () => {
  assert.equal(extractMaxTokensCeiling("does not support max tokens > 262144", 524288), 262144);
  assert.equal(extractMaxTokensCeiling("does not support max_completion_tokens > 262144", 524288), 262144);
  assert.equal(extractMaxTokensCeiling("max_completion_tokens must be at most 262144", 524288), 262144);
  assert.equal(extractMaxTokensCeiling("maximum tokens cannot exceed 131072", 524288), 131072);
  assert.equal(extractMaxTokensCeiling("max_tokens must be <= 262144", 524288), 262144);
  // Strictness: status codes, trace ids and echoed request JSON never match.
  assert.equal(extractMaxTokensCeiling('{"status":400,"trace_id":"max_tokens_999"}', 524288), null);
  assert.equal(extractMaxTokensCeiling('{"error":{"message":"bad"},"max_tokens": 524288}', 524288), null);
  assert.equal(extractMaxTokensCeiling("invalid request parameters", 524288), null);
  // Trust guard.
  assert.equal(extractMaxTokensCeiling("max tokens > 262144", 262144), null, "N >= sentMaxTokens");
  assert.equal(extractMaxTokensCeiling("max tokens > 512", 524288), null, "N < 1024");

  // Knobs: named non-content fields only — messages/system/tool payloads are never read.
  const knobs = extractRequestKnobs(
    JSON.stringify({
      model: "m/x",
      max_completion_tokens: 10,
      reasoning_effort: "high",
      tools: [{}, {}],
      stream: true,
      messages: [{ content: "SECRET_PROMPT_SENTINEL" }],
      system: "SECRET_PROMPT_SENTINEL",
    }),
  );
  assert.deepEqual(knobs, {
    model: "m/x",
    maxTokensField: "max_completion_tokens",
    maxTokens: 10,
    reasoningEffort: "high",
    toolsCount: 2,
    stream: true,
  });
  assert.ok(!JSON.stringify(knobs).includes("SECRET"));

  assert.equal(extractTraceId('{"error":{"trace_id":"abc-1"}}'), "abc-1");
  assert.equal(extractTraceId('{"error":{"message":"x"}}'), null);
});
