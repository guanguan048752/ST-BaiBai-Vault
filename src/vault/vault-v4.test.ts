/**
 * 第四轮改造：词法精度层、多 Key 轮询、PPR 图扩散、原文证据层。
 * 全部为纯函数测试，不发任何外部请求。
 */
import { describe, expect, it, vi } from 'vitest';
import { runVaultRecall, vaultRecallDebug } from './recall';
import { markVaultBooted, vaultSettings } from './settings';
import type { STMessage } from '@/st/context';
import { apiKeyCount, parseApiKeys, pickApiKey } from './keys';
import { bm25Scores, configureLexicon, expandQueryTerms, lexicalTokens, normalizeEntities, STOP_WORDS } from './lexical';
import { diffuseAnchors } from './diffusion';
import { buildEvidenceChunks, formatEvidenceLine, planEvidenceRecall, temporalFloors } from './evidence';
import { createEmptyVault, type VaultAnchor } from './types';

const anchor = (id: string, floor: number, scene: string, edges: Array<{ s: string; t: string; r: string }>, where: string): VaultAnchor =>
  ({ id, floor, scene, edges, where, quality: 0.9 });

describe('多 Key 轮询', () => {
  it('支持逗号/分号/竖线/换行分隔，按顺序轮换', () => {
    expect(parseApiKeys('sk-a, sk-b;sk-c|sk-d\nsk-e')).toEqual(['sk-a', 'sk-b', 'sk-c', 'sk-d', 'sk-e']);
    expect(apiKeyCount('sk-a, sk-b, sk-c')).toBe(3);
    expect(apiKeyCount('')).toBe(1);
    const raw = 'k1,k2,k3';
    expect(pickApiKey(raw)).toBe('k1');
    expect(pickApiKey(raw)).toBe('k2');
    expect(pickApiKey(raw)).toBe('k3');
    expect(pickApiKey(raw)).toBe('k1');
    expect(pickApiKey('only')).toBe('only');
    expect(pickApiKey('')).toBe('');
  });
});

describe('词法精度层', () => {
  const data = createEmptyVault();
  data.characters.push({ name: '苏晚', aliases: ['晚晚', '苏姑娘'] });
  data.characters.push({ name: '归雁客栈老板', aliases: [] });
  data.locations.push({ name: '归雁客栈', floors: [1, 3] });
  data.items.push({ name: '黄铜钥匙', floors: [2] });

  it('停用词基线表可用且过滤掉虚词', () => {
    expect(STOP_WORDS.size).toBeGreaterThan(1000);
    expect(STOP_WORDS.has('的') || STOP_WORDS.has('一个')).toBe(true);
    expect(lexicalTokens('归雁客栈')).toContain('归雁');
  });

  it('别名归到正名，实体整词单独成 token 并可扩展查询', () => {
    configureLexicon(data);
    expect(normalizeEntities('晚晚把黄铜钥匙给了苏姑娘').text).toContain('苏晚');
    const tokens = lexicalTokens('晚晚在归雁客栈拿出黄铜钥匙');
    expect(tokens.some(t => t.startsWith('§'))).toBe(true);
    expect(tokens).toContain('§苏晚');
    expect(expandQueryTerms([], data, '苏姑娘又回到归雁客栈')).toContain('§苏晚');
  });

  it('实体整词加权后相关文档得分更高', () => {
    configureLexicon(data);
    const docs = [
      { id: 'hit', text: '苏晚在归雁客栈归还黄铜钥匙，确认伞柄裂纹借来时就有' },
      { id: 'miss', text: '程遥在修车铺拿出维修收据，要求孟川免费返修并查看监控' },
    ];
    const terms = lexicalTokens('苏晚 归雁客栈 黄铜钥匙');
    const scores = bm25Scores(docs, terms);
    expect(scores.get('hit') ?? 0).toBeGreaterThan(scores.get('miss') ?? 0);
  });
});

describe('PPR 图扩散', () => {
  const A = anchor('atom-3-0', 3, '苏晚在归雁客栈归还黄铜钥匙', [{ s: '苏晚', t: '我', r: '归还黄铜钥匙' }], '归雁客栈');
  const B = anchor('atom-4-0', 4, '赵岚在归雁客栈提起归还黄铜钥匙的约定', [{ s: '赵岚', t: '苏晚', r: '归还黄铜钥匙' }], '归雁客栈');
  const C = anchor('atom-50-0', 50, '程遥在修车铺换轮胎', [{ s: '程遥', t: '孟川', r: '更换轮胎' }], '修车铺');
  const vectors = new Map<string, number[]>([
    ['atom-3-0', [1, 0, 0]], ['atom-4-0', [0.8, 0.6, 0]], ['atom-50-0', [0, 1, 0]],
  ]);

  it('从种子多跳传播到叙事相连的场景，但被余弦门挡住无关场景', () => {
    const r = diffuseAnchors([A], [A, B, C], vectors, [1, 0, 0], { name1: '我' });
    expect(r.stats.edges).toBeGreaterThan(0);
    expect(r.stats.iterations).toBeGreaterThan(0);
    expect(r.selected.map(x => x.id)).toContain('atom-4-0');
    expect(r.selected.map(x => x.id)).not.toContain('atom-50-0');
    expect(r.selected[0].finalScore).toBeGreaterThan(0);
  });

  it('无种子、无向量、无 query 向量时安静返回空', () => {
    expect(diffuseAnchors([], [A, B], vectors, [1, 0, 0]).selected).toEqual([]);
    expect(diffuseAnchors([A], [A, B], new Map(), [1, 0, 0]).selected).toEqual([]);
    expect(diffuseAnchors([A], [A, B], vectors, []).selected).toEqual([]);
  });
});

