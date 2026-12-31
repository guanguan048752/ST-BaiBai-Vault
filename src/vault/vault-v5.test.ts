/**
 * 第五轮改造：召回可观测性、锚点失败诊断、向量一键补齐、最近 N 楼保护、小白盒记忆导入。
 * 外部请求全部 mock，不发真实网络。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { STMessage } from '@/st/context';

vi.mock('@/memory/vector/embed', async importOriginal => {
  const orig = await importOriginal<Record<string, unknown>>();
  return {
    ...orig,
    fetchWithTimeoutRetry: vi.fn(async (url: string, init: any) => {
      if (String(url).includes('/rerank')) throw new Error('rerank 端点 503');
      const body = JSON.parse(String(init?.body ?? '{}'));
      const input: string[] = Array.isArray(body?.input) ? body.input : [];
      return {
        ok: true,
        text: async () => '',
        json: async () => ({ data: input.map((_t, i) => ({ index: i, embedding: [1, 0, 0] })) }),
      };
    }),
  };
});

import { buildQuery, capQueryTerms, collectVaultVectorDocs, runVaultRecall, vaultRecallDebug } from './recall';
import { markVaultBooted, vaultSettings } from './settings';
import {
  anchorFailureReason, anchorHash, anchorStats, buildAnchorRound, planAnchorGeneration,
  saveAnchorRecord, type AnchorFloorRecord,
} from './anchors';
import { buildEvidenceChunks } from './evidence';
import {
  generateVaultVectors, missingVectorDocs, vectorKey, vectorRuntime, vectorStats,
} from './vectors';
import { putVaultKV, VECTOR_STORE } from './idb';
import {
  convertMemoryVault, convertStateAtoms, mergeVaultData, parseFloorMarker, readMemoryVaultChat,
} from './import-memory';
import { createEmptyVault } from './types';
import { vaultData } from './store';

const msg = (mes: string, opts: Partial<STMessage> = {}): STMessage => ({
  name: '苏晚', is_user: false, is_system: false, mes, extra: {}, ...opts,
});

let ctx: Record<string, any>;
beforeEach(() => {
  ctx = {
    chat: [], chatMetadata: {}, extensionSettings: {}, name1: '我', name2: '苏晚',
    getCurrentChatId: () => 'v5-chat',
    saveMetadata: vi.fn(async () => {}), saveSettingsDebounced: vi.fn(),
    setExtensionPrompt: vi.fn(),
  };
  vi.stubGlobal('window', { SillyTavern: { getContext: () => ctx } });
  markVaultBooted();
  vaultData.events.splice(0);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('查询词上限与关卡口径', () => {
  it('实体整词优先，普通二元词按最近正文词频截断', () => {
    const data = createEmptyVault();
    const diverse = Array.from({ length: 400 }, (_v, i) => String.fromCharCode(0x4e00 + i)).join('');
    const terms = ['§苏晚', ...Array.from({ length: 200 }, (_v, i) => `词${i}`)];
    expect(capQueryTerms(terms, diverse, 10)).toContain('§苏晚');
    expect(capQueryTerms(terms, diverse, 10)).toHaveLength(10);
    expect(capQueryTerms(terms, diverse, 0)).toHaveLength(1);
    expect(capQueryTerms(['甲', '乙'], diverse, 1000)).toEqual(['甲', '乙']);
  });

  it('buildQuery 保留原始词数并受 queryTermsMax 约束', () => {
    configureForQuery();
    const recent = Array.from({ length: 400 }, (_v, i) => String.fromCharCode(0x4e00 + i)).join('') + '苏晚';
    const raw = buildQuery(createEmptyVault(), recent);
    const capped = buildQuery(createEmptyVault(), recent, 25);
    expect(raw.rawTermCount).toBeGreaterThan(100);
    expect(capped.terms.length).toBeLessThanOrEqual(25);
    expect(capped.rawTermCount).toBe(raw.rawTermCount);
  });
});

function configureForQuery(): void { /* 查询构造关不依赖词表配置，留作可读性占位 */ }

