/**
 * 第三轮改造：L0 逐楼锚点、锚点召回关卡、记忆包携带锚点、私有 IndexedDB 兜底。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { STMessage } from '@/st/context';
import {
  ANCHOR_OUTPUT_FORMAT, ANCHOR_SYSTEM_PROMPT, anchorDoc, anchorHash, anchorKey,
  buildAnchorMessages, buildAnchorRound, calcAnchorQuality, clearAnchorRecords, exportAnchors,
  formatAnchorLine, generateVaultAnchors, importAnchors, loadAnchorRecords, parseAnchorResponse,
  planAnchorGeneration, planAnchorRecall, saveAnchorRecord, scoreAnchorLexical, vaultAnchorState,
  type AnchorFloorRecord,
} from './anchors';
import {
  deleteVaultKV, getVaultKV, listVaultKV, putVaultKV, ANCHOR_STORE, vaultHash,
} from './idb';
import { buildPackage, normalizeAnchors, parsePackage, vaultData } from './store';
import { tokenize } from './text';
import { createEmptyVault } from './types';
import { markVaultBooted, vaultSettings } from './settings';

const user = (mes: string): STMessage => ({ name: '我', is_user: true, is_system: false, mes, extra: {} });
const ai = (mes: string): STMessage => ({ name: '苏晚', is_user: false, is_system: false, mes, extra: {} });
const CHAT = [user('把黄铜钥匙还给她'), ai('苏晚接过钥匙，放进抽屉，说裂口是借来时就有的。'), user('那去客栈吧'), ai('两人在归雁客栈门口停住，她把伞收好，没要求赔偿。')];

function stubContext(chat: STMessage[] = CHAT) {
  const ctx: Record<string, any> = {
    chat, chatMetadata: {}, name1: '我', name2: '苏晚',
    getCurrentChatId: () => 'v3-chat',
    saveMetadata: vi.fn(async () => {}), saveMetadataDebounced: vi.fn(),
    setExtensionPrompt: vi.fn(),
  };
  vi.stubGlobal('window', { SillyTavern: { getContext: () => ctx } });
  markVaultBooted();
  return ctx;
}

function anchorJson(scene: string, edges: Array<{ s: string; t: string; r: string }> = [{ s: '我', t: '苏晚', r: '归还黄铜钥匙' }]) {
  return JSON.stringify({ anchors: [{ scene, edges, where: '归雁客栈门口' }] });
}

beforeEach(async () => {
  await clearAnchorRecords('v3-chat');
  Object.assign(vaultAnchorState, { running: false, status: '', done: 0, total: 0, failed: 0, lastRunAt: 0 });
  Object.assign(vaultSettings.anchors, {
    enabled: true, autoAfterSummary: false, includeInRecall: true, useVector: false,
    concurrency: 1, maxFloorsPerRun: 60, lexicalTopK: 30, finalCount: 4, budgetChars: 1800,
  });
  Object.assign(vaultSettings.anchors.api, {
    url: 'https://api.siliconflow.cn/v1', key: 'test-key', model: 'Qwen/Qwen3-8B', timeoutSec: 40,
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(vaultData, createEmptyVault());
});

describe('L0 协议与解析', () => {
  it('一轮只由玩家楼 + 相邻角色楼构成，正文去标签但不裁剪', () => {
    const r = buildAnchorRound([user('你好'), ai('<think>省略</think>她把伞递给我\n第二行动作')], 2, '我', '苏晚');
    expect(r).not.toBeNull();
    expect(r!.userName).toBe('我');
    expect(r!.aiName).toBe('苏晚');
    expect(r!.aiText).toContain('第二行动作');
    expect(r!.aiText).not.toContain('省略');
    expect(buildAnchorRound(CHAT, 1, '我', '苏晚')).toBeNull(); // 玩家楼不单独提取
  });

  it('消息数组只有协议 + 这一轮正文', () => {
    const r = buildAnchorRound(CHAT, 2, '我', '苏晚')!;
    const msgs = buildAnchorMessages(r);
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('system');
    expect(msgs[0].content).toBe(ANCHOR_SYSTEM_PROMPT);
    expect(msgs[1].content).toContain('<round>');
    expect(msgs[1].content).toContain(ANCHOR_OUTPUT_FORMAT);
    expect(msgs[1].content).toContain('黄铜钥匙');
    expect(msgs[1].content).not.toContain('世界书');
    expect(ANCHOR_SYSTEM_PROMPT).toContain('60～180 字');
    expect(ANCHOR_SYSTEM_PROMPT).toContain('edges');
  });

  it('严格校验：最多两张、scene 至少 15 字、edges 最多 3 条、质量分', () => {
    const raw = JSON.stringify({ anchors: [
      { scene: '苏晚在归雁客栈门口把黄铜钥匙还给赵岚，指着伞柄的裂纹说明借来时就有，赵岚确认后收进布袋。', edges: [{ s: '苏晚', t: '赵岚', r: '归还钥匙并说明裂纹' }, { s: 'x', t: 'y', r: '' }], where: '归雁客栈门口' },
      { scene: '程遥在修车铺拿出三天前的维修收据，要求孟川免费返修，两人约定一起查看当天的监控。', edges: [], where: '修车铺' },
      { scene: '多余的第三张卡片不该被采纳，这里写足够长的内容来通过字数检查。', edges: [], where: '' },
      { scene: '太短', edges: [] },
    ] });
    const a = parseAnchorResponse(raw, 21);
    expect(a).toHaveLength(2);
    expect(a[0].id).toBe('atom-21-0');
    expect(a[0].floor).toBe(21);
    expect(a[0].edges).toHaveLength(1);
    expect(a[1].quality).toBeGreaterThan(0);
    expect(calcAnchorQuality('x'.repeat(80), [{}, {}, {}], '客栈')).toBe(1);
    expect(() => parseAnchorResponse('不是 JSON', 21)).toThrow();
    expect(() => parseAnchorResponse('{"x":1}', 21)).toThrow(/anchors/);
    expect(parseAnchorResponse('{"anchors":[]}', 21)).toEqual([]);
  });

  it('原文指纹稳定且随正文变化', () => {
    const r = buildAnchorRound(CHAT, 2, '我', '苏晚')!;
    expect(anchorHash(r)).toBe(anchorHash({ ...r }));
    expect(anchorHash({ ...r, aiText: r.aiText + '改了一句' })).not.toBe(anchorHash(r));
    expect(vaultHash('abc')).toHaveLength(8);
  });
});

describe('增量生成与私有库', () => {
  it('只补缺口；原文变化才重提；单次额度生效', () => {
    const recs = new Map<number, AnchorFloorRecord>();
    expect(planAnchorGeneration(CHAT, recs)).toEqual([2, 4]);
    recs.set(2, { chatId: 'v3-chat', floor: 2, hash: anchorHash(buildAnchorRound(CHAT, 2, '', '')!), anchors: [], at: 1 });
    expect(planAnchorGeneration(CHAT, recs)).toEqual([4]);
    const edited = [...CHAT]; edited[1] = ai('她把钥匙放下后改口说要赔偿，两人争执起来。');
    expect(planAnchorGeneration(edited, recs)).toEqual([2, 4]);
    expect(planAnchorGeneration(CHAT, recs, { maxFloors: 1 })).toEqual([4]);
    expect(planAnchorGeneration(CHAT, recs, { from: 3, to: 4 })).toEqual([4]);
  });

  it('IndexedDB 不可用时走内存兜底，导出/导入/清空按 chatId 隔离', async () => {
    await saveAnchorRecord({ chatId: 'v3-chat', floor: 2, hash: 'h', anchors: parseAnchorResponse(anchorJson('苏晚在归雁客栈门口把黄铜钥匙还给赵岚，赵岚确认后收进布袋。'), 2), at: 1 });
    await saveAnchorRecord({ chatId: 'other-chat', floor: 2, hash: 'h', anchors: parseAnchorResponse(anchorJson('另一份聊天里的场景叙述，跟本聊天完全无关也不该混进来。'), 2), at: 1 });
    const recs = await loadAnchorRecords('v3-chat');
    expect([...recs.keys()]).toEqual([2]);
    expect(anchorKey('v3-chat', 2)).toBe('v3-chat|000002');
    expect(await exportAnchors('v3-chat')).toHaveLength(1);
    expect(await importAnchors('v3-chat', parseAnchorResponse(anchorJson('导入包里带来的场景卡，写回库后应覆盖这一楼的旧锚点。'), 7))).toBe(1);
    expect(await loadAnchorRecords('v3-chat')).toHaveProperty('size', 2);
    await clearAnchorRecords('v3-chat');
    expect((await loadAnchorRecords('v3-chat')).size).toBe(0);
    expect((await loadAnchorRecords('other-chat')).size).toBe(1);
    await clearAnchorRecords('other-chat');
    expect(await getVaultKV(ANCHOR_STORE, anchorKey('v3-chat', 2))).toBeNull();
    await putVaultKV(ANCHOR_STORE, 'probe', 42);
    expect(await getVaultKV<number>(ANCHOR_STORE, 'probe')).toBe(42);
    expect((await listVaultKV<number>(ANCHOR_STORE, 'probe')).length).toBeGreaterThan(0);
    await deleteVaultKV(ANCHOR_STORE, 'probe');
  });

  it('生成走免费 L0 端点、成功记指纹、重复调用不重复请求', async () => {
    stubContext();
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.model).toBe('Qwen/Qwen3-8B');
      expect(body.enable_thinking).toBe(false);
      expect(body.stream).toBe(false);
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: anchorJson('苏晚在归雁客栈门口把黄铜钥匙还给我，确认伞柄的裂纹借来时就有，没要求赔偿。') } }] }) } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    const r1 = await generateVaultAnchors();
    expect(r1).toMatchObject({ ok: true, done: 2, failed: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const r2 = await generateVaultAnchors();
    expect(r2.done).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2); // 指纹命中，零重复调用
    expect((await loadAnchorRecords('v3-chat')).size).toBe(2);
    expect(vaultAnchorState.status).toContain('无需补齐');
  });
});

describe('锚点召回关卡', () => {
  const A = parseAnchorResponse(anchorJson('苏晚在归雁客栈门口把黄铜钥匙还给我，确认伞柄的裂纹借来时就有，没要求赔偿。'), 4);
  const B = parseAnchorResponse(anchorJson('程遥在修车铺拿出三天前的维修收据，要求孟川免费返修，两人一起查看监控。', [{ s: '程遥', t: '孟川', r: '要求免费返修' }]), 9);

  it('词法命中具体物件/地点，比无关锚点得分高', () => {
    const scores = scoreAnchorLexical([...A, ...B], tokenize('黄铜钥匙 归雁客栈'));
    expect(scores.get(A[0].id)!).toBeGreaterThan(scores.get(B[0].id) ?? 0);
    expect(anchorDoc(A[0])).toContain('归还黄铜钥匙');
    expect(formatAnchorLine(A[0])).toContain('#4');
  });

  it('门槛只放窗口外、预算与最终条数生效、命中按楼层升序', () => {
    const anchors = [...A, ...B];
    const query = { text: '黄铜钥匙 归雁客栈', terms: ['黄铜钥匙', '归雁客栈'], people: [], places: ['归雁客栈'], things: [] };
    const r = planAnchorRecall(anchors, query, new Map(), {
      lexicalTopK: 10, finalCount: 1, budgetChars: 1800, windowFrom: 10, entity: true, causal: true,
    });
    expect(r.selected).toHaveLength(1);
    expect(r.selected[0].id).toBe(A[0].id);
    expect(r.gates.map(g => g.name)).toContain('Ⓐ 锚点门槛：窗口外逐楼场景');
    const outside = planAnchorRecall(anchors, query, new Map(), {
      lexicalTopK: 10, finalCount: 4, budgetChars: 1800, windowFrom: 4, entity: false, causal: false,
    });
    expect(outside.selected).toHaveLength(0);
    const tiny = planAnchorRecall(anchors, query, new Map(), {
      lexicalTopK: 10, finalCount: 8, budgetChars: 20, windowFrom: 10, entity: true, causal: true,
    });
    expect(tiny.selected).toHaveLength(0); // 字符预算不够就整段不注入
  });
});

describe('记忆包携带锚点', () => {
  it('导出带锚点、导入还原，且删档重导不失细粒度数据', () => {
    const list = parseAnchorResponse(anchorJson('苏晚在归雁客栈门口把黄铜钥匙还给我，确认伞柄的裂纹借来时就有。'), 4);
    const data = createEmptyVault();
    data.cursor = 8;
    const pkg = buildPackage(data, { id: 'v3-chat', length: 12 }, list);
    expect(pkg.version).toBe(3);
    expect(pkg.anchors).toHaveLength(1);
    const res = parsePackage(JSON.parse(JSON.stringify(pkg)), 12);
    expect(res.ok).toBe(true);
    expect(res.anchors).toHaveLength(1);
    expect(res.summary?.anchors).toBe(1);
    expect(res.summary?.cursor).toBe(8);
    const legacy = { ...buildPackage(data, { length: 12 }), version: 2 };
    expect(parsePackage(legacy, 12).ok).toBe(true); // v2 旧包仍兼容
    expect(parsePackage({ ...pkg, version: 99 }, 12).ok).toBe(false);
    expect(normalizeAnchors([{ floor: 99, scene: '超过当前聊天长度的锚点内容必须被丢弃掉才对。' }], 12)).toEqual([]);
  });
});
