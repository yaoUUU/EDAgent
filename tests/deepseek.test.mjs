import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

function demo(key, failure = "") {
  return spawnSync(process.execPath, [
    "--import", "./tests/fixtures/deepseek.mjs", "apps/template-agent/dist/index.js", "--live",
  ], {
    encoding: "utf8", timeout: 10000,
    env: { ...process.env, DEEPSEEK_API_KEY: key, TEST_FAILURE: failure },
  });
}

test("DeepSeek demo streams once and includes cached input in usage", () => {
  const result = demo("fixture");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Provider: DeepSeek\nModel: deepseek-flash\nStatus: Ready/);
  assert.match(result.stdout, /EDAgent：\n记录验收结果。\n\nStatus: Completed\nDuration: \d+ ms\nInput Tokens: 35\nOutput Tokens: 6/);
});

test("missing DeepSeek key fails before readiness", () => {
  const result = demo("");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DEEPSEEK_API_KEY/);
  assert.doesNotMatch(result.stdout, /Ready/);
});

test("DeepSeek rejection fails without printing credentials or a success footer", () => {
  const result = demo("fixture", "yes");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Status: Failed/);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture|Completed/);
});
