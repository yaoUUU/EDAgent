import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { InventoryTask, ModelIdentity, TaskSource } from "./task-model.js";

const taskIdPattern = /^[0-9a-f]{32}$/;
const generationPattern = /^result-[0-9a-f-]{36}$/;
const json = (value: unknown) => JSON.stringify(value, null, 2);
export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export function taskId(source: TaskSource, model: ModelIdentity) {
  return sha256(JSON.stringify([source.name, source.sha256, source.range.startPage, source.range.endPage,
    model.provider, model.model, model.thinking ?? null])).slice(0, 32);
}

function guard(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || relative(path, realpathSync.native(path)))
    throw new Error("task_storage_invalid");
  return path;
}

function read(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 128n * 1024n * 1024n)
    throw new Error("task_storage_invalid");
  const fd = openSync(path, "r");
  try {
    const before = fstatSync(fd, { bigint: true });
    if (before.dev !== stat.dev || before.ino !== stat.ino || before.size !== stat.size ||
        before.ctimeNs !== stat.ctimeNs || before.mtimeNs !== stat.mtimeNs) throw new Error("task_storage_invalid");
    const bytes = readFileSync(fd);
    const after = lstatSync(path, { bigint: true });
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size ||
        after.ctimeNs !== stat.ctimeNs || after.mtimeNs !== stat.mtimeNs) throw new Error("task_storage_invalid");
    return bytes;
  } finally { closeSync(fd); }
}

function write(path: string, value: string) {
  const fd = openSync(path, "wx", 0o600);
  try { writeFileSync(fd, value); fsyncSync(fd); }
  finally { closeSync(fd); }
}

const missing = (e: unknown) => e instanceof Error && "code" in e && e.code === "ENOENT";

export function taskStore(parent: () => string, id: string) {
  if (!taskIdPattern.test(id)) throw new Error("invalid_task_id");
  const dir = () => guard(join(parent(), id));
  const store = {
    lock() {
      const path = join(parent(), id);
      try { mkdirSync(path, { mode: 0o700 }); }
      catch (e) { if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e; }
      const name = "owner-" + process.pid + "-" + randomUUID();
      const claim = join(dir(), name);
      write(claim, "");
      const unlock = () => { dir(); unlinkSync(claim); };
      try {
        for (const file of readdirSync(dir())) {
          if (file === name) continue;
          const owner = /^owner-(\d+)-[0-9a-f-]{36}$/.exec(file);
          if (!owner) continue;
          try { process.kill(Number(owner[1]), 0); }
          catch (e) {
            if (e instanceof Error && "code" in e && e.code === "ESRCH") continue;
          }
          throw new Error("task_busy");
        }
        return unlock;
      } catch (e) { unlock(); throw e; }
    },
    read() {
      try {
        const envelope = JSON.parse(read(join(dir(), "task.json")).toString("utf8"));
        const task: InventoryTask = envelope.task;
        if (envelope.sha256 !== sha256(json(task)) || task.schemaVersion !== 1 ||
            task.taskId !== id || taskId(task.source, task.model) !== id) throw new Error("task_checkpoint_invalid");
        return task;
      } catch (e) { if (!missing(e)) throw e; }
    },
    save(task: InventoryTask) {
      const stage = join(dir(), "." + randomUUID() + ".tmp");
      write(stage, json({ task, sha256: sha256(json(task)) }));
      try { renameSync(stage, join(dir(), "task.json")); }
      catch (e) { unlinkSync(stage); throw e; }
    },
    publish(files: Record<"inventory.json" | "review-items.json" | "coverage-report.json" | "execution-report.json", unknown>,
      manifest: object) {
      const directory = "result-" + randomUUID();
      const root = join(dir(), directory);
      mkdirSync(root, { mode: 0o700 });
      const fileSha256: Record<string, string> = {};
      for (const [name, value] of Object.entries(files)) {
        const content = json(value);
        write(join(guard(root), name), content);
        fileSha256[name] = sha256(content);
      }
      const content = json({ ...manifest, fileSha256 });
      write(join(guard(root), "manifest.json"), content);
      return { directory, manifestSha256: sha256(content) };
    },
    output(task: InventoryTask) {
      if (!task.output) return;
      if (!generationPattern.test(task.output.directory)) throw new Error("task_output_invalid");
      const root = guard(join(dir(), task.output.directory));
      const bytes = read(join(root, "manifest.json"));
      if (sha256(bytes) !== task.output.manifestSha256) throw new Error("task_output_invalid");
      const manifest = JSON.parse(bytes.toString("utf8"));
      if (manifest.taskId !== id || manifest.schemaVersion !== 1) throw new Error("task_output_invalid");
      function verified(name: "inventory.json" | "review-items.json" | "coverage-report.json" | "execution-report.json") {
        const bytes = read(join(guard(root), name));
        if (sha256(bytes) !== manifest.fileSha256[name]) throw new Error("task_output_invalid");
        return JSON.parse(bytes.toString("utf8"));
      }
      return { directory: root, manifest, inventory: verified("inventory.json"), reviews: verified("review-items.json"),
        coverage: verified("coverage-report.json"), execution: verified("execution-report.json") };
    },
  };
  return store;
}
