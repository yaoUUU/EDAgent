import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkPiDependencies } from "../packages/pi-adapter/dist/index.js";

test("loads the public Pi exports from the pinned npm packages", () => {
  assert.deepEqual(checkPiDependencies(), {
    loaded: true,
    agentCoreVersion: "1.11.0",
    aiVersion: "1.11.0",
  });
});

test("Template Agent starts and reports its runtime and loaded dependencies", () => {
  const entry = fileURLToPath(new URL("../apps/template-agent/dist/index.js", import.meta.url));
  const output = execFileSync(process.execPath, [entry], { encoding: "utf8" });

  assert.deepEqual(JSON.parse(output), {
    project: "EDAgent",
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    pi: checkPiDependencies(),
  });
});
