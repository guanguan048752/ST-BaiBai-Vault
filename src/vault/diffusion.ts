/**
 * L0 场景卡上的 PPR 图扩散（Personalized PageRank）。
 *
 * 算法改写自 SillyTavern-MemoryVault 的 vector/retrieval/diffusion.js（Apache-2.0，
 * Copyright 2025 biex；其实现参考 Page 1998 / Haveliwala 2002 / GraftNet 2018）。
 * 本项目没有 StateAtom 的 rVector 与边语义向量，因此把 R 语义通道换成「锚点向量余弦」，
 * 其余（列归一化、幂迭代、余弦后验证、分数门槛）保持同思路的精简实现。
 *
 * 目的：捞回「人物不重叠、字面也不像、但叙事上连着」的旧场景，
 * 补我们事件卡侧一跳实体扩散（recall.ts 关卡⑥）够不到的多跳关联。
 * 纯函数，不发任何请求；向量由 recall.ts 的 documentVectors() 统一提供。
 */
import { tokenize } from './text';
import type { VaultAnchor } from './types';

export interface DiffusionOptions {
  /** 主角名：几乎每楼都出现，不参与图特征（对齐上游 entity-lexicon 的硬规则） */
  name1?: string;
  alpha?: number;
  cosineGate?: number;
  scoreFloor?: number;
  cap?: number;
  maxIter?: number;
}

export interface DiffusedAnchor {
  id: string;
  floor: number;
  anchor: VaultAnchor;
  finalScore: number;
  ppr: number;
  cosine: number;
}

export interface DiffusionStats {
  nodes: number;
  edges: number;
  candidatePairs: number;
  iterations: number;
  activated: number;
  passed: number;
}

export interface DiffusionResult { selected: DiffusedAnchor[]; stats: DiffusionStats }

const DEFAULTS = {
  alpha: 0.15,
  epsilon: 1e-5,
  maxIter: 50,
  cosineGate: 0.46,
  scoreFloor: 0.10,
  cap: 100,
  weights: { what: 0.35, who: 0.10, where: 0.05, semantic: 0.40, time: 0.10 },
  timeWindow: 80,
  maxGroup: 16,
};

function norm(s: unknown): string {
  return String(s ?? '').normalize('NFKC').toLowerCase().trim();
}

function cosine(a: number[] | undefined, b: number[] | undefined): number {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union ? inter / union : 0;
}

function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / Math.min(a.size, b.size);
}

interface Features {
  who: Set<string>;
  what: Set<string>;
  where: string;
  floor: number;
}

function featuresOf(a: VaultAnchor, name1: string): Features {
  const who = new Set<string>();
  const what = new Set<string>();
  for (const e of a.edges ?? []) {
    for (const n of [e.s, e.t]) { const k = norm(n); if (k && k !== name1) who.add(k); }
    for (const t of tokenize(e.r ?? '')) what.add(t);
  }
  return { who, what, where: norm(a.where), floor: a.floor };
}

/** 倒排索引生成候选对，避免 O(N²) 全量比较；过大的组（常见地点/虚词）跳过。 */
function candidatePairs(feats: Features[], maxGroup: number): Set<string> {
  const pairs = new Set<string>();
  const index = (keyOf: (f: Features) => string[]) => {
    const inv = new Map<string, number[]>();
    feats.forEach((f, i) => {
      for (const k of new Set(keyOf(f))) {
        if (!k) continue;
        const arr = inv.get(k) ?? [];
        arr.push(i);
        inv.set(k, arr);
      }
    });
    for (const arr of inv.values()) {
      if (arr.length < 2 || arr.length > maxGroup) continue;
      for (let x = 0; x < arr.length; x++) for (let y = x + 1; y < arr.length; y++) {
        pairs.add(`${Math.min(arr[x], arr[y])},${Math.max(arr[x], arr[y])}`);
      }
    }
  };
  index(f => [...f.what]);
  index(f => [...f.who]);
  index(f => f.where ? [f.where] : []);
  // 相邻楼层：叙事连续但没有任何共同特征的场景也能连上。
  for (let i = 0; i < feats.length; i++) for (let j = i + 1; j < feats.length; j++) {
    if (Math.abs(feats[i].floor - feats[j].floor) <= 3) pairs.add(`${i},${j}`);
    else if (feats[j].floor - feats[i].floor > 3) break;
  }
  return pairs;
}

/** 列归一化：把有向权图转成列随机矩阵（NetworkX pagerank 同口径），并记录悬空节点。 */
function columnNormalize(neighbors: Array<Map<number, number>>, n: number) {
  const columns: Array<Array<[number, number]>> = Array.from({ length: n }, () => []);
  const dangling: number[] = [];
  for (let col = 0; col < n; col++) {
    const m = neighbors[col];
    let sum = 0;
    for (const w of m.values()) sum += w;
    if (sum <= 0) { dangling.push(col); continue; }
    for (const [row, w] of m) columns[col].push([row, w / sum]);
  }
  return { columns, dangling };
}

