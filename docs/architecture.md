# EDAgent 架构

## 项目定位与长期业务目标

EDAgent（Engineering Documents Agent）是整个工程资料智能体项目的名称。项目采用 Monorepo 架构，用 pnpm Workspace 管理多个独立应用及共享基础包。EDAgent 本身不作为额外的上级调度 Agent 运行。

当前开发 EDAgent Template Agent（工程表模板智能体）。开发和架构决策优先服务于**表模板 Agent 自主制作工程表模板**。下表描述长期目标，阶段交付范围见[开发路线图](development-roadmap.md)。

| 业务环节 | 表模板 Agent 的职责 |
| --- | --- |
| 获取与解析资料 | 根据工程建设规范编号获取规范文件，解析 PDF、Word、Excel 等工程资料。 |
| 识别与制作表格 | 自动识别工程业务表格，高保真制作可编辑的 Excel 表模板。 |
| 优化与校验模板 | 优化填写空间和打印效果，自动校验并修复模板。 |
| 辅助配置模板 | 识别模板中的业务字段，根据规范和填写说明辅助生成模板配置。 |
| 管理模板 | 支持模板维护、版本管理和发布。 |

已有工程领域能力优先从 EDAgent-Lab 的 `exp-002.4` 基准版本迁移，迁移时保持实验仓库只读。

## 领域智能体与共享 Harness

| 应用 | 目录与职责 |
| --- | --- |
| EDAgent Template Agent（工程表模板智能体） | `apps/template-agent/` 负责启动、Agent 实例组装、系统提示词、模型配置、专属 Skill、Tool 注册、表模板业务逻辑、CLI 及后续 HTTP API。 |
| EDAgent Project Agent（工程项目智能体） | 未来位于 `apps/project-agent/`，负责资料填写、业务引导、第三方系统对接、审批流程辅助和归档。当前不创建目录、不开发。 |

当前应用名为 `Template Agent`，ID 为 `template-agent`，包名为 `@edagent/template-agent`。终端分两行显示 `EDAgent · Template Agent` 和 `工程表模板智能体`。所有业务身份信息由具体应用入口注入，禁止在共享 Harness 中硬编码。

两个应用不得彼此直接依赖，也不得要求对方先启动或持续运行。共享 Harness 以可复用代码包形式分别加载。每个应用独立管理以下内容。

- 启动入口、Agent 实例、模型配置和系统提示词。
- 会话和上下文、专属 Skill 清单、Tool 注册清单。
- 文件工作空间、权限配置、运行状态。
- HTTP 服务及 Docker 部署配置。各应用可单独运行和部署，P0.5 尚未提供这些服务和部署文件。

表模板 Agent 的领域知识、系统提示词、Skill 和 Tool 由 `apps/template-agent` 或其领域模块组织。共享 Harness 不得包含具体表模板业务逻辑。例如，Harness 可以记录工具执行状态和传递校验结果，判断 Excel 模板的填写空间是否充足、如何修复打印布局则由表模板 Agent 及其领域 Skill 和 Tool 负责。

## 工作区依赖关系

```mermaid
graph TD
    Template["apps/template-agent"] --> Harness["packages/harness"]
    Template --> Adapter["packages/pi-adapter"]
    Template --> Runner["packages/python-runner"]
    Harness --> Contracts["packages/contracts"]
    Adapter --> Contracts
    Adapter --> Core["@earendil-works/pi-agent-core"]
    Adapter --> AI["@earendil-works/pi-ai"]
    Core --> AI
```

应用入口负责组合依赖。初始化时，Harness 汇总 Node.js 版本、操作系统平台、CPU 架构和 Pi 加载状态。运行任务时，Template Agent 把 Pi Adapter 注入 Harness，Harness 通过项目自己的契约调用适配层。适配层为每次执行创建一个 Pi Agent，将模型输出和 Pi 消息事件转换为应用可用的文本与事件。

