import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { PythonError, PythonRunner } from "@edagent/python-runner";

const directory = resolve(import.meta.dirname, "../python");
const venv = resolve(directory, "../../../.venv");
const local = join(venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const setup = process.argv.includes("--setup");
const runner = new PythonRunner({ directory, scripts: { probe: "pdf_environment.py" },
  executable: setup ? local : process.env.EDAGENT_PYTHON_EXECUTABLE });

function install(...args: string[]) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(PIP_|PYTHON|DEEPSEEK_)/i.test(k)) delete env[k];
  env.PIP_CONFIG_FILE = process.platform === "win32" ? "nul" : "/dev/null";
  const result = spawnSync(local, ["-I", "-B", "-m", ...args], { env, stdio: "inherit", windowsHide: true });
  if (result.status !== 0) throw new Error("安装失败，请检查本地 ensurepip、网络与 PyPI 访问。");
}

try {
  let { data } = await runner.run("probe", {});
  if (setup) {
    const site = relative(venv, realpathSync.native(String(data.site)));
    if (realpathSync.native(venv) !== venv || !data.virtual || data.prefix !== venv ||
        !site || site.startsWith("..") || isAbsolute(site))
      throw new Error("解释器或安装目录不属于项目 .venv，已停止。");
    if (!data.pip) install("ensurepip");
    install("pip", "--require-virtualenv", "--disable-pip-version-check", "install", "--only-binary=:all:",
      "-r", join(directory, "requirements.txt"));
    ({ data } = await runner.run("probe", {}));
  }
  if (data.version !== "0.11.9") throw new Error("缺少 pdfplumber==0.11.9 或版本不符，请运行 pnpm python:setup 并核对解释器。");
  if (data.xlsxVersion !== "3.1.5") throw new Error("缺少 openpyxl==3.1.5 或版本不符，请运行 pnpm python:setup。");
  console.log("文档依赖检查通过，pdfplumber " + data.version + "，openpyxl " + data.xlsxVersion);
} catch (e) {
  console.error(e instanceof PythonError ? e.code + "，请检查项目 .venv 或指定解释器。" :
    e instanceof Error ? e.message : "PDF 依赖检查失败。");
  process.exitCode = 1;
}
