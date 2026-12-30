/**
 * Vault 聊天级真源：chatMetadata[VAULT_KEY] 的读/写/校验/导入导出/回退。
 *
 * 复用柏宝书底层最稳的那一套：chat_metadata 保存 + saveMetadataDebounced 落盘、
 * CHAT_CHANGED 切聊天重载、Vue reactive 镜像供 UI。差异只在数据结构：
 * cursor 与每条概要的 sourceFloors 都在包里显式往返，绝不「导入后默认已总结到最新楼层」。
 */
import { getContext } from '@/st/context';
import { reactive } from 'vue';
import {
  VAULT_KEY, VAULT_MAX_BATCHES, VAULT_PACKAGE_LEGACY_VERSION, VAULT_PACKAGE_MIN_VERSION,
  VAULT_PACKAGE_TYPE, VAULT_PACKAGE_VERSION, VAULT_RELATIONS_VERSION, VAULT_VERSION,
  coreSnapshot, createEmptyVault, fromCore, floorMarker,
} from './types';
import type {
  VaultAnchor, VaultArc, VaultBatch, VaultCharacter, VaultCore, VaultData, VaultEvent,
  VaultItem, VaultLocation, VaultPackage, VaultRelation,
} from './types';

/** UI 读的响应式镜像；写操作一律走下面的 mutators，保证落盘。 */
export const vaultData = reactive<VaultData>(createEmptyVault());

