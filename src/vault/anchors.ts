/**
 * L0 逐楼记忆锚点（对应 MemoryVault 的 Qwen/Qwen3-8B 场景卡管线）。
 *
 * 它补的是事件卡召回粒度太粗这一块：事件卡是「跨几十楼的一件事」，锚点是「这一楼具体谁对谁
 * 做了什么、在哪、结果如何」。玩家用某个动作、某件东西或某句话提起旧事时，靠锚点才能定位。
 *
 * 刻意不与批量总结抢调用节奏：
 *  - 只在手动「生成/补齐」，或总结完成后按开关自动补齐本批楼层时运行，绝不逐轮自动触发；
 *  - 成功楼层记正文指纹，原文没变就永不重复请求；失败楼层留作缺口，下次点补齐只补缺口；
 *  - 默认并发 3、单次最多 60 楼、可随时停止；端点默认硅基流动免费的 Qwen3-8B。
 *
 * 提示词规则借鉴 Apache-2.0 的 SillyTavern-MemoryVault（见 THIRD_PARTY_NOTICES.md），
 * 实现与存储自行编写：锚点放私有 IndexedDB，不撑大聊天文件；可随记忆包导出、删档清空。
 */
import { reactive } from 'vue';
import { fetchWithTimeoutRetry } from '@/memory/vector/embed';
import { getContext } from '@/st/context';
import type { STMessage } from '@/st/context';
import { cleanForSummary } from './slice';
import { effectiveEndpoint, vaultSettings, type VaultEndpoint } from './settings';
import { listVaultKV, putVaultKV, deleteVaultKV, ANCHOR_STORE, vaultHash } from './idb';
import { pickApiKey } from './keys';
import { bm25Scores } from './lexical';
import type { VaultAnchor } from './types';

const L0_MIN_SCENE_LENGTH = 15;
const L0_MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [1000, 2000];

/** 一条锚点在库里的记录（按楼存，含正文指纹）。 */
export interface AnchorFloorRecord {
  chatId: string;
  floor: number;
  hash: string;
  anchors: VaultAnchor[];
  at: number;
  /** 失败楼留一条带原因的记录，下次补齐自动重试；导入的卡不会被反复重算 */
  status?: 'ok' | 'fail' | 'imported';
  error?: string;
  attempts?: number;
}

export interface AnchorFailure { floor: number; reason: string; at: number }

export const vaultAnchorState = reactive({
  running: false,
  status: '未运行',
  done: 0,
  total: 0,
  failed: 0,
  /** 最近失败明细（楼层 + 具体原因），面板可直接看到「为什么静默失败」 */
  failures: [] as AnchorFailure[],
  lastError: '',
  lastRunAt: 0,
});

/** 失败原因统一成可读短文本：HTTP 状态/响应片段、超时、JSON 解析失败都会带进来。 */
export function anchorFailureReason(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return (msg || '未知错误').replace(/\s+/g, ' ').trim().slice(0, 240);
}

let controller: AbortController | null = null;
let busy = false;

/* ============ 协议与纯函数 ============ */

