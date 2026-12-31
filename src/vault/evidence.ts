/**
 * 原文证据层（对应 MemoryVault 的 L1 证据选择）：事件卡是二手摘要，细节问到「原话怎么说、
 * 当时到底给了什么」时只能靠原文片段兜底。
 *
 * 选择策略改写自 upstream 的 vector/retrieval/l1-evidence-selection.js（Apache-2.0）：
 * 相似度只作为入选门槛，MMR 只在合格候选里做去冗余；另有「时间/楼层线索」保护通道。
 * 本项目的 chunk 直接按楼层切窗口外原文，不建 Dexie chunk-store，向量复用 recall.ts 的
 * documentVectors() 私有库缓存。
 */
import type { STMessage } from '@/st/context';
import { cleanForSummary } from './slice';
import { bm25Scores } from './lexical';
import { VAULT_HIDDEN_FLAG } from './hide';

export interface EvidenceChunk {
  id: string;
  floor: number;
  text: string;
}

export interface EvidenceGate { name: string; input: number; output: number; note?: string }

export interface EvidenceOptions {
  /** 最多选几段 */
  maxChunks: number;
  /** 字符预算 */
  budgetChars: number;
  /** 余弦入选门槛 */
  minSimilarity: number;
  /** MMR 相关性/冗余权衡 */
  lambda: number;
  /** 每楼切成几段时的目标字数 */
  chunkChars: number;
}

export interface EvidenceResult {
  selected: EvidenceChunk[];
  gates: EvidenceGate[];
  rows: Array<{ id: string; score: number; reason: string }>;
}

/** 按楼层把窗口外原文切块；每楼过长再按句号/换行软切，尽量不跨楼混语义。 */
export function buildEvidenceChunks(chat: STMessage[], windowFrom: number, chunkChars = 600): EvidenceChunk[] {
  const out: EvidenceChunk[] = [];
  for (let floor = 1; floor < windowFrom; floor++) {
    const m = chat[floor - 1];
    if (!m || m.extra?.bbs_omit) continue;
    // 自动隐藏走 ST 原生 /hide，会把消息置成 is_system=true，但正文仍完整留在 chat 里。
    // 这些楼恰恰是「已总结的旧原文」，必须继续参与证据召回；只排除真正的原生系统楼。
    if (m.is_system && !m.extra?.[VAULT_HIDDEN_FLAG]) continue;
    const body = cleanForSummary(m.mes ?? '');
    if (!body.trim()) continue;
    const speaker = m.name || (m.is_user ? '我' : '角色');
    const full = `#${floor} 【${speaker}】${body}`;
    if (full.length <= chunkChars) { out.push({ id: `ev-${floor}-0`, floor, text: full }); continue; }
    // 软切点优先段落/句号，保证每段都带楼层与发言方前缀。
    const parts: string[] = [];
    let buf = '';
    for (const seg of body.split(/(?<=[。！？!?\n])/u)) {
      if (buf.length + seg.length > chunkChars - 24 && buf) { parts.push(buf); buf = ''; }
      buf += seg;
    }
    if (buf) parts.push(buf);
    parts.forEach((p, i) => out.push({ id: `ev-${floor}-${i}`, floor, text: `#${floor} 【${speaker}】${p}` }));
  }
  return out;
}

