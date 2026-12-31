/**
 * Vault 模式的设置：沿用柏宝书「设置进 extension_settings 并跨设备同步」的底层约定，
 * 但用独立 key（baibai_book_vault），不改动原版 apiSettings 的任何字段，
 * 因此原引擎的设置页、hydrate 时序、迁移逻辑完全不受影响。
 */
import { getContext } from '@/st/context';
import { reactive, watch } from 'vue';
import { pickApiKey } from './keys';

export const VAULT_SETTINGS_KEY = 'baibai_book_vault';

export interface VaultEndpoint {
  url: string;
  key: string;
  model: string;
  timeoutSec: number;
}

export interface VaultSettings {
  /** 事件卡引擎总开关；开启后原版逐楼自动摘要停止，注入/召回改由 Vault 接管 */
  enabled: boolean;
  /** 总结请求：跟随主 API / 独立 OpenAI 兼容端点（与柏宝书副 API 渠道同构） */
  request: {
    followMain: boolean;
    url: string;
    key: string;
    model: string;
    maxTokens: number;
    temperature: number;
    retries: number;
  };
  /** 批次：一次最多总结多少楼 / 多少字 / 末尾延迟几楼不总结 */
  batch: { maxFloors: number; maxChars: number; delayFloors: number };
  /** 常态记忆注入 */
  injection: {
    enabled: boolean;
    depth: number;
    maxRecentEvents: number;
    includeCharacters: boolean;
    includeKeywords: boolean;
    includeRelations: boolean;
    includeArcs: boolean;
    includeWorld: boolean;
    wrapperHead: string;
    wrapperTail: string;
  };
  /** 多关卡召回。两个端点默认硅基流动的免费模型（bge-m3 / bge-reranker-v2-m3） */
  recall: {
    enabled: boolean;
    /** 关掉向量关时全流程零外部调用，只跑本地词法/实体/时间关卡 */
    useVector: boolean;
    embedding: VaultEndpoint;
    rerank: VaultEndpoint;
    /** 各关卡开关，便于逐关排查 */
    gates: { lexical: boolean; dense: boolean; rerank: boolean; entity: boolean; causal: boolean; budget: boolean };
    lexicalTopK: number;
    /** 查询词上限：最近窗口二元切分可能有七八百词，按实体优先 + 词频截断 */
    queryTermsMax: number;
    /** 一键补齐向量时单次最多算多少文档（防误点一次发几百个请求） */
    vectorMaxDocs: number;
    denseTopK: number;
    denseThreshold: number;
    rerankThreshold: number;
    finalCount: number;
    /** 注入文本预算（字符），超出按得分截断 */
    budgetChars: number;
    /** 最近多少楼算「窗口内」，只召回窗口外的旧记忆 */
    recentWindow: number;
    /** 未总结楼层少于此值时跳过召回 */
    minFloors: number;
    /** 结果缓存：同一轮重生成/翻页直接复用，省调用 */
    cache: boolean;
    /** 原文证据层：窗口外原文按楼切块，词法/向量双路 + MMR 去冗余后附进召回 */
    evidence: {
      enabled: boolean;
      maxChunks: number;
      chunkChars: number;
      budgetChars: number;
      minSimilarity: number;
      lambda: number;
      /** 先按词法粗排，只对这么多候选算向量，避免首次开向量关时一次发几百个请求 */
      maxCandidates: number;
    };
  };
  /** L0 逐楼锚点：免费的 Qwen3-8B 场景卡，补事件卡召回粒度的不足 */
  anchors: {
    enabled: boolean;
    /** 批量总结完成后自动补齐本批楼层的锚点（无 key 时安静跳过） */
    autoAfterSummary: boolean;
    /** 召回时把逐楼场景卡作为额外候选 */
    includeInRecall: boolean;
    /** 锚点也跑向量关（默认关：词法 + 实体/行为扩散已够，且省调用） */
    useVector: boolean;
    /** PPR 图扩散：从锚点关命中的场景沿实体/行为/地点/楼层关系多跳传播，需先开锚点向量 */
    diffusion: boolean;
    api: VaultEndpoint;
    /** 并发请求数（多 key 或免费额度够用时可调高） */
    concurrency: number;
    /** 一次最多提取多少楼，避免一次点下去发几百个请求 */
    maxFloorsPerRun: number;
    lexicalTopK: number;
    finalCount: number;
    budgetChars: number;
  };
  /** 提示词可编辑：协议主体在 prompt.ts，这里允许覆盖写作风格与附加要求 */
  prompts: { style: string; extra: string };
  /** 标签剔除：额外要整块删掉的包裹符，作用于所有发给模型的正文 */
  filters: { excludeTags: string };
  /** 剧情大纲（简略版「间→面」）：人工维护当前阶段，把当前+后一阶段注入正文模型 */
  outline: {
    /** 是否把当前阶段 + 后一阶段附带给正文模型 */
    inject: boolean;
    /** 生成大纲时附带多少字本库记忆 */
    memoryMaxChars: number;
    /** 生成大纲时附带最近多少楼去标签正文 */
    recentFloors: number;
  };
  ui: {
    showTopBar: boolean;
    showQuickReply: boolean;
    showMenu: boolean;
    /** 自动隐藏「已总结且不在最近窗口」的原文（走 ST 原生 /hide，可随时恢复） */
    hideSummarized: boolean;
    /** 最近多少楼始终保留可见，不参与隐藏 */
    keepVisible: number;
  };
}

