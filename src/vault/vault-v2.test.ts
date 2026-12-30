/**
 * 第二轮改造的回归测试：有向关系网、重要物品收紧、自动隐藏、管理页数据操作。
 * 与 vault.test.ts 分开，避免用例之间共享 reactive 单例造成隐式耦合。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { STMessage } from '@/st/context';
import {
  MAX_IMPORTANT_ITEMS, looksTrivialItem, mergeVaultParsed, parseVaultOutput,
} from './parse';
import {
  applyPackage, buildPackage, normalizeVaultData, parsePackage, removeKeyword,
  resetVault, upsertKeyword, vaultData,
} from './store';
import { coalesceRanges, countVaultHidden, planVaultHidden, syncVaultHidden } from './hide';
import { buildVaultMemoryText } from './inject';
import {
  VAULT_FORMAT_PROMPT, VAULT_SYSTEM_PROMPT, buildVaultMessages, formatExistingSummary,
} from './prompt';
import { createEmptyVault } from './types';
import { markVaultBooted, vaultSettings } from './settings';

const O = {
  startFloor: 21, endFloor: 21, allowedFloors: [21],
  existingEventIds: new Set<string>(), nextEventNumber: 1, batchId: 'batch-1',
};

function msg(mes: string, extra: Record<string, unknown> = {}, is_system = false): STMessage {
  return { name: '角色', is_user: false, is_system, mes, extra };
}

/** 把 window.SillyTavern.getContext 指到一份可控的假聊天上下文。 */
function stubContext(overrides: Record<string, unknown> = {}) {
  const ctx: Record<string, any> = {
    chat: [], chatMetadata: {}, name1: '我', name2: '她',
    getCurrentChatId: () => 'chat-1',
    saveMetadata: vi.fn(async () => {}), saveMetadataDebounced: vi.fn(),
    saveChat: vi.fn(async () => {}), reloadCurrentChat: vi.fn(async () => {}),
    executeSlashCommandsWithOptions: vi.fn(async () => {}),
    setExtensionPrompt: vi.fn(),
    ...overrides,
  };
  vi.stubGlobal('window', { SillyTavern: { getContext: () => ctx } });
  markVaultBooted();
  return ctx;
}

afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(vaultData, createEmptyVault());
  vaultSettings.ui.hideSummarized = true;
  vaultSettings.ui.keepVisible = 6;
});

describe('关系网：单向边，一个恨一个爱各自成边', () => {
  const raw = JSON.stringify({
    events: [],
    relationUpdates: [
      { a: '苏晚', b: '顾衡', label: '旧识', trend: '厌恶', attitude: '认定他赌上母亲旧宅，已不信任他', note: '当众拍欠条' },
      { a: '顾衡', b: '苏晚', label: '旧识', trend: '亲密', attitude: '明知被怨恨仍护着她', note: '替她挡下赌客' },
      { a: '顾衡', b: '我', label: '合作', trend: '陌生', attitude: '只是被临时拉来帮忙' },
      { a: '我', b: '顾衡', label: '合作', trend: '投缘', attitude: '觉得此人可信' },
    ],
  });

  it('解析保留方向、态度与依据，不合并反向边', () => {
    const p = parseVaultOutput(raw, O);
    expect(p.relations).toHaveLength(4);
    expect(p.relations[0]).toMatchObject({ a: '苏晚', b: '顾衡', trend: '厌恶' });
    expect(p.relations[0].attitude).toContain('不信任');
    expect(p.relations[1]).toMatchObject({ a: '顾衡', b: '苏晚', trend: '亲密' });
    expect(p.relations[1].attitude).not.toBe(p.relations[0].attitude);
    const d = createEmptyVault();
    mergeVaultParsed(d, p, 21);
    expect(d.relations.filter(r => r.a === '苏晚' || r.a === '顾衡')).toHaveLength(3);
  });

  it('同方向同称谓的后续批次覆盖，而不是追加重复边', () => {
    const d = createEmptyVault();
    mergeVaultParsed(d, parseVaultOutput(raw, O), 21);
    const again = parseVaultOutput(JSON.stringify({
      events: [], relationUpdates: [{ a: '苏晚', b: '顾衡', label: '旧识', trend: '破裂', attitude: '彻底决裂' }],
    }), O);
    mergeVaultParsed(d, again, 25);
    const edges = d.relations.filter(r => r.a === '苏晚' && r.b === '顾衡' && r.label === '旧识');
    expect(edges).toHaveLength(1);
    expect(edges[0].trend).toBe('破裂');
  });

  it('提示词、已有总结与注入都明确「单向」，并给出爱恨不对称示例与七档刻度', () => {
    expect(VAULT_SYSTEM_PROMPT).toContain('有向');
    expect(VAULT_FORMAT_PROMPT).toContain('主角对角色');
    expect(VAULT_FORMAT_PROMPT).toContain('破裂|厌恶|反感|陌生|投缘|亲密|交融');
    expect(VAULT_FORMAT_PROMPT).toContain('"trend":"亲密"');
    expect(VAULT_FORMAT_PROMPT).toContain('significance 必填');
    const d = createEmptyVault();
    mergeVaultParsed(d, parseVaultOutput(raw, O), 21);
    expect(formatExistingSummary(d)).toContain('苏晚 → 顾衡');
    expect(buildVaultMemoryText(d)).toContain('认定他赌上母亲旧宅');
    expect(buildVaultMemoryText(d)).toContain('勿据此推断反向态度');
  });

  it('旧版无向关系在规整与导入时自动拆成双向，且提示可修正', () => {
    const d = normalizeVaultData({ relations: [{ a: '苏晚', b: '顾衡', label: '旧识', trend: '疏远' }] }, 80);
    expect(d.relationsVersion).toBe(2);
    expect(d.relations).toHaveLength(2);
    expect(d.relations[1]).toMatchObject({ a: '顾衡', b: '苏晚', migrated: true });
    const legacy: any = { ...buildPackage({ ...createEmptyVault(), relations: [{ a: '苏晚', b: '顾衡', label: '旧识' }] }, { length: 80 }), version: 1 };
    delete legacy.data.relationsVersion; // 旧版没有这个字段
    const res = parsePackage(legacy, 80);
    expect(res.ok).toBe(true);
    expect(res.data!.relations).toHaveLength(2);
    expect(res.summary!.fixed.join('')).toContain('拆成双向');
  });
});

