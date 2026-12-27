import { fileURLToPath } from "node:url";
import { ToolFailure, type ToolData, type ToolDefinition } from "@edagent/harness";
import { PythonError, PythonRunner } from "@edagent/python-runner";

export type AuthorizedRead = <T extends ToolData>(id: unknown, signal: AbortSignal,
  read: (fd: number, size: number) => Promise<T>) =>
    Promise<T & { fileId: string; fileName: string; extension: string }>;

function valid(data: ToolData) {
  return Number.isSafeInteger(data.sizeBytes) && typeof data.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(data.sha256) && typeof data.hasPdfHeader === "boolean" &&
    data.detectedType === (data.hasPdfHeader ? "pdf" : "unknown");
}

export function inspectionTool(executable: string | undefined, parameters: ToolDefinition["parameters"],
  authorizedRead: AuthorizedRead): ToolDefinition {
  const runner = new PythonRunner({ executable, directory: fileURLToPath(new URL("../../python", import.meta.url)),
    scripts: { inspect: "inspect_document.py" } });
  return {
    name: "inspect_document", parameters, awaitCleanup: true,
    description: "按 fileId 读取实际文件，计算字节数和 SHA-256，检查 %PDF- 文件头，不能证明 PDF 完整有效。",
    async execute({ fileId }, { signal }) {
      return authorizedRead(fileId, signal, async (readFd, size) => {
        try {
          const { data } = await runner.run("inspect", { size }, { signal, readFd, timeoutMs: "parent" });
          if (!valid(data) || data.sizeBytes !== size || Object.keys(data).length !== 4 ||
              (size < 5 && data.hasPdfHeader)) throw new ToolFailure("invalid_result");
          return data;
        } catch (error) {
          if (error instanceof PythonError) throw new ToolFailure(error.code);
          throw error;
        }
      });
    },
    validateResult: data => valid(data) && typeof data.fileId === "string" &&
      typeof data.fileName === "string" && typeof data.extension === "string",
  };
}