export const ANCHOR_SYSTEM_PROMPT = `你为一段角色扮演对话逐轮写场景卡片。每次收到一轮对话：
<round>
  <user name="玩家角色名">玩家这一轮的发言</user>
  <assistant name="回复所属的角色">角色一方的回复</assistant>
</round>
assistant 的 name 是这条回复所属的角色卡；回复正文里也可能出现其他角色。

- scene、where 和 edges.r 使用当前 <round> 正文的主要语言；混合语言时跟随主要叙事语言，保留原文人名、专名和引语；JSON 键保持协议规定，不翻译。

## 一轮写几张
- 一轮通常是一个场景，写一张。地点、时间或在场人物明显切换时分成两张，最多两张。
- 无角色互动时返回 {"anchors":[]}

## scene 写法
### 这张卡片用来做什么
scene 记录本轮对话中的一个具体场景，用于找回对应原文，也会作为记忆提供给后续对话。
玩家可能通过人物、地点、物件、某个动作或一句话提起这段经历，因此卡片需要保留能够辨认这一幕的具体事实。

### 事实如何保持准确
- 每项叙述都以本轮正文为依据。正文没有交代的身份、动机、因果和结果保持未知，不按常识或剧情合理性补全。
- 人名、称呼和代词对应同一位角色后再归并；无法确认时保留原文称呼，不猜测姓名。
- 准确区分谁做了什么、对谁做、谁说了什么、谁知道什么，不把不同人物的行动或信息混在一起。
- 保留原文的否定、条件和不确定性。打算做不等于已经做，怀疑不等于证实，人物的说法和猜测仍归属于该人物。
- 时间、数量、身份、物品归属、行动顺序和结果与原文一致。压缩表达不能改变这些事实。

### 场景里记录什么
- 写清人物、地点、具体行动、行动对象和已发生的结果；同一场景内连续发生的行动按原文顺序串起来。
- 正文明确给出的姓名、具体地点、日期、数量、物件名称和约定条件，属于本场景的就保留具体内容，不改成笼统泛称。
- 保留本场景有辨识度的称呼、衣着或身体特征、动作细节和关键原话，使「那次穿什么」「拿着什么」「做了哪个动作」也能对应到这一幕。
- 言语可以缩写，但保留说话人、对象和实际内容，尤其是透露的信息、承诺、拒绝与交换条件，不概括成「交谈」或「发生互动」。
- 正文明示的情绪、态度和关系变化可以记录；仅有动作描写时记录动作，不自行解释人物内心。

### 篇幅与组织
- 用朴实、自然的完整句叙述，不列关键词清单，不加文学化修饰。
- 每张通常写 60～180 字；原文信息少时可以更短，不为达到字数补写内容。
- 缩短时先合并重复表达、压缩修辞和气氛描写，保留具体事实及其相互关系。
- 每张围绕一个场景展开，不把不同场景堆成一段。

## edges：谁对谁做了什么
- edges 用于寻找行为相近或人物组合相关的其他卡片。
- s 是做这件事的角色，t 是承受的角色。结合正文和消息的 name 确认角色身份，能确认时写名字；只能确认称呼时写称呼，仍认不出是谁时不写这一条。user、assistant 是消息标签，不是角色名。
- r 写「动作 + 对象或结果」，建议 6～12 字，最多 20 字。人物已经在 s、t 里，r 只写做了什么，不写人名、心理和评价。
- 合格：提出交易条件、拒绝对方请求、当众揭露秘密、安抚对方情绪、强行打断发言、转移谈话焦点
- 不合格：我觉得她现在很害怕、他突然非常生气地大喊起来、user开始说话、assistant解释了很多细节
- 每张卡片最多 3 条。

## where
- 场景地点，无明确地点时空字符串。

## 示例（只示意具体程度，事实必须来自当前 <round>）
笼统写法「车站归还雨伞」不合格；完整写法：
{"anchors":[{"scene":"雨停后，许宁在车站门口把黄色雨伞还给赵岚，指着伞柄的裂纹说明借来时就有。赵岚摸了摸裂口，确认借出时已经开裂，把雨伞收进布袋，没有要求许宁赔偿。","edges":[{"s":"许宁","t":"赵岚","r":"归还雨伞并说明原有裂纹"},{"s":"赵岚","t":"许宁","r":"确认原有裂纹未要求赔偿"}],"where":"车站门口"}]}`;

export const ANCHOR_OUTPUT_FORMAT = `## Output format
Return only one valid JSON object in this form:
{"anchors":[
  {
    "scene": "A self-contained scene narrative, understandable without edges or where; follow the scene writing rules",
    "edges": [{"s":"施事方","t":"受事方","r":"互动行为"}],
    "where": "地点"
  }
]}`;

export interface AnchorRound {
  userText: string;
  aiText: string;
  userName: string;
  aiName: string;
}

