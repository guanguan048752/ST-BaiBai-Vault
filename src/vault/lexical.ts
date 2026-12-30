/**
 * 词法精度层：停用词、别名/实体归一、可信实体词典、BM25 统一打分。
 *
 * 思路参考 SillyTavern-MemoryVault 的 entity-matcher / entity-lexicon / lexical-corpus
 * （Apache-2.0），但索引实现保持本项目的轻量 BM25，不引入 MiniSearch 或 jieba WASM：
 * 停用词基线表原样复制自上游（见 vendor/stopwords.ts），其余为本项目自行实现。
 *
 * 设计约束：text.ts 的 tokenize() 保持原语义不动（旧测试与调用方依赖），
 * 词法层统一用这里的 lexicalTokens()，查询侧与文档侧必须走同一个函数才对齐。
 */
import { BASE_STOP_WORDS } from './vendor/stopwords';
import { tokenize } from './text';
import type { VaultData } from './types';

/** 上游快照合并了 zh/ja/en，NFKC + 小写后作为集合；标点是数组项，也一并过滤。 */
export const STOP_WORDS: ReadonlySet<string> = new Set(
  BASE_STOP_WORDS.map(w => w.normalize('NFKC').toLowerCase().trim()).filter(Boolean),
);

/** 术语归一：NFKC、小写、去空白与常见装饰符。与上游 normalizeEntityTerm 的口径近似。 */
export function normalizeTerm(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s·•・,，。、:：;；!！?？"'"'（）()\[\]【】<>《》]+/g, '')
    .trim();
}

/** 别名 → 正名；实体整词 → 自身。全部存归一形式，最长匹配优先。 */
let aliases = new Map<string, string>();
let canonical = new Map<string, string>();
let blocked = new Set<string>();

/** 从当前聊天的人物名册、别名、地点、重要物品构建可信实体表。逐次召回前调用一次。 */
export function configureLexicon(data: VaultData): void {
  aliases = new Map();
  canonical = new Map();
  blocked = new Set();
  const add = (term: string, to: string) => {
    const k = normalizeTerm(term);
    if (k.length < 2 || STOP_WORDS.has(k)) return;
    const v = normalizeTerm(to) || k;
    canonical.set(k, v);
    if (k !== v) aliases.set(k, v);
  };
  for (const c of data.characters) {
    add(c.name, c.name);
    for (const a of c.aliases ?? []) add(a, c.name);
    if (c.title && c.title.length <= 12) add(c.title, c.name);
  }
  for (const r of data.relations) { add(r.a, r.a); add(r.b, r.b); }
  for (const l of data.locations) add(l.name, l.name);
  for (const it of data.items) add(it.name, it.name);
  // 主角名不做实体加权：几乎每楼都出现，等同于停用词（对齐上游 entity-lexicon 的硬规则）。
  const main = normalizeTerm(data.characters.find(c => c.important)?.name ?? '');
  if (main) { blocked.add(main); canonical.delete(main); }
}

/** 用最长匹配把文本里的别名/实体换成正名，返回归一后的文本与命中的实体整词。 */
export function normalizeEntities(text: string): { text: string; entities: string[] } {
  const src = String(text ?? '').normalize('NFKC').toLowerCase();
  if (!canonical.size) return { text: src, entities: [] };
  const terms = [...canonical.keys()].sort((a, b) => b.length - a.length || a.localeCompare(b));
  let out = '';
  const hits = new Set<string>();
  for (let i = 0; i < src.length;) {
    const term = terms.find(t => src.startsWith(t, i));
    if (!term) { out += src[i]; i++; continue; }
    const to = canonical.get(term)!;
    out += to;
    if (!blocked.has(to)) hits.add(to);
    i += term.length;
  }
  return { text: out, entities: [...hits] };
}

/**
 * 词法层分词：别名归一 → 中文二元/英数词 → 去停用词 → 追加可信实体整词（加权）。
 * 实体整词用 `§` 前缀隔离，避免和二元切分 token 相互污染；查询侧走同一函数自然会带上。
 */
export function lexicalTokens(text: string): string[] {
  const { text: norm, entities } = normalizeEntities(text);
  const base = tokenize(norm).filter(t => !STOP_WORDS.has(t) && t.length > 0);
  const extra = entities.map(e => `§${e}`);
  return [...new Set([...base, ...extra])];
}

/** 查询词扩展：把命中台账里的实体整词也加成高权重 term（整词比二元片段更准）。 */
export function expandQueryTerms(terms: string[], data: VaultData, recentText: string): string[] {
  const extra: string[] = [];
  const tail = recentText.slice(-1200);
  const consider = (name: string) => {
    const k = normalizeTerm(name);
    if (k.length >= 2 && !blocked.has(k) && (tail.includes(name) || tail.includes(k))) extra.push(`§${canonical.get(k) ?? k}`);
  };
  for (const c of data.characters) { consider(c.name); for (const a of c.aliases ?? []) consider(a); }
  for (const l of data.locations) consider(l.name);
  for (const it of data.items) consider(it.name);
  return [...new Set([...terms, ...extra])];
}

export interface LexDoc { id: string; text: string }

/**
 * BM25（k1=1.2, b=0.75），idf 由全体文档统计；实体整词命中给 2.0 倍权重。
 * 事件卡与逐楼锚点共用这一份实现，避免两套打分口径漂移。
 */
export function bm25Scores(docs: LexDoc[], queryTerms: string[]): Map<string, number> {
  const tokens = docs.map(d => lexicalTokens(d.text));
  const terms = [...new Set(queryTerms.map(t => t.normalize('NFKC').toLowerCase()))];
  const df = new Map<string, number>();
  for (const t of terms) {
    let n = 0;
    for (const d of tokens) if (d.includes(t)) n++;
    df.set(t, n);
  }
  const N = Math.max(1, tokens.length);
  const avg = tokens.reduce((s, d) => s + d.length, 0) / N || 1;
  const out = new Map<string, number>();
  docs.forEach((doc, i) => {
    const d = tokens[i];
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    for (const [t, n] of df) {
      const f = tf.get(t) ?? 0;
      if (!f) continue;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      const weight = t.startsWith('§') ? 2.0 : 1.0;
      score += weight * idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.length / avg));
    }
    if (score > 0) out.set(doc.id, score);
  });
  return out;
}
