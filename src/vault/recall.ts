/**
 * 多关卡召回：一关一关筛信息，最后只把真正相关的旧事件卡递给主模型。
 *
 * 关卡顺序（对齐事件卡总结的召回分层思路，但跑在柏宝书的稳定底层上）：
 *  ① 门槛关   ② 查询构造关  ③ 词法关(BM25 本地)  ④ 向量关(bge-m3 免费)
 *  ⑤ 精排关(bge-reranker-v2-m3 免费)  ⑥ 实体/关系扩散关
 *  ⑦ 因果与相邻时间关  ⑧ 预算去重关  ⑨ 注入关
 *
 * 默认 useVector=false：全流程零外部调用，只用本地词法/实体/因果关卡。
 * 打开后走硅基流动的免费 embedding + rerank；向量存 IndexedDB（不撑大 chat 文件）。
 * 任何外部失败都静默降级到前一关的结果，绝不阻断生成。
 */
import { reactive } from 'vue';
import { getContext } from '@/st/context';
import { cleanForSummary } from './slice';
import { setVaultRecallText, formatRecallLine } from './inject';
import { vaultSettings, vaultMode, effectiveEndpoint } from './settings';
import { vaultData } from './store';
import { tokenize } from './text';
import { bm25Scores, configureLexicon, expandQueryTerms, lexicalTokens } from './lexical';
import { vaultHash } from './idb';
import {
  cosine, documentVectors, embedDocs, postVectorJson, recordVectorError,
  type DiagEntry, type VecDoc,
} from './vectors';
import {
  anchorDoc, formatAnchorLine, loadAnchorRecords, planAnchorRecall, vaultAnchorState,
} from './anchors';
import { diffuseAnchors } from './diffusion';
import { buildEvidenceChunks, formatEvidenceLine, planEvidenceRecall, temporalFloors } from './evidence';
import type { VaultAnchor, VaultData, VaultEvent } from './types';

export { tokenize };

export interface RecallGate {
  name: string;
  /** 进入本关 / 通过本关的条数 */
  input: number;
  output: number;
  note?: string;
}

export const vaultRecallDebug = reactive({
  status: '未运行',
  gates: [] as RecallGate[],
  hits: [] as Array<{ id: string; score: number; reason: string }>,
  anchorHits: [] as Array<{ id: string; floor: number; reason: string }>,
  evidenceHits: [] as Array<{ id: string; score: number; reason: string }>,
  /** 外部关卡的降级原因（查询向量/文档向量/精排等），不再只躺在 console 里。 */
  errors: [] as DiagEntry[],
  lastRunAt: 0,
});

/** 记录一次关卡降级：召回页可见；向量相关同时进向量诊断。 */
export function recordRecallError(scope: string, e: unknown, vector = false): void {
  const message = e instanceof Error ? e.message : String(e);
  vaultRecallDebug.errors.unshift({ at: Date.now(), scope, message: message.slice(0, 240) });
  if (vaultRecallDebug.errors.length > 30) vaultRecallDebug.errors.length = 30;
  if (vector) recordVectorError(scope, e);
  console.warn(`[事件卡] ${scope}：`, e);
}

/* ============ 纯函数：可测试的关卡 ============ */

