# EDAgent 协作约定

## 项目定位与开发优先级

EDAgent 当前开发表模板 Agent（Template Agent），它是工程电子档案系统中的独立领域智能体。所有后续开发优先服务于**表模板 Agent 自主制作工程表模板**。以下为长期业务目标，阶段交付范围见[开发路线图](docs/development-roadmap.md)。

1. 根据工程建设规范编号获取规范文件。
2. 解析 PDF、Word、Excel 等工程资料。
3. 自动识别工程业务表格。
4. 高保真制作可编辑的 Excel 表模板。
5. 优化模板填写空间和打印效果。
6. 自动校验并修复模板。
7. 识别模板中的业务字段。
8. 根据规范和填写说明辅助生成模板配置。
9. 支持模板维护、版本管理和发布。

已有工程领域能力优先从 EDAgent-Lab 的 `exp-002.4` 基准版本迁移。`D:\CodeSoft\pi` 与 `D:\CodeSoft\EDAgent-Lab` 仅供只读参考。

## 智能体与共享代码边界

- 当前阶段不开发项目 Agent（Project Agent）。未来它将作为独立领域智能体，负责实际工程项目中的资料填写、业务引导、第三方系统对接、审批流程辅助和归档等业务执行工作。
- 两个 Agent 共享自研 Harness 的基础代码和必要的契约，各自拥有独立的系统提示词、Skill、Tool、运行实例、工作空间和部署配置，分别运行和部署。
- 共享 Harness 不得包含具体表模板业务逻辑。表模板 Agent 的领域知识、系统提示词、Tool 和 Skill 应放在应用层或领域模块中。职责划分见[架构文档](docs/architecture.md)。

## 实现

- 使用 pnpm Workspace、ESM 和 TypeScript 严格模式。内部依赖声明为 `workspace:*`。
- Pi 依赖集中在 `packages/pi-adapter/`。只使用官方 npm 包和公开导出。更新时核对版本、公开 API 和最低 Node.js 要求，并同步锁文件。
- Harness 由项目维护，优先复用 Pi 已满足需求的状态、事件和工具执行能力。领域层和共享契约使用项目自己的类型。
- Skill 与 Tool 独立管理。确定性操作优先交给 Tool，工程语义判断由 Agent 与领域 Skill 协作完成。通过输入数据和可复用规则处理规范与表格差异。
- 基于真实工具返回值及可验证产物判断成功，如实保留失败信息。
- 源码与运行产物隔离。编译输出放在 `dist/`，后续任务材料、日志和生成文件放在 `.runtime/` 或显式配置的运行目录。密钥通过本地环境提供。

## 验证

- 在项目根目录运行 `pnpm build`、`pnpm typecheck` 和 `pnpm test`。
- 入口或依赖变更后执行 `pnpm dev`，检查报告和退出状态。变更依赖时同时执行 `pnpm install`。
