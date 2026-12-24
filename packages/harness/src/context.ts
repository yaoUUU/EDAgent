import type { SessionMessage } from "@edagent/contracts";

export interface ContextLimits {
  maxTurns: number;
  maxChars: number;
}

// History is committed and evicted in pairs. Keep a contiguous suffix.
export function selectHistory(history: readonly SessionMessage[], limits: ContextLimits, input = "") {
  let remaining = limits.maxChars - input.length;
  let start = history.length;
  while (start >= 2 && history.length - start < limits.maxTurns * 2) {
    remaining -= history[start - 2].content.length + history[start - 1].content.length;
    if (remaining < 0) break;
    start -= 2;
  }
  return history.slice(start);
}
