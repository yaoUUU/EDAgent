# EDAgent

EDAgent（Engineering Documents Agent）是整个工程资料智能体项目的名称。项目采用 Monorepo 架构，用 pnpm Workspace 管理独立应用和共享基础包。EDAgent 本身不作为上级调度 Agent 运行。

当前只开发 **EDAgent Template Agent（工程表模板智能体）**。应用名为 `Template Agent`，ID 为 `template-agent`，包名为 `@edagent/template-agent`。终端演示显示两行名称。

```text
EDAgent · Template Agent
工程表模板智能体
```

Template Agent 现有 13 个工具和 2 项授权 Skill。[P0.7.3.3 全量规范编目](docs/p0.7.3.3-inventory-tasks.md) 支持整份 PDF 或连续物理页范围的批次规划、执行、断点恢复和编目汇总。批次复用 [P0.7.3.2 Schema V3 草稿](docs/p0.7.3.2-inventory.md) 和现有 [扫描查页](docs/p0.7.1-pdf-scan.md)、[网格提取](docs/p0.7.2-pdf-grid.md) 工具。每批独立通过 Pi Agent Core 判断语义。任务级汇总保留原稿证据、跨批次正反建议、未归属候选和复核事项。

用 `/skills` 查看清单，用 `/skills engineering-form-inventory` 查看版本、摘要和依赖工具。支持工具调用的模型可以响应“请对第一份 PDF 的物理第 1 页做工程表格编目并保存草稿”。提交时明确文件、物理页和保存意图。每份草稿最多 6 页、8 个归属片段。用 `pnpm test:inventory` 在本地跑通合成 PDF 的完整流程。普通 Mock CLI 只返回固定问候。

例如“对第一份 PDF 的物理页 1、2 做工程表格编目并保存局部草稿，逐一核对候选，记录跨页关系和分类、制模依据”。默认每轮 8 次工具调用，多片段可在同一会话分轮取证。用 `pnpm test:inventory:reference` 离线核验 Lab 原稿。显式执行 `pnpm test:live:inventory:reference` 会将选页证据发送到配置的模型服务，并可能收费。验收范围与已知失败见[阶段记录](docs/p0.7.3.2-inventory.md)。

全量编目使用现有 CLI。将 PDF 放入当前工作空间的 `input/` 目录后，执行 `pnpm start`。命令中的页码是从 1 开始的物理页，起止页均包含。省略 `--pages` 即请求全篇。在线 Provider 会收到每批查阅的取证结果，并可能计费。

```text
/inventory start 工程规范.pdf
/inventory start 工程规范.pdf --pages 47-48 --batch-pages 1
/inventory status <任务ID>
/inventory resume <任务ID>
/inventory resume <任务ID> --batch batch-2 --tokens 180000
/inventory show <任务ID>
/inventory reviews <任务ID>
```

执行中可用 `/cancel` 保存进度并取消活动批次。任务和汇总位于工作空间 `inventory-tasks/`。`completed` 表示请求范围的机器编目完成，人工复核项可继续待处理。任务专项离线测试为 `pnpm test:inventory:task`，201 页原稿离线验证为 `pnpm test:inventory:task:reference`。普通 CLI Mock 用于接口演示，专项验收使用可读取真实取证工具结果的确定性 Mock。

后续批次可复用已核验的边界页引文与网格引用。需要新的原文、单元格或图元时，Agent 仍可通过原工具补查。

