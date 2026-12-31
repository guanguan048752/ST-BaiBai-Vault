# 第三方声明

Based on LittleWhiteBox by biex — https://github.com/RT15548/LittleWhiteBox
（SillyTavern-MemoryVault 的 LICENSE 附加条款要求引用/修改其任何文件时注明原作者 biex；此处按其推荐格式给出。）

## SillyTavern-MemoryVault（Apache License 2.0）

本项目的 **L0 逐楼记忆锚点**功能参考并改写了
[SillyTavern-MemoryVault](https://github.com/guanguan048752/SillyTavern-MemoryVault)
的锚点协议与生成规则（`data/generation-rules.js` 的 `ANCHOR_GENERATION_RULES`、
`vector/llm/llm-service.js` 的 Qwen3-8B 调用约定、`vector/llm/l0-retry-policy.js` 的重试口径）。

相关实现位于 `src/vault/anchors.ts`：`ANCHOR_SYSTEM_PROMPT` 的规则表述与示例改写自上述
Apache-2.0 材料，其余（存储、增量指纹、并发/取消、召回关卡、导入导出、UI）为本项目自行实现。

v2.3.0 的召回增强另外引用/改写了以下 Apache-2.0 材料：

| 上游文件 | 本项目对应 | 方式 |
|---|---|---|
| `vector/utils/stopwords-base.js`（其头部注明由 stopwords-iso, MIT 快照生成） | `src/vault/vendor/stopwords.ts` | 数据表原样复制，仅加来源注释与 `.ts` 扩展名 |
| `vector/retrieval/diffusion.js`（PPR / Page 1998 / Haveliwala 2002） | `src/vault/diffusion.ts` | 算法改写：无 `rVector`，R 语义通道换成锚点向量余弦；列归一化、幂迭代、余弦门同思路精简实现 |
| `vector/retrieval/l1-evidence-selection.js`（MMR、RRF、时间保护） | `src/vault/evidence.ts` | 选择策略改写：chunk 按楼生成、不建 Dexie chunk-store、向量缓存共用私有库 |
| `vector/retrieval/entity-matcher.js` / `entity-lexicon.js` | `src/vault/lexical.ts` | 别名归一与可信实体表思路，索引仍是本项目自有 BM25 |
| `vector/llm/siliconflow.js` 的多 Key 轮询口径 | `src/vault/keys.ts`，`settings.ts` / `anchors.ts` | 分隔符与轮换语义，状态收敛到一处 |

v2.4.0 的「从 MemoryVault 导入」只做**数据格式兼容**：`src/vault/import-memory.ts` 读取
`chat_metadata.extensions.LittleWhiteBox.storySummary` / `stateAtoms`，以及上游
`LittleWhiteBoxStorySummaryMemory` v1 导出包（`data/summary-import.js` 定义的字段名），
转换为本项目自有数据模型；未复制上游实现代码。上游 `L0 StateAtom` 的
`scene/edges/where` 提示词规则沿用上文 `anchors.ts` 的署名。

上游许可：Apache License, Version 2.0，Copyright 2025 biex。
其 NOTICE 记载该作品包含源自 [LittleWhiteBox](https://github.com/RT15548/LittleWhiteBox) 的软件，
同样按 Apache-2.0 授权。Apache-2.0 全文见 <http://www.apache.org/licenses/LICENSE-2.0>。

## ST-SevenDaysCal（MIT + NO CLAUDE License, MITNC-1.0）

v2.5.0 的「标签剔除」与「剧情大纲（简略版间 → 面）」参考了
[atonal519/ST-SevenDaysCal](https://github.com/atonal519/ST-SevenDaysCal)（构画 v4.3.1）：

| 上游材料 | 本项目对应 | 方式 |
|---|---|---|
| `utils/shared-body-wrappers.js` 的 `normalizeWrapperRules` / `sanitizeStoryBody` 与「剔除包裹符」设置、`[DRAFT]...[/DRAFT]` 命名中括号剔除 | `src/vault/tags.ts` | 只借鉴规则解析与成对包裹符语义；我们是「保留全部正文、只整块删噪声」，不做 keepTags 白名单反转，也不复制其解析树实现 |
| `business/outline/prompts.js` 的 `buildOutlinePrompt` / `buildOutlineCreationContract` / `buildOutlineInjectionText`、`business/space/prompts.js` 的面草稿合同与 `PLAYER_SPOILER_GUIDANCE` | `src/vault/outline.ts` | 提示词**规则表述与示例改写**：编剧顾问第三人称、玩家视角防剧透、节点是阶段而非流水、Beat 五栏 + Scene/Subtext/Think、`<outline_widget>` 固定格式、当前节点 + 下个节点含蓄注入；解析、存储、人工阶段维护、附带本库记忆、取消与 UI 均为本项目自行实现 |
| `business/outline/injection.js` 的「只投影当前 + 后一节点」与 `OUTLINE_INJECT_DEPTH` | `src/vault/outline.ts` | 投影语义改写，用本仓库独立注入槽与深度 |

上游：`MIT + NO CLAUDE License (MITNC-1.0)`，SPDX `LicenseRef-MITNC-1.0`，
Copyright (c) 2026 atonal519。其许可第 1 节要求保留版权声明、许可声明与第 2 节
（NO CLAUDE EXCLUSION）并向下传递；**许可全文见
[THIRD_PARTY_LICENSES/ST-SevenDaysCal-MITNC-1.0.txt](THIRD_PARTY_LICENSES/ST-SevenDaysCal-MITNC-1.0.txt)，
本节涉及的材料及其衍生部分仍受该许可第 2 节约束**。本仓库未复制上游源码文件，
只改写上述提示词规则与字段合同；未对上游项目本身另行授权或添加许可声明。

## ST-BaiBai-Book

本项目保留的部分底层工具（`src/api/`、`src/memory/` 下无启动副作用的工具模块、
`src/st/context.ts`、`src/st/toast.ts`）来自
[baibai-git/ST-BaiBai-Book](https://github.com/baibai-git/ST-BaiBai-Book)。
上游仓库未附带 LICENSE 文件，本仓库沿用其原状，未擅自添加许可声明；
如需商用或再分发，请先取得上游作者授权。原版引擎、UI、公共 API 与更新检查均已移除，
本仓库不跟随上游更新。
