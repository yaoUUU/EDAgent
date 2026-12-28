import type { ToolData } from "@edagent/harness";
import { pageModes, type PageMode } from "./tools/pdf-page.js";
import { maxPages } from "./tools/pdf-protocol.js";

// Read common Chinese page numbers as well as decimal numbers (including full-width digits).
export function pageNumber(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits = value.replace(/[零〇一二两三四五六七八九]/g,
    digit => String("零一二三四五六七八九".indexOf(digit.replace("〇", "零").replace("两", "二"))));
  if (/^\d+$/.test(digits)) return Number(digits);
  const parts = /^(?:([1-9])千)?0?(?:([1-9])百)?0?(?:([1-9]?)十)?0?([1-9])?$/.exec(digits);
  if (!parts) return;
  return Number(parts[1] ?? 0) * 1000 + Number(parts[2] ?? 0) * 100 +
    Number(parts[3] === "" ? 1 : parts[3] ?? 0) * 10 + Number(parts[4] ?? 0);
}

const numeral = "[0-9零〇一二两三四五六七八九十百千]+";
const pageList = numeral + "(?:页?(?:、|,|以及|和|与|[至到~—–-])(?:物理)?第?" + numeral + ")*";
const inventoryRange = new RegExp("物理页(?:码)?[为:=]?第?(" + pageList + ")页?|(?:物理)?第(?:物理)?(" + pageList + ")页", "g");
// Page selectors are checked before tokenization. Apply the same compound-word
// boundary there and in the content parser, including when a verb follows 分别.
const standaloneBie = "(?<![分判辨识区鉴甄特个级性类差告离送道派])别";
const readModifiers = "(?:再|去|直接|先|逐字)*";
const pageProhibition = new RegExp(
  "(?:" + standaloneBie + "|不要|不必|不需要|不用|无需|禁止|不)" + readModifiers + "(?:看|查|读|提取|显示|打开|调用)",
);
const inventoryPageProhibition = new RegExp(
  "(?:" + standaloneBie + "|禁止|不要|不必|不需要|不用|无需|不|排除|跳过)" +
  readModifiers + "(?:查看|查询|读取|看|查|读|处理|编目)?$",
);

// Bind explicit physical pages only. A standard number, table number or printed
// page is not a selector. This scope never initiates tool calls.
export function inventoryPages(input: string): number[] | undefined {
  const text = input.normalize("NFKC").replace(/\s+/g, "");
  if (!/编目|submit_inventory_draft/.test(text)) return;
  const selected = new Set<number>();
  for (const match of text.matchAll(inventoryRange)) {
    const prefix = text.slice(0, match.index);
    if (/印刷(?:页码?)?[为:=]?$/.test(prefix)) continue;
    if (inventoryPageProhibition.test(prefix)) return [];
    for (const range of (match[1] ?? match[2]).replace(/页|物理|第/g, "").split(/、|,|以及|和|与/)) {
      const bounds = range.split(/[至到~—–-]/);
      const first = pageNumber(bounds[0]), last = pageNumber(bounds[1] ?? bounds[0]);
      if (bounds.length > 2 || !first || !last || last < first || last > maxPages) return [];
      for (let page = first; page <= last; page++) selected.add(page);
    }
  }
  if (selected.size) return [...selected];
  if (/印刷(?:页码?)?[为:=]?第?[0-9零〇一二两三四五六七八九十百千]/.test(text)) return [];
}

export interface PageIntent {
  page?: number;
  pages?: number[];
  mode?: PageMode;
  resume: boolean;
  offset?: number;
  limit?: number;
  candidateOffset?: number;
  candidateLimit?: number;
  invalid?: boolean;
  optional?: boolean;
  extract?: boolean;
}