describe('重要物品：只收信物类，不抄全部道具', () => {
  it('无描述无剧情作用的陈设类名称被过滤，信物不被误杀', () => {
    expect(looksTrivialItem('茶杯')).toBe(true);
    expect(looksTrivialItem('木桌')).toBe(true);
    expect(looksTrivialItem('木桌', '刻着名字的红木桌')).toBe(false); // 有描述就不误杀
    expect(looksTrivialItem('杯子', '', '')).toBe(true);
    expect(looksTrivialItem('杯子', '', '母亲留下的杯子')).toBe(false);
    expect(looksTrivialItem('黄铜钥匙')).toBe(false);
    expect(looksTrivialItem('旧雨伞')).toBe(false);
  });

  it('解析读入 significance、丢掉背景道具，且每批有硬上限', () => {
    const items = [
      { name: '茶杯' },
      ...Array.from({ length: MAX_IMPORTANT_ITEMS + 2 }, (_, i) => ({
        name: `关键物${i}`, significance: `推动第 ${i} 段剧情`, floors: [21],
      })),
    ];
    const p = parseVaultOutput(JSON.stringify({ events: [], itemUpdates: items }), O);
    expect(p.items).toHaveLength(MAX_IMPORTANT_ITEMS);
    expect(p.items.every(i => !!i.significance)).toBe(true);
    expect(p.items.some(i => i.name === '茶杯')).toBe(false);
    const d = createEmptyVault();
    mergeVaultParsed(d, p, 21);
    expect(buildVaultMemoryText(d)).toContain('剧情作用：推动第 0 段剧情');
  });

  it('提示词明确只写影响剧情或关系的关键物件', () => {
    expect(VAULT_FORMAT_PROMPT).toContain('信物');
    expect(VAULT_FORMAT_PROMPT).toContain('不记');
    expect(VAULT_FORMAT_PROMPT).toContain('最多 6 件');
  });
});

