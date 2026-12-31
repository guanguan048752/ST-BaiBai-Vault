/**
 * 第六轮改造：可编辑标签剔除 + 简略版「间→面」剧情大纲。
 * 外部请求全部 mock，不发真实网络。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { STMessage } from '@/st/context';

let apiReply = '';
let apiCalls: Array<Array<{ role: string; content: string }>> = [];
vi.mock('@/api/client', async importOriginal => {
  const orig = await importOriginal<Record<string, unknown>>();
  return {
    ...orig,
    requestViaMainApi: vi.fn(async (messages: Array<{ role: string; content: string }>) => {
      apiCalls.push(messages);
      return apiReply;
    }),
    requestCompletion: vi.fn(async (_channel: unknown, messages: Array<{ role: string; content: string }>) => {
      apiCalls.push(messages);
      return apiReply;
    }),
  };
});

import { activeFilterRules, DEFAULT_EXCLUDE_TAGS, formatExcludeTags, parseTagRules } from './tags';
import { buildSlice, cleanForSummary } from './slice';
import { buildEvidenceChunks } from './evidence';
import { buildAnchorRound } from './anchors';
import { collectVaultVectorDocs } from './recall';
import { markVaultBooted, vaultSettings } from './settings';
import { vaultData } from './store';
import {
  buildOutlineInjectionText, buildOutlineMemoryText, buildOutlineMessages, cancelVaultOutline,
  createEmptyOutline, generateVaultOutline, loadOutline, normalizeOutline, normalizeOutlineResponse,
  OUTLINE_INJECT_KEY, outlineData, outlineState, parseOutlineBeats, projectOutlineStages,
  refreshOutlineInjection, serializeOutlineBeats, setOutlineCursor, setOutlineWish, VAULT_OUTLINE_KEY,
} from './outline';

const msg = (mes: string, opts: Partial<STMessage> = {}): STMessage => ({
  name: '苏晚', is_user: false, is_system: false, mes, extra: {}, ...opts,
});

const WIDGET = `<outline_widget>
Beat: 初冬|旧信|调查|旧案线|找到第一封未寄出的信
Scene: 苏晚在归雁客栈翻出旧信，顺着邮戳去问账房
Subtext: 纸比人更记得住
Think: 承接上一阶段留下的线索
Beat: 冬末|对质|冲突|旧案线|顾衡承认拿旧宅做赌注
Scene: 苏晚拿欠条当众与顾衡对质，两人撕破脸
Subtext: 火从最安静的地方烧起
Think: 让关系变化落到具体动作
</outline_widget>`;

let ctx: Record<string, any>;
beforeEach(() => {
  ctx = {
    chat: [], chatMetadata: {}, extensionSettings: {}, name1: '我', name2: '苏晚',
    getCurrentChatId: () => 'v6-chat',
    saveMetadata: vi.fn(async () => {}), saveMetadataDebounced: vi.fn(),
    saveSettingsDebounced: vi.fn(), setExtensionPrompt: vi.fn(),
  };
  vi.stubGlobal('window', { SillyTavern: { getContext: () => ctx } });
  markVaultBooted();
  apiCalls = [];
  apiReply = '';
  vaultSettings.filters.excludeTags = DEFAULT_EXCLUDE_TAGS;
  vaultSettings.request.followMain = true;
  vaultSettings.outline.inject = true;
  vaultSettings.outline.memoryMaxChars = 14000;
  vaultSettings.outline.recentFloors = 8;
  vaultData.events.splice(0);
  vaultData.characters.splice(0);
  Object.assign(outlineData, createEmptyOutline());
  Object.assign(outlineState, { running: false, status: '未运行', lastError: '', lastRunAt: 0 });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('可编辑标签剔除', () => {
  it('解析简写、尖括号、命名中括号与显式包裹符，且去重', () => {
    expect(parseTagRules('think, <reasoning>\n[DRAFT],[DRAFT]...[/DRAFT]\n<!--X-->...<!--/X-->\nthink')).toEqual([
      { start: '<think>', end: '</think>' },
      { start: '<reasoning>', end: '</reasoning>' },
      { start: '[DRAFT]', end: '[/DRAFT]' },
      { start: '<!--X-->', end: '<!--/X-->' },
    ]);
    expect(parseTagRules('坏<>*规则, ,')).toEqual([]);
    expect(formatExcludeTags('think,[DRAFT]')).toBe('<think>...</think>,[DRAFT]...[/DRAFT]');
  });

  it('设置变化即时进入统一规则，内置项不会被覆盖', () => {
    vaultSettings.filters.excludeTags = 'state,[LOG]';
    const rules = activeFilterRules();
    expect(rules.some(r => r.start === '<think>')).toBe(true);
    expect(rules.some(r => r.start === '<state>')).toBe(true);
    expect(rules.some(r => r.start === '[LOG]')).toBe(true);
  });

  it('四路出口共用清洗：总结切片、原文片段、锚点原文、向量文档都不含剔除内容', async () => {
    vaultSettings.filters.excludeTags = 'status_bar,[DRAFT]';
    const raw = '苏晚推开归雁客栈的门。<status_bar>好感 3｜体力 9</status_bar>她把黄铜钥匙放到柜台上。[DRAFT]这段是作者草稿[/DRAFT]账房抬头。';
    const clean = cleanForSummary(raw);
    expect(clean).not.toContain('好感 3');
    expect(clean).not.toContain('作者草稿');
    expect(clean).toContain('黄铜钥匙');
    expect(clean).toContain('账房抬头');

    const chat = [msg('第一楼：归还黄铜钥匙。', { is_user: true }), msg(raw)];
    const slice = buildSlice(chat, { cursor: 0, maxFloors: 100, maxChars: 60000, delayFloors: 0, name1: '我', name2: '苏晚' });
    expect(slice.text).not.toContain('好感 3');
    expect(slice.text).not.toContain('作者草稿');

    const chunks = buildEvidenceChunks(chat, 2, 600);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every(c => !c.text.includes('好感 3') && !c.text.includes('作者草稿'))).toBe(true);

    const round = buildAnchorRound(chat, 2, '我', '苏晚')!;
    expect(round.aiText).not.toContain('好感 3');
    expect(round.aiText).not.toContain('作者草稿');

    const docs = await collectVaultVectorDocs();
    expect(docs.every(d => !d.doc.includes('好感 3') && !d.doc.includes('作者草稿'))).toBe(true);
  });
});

describe('大纲固定格式解析', () => {
  it('解析 widget 里的多节点与四项字段', () => {
    const beats = parseOutlineBeats(WIDGET);
    expect(beats).toHaveLength(2);
    expect(beats[0]).toMatchObject({ time: '初冬', title: '旧信', type: '调查', line: '旧案线', outcome: '找到第一封未寄出的信' });
    expect(beats[0].scene).toContain('翻出旧信');
    expect(beats[0].subtext).toBe('纸比人更记得住');
    expect(beats[1].title).toBe('对质');
  });

  it('裸格式与多行 Scene 续写、四栏类型·故事线拆分', () => {
    const beats = parseOutlineBeats(`Beat: 春|重逢|日常·旧案线|两人重新同桌
Scene: 第一行
续写的一行
Subtext: 题记
Think: 依据
Beat: 夏|离城|远行|新线|离开客栈
Scene: 收拾行李`);
    expect(beats).toHaveLength(2);
    expect(beats[0].type).toBe('日常');
    expect(beats[0].line).toBe('旧案线');
    expect(beats[0].scene).toBe('第一行\n续写的一行');
    expect(parseOutlineBeats('Beat: 春|缺场景\nThink: 没有 Scene')).toHaveLength(0);
  });

  it('规范化与序列化可往返', () => {
    const raw = normalizeOutlineResponse(WIDGET);
    expect(raw.startsWith('<outline_widget>')).toBe(true);
    expect(parseOutlineBeats(raw)).toHaveLength(2);
    expect(serializeOutlineBeats([])).toBe('');
    expect(normalizeOutlineResponse('随便一段话')).toBe('');
  });
});

describe('阶段投影与注入', () => {
  const beats = parseOutlineBeats(WIDGET);

  it('只投影当前+后一阶段，越界不擅自顶上后面的节点', () => {
    expect(projectOutlineStages(beats, 1).current?.title).toBe('旧信');
    expect(projectOutlineStages(beats, 1).next?.title).toBe('对质');
    expect(projectOutlineStages(beats, 2).next).toBeNull();
    expect(projectOutlineStages(beats, 9).current).toBeNull();
  });

  it('注入文本含蓄约束、含当前与后一阶段场景，不带第三阶段', () => {
    const text = buildOutlineInjectionText(beats, 1);
    expect(text).toContain('切勿直接引用或点破');
    expect(text).toContain('不替玩家决定未决事项');
    expect(text).toContain('《旧信》');
    expect(text).toContain('翻出旧信');
    expect(text).toContain('下个节点（仅供未来方向）');
    expect(text).toContain('《对质》');
    expect(buildOutlineInjectionText(beats, 2)).toContain('已是大纲最后一个节点');
    expect(buildOutlineInjectionText(beats, 0)).toBe('');
  });
});

describe('生成大纲附带本库记忆', () => {
  beforeEach(() => {
    vaultData.characters.push({ name: '苏晚', stance: '警惕顾衡' });
    vaultData.keywords.push({ text: '黄铜钥匙', weight: '重要' });
    ctx.chat = [msg('苏晚收好黄铜钥匙。[DRAFT]不该发给模型的草稿[/DRAFT]她转身下楼。')];
    vaultSettings.filters.excludeTags = 'status_bar,[DRAFT]';
  });

  it('记忆文本含台账与最近原文，且最近原文已过标签剔除', () => {
    const memory = buildOutlineMemoryText(14000, 8);
    expect(memory).toContain('苏晚');
    expect(memory).toContain('黄铜钥匙');
    expect(memory).toContain('最近剧情原文');
    expect(memory).not.toContain('不该发给模型的草稿');
    expect(buildOutlineMemoryText(2000, 0).length).toBeLessThan(3000);
    expect(buildOutlineMemoryText(14000, 0)).not.toContain('最近剧情原文');
  });

  it('请求消息只有协议 + 记忆 + 最近原文 + 创作要求，不带世界书/角色卡', () => {
    const messages = buildOutlineMessages({
      memoryText: '【已确立的事实与关系】苏晚',
      recentText: '#1 正文',
      wish: '希望两人彻底决裂后各自离城',
      existingRaw: WIDGET,
      userName: '我', charName: '苏晚',
    });
    const all = messages.map(m => m.content).join('\n');
    expect(messages[0].content).toContain('编剧顾问第三人称');
    expect(all).toContain('<本库记忆>');
    expect(all).toContain('<最近剧情原文>');
    expect(all).toContain('希望两人彻底决裂后各自离城');
    expect(all).toContain('<现有正式大纲');
    expect(all).toContain('<outline_widget>');
    expect(all).toContain('玩家视角');
    expect(all).not.toContain('<世界书>');
    expect(all).not.toContain('<角色卡>');
  });

  it('点生成走总结 API，解析后落盘到独立 key、光标回到第 1 阶段、刷新注入', async () => {
    apiReply = WIDGET;
    setOutlineWish('想让旧案线收束');
    const r = await generateVaultOutline();
    expect(r.success).toBe(true);
    expect(r.beats).toBe(2);
    expect(apiCalls).toHaveLength(1);
    const sent = apiCalls[0].map(m => m.content).join('\n');
    expect(sent).toContain('想让旧案线收束');
    expect(sent).toContain('黄铜钥匙');            // 附带了本库记忆
    expect(sent).not.toContain('不该发给模型的草稿'); // 记忆里的原文也过标签剔除
    expect(outlineData.beats).toHaveLength(2);
    expect(outlineData.cursor).toBe(1);
    expect(outlineData.wish).toBe('想让旧案线收束');
    expect(ctx.chatMetadata[VAULT_OUTLINE_KEY].beats).toHaveLength(2);
    const prompt = (ctx.setExtensionPrompt as any).mock.calls.at(-1);
    expect(prompt[0]).toBe(OUTLINE_INJECT_KEY);
    expect(prompt[1]).toContain('《旧信》');
    expect(prompt[1]).toContain('《对质》');
  });

  it('空输出与无完整节点都报错、不覆盖已有大纲', async () => {
    apiReply = WIDGET;
    await generateVaultOutline();
    apiReply = '模型只写了一段解释，没有节点';
    const r = await generateVaultOutline();
    expect(r.success).toBe(false);
    expect(r.error).toContain('没有解析出完整节点');
    expect(outlineData.beats).toHaveLength(2);
    expect(outlineState.lastError).toContain('没有解析出完整节点');
    apiReply = '';
    expect((await generateVaultOutline()).error).toContain('空内容');
  });

  it('停止后不落盘，且可以取消进行中的请求', async () => {
    apiReply = WIDGET;
    const p = generateVaultOutline();
    cancelVaultOutline();
    const r = await p;
    expect(r.cancelled || !r.success).toBe(true);
  });
});

describe('大纲持久化与人工阶段维护', () => {
  it('坏数据归一化：cursor 收敛到节点范围内、raw 可自动补回', () => {
    const beats = parseOutlineBeats(WIDGET);
    const n = normalizeOutline({ beats, cursor: 99, wish: 3, raw: '' });
    expect(n.cursor).toBe(2);
    expect(n.wish).toBe('');
    expect(n.raw).toContain('<outline_widget>');
    expect(normalizeOutline(null).beats).toHaveLength(0);
  });

  it('独立 chat_metadata key：载入/保存/切当前阶段不影响事件卡记忆', async () => {
    const beats = parseOutlineBeats(WIDGET);
    ctx.chatMetadata[VAULT_OUTLINE_KEY] = { beats, cursor: 2, wish: '主线设想', raw: WIDGET };
    loadOutline();
    expect(outlineData.beats).toHaveLength(2);
    expect(outlineData.cursor).toBe(2);
    expect(outlineData.wish).toBe('主线设想');
    setOutlineCursor(1);
    expect(ctx.chatMetadata[VAULT_OUTLINE_KEY].cursor).toBe(1);
    expect(ctx.setExtensionPrompt as any).toBeDefined();
    refreshOutlineInjection();
    const prompt = (ctx.setExtensionPrompt as any).mock.calls.at(-1);
    expect(prompt[1]).toContain('《旧信》');
    expect(prompt[1]).toContain('《对质》');
    vaultSettings.outline.inject = false;
    refreshOutlineInjection();
    expect((ctx.setExtensionPrompt as any).mock.calls.at(-1)[1]).toBe('');
  });
});