// A small positive vocabulary for direct reads. Unrecognized clauses (including requests
// to explain, compare, fill in or scan) belong to Pi, even when they mention a page.
const words = {
  text: "文字 正文 原文 文本 内容 写了什么 代码",
  grid: "候选网格片段 候选表格 候选网格 网格片段 网格 表格 表 候选 片段",
  details: "单元格 几格 格数 边线 矢量边线 边界框 坐标 位置 明细 详情 列表",
  count: "多少 几个 几张 数量 总数 统计 有没有 是否有 存在吗",
  exclude: "忽略 不要 不需要 无需 不用 不必 不看 不含 排除 别 禁止",
  resume: "继续 下一段 还有吗 剩余 剩下 上次截断的位置 上次截断 上次读到",
  only: "只 仅 仅仅",
  separator: ", 。 . ! ? ; 还有 同时 但",
  question: "吗",
  read: "看看 看 查看 查 查询 读取 读 打开 展示 显示 列出 提取 返回 输出 给出 告诉我 告诉 提供 报告",
  filler: "那 再 然后 请 帮我 我 给 也 要 都 并 一下 直接 已解析 物理 这一页 这页 该页 的 中 里 上 " +
    "呢 吧 有 是 哪些 什么 每个 分别 个 张 一共 共有 从 开始 完整 全部 所有 谢谢 即可 页面 " +
    "、 和 与 或 或者 以及 及 : please show read",
};
const vocabulary = Object.entries(words).flatMap(([kind, group]) =>
  group.split(" ").map(word => ({ word, kind }))).sort((a, b) => b.word.length - a.word.length);
const bieTargets = [words.read, words.text, words.grid, words.details, words.count, "把 让 给 说"].join(" ").replaceAll(" ", "|");
const bieExclusion = new RegExp(standaloneBie + "(?=" + readModifiers + "(?:" + bieTargets + ")|[,。.!?;]|$)", "y");

const parameters = { offset: "offset", limit: "limit", candidateoffset: "candidateOffset", candidatelimit: "candidateLimit" } as const;

