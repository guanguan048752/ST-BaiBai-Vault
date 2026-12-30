/**
 * 模型输出的接收层：健壮取 JSON → 严格校验 → 规范化 → 合并进真源。
 *
 * 来源楼层标记既写回概要末尾（可读），又落成 sourceFloors/sourceList（可检索、可导出）。
 * 校验口径对齐事件卡总结的 summary-result：缺标记 / 多标记 / 格式错 / 越界 / 只有标记，一律整批判失败，
 * 不静默丢掉错误卡片（宁可重试，也不存进一份来源不明的记忆）。
 */
import { extractJsonObject } from '@/memory/json';
import { VAULT_MEMORY_ROLES, floorMarker } from './types';
import type {
  VaultArc, VaultCharacter, VaultData, VaultEvent, VaultItem,
  VaultLocation, VaultMemoryRole, VaultRelation,
} from './types';

export interface ParseOptions {
  /** 本批起始/结束楼（1-based，闭区间） */
  startFloor: number;
  endFloor: number;
  /** 实际送进模型的楼层号（离散），用于 (#X、#Y) 校验 */
  allowedFloors: number[];
  /** 已有事件 id 集合 */
  existingEventIds: Set<string>;
  /** 下一个可用 evt-N 序号 */
  nextEventNumber: number;
  /** 本次批次 id */
  batchId: string;
}

export interface VaultParsed {
  events: VaultEvent[];
  newCharacters: VaultCharacter[];
  characterUpdates: VaultCharacter[];
  relations: VaultRelation[];
  arcs: VaultArc[];
  locations: VaultLocation[];
  items: VaultItem[];
  keywords: Array<{ text: string; weight: string }>;
  prelude: { user_insight: string; dedup_analysis: string; world_changes: string };
}

function text(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}
function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function strList(v: unknown): string[] {
  return list(v).map(text).filter(Boolean);
}
function clampInt(v: unknown, lo: number, hi: number, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.floor(n))) : fallback;
}

/** 全角数字/＃、各种破折号统一成可解析写法，只改写来源标记，不动概要正文。 */
function normalizeMarkerBody(value: string): string {
  return value
    .replace(/[＃０-９－，]/gu, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[−–—]/gu, '-')
    .trim();
}

export interface SourceParse {
  floors: number[];
  start: number;
  end: number;
  list: boolean;
  canonical: string;
}

