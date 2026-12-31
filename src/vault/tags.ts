/**
 * 标签剔除：所有「把聊天正文交给模型」的出口共用的一套规则。
 *
 * 本库的正文只有一条通路 cleanForSummary()，总结请求、召回查询构造、原文证据片段、
 * 向量文档、L0 逐楼锚点的原文都从它走，因此这里改一次就能保证四路请求口径一致：
 * 被剔除的标签及其内容不会发给总结模型、不会进向量模型的文档、也不会发给锚点小模型。
 *
 * 借鉴 ST-SevenDaysCal 的「剔除包裹符」设置（keepTags / extraTags）与命名中括号剔除
 * [DRAFT]...[/DRAFT] 的思路，但我们是「保留全部正文、只整块删除噪声」，
 * 所以只实现可编辑的额外剔除规则，不做白名单反转。
 */
import { vaultSettings } from './settings';

export interface FilterRule { start: string; end: string }

/** 内置固定剔除项：思维链与代码块，用户不能误关。额外项在设置页「剔除标签」里增删。 */
export const DEFAULT_FILTER_RULES: FilterRule[] = [
  { start: '<think>', end: '</think>' },
  { start: '<thinking>', end: '</thinking>' },
  { start: '<analysis>', end: '</analysis>' },
  { start: '```', end: '```' },
];

export const DEFAULT_EXCLUDE_TAGS = 'reasoning,outline_widget,status_bar,summary_widget';

const TAG_NAME = /^[\p{L}][\p{L}\p{M}\p{N}_-]*$/u;

/**
 * 解析用户填的剔除标签。支持逗号/中文逗号/分号/竖线/换行分隔，一行一项：
 *  - `think` 或 `<think>`  → 成对 `<think>...</think>` 整块删；
 *  - `[DRAFT]...[/DRAFT]` 或 `[DRAFT]` → 成对命名中括号整块删；
 *  - `START...END`         → 显式的成对包裹符，原样使用（如 `<!--X-->...<!--/X-->`）。
 * 未知/非法字符一律丢弃，避免用户手滑写成一个正则把正文吃掉。
 */
export function parseTagRules(input: string, extra: FilterRule[] = []): FilterRule[] {
  const out: FilterRule[] = [];
  const seen = new Set<string>();
  const push = (start: string, end: string) => {
    const k = `${start.toLowerCase()}\u0000${end.toLowerCase()}`;
    if (!start || seen.has(k)) return;
    seen.add(k);
    out.push({ start, end });
  };
  for (const item of String(input ?? '').split(/[,，;；|\n\r]+/u).map(s => s.trim()).filter(Boolean)) {
    const named = /^\[([\p{L}\p{N}_-]+)\](?:\.\.\.\[\/\1\])?$/iu.exec(item);
    if (named) { push(`[${named[1]}]`, `[/${named[1]}]`); continue; }
    const dot = item.indexOf('...');
    if (dot > 0 && dot === item.lastIndexOf('...') && dot + 3 < item.length) {
      push(item.slice(0, dot), item.slice(dot + 3));
      continue;
    }
    const name = item.replace(/^<\s*([^<>]+?)\s*>$/u, '$1').trim();
    if (TAG_NAME.test(name)) push(`<${name}>`, `</${name}>`);
  }
  for (const r of extra) push(r.start, r.end);
  return out;
}

/** 当前生效的规则：内置固定项 + 设置页可编辑的额外项。 */
export function activeFilterRules(): FilterRule[] {
  return [...DEFAULT_FILTER_RULES, ...parseTagRules(vaultSettings.filters.excludeTags)];
}

/** 格式化设置值（保存时把用户填的乱序/重复文本收敛成稳定列表）。 */
export function formatExcludeTags(input: string): string {
  return parseTagRules(input).map(r => r.end ? `${r.start}...${r.end}` : r.start).join(',');
}

function escapeRe(v: string): string {
  return v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 成对标签整块删除；单端标签按截断语义处理。与事件卡总结的过滤口径一致。 */
export function applyFilterRules(text: string, rules: FilterRule[] = activeFilterRules()): string {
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
