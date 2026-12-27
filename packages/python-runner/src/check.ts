import { PythonError, PythonRunner } from "./index.js";

try {
  const runner = new PythonRunner({ executable: process.env.EDAGENT_PYTHON_EXECUTABLE, directory: import.meta.dirname, scripts: {} });
  const { data, durationMs } = await runner.check();
  if (!Array.isArray(data.version) || !data.version.every(Number.isInteger) || typeof data.virtual !== "boolean")
    throw new PythonError("python_protocol");
  console.log("Python 可用，版本 " + data.version.join(".") + "，虚拟环境" + (data.virtual ? "已启用" : "未启用") +
    "，JSON 执行测试通过，耗时 " + durationMs + " ms");
} catch (e) {
  console.error("Python 不可用，版本及虚拟环境未通过检查，执行失败", e instanceof PythonError ? e.code : "error",
    "请检查 EDAGENT_PYTHON_EXECUTABLE 或 .venv，要求 Python 3.11+。");
  process.exitCode = 1;
}