function powerIteration(columns: Array<Array<[number, number]>>, seed: Float64Array, dangling: number[], n: number, alpha: number, eps: number, maxIter: number) {
  let pi = seed.slice();
  let iterations = 0;
  let error = Infinity;
  for (; iterations < maxIter; iterations++) {
    const next = new Float64Array(n);
    for (let col = 0; col < n; col++) {
      const mass = pi[col];
      if (!mass) continue;
      for (const [row, w] of columns[col]) next[row] += (1 - alpha) * mass * w;
    }
    let danglingMass = 0;
    for (const d of dangling) danglingMass += pi[d];
    const share = (1 - alpha) * danglingMass / Math.max(1, n) + alpha / n;
    for (let i = 0; i < n; i++) next[i] += share + alpha * seed[i];
    error = 0;
    for (let i = 0; i < n; i++) error += Math.abs(next[i] - pi[i]);
    pi = next;
    if (error < eps) { iterations++; break; }
  }
  return { pi, iterations, error };
}

export function diffuseAnchors(
  seeds: VaultAnchor[],
  all: VaultAnchor[],
  vectors: Map<string, number[]>,
  queryVector: number[],
  options: DiffusionOptions = {},
): DiffusionResult {
  const cfg = {
    ...DEFAULTS,
    alpha: options.alpha ?? DEFAULTS.alpha,
    cosineGate: options.cosineGate ?? DEFAULTS.cosineGate,
    scoreFloor: options.scoreFloor ?? DEFAULTS.scoreFloor,
    cap: options.cap ?? DEFAULTS.cap,
    maxIter: options.maxIter ?? DEFAULTS.maxIter,
  };
  const stats: DiffusionStats = { nodes: all.length, edges: 0, candidatePairs: 0, iterations: 0, activated: 0, passed: 0 };
  if (!seeds.length || !all.length || !queryVector.length) return { selected: [], stats };

  const name1 = norm(options.name1);
  const ids = all.map(a => a.id);
  const idToIdx = new Map(ids.map((id, i) => [id, i]));
  const feats = all.map(a => featuresOf(a, name1));
  const n = all.length;

  const pairs = candidatePairs(feats, cfg.maxGroup);
  stats.candidatePairs = pairs.size;
  const neighbors: Array<Map<number, number>> = Array.from({ length: n }, () => new Map());
  for (const key of pairs) {
    const [i, j] = key.split(',').map(Number);
    if (i === undefined || j === undefined || i === j) continue;
    const w = cfg.weights;
    const dist = Math.abs(feats[i].floor - feats[j].floor);
    const timeScore = Math.max(0, 1 - dist / cfg.timeWindow);
    let weight = w.what * jaccard(feats[i].what, feats[j].what)
      + w.who * overlap(feats[i].who, feats[j].who)
      + (feats[i].where && feats[i].where === feats[j].where ? w.where : 0)
      + w.time * timeScore;
    // 无 rVector，用锚点向量余弦近似边语义相似（只取正相关部分）。
    const sem = Math.max(0, cosine(vectors.get(ids[i]), vectors.get(ids[j])));
    weight += w.semantic * sem;
    // 特征全空时仍留一根弱边，保证相邻楼层能传播一点点激活。
    if (weight <= 0 && dist <= 3) weight = 0.01;
    if (weight <= 0) continue;
    neighbors[i].set(j, weight);
    neighbors[j].set(i, weight);
    stats.edges++;
  }
  if (!stats.edges) return { selected: [], stats };

  const seedIds = new Set(seeds.map(s => s.id));
  const validSeeds = seeds.filter(s => idToIdx.has(s.id));
  if (!validSeeds.length) return { selected: [], stats };
  const s = new Float64Array(n);
  const total = validSeeds.reduce((sum, a) => sum + Math.max(0.01, a.quality || 0.5), 0) || 1;
  for (const a of validSeeds) s[idToIdx.get(a.id)!] = Math.max(0.01, a.quality || 0.5) / total;

  const { columns, dangling } = columnNormalize(neighbors, n);
  const { pi, iterations } = powerIteration(columns, s, dangling, n, cfg.alpha, cfg.epsilon, cfg.maxIter);
  stats.iterations = iterations;

  let maxPpr = 0;
  for (let i = 0; i < n; i++) if (pi[i] > 0 && !seedIds.has(ids[i])) { stats.activated++; maxPpr = Math.max(maxPpr, pi[i]); }
  if (maxPpr <= 0) return { selected: [], stats };

  const out: DiffusedAnchor[] = [];
  for (let i = 0; i < n; i++) {
    const id = ids[i];
    if (seedIds.has(id) || pi[i] <= 0) continue;
    const vec = vectors.get(id);
    // 没有向量的节点不参与后验证（与上游「必须有 stateVector」一致），避免图结构带偏召回。
    if (!vec?.length) continue;
    const cos = cosine(queryVector, vec);
    if (cos < cfg.cosineGate) continue;
    const finalScore = (pi[i] / maxPpr) * cos;
    if (finalScore < cfg.scoreFloor) continue;
    out.push({ id, floor: all[i].floor, anchor: all[i], ppr: pi[i], cosine: cos, finalScore });
  }
  out.sort((a, b) => b.finalScore - a.finalScore || a.id.localeCompare(b.id));
  stats.passed = Math.min(cfg.cap, out.length);
  return { selected: out.slice(0, cfg.cap), stats };
}
