import { app, providerLabels, type createTemplateSession } from "./config.js";
import { skills } from "./skills/index.js";
import { inventoryHelp } from "./cli-inventory.js";
import { templateHelp } from "./cli-template.js";

type TemplateSession = ReturnType<typeof createTemplateSession>;
export type CliAgent = Omit<TemplateSession, "inventoryTasks" | "templates"> &
  Partial<Pick<TemplateSession, "inventoryTasks" | "templates">>;

export function identity({ provider, model, session }: CliAgent) {
  return [`${app.project} · ${app.name}`, app.title, "",
    "Runtime: Pi Agent Core", `Provider: ${providerLabels[provider]}`,
    `Model: ${model}`, `Session: ${session.snapshot().sessionId}`].join("\n");
}

export function describe(command: string, agent: CliAgent, skillLoads: number): string {
  const { session } = agent;
  if (/^\/skills(?:\s|$)/.test(command)) {
    const name = command.slice("/skills".length).trim();
    const registered = session.tools?.().some(tool => tool.name === "load_skill") ? skills : [];
    const items = registered.filter(skill => !name || skill.name === name);
    if (!items.length) return name ? "未注册此 Skill。" : "暂无 Skill。";
    return items.map(skill => {
      const summary = `${skill.name}  v${skill.version}  ${skill.description}`;
      return name ? `${summary}\n关联工具  ${skill.requiredTools.join("、")}\nSHA-256  ${skill.sourceHash}` : summary;
    }).join("\n");
  }
  switch (command) {
    case "/help":
      return "/tools 工具列表\n/skills [名称] 技能列表或详情\n/help 帮助\n/status 会话状态\n/history 已完成的对话\n/usage 请求与用量\n/reset 取消并新建会话\n/cancel 取消当前请求\n/exit 取消并退出" +
        (agent.inventoryTasks ? "\n" + inventoryHelp : "") + (agent.templates ? "\n" + templateHelp : "");
    case "/tools":
      return session.tools?.().map(t => t.name + "  " + t.description).join("\n") || "暂无工具。";
    case "/history":
      return session.history().map(m => `${m.role === "user" ? "你" : "EDAgent"}：${m.content}`).join("\n") || "暂无历史消息。";
    case "/status":
    case "/usage": {
      const { status, usage, lastRunId, lastMetrics, lastError, messageCount, contextTurns } = session.snapshot();
      const { tokens, coverage, requests, completed, failed, cancelled } = usage;
      const count = (key: keyof typeof tokens) => tokens[key] === undefined ? "未知"
        : `${tokens[key]}（覆盖 ${coverage[key]}/${usage.modelRequests} 次请求）`;
      const ms = (n?: number) => n === undefined ? "未知" : n + " ms";
      const summary = [
        `请求 ${requests}，成功 ${completed}，失败 ${failed}，取消 ${cancelled}`,
        `模型请求 ${usage.modelRequests}，工具调用 ${usage.toolCalls}，Skill 加载 ${skillLoads} 次（Token 覆盖按模型请求计算）`,
        `输入 Token: ${count("inputTokens")}\n输出 Token: ${count("outputTokens")}\n总 Token: ${count("totalTokens")}`,
        `缓存读 Token: ${count("cacheReadTokens")}\n缓存写 Token: ${count("cacheWriteTokens")}`,
        `最近耗时: ${ms(lastMetrics?.durationMs)}\n首 Token 延迟: ${ms(lastMetrics?.firstTokenLatencyMs)}`,
      ];
      if (command === "/status") summary.unshift(identity(agent), `Agent ID: ${app.id}`,
        `状态: ${status}${lastError ? " " + lastError : ""}`, `已完成 ${completed} 轮，历史消息 ${messageCount} 条，有效上下文 ${contextTurns} 轮`,
        `最近结算 runId: ${lastRunId ?? "无"}`);
      return summary.join("\n");
    }
    default: return "未知命令，输入 /help 查看可用命令。";
  }
}
