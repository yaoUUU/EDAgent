import process from "node:process";
import type { InitializationReport, PiDependencyStatus } from "@edagent/contracts";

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
