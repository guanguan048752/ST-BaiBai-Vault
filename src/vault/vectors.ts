/**
 * 向量运行时：把原先散在 recall.ts 里的 embedding 请求/缓存拆成可观测、可手动补齐的一层。
 *
 * 设计目标（对应「向量在 UI 里是黑盒」的实测反馈）：
 *  - 所有外部请求只经过 embedDocs()，请求数、文档数、端点/模型/Key 掩码、最近错误都写进 vectorRuntime；
 *  - 缓存总数/缺失数可一键统计（一次 IndexedDB getAll，不逐条读）；
 *  - 一键补齐只处理缺失文档，分批 30 条，可取消、有进度，失败只降级这一批不阻断生成。
 *
 * 文档清单由 recall.ts 的 collectVaultVectorDocs() 组装，避免与召回层形成模块循环依赖。
 */
import { reactive } from 'vue';
import { getContext } from '@/st/context';
import { fetchWithTimeoutRetry } from '@/memory/vector/embed';
import { effectiveEndpoint, vaultSettings } from './settings';
import { getVaultKV, putVaultKV, listVaultKV, VECTOR_STORE, vaultHash } from './idb';

export interface VecDoc { id: string; doc: string }
export interface DiagEntry { at: number; scope: string; message: string }

/** 最近诊断记录上限，防止长时间挂机把面板撑爆。 */
const MAX_DIAG = 30;
function pushDiag(list: DiagEntry[], scope: string, e: unknown): void {
  const message = e instanceof Error ? e.message : String(e);
  list.unshift({ at: Date.now(), scope, message: message.slice(0, 240) });
  if (list.length > MAX_DIAG) list.length = MAX_DIAG;
}

export const vectorRuntime = reactive({
  running: false,
  status: '未运行',
  done: 0,
  total: 0,
  /** 累计：缓存命中 / 新算文档 / 请求次数 / 失败次数（本次页面会话） */
  cached: 0,
  embedded: 0,
  requests: 0,
  failed: 0,
  endpoint: '',
  model: '',
  /** 只显示 Key 数量与末四位，绝不展示明文 */
  keyMask: '',
  lastError: '',
  lastRunAt: 0,
  errors: [] as DiagEntry[],
});

export function recordVectorError(scope: string, e: unknown): void {
  const msg = e instanceof Error ? e.message : String(e);
  vectorRuntime.failed++;
  vectorRuntime.lastError = msg.slice(0, 240);
  pushDiag(vectorRuntime.errors, scope, e);
}

export function clearVectorDiagnostics(): void {
  vectorRuntime.errors.splice(0);
  vectorRuntime.lastError = '';
}

const docHash = vaultHash;
/** 缓存键：聊天 | 文档 id | 正文指纹。正文一改，旧向量自然失效。 */
export function vectorKey(chatId: string, doc: VecDoc): string {
  return `${chatId}|${doc.id}|${docHash(doc.doc)}`;
}

function endpointUrl(ep: { url: string }, suffix: string): string {
  return `${ep.url.replace(/\/+$/, '').replace(/\/(embeddings|rerank|chat\/completions)$/i, '')}/${suffix}`;
}

function maskKey(key: string): string {
  const parts = key.split(/[,;|\n]/).map(s => s.trim()).filter(Boolean);
  if (!parts.length) return '未配置';
  return `${parts.length} 个 Key（尾号 …${parts[0].slice(-4)}）`;
}

/** rerank 也走同一个超时/重试底层，但只由 recall.ts 使用，不占向量统计口径。 */
export function postVectorJson(url: string, key: string, body: unknown, timeoutSec: number, signal?: AbortSignal): Promise<any> {
  return postJson(url, key, body, timeoutSec, signal);
}

async function postJson(url: string, key: string, body: unknown, timeoutSec: number, signal?: AbortSignal): Promise<any> {
  const resp = await fetchWithTimeoutRetry(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  }, { timeoutSec, retries: 1, label: 'Vault 向量', externalSignal: signal });
  if (!resp.ok) throw new Error(`向量接口 ${resp.status}: ${(await resp.text().catch(() => '')).slice(0, 200)}`);
  return resp.json();
}

