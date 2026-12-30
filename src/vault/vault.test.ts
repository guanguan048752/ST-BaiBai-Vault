import { describe, expect, it } from 'vitest';
import type { STMessage } from '@/st/context';
import { applyFilterRules, buildSlice, cleanForSummary } from './slice';
import { eventSummary, mergeVaultParsed, nextEventNumber, parseSourceMarker, parseVaultOutput } from './parse';
import { buildPackage, normalizeVaultData, parsePackage } from './store';
import { coreSnapshot, fromCore } from './types';
import { buildQuery, eventDoc, planVaultRecall, scoreLexical, tokenize } from './recall';
import { buildVaultMemoryText } from './inject';
import { vaultSettings } from './settings';
import { createEmptyVault, floorMarker } from './types';
import type { VaultEvent } from './types';

function chatOf(...bodies: string[]): STMessage[] {
  return bodies.map((mes, i) => ({ name: i % 2 ? '角色' : '用户', is_user: i % 2 === 0, is_system: false, mes }));
}
function event(id: string, a: number, b: number, text: string, people: string[] = []): VaultEvent {
  return {
    id, title: '测试事件', timeLabel: '第一日', summary: `${text} ${a === b ? `(#${a})` : `(#${a}-${b})`}`,
    participants: people, memoryRole: '具体经历', causedBy: [], sourceFloors: [a, b], batchId: 'b1', addedAt: b,
  };
}

describe('切片：去标签后的完整聊天记录', () => {
  it('整块删思维链/代码块，正文一字不裁，时间标签转可读文本', () => {
    const raw = '开头正文<think>偷偷想的东西</think>\n```\n状态栏\n```\n<bbs_start>2026年6月12日</bbs_start>接着发生的事<bbs_end>6月12日夜</bbs_end>\n结尾正文';
    const out = cleanForSummary(raw);
    expect(out).toContain('开头正文');
    expect(out).toContain('结尾正文');
    expect(out).toContain('接着发生的事');
    expect(out).toContain('起始时间：2026年6月12日');
    expect(out).not.toContain('偷偷想的东西');
    expect(out).not.toContain('状态栏');
  });

  it('成对标签规则与单端截断规则', () => {
    expect(applyFilterRules('前<analysis>内部</analysis>后', [{ start: '<analysis>', end: '</analysis>' }])).toBe('前后');
    expect(applyFilterRules('正文<!--END-->丢弃', [{ start: '<!--END-->', end: '' }])).toBe('正文');
  });

  it('游标之后到目标楼，带 #楼层号与发言方，跳过番外楼', () => {
    const chat = chatOf('第1楼', '第2楼', '第3楼', '第4楼');
    chat[2].extra = { bbs_omit: true };
    const s = buildSlice(chat, { cursor: 1, target: 4, maxFloors: 50, maxChars: 20000, delayFloors: 0, name1: '我', name2: '她' });
    expect(s.text).toContain('#2 【角色】');
    expect(s.text).toContain('#4 【角色】');
    expect(s.text).not.toContain('#3');
    expect(s.floors).toEqual([2, 4]);
    expect(s.endFloor).toBe(4);
  });

  it('延迟楼层、楼数上限与字符上限都不会把楼层号算错', () => {
    const chat = chatOf(...Array.from({ length: 10 }, (_, i) => `正文${i + 1}`));
    const base = { cursor: 0, maxFloors: 5, maxChars: 50000, delayFloors: 2, name1: '我', name2: '她' };
    const s = buildSlice(chat, base);
    expect(s.endFloor).toBe(5); // 10 - 2 = 8 是硬边界,但楼数上限 5 先到
    expect(s.floors).toEqual([1, 2, 3, 4, 5]);
    expect(s.remaining).toBe(3);
    const s2 = buildSlice(chat, { ...base, maxFloors: 50, maxChars: 1000 });
    expect(s2.floors[0]).toBe(1);
    expect(s2.endFloor).toBeGreaterThanOrEqual(1);
  });
});

describe('来源楼层：结构化校验', () => {
  const o = { startFloor: 21, endFloor: 40, allowedFloors: [21, 22, 25, 30, 40], existingEventIds: new Set<string>(), nextEventNumber: 1, batchId: 'b' };
  it('支持 (#X)、(#X-Y)、(#X、#Y) 与全角写法', () => {
    expect(parseSourceMarker('21', 21, 40).canonical).toBe('(#21)');
    expect(parseSourceMarker('21-25', 21, 40).start).toBe(21);
    expect(parseSourceMarker('２１－２５', 21, 40).canonical).toBe('(#21-25)');
    expect(parseSourceMarker('21、25', 21, 40).canonical).toBe('(#21、#25)');
    expect(parseSourceMarker('22', 21, 40, o.allowedFloors).start).toBe(22);
  });
  it('越界、颠倒、非法格式一律拒绝', () => {
    expect(() => parseSourceMarker('20', 21, 40)).toThrow();
    expect(() => parseSourceMarker('30-21', 21, 40)).toThrow();
    expect(() => parseSourceMarker('abc', 21, 40)).toThrow();
    expect(() => parseSourceMarker('23-24', 21, 40, o.allowedFloors)).toThrow();
  });
  it('概要末尾有且只有一个标记，正文不能只有标记', () => {
    expect(eventSummary('她在客栈交还钥匙 (#21-22)', 'events[0]', o).summary).toBe('她在客栈交还钥匙 (#21-22)');
    expect(() => eventSummary('没有标记', 'events[0]', o)).toThrow(/缺少来源/);
    expect(() => eventSummary('两个 (#21) 标记 (#22)', 'events[0]', o)).toThrow(/不唯一/);
    expect(() => eventSummary('(#21)', 'events[0]', o)).toThrow(/正文/);
  });
});

const MODEL_OUTPUT = JSON.stringify({
  mindful_prelude: { user_insight: '两人回到客栈', dedup_analysis: '已有0个事件，本次识别1个新事件', world_changes: '新增归雁客栈与黄铜钥匙' },
  keywords: [{ text: '旧宅', weight: '核心' }],
  events: [{ title: '归雁客栈·交还钥匙', timeLabel: '2026年6月12日', summary: '苏晚在归雁客栈把黄铜钥匙压在柜台，顾衡收下后没有追问 (#21)', participants: ['苏晚', '顾衡'], memoryRole: '状态变化', causedBy: [] }],
  newCharacters: ['苏晚', '顾衡'],
  characterUpdates: [{ name: '苏晚', title: '调查员', relation: '与顾衡有旧怨', stance: '戒备' }],
  relationUpdates: [{ a: '苏晚', b: '顾衡', label: '旧识', trend: '疏远', note: '欠条一事' }],
  arcUpdates: [{ name: '苏晚', trajectory: '开始追查', progress: 30, newMoment: '交还钥匙' }],
  locationUpdates: [{ name: '归雁客栈', path: ['王都', '城西区', '归雁客栈'], desc: '常住客栈', note: '柜台交还钥匙', floors: [21] }],
  itemUpdates: [{ name: '黄铜钥匙', desc: '房门钥匙', owner: '苏晚', location: '归雁客栈柜台', status: '被压在柜台', floors: [21] }],
});

describe('模型输出接收与合并', () => {
  const o = { startFloor: 21, endFloor: 21, allowedFloors: [21], existingEventIds: new Set<string>(), nextEventNumber: 1, batchId: 'batch-1' };
  it('一次输出同时落成时间线、人物、关系、弧光、地点与物品', () => {
    const p = parseVaultOutput(`\`\`\`json\n${MODEL_OUTPUT}\n\`\`\``, o);
    expect(p.events).toHaveLength(1);
    expect(p.events[0].sourceFloors).toEqual([21, 21]);
    expect(p.locations[0].name).toBe('归雁客栈');
    expect(p.items[0].owner).toBe('苏晚');
    expect(p.arcs[0].progress).toBe(30);
    const d = createEmptyVault();
    mergeVaultParsed(d, p, 21);
    expect(d.events[0].summary.endsWith(floorMarker(d.events[0]))).toBe(true);
    expect(d.characters.map(c => c.name)).toEqual(['苏晚', '顾衡']);
    expect(d.relations).toHaveLength(1);
    expect(d.locations[0].floors).toEqual([21]);
    expect(d.keywords[0].text).toBe('旧宅');
    expect(nextEventNumber(d)).toBe(2);
  });
  it('世界台账再次出现的地点累计楼层、不重复建条目', () => {
    const d = createEmptyVault();
    const p1 = parseVaultOutput(MODEL_OUTPUT, o);
    mergeVaultParsed(d, p1, 21);
    const p2 = parseVaultOutput(JSON.stringify({ ...JSON.parse(MODEL_OUTPUT), events: [], newCharacters: [], characterUpdates: [], relationUpdates: [], arcUpdates: [], keywords: undefined }), { ...o, startFloor: 25, endFloor: 25, allowedFloors: [25] });
    // 模型本批把地点/物品楼层写成 25
    p2.locations[0].floors = [25]; p2.items[0].floors = [25];
    mergeVaultParsed(d, p2, 25);
    expect(d.locations).toHaveLength(1);
    expect(d.locations[0].floors).toEqual([21, 25]);
    expect(d.items[0].floors).toEqual([21, 25]);
  });
  it('缺来源标记会导致整批判失败，不落半份数据', () => {
    const bad = JSON.stringify({ ...JSON.parse(MODEL_OUTPUT), events: [{ title: 'x', summary: '没有标记' }] });
    expect(() => parseVaultOutput(bad, o)).toThrow();
  });
});

describe('导入导出：游标与概要来源楼层不丢', () => {
  const data = createEmptyVault();
  data.cursor = 25;
  data.events.push(event('evt-1', 21, 22, '苏晚交还钥匙', ['苏晚']), event('evt-2', 25, 25, '顾衡收下钥匙', ['顾衡']));
  data.locations.push({ name: '归雁客栈', floors: [21, 25] });
  data.batches.push({ id: 'b1', at: 1, fromFloor: 21, toFloor: 25, eventIds: ['evt-1', 'evt-2'], snapshot: coreSnapshot(data) });

  it('导出的包里 cursor 与每条 sourceFloors 都是一等字段', () => {
    const pkg = buildPackage(data, { id: 'chat-1', length: 80 });
    expect(pkg.data.cursor).toBe(25);
    expect(pkg.data.events.map(e => e.sourceFloors)).toEqual([[21, 22], [25, 25]]);
    expect(pkg.chat.length).toBe(80);
  });

  it('导入到 80 楼聊天不会把游标默认成最新楼层', () => {
    const pkg = buildPackage(data, { id: 'chat-1', length: 80 });
    const res = parsePackage(pkg, 80);
    expect(res.ok).toBe(true);
    expect(res.data!.cursor).toBe(25);
    expect(res.summary!.withSource).toBe(2);
    expect(res.data!.events[0].sourceFloors).toEqual([21, 22]);
  });

  it('包里缺 cursor 时按事件最大来源楼层还原，并给出提示；可显式覆盖', () => {
    const pkg = buildPackage(data, { length: 80 }) as any;
    delete pkg.data.cursor;
    const res = parsePackage(pkg, 80);
    expect(res.data!.cursor).toBe(25);
    expect(res.summary!.fixed.join('')).toContain('按事件最大来源楼层');
    const overridden = parsePackage(pkg, 80, 12);
    expect(overridden.data!.cursor).toBe(12);
  });

  it('包类型/版本不符或聊天更短时安全裁剪，不静默推到末尾', () => {
    expect(parsePackage({ type: 'other', version: 1, data: {} }, 80).ok).toBe(false);
    const pkg = buildPackage(data, { length: 80 });
    const short = parsePackage(pkg, 23);
    expect(short.data!.cursor).toBe(23);
    expect(short.data!.events.every(e => e.sourceFloors[1] <= 23)).toBe(true);
  });

  it('概要正文里的标记丢了，规整时按结构化字段补回', () => {
    const raw = { cursor: 25, events: [{ id: 'evt-1', summary: '交还钥匙', sourceFloors: [21, 22] }] };
    const d = normalizeVaultData(raw, 80);
    expect(d.events[0].summary).toContain('(#21-22)');
    expect(d.events[0].sourceFloors).toEqual([21, 22]);
  });

  it('批次快照可原样回退（cursor 与来源楼层一起还原）', () => {
    const before = coreSnapshot(data);
    const changed = fromCore(before);
    changed.cursor = 40;
    changed.events = [];
    expect(changed.cursor).toBe(40);
    const restored = fromCore(before);
    expect(restored.cursor).toBe(25);
    expect(restored.events.map(e => e.sourceFloors)).toEqual([[21, 22], [25, 25]]);
  });
});

describe('多关卡召回', () => {
  const data = createEmptyVault();
  data.events.push(
    event('evt-1', 5, 6, '苏晚在归雁客栈拍出欠条', ['苏晚', '顾衡']),
    event('evt-2', 8, 8, '顾衡拿出黄铜钥匙抵押旧宅', ['顾衡']),
    event('evt-3', 11, 12, '周柠在车站归还雨伞', ['周柠']),
    event('evt-4', 30, 30, '苏晚在归雁客栈追问欠条', ['苏晚']),
  );
  data.characters.push({ name: '苏晚' }, { name: '顾衡' }, { name: '周柠' });
  data.relations.push({ a: '苏晚', b: '顾衡', label: '旧识' });
  data.locations.push({ name: '归雁客栈', floors: [5, 30] });
  data.items.push({ name: '黄铜钥匙', floors: [8] });
  const cfg = {
    lexicalTopK: 10, denseTopK: 10, denseThreshold: 0.35, rerankThreshold: 0.2, finalCount: 3,
    gates: { lexical: true, dense: true, rerank: true, entity: true, causal: true, budget: true },
  };

  it('中文二元切分与 BM25 打分能命中相关事件', () => {
    expect(tokenize('归雁客栈')).toContain('归雁');
    const q = buildQuery(data, '苏晚又回到归雁客栈，提起那张欠条和黄铜钥匙');
    expect(q.people).toContain('苏晚');
    expect(q.places).toContain('归雁客栈');
    expect(q.things).toContain('黄铜钥匙');
    const scores = scoreLexical(data.events, q.terms);
    expect(scores.get('evt-1') ?? 0).toBeGreaterThan(0);
    expect(scores.get('evt-3') ?? 0).toBeLessThan(scores.get('evt-1') ?? 0);
  });

  it('关卡顺序、窗口外门槛与预算去重', () => {
    const q = buildQuery(data, '苏晚在归雁客栈追问欠条');
    const lexical = scoreLexical(data.events, q.terms);
    const dense = new Map([['evt-1', 0.82], ['evt-4', 0.61], ['evt-2', 0.4]]);
    const rerank = new Map([['evt-1', 0.9], ['evt-4', 0.7]]);
    const plan = planVaultRecall(data, q, lexical, dense, rerank, cfg, 5000, 20);
    expect(plan.gates[0].name).toContain('门槛');
    expect(plan.gates.map(g => g.name)).toEqual(expect.arrayContaining([expect.stringContaining('词法'), expect.stringContaining('实体')]));
    expect(plan.selected.every(e => e.sourceFloors[1] < 20)).toBe(true);
    expect(plan.selected.length).toBeLessThanOrEqual(cfg.finalCount);
    expect(plan.selected[0].id).toBe('evt-1');
  });

  it('预算很小的时候按分数截断且不重复', () => {
    const q = buildQuery(data, '苏晚 欠条 归雁客栈 黄铜钥匙');
    const plan = planVaultRecall(data, q, scoreLexical(data.events, q.terms), new Map(), new Map(), cfg, 60, 20);
    expect(new Set(plan.selected.map(e => e.id)).size).toBe(plan.selected.length);
    expect(plan.selected.length).toBeLessThan(cfg.finalCount);
  });

  it('事件检索文本去掉来源标记', () => {
    expect(eventDoc(data.events[0])).not.toContain('(#5-6)');
  });
});

describe('常态注入', () => {
  it('包含时间线、人物、关系、弧光、地点与重要物品', () => {
    const d = createEmptyVault();
    d.events.push(event('evt-1', 21, 22, '苏晚交还钥匙', ['苏晚']));
    d.characters.push({ name: '苏晚', title: '调查员' });
    d.relations.push({ a: '苏晚', b: '顾衡', label: '旧识' });
    d.arcs.push({ name: '苏晚', trajectory: '开始追查', progress: 30, moments: [] });
    d.locations.push({ name: '归雁客栈', floors: [21] });
    d.items.push({ name: '黄铜钥匙', floors: [21] });
    const text = buildVaultMemoryText(d);
    for (const word of ['剧情时间线', '人物名册', '关系网', '人物弧光', '已出现过的地点', '重要物品', '归雁客栈', '黄铜钥匙']) {
      expect(text).toContain(word);
    }
  });
  it('关闭世界信息开关后不注入地点/物品', () => {
    const d = createEmptyVault();
    d.locations.push({ name: '归雁客栈', floors: [1] });
    const old = vaultSettings.injection.includeWorld;
    vaultSettings.injection.includeWorld = false;
    expect(buildVaultMemoryText(d)).not.toContain('归雁客栈');
    vaultSettings.injection.includeWorld = old;
  });
});