describe('原文证据层', () => {
  const msg = (mes: string): STMessage => ({ name: '苏晚', is_user: false, is_system: false, mes, extra: {} });
  const chat: STMessage[] = [
    msg('第一天在归雁客栈借了黄铜钥匙，伞柄裂口是借来时就有的。'),
    msg('第二天她把钥匙收进布袋，没有要求赔偿。'),
    { name: '我', is_user: true, is_system: false, mes: '那就去修车铺吧', extra: {} },
    msg('程遥拿出维修收据，要求孟川免费返修。'),
    msg('重复的备用楼'), msg('重复的备用楼'), msg('重复的备用楼'),
    msg('重复的备用楼'), msg('重复的备用楼'), msg('重复的备用楼'),
    msg('窗口内不参与'), msg('窗口内不参与'),
  ];

  it('按楼切窗口外原文，超长楼软切成多片且都带楼层', () => {
    const chunks = buildEvidenceChunks(chat, 11, 600);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every(c => c.floor < 11 && c.text.startsWith(`#${c.floor}`))).toBe(true);
    const long = '句。'.repeat(300);
    const parts = buildEvidenceChunks([msg(long)], 2, 120);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(p => p.text.startsWith('#1'))).toBe(true);
  });

  it('识别查询里的楼层线索', () => {
    expect([...temporalFloors('还记得 #12 和第 7 楼那次吗')]).toEqual(expect.arrayContaining([12, 7]));
    expect(temporalFloors('随便聊聊').size).toBe(0);
  });

  it('双路资格 + MMR 去冗余 + 预算截断', () => {
    const chunks = buildEvidenceChunks(chat, 11, 600);
    const byId = new Map(chunks.map(c => [c.id, c]));
    const dense = new Map<string, number>(chunks.slice(0, 4).map((c, i) => [c.id, 0.9 - i * 0.05]));
    const vectors = new Map<string, number[]>(chunks.map((c, i) => [c.id, i < 4 ? [1, 0, 0] : [0, 1, 0]]));
    const r = planEvidenceRecall(chunks, '还记得 #1 那次借钥匙吗', ['钥匙', '归雁'], dense, vectors, {
      maxChunks: 3, budgetChars: 5000, minSimilarity: 0.45, lambda: 0.85, chunkChars: 600,
    });
    expect(r.gates[0].name).toContain('原文证据');
    expect(r.selected.length).toBeGreaterThan(0);
    expect(r.selected.length).toBeLessThanOrEqual(3);
    expect(r.selected[0].floor).toBe(1); // 楼层线索直通
    expect(new Set(r.selected.map(c => c.id)).size).toBe(r.selected.length);
    expect(r.rows.length).toBe(r.selected.length);
    expect(byId.has(r.selected[0].id)).toBe(true);
    expect(formatEvidenceLine(r.selected[0])).toContain('#1');
    const tight = planEvidenceRecall(chunks, '钥匙', ['钥匙'], dense, vectors, {
      maxChunks: 3, budgetChars: 30, minSimilarity: 0.45, lambda: 0.85, chunkChars: 600,
    });
    expect(tight.selected.reduce((s, c) => s + c.text.length + 1, 0)).toBeLessThanOrEqual(30);
  });

  it('完全没有向量时退化为纯词法，仍可选出片段', () => {
    const chunks = buildEvidenceChunks(chat, 11, 600);
    const r = planEvidenceRecall(chunks, '黄铜钥匙', lexicalTokens('黄铜钥匙'), new Map(), new Map(), {
      maxChunks: 2, budgetChars: 5000, minSimilarity: 0.45, lambda: 0.85, chunkChars: 600,
    });
    expect(r.selected.length).toBeGreaterThan(0);
    expect(r.rows.every(x => x.reason.includes('原文词法'))).toBe(true);
  });
});

describe('召回编排（零外部调用路径）', () => {
  it('默认设置下能跑完词法/锚点/原文全部关卡且不发请求', async () => {
    const longChat: STMessage[] = Array.from({ length: 18 }, (_, i) => ({
      name: i % 2 ? '我' : '苏晚', is_user: !!(i % 2), is_system: false,
      mes: i % 3 === 0 ? '她提起归雁客栈的黄铜钥匙和那张欠条。' : '两人继续赶路，说起从前的事。', extra: {},
    }));
    const ctx: Record<string, any> = {
      chat: longChat, chatMetadata: {}, extensionSettings: {}, name1: '我', name2: '苏晚',
      getCurrentChatId: () => 'v4-orchestration',
      saveMetadata: vi.fn(async () => {}), saveSettingsDebounced: vi.fn(),
      setExtensionPrompt: vi.fn(),
    };
    vi.stubGlobal('window', { SillyTavern: { getContext: () => ctx } });
    markVaultBooted();
    Object.assign(vaultSettings.recall, { enabled: true, useVector: false, cache: false, minFloors: 4, recentWindow: 12 });
    Object.assign(vaultSettings.anchors, { enabled: true, includeInRecall: true, useVector: false, diffusion: true });
    vaultSettings.recall.evidence.enabled = true;

    await runVaultRecall();
    expect(vaultRecallDebug.status).toContain('召回完成');
    const names = vaultRecallDebug.gates.map(g => g.name).join('|');
    expect(names).toContain('词法 BM25');
    expect(names).toContain('Ⓐ 锚点门槛');
    expect(names).toContain('Ⓗ 原文词法粗排');
    expect(names).toContain('Ⓘ 原文证据门槛');
    expect(names).toContain('Ⓛ 原文预算');
    expect(ctx.setExtensionPrompt).toHaveBeenCalled();
  });
});
