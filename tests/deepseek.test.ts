import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createTemplateAgent } from "#template-config";
import type { AgentEvent } from "#contracts";

const entry = fileURLToPath(new URL("../../apps/template-agent/dist/index.js", import.meta.url));
const fixture = new URL("./fixtures/deepseek.js", import.meta.url).href;

function demo(key: string, failure = "", env: NodeJS.ProcessEnv = {}, envFile?: string): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [
    ...(envFile ? [`--env-file=${envFile}`] : []), "--import", fixture, entry, "--live",
  ], {
    encoding: "utf8", timeout: 10000, cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: {
      SystemRoot: process.env.SystemRoot, DEEPSEEK_API_KEY: key, TEST_FAILURE: failure,
      EXPECT_REQUESTS: key.trim() ? "1" : "0", ...env,
    },
  });
}

test("DeepSeek demo streams once and includes cached input in usage", () => {
  const result = demo("fixture");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Provider: DeepSeek\nModel: deepseek-flash\nStatus: Ready/);
  assert.match(result.stdout, /EDAgent：\n记录验收结果。\n\nStatus: Completed\nDuration: \d+ ms\nInput Tokens: 35\nOutput Tokens: 6/);
  assert.match(result.stdout, /Total Tokens: 41\nCache Read Tokens: 10\nCache Write Tokens: 3\nFirst Token Latency: \d+ ms/);
  assert.equal(result.stdout.match(/记录验收结果。/g)?.length, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /hidden reasoning|fixture|Authorization/);
});

test("missing or blank DeepSeek key fails before readiness", () => {
  for (const key of ["", "  "]) {
    const result = demo(key);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /config_error: .*DEEPSEEK_API_KEY/);
    assert.doesNotMatch(result.stdout, /Ready/);
  }
});

test("uses the Pi catalog and prioritizes explicit live mode and OS environment over .env", t => {
  const dir = mkdtempSync(join(tmpdir(), "edagent config "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, ".env");
  writeFileSync(path, "EDAGENT_PROVIDER=mock\nEDAGENT_MODEL=deepseek-v4-pro\nDEEPSEEK_API_KEY=wrong-key\n");
  const custom = demo("fixture", "", { EXPECT_MODEL: "deepseek-v4-pro" }, path);
  assert.equal(custom.status, 0, custom.stderr);
  assert.match(custom.stdout, /Model: deepseek-v4-pro/);
  const override = demo("fixture", "", { EDAGENT_MODEL: "deepseek-flash" }, path);
  assert.equal(override.status, 0, override.stderr);
  assert.match(override.stdout, /Model: deepseek-flash/);
});

test("a pinned DeepSeek entry point uses its default model when Bailian is selected", () => {
  const result = demo("fixture", "", {
    EDAGENT_PROVIDER: "bailian", EDAGENT_MODEL: "qwen4-max",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Provider: DeepSeek\nModel: deepseek-flash\nStatus: Ready/);
  assert.match(result.stdout, /Status: Completed/);
});

test("configuration defaults to offline, enforces mode and validates the timer range", async () => {
  const defaults = createTemplateAgent(undefined, {});
  assert.equal(defaults.provider, "mock");
  assert.equal(defaults.modelTimeoutMs, 120000);
  await defaults.runtime.dispose();
  const offline = createTemplateAgent("mock", { EDAGENT_PROVIDER: "deepseek", EDAGENT_MODEL: "ignored" });
  assert.equal(offline.provider, "mock");
  await offline.runtime.dispose();
  for (const value of ["1", "2147483647"]) {
    const agent = createTemplateAgent(undefined, {
      EDAGENT_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "fixture", EDAGENT_TIMEOUT_MS: value,
    });
    assert.equal(agent.provider, "deepseek");
    assert.equal(agent.model, "deepseek-flash");
    assert.equal(agent.modelTimeoutMs, Number(value));
    await agent.runtime.dispose();
  }
  for (const value of ["", "0", "-1", "1.5", "Infinity", "NaN", "1e3", "abc", "2147483648", "9".repeat(400)]) {
    assert.throws(() => createTemplateAgent(undefined, { EDAGENT_TIMEOUT_MS: value }), { code: "config_error" });
  }
  assert.throws(() => createTemplateAgent(undefined, { EDAGENT_PROVIDER: "unknown" }), { code: "config_error" });
  assert.throws(() => createTemplateAgent("deepseek", {}), { code: "config_error" });
  const unsupported = demo("fixture", "", { EDAGENT_MODEL: "private-id", EXPECT_REQUESTS: "0" });
  assert.equal(unsupported.status, 1);
  assert.match(unsupported.stderr, /config_error: EDAGENT_MODEL.*deepseek-flash.*deepseek-v4-pro/);
  assert.doesNotMatch(unsupported.stderr, /private-id|fixture/);
});

for (const [failure, code] of [
  ["401", "model_auth_error"], ["402", "model_insufficient_balance"], ["429", "model_rate_limit"],
  ["503", "model_unavailable"], ["400", "model_error"], ["length", "model_output_truncated"],
  ["network", "model_network_error"],
]) {
  test(`DeepSeek ${failure} returns ${code} without credentials, retries or fallback`, () => {
    const result = demo("fixture", failure);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Status: Failed/);
    assert.ok(result.stderr.includes(code + ":"), result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /Authorization|fixture|private-body|Completed|Mock/);
  });
}

test("missing usage stays unknown", () => {
  const result = demo("fixture", "missing");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.match(/Tokens: N\/A/g)?.length, 5);
});