/** 事件的检索文本：标题 + 概要（去掉来源标记）+ 参与人 + 记忆用途。 */
export function eventDoc(e: VaultEvent): string {
  return [e.title, e.summary.replace(/[（(]\s*#\d+(?:\s*[-、,，]\s*#?\d+)*\s*[)）]\s*$/u, ''),
    e.participants.join('、'), e.memoryRole, e.timeLabel].filter(Boolean).join(' ');
}

/** 词法关：停用词/别名归一/实体加权后的 BM25，返回 eventId → 分数。 */
export function scoreLexical(events: VaultEvent[], queryTerms: string[]): Map<string, number> {
  return bm25Scores(events.map(e => ({ id: e.id, text: eventDoc(e) })), queryTerms);
}

/**
 * 查询词上限：最近窗口全文二元切分很容易产生七八百个词条，把 BM25 稀释成噪声。
 * 可信实体整词（§ 前缀）一律保留，其余按在最近正文里出现的次数降序取前 N 个。
 */
export function capQueryTerms(terms: string[], recentText: string, max: number): string[] {
  const limit = Math.max(1, Math.floor(max));
  if (terms.length <= limit) return terms;
  const tail = recentText.slice(-1200).toLowerCase();
  const count = (t: string): number => {
    const raw = t.startsWith('§') ? t.slice(1) : t;
    if (!raw) return 0;
    let n = 0, at = 0;
    while ((at = tail.indexOf(raw.toLowerCase(), at)) !== -1) { n++; at += raw.length; }
    return n;
  };
  const withOrder = terms.map((t, i) => ({ t, i, weight: (t.startsWith('§') ? 10000 : 0) + count(t) }));
  withOrder.sort((a, b) => b.weight - a.weight || a.i - b.i);
  return withOrder.slice(0, limit).sort((a, b) => a.i - b.i).map(x => x.t);
}

/** 查询构造关：用最近窗口的正文 + 结构化台账生成 focus 词。纯本地，不花调用额度。 */
export function buildQuery(
  data: VaultData, recentText: string, maxTerms = 0,
): { text: string; terms: string[]; rawTermCount: number; people: string[]; places: string[]; things: string[] } {
  const names = data.characters.map(c => c.name).filter(n => n.length >= 2);
  const places = data.locations.map(l => l.name);
  const things = data.items.map(it => it.name);
  const people = names.filter(n => recentText.includes(n));
  const hitPlaces = places.filter(n => recentText.includes(n));
  const hitThings = things.filter(n => recentText.includes(n));
  const tags = data.keywords.map(k => k.text).filter(t => recentText.includes(t));
  const tail = recentText.slice(-1200);
  // 查询文本带上命中台账里的人/地/物，比只用最近正文更容易召回到「提起旧事」的那张卡。
  const text = [tail, ...people, ...hitPlaces, ...hitThings, ...tags].filter(Boolean).join('\n');
  const raw = expandQueryTerms(lexicalTokens(text), data, recentText);
  const terms = maxTerms > 0 ? capQueryTerms(raw, recentText, maxTerms) : raw;
  return { text, terms, rawTermCount: raw.length, people, places: hitPlaces, things: hitThings };
}

export interface GatePlanOptions {
  lexicalTopK: number;
  denseTopK: number;
  denseThreshold: number;
  rerankThreshold: number;
  finalCount: number;
  gates: { lexical: boolean; dense: boolean; rerank: boolean; entity: boolean; causal: boolean; budget: boolean };
}

export interface Candidate {
  id: string;
  score: number;
  reason: string[];
}

/**
 * 关卡编排（纯函数）：把各关算好的分数合成为最终入选集合。
 * 分数先按关卡归一化再加权融合，避免 BM25 的绝对量级压过余弦相似度。
 */
export function planVaultRecall(
  data: VaultData,
  query: ReturnType<typeof buildQuery>,
  lexical: Map<string, number>,
  dense: Map<string, number>,
  rerank: Map<string, number>,
  cfg: GatePlanOptions,
  budgetChars: number,
  windowFrom: number,
): { selected: VaultEvent[]; gates: RecallGate[]; candidates: Candidate[] } {
  const byId = new Map(data.events.map(e => [e.id, e]));
  // 门槛关：只召回窗口外的旧记忆（窗口内的正文主模型已经看得到）。
  const pool = data.events.filter(e => e.sourceFloors[1] < windowFrom);
  const gates: RecallGate[] = [{ name: '① 门槛：窗口外旧事件', input: data.events.length, output: pool.length }];

  const normalize = (m: Map<string, number>) => {
    const vals = pool.map(e => m.get(e.id) ?? 0);
    const max = Math.max(0.000001, ...vals);
    return new Map(pool.map(e => [e.id, (m.get(e.id) ?? 0) / max]));
  };
  const lex = normalize(lexical);
  const den = normalize(dense);
  const rr = normalize(rerank);
  const scores = new Map<string, Candidate>();
  const add = (id: string, score: number, reason: string) => {
    if (!byId.has(id)) return;
    const c = scores.get(id) ?? { id, score: 0, reason: [] };
    c.score += score;
    if (!c.reason.includes(reason)) c.reason.push(reason);
    scores.set(id, c);
  };

  // ③ 词法关：BM25 topK
  const lexTop = cfg.gates.lexical
    ? [...lex.entries()].filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]).slice(0, cfg.lexicalTopK)
    : [];
  for (const [id, s] of lexTop) add(id, s * 1.0, '词法');
  gates.push({ name: '③ 词法 BM25', input: pool.length, output: lexTop.length, note: `topK=${cfg.lexicalTopK}` });

  // ④ 向量关：余弦相似度必须过阈值
  const denseTop = cfg.gates.dense
    ? [...den.entries()]
      .filter(([id]) => (dense.get(id) ?? 0) >= cfg.denseThreshold)
      .sort((a, b) => b[1] - a[1]).slice(0, cfg.denseTopK)
    : [];
  for (const [id, s] of denseTop) add(id, s * 1.4, '向量');
  gates.push({ name: '④ 向量 bge-m3', input: lexTop.length, output: denseTop.length, note: `阈值 ${cfg.denseThreshold}` });

  // ⑤ 精排关：rerank 分数加权，低于阈值只保留原有分数
  const rrTop = cfg.gates.rerank
    ? [...rr.entries()].filter(([id, s]) => s > 0 && (rerank.get(id) ?? 0) >= cfg.rerankThreshold)
    : [];
  for (const [id, s] of rrTop) add(id, s * 1.6, '精排');
  gates.push({ name: '⑤ 精排 reranker', input: Math.max(lexTop.length, denseTop.length), output: rrTop.length, note: `阈值 ${cfg.rerankThreshold}` });

  // ⑥ 实体/关系扩散关：命中事件里的人物 → 同一人物/关系网邻域的其它事件
  let spread = 0;
  if (cfg.gates.entity) {
    const seedPeople = new Set<string>();
    for (const c of scores.values()) for (const p of byId.get(c.id)?.participants ?? []) seedPeople.add(p);
    for (const r of data.relations) {
      if (seedPeople.has(r.a)) seedPeople.add(r.b);
      if (seedPeople.has(r.b)) seedPeople.add(r.a);
    }
    for (const e of pool) {
      if (scores.has(e.id)) continue;
      const hit = e.participants.some(p => seedPeople.has(p)) || query.places.some(p => eventDoc(e).includes(p)) || query.things.some(t => eventDoc(e).includes(t));
      if (hit) { add(e.id, 0.45, '实体扩散'); spread++; }
    }
  }
  gates.push({ name: '⑥ 实体/关系扩散', input: scores.size, output: spread });

  // ⑦ 因果与相邻时间关：把已入选事件的直接前因、以及来源范围紧邻的事件补进来
  let linked = 0;
  if (cfg.gates.causal) {
    const seeds = [...scores.keys()];
    for (const id of seeds) {
      const e = byId.get(id);
      if (!e) continue;
      for (const cause of e.causedBy) {
        const c = byId.get(cause);
        if (c && c.sourceFloors[1] < windowFrom) { add(cause, 0.35, '因果前因'); linked++; }
      }
    }
    const floors = new Set(seeds.flatMap(id => { const e = byId.get(id); return e ? [e.sourceFloors[0], e.sourceFloors[1]] : []; }));
    for (const e of pool) {
      if (scores.has(e.id)) continue;
      if ([...floors].some(f => Math.abs(f - e.sourceFloors[0]) <= 1 || Math.abs(f - e.sourceFloors[1]) <= 1)) {
        add(e.id, 0.25, '相邻时间'); linked++;
      }
    }
  }
  gates.push({ name: '⑦ 因果/相邻时间', input: scores.size, output: linked });

  // ⑧ 预算去重关：得分降序、条数上限、字符预算
  const ranked = [...scores.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const selected: VaultEvent[] = [];
  let used = 0;
  for (const c of ranked) {
    if (cfg.gates.budget && selected.length >= cfg.finalCount) break;
    const e = byId.get(c.id)!;
    const cost = formatRecallLine(e).length + 1;
    if (cfg.gates.budget && used + cost > budgetChars) continue;
    selected.push(e);
    used += cost;
  }
  selected.sort((a, b) => a.sourceFloors[0] - b.sourceFloors[0]);
  gates.push({ name: '⑧ 预算/去重', input: ranked.length, output: selected.length, note: `${used}/${budgetChars} 字` });
  return { selected, gates, candidates: ranked };
}

/* ============ 运行时：外部调用与编排 ============ */

const docHash = vaultHash;

function endpointUrl(ep: { url: string }, suffix: string): string {
  return `${ep.url.replace(/\/+$/, '').replace(/\/(embeddings|rerank|chat\/completions)$/i, '')}/${suffix}`;
}

/** 兼容旧调用方/测试：向量关（查询向量一次 + 共享文档缓存）。实现已移到 vectors.ts。 */
export async function denseForDocs(query: string, docs: VecDoc[], signal?: AbortSignal): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!docs.length || !query.trim()) return out;
  const qv = (await embedDocs([query], signal))[0];
  if (!qv?.length) throw new Error('embedding 返回空查询向量');
  const vecs = await documentVectors(docs, signal);
  for (const [id, v] of vecs) out.set(id, cosine(qv, v));
  return out;
}

