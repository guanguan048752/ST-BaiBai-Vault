/**
 * 把 SillyTavern-MemoryVault（LittleWhiteBox）已总结的记忆搬到 Vault。
 *
 * 两个入口：
 *  - 当前聊天的 chat_metadata.extensions.LittleWhiteBox（字段最全：storySummary.json 带 _addedAt、
 *    lastSummarizedMesId、stateAtoms 逐楼场景卡）；
 *  - 上游「导出记忆包」生成的 LittleWhiteBoxStorySummaryMemory v1 JSON（portable 格式，
 *    上游导出时会 strip 楼层标记并丢掉 _addedAt / 游标，所以来源楼层只能估算并明确提示）。
 *
 * 映射口径：
 *  events → VaultEvent（统一 evt-N 编号、重建 causedBy、带结构化 sourceFloors）
 *  keywords / characters + characterAliases / arcs → 同名台账
 *  facts 里 p="对X的看法" → 有向关系 a=s、b=X、attitude=o、trend=趋势；其余事实并入人物「当前状态」
 *  stateAtoms → VaultAnchor（0-based floor 转 1-based，semantic → scene）
 *  上游没有地点/重要物品台账，这两本保持为空，并在结果里说明。
 *
 * 本模块只做纯转换与合并，不碰 chat_metadata / IndexedDB；落盘由 UI 调 store.applyPackage 完成。
 */
import {
  VAULT_RELATION_TRENDS, createEmptyVault, floorMarker,
} from './types';
import type {
  VaultAnchor, VaultArc, VaultCharacter, VaultData, VaultEvent, VaultRelation,
} from './types';

export const MEMORY_EXT_ID = 'LittleWhiteBox';
export const MEMORY_PACKAGE_TYPE = 'LittleWhiteBoxStorySummaryMemory';

interface MvSource {
  json: Record<string, any>;
  lastSummarizedMesId?: number;
  stateAtoms: any[];
  source: 'chat' | 'package' | 'json';
}

export interface MvStats {
  events: number;
  characters: number;
  relations: number;
  arcs: number;
  keywords: number;
  facts: number;
  anchors: number;
  cursor: number;
  cursorEstimated: boolean;
}

export interface MvConversion {
  ok: boolean;
  error?: string;
  data?: VaultData;
  anchors?: VaultAnchor[];
  warnings: string[];
  stats?: MvStats;
  source?: MvSource['source'];
}

/** 从 chat_metadata 里取小白盒的整块内存投影（只读，不改它）。 */
export function readMemoryVaultChat(chatMetadata: unknown): Record<string, unknown> | null {
  const ext = (chatMetadata as any)?.extensions?.[MEMORY_EXT_ID];
  return ext && typeof ext === 'object' ? ext as Record<string, unknown> : null;
}

/** 拆出能转换的 json / 游标 / 逐楼场景卡；三种输入都能吃，避免用户分不清该选哪个文件。 */
function unwrap(raw: unknown): MvSource | { error: string } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  if (r.type === MEMORY_PACKAGE_TYPE) {
    if (!r.data || typeof r.data !== 'object' || Array.isArray(r.data)) return { error: '记忆包缺少 data' };
    if (r.version != null && r.version !== 1) return { error: `不支持的上游记忆包版本：${String(r.version)}` };
    return { json: r.data, stateAtoms: [], source: 'package' };
  }
  if (r.storySummary && typeof r.storySummary === 'object') {
    const store = r.storySummary;
    const json = store.json && typeof store.json === 'object' ? store.json : store;
    const mesId = Number(store.lastSummarizedMesId);
    return {
      json,
      ...(Number.isFinite(mesId) ? { lastSummarizedMesId: mesId } : {}),
      stateAtoms: Array.isArray(r.stateAtoms) ? r.stateAtoms : [],
      source: 'chat',
    };
  }
  if (r.json && typeof r.json === 'object') {
    return { json: r.json, stateAtoms: Array.isArray(r.stateAtoms) ? r.stateAtoms : [], source: 'json' };
  }
  const looksLikeJson = ['events', 'keywords', 'characters', 'arcs', 'facts'].some(k => Array.isArray(r[k]) || typeof r[k] === 'object');
  if (looksLikeJson) return { json: r, stateAtoms: [], source: 'json' };
  return { error: '不是 MemoryVault 的记忆包 / 聊天存档（找不到 storySummary.json 或 events 等字段）' };
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const names = (v: unknown): string[] => (Array.isArray(v) ? v : []).map(x => text(typeof x === 'object' ? (x as any)?.name ?? (x as any)?.text ?? (x as any)?.id : x)).filter(Boolean);
const clampFloor = (n: number, max: number): number => Math.max(1, Math.min(max > 0 ? max : Number.MAX_SAFE_INTEGER, Math.floor(n)));