/** 解析 (#X)、(#X-Y)、(#X、#Y)，返回结构化楼层。不合法抛带 code 的错。 */
export function parseSourceMarker(body: string, from: number, to: number, allowed?: number[]): SourceParse {
  const s = normalizeMarkerBody(body);
  const range = /^(\d+)(?:\s*-\s*#?\s*(\d+))?$/u.exec(s);
  let floors: number[] = [];
  let isList = false;
  if (range) floors = range[2] === undefined ? [Number(range[1])] : [Number(range[1]), Number(range[2])];
  else if (/^\d+(?:\s*[,、]\s*#?\s*\d+)+$/u.test(s)) {
    isList = true;
    floors = s.split(/\s*[,、]\s*#?\s*/u).map(Number);
  } else throw Object.assign(new Error('来源楼层须为 (#X)、(#X-Y) 或 (#X、#Y)'), { code: 'source_format' });
  if (range && floors[0] > floors[1]) throw Object.assign(new Error('来源楼层顺序颠倒'), { code: 'source_range' });
  if (floors.some(f => !Number.isSafeInteger(f) || f < from || f > to)) {
    throw Object.assign(new Error(`来源楼层须落在 ${from}-${to} 楼内`), { code: 'source_range' });
  }
  if (allowed?.length && floors.some(f => !allowed.includes(f))) {
    throw Object.assign(new Error('来源楼层指向本批未发送的楼'), { code: 'source_range' });
  }
  const start = Math.min(...floors);
  const end = Math.max(...floors);
  return {
    floors, start, end, list: isList && floors.length > 1,
    canonical: isList && floors.length > 1 ? `(#${floors.join('、#')})` : start === end ? `(#${start})` : `(#${start}-${end})`,
  };
}

/** 校验并规范化一条事件概要：有且只有一个标记，正文不能为空。 */
export function eventSummary(value: unknown, path: string, o: ParseOptions): { summary: string; source: SourceParse } {
  const raw = text(value);
  if (!raw) throw new Error(`${path}：概要不能为空`);
  const markers = [...raw.matchAll(/[（(]\s*[#＃]([^（）()]*)[）)]/gu)];
  if (!markers.length) throw Object.assign(new Error(`${path}：缺少来源楼层标注`), { code: 'source_missing' });
  if (markers.length !== 1) throw Object.assign(new Error(`${path}：来源楼层标注不唯一`), { code: 'source_ambiguous' });
  const m = markers[0];
  const source = parseSourceMarker(m[1], o.startFloor, o.endFloor, o.allowedFloors);
  const prose = (raw.slice(0, m.index) + raw.slice((m.index ?? 0) + m[0].length)).trim();
  if (!prose) throw Object.assign(new Error(`${path}：事件须有正文，不能只有楼层标注`), { code: 'source_body_empty' });
  return { summary: `${prose} ${source.canonical}`, source };
}

function floorsIn(v: unknown, o: ParseOptions, fallback: number[] = []): number[] {
  const nums = list(v)
    .map(x => (typeof x === 'number' ? x : Number(String(x).replace(/^#/, ''))))
    .filter(n => Number.isSafeInteger(n) && n >= o.startFloor && n <= o.endFloor)
    .map(n => Math.floor(n));
  const out = [...new Set(nums.length ? nums : fallback)].sort((a, b) => a - b);
  return out;
}

/** 世界信息台账的楼层缺省时用本批范围兜底，避免模型只给 name 就把条目存成「无出处」。 */
function worldFloors(v: unknown, o: ParseOptions): number[] {
  return floorsIn(v, o, [o.startFloor, o.endFloor]);
}

/** 一批最多收几件重要物品：避免模型把「出现过的物品」整本抄进来。 */
export const MAX_IMPORTANT_ITEMS = 6;

/**
 * 明显只是背景道具、且模型连一句「为什么重要」都没写的条目直接丢掉。
 * 只在名称很短、完全由陈设类词构成时命中，避免误杀「黄铜钥匙」「旧雨伞」这类信物。
 */
const TRIVIAL_ITEM = /^[茶酒水木石纸油杯盏碗盘碟桌椅门窗灯烛瓶壶筷勺盆桶帘毯枕被]{1,6}(?:子|儿)?$/u;
export function looksTrivialItem(name: string, desc?: string, significance?: string): boolean {
  return !significance && !desc && TRIVIAL_ITEM.test(name.trim());
}

/** 解析整份模型输出。任何一条硬错误都抛错，由 engine 走重试，不落半份数据。 */
export function parseVaultOutput(raw: string, o: ParseOptions): VaultParsed {
  const d = extractJsonObject<Record<string, any>>(raw);
  if (!d || typeof d !== 'object') throw new Error('总结返回不是合法 JSON 对象');
  if (!Array.isArray(d.events)) throw new Error('总结返回缺少 events 数组');

  const parsed: VaultParsed = {
    events: [], newCharacters: [], characterUpdates: [], relations: [], arcs: [],
    locations: [], items: [], keywords: [],
    prelude: {
      user_insight: text(d.mindful_prelude?.user_insight),
      dedup_analysis: text(d.mindful_prelude?.dedup_analysis),
      world_changes: text(d.mindful_prelude?.world_changes),
    },
  };

  const rawEvents = d.events as unknown[];
  const newIds: string[] = [];
  for (let i = 0; i < rawEvents.length; i++) newIds.push(`evt-${o.nextEventNumber + i}`);
  const legalIds = new Set([...o.existingEventIds, ...newIds]);

  rawEvents.forEach((entry, i) => {
    const e = (entry && typeof entry === 'object' ? entry : {}) as Record<string, any>;
    const path = `events[${i}]`;
    const { summary, source } = eventSummary(e.summary, path, o);
    const role: VaultMemoryRole = (VAULT_MEMORY_ROLES as readonly string[]).includes(text(e.memoryRole))
      ? e.memoryRole as VaultMemoryRole : '具体经历';
    const causes = strList(e.causedBy).slice(0, 3).map(ref => {
      const m = /^new-([1-9]\d*)$/.exec(ref);
      return m ? newIds[Number(m[1]) - 1] : ref;
    }).filter((id): id is string => !!id && legalIds.has(id) && id !== newIds[i]);
    parsed.events.push({
      id: newIds[i],
      title: text(e.title),
      timeLabel: text(e.timeLabel),
      summary,
      participants: strList(e.participants),
      memoryRole: role,
      causedBy: [...new Set(causes)],
      sourceFloors: [source.start, source.end],
      ...(source.list ? { sourceList: source.floors } : {}),
      batchId: o.batchId,
      addedAt: o.endFloor,
    });
  });

  for (const name of strList(d.newCharacters)) parsed.newCharacters.push({ name, firstFloor: o.startFloor, updatedFloor: o.endFloor });
  for (const c of list(d.characterUpdates)) {
    const x = (c && typeof c === 'object' ? c : {}) as Record<string, any>;
    const name = text(x.name);
    if (!name) continue;
    parsed.characterUpdates.push({
      name,
      aliases: strList(x.aliases),
      title: text(x.title) || undefined,
      gender: text(x.gender) || undefined,
      appearance: text(x.appearance) || undefined,
      personality: text(x.personality) || undefined,
      outfit: typeof x.outfit === 'string' ? x.outfit.trim() : undefined,
      condition: typeof x.condition === 'string' ? x.condition.trim() : undefined,
      relation: text(x.relation) || undefined,
      ties: text(x.ties) || undefined,
      stance: text(x.stance) || undefined,
      location: text(x.location) || undefined,
      important: x.important === true || undefined,
      updatedFloor: o.endFloor,
    });
  }
  // 有向关系：一条边只描述 a 对 b 的看法；两人态度不同时模型应输出两条。
  for (const r of list(d.relationUpdates)) {
    const x = (r && typeof r === 'object' ? r : {}) as Record<string, any>;
    const a = text(x.a ?? x.from), b = text(x.b ?? x.to), label = text(x.label);
    if (!a || !b || !label || a === b) continue;
    parsed.relations.push({
      a, b, label,
      trend: text(x.trend) || undefined,
      attitude: text(x.attitude ?? x.o) || undefined,
      note: text(x.note) || undefined,
      floors: [o.startFloor, o.endFloor],
    });
  }
  for (const a of list(d.arcUpdates)) {
    const x = (a && typeof a === 'object' ? a : {}) as Record<string, any>;
    const name = text(x.name);
    if (!name) continue;
    const moment = text(x.newMoment);
    parsed.arcs.push({
      name, trajectory: text(x.trajectory), progress: clampInt(x.progress, 0, 100, 0),
      moments: moment ? [{ text: moment, floor: o.endFloor }] : [], updatedFloor: o.endFloor,
    });
  }
  for (const l of list(d.locationUpdates)) {
    const x = (l && typeof l === 'object' ? l : {}) as Record<string, any>;
    const name = text(x.name);
    if (!name) continue;
    const floors = worldFloors(x.floors, o);
    parsed.locations.push({
      name, path: strList(x.path), desc: text(x.desc) || undefined, note: text(x.note) || undefined,
      floors, firstFloor: floors[0], lastFloor: floors[floors.length - 1],
    });
  }
  // 重要物品：只收对剧情/关系有影响的信物类，宁缺毋滥，且每批有硬上限。
  for (const it of list(d.itemUpdates)) {
    if (parsed.items.length >= MAX_IMPORTANT_ITEMS) break;
    const x = (it && typeof it === 'object' ? it : {}) as Record<string, any>;
    const name = text(x.name);
    const desc = text(x.desc) || undefined;
    const significance = text(x.significance ?? x.reason) || undefined;
    if (!name || looksTrivialItem(name, desc, significance)) continue;
    const floors = worldFloors(x.floors, o);
    parsed.items.push({
      name, desc, significance, owner: text(x.owner) || undefined,
      location: text(x.location) || undefined, status: text(x.status) || undefined,
      floors, firstFloor: floors[0], lastFloor: floors[floors.length - 1],
    });
  }
  if (Array.isArray(d.keywords)) {
    parsed.keywords = list(d.keywords)
      .map(k => ({ text: text((k as any)?.text), weight: text((k as any)?.weight) || '一般' }))
      .filter(k => k.text).slice(0, 8);
  }
  return parsed;
}

/** 把解析结果合并进真源（原地改传入的 VaultData，由调用方负责落盘）。 */
export function mergeVaultParsed(data: VaultData, p: VaultParsed, endFloor: number): void {
  data.events.push(...p.events);
  data.events.sort((a, b) => a.sourceFloors[0] - b.sourceFloors[0] || a.sourceFloors[1] - b.sourceFloors[1]);

  const upsertCharacter = (c: VaultCharacter) => {
    const i = data.characters.findIndex(x => x.name === c.name);
    if (i < 0) { data.characters.push({ ...c, firstFloor: c.firstFloor ?? endFloor }); return; }
    const old = data.characters[i];
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(c)) if (k !== 'name' && v !== undefined) patch[k] = v;
    data.characters[i] = { ...old, ...patch, firstFloor: old.firstFloor ?? endFloor, updatedFloor: endFloor };
  };
  p.newCharacters.forEach(upsertCharacter);
  p.characterUpdates.forEach(upsertCharacter);

  // 关系按「方向 + 称谓」去重：a→b 与 b→a 是两条独立边，不能被合并掉。
  for (const r of p.relations) {
    const i = data.relations.findIndex(x => x.a === r.a && x.b === r.b && x.label === r.label);
    if (i < 0) data.relations.push(r);
    else {
      const { migrated: _migrated, ...old } = data.relations[i];
      data.relations[i] = { ...old, ...r };
    }
  }
  for (const a of p.arcs) {
    const i = data.arcs.findIndex(x => x.name === a.name);
    if (i < 0) data.arcs.push(a);
    else {
      const old = data.arcs[i];
      data.arcs[i] = {
        ...old, trajectory: a.trajectory || old.trajectory, progress: a.progress || old.progress,
        moments: [...old.moments, ...a.moments].slice(-20), updatedFloor: endFloor,
      };
    }
  }
  const upsertWorld = <T extends { name: string; floors: number[]; firstFloor?: number; lastFloor?: number }>(
    target: T[], incoming: T[],
  ) => {
    for (const item of incoming) {
      const i = target.findIndex(x => x.name === item.name);
      if (i < 0) { target.push(item); continue; }
      const old = target[i];
      const patch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
        if (k === 'name' || k === 'floors' || v === undefined || v === '') continue;
        patch[k] = v;
      }
      const floors = [...new Set([...old.floors, ...item.floors])].sort((a, b) => a - b);
      target[i] = {
        ...old, ...patch, floors,
        firstFloor: Math.min(old.firstFloor ?? Infinity, item.firstFloor ?? endFloor),
        lastFloor: Math.max(old.lastFloor ?? 0, item.lastFloor ?? endFloor),
      } as T;
    }
  };
  upsertWorld(data.locations, p.locations);
  upsertWorld(data.items, p.items);
  if (p.keywords.length) data.keywords = p.keywords;
}

/** 供 UI/日志用的一句话统计。 */
export function parsedStats(p: VaultParsed): string {
  return `${p.events.length} 事件 / ${p.newCharacters.length + p.characterUpdates.length} 人物 / ${p.relations.length} 关系 / ${p.arcs.length} 弧光 / ${p.locations.length} 地点 / ${p.items.length} 物品`;
}

/** 生成下一条 evt-N 序号。 */
export function nextEventNumber(data: VaultData): number {
  let max = 0;
  for (const e of data.events) {
    const m = /^evt-(\d+)$/.exec(e.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

/** 校验来源标记与结构化字段一致（导入/编辑后自检用）。 */
export function markerMatches(ev: VaultEvent): boolean {
  return ev.summary.trim().endsWith(floorMarker(ev));
}
