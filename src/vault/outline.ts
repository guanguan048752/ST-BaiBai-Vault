/**
 * 剧情大纲（简略版「间 → 面」）。
 *
 * 借鉴 ST-SevenDaysCal：间（创作顾问）按用户给出的后续走向写出「面」＝一份阶段大纲，
 * 由小模型判断当前处于哪一阶段，再把当前阶段与后一阶段附带给正文模型。
 * 本实现是简略版：
 *  - 不做语义路由/多轮讨论，页面上填一段剧情建议或整块主线，点「生成大纲」直接走总结 API；
 *  - 用固定的 <outline_widget> 格式接收并解析，落盘成结构化节点；
 *  - **不做小模型阶段判定**，由用户点「设为当前」人工维护 cursor；
 *  - 注入时只带当前节点 + 后一节点，措辞沿用上游「切勿点破、不替玩家决定未决事项」的约束。
 *
 * 关键细节：生成大纲时**附带本库记忆**。参考项目适配柏宝书是读
 * `STBaiBaiBook.getInjectedHistory()`（注入给正文的历史）；这里对位的是我们自己的记忆库
 * `formatExistingSummary(vaultData)`（全量台账 + 更早事件）与最近若干楼去标签原文，
 * 不读世界书、角色卡、人设，也不改动聊天记录。
 *
 * 存储与事件卡记忆分家：chat_metadata[VAULT_OUTLINE_KEY] 独立 key，随聊天文件走，
 * 不进记忆包、不受「删档 / 回退批次」影响（大纲是尚未发生的规划，不是已发生的记忆）。
 */
import { reactive } from 'vue';
import type { ChatMsg } from '@/api/client';
import { getContext } from '@/st/context';
import { sendVaultRequest } from './engine';
import { cleanForSummary } from './slice';
import { formatExistingSummary } from './prompt';
import { vaultSettings, vaultMode } from './settings';
import { vaultData } from './store';

export const VAULT_OUTLINE_KEY = 'baibai_vault_outline';
export const OUTLINE_INJECT_KEY = 'baibai_vault_outline_stage';
const IN_CHAT = 1;
const ROLE_SYSTEM = 0;
export const OUTLINE_VERSION = 1;
const MAX_BEATS = 40;

/** 一个阶段节点：Beat 五栏 + Scene/Subtext/Think 四项，与上游面合同同构。 */
export interface OutlineBeat {
  time: string;
  title: string;
  type: string;
  line: string;
  outcome: string;
  scene: string;
  subtext: string;
  think: string;
}

export interface OutlineData {
  version: number;
  /** 规范化后的 <outline_widget> 原文，便于人工核对「模型到底写了什么」 */
  raw: string;
  beats: OutlineBeat[];
  /** 1-based 当前阶段；0 = 未设置 */
  cursor: number;
  /** 用户填的后续剧情建议 / 整块主线（草稿，免得重绘面板时丢输入） */
  wish: string;
  updatedAt: number;
}

export interface OutlineProjected {
  current: OutlineBeat | null;
  next: OutlineBeat | null;
  cursor: number;
}

export function createEmptyOutline(): OutlineData {
  return { version: OUTLINE_VERSION, raw: '', beats: [], cursor: 0, wish: '', updatedAt: 0 };
}

/** UI 读的响应式镜像；写操作一律走 mutators，保证落盘。 */
export const outlineData = reactive<OutlineData>(createEmptyOutline());

export const outlineState = reactive({
  running: false,
  status: '未运行',
  lastError: '',
  lastRunAt: 0,
});

let controller: AbortController | null = null;
let busy = false;

/* ============ 提示词（简略版间 → 面） ============ */