/** OpenAI 兼容 /embeddings：唯一对外请求出口，支持多 Key 轮询（effectiveEndpoint 每次轮换）。 */
export async function embedDocs(texts: string[], signal?: AbortSignal): Promise<number[][]> {
  const ep = effectiveEndpoint('embedding');
  if (ep.key) {
    vectorRuntime.endpoint = endpointUrl(ep, 'embeddings');
    vectorRuntime.model = ep.model;
    vectorRuntime.keyMask = maskKey(ep.key);
  }
  try {
    vectorRuntime.requests++;
    const data = await postJson(endpointUrl(ep, 'embeddings'), ep.key,
      { model: ep.model, input: texts }, ep.timeoutSec, signal);
    if (!Array.isArray(data?.data)) throw new Error('embedding 返回缺少 data');
    const out = data.data.slice()
      .sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0))
      .map((d: any) => d.embedding as number[]);
    vectorRuntime.embedded += out.length;
    return out;
  } catch (e) {
    recordVectorError('embedding', e);
    throw e;
  }
}

/** 列出本聊天已缓存的向量键（一次 getAll + 本地过滤）。 */
export async function cachedVectorKeys(chatId: string): Promise<Set<string>> {
  const rows = await listVaultKV<number[]>(VECTOR_STORE, `${chatId}|`);
  return new Set(rows.map(r => r.key));
}

export interface VectorStats {
  total: number;
  cached: number;
  missing: number;
  byGroup: Record<string, { total: number; cached: number; missing: number }>;
  endpoint: string;
  model: string;
  keyMask: string;
}

/** 统计当前聊天「期望文档」与缓存的覆盖情况；group 由文档 id 前缀推断。 */
export async function vectorStats(docs: VecDoc[]): Promise<VectorStats> {
  const chatId = getContext()?.getCurrentChatId?.() ?? '';
  const have = await cachedVectorKeys(chatId);
  const byGroup: VectorStats['byGroup'] = {};
  let cached = 0;
  for (const d of docs) {
    const group = d.id.split('-')[0] || 'other';
    const g = byGroup[group] ?? (byGroup[group] = { total: 0, cached: 0, missing: 0 });
    g.total++;
    if (have.has(vectorKey(chatId, d))) { cached++; g.cached++; } else g.missing++;
  }
  const ep = effectiveEndpoint('embedding');
  return {
    total: docs.length, cached, missing: docs.length - cached, byGroup,
    endpoint: endpointUrl(ep, 'embeddings'), model: ep.model, keyMask: maskKey(ep.key),
  };
}

/** 缺哪些文档（按正文指纹），供一键补齐只处理缺口。 */
export async function missingVectorDocs(docs: VecDoc[]): Promise<VecDoc[]> {
  const chatId = getContext()?.getCurrentChatId?.() ?? '';
  const have = await cachedVectorKeys(chatId);
  return docs.filter(d => !have.has(vectorKey(chatId, d)));
}

/**
 * 文档向量缓存：事件卡、L0 锚点、原文片段共用私有库。
 * 原文不变就永不重复花额度；只在仍有缺口时按 30 条一批补算。
 */
export async function documentVectors(docs: VecDoc[], signal?: AbortSignal): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (!docs.length) return out;
  const chatId = getContext()?.getCurrentChatId?.() ?? '';
  const keys = docs.map(d => vectorKey(chatId, d));
  const cached: Array<number[] | null> = [];
  for (const k of keys) cached.push(await getVaultKV<number[]>(VECTOR_STORE, k));
  const hits = cached.filter(Boolean).length;
  vectorRuntime.cached += hits;
  const missingIdx = docs.map((_d, i) => i).filter(i => !cached[i]);
  for (let s = 0; s < missingIdx.length; s += 30) {
    if (signal?.aborted) break;
    const group = missingIdx.slice(s, s + 30);
    const vecs = await embedDocs(group.map(i => docs[i].doc), signal);
    if (vecs.length !== group.length) throw new Error(`embedding 返回条数不符（${vecs.length}/${group.length}）`);
    group.forEach((i, k) => { cached[i] = vecs[k]; void putVaultKV(VECTOR_STORE, keys[i], vecs[k]); });
  }
  docs.forEach((d, i) => { if (cached[i]) out.set(d.id, cached[i]!); });
  return out;
}

