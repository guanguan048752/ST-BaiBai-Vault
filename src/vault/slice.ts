/**
 * 把「未总结的楼层」变成发给模型的完整聊天记录。
 *
 * 对齐事件卡总结的核心思路：请求里**只有**清洗过的聊天正文 + 协议提示词 + 已有总结状态，
 * 没有世界书、角色卡描述、人设、破限或预设拼装。清洗复用柏宝书 timeTag 的既有能力，
 * 但这里不裁剪到 <bbs_start>…</bbs_end> 正文段——要的就是完整记录，只整块删除标签噪声。
 */
import type { STMessage } from '@/st/context';
import { stripThinkBlocks } from '@/memory/timeTag';

export interface FilterRule { start: string; end: string }

export const DEFAULT_FILTER_RULES: FilterRule[] = [
  { start: '<think>', end: '</think>' },
  { start: '<thinking>', end: '</thinking>' },
  { start: '<analysis>', end: '</analysis>' },
  { start: '```', end: '```' },
];

function escapeRe(v: string): string {
  return v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 成对标签整块删除；单端标签按截断语义处理。与事件卡总结的过滤口径一致。 */
export function applyFilterRules(text: string, rules: FilterRule[] = DEFAULT_FILTER_RULES): string {
  let out = String(text ?? '');
  for (const rule of rules) {
    const start = rule.start || '';
    const end = rule.end || '';
    if (start && end) out = out.replace(new RegExp(`${escapeRe(start)}[\\s\\S]*?${escapeRe(end)}`, 'gi'), '');
    else if (start) {
      const at = out.toLowerCase().indexOf(start.toLowerCase());
      if (at !== -1) out = out.slice(0, at);
    } else if (end) {
      const at = out.toLowerCase().indexOf(end.toLowerCase());
      if (at !== -1) out = out.slice(at + end.length);
    }
  }
  return out;
}

/**
 * 去标签但保留全部正文：
 *  - 思维链 / 代码块 / HTML 注释 / 柏宝书托管旁注整块删；
 *  - 时间标签 <bbs_start>/<bbs_end> 转成可读的一行文本（时间线总结要用到，不能当噪声丢）；
 *  - 其余标签（如状态栏自定义块）由可配规则处理，正文一字不裁。
 */
export function cleanForSummary(mes: string, rules: FilterRule[] = DEFAULT_FILTER_RULES): string {
  let s = String(mes ?? '').normalize('NFKC').replace(/\r\n?/g, '\n');
  s = stripThinkBlocks(s);
  s = applyFilterRules(s, rules);
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  const times: string[] = [];
  s = s.replace(/<bbs_start>([\s\S]*?)<\/bbs_start>/gi, (_m, t: string) => {
    const v = String(t).trim();
    if (v) times.push(`起始时间：${v}`);
    return '';
  });
  s = s.replace(/<bbs_end>([\s\S]*?)<\/bbs_end>/gi, (_m, t: string) => {
    const v = String(t).trim();
    if (v) times.push(`结束时间：${v}`);
    return '';
  });
  s = s.replace(/<bbs_(?:items|vars)[\s\S]*?<\/bbs_(?:items|vars)>/gi, '');
  s = s.replace(/<horae[\s\S]*?<\/horae>/gi, '');
  s = s.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu, ' ');
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return times.length ? `${times.join('；')}\n${s}`.trim() : s;
}

export interface SliceOptions {
  /** 已总结到第几楼（1-based，0=从未总结） */
  cursor: number;
  /** 目标楼（1-based，含）；默认总结到最新楼 */
  target?: number;
  maxFloors: number;
  maxChars: number;
  /** 末尾保留几楼不总结（避免总结到还在生成的楼） */
  delayFloors: number;
  name1: string;
  name2: string;
  rules?: FilterRule[];
}

export interface VaultSlice {
  text: string;
  /** 实际送进模型的楼层号（1-based，升序）；模型输出的 #N 必须落在这里 */
  floors: number[];
  from: number;
  to: number;
  /** 因 maxFloors/maxChars 限制没装下的后续楼数 */
  remaining: number;
  /** 目标截止楼（1-based），也是本批成功后 cursor 的新值 */
  endFloor: number;
}

/**
 * 构造切片。楼层号直接用 1-based，与包里的 cursor/sourceFloors 同口径，
 * 避免「0-based 内部索引 ↔ 1-based 展示/提示词」来回换算造成导入后错位。
 */
export function buildSlice(chat: STMessage[], opts: SliceOptions): VaultSlice {
  const rules = opts.rules ?? DEFAULT_FILTER_RULES;
  const len = chat.length;
  const hardEnd = Math.max(0, len - Math.max(0, Math.floor(opts.delayFloors)));
  const end = Math.min(opts.target && opts.target > 0 ? Math.floor(opts.target) : hardEnd, hardEnd);
  const start = Math.max(1, Math.floor(opts.cursor) + 1);
  const empty: VaultSlice = { text: '', floors: [], from: start, to: 0, remaining: 0, endFloor: end };
  if (start > end) return empty;

  const maxFloors = Math.max(1, Math.floor(opts.maxFloors));
  const maxChars = Math.max(1000, Math.floor(opts.maxChars));
  const blocks: string[] = [];
  const floors: number[] = [];
  let chars = 0;
  let to = 0;
  let stopped = false;
  for (let n = start; n <= end; n++) {
    const m = chat[n - 1];
    if (!m || m.extra?.bbs_omit) { to = n; continue; } // 番外楼：完全忽略，但仍算「已总结过」
    const body = cleanForSummary(m.mes, rules);
    const speaker = m.name || (m.is_user ? opts.name1 || '用户' : opts.name2 || '角色');
    const block = `#${n} 【${speaker}】${body ? `\n${body}` : ''}`;
    if (floors.length >= maxFloors || (blocks.length && chars + block.length > maxChars)) { stopped = true; break; }
    blocks.push(block);
    if (body) floors.push(n);
    chars += block.length + 2;
    to = n;
  }
  const remaining = stopped ? end - to : 0;
  return {
    text: blocks.join('\n\n'),
    floors,
    from: start,
    to,
    remaining,
    endFloor: stopped ? to : end,
  };
}

/** 发给模型的范围描述，如「第 21-55 楼」。 */
export function sliceRange(slice: VaultSlice): string {
  return slice.to >= slice.from ? `第 ${slice.from}-${slice.to} 楼` : '（无新楼层）';
}