export function pageIntent(input: string, lastPage?: number, lastMode?: PageMode): PageIntent | undefined {
  let text = input.normalize("NFKC").toLowerCase().replace(/\bpage\s+(\d+)\b/g, "第$1页").replace(/\s+/g, "");
  const inventory = inventoryPages(input);
  if (inventory) text = text.replace(/表格的?编目/g, "编目");
  const target = /第(?:物理)?(\d+|[零〇一二两三四五六七八九十百千]+)页|([上下])一?页/g;
  const pages = [...text.matchAll(target)];
  const relative = pages.length === 1 && !!pages[0][2];
  const intent: PageIntent = { page: lastPage, resume: false };
  if (pages.length) {
    const numbers = pages.map(([, number, direction]) =>
      direction ? Number(lastPage) + (direction === "下" ? 1 : -1) : pageNumber(number));
    // A prohibition or an unresolved relative page must not authorize a guessed target.
    if (!numbers.every((n): n is number => Number.isSafeInteger(n)) ||
        pageProhibition.test(text.slice(0, pages.at(-1)!.index))) return { resume: false, optional: true, invalid: true };
    if (numbers.length === 1) intent.page = numbers[0];
    else {
      // Let Pi plan multiple calls. The scope below still applies to each one.
      intent.optional = true;
      intent.pages = numbers;
    }
    text = text.replace(target, "");
  }
  if (inventory) {
    if (inventory.length === 1) intent.page = inventory[0];
    intent.pages = inventory.length === 1 ? undefined : inventory;
    intent.optional = true;
  }
  text = text.replace(/(candidateoffset|candidatelimit|offset|limit|mode)(?:=|:|为)?([+-]?\d+(?:\.\d+)?|summary|tables|text|all|[a-z]*)/g,
    (_, key: keyof typeof parameters | "mode", value: string) => {
      if (key === "mode") {
        if (intent.mode) intent.invalid = true;
        intent.mode = pageModes.find(m => m === value);
        if (!intent.mode) intent.invalid = true;
      } else {
        const field = parameters[key];
        if (intent[field] !== undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) intent.invalid = true;
        intent[field] = Number(value);
      }
      return "";
    });

  const wanted = new Set<string>(), excluded = new Set<string>();
  let negative = false;
  let limited = false;
  for (let pos = 0; pos < text.length;) {
    const term = vocabulary.find(({ word }) => {
      if (!text.startsWith(word, pos)) return false;
      if (word !== "别") return true;
      bieExclusion.lastIndex = pos;
      return bieExclusion.test(text);
    });
    if (!term) {
      intent.optional = true;
      pos++;
      continue;
    }
    pos += term.word.length;
    switch (term.kind) {
      case "resume": intent.resume = true; break;
      case "exclude": limited = true; negative = true; break;
      case "only":
        // A later “only” must not replace an earlier page's narrower permission.
        if (intent.pages && wanted.size) intent.invalid = true;
        limited = true;
        wanted.clear();
        negative = false;
        break;
      case "separator": negative = false; break;
      case "read": case "filler": break;
      default: (negative ? excluded : wanted).add(term.kind);
    }
  }
  const textRange = intent.offset !== undefined || intent.limit !== undefined;
  const tableRange = intent.candidateOffset !== undefined || intent.candidateLimit !== undefined;
  // “只对第 1 页做工程表格编目” limits the page, not the kind of evidence.
  // Explicit exclusions, read modes and bounded slices still apply.
  if (inventory && !intent.invalid && !intent.mode && !textRange && !tableRange && !negative && !excluded.size &&
      (!limited || !wanted.size)) return;
  if (!pages.length && !intent.pages && intent.page === undefined && !intent.resume && !limited && !textRange && !tableRange) return;
  if (intent.optional && !limited && !textRange && !tableRange && !intent.mode && !intent.pages && !relative) return;
  if (!pages.length && !intent.resume && !textRange && !tableRange && !intent.mode &&
      !wanted.size && !excluded.size) return;

  const noText = excluded.has("text");
  const noGrid = excluded.has("grid") && !excluded.has("details");
  const letters = !noText && wanted.has("text");
  const details = wanted.has("details") && !excluded.has("details");
  const grids = !noGrid && (wanted.has("grid") || details);
  const count = wanted.has("count") || (grids && wanted.has("question"));
  // The page index supplies candidate counts, not the contents of individual cells.
  intent.extract = grids && wanted.has("grid") && text.includes("提取") && !count && !intent.pages && !limited;
  if (intent.extract ||
      (text.includes("单元格") && !(pages.length && count && wanted.has("grid")))) intent.optional = true;
  // Offsets may identify a stream when no scope was named. Never widen an explicit selection.
  let scope: PageMode | undefined;
  if (excluded.has("details") && !letters) scope = "summary";
  else if (count && !details) {
    if (letters || noGrid) intent.invalid = true;
    scope = "summary";
  } else if (letters && grids) scope = "all";
  else if (grids) scope = "tables";
  else if (letters || noGrid) scope = "text";
  else if (noText) scope = "summary";
  if (intent.mode && scope && intent.mode !== scope) intent.invalid = true;
  if ((noText && noGrid) || (negative && !excluded.size)) intent.invalid = true;
  intent.mode ??= scope;
  if (!intent.mode && (textRange || tableRange))
    intent.mode = textRange && tableRange ? "all" : textRange ? "text" : "tables";
  if (relative) intent.mode ??= lastMode;
  if (intent.page !== lastPage) intent.resume = false;
  // Combining different per-page scopes into "all" would grant both streams on both pages.
  if (intent.pages && scope === "all") intent.invalid = true;
  if (intent.optional && !intent.mode && !intent.invalid && !limited) return;
  return intent;
}

// An explanation or a different task can still prohibit an overbroad tool call.
// Leave the decision to call a tool and the wording of the answer to Pi.
export function allowsPage(intent: PageIntent | undefined, args: ToolData) {
  if (!intent) return true;
  if (intent.invalid || (args.mode ?? "all") !== intent.mode) return false;
  if (intent.pages ? !intent.pages.includes(Number(args.page)) : intent.page !== args.page) return false;
  return Object.values(parameters).every(key => intent[key] === undefined || intent[key] === args[key]);
}