export interface VectorRunOptions {
  maxDocs?: number;
  onProgress?: (done: number, total: number) => void;
}
export interface VectorRunResult {
  ok: boolean;
  done: number;
  cached: number;
  cancelled?: boolean;
  error?: string;
}

let controller: AbortController | null = null;
let busy = false;

export function cancelVaultVectors(): void { controller?.abort(); }

/** 一键补齐：只算缺失文档，30 条一批，随时可停；已算好的写进缓存供下一轮召回复用。 */
export async function generateVaultVectors(docs: VecDoc[], opts: VectorRunOptions = {}): Promise<VectorRunResult> {
  if (busy) return { ok: false, done: 0, cached: 0, error: '已有向量任务在运行' };
  const chatId = getContext()?.getCurrentChatId?.() ?? '';
  if (!chatId) return { ok: false, done: 0, cached: 0, error: '尚未进入聊天' };
  if (!effectiveEndpoint('embedding').key) {
    return { ok: false, done: 0, cached: 0, error: '未配置 embedding Key（召回设置或柏宝书设置里填一个）' };
  }
  const cap = Math.max(1, Math.floor(opts.maxDocs ?? 600));
  const pending = (await missingVectorDocs(docs)).slice(0, cap);
  if (!pending.length) {
    vectorRuntime.status = '向量已完整，无需补齐';
    vectorRuntime.lastRunAt = Date.now();
    return { ok: true, done: 0, cached: 0 };
  }
  busy = true;
  controller = new AbortController();
  const signal = controller.signal;
  Object.assign(vectorRuntime, {
    running: true, status: '正在补齐文档向量…', done: 0, total: pending.length, lastError: '',
  });
  let done = 0;
  const aborted = () => signal.aborted || (getContext()?.getCurrentChatId?.() ?? '') !== chatId;
  try {
    for (let s = 0; s < pending.length && !aborted(); s += 30) {
      const group = pending.slice(s, s + 30);
      try {
        const vecs = await embedDocs(group.map(d => d.doc), signal);
        if (vecs.length !== group.length) throw new Error(`embedding 返回条数不符（${vecs.length}/${group.length}）`);
        group.forEach((d, i) => { void putVaultKV(VECTOR_STORE, vectorKey(chatId, d), vecs[i]); });
        done += group.length;
      } catch (e) {
        // 单批失败不阻断后续批次；错误已由 embedDocs 记入诊断。
        vectorRuntime.status = `第 ${Math.floor(s / 30) + 1} 批失败：${e instanceof Error ? e.message : String(e)}`;
      }
      vectorRuntime.done = done;
      opts.onProgress?.(done, pending.length);
    }
    vectorRuntime.status = aborted()
      ? `已停止：补齐 ${done}/${pending.length} 条`
      : `补齐完成：新增 ${done} 条向量（共 ${pending.length} 条待算）`;
    vectorRuntime.lastRunAt = Date.now();
    return { ok: !aborted(), done, cached: vectorRuntime.cached, cancelled: aborted() };
  } catch (e) {
    return { ok: false, done, cached: vectorRuntime.cached, error: e instanceof Error ? e.message : String(e) };
  } finally {
    busy = false;
    controller = null;
    vectorRuntime.running = false;
  }
}

/** 向量关：查询向量单独一次，文档向量走共享缓存。 */
export async function denseForDocs(query: string, docs: VecDoc[], signal?: AbortSignal): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!docs.length || !query.trim()) return out;
  const qv = (await embedDocs([query], signal))[0];
  if (!qv?.length) throw new Error('embedding 返回空查询向量');
  const vecs = await documentVectors(docs, signal);
  for (const [id, v] of vecs) out.set(id, cosine(qv, v));
  return out;
}

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** 给召回调试页看的开关摘要。 */
export function vectorSwitchText(): string {
  const s = vaultSettings.recall;
  if (!s.enabled) return '召回总开关关闭';
  if (!s.useVector) return '向量关关闭（纯本地关卡）';
  return `向量关开启 · ${s.gates.dense ? '文档向量开' : '文档向量关'} · ${s.gates.rerank ? '精排开' : '精排关'}`;
}
