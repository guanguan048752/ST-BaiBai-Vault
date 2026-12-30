# 第三方声明

## SillyTavern-MemoryVault（Apache License 2.0）

本项目的 **L0 逐楼记忆锚点**功能参考并改写了
[SillyTavern-MemoryVault](https://github.com/guanguan048752/SillyTavern-MemoryVault)
的锚点协议与生成规则（`data/generation-rules.js` 的 `ANCHOR_GENERATION_RULES`、
`vector/llm/llm-service.js` 的 Qwen3-8B 调用约定、`vector/llm/l0-retry-policy.js` 的重试口径）。

相关实现位于 `src/vault/anchors.ts`：`ANCHOR_SYSTEM_PROMPT` 的规则表述与示例改写自上述
Apache-2.0 材料，其余（存储、增量指纹、并发/取消、召回关卡、导入导出、UI）为本项目自行实现。

上游许可：Apache License, Version 2.0，Copyright 2025 biex。
其 NOTICE 记载该作品包含源自 [LittleWhiteBox](https://github.com/RT15548/LittleWhiteBox) 的软件，
同样按 Apache-2.0 授权。Apache-2.0 全文见 <http://www.apache.org/licenses/LICENSE-2.0>。

## ST-BaiBai-Book

本项目保留的部分底层工具（`src/api/`、`src/memory/` 下无启动副作用的工具模块、
`src/st/context.ts`、`src/st/toast.ts`）来自
[baibai-git/ST-BaiBai-Book](https://github.com/baibai-git/ST-BaiBai-Book)。
上游仓库未附带 LICENSE 文件，本仓库沿用其原状，未擅自添加许可声明；
如需商用或再分发，请先取得上游作者授权。原版引擎、UI、公共 API 与更新检查均已移除，
本仓库不跟随上游更新。
