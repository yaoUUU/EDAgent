# EDAgent

EDAgent（Engineering Documents Agent）面向工程电子档案。当前里程碑 P0.1 建立 Template Agent 的 TypeScript 工作区、共享 Harness 的启动入口和 Pi 适配层。启动程序输出本机 Node.js 环境和实际加载的 Pi 版本。

## 环境要求

| 工具 | 要求 |
| --- | --- |
| Node.js | `>=22.19.0`，与所选 Pi npm 包一致 |
| pnpm | `12.4.2`，由根 `package.json` 锁定 |
| Git | 用于版本管理 |
| Python | 后续工具开发使用 3.12，P0.1 的命令只需 Node.js 和 pnpm |

## 本地验收

在仓库根目录执行以下命令。P0.1 无需 API 密钥或环境变量。

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm dev
```

- `build` 按 TypeScript 项目引用顺序编译到各包的 `dist/`。
- `typecheck` 从源码执行严格类型检查，无需先构建。
- `test` 构建后验证 Pi 公开导出、实际版本和 Template Agent 入口的运行报告。
- `dev` 构建并运行一次初始化程序。确认输出中的 `project` 为 `EDAgent`，`runtime` 包含 Node.js 版本、平台和架构，`pi.loaded` 为 `true`，两个 Pi 版本为 `1.11.0`。初始化成功后进程以状态码 `0` 退出。

初始化报告表示依赖和应用入口可加载。表模板生成和模型调用属于后续阶段。

## 工作区

| 路径 | 职责 |
| --- | --- |
| `apps/template-agent/` | 表模板 Agent 应用入口，组合 Harness 与 Pi 适配层并输出报告 |
| `packages/harness/` | 项目自研的共享启动逻辑，收集运行环境和依赖检查结果 |
| `packages/pi-adapter/` | 管理 Pi npm 依赖，通过公开接口检查实际加载状态 |
| `packages/contracts/` | 定义初始化报告和依赖状态类型 |
| `tests/` | 使用 Node.js 内置测试运行器做依赖和启动验证 |
| `docs/` | [架构](docs/architecture.md)与[开发路线图](docs/development-roadmap.md) |

锁文件 `pnpm-lock.yaml` 记录解析后的依赖树，可用 `pnpm install --frozen-lockfile` 验证。构建输出进入 `dist/`，后续本地运行产物可放入已忽略的 `.runtime/`。

## P0.1 验收记录

本次在 Windows x64 上使用 Node.js `24.21.0`、pnpm `12.4.2` 和 Git `2.55.0.windows.5` 验收。终端的 `python` 指向 Microsoft Store 别名。通过 Windows 注册表定位并运行了 Python `3.14.6`，未发现目标版本 Python 3.12。

| 命令 | 实际结果 |
| --- | --- |
| `pnpm install` | 退出码 `0`，5 个 workspace 项目全部安装完成 |
| `pnpm build` | 退出码 `0` |
| `pnpm typecheck` | 退出码 `0` |
| `pnpm test` | 退出码 `0`，2 项通过，0 项失败 |
| `pnpm dev` | 退出码 `0`，输出 `EDAgent`、`v24.21.0 / win32 / x64`、`pi.loaded: true` 和两项 Pi 版本 `1.11.0` |
| `pnpm install --frozen-lockfile` | 退出码 `0`，锁文件可用 |

首次解析时 AWS SDK 的一项传递依赖出现注册表版本查询不一致，重试后成功解析。pnpm 要求为 `protobufjs` 的安装后脚本声明执行策略，工作区显式跳过该版本提示脚本。安装过程中还收到间接依赖 `node-domexception@1.0.0` 的弃用警告。