describe('自动隐藏与原文证据层', () => {
  it('Vault 隐藏过的楼仍参与原文证据召回，原生系统楼仍被排除', () => {
    const chat: STMessage[] = [
      msg('已总结的旧原文：她在归雁客栈归还黄铜钥匙。', { is_system: true, extra: { vault_hidden: true } }),
      msg('系统提示', { is_system: true, extra: { type: 'system' } }),
      msg('正常窗口外原文：她把钥匙收进布袋。'),
      msg('窗口内'),
    ];
    const chunks = buildEvidenceChunks(chat, 4, 600);
    expect(chunks.map(c => c.floor)).toEqual([1, 3]);
    expect(chunks[0].text).toContain('归还黄铜钥匙');
  });
});

describe('锚点失败诊断与重试', () => {
  const chat: STMessage[] = [
    msg('第一楼'), msg('玩家发言', { name: '我', is_user: true }),
    msg('第三楼'), msg('玩家发言', { name: '我', is_user: true }),
    msg('第五楼'), msg('玩家发言', { name: '我', is_user: true }),
    msg('第七楼'),
  ];
  const rec = (floor: number, status: AnchorFloorRecord['status'], hash = ''): AnchorFloorRecord =>
    ({ chatId: 'v5-chat', floor, hash, anchors: [], at: Date.now(), status });

  it('失败楼重试、导入楼不被反复重算、正文没变的成功楼跳过', () => {
    const round5 = buildAnchorRound(chat, 5, '我', '苏晚')!;
    const records = new Map<number, AnchorFloorRecord>([
      [3, rec(3, 'imported', 'imported')],
      [5, rec(5, 'fail', anchorHash(round5))],
      [7, rec(7, 'ok', anchorHash(buildAnchorRound(chat, 7, '我', '苏晚')!))],
    ]);
    const plan = planAnchorGeneration(chat, records, { maxFloors: 1000, name1: '我', name2: '苏晚' });
    expect(plan).not.toContain(3);
    expect(plan).toContain(5);
    expect(plan).not.toContain(7);
    expect(plan).toContain(1);
  });

  it('失败原因文本保留 HTTP 状态并可读', () => {
    expect(anchorFailureReason(new Error('L0 API 429: rate limit exceeded'))).toContain('429');
    expect(anchorFailureReason('超时')).toBe('超时');
    expect(anchorFailureReason(null)).toContain('null');
  });

  it('失败楼写进库后统计能读到楼层与原因', async () => {
    await saveAnchorRecord({
      chatId: 'v5-chat', floor: 5, hash: 'x', anchors: [], at: Date.now(),
      status: 'fail', error: 'L0 API 429: 限流', attempts: 3,
    });
    const s = await anchorStats('v5-chat', chat);
    expect(s.failed).toBeGreaterThanOrEqual(1);
    expect(s.failures.some(f => f.floor === 5 && f.reason.includes('429'))).toBe(true);
    expect(s.built).toBe(0);
    expect(s.missing).toBeGreaterThanOrEqual(3);
  });
});

