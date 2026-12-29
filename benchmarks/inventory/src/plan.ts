export const sources = {
  "1197": {
    number: "DB33/T 1197-2020",
    name: "建筑地基基础工程施工质量验收检查用表标准",
    path: "experiments/EXP-002-DB33-1197/source/1197.pdf",
    sha256: "db57ab50a4f3408fbc0985f513686155d67d04babb76e25c49838a121dbdcfec",
    size: 4293087,
    pageCount: 201,
  },
  "1192": {
    number: "DB33/T 1192-2020",
    name: "建筑工程施工质量验收检查用表标准",
    path: "experiments/EXP-001-DB33-1192/source/DB33-T1192-2020.pdf",
    sha256: "8d27a7c966a290a1cc9ba0ed034b42d8f3be66e7a9c012958da8c96cc6de8c8f",
    size: 1205894,
    pageCount: 49,
  },
} as const;

export const samples = [
  { id: "1197-47-51", source: "1197", startPage: 47, endPage: 51, batchPages: 1 },
  { id: "1197-14-25", source: "1197", startPage: 14, endPage: 25, batchPages: 2 },
  { id: "1197-105-107", source: "1197", startPage: 105, endPage: 107, batchPages: 1 },
  { id: "1197-150-158", source: "1197", startPage: 150, endPage: 158, batchPages: 2 },
  { id: "1192-11-22", source: "1192", startPage: 11, endPage: 22, batchPages: 2 },
] as const;

export const liveModel = { provider: "bailian", model: "qwen4-max", thinking: false } as const;

export function liveBudget(pageCount: number) {
  return {
    task: { tokens: 100_000 * pageCount, modelRequests: 14 * pageCount, toolCalls: 24 * pageCount,
      durationMs: 95_000 * pageCount + 60_000 },
    batch: { tokens: 110_000, modelRequests: 13, toolCalls: 22, durationMs: 150_000 },
  };
}