/** 递增版本号：chat 非响应式，面板靠它感知「已重载/已改动」。 */
export const vaultMeta = reactive({ rev: 0, chatId: '', lastError: '' });

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}
function finite(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}
function int(v: unknown, fallback = 0): number {
  return Math.floor(finite(v, fallback));
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function strings(v: unknown): string[] {
  return arr(v).map(x => str(x).trim()).filter(Boolean);
}
function floors(v: unknown, max: number): [number, number] {
  const a = Array.isArray(v) ? int(v[0], 0) : 0;
  const b = Array.isArray(v) ? int(v[1], a) : a;
  const limit = max || Number.MAX_SAFE_INTEGER;
  const lo = Math.max(0, Math.min(a, b, limit));
  const hi = Math.max(lo, Math.min(Math.max(a, b), limit));
  return [lo, hi];
}

/** 把任意来源（旧包/手改/损坏数据）规整成合法 VaultData。纯函数，测试直接调用。 */
export function normalizeVaultData(raw: unknown, chatLength = Number.MAX_SAFE_INTEGER): VaultData {
  const out = createEmptyVault();
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  const max = chatLength > 0 ? chatLength : Number.MAX_SAFE_INTEGER;
  out.cursor = Math.max(0, Math.min(int(o.cursor, 0), max));
  out.updatedAt = finite(o.updatedAt, 0);
  out.relationsVersion = VAULT_RELATIONS_VERSION;

  const ids = new Set<string>();
  // 起始楼已超出当前聊天长度的概要不可能出自这份聊天，直接丢弃（parsePackage 会提示丢了几条），
  // 绝不把它悄悄改写成最后一楼——那正是「导入后来源楼层全乱」的典型成因。
  const rawEvents = arr(o.events).filter(e => {
    const x = (e && typeof e === 'object' ? e : {}) as Record<string, any>;
    const a = Array.isArray(x.sourceFloors) ? int(x.sourceFloors[0], 0) : 0;
    return a <= max;
  });
  out.events = rawEvents.map((e, i): VaultEvent => {
    const x = (e && typeof e === 'object' ? e : {}) as Record<string, any>;
    const [a, b] = floors(x.sourceFloors, max);
    const list = Array.isArray(x.sourceList) ? x.sourceList.map((n: unknown) => int(n, 0)).filter((n: number) => n > 0 && n <= max) : undefined;
    let id = str(x.id, `evt-${i + 1}`);
    if (ids.has(id)) id = `evt-${i + 1}-${Date.now().toString(36)}`;
    ids.add(id);
    // 概要正文里的来源标记只是展示用：真值永远取结构化的 sourceFloors，导入丢标记也能补回。
    const body = str(x.summary).replace(/[（(]\s*#\d+(?:\s*[-、,，]\s*#?\d+)*\s*[)）]\s*$/u, '').trim();
    return {
      id,
      title: str(x.title),
      timeLabel: str(x.timeLabel),
      summary: body ? `${body} ${floorMarker({ sourceFloors: [a, b], sourceList: list?.length ? list : undefined })}` : '',
      participants: strings(x.participants),
      memoryRole: (['状态变化', '约定承诺', '信息揭示', '偏好习惯', '具体经历'] as const).includes(x.memoryRole)
        ? x.memoryRole : '具体经历',
      causedBy: strings(x.causedBy).filter(c => /^evt-\d+$/.test(c)),
      sourceFloors: [a, b],
      ...(list?.length ? { sourceList: [...new Set(list)].sort((p, q) => p - q) } : {}),
      batchId: str(x.batchId),
      addedAt: Math.max(0, Math.min(int(x.addedAt, b), max)),
    };
  }).filter(e => e.summary);

  out.characters = arr(o.characters).map((c): VaultCharacter => {
    const x = (c && typeof c === 'object' ? c : {}) as Record<string, any>;
    return {
      name: str(x.name), aliases: strings(x.aliases), title: str(x.title) || undefined,
      gender: str(x.gender) || undefined, appearance: str(x.appearance) || undefined,
      personality: str(x.personality) || undefined, outfit: str(x.outfit) || undefined,
      condition: str(x.condition) || undefined, relation: str(x.relation) || undefined,
      ties: str(x.ties) || undefined, stance: str(x.stance) || undefined,
      location: str(x.location) || undefined, important: x.important === true,
      firstFloor: int(x.firstFloor, 0) || undefined, updatedFloor: int(x.updatedFloor, 0) || undefined,
    };
  }).filter(c => c.name);

  // 旧版关系是「a ↔ b」一条无向边，无法表达「一个恨对方、一个爱对方」。
  // 缺 relationsVersion 的数据（旧包 / 旧存档）自动拆成 a→b 与 b→a 两条有向边并打迁移标记。
  const legacy = int(o.relationsVersion, 1) < VAULT_RELATIONS_VERSION;
  const relSeen = new Set<string>();
  out.relations = arr(o.relations).flatMap((r): VaultRelation[] => {
    const x = (r && typeof r === 'object' ? r : {}) as Record<string, any>;
    const base: VaultRelation = {
      a: str(x.a), b: str(x.b), label: str(x.label),
      trend: str(x.trend) || undefined, attitude: str(x.attitude) || undefined,
      note: str(x.note) || undefined,
      floors: Array.isArray(x.floors) ? floors(x.floors, max) : undefined,
      ...(x.migrated === true ? { migrated: true } : {}),
    };
    if (!base.a || !base.b || !base.label) return [];
    const pairs = legacy ? [base, { ...base, a: base.b, b: base.a, migrated: true }] : [base];
    return pairs.filter(p => {
      const k = `${p.a}|${p.b}|${p.label}`;
      if (relSeen.has(k)) return false;
      relSeen.add(k);
      return true;
    });
  });

  out.arcs = arr(o.arcs).map((a): VaultArc => {
    const x = (a && typeof a === 'object' ? a : {}) as Record<string, any>;
    return {
      name: str(x.name), trajectory: str(x.trajectory),
      progress: Math.max(0, Math.min(100, int(x.progress, 0))),
      moments: arr(x.moments).map(m => ({ text: str((m as any)?.text), floor: int((m as any)?.floor, 0) || undefined })).filter(m => m.text),
      updatedFloor: int(x.updatedFloor, 0) || undefined,
    };
  }).filter(a => a.name);

  const world = (w: any) => ({
    floors: Array.isArray(w?.floors) ? w.floors.map((n: unknown) => int(n, 0)).filter((n: number) => n > 0 && n <= max) : [],
    firstFloor: int(w?.firstFloor, 0) || undefined,
    lastFloor: int(w?.lastFloor, 0) || undefined,
  });
  out.locations = arr(o.locations).map((l): VaultLocation => {
    const x = (l && typeof l === 'object' ? l : {}) as Record<string, any>;
    return { name: str(x.name), path: strings(x.path), desc: str(x.desc) || undefined, note: str(x.note) || undefined, ...world(x) };
  }).filter(l => l.name);
  out.items = arr(o.items).map((it): VaultItem => {
    const x = (it && typeof it === 'object' ? it : {}) as Record<string, any>;
    return {
      name: str(x.name), desc: str(x.desc) || undefined, significance: str(x.significance) || undefined,
      owner: str(x.owner) || undefined, location: str(x.location) || undefined,
      status: str(x.status) || undefined, ...world(x),
    };
  }).filter(it => it.name);
  out.keywords = arr(o.keywords).map(k => ({ text: str((k as any)?.text), weight: str((k as any)?.weight, '一般') })).filter(k => k.text);
  out.batches = arr(o.batches).slice(-VAULT_MAX_BATCHES).map((b): VaultBatch => {
    const x = (b && typeof b === 'object' ? b : {}) as Record<string, any>;
    return {
      id: str(x.id), at: finite(x.at, 0), fromFloor: int(x.fromFloor, 0), toFloor: int(x.toFloor, 0),
      eventIds: strings(x.eventIds),
      snapshot: normalizeCore(x.snapshot, max),
    };
  }).filter(b => b.id);
  return out;
}

function normalizeCore(raw: unknown, max: number): VaultCore {
  const { batches: _b, ...core } = normalizeVaultData(raw, max);
  return core;
}

/** 从当前聊天载入真源；无 metadata 时得到空数据（不触碰原版 memory 森林）。 */
export function loadVault(): void {
  const ctx = getContext();
  const raw = (ctx?.chatMetadata as Record<string, unknown> | undefined)?.[VAULT_KEY];
  const chatLength = ctx?.getCurrentChatId?.() ? (ctx.chat?.length ?? 0) : 0;
  Object.assign(vaultData, normalizeVaultData(raw, chatLength));
  vaultMeta.chatId = ctx?.getCurrentChatId?.() ?? '';
  vaultMeta.rev++;
}

/** 写回 chat_metadata 并防抖落盘。immediate=true 时同步等落盘（导入/回退用）。 */
export function saveVault(immediate = false): void {
  const ctx = getContext();
  if (!ctx?.chatMetadata) return;
  const snapshot = JSON.parse(JSON.stringify(vaultData)) as VaultData;
  snapshot.version = VAULT_VERSION;
  snapshot.updatedAt = Date.now();
  (ctx.chatMetadata as Record<string, unknown>)[VAULT_KEY] = snapshot;
  vaultData.updatedAt = snapshot.updatedAt;
  if (immediate) void ctx.saveMetadata?.();
  else ctx.saveMetadataDebounced?.();
  vaultMeta.rev++;
}

/** 所有写操作的统一入口：改内存镜像 → 落盘 → 通知 UI。 */
export function mutateVault(fn: (d: VaultData) => void, immediate = false): void {
  fn(vaultData);
  saveVault(immediate);
}

/** 手动修正「已总结到第几楼」——MemoryVault 里不给改的那个值，这里是一等公民。 */
export function setCursor(floor: number): void {
  const ctx = getContext();
  const max = ctx?.chat?.length ?? 0;
  const value = Math.max(0, Math.min(Math.floor(floor), max));
  mutateVault(d => { d.cursor = value; }, true);
}

/** 追加一次批次（含撤销快照）。返回批次 id。 */
export function pushBatch(fromFloor: number, toFloor: number, eventIds: string[]): string {
  const id = `batch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  mutateVault(d => {
    const snapshot = coreSnapshot(d);
    d.batches.push({ id, at: Date.now(), fromFloor, toFloor, eventIds, snapshot });
    if (d.batches.length > VAULT_MAX_BATCHES) d.batches.splice(0, d.batches.length - VAULT_MAX_BATCHES);
    d.cursor = toFloor;
  }, true);
  return id;
}

/** 回退最近一次总结：用批次快照原样还原（cursor 与所有 sourceFloors 一起还原）。 */
export function undoLastBatch(): boolean {
  const last = vaultData.batches[vaultData.batches.length - 1];
  if (!last) return false;
  const remaining = vaultData.batches.slice(0, -1);
  mutateVault(d => { Object.assign(d, fromCore(last.snapshot, remaining)); }, true);
  return true;
}

/* ============ 导入导出 ============ */

/** 校验记忆包里可选的 L0 锚点（导入时再写回私有 IndexedDB）。 */
export function normalizeAnchors(raw: unknown, max: number): VaultAnchor[] {
  return arr(raw).map((a): VaultAnchor => {
    const x = (a && typeof a === 'object' ? a : {}) as Record<string, any>;
    const floor = int(x.floor, 0);
    const edges = arr(x.edges).map(e => ({
      s: str((e as any)?.s), t: str((e as any)?.t), r: str((e as any)?.r),
    })).filter(e => e.s && e.t && e.r).slice(0, 3);
    return {
      id: str(x.id, `atom-${floor}-0`), floor,
      scene: str(x.scene), edges, where: str(x.where),
      quality: finite(x.quality, 0),
    };
  }).filter(a => a.floor > 0 && a.floor <= max && a.scene.length >= 15);
}

/** 生成记忆包（纯函数，便于测试）。cursor、每条的来源楼层、批次快照全部带走；锚点可选。 */
export function buildPackage(
  data: VaultData, chat: { id?: string; characterName?: string; length: number }, anchors?: VaultAnchor[],
): VaultPackage {
  return {
    type: VAULT_PACKAGE_TYPE,
    version: VAULT_PACKAGE_VERSION,
    exportedAt: Date.now(),
    chat: { ...chat, length: Math.max(0, Math.floor(chat.length)) },
    data: JSON.parse(JSON.stringify(data)) as VaultData,
    ...(anchors?.length ? { anchors: JSON.parse(JSON.stringify(anchors)) as VaultAnchor[] } : {}),
  };
}

export interface ImportResult {
  ok: boolean;
  data?: VaultData;
  /** 给面板展示的核对信息 */
  summary?: { cursor: number; events: number; withSource: number; chatLength: number; anchors: number; fixed: string[] };
  /** 包里带的逐楼锚点，由 UI 写回私有 IndexedDB */
  anchors?: VaultAnchor[];
  error?: string;
}

/**
 * 校验并规范化导入包。与 MemoryVault 的关键差别：
 *  - 不要求重新解析概要正文里的 (#X-Y) 才能得到来源楼层；
 *  - cursor 缺省/非法时**不**默认成最新楼层，而是回落到「已有事件的最大来源楼层」，并写入 fixed 供提示；
 *  - overrideCursor 由用户显式给出时优先（面板里可改）。
 *  - 楼层数超过当前聊天长度时裁剪到聊天长度，绝不静默把 cursor 推到聊天末尾。
 */
export function parsePackage(raw: unknown, chatLength: number, overrideCursor?: number): ImportResult {
  const p = raw as Partial<VaultPackage> | null;
  if (!p || typeof p !== 'object') return { ok: false, error: '不是有效的 JSON 记忆包' };
  if (p.type !== VAULT_PACKAGE_TYPE) return { ok: false, error: `记忆包类型不匹配（期望 ${VAULT_PACKAGE_TYPE}）` };
  if (!Number.isInteger(p.version) || (p.version as number) < VAULT_PACKAGE_MIN_VERSION || (p.version as number) > VAULT_PACKAGE_VERSION) {
    return { ok: false, error: `记忆包版本不支持：${String(p.version)}` };
  }
  if (!p.data || typeof p.data !== 'object' || !Array.isArray(p.data.events)) return { ok: false, error: '记忆包缺少 data.events' };

  const fixed: string[] = [];
  const max = Math.max(0, Math.floor(chatLength));
  const data = normalizeVaultData(p.data, max);
  if (p.version === VAULT_PACKAGE_LEGACY_VERSION || int((p.data as any)?.relationsVersion, 1) < VAULT_RELATIONS_VERSION) { // v1 无向关系
    const n = data.relations.filter(r => r.migrated).length;
    fixed.push(`旧版无向关系已拆成双向（新增 ${n} 条反向边），可到「关系网」页分别修正`);
  }
  const dropped = (p.data.events as unknown[]).length - data.events.length;
  if (dropped > 0) fixed.push(`${dropped} 条概要的来源楼层超出当前聊天（${max} 楼），已丢弃`);
  const rawCursor = p.data.cursor;
  let cursor = typeof rawCursor === 'number' && Number.isFinite(rawCursor)
    ? Math.max(0, Math.min(Math.floor(rawCursor), max))
    : 0;
  if (typeof rawCursor !== 'number' || !Number.isFinite(rawCursor)) {
    cursor = data.events.reduce((m, e) => Math.max(m, e.sourceFloors[1]), 0);
    fixed.push(`包里缺少已总结楼层，按事件最大来源楼层还原为 ${cursor}`);
  }
  if (typeof overrideCursor === 'number' && Number.isFinite(overrideCursor)) {
    cursor = Math.max(0, Math.min(Math.floor(overrideCursor), max));
  }
  const beyond = data.events.filter(e => e.sourceFloors[1] > cursor);
  if (beyond.length) fixed.push(`${beyond.length} 条事件的来源楼层超过已总结楼层，已保留但请核对游标`);
  data.cursor = cursor;
  const anchors = normalizeAnchors(p.anchors, max);
  if (anchors.length) fixed.push(`包内附带 ${anchors.length} 张逐楼锚点，导入后直接可用于细粒度召回`);
  else if (Array.isArray(p.anchors)) fixed.push('包内锚点为空或楼层越界，已忽略');
  return {
    ok: true,
    data,
    anchors: anchors.length ? anchors : undefined,
    summary: {
      cursor,
      events: data.events.length,
      withSource: data.events.filter(e => e.sourceFloors[1] > 0).length,
      chatLength: max,
      anchors: anchors.length,
      fixed,
    },
  };
}

/** 把校验过的包写进当前聊天（覆盖现有 Vault 数据）。 */
export function applyPackage(data: VaultData): void {
  mutateVault(d => { Object.assign(d, JSON.parse(JSON.stringify(data))); }, true);
}

/**
 * 删档：清空**当前聊天**的事件卡记忆（不动聊天记录本身、不动原版柏宝书数据）。
 * 直接从 chat_metadata 删除整个 key，避免留下空壳导致旧快照/批次被误恢复。
 * 隐藏状态的恢复由 UI 层按需调用 hide.ts，两层职责分开。
 */
export function resetVault(): void {
  const ctx = getContext();
  if (ctx?.chatMetadata) {
    delete (ctx.chatMetadata as Record<string, unknown>)[VAULT_KEY];
    void ctx.saveMetadata?.();
  }
  Object.assign(vaultData, createEmptyVault());
  vaultMeta.rev++;
}

/* ============ CRUD（面板用；不引入只能改不能增删的 agent） ============ */

export function nextEventId(): string {
  let max = 0;
  for (const e of vaultData.events) {
    const m = /^evt-(\d+)$/.exec(e.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `evt-${max + 1}`;
}

export function upsertEvent(ev: VaultEvent): void {
  mutateVault(d => {
    const i = d.events.findIndex(x => x.id === ev.id);
    if (i >= 0) d.events[i] = ev;
    else d.events.push(ev);
    d.events.sort((a, b) => a.sourceFloors[0] - b.sourceFloors[0] || a.sourceFloors[1] - b.sourceFloors[1]);
  }, true);
}

export function removeEvent(id: string): void {
  mutateVault(d => {
    d.events = d.events.filter(e => e.id !== id);
    for (const e of d.events) e.causedBy = e.causedBy.filter(c => c !== id);
  }, true);
}

export function upsertCharacter(c: VaultCharacter): void {
  mutateVault(d => {
    const i = d.characters.findIndex(x => x.name === c.name);
    if (i >= 0) d.characters[i] = { ...d.characters[i], ...c }; else d.characters.push(c);
  }, true);
}
export function removeCharacter(name: string): void {
  mutateVault(d => { d.characters = d.characters.filter(c => c.name !== name); }, true);
}

export function upsertLocation(l: VaultLocation): void {
  mutateVault(d => {
    const i = d.locations.findIndex(x => x.name === l.name);
    if (i >= 0) d.locations[i] = { ...d.locations[i], ...l }; else d.locations.push(l);
  }, true);
}
export function removeLocation(name: string): void {
  mutateVault(d => { d.locations = d.locations.filter(l => l.name !== name); }, true);
}

export function upsertItem(it: VaultItem): void {
  mutateVault(d => {
    const i = d.items.findIndex(x => x.name === it.name);
    if (i >= 0) d.items[i] = { ...d.items[i], ...it }; else d.items.push(it);
  }, true);
}
export function removeItem(name: string): void {
  mutateVault(d => { d.items = d.items.filter(it => it.name !== name); }, true);
}

/** 剧情标签的增删改（模型每批可能替换整组，面板也要能手动改）。 */
export function upsertKeyword(text: string, weight = '一般'): void {
  const name = text.trim();
  if (!name) return;
  mutateVault(d => {
    const i = d.keywords.findIndex(k => k.text === name);
    if (i >= 0) d.keywords[i] = { text: name, weight };
    else d.keywords.push({ text: name, weight });
    d.keywords = d.keywords.slice(0, 8);
  }, true);
}
export function removeKeyword(text: string): void {
  mutateVault(d => { d.keywords = d.keywords.filter(k => k.text !== text); }, true);
}

/** 切聊天生命周期：沿用柏宝书 bindChatLifecycle 的范式，先保存再重载。 */
export function bindVaultLifecycle(): void {
  const ctx = getContext();
  if (!ctx?.eventSource || !ctx?.eventTypes) return;
  ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => { loadVault(); });
  loadVault();
}