describe('自动隐藏已总结原文', () => {
  it('边界 = cursor - 最近可见楼数，只隐藏范围内的楼', () => {
    const chat = Array.from({ length: 30 }, (_, i) => msg(`第${i + 1}楼`));
    const plan = planVaultHidden(chat, 20, 6, true);
    expect(plan.hiddenEnd).toBe(14);
    expect(plan.hide).toEqual(Array.from({ length: 14 }, (_, i) => i));
    expect(plan.unhide).toEqual([]);
    expect(planVaultHidden(chat, 20, 6, false).hiddenEnd).toBe(0);
  });

  it('已隐藏的楼在边界缩小时要恢复，原生系统楼不碰', () => {
    const chat = Array.from({ length: 10 }, (_, i) => msg(`第${i + 1}楼`, { vault_hidden: i < 8 }, i < 8));
    chat[2].extra = { type: 'narrator' };
    const plan = planVaultHidden(chat, 6, 2, true);
    expect(plan.unhide).toEqual([4, 5, 6, 7]);
    expect(plan.hide).toEqual([]);
    expect(plan.hiddenEnd).toBe(4);
    const sys = planVaultHidden([msg('系统楼', { type: 'narrator' }, true)], 1, 0, true);
    expect(sys.hide).toEqual([]);
  });

  it('连续区间合并，减少 /hide 调用', () => {
    expect(coalesceRanges([0, 1, 2, 4, 4, 7])).toEqual([[0, 2], [4, 4], [7, 7]]);
  });

  it('同步走 /hide 并打私有标记，计数可查', async () => {
    const chat = Array.from({ length: 12 }, (_, i) => msg(`第${i + 1}楼`));
    const exec = vi.fn(async () => {});
    stubContext({ chat, executeSlashCommandsWithOptions: exec });
    Object.assign(vaultData, createEmptyVault(), { cursor: 10 });
    vaultSettings.ui.keepVisible = 2;
    const r = await syncVaultHidden();
    expect(r.hidden).toBe(8);
    expect(exec).toHaveBeenCalledWith('/hide 0-7');
    expect(countVaultHidden(chat)).toBe(8);
    expect(chat.slice(0, 8).every(m => m.extra?.vault_hidden === true)).toBe(true);
  });

  it('cursor 回退后同步会 /unhide 越界的楼', async () => {
    const chat = Array.from({ length: 12 }, (_, i) => msg(`第${i + 1}楼`, { vault_hidden: i < 8 }, i < 8));
    const exec = vi.fn(async () => {});
    stubContext({ chat, executeSlashCommandsWithOptions: exec });
    Object.assign(vaultData, createEmptyVault(), { cursor: 6 });
    vaultSettings.ui.keepVisible = 2;
    const r = await syncVaultHidden();
    expect(r.shown).toBe(4);
    expect(exec).toHaveBeenCalledWith('/unhide 4-7');
    expect(countVaultHidden(chat)).toBe(4);
  });
});

describe('主角弧光与关键词展示', () => {
  it('请求协议里带主角名与「主角也要记弧光」的约定，但不带角色卡/世界书正文', () => {
    const msgs = buildVaultMessages({
      existingSummary: '', newHistoryText: '#1 【林越】我决定不再回避', historyRange: '第 1 楼',
      existingEventCount: 0, protagonistName: '林越',
    });
    const all = msgs.map(m => m.content).join('\n');
    expect(all).toContain('主角的正式名是「林越」');
    expect(all).toContain('主角在认知、态度或处境上有阶段性推进时也要写 arcUpdates');
    expect(all).not.toContain('世界书');
    expect(VAULT_FORMAT_PROMPT).toContain('主角（玩家角色）同样适用');
  });

  it('关键词进注入文本，且面板可用 mutator 增删改', () => {
    stubContext();
    const d = createEmptyVault();
    d.keywords.push({ text: '旧宅', weight: '核心' });
    expect(buildVaultMemoryText(d)).toContain('[剧情标签] 旧宅（核心）');
    applyPackage(d);
    upsertKeyword('决裂', '重要');
    expect(vaultData.keywords.map(k => k.text)).toEqual(['旧宅', '决裂']);
    upsertKeyword('决裂', '核心');
    expect(vaultData.keywords[1].weight).toBe('核心');
    removeKeyword('旧宅');
    expect(vaultData.keywords.map(k => k.text)).toEqual(['决裂']);
  });
});

describe('删档与重新导入', () => {
  it('删档清掉 chat_metadata 的 key 与内存镜像，再导入可原样还原游标与来源楼层', async () => {
    const ctx = stubContext();
    const d = createEmptyVault();
    d.cursor = 25;
    d.events.push({
      id: 'evt-1', title: '交还钥匙', timeLabel: '第一日', summary: '苏晚交还钥匙 (#21-22)',
      participants: ['苏晚'], memoryRole: '状态变化', causedBy: [], sourceFloors: [21, 22],
      batchId: 'b1', addedAt: 22,
    });
    d.relations.push({ a: '苏晚', b: '顾衡', label: '旧识', trend: '厌恶', attitude: '不信任他' });
    d.items.push({ name: '黄铜钥匙', significance: '断绝往来的凭证', floors: [21] });
    const pkg = buildPackage(d, { length: 80 });
    applyPackage(d);
    expect(ctx.chatMetadata.baibai_book_vault).toBeDefined();
    expect(vaultData.cursor).toBe(25);

    resetVault();
    expect(ctx.chatMetadata.baibai_book_vault).toBeUndefined();
    expect(vaultData.cursor).toBe(0);
    expect(vaultData.events).toHaveLength(0);

    const res = parsePackage(pkg, 80);
    expect(res.ok).toBe(true);
    applyPackage(res.data!);
    expect(vaultData.cursor).toBe(25);
    expect(vaultData.events[0].sourceFloors).toEqual([21, 22]);
    expect(vaultData.relations[0]).toMatchObject({ a: '苏晚', b: '顾衡', trend: '厌恶', attitude: '不信任他' });
    expect(vaultData.items[0].significance).toBe('断绝往来的凭证');
    expect(ctx.saveMetadata).toHaveBeenCalled();
  });
});