/** 概要尾部的 (#12) / (#12-15) / （#12、#15）→ 结构化来源范围。上游导出包已 strip，聊天存档通常还在。 */
export function parseFloorMarker(summary: string): [number, number] | null {
  const m = String(summary ?? '').match(/[（(]\s*#(\d+)(?:\s*[-、,，]\s*#?(\d+))?\s*[)）]\s*$/u);
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  return Number.isSafeInteger(a) && a > 0 && Number.isSafeInteger(b) && b >= a ? [a, b] : null;
}

function cleanSummary(s: string): string {
  return String(s ?? '').replace(/[（(]\s*#\d+(?:\s*[-、,，]\s*#?\d+)*\s*[)）]\s*$/u, '').trim();
}

interface RawFact { s: string; p: string; o: string; trend?: string }
function normalizeFact(item: any): RawFact | null {
  const f = item && typeof item === 'object' ? item : {};
  const s = text(f.s ?? f.人物名字), p = text(f.p ?? f.种类), o = text(f.o ?? f.描述);
  const trend = text(f.trend ?? f.趋势);
  return s && p && o ? { s, p, o, ...(trend ? { trend } : {}) } : null;
}

/** 上游 stateAtoms：{atomId, floor(0-based), semantic, edges, where, quality} → 我们的逐楼锚点。 */
export function convertStateAtoms(atoms: any[], chatLength: number): VaultAnchor[] {
  const out: VaultAnchor[] = [];
  const perFloor = new Map<number, number>();
  for (const a of list(atoms)) {
    if (!a || typeof a !== 'object') continue;
    const scene = text(a.semantic ?? a.scene);
    if (scene.length < 15) continue;
    const rawFloor = Number(a.floor);
    if (!Number.isSafeInteger(rawFloor) || rawFloor < 0) continue;
    const floor = clampFloor(rawFloor + 1, chatLength);
    if (chatLength > 0 && rawFloor + 1 > chatLength) continue;
    const idx = perFloor.get(floor) ?? 0;
    perFloor.set(floor, idx + 1);
    const edges = list(a.edges).map((e: any) => ({
      s: text(e?.s), t: text(e?.t), r: text(e?.r).slice(0, 20),
    })).filter(e => e.s && e.t && e.r).slice(0, 3);
    const where = text(a.where);
    out.push({
      id: `atom-${floor}-${idx}`, floor, scene, edges, where,
      quality: Number.isFinite(Number(a.quality)) ? Number(a.quality) :
        Number((0.55 * Math.min(scene.length / 80, 1) + 0.35 * Math.min(edges.length / 3, 1) + 0.1 * (where ? 1 : 0)).toFixed(3)),
    });
  }
  return out.sort((a, b) => a.floor - b.floor || a.id.localeCompare(b.id));
}

/** 人物名册（含别名）与弧光、关键词，先建好供事实归类。 */
function buildCharacters(json: Record<string, any>): { characters: VaultCharacter[]; aliasesByTo: Map<string, string[]> } {
  const main = list((json.characters as any)?.main ?? json.characters);
  const aliasesByTo = new Map<string, string[]>();
  for (const a of list(json.characterAliases)) {
    const to = text(a?.to);
    if (!to) continue;
    const from = Array.isArray(a?.from) ? names(a.from) : [text(a?.from)].filter(Boolean);
    aliasesByTo.set(to, [...(aliasesByTo.get(to) ?? []), ...from]);
  }
  const characters: VaultCharacter[] = [];
  for (const c of main) {
    const name = text(typeof c === 'string' ? c : c?.name);
    if (!name || characters.some(x => x.name === name)) continue;
    characters.push({ name, aliases: [...new Set(aliasesByTo.get(name) ?? [])] });
  }
  // 别名指向的人物若不在名册里，也补一条，避免关系/事实里的主体失去归属。
  for (const [to, als] of aliasesByTo) {
    if (!characters.some(x => x.name === to)) characters.push({ name: to, aliases: [...new Set(als)] });
  }
  return { characters, aliasesByTo };
}

/**
 * 纯转换。idOffset 用于「合并」模式：从当前聊天已有的最大 evt 号之后开始编号，
 * 避免与现有事件卡撞 id。
 */
export function convertMemoryVault(raw: unknown, chatLength = 0, idOffset = 0): MvConversion {
  const src = unwrap(raw);
  if ('error' in src) return { ok: false, error: src.error, warnings: [] };
  const { json, stateAtoms, lastSummarizedMesId, source } = src;
  const warnings: string[] = [];

  let nextId = Math.max(0, Math.floor(idOffset)) + 1;
  const idMap = new Map<string, string>();
  const rawEvents = list(json.events);
  let estimated = 0;
  let floorCursor = 0;
  const events: VaultEvent[] = [];
  const causedByRaw: string[][] = [];
  for (const e of rawEvents) {
    if (!e || typeof e !== 'object') continue;
    const body = cleanSummary(text(e.summary));
    if (!body && !text(e.title)) continue;
    const marked = parseFloorMarker(text(e.summary));
    const added = Number(e._addedAt);
    let a: number, b: number;
    if (marked) { [a, b] = marked; }
    else if (Number.isSafeInteger(added) && added >= 0) { a = clampFloor(added + 1, chatLength); b = a; }
    else {
      estimated++;
      a = clampFloor(++floorCursor, chatLength); b = a;
    }
    if (chatLength > 0 && a > chatLength) { warnings.push(`事件「${text(e.title) || '无标题'}」的来源楼层 ${a} 超出当前聊天（${chatLength} 楼），已忽略`); continue; }
    b = clampFloor(Math.max(a, b), chatLength);
    floorCursor = Math.max(floorCursor, b);
    const id = `evt-${nextId++}`;
    if (text(e.id)) idMap.set(text(e.id), id);
    const roles = ['状态变化', '约定承诺', '信息揭示', '偏好习惯', '具体经历'] as const;
    const role = text(e.memoryRole);
    events.push({
      id,
      title: text(e.title),
      timeLabel: text(e.timeLabel),
      summary: `${body} ${floorMarker({ sourceFloors: [a, b] })}`,
      participants: names(e.participants),
      memoryRole: (roles as readonly string[]).includes(role) ? role as VaultEvent['memoryRole'] : '具体经历',
      causedBy: [],
      sourceFloors: [a, b],
      batchId: 'memoryvault-import',
      addedAt: b,
    });
    causedByRaw.push(names(e.causedBy));
  }
  // causedBy 要在全部 id 映射建好后再重建；原 id 不认识就丢掉，不留悬挂引用。
  events.forEach((ev, i) => {
    ev.causedBy = (causedByRaw[i] ?? []).map(x => idMap.get(x) ?? '').filter(Boolean);
  });

  const { characters } = buildCharacters(json);
  const byName = new Map(characters.map(c => [c.name, c]));

  const relations: VaultRelation[] = [];
  const facts = list(json.facts).map(normalizeFact).filter(Boolean) as RawFact[];
  let mergedFacts = 0;
  for (const f of facts) {
    const target = text(f.p).match(/^对(.+)的/)?.[1]?.trim();
    if (target) {
      const trend = (VAULT_RELATION_TRENDS as readonly string[]).includes(f.trend ?? '') ? f.trend : undefined;
      relations.push({ a: f.s, b: target, label: trend || '看法', attitude: f.o, ...(trend ? { trend } : {}) });
    } else {
      const c = byName.get(f.s);
      if (c) { c.condition = [c.condition, `${f.p}：${f.o}`].filter(Boolean).join('；'); mergedFacts++; }
    }
  }

  const arcs: VaultArc[] = list(json.arcs).map(a => {
    const raw = Number(a?.progress);
    const p = Number.isFinite(raw) ? (raw <= 1 ? Math.round(raw * 100) : Math.round(raw)) : 0;
    return {
      name: text(a?.name), trajectory: text(a?.trajectory),
      progress: Math.max(0, Math.min(100, p)),
      moments: list(a?.moments).map(m => ({ text: text(typeof m === 'string' ? m : m?.text) })).filter(m => m.text),
    };
  }).filter(a => a.name);

  const keywords = list(json.keywords)
    .map(k => ({ text: text(k?.text), weight: text(k?.weight) || '一般' }))
    .filter(k => k.text);

  const anchors = convertStateAtoms(stateAtoms, chatLength);
  let cursor: number;
  let cursorEstimated = false;
  if (typeof lastSummarizedMesId === 'number' && lastSummarizedMesId >= 0) {
    cursor = clampFloor(lastSummarizedMesId + 1, chatLength);
  } else {
    cursor = events.reduce((m, e) => Math.max(m, e.sourceFloors[1]), 0);
    cursorEstimated = true;
  }
  if (chatLength > 0) cursor = Math.min(cursor, chatLength);

  if (estimated) warnings.push(`上游数据里 ${estimated} 条事件没有来源楼层，已按事件顺序估算为第 1～${estimated} 楼，请到「时间线」核对`);
  if (cursorEstimated) warnings.push('上游导出包不含「已总结到第几楼」，已按事件最大来源楼层估算游标，请到「数据管理」核对');
  if (mergedFacts) warnings.push(`${mergedFacts} 条非关系事实已并入人物档案的「当前状态」字段`);
  if (facts.length - mergedFacts - relations.length > 0) {
    warnings.push(`${facts.length - mergedFacts - relations.length} 条事实的主体不在人物名册里，已忽略`);
  }
  if (anchors.length) warnings.push(`${anchors.length} 张上游逐楼场景卡已转成 L0 锚点（可随本插件记忆包再导出）`);
  warnings.push('上游没有地点 / 重要物品台账，这两本保持为空；后续批量总结会逐批盘点补齐');

  const data = createEmptyVault();
  Object.assign(data, {
    cursor, events, characters, relations, arcs, keywords,
    batches: [], updatedAt: Date.now(),
  });
  return {
    ok: true, data, anchors, warnings, source,
    stats: {
      events: events.length, characters: characters.length, relations: relations.length,
      arcs: arcs.length, keywords: keywords.length, facts: facts.length,
      anchors: anchors.length, cursor, cursorEstimated,
    },
  };
}

/** 合并到当前记忆（不改入参）：按 id / 名字去重，游标取较大值，批次快照保留当前聊天的。 */
export function mergeVaultData(current: VaultData, incoming: VaultData): VaultData {
  const out: VaultData = JSON.parse(JSON.stringify(current));
  const haveEvents = new Set(out.events.map(e => e.id));
  for (const e of incoming.events) if (!haveEvents.has(e.id)) { out.events.push(e); haveEvents.add(e.id); }
  for (const c of incoming.characters) {
    const i = out.characters.findIndex(x => x.name === c.name);
    if (i < 0) out.characters.push(c);
    else out.characters[i].aliases = [...new Set([...(out.characters[i].aliases ?? []), ...(c.aliases ?? [])])];
  }
  const relKey = (r: VaultRelation) => `${r.a}|${r.b}|${r.label}`;
  const rels = new Set(out.relations.map(relKey));
  for (const r of incoming.relations) if (!rels.has(relKey(r))) { out.relations.push(r); rels.add(relKey(r)); }
  const arcNames = new Set(out.arcs.map(a => a.name));
  for (const a of incoming.arcs) if (!arcNames.has(a.name)) { out.arcs.push(a); arcNames.add(a.name); }
  const locNames = new Set(out.locations.map(l => l.name));
  for (const l of incoming.locations) if (!locNames.has(l.name)) { out.locations.push(l); locNames.add(l.name); }
  const itemNames = new Set(out.items.map(i => i.name));
  for (const i of incoming.items) if (!itemNames.has(i.name)) { out.items.push(i); itemNames.add(i.name); }
  const kw = new Set(out.keywords.map(k => k.text));
  for (const k of incoming.keywords) if (!kw.has(k.text)) { out.keywords.push(k); kw.add(k.text); }
  out.cursor = Math.max(out.cursor, incoming.cursor);
  out.events.sort((a, b) => a.sourceFloors[0] - b.sourceFloors[0] || a.id.localeCompare(b.id));
  out.updatedAt = Date.now();
  return out;
}
