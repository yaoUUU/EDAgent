import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { describe, identity, type CliAgent } from "./cli-commands.js";
import { inspectInventory, inventoryCommand, inventoryHelp, taskSummary } from "./cli-inventory.js";
import { runTemplate } from "./cli-template.js";
export { runTemplate } from "./cli-template.js";

export async function runCli(agent: CliAgent, input: Readable = process.stdin, output: Writable = process.stdout) {
  const { session } = agent;
  const rl = createInterface({ input, output, prompt: "你 > ", historySize: 0, crlfDelay: Infinity });
  const write = (text: string) => { output.write(text); };
  let running = false;
  let resetting = false;
  let closing = false;
  let streamed = false;
  let afterTool = false;
  let skillLoads = 0;
  let operation: { cancel: AbortController; done: Promise<void> } | undefined;
  const unsubscribe = session.subscribe(event => {
    if (event.type === "tool.started" || event.type === "tool.completed" ||
        event.type === "tool.failed" || event.type === "tool.cancelled") {
      const { toolName, status, error, committedId, metadata } = event.payload;
      if (toolName === "load_skill" && status === "completed" && metadata?.alreadyLoaded === false) skillLoads++;
      const labels: Record<string, string> = {
        inspect_document: "计算 SHA-256 并检查 PDF 文件头",
        inspect_pdf: "打开 PDF 并核对页数", scan_pdf: "扫描 PDF 并保存本地解析产物",
        get_pdf_page: "按指定范围读取页面",
        extract_pdf_grid: "提取并校验 PDF 网格", get_pdf_grid: "查询 PDF 网格和原稿证据",
        load_skill: "加载 Skill", submit_inventory_draft: "校验并保存编目草稿",
        list_workspace_files: "查看工作空间文件", get_document_info: "获取文件信息", create_template_task: "创建待处理任务",
      };
      const state = { started: "正在", completed: "已完成", failed: "失败", cancelled: "已取消" }[status];
      const skill = toolName === "load_skill" && metadata?.skillVersion
        ? ` ${metadata.skillName} v${metadata.skillVersion}${metadata.alreadyLoaded ? "（本轮已加载）" : ""}` : "";
      write("\n[工具] " + state + " " + (labels[toolName] ?? toolName) + skill + (error ? " " + error : "") +
        (committedId ? " 已写入 " + committedId : "") + "\n");
      streamed = false;
      afterTool = true;
    }
    if (!closing && !resetting && event.type === "message.delta") {
      if (afterTool) write("\nEDAgent > ");
      afterTool = false;
      streamed = true;
      write(event.payload.text);
    }
  });

  function prompt() {
    if (!closing && !running && !resetting) rl.prompt();
  }

  async function submit(text: string) {
    running = true;
    afterTool = false;
    streamed = false;
    write("\nEDAgent > ");
    try {
      const result = await session.run(text);
      if (closing || resetting) return;
      if (result.status !== "completed") write(`\n${result.error.code}: ${result.error.message}`);
      else if (!streamed) write((afterTool ? "\nEDAgent > " : "") + result.message.text);
      write("\n");
    } catch (error) {
      write(error instanceof Error && "code" in error && error.code === "invalid_input"
        ? error.message + "\n" : "运行失败。\n");
    } finally {
      running = false;
      prompt();
    }
  }

  async function reset() {
    resetting = true;
    try {
      operation?.cancel.abort();
      await operation?.done;
      await session.reset();
      skillLoads = 0;
      if (!closing) write(`\n会话已重置。Session: ${session.snapshot().sessionId}\n`);
    } finally {
      resetting = false;
      prompt();
    }
  }

  function interrupt() {
    if (operation) operation.cancel.abort();
    else if (running || resetting) session.cancel();
    else rl.close();
  }

  function runInventory(text: string) {
    const tasks = agent.inventoryTasks!;
    function report(error: unknown) {
      if (closing || resetting) return;
      const code = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : "task_error";
      write("\n编目任务操作失败 " + code + "\n");
    }
    try {
      if (text === "/inventory") return write("\n" + inventoryHelp + "\n");
      const { action, target, opts } = inventoryCommand(text);
      if (action !== "start" && action !== "resume") return write("\n" + inspectInventory(tasks, action, target) + "\n");
      if (running) return write("\n当前任务正在执行，请等待或输入 /cancel。\n");
      running = true;
      const cancel = new AbortController();
      opts.signal = cancel.signal;
      opts.onProgress = event => {
        if (closing || resetting) return;
        const { taskId, batchId, status, completedBatches, totalBatches } = event;
        write("\n[编目] " + [taskId, batchId, status, completedBatches + "/" + totalBatches].filter(Boolean).join(" ") + "\n");
      };
      const request = action === "start" ? tasks.start(target, opts) : tasks.resume(target, opts);
      const done = request.then(task => {
        if (!closing && !resetting) write("\n" + taskSummary(task) + "\n");
      }, report).finally(() => {
        operation = undefined;
        running = false;
        prompt();
      });
      operation = { cancel, done };
    } catch (error) { report(error); }
  }

  function runTemplateCommand(text: string) {
    if (running) return write("\n当前任务正在执行，请等待或输入 /cancel。\n");
    running = true;
    const cancel = new AbortController();
    const done = runTemplate(agent.templates!, text, cancel.signal).then(message => {
      if (!closing && !resetting) write("\n" + message + "\n");
    }, (error: unknown) => {
      if (!closing && !resetting) {
        const code = error instanceof Error && /^[a-z_]+$/u.test(error.message) ? error.message : "template_error";
        write("\n制模操作失败 " + (cancel.signal.aborted ? "cancelled" : code) + "\n");
      }
    }).finally(() => {
      operation = undefined;
      running = false;
      prompt();
    });
    operation = { cancel, done };
  }

  function line(raw: string) {
    if (closing) return;
    const text = raw.trim();
    if (text === "/exit") return rl.close();
    if (resetting) return write("会话正在重置，请稍后再试。\n");
    if (text === "/reset") return void reset();
    if (text === "/cancel") {
      if (operation) operation.cancel.abort();
      write(operation || session.cancel() ? "\n正在取消。\n" : "当前没有可以取消的任务。\n");
    } else if (agent.inventoryTasks && /^\/inventory(?:\s|$)/.test(text)) {
      runInventory(text);
    } else if (agent.templates && /^\/template(?:\s|$)/.test(text)) {
      runTemplateCommand(text);
    } else if (text.startsWith("/")) {
      write("\n" + describe(text, agent, skillLoads) + "\n");
    } else if (text) {
      if (running) return write("\n当前任务正在执行，请等待或输入 /cancel。\n");
      return void submit(text);
    }
    prompt();
  }

  const inputError = () => {
    write("\n读取输入失败。\n");
    rl.close();
  };
  rl.on("error", inputError);
  process.on("SIGINT", interrupt);
  rl.on("SIGINT", interrupt);
  rl.on("line", line);
  try {
    const closed = new Promise<void>(resolve => rl.once("close", () => {
      closing = true;
      resolve();
    }));
    write(identity(agent) + "\n\n输入 /help 查看可用命令\n" +
      "PDF 扫描、网格产物和编目草稿保存在本地，模型收到摘要。查询时，按指定范围向模型提供统计、文字、网格结构或原稿证据。\n\n");
    prompt();
    await closed;
  } finally {
    closing = true;
    process.off("SIGINT", interrupt);
    rl.off("SIGINT", interrupt);
    rl.off("line", line);
    rl.off("error", inputError);
    rl.close();
    input.destroy();
    operation?.cancel.abort();
    await operation?.done;
    await session.dispose();
    unsubscribe();
    write("\n已退出。\n");
  }
}