async function rerankScores(query: string, events: VaultEvent[], signal?: AbortSignal): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!events.length) return out;
  const ep = effectiveEndpoint('rerank');
  const docs = events.map(eventDoc);
  const data = await postVectorJson(endpointUrl(ep, 'rerank'), ep.key,
    { model: ep.model, query, documents: docs, top_n: Math.min(docs.length, 30) }, ep.timeoutSec, signal);
  const results = Array.isArray(data?.results) ? data.results : [];
  for (const r of results) {
    const idx = Number(r?.index);
    if (Number.isInteger(idx) && events[idx]) out.set(events[idx].id, Number(r?.relevance_score ?? 0));
  }
  return out;
}

/** 门槛关：本回合是否值得跑召回。 */
export function recallWorthRunning(): boolean {
  if (!vaultMode() || !vaultSettings.recall.enabled) return false;
  const chat = getContext()?.chat ?? [];
  const cfg = vaultSettings.recall;
  if (chat.length < cfg.minFloors) return false;
  const windowFrom = Math.max(1, chat.length - cfg.recentWindow);
  // 锚点在 IndexedDB 里，读一次比在门槛关里同步判断更可靠（没有锚点时本轮只是空跑一次本地读）。
  if (cfg.evidence.enabled) return true; // 原文证据层不依赖事件卡/锚点，也要能单独跑
  if (vaultSettings.anchors.enabled && vaultSettings.anchors.includeInRecall) return true;
  return vaultData.events.some(e => e.sourceFloors[1] < windowFrom);
}

