import process from "node:process";
import type { InitializationReport, PiDependencyStatus } from "@edagent/contracts";

export { createAgentRuntime, type RequiredTool } from "./runtime.js";

export function initialize(
  project: string,
  checkPiDependencies: () => PiDependencyStatus,
): InitializationReport {
  return {
    project,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    pi: checkPiDependencies(),
  };
}
export { createAgentSession } from "./session.js";
export { ToolRegistry, ToolFailure } from "./tools.js";
export type { AgentUsage, ToolContext, ToolData, ToolDefinition, ToolResult } from "@edagent/contracts";
