# EDAgent

EDAgent（Engineering Documents Agent）面向工程电子档案。当前里程碑 P0.2 通过共享 Harness 和 Pi 适配层运行一次 Template Agent 任务，并用离线 Mock 模型验证真实 Pi Agent Loop、流式事件、错误和取消。

## 环境要求

| 工具 | 要求 |
| --- | --- |
| Node.js | `>=22.19.0`，与所选 Pi npm 包一致 |
| pnpm | `12.4.2`，由根 `package.json` 锁定 |
| Git | 用于版本管理 |
| Python | 后续工具开发使用 3.12，P0.2 的命令只需 Node.js 和 pnpm |

## DeepSeek 单次问答

在根目录的 `.env` 中填写 `DEEPSEEK_API_KEY`，或设置同名环境变量。运行 `pnpm demo:live` 会向 DeepSeek 发送一次关于检验批质量验收记录用途的固定提问，可能产生费用。

终端逐段显示 `deepseek-flash` 的回答，随后显示本次运行耗时和模型返回的输入、输出 Token 数。输入包含缓存部分，缺少用量时显示 `N/A`。按 Ctrl+C 可取消请求。缺少密钥或调用失败时命令以非零状态退出。

## 离线验收

在仓库根目录执行以下命令。演示和测试无需 API 密钥或模型网络请求。

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm dev
```

- `build` 按 TypeScript 项目引用顺序编译到各包的 `dist/`。
- `typecheck` 从源码执行严格类型检查，无需先构建。
- `test` 构建后运行 P0.1 初始化测试和 P0.2 运行时集成测试。
- `dev` 输出初始化 JSON 和一次 Mock 演示。确认 `project` 为 `EDAgent`、`pi.loaded` 为 `true`、两项 Pi 版本均为 `1.11.0`。随后应依次看到 `run.started`、`message.started`、两条 `message.delta`、`message.completed` 和 `run.completed`，最终文本为 `Hello from the Mock model.`，退出码为 `0`。

直接执行 `node apps/template-agent/dist/index.js` 可以单独获取 P0.1 的初始化 JSON。生命周期、事件和模型接入说明见 [P0.2 运行时](docs/p0.2-runtime.md)。

## 工作区

| 路径 | 职责 |
| --- | --- |
| `apps/template-agent/` | 表模板 Agent 应用入口，组合依赖、打印初始化报告并运行 Mock 演示 |
| `packages/harness/` | 共享初始化和 Runtime，管理运行状态、单实例并发、取消和事件分发 |
| `packages/pi-adapter/` | 管理 Pi npm 依赖，适配 Pi Agent 及模型流，提供独立 Mock |
| `packages/contracts/` | 定义项目自己的初始化、运行结果及事件契约 |
| `tests/` | 使用 Node.js 内置测试运行器验证初始化和真实 Pi 循环 |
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