/** 一条 assistant 楼 + 紧邻的玩家楼 = 一轮。清洗口径与批量总结完全一致。 */
export function buildAnchorRound(
  chat: STMessage[], floor: number, name1: string, name2: string,
): AnchorRound | null {
  const ai = chat[floor - 1];
  if (!ai || ai.is_user === true || ai.extra?.bbs_omit) return null;
  const aiText = cleanForSummary(ai.mes);
  if (!aiText.trim()) return null;
  const user = floor > 1 ? chat[floor - 2] : undefined;
  const hasUser = user && user.is_user === true && !user.extra?.bbs_omit;
  return {
    userText: hasUser ? cleanForSummary(user!.mes) : '',
    aiText,
    userName: hasUser ? (user!.name || name1 || '用户') : (name1 || '用户'),
    aiName: ai.name || name2 || '角色',
  };
}

/** 正文指纹：原文一改就重新提取，避免拿旧锚点答新剧情。 */
export function anchorHash(round: AnchorRound): string {
  return vaultHash(`${round.userName}\u0000${round.userText}\u0000${round.aiName}\u0000${round.aiText}`);
}

function escapeAttr(v: string): string {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

/** 发给小模型的消息只有协议 + 这一轮正文，不含世界书/角色卡/已有总结。 */
export function buildAnchorMessages(round: AnchorRound): Array<{ role: string; content: string }> {
  const parts: string[] = [];
  if (round.userText.trim()) parts.push(`<user name="${escapeAttr(round.userName)}">\n${round.userText}\n</user>`);
  parts.push(`<assistant name="${escapeAttr(round.aiName)}">\n${round.aiText}\n</assistant>`);
  return [
    { role: 'system', content: ANCHOR_SYSTEM_PROMPT },
    { role: 'user', content: `<round>\n${parts.join('\n')}\n</round>\n\n${ANCHOR_OUTPUT_FORMAT}` },
  ];
}

function sanitizeEdge(raw: unknown): { s: string; t: string; r: string } | null {
  const e = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  const s = String(e.s ?? '').trim(), t = String(e.t ?? '').trim();
  let r = String(e.r ?? '').normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '').trim();
  if (r.replace(/[\s，。！？、；：,.!?;:"'“”‘’()（）[\]{}<>《》]/g, '').length < 2) r = '';
  return s && t && r ? { s, t, r: r.slice(0, 20) } : null;
}

/** 质量分：scene 长度 / edges 条数 / 有无地点，低质量锚点在召回里天然排在后面。 */
export function calcAnchorQuality(scene: string, edges: unknown[], where: string): number {
  const a = Math.min(String(scene || '').length / 80, 1);
  const b = Math.min(edges.length / 3, 1);
  return Number((0.55 * a + 0.35 * b + 0.10 * (where ? 1 : 0)).toFixed(3));
}

/** 严格校验 L0 返回：最多两张、scene 至少 15 字、edges 最多 3 条。 */
export function parseAnchorResponse(raw: string, floor: number): VaultAnchor[] {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('L0 返回空响应');
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('L0 响应里找不到 JSON');
  let parsed: any;
  try { parsed = JSON.parse(m[0]); } catch { throw new Error('L0 响应不是有效 JSON'); }
  if (!parsed || !Array.isArray(parsed.anchors)) throw new Error('L0 响应缺少 anchors 数组');
  const out: VaultAnchor[] = [];
  for (const item of parsed.anchors.slice(0, 2)) {
    const a = (item && typeof item === 'object' ? item : {}) as Record<string, any>;
    const scene = String(a.scene ?? '').trim();
    if (scene.length < L0_MIN_SCENE_LENGTH) continue;
    const edges = (Array.isArray(a.edges) ? a.edges : []).map(sanitizeEdge).filter(Boolean).slice(0, 3) as Array<{ s: string; t: string; r: string }>;
    const where = String(a.where ?? '').trim();
    out.push({
      id: `atom-${floor}-${out.length}`, floor, scene, edges, where,
      quality: calcAnchorQuality(scene, edges, where),
    });
  }
  return out;
}

/** 增量规划：只挑「正文有变化 / 还没提过」的楼，且限制单次额度。 */
export function planAnchorGeneration(
  chat: STMessage[], records: Map<number, AnchorFloorRecord>,
  opts: { from?: number; to?: number; maxFloors?: number; name1?: string; name2?: string } = {},
): number[] {
  const from = Math.max(1, Math.floor(opts.from ?? 1));
  const to = Math.min(chat.length, Math.floor(opts.to ?? chat.length));
  const max = Math.max(1, Math.floor(opts.maxFloors ?? 60));
  const out: number[] = [];
  for (let floor = from; floor <= to; floor++) {
    const round = buildAnchorRound(chat, floor, opts.name1 ?? '', opts.name2 ?? '');
    if (!round) continue;
    const rec = records.get(floor);
    // 成功且正文未变、或从记忆包导入的楼都跳过；失败记录保留 hash 但必须重试。
    if (rec && rec.status !== 'fail' && (rec.status === 'imported' || rec.hash === anchorHash(round))) continue;
    out.push(floor);
    if (out.length >= max) break;
  }
  return out;
}

/** 锚点的检索文本：场景叙述 + 地点 + 动作短语，人/地/物都可能在查询里被提起。 */
export function anchorDoc(a: VaultAnchor): string {
  return [a.scene, a.where, ...a.edges.flatMap(e => [e.s, e.t, e.r])].filter(Boolean).join(' ');
}

/** 锚点词法关：与事件卡共用 lexical.ts 的停用词/别名归一/实体加权 BM25。 */
export function scoreAnchorLexical(anchors: VaultAnchor[], queryTerms: string[]): Map<string, number> {
  return bm25Scores(anchors.map(a => ({ id: a.id, text: anchorDoc(a) })), queryTerms);
}

export interface AnchorQuery { text: string; terms: string[]; people: string[]; places: string[]; things: string[] }
export interface AnchorGate { name: string; input: number; output: number; note?: string }
export interface AnchorRecallOptions {
  lexicalTopK: number;
  finalCount: number;
  budgetChars: number;
  windowFrom: number;
  entity: boolean;
  causal: boolean;
}
export interface AnchorRecallResult {
  selected: VaultAnchor[];
  gates: AnchorGate[];
  dense?: Map<string, number>;
}

/** 纯函数：锚点侧的关卡编排（门槛→词法→实体/行为扩散→相邻楼层→预算）。 */
export function planAnchorRecall(
  anchors: VaultAnchor[], query: AnchorQuery, dense: Map<string, number>, opts: AnchorRecallOptions,
): AnchorRecallResult {
  const pool = anchors.filter(a => a.floor < opts.windowFrom);
  const gates: AnchorGate[] = [{ name: 'Ⓐ 锚点门槛：窗口外逐楼场景', input: anchors.length, output: pool.length }];
  const byId = new Map(pool.map(a => [a.id, a]));
  const scores = new Map<string, { score: number; reason: string[] }>();
  const add = (id: string, score: number, reason: string) => {
    if (!byId.has(id)) return;
    const c = scores.get(id) ?? { score: 0, reason: [] };
    c.score += score;
    if (!c.reason.includes(reason)) c.reason.push(reason);
    scores.set(id, c);
  };
  const lex = scoreAnchorLexical(pool, query.terms);
  const maxLex = Math.max(0.000001, ...lex.values());
  const lexTop = [...lex.entries()].sort((a, b) => b[1] - a[1]).slice(0, opts.lexicalTopK);
  for (const [id, s] of lexTop) add(id, s / maxLex, '锚点词法');
  gates.push({ name: 'Ⓑ 锚点词法 BM25', input: pool.length, output: lexTop.length, note: `topK=${opts.lexicalTopK}` });
  const maxDen = Math.max(0.000001, ...dense.values());
  const denTop = [...dense.entries()].filter(([id]) => byId.has(id)).sort((a, b) => b[1] - a[1]).slice(0, opts.lexicalTopK);
  for (const [id, s] of denTop) add(id, (s / maxDen) * 1.4, '锚点向量');
  gates.push({ name: 'Ⓒ 锚点向量', input: pool.length, output: denTop.length });

  let spread = 0;
  if (opts.entity) {
    const people = new Set<string>(), places = new Set<string>();
    for (const [id] of scores) {
      const a = byId.get(id);
      if (!a) continue;
      for (const e of a.edges) { people.add(e.s); people.add(e.t); }
      if (a.where) places.add(a.where);
    }
    for (const a of pool) {
      if (scores.has(a.id)) continue;
      const hit = a.edges.some(e => people.has(e.s) || people.has(e.t))
        || (a.where && places.has(a.where))
        || query.places.some(p => anchorDoc(a).includes(p))
        || query.things.some(t => anchorDoc(a).includes(t));
      if (hit) { add(a.id, 0.4, '锚点实体/行为扩散'); spread++; }
    }
  }
  gates.push({ name: 'Ⓓ 锚点实体/行为扩散', input: scores.size, output: spread });

  let linked = 0;
  if (opts.causal) {
    const floors = new Set([...scores.keys()].map(id => byId.get(id)!.floor));
    for (const a of pool) {
      if (scores.has(a.id)) continue;
      if ([...floors].some(f => Math.abs(f - a.floor) <= 1)) { add(a.id, 0.2, '锚点相邻楼层'); linked++; }
    }
  }
  gates.push({ name: 'Ⓔ 锚点相邻楼层', input: scores.size, output: linked });

  const ranked = [...scores.entries()].sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]));
  const selected: VaultAnchor[] = [];
  let used = 0;
  for (const [id, c] of ranked) {
    if (selected.length >= opts.finalCount) break;
    const a = byId.get(id)!;
    const cost = formatAnchorLine(a).length + 1;
    if (used + cost > opts.budgetChars) continue;
    selected.push(a); used += cost;
  }
  selected.sort((a, b) => a.floor - b.floor || a.id.localeCompare(b.id));
  gates.push({ name: 'Ⓕ 锚点预算/去重', input: ranked.length, output: selected.length, note: `${used}/${opts.budgetChars} 字` });
  return { selected, gates };
}