function cosine(a: number[] | undefined, b: number[] | undefined): number {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

interface Row {
  chunk: EvidenceChunk;
  vector?: number[];
  queryScore: number;
  lexicalScore: number;
  conversationScore: number;
  temporal: boolean;
  reason: string[];
}

/** 查询里显式提到「第 N 楼 / #N」时，对应楼层片段走保护通道优先入选。 */
export function temporalFloors(queryText: string): Set<number> {
  const out = new Set<number>();
  const re = /(?:#|第)\s*(\d{1,5})\s*(?:楼|层)?/gu;
  for (const m of String(queryText ?? '').matchAll(re)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) out.add(n);
  }
  return out;
}

/**
 * 纯函数：门槛 → 词法/向量双路 → RRF 融合 → MMR 去冗余 → 时间保护 → 字符预算。
 * vectors 为空时自动退化为纯词法选择（零外部调用也能用）。
 */
export function planEvidenceRecall(
  chunks: EvidenceChunk[],
  queryText: string,
  queryTerms: string[],
  dense: Map<string, number>,
  vectors: Map<string, number[]>,
  opts: EvidenceOptions,
): EvidenceResult {
  const gates: EvidenceGate[] = [];
  const lex = bm25Scores(chunks.map(c => ({ id: c.id, text: c.text })), queryTerms);
  const maxLex = Math.max(0.000001, ...lex.values());
  const floors = temporalFloors(queryText);
  const rows: Row[] = chunks.map(c => ({
    chunk: c,
    vector: vectors.get(c.id),
    queryScore: dense.get(c.id) ?? 0,
    lexicalScore: (lex.get(c.id) ?? 0) / maxLex,
    conversationScore: 0,
    temporal: floors.has(c.floor),
    reason: [],
  }));
  gates.push({ name: 'Ⓘ 原文证据门槛', input: chunks.length, output: chunks.length });

  // RRF：向量次序与词法次序各贡献一半，避免某一路绝对量级压过另一路。
  const rrfK = 60;
  const byLex = [...rows].filter(r => r.lexicalScore > 0).sort((a, b) => b.lexicalScore - a.lexicalScore);
  const byDense = [...rows].filter(r => r.queryScore >= opts.minSimilarity).sort((a, b) => b.queryScore - a.queryScore);
  byLex.forEach((r, i) => { r.conversationScore += (rrfK + 1) / (rrfK + i + 1) / 2; r.reason.push('原文词法'); });
  byDense.forEach((r, i) => { r.conversationScore += (rrfK + 1) / (rrfK + i + 1) / 2; r.reason.push('原文向量'); });
  const eligible = rows.filter(r => r.queryScore >= opts.minSimilarity || r.lexicalScore > 0 || r.temporal);
  gates.push({ name: 'Ⓙ 原文双路资格', input: rows.length, output: eligible.length, note: `向量≥${opts.minSimilarity}` });

  // 时间/楼层线索直通，绕过 MMR 首轮竞争（对应上游的 temporal winner）。
  const selected: Row[] = [];
  const winner = eligible.filter(r => r.temporal).sort((a, b) => b.conversationScore - a.conversationScore)[0];
  if (winner) { selected.push(winner); winner.reason.push('楼层线索'); }

  const shortlist = eligible
    .filter(r => !selected.includes(r))
    .sort((a, b) => b.conversationScore - a.conversationScore)
    .slice(0, 32);
  while (selected.length < opts.maxChunks && shortlist.length) {
    let bestIdx = -1, best = -Infinity;
    for (let i = 0; i < shortlist.length; i++) {
      const r = shortlist[i];
      let redundancy = 0;
      for (const s of selected) redundancy = Math.max(redundancy, cosine(r.vector, s.vector));
      const score = opts.lambda * r.conversationScore - (1 - opts.lambda) * redundancy;
      if (score > best) { best = score; bestIdx = i; }
    }
    if (bestIdx < 0) break;
    const [r] = shortlist.splice(bestIdx, 1);
    r.reason.push('MMR 去冗余');
    selected.push(r);
  }
  gates.push({ name: 'Ⓚ 原文 MMR 去冗余', input: eligible.length, output: selected.length, note: `λ=${opts.lambda}` });

  const picked: EvidenceChunk[] = [];
  let used = 0;
  for (const r of [...selected].sort((a, b) => a.chunk.floor - b.chunk.floor || a.chunk.id.localeCompare(b.chunk.id))) {
    const cost = r.chunk.text.length + 1;
    if (used + cost > opts.budgetChars) continue;
    picked.push(r.chunk);
    used += cost;
  }
  gates.push({ name: 'Ⓛ 原文预算', input: selected.length, output: picked.length, note: `${used}/${opts.budgetChars} 字` });
  const byId = new Map(rows.map(r => [r.chunk.id, r]));
  return {
    selected: picked,
    gates,
    rows: picked.map(c => ({ id: c.id, score: Number((byId.get(c.id)?.conversationScore ?? 0).toFixed(3)), reason: [...new Set(byId.get(c.id)?.reason ?? [])].join('+') })),
  };
}

/** 注入行自带楼层与发言方，主模型知道这是哪一楼的原话。 */
export function formatEvidenceLine(c: EvidenceChunk): string { return `- ${c.text}`; }