function defaults(): VaultSettings {
  return {
    enabled: true,
    request: { followMain: true, url: 'https://api.siliconflow.cn/v1', key: '', model: '', maxTokens: 8192, temperature: 0.3, retries: 1 },
    batch: { maxFloors: 100, maxChars: 60000, delayFloors: 0 },
    injection: {
      enabled: true,
      depth: 2,
      maxRecentEvents: 12,
      includeCharacters: true,
      includeKeywords: true,
      includeRelations: true,
      includeArcs: true,
      includeWorld: true,
      wrapperHead: '以下是脑海里的记忆：剧情中已确立的事实与关系发展，优先于初始设定中的旧状态。',
      wrapperTail: '请内化这些记忆，自然地记住它们，并结合当前剧情理解事件距今多久。',
    },
    recall: {
      enabled: true,
      useVector: false,
      embedding: { url: 'https://api.siliconflow.cn/v1', key: '', model: 'BAAI/bge-m3', timeoutSec: 20 },
      rerank: { url: 'https://api.siliconflow.cn/v1', key: '', model: 'BAAI/bge-reranker-v2-m3', timeoutSec: 20 },
      gates: { lexical: true, dense: true, rerank: true, entity: true, causal: true, budget: true },
      lexicalTopK: 40,
      queryTermsMax: 120,
      vectorMaxDocs: 600,
      denseTopK: 24,
      denseThreshold: 0.35,
      rerankThreshold: 0.2,
      finalCount: 8,
      budgetChars: 6000,
      recentWindow: 12,
      minFloors: 4,
      cache: true,
      evidence: { enabled: true, maxChunks: 3, chunkChars: 600, budgetChars: 2200, minSimilarity: 0.45, lambda: 0.85, maxCandidates: 96 },
    },
    anchors: {
      enabled: true,
      autoAfterSummary: true,
      includeInRecall: true,
      useVector: false,
      diffusion: true,
      api: { url: 'https://api.siliconflow.cn/v1', key: '', model: 'Qwen/Qwen3-8B', timeoutSec: 40 },
      concurrency: 3,
      maxFloorsPerRun: 60,
      lexicalTopK: 30,
      finalCount: 4,
      budgetChars: 1800,
    },
    prompts: { style: '', extra: '' },
    filters: { excludeTags: 'reasoning,outline_widget,status_bar,summary_widget' },
    outline: { inject: true, memoryMaxChars: 14000, recentFloors: 8 },
    ui: { showTopBar: true, showQuickReply: false, showMenu: true, hideSummarized: true, keepVisible: 6 },
  };
}

