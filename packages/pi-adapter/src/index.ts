import { Agent } from "@earendil-works/pi-agent-core";
import agentCorePackage from "@earendil-works/pi-agent-core/package.json" with { type: "json" };
import { createModels, PI_AI_VERSION } from "@earendil-works/pi-ai";
import type { PiDependencyStatus } from "@edagent/contracts";

export { createPiAdapter, type PiModelProvider } from "./adapter.js";
export { createDeepSeekProvider } from "./deepseek.js";
export { createBailianProvider } from "./bailian.js";
export { createMockModelProvider, type MockModelStep } from "./mock-model.js";

export function checkPiDependencies(): PiDependencyStatus {
  if (typeof Agent !== "function" || typeof createModels !== "function") {
    throw new Error("The installed Pi packages did not expose Agent and createModels.");
  }

  return {
    loaded: true,
    agentCoreVersion: agentCorePackage.version,
    aiVersion: PI_AI_VERSION,
  };
}
