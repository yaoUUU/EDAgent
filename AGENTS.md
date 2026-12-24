# EDAgent 协作约定

## 项目定位与开发优先级

EDAgent（Engineering Documents Agent）是整个工程资料智能体项目的名称。采用 pnpm Workspace 管理 Monorepo 内的独立应用和共享基础包。EDAgent 本身不作为上级调度 Agent 运行。

当前只开发 EDAgent Template Agent（工程表模板智能体）。应用名为 `Template Agent`，ID 为 `template-agent`，包名为 `@edagent/template-agent`。终端分两行显示 `EDAgent · Template Agent` 和 `工程表模板智能体`。所有后续开发优先服务于**表模板 Agent 自主制作工程表模板**。以下为长期业务目标，阶段交付范围见[开发路线图](docs/development-roadmap.md)。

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

- `apps/template-agent/` 负责启动、实例组装、模型配置、专属系统提示词和 Skill、Tool 注册、表模板业务逻辑及 CLI。后续 HTTP API 也归该应用。业务身份由应用入口注入。
- EDAgent Project Agent（工程项目智能体）未来负责实际工程的资料填写、业务引导、第三方系统对接、审批流程辅助及归档。当前不创建或开发该应用，规划位置只在[架构文档](docs/architecture.md)中说明。
- 两个应用不得彼此直接依赖或要求对方运行。各自独立拥有启动入口、Agent 实例、模型配置、系统提示词、会话及上下文、Skill 清单、Tool 注册清单、文件工作空间、权限配置、运行状态、HTTP 服务和 Docker 部署配置。
- `packages/harness/` 是共享运行控制代码包，禁止硬编码应用身份或包含工程业务逻辑。`packages/pi-adapter/` 适配 Pi Agent Core 和 Pi AI，`packages/contracts/` 定义公共接口与类型。按实际需求提取共享包，禁止预建空模块或无故重构合规目录。

## 实现

- 使用 pnpm Workspace、ESM 和 TypeScript 严格模式。内部依赖声明为 `workspace:*`。
- Node.js 应用、共享包、自动化测试及辅助代码统一使用 TypeScript，不得关闭类型检查。必要的第三方工具配置可使用 JavaScript，需说明原因。后续工程文档处理可用 Python，Windows 自动化、Excel COM 和打印渲染可用 PowerShell。
- Pi 依赖集中在 `packages/pi-adapter/`。只使用官方 npm 包和公开导出。更新时核对版本、公开 API 和最低 Node.js 要求，并同步锁文件。
- Harness 由项目维护，优先复用 Pi 已满足需求的状态、事件和工具执行能力。领域层和共享契约使用项目自己的类型。
- Skill 与 Tool 独立管理。确定性操作优先交给 Tool，工程语义判断由 Agent 与领域 Skill 协作完成。通过输入数据和可复用规则处理规范与表格差异。
- 基于真实工具返回值及可验证产物判断成功，如实保留失败信息。
- 源码与运行产物隔离。编译输出放在 `dist/`，后续任务材料、日志和生成文件放在 `.runtime/` 或显式配置的运行目录。密钥通过本地环境提供。
- 领域能力须可迁移、可测试、可复用，避免为每张表格堆叠特殊判断。

## 运行时与模型

- 每个任务有唯一 `runId` 且只发布一个终态，终态之后禁止继续发布该任务事件。隔离不同任务和实例，取消和超时须中止底层执行，及时清理定时器、监听器和外部资源。
- 模型通过统一接口注入，Harness 不绑定厂商。API Key 只从安全的本地配置读取，禁止提交、打印或写入事件、结果和统计。不得公开原始服务端错误正文或请求头。
- 明确区分 Mock 和真实调用。普通测试和 `pnpm dev` 必须离线，真实调用失败禁止回退 Mock。执行失败必须如实报告，未经验证不得标记为验收通过。

- 每个内存 Session 独占 Runtime，按完整成功问答提交历史。历史按角色传递，系统提示词和当前输入各注入一次。重置或退出须先中止并等待活动请求。CLI 命令在应用层处理。
- 多轮测试核对 Pi Provider 实际收到的消息，覆盖预算裁剪、失败恢复、统计覆盖范围和会话隔离。

## 验证

- 在项目根目录运行 `pnpm build`、`pnpm typecheck` 和 `pnpm test`。
- 入口或依赖变更后执行 `pnpm dev`，检查报告和退出状态。变更依赖时同时执行 `pnpm install`。
- 使用 `pnpm start:mock` 离线验证多轮 CLI。按配置运行的 `pnpm start`、真实演示 `pnpm demo:live` 和在线测试 `pnpm test:live`、`pnpm test:live:session` 可能收费，须显式执行。
