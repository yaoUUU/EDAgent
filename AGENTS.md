# EDAgent 协作约定

## 项目边界

- EDAgent 是面向工程电子档案的新项目。当前交付范围见 [开发路线图](docs/development-roadmap.md)。
- Template Agent 与后续的 Project Agent 分别运行和部署，共享 Harness 与必要的契约。
- `D:\CodeSoft\pi` 与 `D:\CodeSoft\EDAgent-Lab` 仅供只读参考。实验基准为 `exp-002.4`。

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