/** 注入行带楼层号，主模型能直接知道这是「第几楼的哪一幕」。 */
export function formatAnchorLine(a: VaultAnchor): string {
  const where = a.where ? `（${a.where}）` : '';
  return `- #${a.floor}${where} ${a.scene}`;
}

/* ============ 存储（私有 IndexedDB） ============ */

export function anchorKey(chatId: string, floor: number): string {
  return `${chatId}|${String(floor).padStart(6, '0')}`;
}

export async function loadAnchorRecords(chatId: string): Promise<Map<number, AnchorFloorRecord>> {
  const rows = await listVaultKV<AnchorFloorRecord>(ANCHOR_STORE, `${chatId}|`);
  const out = new Map<number, AnchorFloorRecord>();
  for (const { value } of rows) if (value && Number.isInteger(value.floor)) out.set(value.floor, value);
  return out;
}

export async function saveAnchorRecord(rec: AnchorFloorRecord): Promise<void> {
  await putVaultKV(ANCHOR_STORE, anchorKey(rec.chatId, rec.floor), rec);
}

export async function clearAnchorRecords(chatId: string): Promise<void> {
  const rows = await listVaultKV<AnchorFloorRecord>(ANCHOR_STORE, `${chatId}|`);
  for (const { key } of rows) await deleteVaultKV(ANCHOR_STORE, key);
}

