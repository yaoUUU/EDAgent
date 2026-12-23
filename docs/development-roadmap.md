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

## 后续能力

优先验证 Template Agent 的端到端流程，从标准编号定位规范 PDF，解析并识别工程业务表格，再生成可编辑 Excel。之后根据可复现样本评估填写空间、打印效果及错误发现与修复。Project Agent 在其业务需求明确后作为独立应用建设。
