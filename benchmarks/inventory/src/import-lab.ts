import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isBox, json, sha256, sortedPages, type Category, type Reference, type ReferenceTable } from "./model.js";
import { samples, sources } from "./plan.js";

const labTag = "exp-002.4";
const labCommit = "3b9e3bce4a727a3e604ea610ec55921d3e154884";
const version = "p0.7.4-lab-v1";
const lab = resolve(process.env.EDAGENT_LAB_DIR?.trim() || "../EDAgent-Lab");
const target = resolve(process.argv[2] || "benchmarks/inventory/reference");
const git = (...args: string[]) => execFileSync("git", ["--git-dir=" + join(lab, ".git"), ...args],
  { maxBuffer: 32 * 1024 * 1024 });
if (git("rev-parse", labTag + "^{commit}").toString().trim() !== labCommit) throw new Error("Lab 封存标签已变更");

function csv(text: string) {
  const records = text.replace(/^\uFEFF/u, "").trimEnd().match(/(?:^|\r?\n)(?:(?:"(?:[^"]|"")*"|[^,"\r\n]*)(?:,|(?=\r?\n|$)))+/gu) ?? [];
  const [headers, ...rows] = records.map(row => {
    const cells = row.replace(/^\r?\n/u, "").match(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,"\r\n]*))/gu) ?? [];
    return cells.map((cell, i) => {
      const value = i ? cell.slice(1) : cell;
      return value.startsWith('"') ? value.slice(1, -1).replaceAll('""', '"') : value;
    });
  });
  if (!headers?.length || !rows.length) throw new Error("历史 CSV 为空");
  return rows.map(row => {
    // The final field of several historical rows is empty.
    if (row.length !== headers.length) throw new Error("历史 CSV 列数不一致 " + row.join(","));
    return Object.fromEntries(headers.map((header, index) => [header, row[index]]));
  });
}

const categories: Record<string, Category> = {
  工程验收记录: "engineering_record", 参数及质量标准: "parameter_standard", 编号分类: "classification",
  条文说明性表格: "explanatory", 工程检查记录表格: "engineering_record", 工程验收记录表格: "engineering_record",
  工程资料填写表格: "engineering_record", 附件表格: "engineering_record",
  参数对照表格: "parameter_standard", 分类对照表格: "classification",
};
type Scan = { total: number; sha256?: string; pages: { page: number; tables: { box: unknown }[] }[] };
type Group = { k: string; name: string; head: number; parts: [number, number][] };