Pi 适配层使用官方 npm 包公开导出的 `Agent` 和 `createModels`，分别从 Core 的公开包元数据和 Pi AI 的 `PI_AI_VERSION` 读取版本。两包固定为 `1.11.0`。Core 声明依赖同版本 Pi AI，且两个包的 Node.js 下限均为 `22.19.0`。参阅 [Core README](https://github.com/earendil-works/pi/blob/v1.11.0/packages/agent/README.md)、[Core package.json](https://github.com/earendil-works/pi/blob/v1.11.0/packages/agent/package.json)、[Pi AI README](https://github.com/earendil-works/pi/blob/v1.11.0/packages/ai/README.md) 和 [Pi AI package.json](https://github.com/earendil-works/pi/blob/v1.11.0/packages/ai/package.json)。

应用、共享包、自动化测试及其辅助代码使用严格 TypeScript 和 NodeNext ESM。工作区包公开入口指向编译产物，独立类型检查直接解析源码。`packages/contracts/` 定义公共接口和类型。`packages/harness/` 在实例内保存运行状态和订阅者，按运行标识隔离事件、管理取消和统计。`packages/pi-adapter/` 适配 Pi Agent Core、Pi AI 和模型流。每个已接受的运行只发布一个终态事件。

多轮入口由应用创建独立的 Session 和 Runtime。Session 保管成功问答及累计统计，Context 按预算选择历史中的连续完整轮次。Runtime 传递历史，Adapter 在每个新 Pi Agent 的初始状态中注入系统提示词与历史，再用 prompt 提交本轮输入。单轮入口仍可省略历史。生命周期与预算见 [P0.4 会话与 CLI](p0.4-session-cli.md)。

早期设计见 [P0.2 运行时](p0.2-runtime.md) 和 [P0.3.1 模型接入](p0.3-deepseek.md)。

## P0.5 工具调用

应用为每个 Runtime 创建独立的 ToolRegistry 和工作空间引用状态。契约层定义工具描述、参数、结构化结果、上下文与事件。Harness 通过 RunControl 向适配器提供本轮可用工具、模型请求计时和工具执行入口，按 runId 归集事件与用量。应用在成功时提交引用快照，失败时恢复上一份。任务写入一经发布即独立于会话存在。

Pi Adapter 将描述映射成 AgentTool，使用 Pi 的串行执行模式。Pi 负责生成工具消息、参数校验、调度及继续请求模型。Harness 复核原始参数、约束次数与结果，应用只处理受限的文件元数据和任务创建。详见 [P0.5](p0.5-tool-calling.md)。

## P0.6 受控文档检查

应用层在 `src/tools/` 注册 inspect_document，在 `python/` 维护受信业务脚本。工作空间按会话引用授权，只传递已核实的只读句柄。共享 Python Runner 独立管理进程、输入输出上限及 JSON 协议。Harness 对声明 awaitCleanup 的工具等待底层清理完成。Pi 仍负责串行工具循环。详见 [P0.6](p0.6-python-runner.md)。

## P0.7.1 本地 PDF 产物

Template Agent 在同一注册表中加入 inspect_pdf、scan_pdf 和 get_pdf_page。Pi 负责模型的工具调用循环，Harness 管理原始参数、超时、取消、工具事件和已发布 ID。共享 Python Runner 只增加可选的输出描述符映射，继续使用 v1 单次请求响应。业务脚本从 fd 3 读源文件，扫描时向 fd 4 输出有界的逐页 JSON。两个文件都由 TypeScript 授权打开。

P0.7.1.1 将单页请求拆成三个步骤。应用的 `pdf-page-intent` 识别明确的查页和续读表达，复杂语义交给 Pi。`pdf-page-query` 根据会话选择、授权产物和独立的文字、候选偏移确定查询参数。`tools/pdf-page` 只组装本轮允许的字段，按原始来源和切片参数核验结果。回答使用同一份结果，展示阶段无需再次判断用户意图。

应用通过 Harness 的可选 `requireTool` 约束本轮工具和必需参数。Harness 校验原始调用后执行应用的 `bindArgs`，注册表复核实际入参，再将入参交给结果校验函数。模型正常结束但漏调时通过同一个 RunControl 补读一次。只有通过应用核验的结果才作为助手消息发布。Harness 不解析自然语言，也不判断页码、网格或文档内容。

应用的 pdf-protocol 校验解析器响应和页面结构，pdf-artifacts 校验连续性、摘要与文件身份并发布同卷暂存目录。workspace 随成功轮次提交引用和续读位置，引用上下文只含 ID、范围、页码、模式与两个分页位置。查页从磁盘读取经授权的单页，复核来源与产物。脚本、领域规则和授权状态均留在应用层。目录、资源上限与失败处理见 [P0.7.1](p0.7.1-pdf-scan.md)。

## P0.7.2 单个 PDF 候选网格

Template Agent 新增 `extract_pdf_grid`、`get_pdf_grid`。文件身份、候选选择、坐标与校验均在应用层。查询范围与强制补读分开处理，多个物理页仍由 Pi 规划。相对翻页沿用上轮已提交模式，重新计算分页起点。对明确的网格定位或直接读数，应用用 RequiredTool 约束来源并根据工具实值交付结果。Harness 增加通用的 `recover: false` 选项，写入类操作漏调时不会自动执行。

应用验证扫描清单、物理页和当前来源后，以受控描述符重新打开 PDF。Python 只检测目标页，按原候选索引比对边界及格数。结构和证据通过 fd 4 输出，stdout 只送元数据和摘要。应用在已有发布流程中为网格分配独立 ID，发布前再次复核父产物和授权。查询时验证父子两级摘要，按指定范围返回小块数据。会话上下文只保存引用与续读参数，磁盘上已发布的产物独立于会话回滚。详见[数据模型、权限和回归](p0.7.2-pdf-grid.md)。

## P0.8.1 表格结构与 Excel 写出

`apps/template-agent/src/template/` 读取 P0.7.4 格式的准入清单与独立人工确认，核对绑定的编目清单、原稿摘要、片段归属和网格收据。运行依赖来自应用的编目产物和本地人工记录。CLI 和 Pi 工具共用同一服务。模型只通过已注册工具访问本轮指定逻辑表，结构方案引用原稿片段、单元格和行。受信 Skill 指导判断标题、表头、留白、续页和签署。

TypeScript 定义统一结构模型以及运行报告，受控 Python Runner 执行轴对齐、跨页映射、合并校验、openpyxl 写出与重新打开。运行目录保留来源映射、校验状态及按原稿裁片和 Excel 回读生成的对照。工作表使用 Excel 原生单元格、边框和合并区。数据与发布物的角色见 [P0.8.1](p0.8.1-excel-generation.md)。

## P0.7.3.1 受信 Skill 与局部编目

应用的 `skills/` 存储受信文件。`src/skills/` 按应用清单核对文件身份、版本、内容摘要和所需工具。初始提示提供名称与描述。模型在 Pi 串行工具循环中按需调用 `load_skill`。应用按运行及会话记录加载，正文不进入跨轮的工具历史。Skill 不注册新工具，也不提供文件访问入口。

应用的 `src/inventory/` 管理草稿契约、已读位置、证据回查和待复核事项。工作空间按用户选择约束来源和页面。模型用 `submit_inventory_draft` 传入片段与判断。应用按授权回读 PDF 解析结果，校验实际引文并核对来源摘要，借用 PDF 产物的暂存、同步和同卷发布流程写独立目录。长格的格内游标与列表偏移、已读位置随成功会话快照一起提交。

共享契约扩展封闭对象和有界数组参数。Harness 递归复核原始输入，允许工具补充安全的审计字段。要求最终写入时，模型仍可规划中间步骤，写操作不会由 Harness 自动补调。应用根据真实提交结果交付回复。Pi Adapter 用现有 JSON 参数类型支持结构化 Mock 调用。详见[数据结构、权限、限制和验收](p0.7.3.1-inventory-skill.md)。

## P0.7.3.2 局部归属与分项证据

Template Agent 的 inventory 模块将物理页、网格片段、逻辑表和制模建议分别建模。Skill 指导 Agent 选取证据和提出关系。validate.ts 复查来源、格位和已见文字，findings.ts 把分项引用绑定到本表或关系两端，检查归并链与唯一归属。原有发布器校验原件并原子保存 Schema 3 草稿、复核清单及清单摘要。保留独立网格和重复表头，所有归并都需复核。详见[契约与验证](p0.7.3.2-inventory.md)。

## P0.7.3.3 持久化规范编目任务

Template Agent 的 `inventory/tasks.ts` 负责授权、扫描、批次调度、检查点和产物验证。CLI 通过现有命令分发调用任务服务。服务重新核对工作空间 `input/` 中的指定文件、SHA-256 和物理范围，在独立批次会话中绑定已经验证的扫描。模型只获得当前批次允许的查页、网格提取和查询、草稿提交工具。每批继续由 Pi Agent Core 驱动，旧问答和旧会话的工具引用不随任务恢复。

相邻批次的 `task-context.ts` 从已接受主批草稿和同一扫描读取交界原文与格证据，在新会话绑定当前授权的页面、网格与已展示偏移。新草稿保留来源草稿摘要，恢复时验证该引用。零候选的边界页沿用已完成的文字覆盖，用户所请求的每个主批页仍按原规则校验。带有已核验边界材料的批次使用精简指令与完整提交规则，原工具仍可查阅格内文字、结构与图元。

`task-model.ts` 根据连续物理页、候选密度和批次预算确定主批次及相邻页补查。`task-store.ts` 管理写入租约、原子检查点及不可变汇总代次。`task-aggregate.ts` 用原稿位置统一片段和证据引用，依据已验证的显式关系汇总逻辑表，保留反证、冲突和出处。扫描、取证、完成语义编目及人工确认分别统计。Harness 新增通用模型请求和 Token 上限，应用负责分配任务与批次预算。详见[数据契约与验收](p0.7.3.3-inventory-tasks.md)。

## 后续演进

仅在实际需求出现时增加 `packages/skill-manager`、`packages/connector` 或 `packages/storage`。禁止预建空模块，保留已有符合约定的目录。

- Harness 负责任务生命周期、运行目录和通用结果契约校验。可复用的 Agent 状态、事件及工具执行能力通过适配层使用 Pi 提供的实现。
- 独立管理 Skill 和 Tool。Skill 负责工程语义与业务规则，Tool 负责可复现的文件或数据操作，结果以真实工具输出和产物为依据。
- 确定性 Python 工具要求 3.11 及以上版本。可读数据与可写运行产物分开管理。