/** 导出包里带走的锚点：按楼层升序 flatten。 */
export async function exportAnchors(chatId: string): Promise<VaultAnchor[]> {
  const recs = await loadAnchorRecords(chatId);
  return [...recs.values()].sort((a, b) => a.floor - b.floor).flatMap(r => r.anchors);
}

/** 导入记忆包里的锚点（覆盖当前聊天已有同楼层记录）。返回楼层数。 */
export async function importAnchors(chatId: string, anchors: VaultAnchor[]): Promise<number> {
  const byFloor = new Map<number, VaultAnchor[]>();
  for (const a of anchors) {
    if (!a || !Number.isInteger(a.floor) || a.floor < 1 || !a.scene) continue;
    byFloor.set(a.floor, [...(byFloor.get(a.floor) ?? []), a]);
  }
  for (const [floor, list] of byFloor) {
    await saveAnchorRecord({ chatId, floor, hash: 'imported', anchors: list, at: Date.now(), status: 'imported' });
  }
  return byFloor.size;
}

export interface AnchorStats {
  built: number;
  total: number;
  missing: number;
  failed: number;
  cards: number;
  /** 失败楼的具体原因，从库里读出来给管理页展示 */
  failures: AnchorFailure[];
}

export async function anchorStats(chatId: string, chat: STMessage[]): Promise<AnchorStats> {
  const recs = await loadAnchorRecords(chatId);
  const gen = planAnchorGeneration(chat, recs, { maxFloors: Number.MAX_SAFE_INTEGER, name1: '', name2: '' });
  const inRange = [...recs.values()].filter(r => r.floor <= chat.length);
  const built = inRange.filter(r => r.status !== 'fail').length;
  const failures: AnchorFailure[] = inRange
    .filter(r => r.status === 'fail')
    .sort((a, b) => a.floor - b.floor)
    .map(r => ({ floor: r.floor, reason: r.error || '未记录原因', at: r.at }));
  return {
    built, total: gen.length + built, missing: gen.length, failed: failures.length,
    cards: inRange.reduce((n, r) => n + r.anchors.length, 0), failures,
  };
}

