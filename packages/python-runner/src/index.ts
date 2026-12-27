import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const bootstrap = fileURLToPath(new URL("../bootstrap.py", import.meta.url));
const root = resolve(dirname(bootstrap), "../..");
const windows = process.platform === "win32";

type Code = "python_start_failed" | "python_version" | "python_script" | "python_protocol"
  | "python_input_limit" | "python_stdout_limit" | "python_stderr_limit" | "python_exit"
  | "python_failed" | "cleanup_failed" | "cancelled" | "python_timeout";

export class PythonError extends Error {
  constructor(readonly code: Code, readonly durationMs = 0, readonly stderrBytes = 0) {
    super(code);
  }
}

type Data = Record<string, unknown>;
interface Options {
  directory: string;
  scripts: Record<string, string>;
  executable?: string;
  inputBytes?: number;
  stdoutBytes?: number;
  stderrBytes?: number;
}
interface RunOptions {
  signal?: AbortSignal;
  timeoutMs?: number | "parent";
  readFd?: number;
  /** Optional caller-owned output file mapped to fd 4 alongside readFd (fd 3). */
  writeFd?: number;
}

function interpreter(configured?: string) {
  let file = resolve(root, configured?.trim() || (windows ? ".venv/Scripts/python.exe" : ".venv/bin/python"));
  const env: NodeJS.ProcessEnv = {};
  if (!existsSync(file)) throw new PythonError("python_start_failed");
  if (windows) {
    env.SystemRoot = process.env.SystemRoot;
    env.WINDIR = process.env.WINDIR;
    // Bypass the venv redirector so the child handle owns the actual interpreter.
    const config = resolve(dirname(file), "../pyvenv.cfg");
    if (existsSync(config)) {
      const home = /^home\s*=\s*(.+)$/mi.exec(readFileSync(config, "utf8"))?.[1].trim();
      if (!home) throw new PythonError("python_start_failed");
      env.__PYVENV_LAUNCHER__ = file;
      file = join(home, "python.exe");
    }
  }
  return { file, env };
}

function trustedScript(directory: string, file?: string) {
  if (!file || !/^[^\\/:]+\.py$/i.test(file)) throw new PythonError("python_script");
  try {
    const dir = resolve(directory);
    const path = join(dir, file);
    const stat = lstatSync(path);
    if (realpathSync.native(dir) !== dir || !stat.isFile() || stat.nlink !== 1 ||
        realpathSync.native(path) !== path) throw new Error();
    return path;
  } catch { throw new PythonError("python_script"); }
}

