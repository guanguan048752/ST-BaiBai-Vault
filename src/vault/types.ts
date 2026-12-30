/**
 * 事件卡记忆的数据模型（Vault 模式）。
 *
 * 与柏宝书原版的「叶子在消息 extra + 压缩节点森林」平行、互不覆盖：
 *  - 真源只有一份：chatMetadata[VAULT_KEY]（VaultData）。随聊天文件走，切聊天自动隔离。
 *  - 楼层编号**一律 1-based**，与发给模型的 #N、面板显示、导入导出包完全一致；
 *    只有取 chat[i] 时才 -1。原版用 0-based mesid，两者不混用，避免「导入后错位一层」。
 *  - cursor（已总结到第几楼）与每条概要的 sourceFloors（出自哪几层楼）都是**结构化字段**，
 *    不是藏在正文里的文本。导入导出包原样带走，不依赖重新解析、不默认重置为最新楼层。
 */

export const VAULT_KEY = 'baibai_book_vault';
export const VAULT_VERSION = 1;
export const VAULT_PACKAGE_TYPE = 'BaiBaiBookVaultMemory';
export const VAULT_PACKAGE_VERSION = 1;

/** 事件的「记忆用途」，沿用事件卡总结的分类口径。 */
export const VAULT_MEMORY_ROLES = ['状态变化', '约定承诺', '信息揭示', '偏好习惯', '具体经历'] as const;
export type VaultMemoryRole = (typeof VAULT_MEMORY_ROLES)[number];

/** 一张事件卡＝时间线上的一件事。 */
export interface VaultEvent {
  id: string;
  title: string;
  /** 故事内时间（时间线用），写法由提示词约束，不能只写「今天」 */
  timeLabel: string;
  /** 概要正文，末尾带规范化的来源标记 (#X) / (#X-Y) */
  summary: string;
  /** 参与该事件的人（正式名，不用代词/别名） */
  participants: string[];
  memoryRole: VaultMemoryRole;
  /** 直接前因：已有事件的 evt-N id */
  causedBy: string[];
  /** 结构化来源范围，1-based，闭区间。检索/扩散/导入导出都只读它 */
  sourceFloors: [number, number];
  /** 原文用 (#X、#Y) 离散标记时保留离散楼层；缺省表示连续区间 */
  sourceList?: number[];
  /** 产生它的批次 id，回退时用来定位 */
  batchId: string;
  /** 批次截止楼层（1-based），用于「截至某楼已记录过哪些事件」的筛选 */
  addedAt: number;
}

/** 人物档案：比原版更偏「丰富的人物信息和关系网」。 */
export interface VaultCharacter {
  name: string;
  aliases?: string[];
  title?: string;
  gender?: string;
  /** 固定外貌（长期体貌） */
  appearance?: string;
  personality?: string;
  /** 当前着装/当前状态（覆盖型） */
  outfit?: string;
  condition?: string;
  /** 与主角（用户）的关系 */
  relation?: string;
  /** 与其他角色的关系 */
  ties?: string;
  /** 对主角的态度/看法 */
  stance?: string;
  location?: string;
  important?: boolean;
  firstFloor?: number;
  updatedFloor?: number;
}

/** 关系网的一条边。 */
export interface VaultRelation {
  a: string;
  b: string;
  label: string;
  trend?: string;
  note?: string;
  floors?: [number, number];
}

/** 人物弧光：阶段 + 进度 + 推动变化的关键时刻。 */
export interface VaultArc {
  name: string;
  trajectory: string;
  /** 0～100，与提示词同一刻度 */
  progress: number;
  moments: Array<{ text: string; floor?: number }>;
  updatedFloor?: number;
}

/** 已出现过的地点（世界信息，原版总结里最弱的一块）。 */
export interface VaultLocation {
  name: string;
  /** 由大到小的层级路径 */
  path?: string[];
  desc?: string;
  /** 谁在此、这里发生过什么（一句话） */
  note?: string;
  /** 出现过的楼层（可离散） */
  floors: number[];
  firstFloor?: number;
  lastFloor?: number;
}

/** 重要物品（世界信息）。 */
export interface VaultItem {
  name: string;
  desc?: string;
  owner?: string;
  location?: string;
  /** 当前状态/变化 */
  status?: string;
  floors: number[];
  firstFloor?: number;
  lastFloor?: number;
}

/** 一次批量总结的批次记录。snapshot 是「本次落盘前」的核心快照，供回退原样还原。 */
export interface VaultBatch {
  id: string;
  at: number;
  fromFloor: number;
  toFloor: number;
  eventIds: string[];
  /** 不含 batches 自身，避免快照递归膨胀 */
  snapshot: VaultCore;
}

/** 撤销快照的核心内容（与 VaultData 去掉 batches 字段同构）。 */
export type VaultCore = Omit<VaultData, 'batches'>;

/** 聊天级真源。 */
export interface VaultData {
  version: number;
  /** 已总结到第几楼（1-based，0 = 尚未总结任何楼） */
  cursor: number;
  events: VaultEvent[];
  characters: VaultCharacter[];
  relations: VaultRelation[];
  arcs: VaultArc[];
  locations: VaultLocation[];
  items: VaultItem[];
  keywords: Array<{ text: string; weight: string }>;
  /** 最近的批次（含撤销快照），最多保留 VAULT_MAX_BATCHES 条 */
  batches: VaultBatch[];
  updatedAt: number;
}

/** 导入导出记忆包：cursor 与 sourceFloors 是包的一等字段。 */
export interface VaultPackage {
  type: typeof VAULT_PACKAGE_TYPE;
  version: number;
  exportedAt: number;
  chat: { id?: string; characterName?: string; length: number };
  data: VaultData;
}

export const VAULT_MAX_BATCHES = 20;

export function createEmptyVault(): VaultData {
  return {
    version: VAULT_VERSION,
    cursor: 0,
    events: [],
    characters: [],
    relations: [],
    arcs: [],
    locations: [],
    items: [],
    keywords: [],
    batches: [],
    updatedAt: 0,
  };
}

/** 取撤销快照（深拷贝，切断与当前响应式/内存对象的引用）。 */
export function coreSnapshot(data: VaultData): VaultCore {
  const { batches: _batches, ...core } = data;
  return JSON.parse(JSON.stringify(core)) as VaultCore;
}

/** 从快照还原成完整数据（回退时保留当前 batches，但去掉被回退的那一条）。 */
export function fromCore(core: VaultCore, batches: VaultBatch[] = []): VaultData {
  return { ...(JSON.parse(JSON.stringify(core)) as VaultCore), batches, updatedAt: Date.now() };
}

/** 楼层标记的展示文本（与提示词约定的规范格式一致）。 */
export function floorMarker(ev: Pick<VaultEvent, 'sourceFloors' | 'sourceList'>): string {
  const [a, b] = ev.sourceFloors;
  if (ev.sourceList?.length) return `(#${ev.sourceList.join('、#')})`;
  return a === b ? `(#${a})` : `(#${a}-${b})`;
}

/** 事件所属的楼层区间是否落在给定范围内（含部分重叠）。 */
export function overlaps(ev: VaultEvent, from: number, to: number): boolean {
  return ev.sourceFloors[0] <= to && ev.sourceFloors[1] >= from;
}