/**
 * 当前聊天「召回会用到的文档」清单：事件卡 + 逐楼锚点 + 原文证据片段。
 * 一键补齐向量与覆盖率统计都用这份清单，保证补齐的就是召回真正会查的。
 * 原文的粗排口径与 runVaultRecall 的证据层完全一致（含楼层线索保护与候选上限）。
 */
export async function collectVaultVectorDocs(): Promise<VecDoc[]> {
  const ctx = getContext();
  const chat = ctx?.chat ?? [];
  const cfg = vaultSettings.recall;
  const windowFrom = Math.max(1, chat.length - cfg.recentWindow);
  const recent = chat.slice(Math.max(0, chat.length - cfg.recentWindow)).map(m => cleanForSummary(m.mes)).join('\n');
  const query = buildQuery(vaultData, recent, cfg.queryTermsMax);
  const docs: VecDoc[] = [];
  if (cfg.gates.dense) {
    for (const e of vaultData.events.filter(x => x.sourceFloors[1] < windowFrom)) docs.push({ id: e.id, doc: eventDoc(e) });
  }
  const aCfg = vaultSettings.anchors;
  if (aCfg.enabled) {
    const recs = await loadAnchorRecords(ctx?.getCurrentChatId?.() ?? '');
    for (const a of [...recs.values()].flatMap(r => r.anchors)) {
      if (a.floor < windowFrom) docs.push({ id: a.id, doc: anchorDoc(a) });
    }
  }
  if (cfg.evidence.enabled) {
    const chunks = buildEvidenceChunks(chat, windowFrom, cfg.evidence.chunkChars);
    const lex = bm25Scores(chunks.map(c => ({ id: c.id, text: c.text })), query.terms);
    const floors = temporalFloors(query.text);
    const ranked = [...chunks].sort((a, b) => (lex.get(b.id) ?? 0) - (lex.get(a.id) ?? 0) || a.floor - b.floor);
    const picks = new Map<string, typeof chunks[number]>();
    for (const c of chunks) if (floors.has(c.floor)) picks.set(c.id, c);
    for (const c of ranked) { if (picks.size >= cfg.evidence.maxCandidates) break; picks.set(c.id, c); }
    for (const c of picks.values()) docs.push({ id: c.id, doc: c.text });
  }
  return docs;
}

