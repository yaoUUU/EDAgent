import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "工程 资料-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "input");
  const tasks = join(root, "tasks");
  await mkdir(input);
  const names = ["A", "B"].map(letter => letter + " 资料-" + randomUUID().slice(0, 10) + ".pdf");
  const size = 1000 + randomBytes(2).readUInt16BE();
  await writeFile(join(input, names[0]), randomBytes(123));
  await writeFile(join(input, names[1]), randomBytes(size));
  return { root, input, tasks, names, size };
}