/** 与服务端回灌值合并：逐层补默认值，坏类型一律回落，避免旧包/手改把设置污染成 undefined。 */
function normalize(raw: unknown): VaultSettings {
  const d = defaults();
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  const s = (x: unknown, fallback: string) => (typeof x === 'string' ? x : fallback);
  const n = (x: unknown, fallback: number) => (typeof x === 'number' && Number.isFinite(x) ? x : fallback);
  const b = (x: unknown, fallback: boolean) => (typeof x === 'boolean' ? x : fallback);
  return {
    enabled: b(o.enabled, d.enabled),
    request: {
      followMain: b(o.request?.followMain, d.request.followMain),
      url: s(o.request?.url, d.request.url),
      key: s(o.request?.key, d.request.key),
      model: s(o.request?.model, d.request.model),
      maxTokens: n(o.request?.maxTokens, d.request.maxTokens),
      temperature: n(o.request?.temperature, d.request.temperature),
      retries: n(o.request?.retries, d.request.retries),
    },
    batch: {
      maxFloors: Math.max(1, Math.floor(n(o.batch?.maxFloors, d.batch.maxFloors))),
      maxChars: Math.max(1000, Math.floor(n(o.batch?.maxChars, d.batch.maxChars))),
      delayFloors: Math.max(0, Math.floor(n(o.batch?.delayFloors, d.batch.delayFloors))),
    },
    injection: {
      enabled: b(o.injection?.enabled, d.injection.enabled),
      depth: Math.max(0, Math.floor(n(o.injection?.depth, d.injection.depth))),
      maxRecentEvents: Math.max(0, Math.floor(n(o.injection?.maxRecentEvents, d.injection.maxRecentEvents))),
      includeCharacters: b(o.injection?.includeCharacters, d.injection.includeCharacters),
      includeKeywords: b(o.injection?.includeKeywords, d.injection.includeKeywords),
      includeRelations: b(o.injection?.includeRelations, d.injection.includeRelations),
      includeArcs: b(o.injection?.includeArcs, d.injection.includeArcs),
      includeWorld: b(o.injection?.includeWorld, d.injection.includeWorld),
      wrapperHead: s(o.injection?.wrapperHead, d.injection.wrapperHead),
      wrapperTail: s(o.injection?.wrapperTail, d.injection.wrapperTail),
    },
    recall: {
      enabled: b(o.recall?.enabled, d.recall.enabled),
      useVector: b(o.recall?.useVector, d.recall.useVector),
      embedding: {
        url: s(o.recall?.embedding?.url, d.recall.embedding.url),
        key: s(o.recall?.embedding?.key, d.recall.embedding.key),
        model: s(o.recall?.embedding?.model, d.recall.embedding.model),
        timeoutSec: Math.max(1, n(o.recall?.embedding?.timeoutSec, d.recall.embedding.timeoutSec)),
      },
      rerank: {
        url: s(o.recall?.rerank?.url, d.recall.rerank.url),
        key: s(o.recall?.rerank?.key, d.recall.rerank.key),
        model: s(o.recall?.rerank?.model, d.recall.rerank.model),
        timeoutSec: Math.max(1, n(o.recall?.rerank?.timeoutSec, d.recall.rerank.timeoutSec)),
      },
      gates: {
        lexical: b(o.recall?.gates?.lexical, d.recall.gates.lexical),
        dense: b(o.recall?.gates?.dense, d.recall.gates.dense),
        rerank: b(o.recall?.gates?.rerank, d.recall.gates.rerank),
        entity: b(o.recall?.gates?.entity, d.recall.gates.entity),
        causal: b(o.recall?.gates?.causal, d.recall.gates.causal),
        budget: b(o.recall?.gates?.budget, d.recall.gates.budget),
      },
      lexicalTopK: Math.max(1, Math.floor(n(o.recall?.lexicalTopK, d.recall.lexicalTopK))),
      queryTermsMax: Math.max(0, Math.floor(n(o.recall?.queryTermsMax, d.recall.queryTermsMax))),
      vectorMaxDocs: Math.max(30, Math.floor(n(o.recall?.vectorMaxDocs, d.recall.vectorMaxDocs))),
      denseTopK: Math.max(1, Math.floor(n(o.recall?.denseTopK, d.recall.denseTopK))),
      denseThreshold: n(o.recall?.denseThreshold, d.recall.denseThreshold),
      rerankThreshold: n(o.recall?.rerankThreshold, d.recall.rerankThreshold),
      finalCount: Math.max(1, Math.floor(n(o.recall?.finalCount, d.recall.finalCount))),
      budgetChars: Math.max(500, Math.floor(n(o.recall?.budgetChars, d.recall.budgetChars))),
      recentWindow: Math.max(0, Math.floor(n(o.recall?.recentWindow, d.recall.recentWindow))),
      minFloors: Math.max(0, Math.floor(n(o.recall?.minFloors, d.recall.minFloors))),
      cache: b(o.recall?.cache, d.recall.cache),
      evidence: {
        enabled: b(o.recall?.evidence?.enabled, d.recall.evidence.enabled),
        maxChunks: Math.max(1, Math.floor(n(o.recall?.evidence?.maxChunks, d.recall.evidence.maxChunks))),
        chunkChars: Math.max(120, Math.floor(n(o.recall?.evidence?.chunkChars, d.recall.evidence.chunkChars))),
        budgetChars: Math.max(200, Math.floor(n(o.recall?.evidence?.budgetChars, d.recall.evidence.budgetChars))),
        minSimilarity: n(o.recall?.evidence?.minSimilarity, d.recall.evidence.minSimilarity),
        lambda: Math.max(0, Math.min(1, n(o.recall?.evidence?.lambda, d.recall.evidence.lambda))),
        maxCandidates: Math.max(1, Math.floor(n(o.recall?.evidence?.maxCandidates, d.recall.evidence.maxCandidates))),
      },
    },
    anchors: {
      enabled: b(o.anchors?.enabled, d.anchors.enabled),
      autoAfterSummary: b(o.anchors?.autoAfterSummary, d.anchors.autoAfterSummary),
      includeInRecall: b(o.anchors?.includeInRecall, d.anchors.includeInRecall),
      useVector: b(o.anchors?.useVector, d.anchors.useVector),
      diffusion: b(o.anchors?.diffusion, d.anchors.diffusion),
      api: {
        url: s(o.anchors?.api?.url, d.anchors.api.url),
        key: s(o.anchors?.api?.key, d.anchors.api.key),
        model: s(o.anchors?.api?.model, d.anchors.api.model),
        timeoutSec: Math.max(1, n(o.anchors?.api?.timeoutSec, d.anchors.api.timeoutSec)),
      },
      concurrency: Math.max(1, Math.min(16, Math.floor(n(o.anchors?.concurrency, d.anchors.concurrency)))),
      maxFloorsPerRun: Math.max(1, Math.floor(n(o.anchors?.maxFloorsPerRun, d.anchors.maxFloorsPerRun))),
      lexicalTopK: Math.max(1, Math.floor(n(o.anchors?.lexicalTopK, d.anchors.lexicalTopK))),
      finalCount: Math.max(1, Math.floor(n(o.anchors?.finalCount, d.anchors.finalCount))),
      budgetChars: Math.max(300, Math.floor(n(o.anchors?.budgetChars, d.anchors.budgetChars))),
    },
    prompts: { style: s(o.prompts?.style, ''), extra: s(o.prompts?.extra, '') },
    filters: { excludeTags: s(o.filters?.excludeTags, d.filters.excludeTags) },
    outline: {
      inject: b(o.outline?.inject, d.outline.inject),
      memoryMaxChars: Math.max(1000, Math.floor(n(o.outline?.memoryMaxChars, d.outline.memoryMaxChars))),
      recentFloors: Math.max(0, Math.floor(n(o.outline?.recentFloors, d.outline.recentFloors))),
    },
    ui: {
      showTopBar: b(o.ui?.showTopBar, d.ui.showTopBar),
      showQuickReply: b(o.ui?.showQuickReply, d.ui.showQuickReply),
      showMenu: b(o.ui?.showMenu, d.ui.showMenu),
      hideSummarized: b(o.ui?.hideSummarized, d.ui.hideSummarized),
      keepVisible: Math.max(0, Math.floor(n(o.ui?.keepVisible, d.ui.keepVisible))),
    },
  };
}