let cached: { key: string; text: string } | null = null;
export function invalidateVaultRecallCache(): void { cached = null; }

function cacheKey(query: string): string {
  const chat = getContext()?.chat ?? [];
  const last = chat[chat.length - 1]?.mes ?? '';
  const cfg = vaultSettings.recall;
  const ev = cfg.evidence;
  const a = vaultSettings.anchors;
  return `${getContext()?.getCurrentChatId?.() ?? ''}|${chat.length}|${docHash(last.slice(-800))}|${docHash(query)}|${docHash(vaultData.events.map(e => e.id).join(','))}|${cfg.lexicalTopK},${cfg.denseTopK},${cfg.finalCount},${cfg.budgetChars},${cfg.queryTermsMax}|${Object.values(cfg.gates).map(Number).join('')}|${a.useVector},${a.diffusion},${a.finalCount}|${ev.enabled},${ev.maxChunks},${ev.chunkChars},${ev.budgetChars},${ev.minSimilarity},${ev.maxCandidates}|${vaultAnchorState.lastRunAt}`;
}

/** 执行一轮召回并写注入槽。生成拦截器里 await；任何失败静默降级。 */
export async function runVaultRecall(signal?: AbortSignal): Promise<void> {
  if (!recallWorthRunning()) { setVaultRecallText(''); vaultRecallDebug.status = '未召回：未启用或无窗口外旧记忆'; return; }
  const cfg = vaultSettings.recall;
  const chat = getContext()?.chat ?? [];
  const windowFrom = Math.max(1, chat.length - cfg.recentWindow);
  const recent = chat.slice(Math.max(0, chat.length - cfg.recentWindow)).map(m => cleanForSummary(m.mes)).join('\n');
  const query = buildQuery(vaultData, recent, cfg.queryTermsMax);
  const key = cacheKey(query.text);
  if (cfg.cache && cached?.key === key) {
    setVaultRecallText(cached.text);
    vaultRecallDebug.status = '召回完成（复用缓存）';
    return;
  }
  vaultRecallDebug.gates = [];
  vaultRecallDebug.hits = [];
  vaultRecallDebug.anchorHits = [];
  vaultRecallDebug.evidenceHits = [];
  vaultRecallDebug.errors = [];
  vaultRecallDebug.status = '召回中';
  try {
    // 词法层可信实体表：查询侧与事件卡/锚点/原文片段的文档侧共用同一份归一口径。
    configureLexicon(vaultData);
    const pool = vaultData.events.filter(e => e.sourceFloors[1] < windowFrom);
    vaultRecallDebug.gates.push({ name: '① 门槛：窗口外旧事件', input: vaultData.events.length, output: pool.length });
    vaultRecallDebug.gates.push({
      name: '② 查询构造', input: cfg.recentWindow, output: query.terms.length,
      note: `${query.rawTermCount} 词${cfg.queryTermsMax > 0 ? ` → 取 ${query.terms.length} 词` : ''} / ${query.people.length} 人 / ${query.places.length} 地 / ${query.things.length} 物`,
    });

    // 整轮只发一次查询向量；所有文档向量走共享缓存，缺口才补算。
    let queryVector: number[] | undefined;
    if (cfg.useVector) {
      try { queryVector = (await embedDocs([query.text], signal))[0]; }
      catch (e) { recordRecallError('查询向量降级', e, true); }
    }
    const vectorsOf = async (docs: VecDoc[], label: string): Promise<Map<string, number[]>> => {
      if (!queryVector || !docs.length) return new Map<string, number[]>();
      try { return await documentVectors(docs, signal); }
      catch (e) { recordRecallError(`${label}向量关降级`, e, true); return new Map<string, number[]>(); }
    };
    const denseOf = (vecs: Map<string, number[]>) => {
      const out = new Map<string, number>();
      if (!queryVector) return out;
      for (const [id, v] of vecs) out.set(id, cosine(queryVector, v));
      return out;
    };

    const lexical = cfg.gates.lexical ? scoreLexical(pool, query.terms) : new Map<string, number>();
    const eventVecs = cfg.gates.dense ? await vectorsOf(pool.map(e => ({ id: e.id, doc: eventDoc(e) })), '事件卡') : new Map<string, number[]>();
    const dense = denseOf(eventVecs);
    let rr = new Map<string, number>();
    if (cfg.useVector && cfg.gates.rerank) {
      const cand = pool.filter(e => (dense.get(e.id) ?? 0) >= cfg.denseThreshold).slice(0, 30);
      try { rr = await rerankScores(query.text, cand.length ? cand : pool.slice(0, 30), signal); }
      catch (e) { recordRecallError('精排关降级', e); }
    }
    const plan = planVaultRecall(vaultData, query, lexical, dense, rr, {
      lexicalTopK: cfg.lexicalTopK, denseTopK: cfg.denseTopK,
      denseThreshold: cfg.denseThreshold, rerankThreshold: cfg.rerankThreshold,
      finalCount: cfg.finalCount, gates: cfg.gates,
    }, cfg.budgetChars, windowFrom);
    vaultRecallDebug.gates = [vaultRecallDebug.gates[0], vaultRecallDebug.gates[1], ...plan.gates.slice(1)];
    vaultRecallDebug.hits = plan.selected.map(e => ({
      id: e.id,
      score: Number((plan.candidates.find(c => c.id === e.id)?.score ?? 0).toFixed(3)),
      reason: plan.candidates.find(c => c.id === e.id)?.reason.join('+') ?? '',
    }));

    // Ⓐ～Ⓕ 逐楼锚点关 + Ⓖ PPR 图扩散：与事件卡并列的第二条召回线。
    const aCfg = vaultSettings.anchors;
    let anchorText = '';
    if (aCfg.enabled && aCfg.includeInRecall) {
      const chatId = getContext()?.getCurrentChatId?.() ?? '';
      const recs = await loadAnchorRecords(chatId);
      const allAnchors = [...recs.values()].flatMap(r => r.anchors).filter(a => a.floor < windowFrom);
      const anchorVecs = aCfg.useVector
        ? await vectorsOf(allAnchors.map(a => ({ id: a.id, doc: anchorDoc(a) })), '锚点')
        : new Map<string, number[]>();
      const ar = planAnchorRecall(allAnchors, query, denseOf(anchorVecs), {
        lexicalTopK: aCfg.lexicalTopK, finalCount: aCfg.finalCount,
        budgetChars: aCfg.budgetChars, windowFrom,
        entity: cfg.gates.entity, causal: cfg.gates.causal,
      });
      vaultRecallDebug.gates.push(...ar.gates);
      vaultRecallDebug.anchorHits = ar.selected.map(a => ({ id: a.id, floor: a.floor, reason: '锚点关卡' }));
      if (ar.selected.length) anchorText = `\n[相关场景（逐楼锚点）]\n${ar.selected.map(formatAnchorLine).join('\n')}`;
      if (aCfg.diffusion && queryVector && anchorVecs.size && ar.selected.length) {
        const dif = diffuseAnchors(ar.selected, allAnchors, anchorVecs, queryVector, {
          name1: getContext()?.name1 ?? '', cap: Math.max(1, aCfg.finalCount),
        });
        vaultRecallDebug.gates.push({
          name: 'Ⓖ PPR 图扩散', input: allAnchors.length, output: dif.selected.length,
          note: `${dif.stats.edges} 边 / ${dif.stats.iterations} 次迭代 / 激活 ${dif.stats.activated}`,
        });
        for (const d of dif.selected) {
          vaultRecallDebug.anchorHits.push({ id: d.id, floor: d.floor, reason: `图扩散 ${d.finalScore.toFixed(2)}` });
        }
        if (dif.selected.length) anchorText += `\n[叙事相关场景（图扩散）]\n${dif.selected.map(d => formatAnchorLine(d.anchor)).join('\n')}`;
      }
    }

    // Ⓘ～Ⓛ 原文证据层：事件卡是二手摘要，原话细节靠这一层兜底。
    const evCfg = cfg.evidence;
    let evidenceText = '';
    if (evCfg.enabled) {
      const chunks = buildEvidenceChunks(chat, windowFrom, evCfg.chunkChars);
      // 词法粗排 + 楼层线索优先，只给有限候选算向量：几千楼也不会一次发几百个 embedding 请求。
      const lex = bm25Scores(chunks.map(c => ({ id: c.id, text: c.text })), query.terms);
      const floors = temporalFloors(query.text);
      const ranked = [...chunks].sort((a, b) => (lex.get(b.id) ?? 0) - (lex.get(a.id) ?? 0) || a.floor - b.floor);
      const picks = new Map<string, typeof chunks[number]>();
      for (const c of chunks) if (floors.has(c.floor)) picks.set(c.id, c);
      for (const c of ranked) { if (picks.size >= evCfg.maxCandidates) break; picks.set(c.id, c); }
      const candidates = [...picks.values()];
      vaultRecallDebug.gates.push({ name: 'Ⓗ 原文词法粗排', input: chunks.length, output: candidates.length, note: `上限 ${evCfg.maxCandidates}` });
      const evVecs = await vectorsOf(candidates.map(c => ({ id: c.id, doc: c.text })), '原文片段');
      const er = planEvidenceRecall(candidates, query.text, query.terms, denseOf(evVecs), evVecs, {
        maxChunks: evCfg.maxChunks, budgetChars: evCfg.budgetChars,
        minSimilarity: evCfg.minSimilarity, lambda: evCfg.lambda, chunkChars: evCfg.chunkChars,
      });
      vaultRecallDebug.gates.push(...er.gates);
      vaultRecallDebug.evidenceHits = er.rows;
      if (er.selected.length) evidenceText = `\n[相关原文片段]\n${er.selected.map(formatEvidenceLine).join('\n')}`;
    }

    const text = plan.selected.length
      ? `[相关回忆]\n${plan.selected.map(formatRecallLine).join('\n')}${anchorText}${evidenceText}`
      : `${anchorText}${evidenceText}`.trimStart();
    setVaultRecallText(text);
    vaultRecallDebug.status = text
      ? `召回完成：${plan.selected.length} 条事件卡 + ${vaultRecallDebug.anchorHits.length} 张锚点 + ${vaultRecallDebug.evidenceHits.length} 段原文`
      : '召回完成：无内容达标';
    vaultRecallDebug.lastRunAt = Date.now();
    if (cfg.cache) cached = { key, text };
  } catch (e) {
    recordRecallError('召回失败（降级为不召回）', e);
    vaultRecallDebug.status = `失败：${e instanceof Error ? e.message : String(e)}`;
    setVaultRecallText('');
  }
}