/* ============ 运行时：免费 L0 端点 ============ */

/** L0 key 留空时依次复用锚点/向量设置里已填的 key，用户不必填三遍。 */
export function anchorEndpoint(): VaultEndpoint & { retries: number } {
  const ep = vaultSettings.anchors.api;
  return { ...ep, key: pickApiKey(ep.key || effectiveEndpoint('embedding').key), retries: L0_MAX_ATTEMPTS };
}

function endpointUrl(url: string): string {
  return `${url.replace(/\/+$/, '').replace(/\/(chat\/completions|embeddings|rerank)$/i, '')}/chat/completions`;
}

async function callAnchorLLM(messages: Array<{ role: string; content: string }>, signal: AbortSignal): Promise<string> {
  const ep = anchorEndpoint();
  if (!ep.key) throw new Error('请先配置 L0 API Key（或在召回设置里填硅基流动 Key）');
  const body: Record<string, unknown> = {
    model: ep.model, messages, temperature: 0.3, max_tokens: 1200, stream: false,
  };
  if (/qwen3/i.test(ep.model)) body.enable_thinking = false;
  const resp = await fetchWithTimeoutRetry(endpointUrl(ep.url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ep.key}` },
    body: JSON.stringify(body),
  }, { timeoutSec: ep.timeoutSec, retries: 0, label: 'Vault L0', externalSignal: signal });
  if (!resp.ok) {
    const detail = (await resp.text().catch(() => '')).slice(0, 160);
    const err = new Error(`L0 API ${resp.status}: ${detail}`);
    (err as any).retryable = resp.status === 408 || resp.status === 429 || resp.status >= 500;
    throw err;
  }
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content;
  return typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((p: any) => p?.text ?? '').join('') : '';
}

export interface AnchorRunOptions {
  from?: number;
  to?: number;
  onProgress?: (done: number, total: number) => void;
}
export interface AnchorRunResult {
  ok: boolean;
  done: number;
  failed: number;
  failures: AnchorFailure[];
  cancelled?: boolean;
  error?: string;
}

/** 停止当前锚点任务（已成功的楼层保留，缺口下次补齐）。 */
export function cancelVaultAnchors(): void { controller?.abort(); }

/**
 * 逐楼生成/补齐锚点。只处理缺口，成功即写指纹；并发可控、可取消、切聊天自动放弃。
 * 逐楼一次 Chat Completions 是 L0 的固有代价，所以只由手动按钮或「总结后自动补齐」触发。
 */
export async function generateVaultAnchors(opts: AnchorRunOptions = {}): Promise<AnchorRunResult> {
  if (busy) return { ok: false, done: 0, failed: 0, failures: [], error: '已有锚点任务在运行' };
  const ctx = getContext();
  const chat = ctx?.chat ?? [];
  const chatId = ctx?.getCurrentChatId?.() ?? '';
  const name1 = ctx?.name1 ?? '';
  const name2 = ctx?.name2 ?? '';
  if (!chatId || !chat.length) return { ok: false, done: 0, failed: 0, failures: [], error: '尚未进入聊天' };
  const cfg = vaultSettings.anchors;
  if (!cfg.enabled) return { ok: false, done: 0, failed: 0, failures: [], error: 'L0 锚点未启用' };
  const records = await loadAnchorRecords(chatId);
  const floors = planAnchorGeneration(chat, records, {
    from: opts.from, to: opts.to, maxFloors: cfg.maxFloorsPerRun, name1, name2,
  });
  if (!floors.length) {
    vaultAnchorState.status = '锚点已完整，无需补齐';
    return { ok: true, done: 0, failed: 0, failures: [] };
  }
  busy = true;
  controller = new AbortController();
  const signal = controller.signal;
  Object.assign(vaultAnchorState, {
    running: true, status: '正在提取逐楼场景卡…', done: 0, total: floors.length,
    failed: 0, failures: [], lastError: '',
  });
  let done = 0, failed = 0, cursor = 0;
  const failures: AnchorFailure[] = [];
  const noteFailure = (floor: number, reason: string, at: number) => {
    const item = { floor, reason, at };
    failures.push(item);
    vaultAnchorState.failures.unshift(item);
    if (vaultAnchorState.failures.length > 30) vaultAnchorState.failures.length = 30;
    vaultAnchorState.lastError = `#${floor}：${reason}`;
  };
  const aborted = () => signal.aborted || (getContext()?.getCurrentChatId?.() ?? '') !== chatId;
  const worker = async (): Promise<void> => {
    while (!aborted()) {
      const i = cursor++;
      if (i >= floors.length) return;
      const floor = floors[i];
      const round = buildAnchorRound(chat, floor, name1, name2);
      if (!round) continue;
      let lastErr: unknown;
      for (let attempt = 0; attempt < L0_MAX_ATTEMPTS; attempt++) {
        if (aborted()) return;
        try {
          const raw = await callAnchorLLM(buildAnchorMessages(round), signal);
          const anchors = parseAnchorResponse(raw, floor);
          await saveAnchorRecord({ chatId, floor, hash: anchorHash(round), anchors, at: Date.now(), status: 'ok' });
          lastErr = null;
          done++; break;
        } catch (e) {
          lastErr = e;
          const retryable = (e as any)?.retryable !== false;
          if (attempt < L0_MAX_ATTEMPTS - 1 && retryable && !aborted()) {
            await new Promise(r => setTimeout(r, RETRY_DELAYS_MS[attempt] ?? 1000));
          }
        }
      }
      if (lastErr && !aborted()) {
        failed++;
        const reason = anchorFailureReason(lastErr);
        noteFailure(floor, reason, Date.now());
        // 失败楼留一条带原因的记录，下次补齐会自动重试；已有成功/导入卡时不覆盖它。
        const old = records.get(floor);
        if (!old || old.status === 'fail') {
          await saveAnchorRecord({
            chatId, floor, hash: anchorHash(round), anchors: [], at: Date.now(),
            status: 'fail', error: reason, attempts: L0_MAX_ATTEMPTS,
          });
        }
      }
      vaultAnchorState.done = done;
      vaultAnchorState.failed = failed;
      vaultAnchorState.status = `逐楼锚点 ${done + failed}/${floors.length}（失败 ${failed}）`;
      opts.onProgress?.(done + failed, floors.length);
      if (lastErr) console.warn(`[事件卡] 第 ${floor} 楼锚点提取失败：${anchorFailureReason(lastErr)}`);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(16, Math.floor(cfg.concurrency))) }, worker));
    vaultAnchorState.status = aborted()
      ? '锚点任务已停止，缺口可下次补齐'
      : `锚点完成：新增 ${done} 楼、失败 ${failed} 楼${failed ? '（原因见下方明细）' : ''}`;
    vaultAnchorState.lastRunAt = Date.now();
    return { ok: !aborted(), done, failed, failures, cancelled: aborted() };
  } catch (e) {
    return { ok: false, done, failed, failures, error: e instanceof Error ? e.message : String(e) };
  } finally {
    busy = false; controller = null;
    vaultAnchorState.running = false;
  }
}