function object(value: unknown): value is Data {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function decode(bytes: Buffer, id: string, exit: number | null): Data {
  if (exit === null || (exit !== 0 && !bytes.length)) throw new PythonError("python_exit");
  let reply: unknown;
  try { reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new PythonError("python_protocol"); }
  if (!object(reply) || Object.keys(reply).length !== 4 || reply.protocolVersion !== 1 || reply.requestId !== id)
    throw new PythonError("python_protocol");
  if (reply.ok === true && object(reply.data) && exit === 0) return reply.data;
  if (reply.ok === false && exit === 1 && object(reply.error) && Object.keys(reply.error).length === 2 &&
      typeof reply.error.code === "string" && /^[A-Z_]{1,48}$/.test(reply.error.code) &&
      typeof reply.error.message === "string" && reply.error.message.length <= 256) {
    throw new PythonError(reply.error.code === "UNSUPPORTED_VERSION" ? "python_version" :
      reply.error.code === "UNSUPPORTED_LAUNCHER" ? "python_start_failed" : "python_failed");
  }
  throw new PythonError("python_protocol");
}

function limit(n: number) {
  if (!Number.isInteger(n) || n < 1 || n > 2147483647) throw new RangeError("Invalid Python runner limit");
  return n;
}

export class PythonRunner {
  private readonly scripts: Map<string, string>;
  constructor(private readonly options: Options) {
    this.scripts = new Map(Object.entries(options.scripts));
  }

  check() { return this.invoke([], {}, { timeoutMs: 5000 }); }

  async run(name: string, payload: Data, options: RunOptions = {}) {
    return this.invoke([trustedScript(this.options.directory, this.scripts.get(name))], payload, options);
  }

  private async invoke(args: string[], payload: Data, { signal, timeoutMs, readFd, writeFd }: RunOptions) {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const inputLimit = limit(this.options.inputBytes ?? 65536);
    const outputLimit = limit(this.options.stdoutBytes ?? 65536);
    const errorLimit = limit(this.options.stderrBytes ?? 8192);
    // With a parent deadline the caller can omit a competing process deadline.
    const timeout = timeoutMs === "parent" ? (signal ? undefined : 10000) : limit(timeoutMs ?? 10000);
    const requestId = randomUUID();
    const json = JSON.stringify({ protocolVersion: 1, requestId, payload });
    if (Buffer.byteLength(json) > inputLimit) throw new PythonError("python_input_limit");
    if (signal?.aborted) throw new PythonError("cancelled");
    trustedScript(dirname(bootstrap), basename(bootstrap));
    const launch = () => {
      try {
        const { file, env } = interpreter(this.options.executable);
        return spawn(file, ["-I", "-B", "-X", "utf8", bootstrap, ...args], {
          shell: false, windowsHide: true, cwd: dirname(bootstrap), env,
          stdio: readFd === undefined ? ["pipe", "pipe", "pipe"] :
            ["pipe", "pipe", "pipe", readFd, ...(writeFd === undefined ? [] : [writeFd])],
        });
      } catch { throw new PythonError("python_start_failed"); }
    };
    const child = launch();
    const stdin = child.stdin!;
    const stdout = child.stdout!;
    const stderr = child.stderr!;
    return new Promise<{ data: Data; durationMs: number; stderrBytes: number }>((resolve, reject) => {
      let failure: Code | undefined;
      let finished = false;
      let force: NodeJS.Timeout | undefined;
      let watchdog: NodeJS.Timeout | undefined;
      const chunks: Buffer[] = [];
      let size = 0;
      let diagnostics = 0;
      const abort = () => stop("cancelled");
      const timer = timeout && setTimeout(() => stop("python_timeout"), timeout);

      function kill(sig: NodeJS.Signals) {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          try { child.kill(sig); } catch { /* close or watchdog decides */ }
        }
      }
      function stop(code: Code) {
        if (finished || failure) return;
        failure = code;
        stdin.destroy();
        kill("SIGTERM");
        force = setTimeout(() => kill("SIGKILL"), 250);
        watchdog = setTimeout(() => {
          failure = "cleanup_failed";
          stdout.destroy();
          stderr.destroy();
          child.unref();
          finish(null);
        }, 2000);
      }
      function finish(exit: number | null) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(force);
        clearTimeout(watchdog);
        signal?.removeEventListener("abort", abort);
        try {
          if (failure) throw new PythonError(failure);
          const data = decode(Buffer.concat(chunks), requestId, exit);
          resolve({ data, durationMs: elapsed(), stderrBytes: diagnostics });
        } catch (e) {
          reject(new PythonError(e instanceof PythonError ? e.code : "python_protocol", elapsed(), diagnostics));
        }
      }
      child.once("close", finish);
      child.on("error", () => stop(child.pid ? "python_exit" : "python_start_failed"));
      stdin.on("error", () => stop(child.pid ? "python_exit" : "python_start_failed"));
      stdout.on("error", () => stop("python_exit"));
      stderr.on("error", () => stop("python_exit"));
      stdout.on("data", (chunk: Buffer) => {
        if (failure) return;
        size += chunk.length;
        if (size > outputLimit) return stop("python_stdout_limit");
        chunks.push(chunk);
      });
      // Raw diagnostics may contain secrets or paths. Retain only the byte count.
      stderr.on("data", (chunk: Buffer) => {
        diagnostics += chunk.length;
        if (diagnostics > errorLimit) stop("python_stderr_limit");
      });
      signal?.addEventListener("abort", abort, { once: true });
      if (child.pid) {
        const request = json.slice(0, -1) + ',"pid":' + child.pid + "}";
        if (Buffer.byteLength(request) > inputLimit) stop("python_input_limit");
        else stdin.end(request);
      }
    });
  }
}
