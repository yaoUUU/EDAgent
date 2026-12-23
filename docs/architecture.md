# EDAgent 架构

## 项目定位与长期业务目标

EDAgent 当前开发的表模板 Agent（Template Agent）是工程电子档案系统中的独立领域智能体。所有后续开发和架构决策优先服务于**表模板 Agent 自主制作工程表模板**。下表描述长期目标，阶段交付范围见[开发路线图](development-roadmap.md)。

| 业务环节 | 表模板 Agent 的职责 |
| --- | --- |
| 获取与解析资料 | 根据工程建设规范编号获取规范文件，解析 PDF、Word、Excel 等工程资料。 |
| 识别与制作表格 | 自动识别工程业务表格，高保真制作可编辑的 Excel 表模板。 |
| 优化与校验模板 | 优化填写空间和打印效果，自动校验并修复模板。 |
| 辅助配置模板 | 识别模板中的业务字段，根据规范和填写说明辅助生成模板配置。 |
| 管理模板 | 支持模板维护、版本管理和发布。 |

已有工程领域能力优先从 EDAgent-Lab 的 `exp-002.4` 基准版本迁移，迁移时保持实验仓库只读。

## 领域智能体与共享 Harness

未来的项目 Agent（Project Agent）负责实际工程项目中的业务执行，包括资料填写、业务引导、第三方系统对接、审批流程辅助和归档。当前阶段不开发项目 Agent。

两个 Agent 共享自研 Harness 的基础代码和必要的契约。每个 Agent 都有独立的应用入口、系统提示词、Skill、Tool、运行实例、工作空间和部署配置，分别运行和部署。

表模板 Agent 的领域知识、系统提示词、Skill 和 Tool 由 `apps/template-agent` 或其领域模块组织。共享 Harness 不得包含具体表模板业务逻辑。例如，Harness 可以记录工具执行状态和传递校验结果，判断 Excel 模板的填写空间是否充足、如何修复打印布局则由表模板 Agent 及其领域 Skill 和 Tool 负责。

## 工作区依赖关系

```mermaid
graph TD
    Template["apps/template-agent"] --> Harness["packages/harness"]
    Template --> Adapter["packages/pi-adapter"]
    Harness --> Contracts["packages/contracts"]
    Adapter --> Contracts
    Adapter --> Core["@earendil-works/pi-agent-core"]
    Adapter --> AI["@earendil-works/pi-ai"]
    Core --> AI
```

应用入口负责组合依赖。初始化时，Harness 汇总 Node.js 版本、操作系统平台、CPU 架构和 Pi 加载状态。运行任务时，Template Agent 把 Pi Adapter 注入 Harness，Harness 通过项目自己的契约调用适配层。适配层为每次执行创建一个 Pi Agent，将模型输出和 Pi 消息事件转换为应用可用的文本与事件。

Pi 适配层使用官方 npm 包公开导出的 `Agent` 和 `createModels`，分别从 Core 的公开包元数据和 Pi AI 的 `PI_AI_VERSION` 读取版本。两包固定为 `1.11.0`。Core 声明依赖同版本 Pi AI，且两个包的 Node.js 下限均为 `22.19.0`。参阅 [Core README](https://github.com/earendil-works/pi/blob/v1.11.0/packages/agent/README.md)、[Core package.json](https://github.com/earendil-works/pi/blob/v1.11.0/packages/agent/package.json)、[Pi AI README](https://github.com/earendil-works/pi/blob/v1.11.0/packages/ai/README.md) 和 [Pi AI package.json](https://github.com/earendil-works/pi/blob/v1.11.0/packages/ai/package.json)。

应用与库使用 NodeNext ESM，工作区包的公开入口指向编译产物。独立类型检查直接解析工作区源码。P0.2 的运行状态和订阅者保存在 Harness 实例内，每次运行只携带系统提示词和当前用户消息，每个已接受的运行只发布一个终态事件。安装版本的 API 与事件映射见 [P0.2 运行时](p0.2-runtime.md)。

## 后续演进

- Harness 负责任务生命周期、运行目录和通用结果契约校验。可复用的 Agent 状态、事件及工具执行能力通过适配层使用 Pi 提供的实现。
- 独立管理 Skill 和 Tool。Skill 负责工程语义与业务规则，Tool 负责可复现的文件或数据操作，结果以真实工具输出和产物为依据。
- Python 3.12 用于后续确定性工具。引入首个工具时再确定进程边界、输入输出契约、超时和失败处理。可读数据与可写运行产物分开管理。