/** 改写自 ST-SevenDaysCal 的 buildOutlinePrompt / buildOutlineCreationContract / 面草稿合同。 */
export const OUTLINE_SYSTEM_PROMPT = `请暂停角色扮演，以编剧顾问第三人称视角，用中文直呼角色姓名，不用第一人称；根据下面提供的【本库记忆】与【创作要求】规划阶段大纲，不续写正文。

【玩家视角】写的时候想一想，玩家会不会从标题或其他字段里提前知道剧情中的秘密。涉及玩家可能还不知道的真相时，可以用异常迹象或值得追查的关键线索带出后续，把谜底留给剧情揭晓。

节点是阶段而非逐日流水；按已有状态、人物动机、行动因果与可能变化安排走向，数量随素材浮动，不凑数。平静、关系、成长可以持续；没有外部目标或对抗时不硬造主线。玩家尚未作出的关键决定保持开放，推演不写作既成事实。
用户本轮明确提出的创作要求优先；所有发展仍须符合既有事实、人物动机、时间条件、因果与用户选择边界。不得为了凑阶段创造陌生人物、阴谋、灾难或转折。本库记忆里的状态栏、关系卡、变量格式只作素材，不作为输出模板。已有正式大纲里未要求修改的部分要沿用并完整返回；资料不足时按已有事实保守推演，不编造事实。`;

export const OUTLINE_FORMAT_PROMPT = `## Output Rule
只输出一对闭合的 <outline_widget>...</outline_widget>，不要解释、前后缀或 Markdown 代码块。每节点按以下顺序逐行填写四项，不留空、不用占位符；Beat 的五值以 | 分隔：
Beat: 粗略推演时间|凝练标题|类型|所属故事线|可能达到的阶段局面
Scene: 该阶段可推动的行动与局面变化
Subtext: 不复述 Scene 的文学化题记
Think: 节点成立的依据与叙事作用

<outline_widget>
Beat: 推演时间|标题|类型|所属故事线|结果
Scene: 行动与局面变化
Subtext: 文学化题记
Think: 成立依据与叙事作用
</outline_widget>`;

export interface OutlineMessageOptions {
  memoryText: string;
  recentText?: string;
  wish: string;
  existingRaw?: string;
  userName?: string;
  charName?: string;
  style?: string;
  extra?: string;
}

/** 组装请求：只有协议 + 本库记忆 + 最近原文 + 用户创作要求，没有任何设定类拼装。 */
export function buildOutlineMessages(o: OutlineMessageOptions): ChatMsg[] {
  const system = [OUTLINE_SYSTEM_PROMPT, o.style?.trim() ? `\n## 自定义写作要求\n${o.style.trim()}` : '',
    o.extra?.trim() ? `\n## 附加要求\n${o.extra.trim()}` : ''].join('');
  const who = [o.userName, o.charName].filter(Boolean).join(' 与 ');
  const messages: ChatMsg[] = [{ role: 'system', content: system }];
  if (o.memoryText.trim()) messages.push({ role: 'user', content: `<本库记忆>\n${o.memoryText}\n</本库记忆>` });
  if (o.recentText?.trim()) messages.push({ role: 'user', content: `<最近剧情原文>\n${o.recentText}\n</最近剧情原文>` });
  messages.push({
    role: 'user',
    content: `<创作要求>\n${o.wish || '（未填写，请按已有事实与人物动机自行推演合理的后续阶段）'}\n</创作要求>${who ? `\n（故事中的人物：${who}；用第三人称直呼姓名）` : ''}${o.existingRaw?.trim() ? `\n<现有正式大纲｜仅用于沿用未要求修改的节点，不能当作已发生证据>\n${o.existingRaw}\n</现有正式大纲>` : ''}`,
  });
  messages.push({ role: 'user', content: OUTLINE_FORMAT_PROMPT });
  return messages;
}

/**
 * 生成大纲时附带的记忆：本库的全量台账（事件时间线 / 人物 / 有向关系 / 弧光 / 地点 / 物品 / 标签）
 * 加最近若干楼去标签原文。参考项目用柏宝书注入历史的位置，这里对位我们自己的记忆库。
 */