查页支持统计、文字、候选网格或两者。“下一页”和“上一页”沿用最近明确的模式，从新页开头读取。多页查询由模型规划，每次调用均检查用户限定的内容。单页的[读取范围和分页规则](docs/p0.7.1-pdf-scan.md#查页范围和续读)适用于模型主动查页和应用补读。

例如，扫描后依次问“提取第 23 页第一个表格的单元格结构”“这张表有多少个单元格？有哪些合并区域？”“前 10 个单元格的文字是什么？”“继续看后面的 10 个”。提取工具 `extract_pdf_grid` 创建独立产物，`get_pdf_grid` 按需返回摘要、结构、文字或证据。结构检查标为 `needs_review` 时请回看原稿。原文和原稿证据明文留在本地，查询选中的内容会进入模型请求。

将允许处理的普通文件放进 `workspace/input/`，也可用 `EDAGENT_WORKSPACE_DIR` 指定独立工作空间。用 `/tools` 查看工具，任务写入 `workspace/tasks/`，解析产物和编目草稿分目录写入 `workspace/artifacts/`。模型能看到文件名、元数据和检查或扫描摘要。查页时，模型可以收到所选范围的结果。使用外部模型前请确认有权发送相应内容和成功问答历史。`/reset` 撤销引用，本地文件保留。

## 编目评估与待制模清单

[P0.7.4 编目评估](docs/p0.7.4-inventory-benchmark.md)提供独立离线评估入口和两份已封存的历史参考集。评估结果包括逐表对照、未决和失败项、原稿证据校验、运行用量及待制模清单。

用 `pnpm inventory:benchmark --help` 查看如何评分已有任务结果或局部草稿。用 `pnpm test:inventory:benchmark` 运行评估专项测试。按阶段文档显式执行 `pnpm inventory:benchmark:live` 可复现固定抽样。此命令会向配置的百炼服务发送原稿取证内容并可能计费。

## 生成可编辑 Excel 模板

[P0.8.1](docs/p0.8.1-excel-generation.md) 支持选择一张已人工准入的逻辑表，核验其原稿、编目版本和网格证据后生成 Excel。将 `EDAGENT_TEMPLATE_ADMISSION` 指向本地绑定配置，并运行 `pnpm start:mock` 使用离线命令。

```text
/template list
/template source <逻辑表ID>
/template generate <逻辑表ID> [--plan 方案JSON路径]
/template show <运行ID>
/template structure <运行ID>
```

每次运行在工作空间的 `template-runs/<运行ID>/` 下保存 Excel、结构模型、原稿对照及自动校验报告。用 `pnpm test:template` 运行离线专项测试。配置模型的会话也可按需加载 `engineering-template-reconstruction`，读取指定表的证据并提出结构方案。

## 环境要求

| 工具 | 要求 |
| --- | --- |
| Node.js | `>=22.19.0`，与所选 Pi npm 包一致 |
| pnpm | `12.4.2`，由根 `package.json` 锁定 |
| Git | 用于版本管理 |
| Python | CPython 3.11+。PDF 打开和扫描需要 pdfplumber 0.11.9，Excel 写出和回读需要 openpyxl 3.1.5。缺少 Python 仍可列文件、读元数据和创建待处理任务 |

在仓库根目录运行 `pnpm install`。仅在没有 `.venv` 时运行 `py -3 -m venv --without-pip .venv`（Windows）或 `python3 -m venv --without-pip .venv`（Linux）。然后运行 `pnpm python:setup`，它会验证项目虚拟环境，按需补装 pip，再联网安装解析依赖。已有 P0.6 环境可直接执行 setup。检查及运行可用 `EDAGENT_PYTHON_EXECUTABLE` 指定其他解释器，setup 只安装到本仓库的 `.venv`。

离线用 `pnpm demo:pdf` 创建两份无敏感信息的样本并查看实际产物。独立的 `pnpm test:live:pdf` 用临时合成样本进行四轮 DeepSeek 验收，可能收费。原有 `pnpm test:live:tools` 和 `pnpm test:live:python` 仍可单独执行。

## 多轮对话

在仓库根目录运行 `pnpm start:mock` 进入离线 CLI。等待每次出现 `你 >` 后输入中文问题或命令。Mock 返回固定演示文本。通过 `/help` 查看命令，`/status`、`/history` 和 `/usage` 分别查看状态、历史和统计。运行中用 `/cancel` 或 Ctrl+C 取消，`/reset` 清空会话，`/exit` 退出。

`pnpm start` 读取根目录 .env 和系统环境变量，未指定 Provider 时使用 Mock。示例文件选择 DeepSeek，发送对话可能收费。在线多轮测试 `pnpm test:live:session` 会向 DeepSeek 发送两次请求，需手动执行。详见[会话、预算与验收](docs/p0.4-session-cli.md)。

## 切换到阿里云百炼 Qwen4-Max

在项目根目录的本地 `.env` 中设置以下配置，将占位文本替换为自己的百炼 API Key。

```dotenv
EDAGENT_PROVIDER=bailian
EDAGENT_MODEL=qwen4-max
DASHSCOPE_API_KEY=填写你自己的百炼密钥
```

默认使用北京地域的 OpenAI 兼容接入地址。使用其他地域或业务空间地址时，设置与密钥配套的 `DASHSCOPE_BASE_URL`，填写以 `/v1` 结尾的 HTTPS Base URL。已有系统环境变量优先于 `.env`。详细地址见[百炼接入地址总览](https://help.aliyun.com/zh/model-studio/base-url)。

`pnpm start` 启动后显示 `Provider: 阿里云百炼` 和 `Model: qwen4-max`。默认关闭思考模式，设 `EDAGENT_BAILIAN_THINKING=true` 后重新启动即可开启，设为 `false` 可关闭。这项设置仅用于百炼。`pnpm test:live:inventory` 和 `pnpm test:live:inventory:reference` 共用 CLI 的模型配置，包括思考模式和模型超时。在线测试需要显式执行，会向所选服务发送证据并可能收费。未指定 Provider 时，两个在线编目入口默认使用 DeepSeek。

切回 DeepSeek 时，设置 `EDAGENT_PROVIDER=deepseek`、`EDAGENT_MODEL=deepseek-flash`，并在本地提供 `DEEPSEEK_API_KEY`。切换后重新启动 CLI。

## DeepSeek 单次问答

在根目录参照 [.env.example](.env.example) 创建本地 `.env`，填写 `DEEPSEEK_API_KEY`，或设置同名系统环境变量。已有环境变量优先。请勿提交或打印密钥。

- `pnpm dev` 强制使用 Mock，不加载根目录 `.env`。`pnpm demo:live` 和 `pnpm test:live` 强制使用 DeepSeek，分别演示和测试一次短问答，每条命令都可能产生费用。显式模式优先于 `EDAGENT_PROVIDER`。
- 默认模型为 `deepseek-flash`。选择 DeepSeek 时可设置 `EDAGENT_MODEL=deepseek-v4-pro`。当 `EDAGENT_PROVIDER=bailian` 时，固定使用 DeepSeek 的入口采用 `deepseek-flash`，百炼的模型 ID 只用于百炼调用。请求超时由 `EDAGENT_TIMEOUT_MS` 控制，默认 120000 毫秒。
- 真实演示逐段显示回答，并报告运行 ID、耗时、首个可见文本延迟和 Token 统计。输入包含缓存部分，未知显示 `N/A`。按 Ctrl+C 可取消。配置或请求失败以非零状态退出，不回退 Mock。详见 [DeepSeek 接入与验收](docs/p0.3-deepseek.md)。

## 离线验收

在仓库根目录执行以下命令。演示和测试无需 API 密钥或模型网络请求。

```sh
pnpm build
pnpm typecheck
pnpm test
pnpm python:check
pnpm test:python
pnpm test:pdf
pnpm test:grid
pnpm test:skills
pnpm test:inventory
pnpm dev
```

- `build` 按 TypeScript 项目引用顺序编译到各包的 `dist/`。
- `typecheck` 对应用、共享包、测试和辅助代码执行严格类型检查，无需先构建。
- `test` 编译 TypeScript 测试到 `tests/dist/`，用 `node:test` 运行初始化、运行时及模拟 DeepSeek 和百炼请求的离线测试。在线测试单独存放。
- `test:pdf` 使用离线夹具、真实解析器和 Pi 循环。另用 `pnpm test:pdf:reference` 在具备只读 Lab 样本和 Git 标签的环境中核对两份规范。上述测试均不自动安装依赖。
- `test:grid` 用合成 PDF 验证网格提取、查询、授权与 Pi。另用 `pnpm test:grid:reference` 在有 Lab 的环境中检查七个候选，保留 `.runtime/grid-reference-*/comparison.json` 和产物。单独执行 `pnpm test:live:grid` 会调用 DeepSeek，使用临时合成 PDF，可能收费。
- `test:skills` 验证受信加载、隔离和 CLI。`test:inventory` 验证真实 Pi、离线 Mock、实际 PDF 工具与草稿。另用 `pnpm test:inventory:reference` 只读使用 Lab 的真实 PDF，在 `.runtime/inventory-reference-*/` 保留本地报告。单独执行 `pnpm test:live:inventory` 将临时合成样本的查询结果发给配置的模型服务，可能收费。
- `dev` 输出初始化 JSON 和一次 Mock 演示。确认 `project` 为 `EDAgent`、`pi.loaded` 为 `true`、两项 Pi 版本均为 `1.11.0`。随后应依次看到 `run.started`、`message.started`、两条 `message.delta`、`message.completed` 和 `run.completed`，最终文本为 `Hello from the Mock model.`，退出码为 `0`。

直接执行 `node apps/template-agent/dist/index.js` 可以单独获取 P0.1 的初始化 JSON。生命周期、事件和模型接入说明见 [P0.2 运行时](docs/p0.2-runtime.md)。

## 工作区

未来的 EDAgent Project Agent（工程项目智能体）暂不创建或开发。两个应用仅共享基础代码，禁止相互直接依赖或要求对方运行。各自拥有独立的启动入口、Agent 实例、模型配置、系统提示词、会话和上下文、Skill 清单、Tool 注册清单、文件工作空间、权限配置、运行状态、HTTP 服务及 Docker 部署配置。业务身份由应用入口注入。按需增加共享包，不创建空模块。

| 路径 | 职责 |
| --- | --- |
| `apps/template-agent/` | 启动及实例组装、模型配置、系统提示词与 CLI。专属 Skill、Tool 注册、表模板业务逻辑和后续 HTTP API 归应用层 |
| `packages/harness/` | 可复用的运行控制代码包，管理工具注册与执行、内存会话、上下文、生命周期、事件、取消、超时及统计，不包含应用身份或领域逻辑 |
| `packages/pi-adapter/` | 管理 Pi npm 依赖，适配 Pi Agent 及模型流，提供独立 Mock |
| `packages/contracts/` | 定义项目自己的初始化、会话、运行结果及事件契约 |
| `packages/python-runner/` | 运行预注册脚本，校验 JSON 协议，管理子进程退出及管道 |
| `tests/` | 使用严格 TypeScript 和 Node.js 内置测试运行器验证初始化、Pi 循环及模型协议 |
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
