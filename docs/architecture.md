# EDAgent 架构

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

- 每个 Agent 提供独立的应用入口与部署单元。两个应用均可组合 Harness、适配层和共享契约，应用之间保持独立。
- Harness 负责项目需要的生命周期、运行目录和结果校验。可复用的 Agent 状态、事件及工具执行能力通过适配层使用 Pi 提供的实现。
- 独立管理 Skill 和 Tool。Skill 负责工程语义与业务规则，Tool 负责可复现的文件或数据操作，结果以真实工具输出和产物为依据。
- Python 3.12 用于后续确定性工具。引入首个工具时再确定进程边界、输入输出契约、超时和失败处理。可读数据与可写运行产物分开管理。