function importSource(id: keyof typeof sources): Reference {
  const source = sources[id];
  const directory = source.path.split("/source/")[0];
  const files: Record<string, string> = {};
  function sealed(path: string) {
    const data = git("show", labCommit + ":" + path);
    files[path] = sha256(data);
    return data.toString("utf8").replace(/^\uFEFF/u, "");
  }
  if (sha256(readFileSync(join(lab, source.path))) !== source.sha256 ||
      sha256(git("show", labCommit + ":" + source.path)) !== source.sha256) throw new Error("Lab PDF 与封存摘要不符");
  const listedPages = csv(sealed(directory + "/inventory/pages.csv"));
  const listedTables = csv(sealed(directory + "/inventory/tables.csv"));
  const pages = listedPages.map(history => {
    const label = history["印刷页"] ?? history["页脚候选"];
    return { physicalPage: Number(history["PDF页"]), printedPage: /^(?:\d+|[IVXLCDM]+)$/iu.test(label) ? label : null, history };
  });
  const groups: Group[] = id === "1197"
    ? JSON.parse(sealed(directory + "/inventory/groups.json"))
    : listedTables.map(row => {
      const number = row["表格编号"].replace(/^表/u, "");
      const parts = listedPages.flatMap(page => (page["表号与关系"] || "").split("、").flatMap((label, index) =>
        label.replace(/（续）$/u, "") === row["表格编号"] ? [[Number(page["PDF页"]), index] as [number, number]] : []));
      return { k: number, name: row["表格名称"], head: parts[0]?.[0], parts };
    });
  const scan: Scan = id === "1197" ? JSON.parse(sealed(directory + "/inventory/scan.json"))
    : JSON.parse(execFileSync(process.env.EDAGENT_PYTHON_EXECUTABLE?.trim() ||
      (process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python"),
      ["benchmarks/inventory/reference/scan-lab-1192.py", join(lab, source.path)]).toString("utf8"));
  if (scan.total !== source.pageCount || pages.length !== scan.total || (scan.sha256 && scan.sha256 !== source.sha256))
    throw new Error("历史 PDF 页数或摘要不符");
  sealed(directory + "/report.md");
  const accepted: Record<string, { acceptance: string }> = id === "1197"
    ? JSON.parse(sealed("benchmarks/exp0023/manifest.json")) : {};
  if (id === "1197") {
    sealed(directory + "/EXP-002.4/acceptance.md");
    sealed(directory + "/EXP-002.4/audit.md");
  }
  const occupied = new Set<string>();
  const tables: ReferenceTable[] = listedTables.map((raw, index) => {
    const tableNumber = (raw["原表号"] ?? raw["表格编号"]).replace(/^表/u, "") || null;
    const title = (raw["名称"] ?? raw["表格名称"]) || null;
    const group = groups[index];
    if (!group?.parts.length || group.k !== tableNumber || group.name !== title)
      throw new Error("历史表格与片段清单顺序或身份不一致，行 " + (index + 2));
    const category = categories[raw["类型"] ?? raw["表格类型"]];
    const decision = raw["业务候选"] ?? raw["是否制作Excel"];
    if (!category || !["是", "否"].includes(decision)) throw new Error("无法映射历史分类");
    const continuation = raw["续表"] ?? raw["是否存在续表"];
    const continuationType = continuation === "否" ? "none" : continuation.includes("明示") ? "titled" : "untitled";
    const fragments = group.parts.map(([physicalPage, historicalIndex]) => {
      const fragmentId = id + "-p" + physicalPage + "-f" + historicalIndex;
      const box = scan.pages[physicalPage - 1]?.tables[historicalIndex]?.box;
      if (!isBox(box) || occupied.has(fragmentId)) throw new Error("历史片段位置未能唯一还原 " + fragmentId);
      occupied.add(fragmentId);
      return { id: fragmentId, physicalPage, historicalIndex, boundingBox: box, printedPage: pages[physicalPage - 1].printedPage };
    });
    const physicalPages = sortedPages([group.head, ...fragments.map(f => f.physicalPage)]);
    return { id: "ref-" + sha256(json([source.sha256, fragments.map(f => f.id)])).slice(0, 24),
      tableNumber, title, fillingCode: (raw["编号"] ?? raw["原表编号栏"]) || null, category,
      shouldCreateTemplate: decision === "是" ? "yes" : "no", continuationType,
      titlePage: group.head, physicalPages, printedPages: physicalPages.map(page => pages[page - 1].printedPage),
      fragments, history: { row: index + 2, basis: raw["依据"] ?? raw["判断依据"], raw,
        previousTemplateAcceptance: tableNumber ? accepted[tableNumber]?.acceptance : undefined },
      confirmation: "unreviewed" };
  });
  const discrepancies: Reference["discrepancies"] = [];
  const record = (physicalPages: number[], numbers: string[], observation: string) => {
    discrepancies.push({ physicalPages, referenceIds: tables.filter(table => numbers.includes(table.tableNumber ?? "") &&
      table.physicalPages.some(page => physicalPages.includes(page))).map(table => table.id),
      observation, humanReview: "pending" });
  };
  if (id === "1197") {
    record([106, 107], ["7.4.3-1"], "物理页 106 正文引用 7.4.3-1 和 7.4.3-2，两张独立原稿表题均印 7.4.3-1。保留原印号，等待业务裁决。");
    record([150, 151], ["9.5.5-1"], "两页原印号同为 9.5.5-1，分别是参数表和验收记录。");
    record([153, 154], ["10.2.5"], "历史物理页含题名页 153，实际表体仅位于 154。154 页表框下为条文 10.2.6，线框抽取可能把条文归入末格。");
  }
  return { schemaVersion: 1, version, source, provenance: { labTag, labCommit, files }, pages, tables, discrepancies };
}

const references = Object.fromEntries((["1197", "1192"] as const).map(id => {
  const reference = importSource(id);
  const name = id + ".json";
  const data = json(reference);
  writeFileSync(join(target, name), data, { flag: "wx" });
  return [id, { file: name, sha256: sha256(data) }];
}));
writeFileSync(join(target, "benchmark-manifest.json"),
  json({ schemaVersion: 1, version, references, samples }), { flag: "wx" });