export function buildOutlineMemoryText(maxChars = vaultSettings.outline.memoryMaxChars, recentFloors = vaultSettings.outline.recentFloors): string {
  const limit = Math.max(1000, Math.floor(maxChars));
  const summary = formatExistingSummary(vaultData, 80);
  const memory = `[已确立的事实与关系]\n${summary}`.slice(0, limit);
  const n = Math.max(0, Math.floor(recentFloors));
  const chat = getContext()?.chat ?? [];
  const ctx = getContext();
  const lines: string[] = [];
  for (let i = Math.max(0, chat.length - n); i < chat.length; i++) {
    const m = chat[i];
    if (!m || m.extra?.bbs_omit) continue;
    const body = cleanForSummary(m.mes);
    if (!body) continue;
    const speaker = m.name || (m.is_user ? ctx?.name1 || '用户' : ctx?.name2 || '角色');
    lines.push(`#${i + 1} 【${speaker}】\n${body}`);
  }
  const recent = lines.length ? `\n[最近剧情原文（已去剔除标签）]\n${lines.join('\n\n')}` : '';
  return `${memory}${recent}`.slice(0, limit + 2000);
}

/* ============ 解析与规范化（固定格式） ============ */

const cleanLine = (v: string): string => v.replace(/^[>#*\-\s]+/, '').replace(/\*+/g, '').trim();

/** 解析 <outline_widget> 或裸文本；结构不完整（缺 Beat/Scene）的节点丢弃，不硬填。 */
export function parseOutlineBeats(raw: string): OutlineBeat[] {
  const source = String(raw ?? '');
  const widgets = [...source.matchAll(/<outline_widget[^>]*>([\s\S]*?)<\/outline_widget\s*>/gi)];
  const blocks = widgets.length ? widgets.map(m => m[1]) : [source];
  const beats: OutlineBeat[] = [];
  for (const block of blocks) {
    let cur: OutlineBeat | null = null;
    let field: 'scene' | 'subtext' | 'think' | '' = '';
    for (const line of block.split('\n')) {
      const text = cleanLine(line);
      if (!text) continue;
      if (/^Beat\s*[:：]/i.test(text)) {
        if (cur) beats.push(cur);
        const parts = text.replace(/^Beat\s*[:：]\s*/i, '').split(/[|｜]/).map(s => s.trim());
        // 模型偶尔把「类型·故事线」挤成一栏，两项都明确时拆回独立字段。
        if (parts.length === 4) {
          const combined = /^([^·]+)·(.+)$/u.exec(parts[2]);
          if (combined) parts.splice(2, 1, combined[1], combined[2]);
        }
        cur = {
          time: parts[0] || '', title: parts[1] || '', type: parts[2] || '', line: parts[3] || '',
          outcome: parts.slice(4).join('｜'), scene: '', subtext: '', think: '',
        };
        field = '';
        continue;
      }
      const kind = /^(Scene|Subtext|Think)\s*[:：]/i.exec(text);
      if (kind && cur) {
        const name = kind[1].toLowerCase() as 'scene' | 'subtext' | 'think';
        cur[name] = text.replace(/^(Scene|Subtext|Think)\s*[:：]\s*/i, '').trim();
        field = name;
      } else if (cur && field) {
        cur[field] = [cur[field], text].filter(Boolean).join('\n');
      }
    }
    if (cur) beats.push(cur);
  }
  return beats.filter(b => b.title && b.scene).slice(0, MAX_BEATS);
}

/** 把节点序列化成稳定的 widget 文本存盘（面板与下次生成沿用都用这一份）。 */
export function serializeOutlineBeats(beats: OutlineBeat[]): string {
  if (!beats.length) return '';
  const blocks = beats.map(b => [
    `Beat: ${b.time}|${b.title}|${b.type}|${b.line}|${b.outcome}`,
    `Scene: ${b.scene}`,
    `Subtext: ${b.subtext}`,
    `Think: ${b.think}`,
  ].join('\n'));
  return `<outline_widget>\n${blocks.join('\n')}\n</outline_widget>`;
}

/** 把模型输出收敛成规范化的 widget 原文。 */
export function normalizeOutlineResponse(raw: string): string {
  return serializeOutlineBeats(parseOutlineBeats(raw));
}

/* ============ 阶段投影与注入 ============ */

/** 只投影「当前 + 后一」两个阶段；cursor 非法时返回空，不擅自把后面的节点顶上来。 */
export function projectOutlineStages(beats: OutlineBeat[], cursor: number): OutlineProjected {
  const n = Math.floor(Number(cursor));
  if (!Array.isArray(beats) || !beats.length || !Number.isInteger(n) || n < 1 || n > beats.length) {
    return { current: null, next: null, cursor: 0 };
  }
  return { current: beats[n - 1], next: n < beats.length ? beats[n] : null, cursor: n };
}

/** 改写自上游 buildOutlineInjectionText / formatOutlinePlanningProjection：含蓄、不点破、不代玩家决定。 */
export function buildOutlineInjectionText(beats: OutlineBeat[], cursor: number): string {
  const p = projectOutlineStages(beats, cursor);
  if (!p.current) return '';
  const head = (b: OutlineBeat) => `${b.time ? `${b.time}·` : ''}《${b.title}》${b.type ? `·${b.type}` : ''}`;
  const parts = [
    '【剧情大纲·当前进度参考｜尚未发生的推演，仅供你把握走向，切勿直接引用或点破】',
    '请把下面的「当前节点」当作此刻所处的阶段；大纲只提供阶段方向，不规定故事推进速度，也不替玩家决定未决事项。',
    '自然、含蓄地顺着它叙事；把「下个节点」当作隐约的方向，不要生硬跳进、不要提前抖开。',
    `当前节点：${head(p.current)}`,
    p.current.scene,
  ];
  if (p.next) parts.push(`下个节点（仅供未来方向）：${head(p.next)}`, p.next.scene);
  else parts.push('已是大纲最后一个节点，可从容收束。');
  return parts.filter(Boolean).join('\n');
}

/** 刷新独立注入槽；任何失败都只清槽，不影响生成。 */
export function refreshOutlineInjection(): void {
  const fn = getContext()?.setExtensionPrompt;
  if (typeof fn !== 'function') return;
  const text = vaultMode() && vaultSettings.outline.inject
    ? buildOutlineInjectionText(outlineData.beats, outlineData.cursor) : '';
  fn(OUTLINE_INJECT_KEY, text, IN_CHAT, Math.max(0, vaultSettings.injection.depth) + 2, false, ROLE_SYSTEM, null);
}

/* ============ 持久化 ============ */

function str(v: unknown, fallback = ''): string { return typeof v === 'string' ? v : fallback; }

/** 把任意来源（旧存档/手改/损坏数据）规整成合法大纲。纯函数，测试可直接调用。 */
export function normalizeOutline(raw: unknown): OutlineData {
  const out = createEmptyOutline();
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  out.wish = str(o.wish).slice(0, 8000);
  out.raw = str(o.raw).slice(0, 60000);
  const beats = Array.isArray(o.beats) ? o.beats : parseOutlineBeats(out.raw);
  out.beats = beats.slice(0, MAX_BEATS).map((b: any): OutlineBeat => ({
    time: str(b?.time), title: str(b?.title), type: str(b?.type), line: str(b?.line),
    outcome: str(b?.outcome), scene: str(b?.scene), subtext: str(b?.subtext), think: str(b?.think),
  })).filter(b => b.title && b.scene);
  if (!out.raw) out.raw = serializeOutlineBeats(out.beats);
  const cursor = Number(o.cursor);
  out.cursor = Number.isFinite(cursor) ? Math.max(0, Math.min(Math.floor(cursor), out.beats.length)) : 0;
  out.updatedAt = Number.isFinite(o.updatedAt) ? Number(o.updatedAt) : 0;
  return out;
}

export function loadOutline(): void {
  const raw = (getContext()?.chatMetadata as Record<string, unknown> | undefined)?.[VAULT_OUTLINE_KEY];
  Object.assign(outlineData, normalizeOutline(raw));
}

export function saveOutline(immediate = false): void {
  const ctx = getContext();
  if (!ctx?.chatMetadata) return;
  const snapshot = JSON.parse(JSON.stringify(outlineData)) as OutlineData;
  snapshot.version = OUTLINE_VERSION;
  snapshot.updatedAt = Date.now();
  (ctx.chatMetadata as Record<string, unknown>)[VAULT_OUTLINE_KEY] = snapshot;
  outlineData.updatedAt = snapshot.updatedAt;
  if (immediate) void ctx.saveMetadata?.();
  else ctx.saveMetadataDebounced?.();
}

export function mutateOutline(fn: (d: OutlineData) => void, immediate = false): void {
  fn(outlineData);
  saveOutline(immediate);
  refreshOutlineInjection();
}

/** 人工维护当前阶段（点「设为当前」/上一阶段/下一阶段）。 */
export function setOutlineCursor(n: number): void {
  const v = Math.max(0, Math.min(Math.floor(n), outlineData.beats.length));
  mutateOutline(d => { d.cursor = v; }, true);
}

export function setOutlineWish(text: string): void {
  mutateOutline(d => { d.wish = String(text ?? '').slice(0, 8000); });
}

export function clearVaultOutline(): void {
  mutateOutline(d => { Object.assign(d, createEmptyOutline()); }, true);
}

/* ============ 生成 ============ */

export interface OutlineRunResult {
  success: boolean;
  cancelled?: boolean;
  error?: string;
  beats: number;
}

/** 停止当前生成（已落盘的不回滚）。 */
export function cancelVaultOutline(): void { controller?.abort(); }

/** 点「生成大纲」：附带记忆 → 走总结 API → 固定格式解析 → 落盘 → 刷新注入。 */
export async function generateVaultOutline(opts: { onStatus?: (s: string) => void } = {}): Promise<OutlineRunResult> {
  const fail = (error: string): OutlineRunResult => ({ success: false, error, beats: 0 });
  if (!vaultMode()) return fail('事件卡模式未启用或尚未进入聊天');
  if (busy) return fail('已有大纲生成任务在进行中');
  const chatId = getContext()?.getCurrentChatId?.() ?? '';
  busy = true;
  controller = new AbortController();
  const signal = controller.signal;
  Object.assign(outlineState, { running: true, status: '正在读取记忆并生成大纲…', lastError: '' });
  opts.onStatus?.(outlineState.status);
  try {
    const ctx = getContext();
    const messages = buildOutlineMessages({
      memoryText: buildOutlineMemoryText(),
      wish: outlineData.wish,
      existingRaw: outlineData.raw,
      userName: ctx?.name1,
      charName: ctx?.name2,
      style: vaultSettings.prompts.style,
      extra: vaultSettings.prompts.extra,
    });
    const raw = await sendVaultRequest(messages, signal);
    if (signal.aborted || (getContext()?.getCurrentChatId?.() ?? '') !== chatId) {
      return { success: false, cancelled: true, error: '已停止', beats: 0 };
    }
    const rawText = String(raw ?? '').trim();
    if (!rawText) throw new Error('模型返回空内容');
    const beats = parseOutlineBeats(rawText);
    if (!beats.length) throw new Error('模型输出里没有解析出完整节点（需要 Beat 与 Scene）');
    mutateOutline(d => {
      d.raw = normalizeOutlineResponse(rawText);
      d.beats = beats;
      d.cursor = 1;
    }, true);
    Object.assign(outlineState, { status: `大纲已生成：${beats.length} 个阶段，当前第 1 阶段`, lastRunAt: Date.now() });
    opts.onStatus?.(outlineState.status);
    return { success: true, beats: beats.length };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    Object.assign(outlineState, { status: `大纲生成失败：${msg}`, lastError: msg });
    opts.onStatus?.(outlineState.status);
    return fail(msg);
  } finally {
    busy = false;
    controller = null;
    outlineState.running = false;
  }
}