export const vaultSettings = reactive<VaultSettings>(defaults());

/** ST 就绪后回灌服务端设置；必须在 hydrateSettings() 之后调用，否则默认值会覆盖服务器真值。 */
export function hydrateVaultSettings(): void {
  const raw = getContext()?.extensionSettings?.[VAULT_SETTINGS_KEY];
  Object.assign(vaultSettings, normalize(raw));
  // 单一 watch：任何深层改动经防抖落盘，与柏宝书设置页的跨设备同步同一机制。
  watch(
    vaultSettings,
    () => {
      const ctx = getContext();
      if (!ctx?.extensionSettings) return;
      ctx.extensionSettings[VAULT_SETTINGS_KEY] = JSON.parse(JSON.stringify(vaultSettings));
      ctx.saveSettingsDebounced?.();
    },
    { deep: true },
  );
}

/**
 * 向量 key 留空时，只读一次原版柏宝书设置里已填的硅基流动 key（兼容老用户，不依赖其源码、
 * 也不写它的设置）。原版不存在时就是空串，两个插件完全独立。
 */
export function effectiveEndpoint(role: 'embedding' | 'rerank'): VaultEndpoint & { retries: number } {
  const ep = vaultSettings.recall[role];
  const bbs = getContext()?.extensionSettings?.baibai_book as Record<string, any> | undefined;
  const fallbackKey = typeof bbs?.vector?.embedding?.key === 'string' ? bbs.vector.embedding.key : '';
  // 支持逗号/分号/竖线/换行填多个 Key，每次请求轮换一个（免费额度下并发更稳）。
  return { ...ep, key: pickApiKey(ep.key || fallbackKey), retries: 1 };
}

/**
 * 引擎接管标志：只有启动链跑过 bindVaultUI 才算「事件卡模式已装载」。
 * 这样原版引擎的单元测试（不跑启动链）仍按老行为运行，不会被模块级默认开关意外改道；
 * 真实运行里启动链一定先执行，接管语义不变。
 */
let vaultBooted = false;
export function markVaultBooted(): void { vaultBooted = true; }
export function vaultEngineActive(): boolean { return vaultBooted && !!vaultSettings.enabled; }

/** Vault 模式是否接管当前聊天（已装载 + 总开关 + 已进入聊天）。 */
export function vaultMode(): boolean {
  return vaultEngineActive() && !!getContext()?.getCurrentChatId?.();
}