describe('向量运行状况与一键补齐', () => {
  it('统计缓存覆盖、只补齐缺失文档并写回缓存', async () => {
    vaultSettings.recall.embedding.key = 'sk-v5-test';
    const docs = [{ id: 'evt-1', doc: '甲' }, { id: 'evt-2', doc: '乙' }];
    const k = vectorKey('v5-chat', docs[0]);
    await putVaultKV(VECTOR_STORE, k, [1, 0, 0]);
    const s = await vectorStats(docs);
    expect(s.total).toBe(2);
    expect(s.cached).toBe(1);
    expect(s.missing).toBe(1);
    expect(s.byGroup.evt.missing).toBe(1);
    expect(s.keyMask).toContain('Key');
    expect((await missingVectorDocs(docs)).map(d => d.id)).toEqual(['evt-2']);

    const r = await generateVaultVectors(docs);
    expect(r.ok).toBe(true);
    expect(r.done).toBe(1);
    expect((await vectorStats(docs)).cached).toBe(2);
    expect(vectorRuntime.requests).toBeGreaterThan(0);
    expect(vectorRuntime.lastError).toBe('');
  });

  it('collectVaultVectorDocs 把窗口外原文片段也算进期望文档', async () => {
    ctx.chat = Array.from({ length: 20 }, (_v, i) => msg(
      i < 15 ? `第 ${i + 1} 楼：她提起归雁客栈的黄铜钥匙与欠条。` : '窗口内对话。',
      i < 15 ? { is_system: true, extra: { vault_hidden: true } } : {},
    ));
    vaultSettings.recall.recentWindow = 12;
    vaultSettings.recall.evidence.enabled = true;
    vaultSettings.recall.gates.dense = true;
    vaultSettings.anchors.enabled = true;
    const docs = await collectVaultVectorDocs();
    expect(docs.some(d => d.id.startsWith('ev-'))).toBe(true);
    expect(docs.every(d => !d.id.startsWith('ev-') || /^#\d+/.test(d.doc))).toBe(true);
  });

  it('精排关失败时降级原因写进召回调试（不再只进 console）', async () => {
    ctx.chat = Array.from({ length: 18 }, (_v, i) => msg(`第 ${i + 1} 楼：归雁客栈的黄铜钥匙。`, { is_user: !!(i % 2) }));
    Object.assign(vaultSettings.recall, { enabled: true, useVector: true, cache: false, minFloors: 4, recentWindow: 12 });
    vaultSettings.recall.embedding.key = 'sk-v5-test';
    vaultSettings.recall.gates.rerank = true;
    Object.assign(vaultSettings.anchors, { enabled: false, includeInRecall: false, useVector: false, diffusion: false });
    vaultSettings.recall.evidence.enabled = false;
    vaultData.events.push({
      id: 'evt-1', title: '旧事', timeLabel: '', summary: '归雁客栈的黄铜钥匙 (#1-2)',
      participants: ['苏晚'], memoryRole: '具体经历', causedBy: [],
      sourceFloors: [1, 2], batchId: 'test', addedAt: 2,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await runVaultRecall();
    warn.mockRestore();
    expect(vaultRecallDebug.errors.some(e => e.scope.includes('精排') && e.message.includes('503'))).toBe(true);
    expect(vaultRecallDebug.status).toContain('召回完成');
  });
});

describe('MemoryVault 记忆导入', () => {
  const atoms = [
    { atomId: 'atom-2-0', floor: 2, source: 'ai', semantic: '她在归雁客栈把黄铜钥匙还给赵岚，说明伞柄裂纹借来时就有。', edges: [{ s: '苏晚', t: '赵岚', r: '归还黄铜钥匙' }], where: '归雁客栈', quality: 0.8 },
    { atomId: 'atom-4-0', floor: 4, semantic: '程遥在修车铺拿出维修收据，要求孟川免费返修。', edges: [], where: '修车铺', quality: 0.6 },
  ];
  const chatJson = {
    keywords: [{ text: '欠条', weight: '核心' }],
    events: [
      { id: 'e1', title: '酒馆拍欠条', timeLabel: '2026年6月12日', summary: '苏晚在黑鹭酒馆把欠条拍到顾衡胸口。 (#3-5)', participants: ['苏晚', '顾衡'], memoryRole: '状态变化', causedBy: [], _addedAt: 4 },
      { id: 'e2', title: '归还钥匙', timeLabel: '次日', summary: '苏晚把黄铜钥匙还给赵岚。 (#8)', participants: ['苏晚', '赵岚'], memoryRole: '具体经历', causedBy: ['e1'], _addedAt: 7 },
    ],
    characters: { main: [{ name: '苏晚' }, { name: '顾衡' }] },
    characterAliases: [{ to: '苏晚', from: ['晚晚', '苏姑娘'], evidence: '同一人' }],
    arcs: [{ name: '苏晚', trajectory: '开始信任同伴', progress: 0.42, moments: [{ text: '交出备用钥匙' }] }],
    facts: [
      { s: '苏晚', p: '对顾衡的看法', o: '不再信任他拿母亲旧宅做赌注', trend: '破裂' },
      { s: '苏晚', p: '身体特征', o: '左腕有旧伤', isState: true },
    ],
  };

  it('从当前聊天投影读出存档并完整转换（含游标、因果、有向关系、锚点）', () => {
    const metadata = { extensions: { LittleWhiteBox: {
      storySummary: { json: chatJson, lastSummarizedMesId: 9 }, stateAtoms: atoms,
    } } };
    const raw = readMemoryVaultChat(metadata);
    expect(raw).toBeTruthy();
    const r = convertMemoryVault(raw, 20);
    expect(r.ok).toBe(true);
    expect(r.source).toBe('chat');
    const d = r.data!;
    expect(d.cursor).toBe(10);
    expect(d.events.map(e => e.sourceFloors)).toEqual([[3, 5], [8, 8]]);
    expect(d.events[1].causedBy).toEqual([d.events[0].id]);
    expect(d.events[0].summary).toContain('(#3-5)');
    expect(d.characters.find(c => c.name === '苏晚')?.aliases).toEqual(['晚晚', '苏姑娘']);
    expect(d.relations).toHaveLength(1);
    expect(d.relations[0]).toMatchObject({ a: '苏晚', b: '顾衡', trend: '破裂', attitude: '不再信任他拿母亲旧宅做赌注' });
    expect(d.characters.find(c => c.name === '苏晚')?.condition).toContain('身体特征');
    expect(d.arcs[0].progress).toBe(42);
    expect(r.anchors?.map(a => a.floor)).toEqual([3, 5]);
    expect(r.anchors?.[0].id).toBe('atom-3-0');
    expect(r.stats?.cursorEstimated).toBe(false);
    expect(r.warnings.some(w => w.includes('地点'))).toBe(true);
  });

  it('上游导出包丢楼层/游标时按序号估算并明确提示', () => {
    const pkg = {
      type: 'LittleWhiteBoxStorySummaryMemory', version: 1, exportedAt: '2026-01-01',
      data: {
        ...chatJson,
        events: chatJson.events.map(({ _addedAt, ...e }) => ({ ...e, summary: e.summary.replace(/\s*\(#[\d-]+\)\s*$/, '') })),
        facts: chatJson.facts.map(f => ({ 人物名字: f.s, 种类: f.p, 描述: f.o, 趋势: (f as any).trend ?? '' })),
      },
    };
    const r = convertMemoryVault(pkg, 40);
    expect(r.ok).toBe(true);
    expect(r.source).toBe('package');
    expect(r.stats?.cursorEstimated).toBe(true);
    expect(r.warnings.some(w => w.includes('估算'))).toBe(true);
    expect(r.data!.relations[0].b).toBe('顾衡');
    expect(r.data!.events[0].sourceFloors[0]).toBe(1);
    expect(r.anchors).toEqual([]);
  });

  it('parseFloorMarker 与 stateAtoms 转换的边界', () => {
    expect(parseFloorMarker('一件事 (#12-15)')).toEqual([12, 15]);
    expect(parseFloorMarker('一件事（#7）')).toEqual([7, 7]);
    expect(parseFloorMarker('无标记')).toBeNull();
    expect(convertStateAtoms(atoms, 4).map(a => a.floor)).toEqual([3]);
    expect(convertStateAtoms([{ floor: 9, semantic: '太短' }], 20)).toEqual([]);
  });

  it('合并模式不与现有事件撞 id、不重复关系/人物，游标取较大值', () => {
    const cur = createEmptyVault();
    cur.cursor = 12;
    cur.events.push({
      id: 'evt-1', title: '原有的卡', timeLabel: '', summary: '原有内容 (#2)', participants: [],
      memoryRole: '具体经历', causedBy: [], sourceFloors: [2, 2], batchId: 'x', addedAt: 2,
    });
    cur.characters.push({ name: '苏晚', aliases: ['晚晚'] });
    const incoming = convertMemoryVault({ ...chatJson, stateAtoms: [] } as any, 20, 1).data!;
    const merged = mergeVaultData(cur, incoming);
    expect(merged.events.map(e => e.id)).toEqual(['evt-1', 'evt-2', 'evt-3']);
    expect(merged.events[2].causedBy).toEqual(['evt-2']);
    expect(merged.characters).toHaveLength(2);
    expect(merged.characters.find(c => c.name === '苏晚')?.aliases).toEqual(expect.arrayContaining(['晚晚', '苏姑娘']));
    expect(merged.cursor).toBe(12);
    expect(cur.events).toHaveLength(1); // 不改入参
  });
});