test("redacts a credential split between deltas and preserves the final visible text", async t => {
  const { runtime } = createTemplateAgent("deepseek", { DEEPSEEK_API_KEY: "fixture" });
  t.after(() => runtime.dispose());
  const events: AgentEvent[] = [];
  runtime.subscribe(event => { events.push(event); });
  const fetch: typeof globalThis.fetch = async () => {
    const chunks = [
      { choices: [{ index: 0, delta: { role: "assistant", content: "回答 fix" } }] },
      { choices: [{ index: 0, delta: { content: "ture fi" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 35, prompt_cache_hit_tokens: 10, completion_tokens: 6, total_tokens: 41 } },
    ];
    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  t.mock.method(globalThis, "fetch", fetch);
  const result = await runtime.run("test");
  assert.equal(result.status, "completed");
  const streamed = events.filter(event => event.type === "message.delta").map(event => event.payload.text).join("");
  assert.equal(streamed, "回答 [已隐藏] fi");
  assert.equal(result.message.text, streamed);
  assert.doesNotMatch(JSON.stringify({ events, result }), /fixture/);
  assert.deepEqual(result.usage, {
    inputTokens: 35, outputTokens: 6, totalTokens: 41, cacheReadTokens: 10, cacheWriteTokens: 0,
  });
});

for (const mode of ["timeout", "cancel"] as const) {
  test(`DeepSeek fetch receives abort on ${mode} and secrets stay out of results and events`, { timeout: 5000 }, async t => {
    const { runtime } = createTemplateAgent("deepseek", {
      DEEPSEEK_API_KEY: "fixture", EDAGENT_TIMEOUT_MS: "1500",
    });
    t.after(() => runtime.dispose());
    const events: AgentEvent[] = [];
    runtime.subscribe(event => { events.push(event); });
    let aborted = false;
    const fetch: typeof globalThis.fetch = async (_, init) => {
      const signal = init?.signal;
      assert.ok(signal);
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("Authorization: fixture"));
        }, { once: true });
        if (mode === "cancel") runtime.cancel();
      });
    };
    t.mock.method(globalThis, "fetch", fetch);
    const result = await runtime.run("test");
    assert.equal(aborted, true);
    assert.equal(result.status, mode === "timeout" ? "failed" : "cancelled");
    assert.equal(result.error.code, mode === "timeout" ? "model_timeout" : "cancelled");
    assert.equal(result.provider, "deepseek");
    assert.equal(result.model, "deepseek-flash");
    assert.equal(events.at(-1)?.type, "run." + result.status);
    assert.doesNotMatch(JSON.stringify({ events, result }), /fixture|Authorization/);
  });
}
