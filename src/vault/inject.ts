/**
 * 注入层：沿柏宝书底层的 setExtensionPrompt 通道，但用独立 key，
 * 不与原版的历史摘要/状态卡/向量召回槽互相覆盖。
 *
 * 两个槽：
 *  - 常态记忆：最近时间线 + 人物名册/关系网/弧光 + 地点与重要物品（每次落盘后刷新）；
 *  - 回合召回：多关卡筛选出的旧记忆（每轮生成前由 recall.ts 写）。
 */
import { getContext } from '@/st/context';
import { vaultSettings, vaultMode } from './settings';
import { vaultData } from './store';
import { formatEventLine } from './prompt';
import type { VaultData, VaultEvent } from './types';

export const VAULT_INJECT_KEY = 'baibai_vault_memory';
export const VAULT_RECALL_KEY = 'baibai_vault_recall';
const IN_CHAT = 1;
const ROLE_SYSTEM = 0;

/** 注入文本（纯函数，测试可直接调用）。 */
export function buildVaultMemoryText(data: VaultData = vaultData): string {
  const cfg = vaultSettings.injection;
  const parts: string[] = [];
  const recent = data.events.slice(-Math.max(0, cfg.maxRecentEvents));
  if (recent.length) {
    parts.push('[剧情时间线]');
    for (const e of recent) parts.push(`- ${formatEventLine(e)}`);
    const omitted = data.events.length - recent.length;
    if (omitted > 0) parts.push(`（更早还有 ${omitted} 条事件，需要时按话题召回）`);
  }
  if (cfg.includeCharacters && data.characters.length) {
    parts.push('\n[人物名册]');
    for (const c of data.characters) {
      const bits = [c.title, c.gender, c.appearance, c.personality, c.relation, c.ties, c.stance, c.outfit, c.condition, c.location].filter(Boolean);
      parts.push(`- ${c.name}${bits.length ? `：${bits.join('；')}` : ''}`);
    }
  }
  if (cfg.includeKeywords && data.keywords.length) {
    parts.push(`\n[剧情标签] ${data.keywords.map(k => `${k.text}（${k.weight}）`).join('、')}`);
  }
  if (cfg.includeRelations && data.relations.length) {
    parts.push('\n[关系网（每行只代表 a 单方面对 b 的看法，勿据此推断反向态度）]');
    for (const r of data.relations) parts.push(`- ${r.a} → ${r.b}：${r.label}${r.trend ? `（${r.trend}）` : ''}${r.attitude ? `，${r.attitude}` : ''}${r.note ? `；依据：${r.note}` : ''}`);
  }
  if (cfg.includeArcs && data.arcs.length) {
    parts.push('\n[人物弧光]');
    for (const a of data.arcs) parts.push(`- ${a.name}：${a.trajectory}（进度 ${a.progress}）${a.moments.length ? `，最近：${a.moments[a.moments.length - 1].text}` : ''}`);
  }
  if (cfg.includeWorld) {
    if (data.locations.length) {
      parts.push('\n[已出现过的地点]');
      for (const l of data.locations) parts.push(`- ${l.path?.length ? l.path.join('/') : l.name}${l.desc ? `：${l.desc}` : ''}${l.note ? `；${l.note}` : ''}`);
    }
    if (data.items.length) {
      parts.push('\n[重要物品（影响剧情或人物关系的关键物件）]');
      for (const it of data.items) {
        const bits = [it.desc, it.significance && `剧情作用：${it.significance}`, it.owner && `归属：${it.owner}`, it.location && `位置：${it.location}`, it.status && `状态：${it.status}`].filter(Boolean);
        parts.push(`- ${it.name}${bits.length ? `：${bits.join('；')}` : ''}`);
      }
    }
  }
  if (!parts.length) return '';
  const head = cfg.wrapperHead.trim();
  const tail = cfg.wrapperTail.trim();
  return [head, parts.join('\n'), tail].filter(Boolean).join('\n');
}

/** 刷新常态记忆槽。 */
export function refreshVaultInjection(): void {
  const ctx = getContext();
  const fn = ctx?.setExtensionPrompt;
  if (typeof fn !== 'function') return;
  const text = vaultMode() && vaultSettings.injection.enabled ? buildVaultMemoryText() : '';
  fn(VAULT_INJECT_KEY, text, IN_CHAT, Math.max(0, vaultSettings.injection.depth), false, ROLE_SYSTEM, null);
}

/** 写/清回合召回槽。任何失败都只清槽，不影响生成。 */
export function setVaultRecallText(text: string): void {
  const fn = getContext()?.setExtensionPrompt;
  if (typeof fn !== 'function') return;
  fn(VAULT_RECALL_KEY, vaultMode() ? text : '', IN_CHAT, Math.max(0, vaultSettings.injection.depth) + 1, false, ROLE_SYSTEM, null);
}
export function clearVaultRecallInjection(): void {
  setVaultRecallText('');
}

/** 召回片段的展示行：带时间与来源楼层，让主模型知道「这是多久以前、哪几楼的事」。 */
export function formatRecallLine(e: VaultEvent): string {
  return `- ${formatEventLine(e)}｜参与者：${e.participants.join('、') || '未写明'}`;
}
