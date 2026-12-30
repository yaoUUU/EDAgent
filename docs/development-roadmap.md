# 开发路线图

## P0.1 项目初始化

建立 pnpm 工作区、严格 TypeScript 与 ESM 构建、Pi 官方依赖适配、共享启动报告和测试。验收入口为 `pnpm install`、`pnpm build`、`pnpm typecheck`、`pnpm test` 和 `pnpm dev`。

## P0.2 Pi Agent Core 运行时

建立 Template Agent → Harness Runtime → Pi Adapter → Pi Agent Core → Mock Model Provider 的调用链。

1. 定义独立于 Pi 的输入、结果和事件契约。
2. 用确定性 Mock 模型验证真实 Pi 循环、文本流、模型失败、取消和再次运行。
3. 通过 `pnpm dev` 演示单次运行，使用集成测试覆盖事件顺序、单实例并发及资源清理。

实现和验收方式见 [P0.2 运行时](p0.2-runtime.md)。

## P0.3 真实模型接入

通过 Pi Adapter 的模型注入接口配置真实 DeepSeek 模型，验证请求、流式输出、取消和模型失败。工具调用、实验样本迁移和运行产物目录属于后续工具阶段。

## P0.3.1 运行时、模型配置与 TypeScript

- 统一 EDAgent Template Agent 的应用身份、领域提示词和配置，保持共享包独立。
- 隔离迟到事件，向底层模型传递取消和超时，按可验证的信息分类错误。通过运行结果提供 Token、耗时和首个可见文本延迟。
- 应用与测试统一使用严格 TypeScript。离线回归使用 `pnpm test`，真实模型验收单独执行 `pnpm demo:live` 和 `pnpm test:live`。详见[接入与验收说明](p0.3-deepseek.md)。

## P0.4 多轮 CLI 与会话管理

支持内存会话、结构化历史消息、轮数与字符预算、本地命令、取消、重置及累计用量。离线运行 `pnpm start:mock`，在线测试另行手动执行。见[会话与 CLI 验收](p0.4-session-cli.md)。

## P0.5 工具调用

通过 Pi 原生循环列出工作空间文件、核实文件信息并创建 pending 任务。应用注册工具，Harness 管理超时、调用上限、事件与统计。通过离线测试和独立的 DeepSeek 三轮测试验证。见[工具调用与验收](p0.5-tool-calling.md)。

## P0.6 Python Runner 与受控文档工具执行

通过原生工具调用读取已授权的文件句柄，流式计算 SHA-256 并检查 PDF 文件头。独立验证进程退出、取消、超时和 JSON 协议。离线运行 `pnpm python:check`、`pnpm test:python`，付费验证单独运行 `pnpm test:live:python`。见[环境与验收](p0.6-python-runner.md)。

## P0.7.1 PDF 基础解析、页面扫描与结构化解析产物管理

已接入 inspect_pdf、scan_pdf、get_pdf_page，支持授权读取、范围扫描、逐页产物、会话内跨轮查页、超时与清理。按 [验收说明](p0.7.1-pdf-scan.md) 执行 `pnpm test:pdf` 和独立的 `pnpm test:pdf:reference`。本阶段只统计候选网格片段。

## P0.7.1.1 PDF 查页范围、分页续读及结果交付修复

明确单页查询统一使用受限的工具结果，按文字和候选网格分别续读。验收包括 [Pi 实收结果、会话回滚和两份真实规范逐页回归](p0.7.1-pdf-scan.md)。扫描算法和产物格式沿用 P0.7.1。

## P0.7.2 PDF 表格网格、单元格结构及原稿证据提取

在已授权的扫描结果上按物理页和候选 ID 提取单个片段。保留实格、空白格、合并、字形和线图位置，校验格位覆盖并支持受限查询。修复相对翻页模式继承和多页请求的范围校验。按[阶段验收说明](p0.7.2-pdf-grid.md)执行 `pnpm test:grid` 和 `pnpm test:grid:reference`，另有独立的在线入口。尚未进行跨页归并、业务分类或 Excel 制作。

## P0.7.3.1 工程领域 Skill 接入与编目数据模型

Template Agent 按需加载 `engineering-form-inventory`，对选定物理页提交可回查的局部草稿。运行时校验来源、候选、网格、真实引文与片段归属，保留未决项和异常网格。本次同时修复单元格文字截断后的续读，区分格内偏移和列表偏移。

按[阶段说明](p0.7.3.1-inventory-skill.md)执行 `pnpm test:skills`、`pnpm test:inventory` 和 `pnpm test:inventory:reference`。真实 DeepSeek 的合成样本验收入口为 `pnpm test:live:inventory`。当前范围止于局部草稿，尚未进行全量编目、自动跨页归并、人工确认流程或模板制作。

## P0.7.3.2 工程表格语义分类、身份识别与跨页归并建议

沿用原有授权和取证工具。Agent 在局部范围内分别提出分类、制模建议和逻辑表归属，按相邻片段记录支持与反对归并的依据。Schema 3 保留题名与编号位置、独立片段和未决事项。不会合并底层网格或自动确认建议。详见[开发与验收记录](p0.7.3.2-inventory.md)。

## P0.7.3.3 全量规范表格编目与分批处理

对完整 PDF 或连续物理页范围建立持久化编目任务。使用扫描的候选密度和批次预算制定计划，Pi Agent Core 逐批自主取证并提交 Schema V3 草稿。汇总保留跨批次片段关系、冲突、证据及逐页覆盖。CLI 支持查看状态、草稿汇总和复核项，并在重新授权与校验产物后恢复未完成批次。详见[开发与验收记录](p0.7.3.3-inventory-tasks.md)。

## P0.7.4 真实规范编目质量评估与制模准入（已确认两张）

基于 Lab 封存记录建立固定参考集和独立评估器。用真实模型跑两份规范的固定样本，逐项统计候选检出、逻辑表识别、身份、分类、制模建议、续表和原稿证据。按原稿证据和缺项生成待制模清单。1197 的 5.2.5 和 10.2.6 已人工确认可制模，其余候选按各自状态继续复核。见[阶段开发与验收记录](p0.7.4-inventory-benchmark.md)。

## P0.8.1 表格结构还原与基础 Excel 模板生成（已验收）

Template Agent 根据 P0.7.4 的人工准入记录和编目证据，还原单页与跨页工程表结构，生成可编辑的 Excel 模板，并回读核对文字、合并区域、填写格及打印设置。

已完成人工复核的五张模板包括 DB33/T 1197-2020 表 4.2.5、5.2.5、10.2.6 和 DB33/T 1192-2020 表 5.0.5、5.0.8-4。五份工作簿均通过 Excel 试填，空白模板各导出一页 A4。300 项离线回归测试全部通过。版本标签为 `p0.8.1`，详见[制模与验收记录](p0.8.1-excel-generation.md)。

## 后续能力

优先验证 Template Agent 的端到端流程，从标准编号定位规范 PDF，解析并识别工程业务表格，再生成可编辑 Excel。之后根据可复现样本评估填写空间、打印效果及错误发现与修复。Project Agent 在其业务需求明确后作为独立应用建设。
