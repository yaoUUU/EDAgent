import { createHash } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ToolFailure, type ToolRegistry } from "@edagent/harness";

export interface SkillInfo {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly requiredTools: readonly string[];
  readonly sourceHash: string;
}

const authorized = ["engineering-form-inventory", "engineering-template-reconstruction"];
const root = fileURLToPath(new URL("../../skills/", import.meta.url));
const maxBytes = 12 * 1024;
const invalid = () => Object.assign(new Error("已授权的 Skill 缺失、损坏或配置无效。"), { code: "config_error" });

function stamp(stat: BigIntStats) {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > maxBytes) throw invalid();
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("/");
}

// Only the application supplies these names. Never resolve a path from a model argument.
function readSource(name: string) {
  if (typeof name !== "string" || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw invalid();
  const path = join(root, name, "SKILL.md");
  for (const dir of [root, join(root, name)]) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid();
  }
  if (relative(path, fs.realpathSync.native(path)) !== "") throw invalid();
  const stat = fs.lstatSync(path, { bigint: true });
  const expected = stamp(stat);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (stamp(fs.fstatSync(fd, { bigint: true })) !== expected) throw invalid();
    const bytes = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw invalid();
      offset += count;
    }
    if (stamp(fs.lstatSync(path, { bigint: true })) !== expected) throw invalid();
    return bytes;
  } finally { fs.closeSync(fd); }
}

function readSkill(name: string): { info: SkillInfo; instructions: string; batchInstructions?: string } {
  const bytes = readSource(name);
  const text = new TextDecoder("utf8", { fatal: true }).decode(bytes);
  const match = /^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]+)$/.exec(text);
  if (!match || !match[2].trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw invalid();
  const meta: Record<string, unknown> = JSON.parse(match[1]);
  if (!meta || Object.keys(meta).length !== 4 || meta.name !== name) throw invalid();
  const { description, version, requiredTools } = meta;
  if (typeof description !== "string" || !description.trim() || description.length > 256 ||
      /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(description) ||
      typeof version !== "string" || !/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(version) ||
      !Array.isArray(requiredTools) || requiredTools.length > 64 || new Set(requiredTools).size !== requiredTools.length ||
      !requiredTools.every(tool => typeof tool === "string" && /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(tool))) throw invalid();
  const sourceHash = createHash("sha256").update(bytes).digest("hex");
  const info = Object.freeze({ name, description, version, requiredTools: Object.freeze(requiredTools), sourceHash });
  const [instructions, batchInstructions] = match[2].split(/\r?\n<!-- inventory-batch -->\r?\n/u, 2);
  return { info, instructions: instructions.trim(), batchInstructions: batchInstructions?.trim() };
}

export function readSkills(names: readonly string[]): readonly SkillInfo[] {
  if (new Set(names).size !== names.length) throw invalid();
  try { return Object.freeze(names.map(name => readSkill(name).info)); }
  catch { throw invalid(); }
}

// Fail at registration inside the application's error boundary, not during ESM imports.
export const skills: readonly SkillInfo[] = (() => {
  try { return readSkills(authorized); }
  catch { return Object.freeze([]); }
})();

export function inventorySkill() {
  const source = readSkill(authorized[0]);
  const submission = source.instructions.split(/\r?\n## 提交草稿\r?\n/u)[1];
  if (source.info.sourceHash !== skills[0]?.sourceHash || !source.batchInstructions || !submission)
    throw new ToolFailure("stale_reference");
  return { ...source, batchInstructions: source.batchInstructions, submission };
}

export function registerSkills(registry: ToolRegistry) {
  if (skills.length !== authorized.length) throw invalid();
  for (const skill of skills) {
    if (!skill.requiredTools.every(name => registry.get(name)))
      throw Object.assign(new Error("Skill 依赖的工具尚未注册。"), { code: "config_error" });
  }
  const uses = new Map<string, { runId: string; sessionId: string }>();
  function loaded(name: string, runId: string, sessionId?: string) {
    const use = uses.get(name);
    if (!use || runId !== use.runId || (sessionId !== undefined && sessionId !== use.sessionId)) return;
    return skills.find(skill => skill.name === name);
  }
  registry.register({
    name: "load_skill",
    description: "按名称读取已授权的 Skill 指令。每轮按需调用一次，重复调用仅返回版本及已加载标记。",
    parameters: { type: "object", properties: { name: { type: "string", enum: skills.map(s => s.name), maxLength: 64 } },
      required: ["name"], additionalProperties: false },
    async execute({ name }, { runId, sessionId, signal }) {
      const skill = skills.find(item => item.name === name);
      if (!skill) throw new ToolFailure("invalid_arguments");
      const { version, sourceHash } = skill;
      if (loaded(skill.name, runId, sessionId)) return { name, version, sourceHash, alreadyLoaded: true };
      let source;
      try { source = readSkill(skill.name); }
      catch { throw new ToolFailure("stale_reference"); }
      if (source.info.sourceHash !== sourceHash) throw new ToolFailure("stale_reference");
      signal.throwIfAborted();
      uses.set(skill.name, { runId, sessionId });
      return { name, version, sourceHash, alreadyLoaded: false, instructions: source.instructions };
    },
    validateResult(data, args) {
      const skill = skills.find(item => item.name === args.name);
      return !!skill && data.name === skill.name && data.version === skill.version && data.sourceHash === skill.sourceHash &&
        (data.alreadyLoaded === true ? !Object.hasOwn(data, "instructions") :
          data.alreadyLoaded === false && typeof data.instructions === "string" && !!data.instructions);
    },
    eventMetadata(args, result): Record<string, string | boolean> {
      const name = args && typeof args === "object" && "name" in args ? args.name : undefined;
      const skill = skills.find(item => item.name === name);
      if (!skill) return { skillName: "unknown" };
      return { skillName: skill.name, skillVersion: skill.version, sourceHash: skill.sourceHash,
        alreadyLoaded: result.ok && result.data.alreadyLoaded === true };
    },
  });
  return { loaded, activate(info: SkillInfo, runId: string, sessionId: string) {
    if (skills.find(skill => skill.name === info.name)?.sourceHash !== info.sourceHash)
      throw new ToolFailure("stale_reference");
    uses.set(info.name, { runId, sessionId });
  }, clear() { uses.clear(); } };
}
