/**
 * 自动隐藏「已总结、且不在最近可见窗口」的原文。
 *
 * 参照柏宝书 syncWindowHiddenState 的成熟做法（ST 原生 /hide + /unhide、私有 extra 标记、
 * 命令失败时回退直接写 is_system），但边界不看原版叶子覆盖，只看事件卡的 cursor：
 * 已总结到第 cursor 楼 → 1..(cursor - keepVisible) 楼可隐藏，其余一律可见。
 * 原文只是「不发给主模型」，chat 数组本身不变，因此回退游标后重新总结仍读得到完整正文，
 * 不会出现「隐藏过就摘不到」的信息黑洞。
 */
import { getContext } from '@/st/context';
import type { STMessage } from '@/st/context';
import { vaultSettings, vaultMode } from './settings';
import { vaultData } from './store';

export const VAULT_HIDDEN_FLAG = 'vault_hidden';

export interface HidePlan {
  /** 需要隐藏的 0-based 消息索引 */
  hide: number[];
  /** 需要恢复显示的 0-based 消息索引 */
  unhide: number[];
  /** 隐藏边界：0-based 的 exclusive end，也是 1-based 的可隐藏楼数 */
  hiddenEnd: number;
}

function isNativeSystem(m: STMessage): boolean {
  return m.is_system === true && !!m.extra?.type;
}

/** 纯函数：按 cursor / 最近窗口 / 开关算出该隐藏与该恢复的楼，便于单测。 */
export function planVaultHidden(
  chat: STMessage[], cursor: number, keepVisible: number, enabled: boolean,
): HidePlan {
  const hiddenEnd = enabled
    ? Math.max(0, Math.min(Math.floor(cursor), chat.length) - Math.max(0, Math.floor(keepVisible)))
    : 0;
  const hide: number[] = [];
  const unhide: number[] = [];
  for (let i = 0; i < chat.length; i++) {
    const m = chat[i];
    if (!m) continue;
    const ours = !!m.extra?.[VAULT_HIDDEN_FLAG];
    const shouldHide = i < hiddenEnd && !isNativeSystem(m);
    if (shouldHide) {
      if (!ours || !m.is_system) hide.push(i);
    } else if (ours) unhide.push(i);
  }
  return { hide, unhide, hiddenEnd };
}

export function countVaultHidden(chat: STMessage[] = getContext()?.chat ?? []): number {
  return chat.filter(m => m?.extra?.[VAULT_HIDDEN_FLAG]).length;
}

/** 连续索引合并成 [start, end] 区间，减少 /hide 调用次数。 */
export function coalesceRanges(indices: number[]): Array<[number, number]> {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const out: Array<[number, number]> = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i === last[1] + 1) last[1] = i;
    else out.push([i, i]);
  }
  return out;
}

export interface HideResult { hidden: number; shown: number; error?: string }

function setFlag(m: STMessage, on: boolean): void {
  if (!m) return;
  if (on) m.extra = { ...(m.extra ?? {}), [VAULT_HIDDEN_FLAG]: true };
  else if (m.extra?.[VAULT_HIDDEN_FLAG]) {
    const { [VAULT_HIDDEN_FLAG]: _flag, ...extra } = m.extra;
    m.extra = extra;
  }
}

let inFlight: Promise<HideResult> | null = null;

/** 执行一组 /hide 与 /unhide；同一时刻只允许一个同步在跑，避免斜杠命令竞态。 */
async function applyPlan(plan: HidePlan, chat: STMessage[]): Promise<HideResult> {
  if (!plan.hide.length && !plan.unhide.length) return { hidden: 0, shown: 0 };
  const ctx = getContext();
  if (!ctx) return { hidden: 0, shown: 0, error: 'SillyTavern 上下文不可用' };
  let error = '';
  const exec = ctx.executeSlashCommandsWithOptions;

  if (typeof exec === 'function') {
    for (const [start, end] of coalesceRanges(plan.unhide)) {
      const arg = start === end ? `${start}` : `${start}-${end}`;
      try {
        for (let i = start; i <= end; i++) if (chat[i]) setFlag(chat[i], false);
        await exec(`/unhide ${arg}`);
      } catch (e) {
        for (let i = start; i <= end; i++) if (chat[i]) { chat[i].is_system = false; setFlag(chat[i], false); }
        error = `/unhide ${arg} 失败：${e instanceof Error ? e.message : String(e)}`;
      }
    }
    for (const [start, end] of coalesceRanges(plan.hide)) {
      const arg = start === end ? `${start}` : `${start}-${end}`;
      try {
        // 先打标记再执行命令：防止 /hide 异步期间被别的扩展 saveChat 覆盖。
        for (let i = start; i <= end; i++) if (chat[i]) setFlag(chat[i], true);
        await exec(`/hide ${arg}`);
      } catch (e) {
        for (let i = start; i <= end; i++) if (chat[i]) chat[i].is_system = true;
        error = `/hide ${arg} 失败：${e instanceof Error ? e.message : String(e)}`;
      }
    }
  } else {
    for (const i of plan.unhide) if (chat[i]) { chat[i].is_system = false; setFlag(chat[i], false); }
    for (const i of plan.hide) if (chat[i]) { chat[i].is_system = true; setFlag(chat[i], true); }
    try {
      await ctx.saveChat();
      await ctx.reloadCurrentChat();
    } catch (e) {
      error = `保存聊天失败：${e instanceof Error ? e.message : String(e)}`;
    }
  }
  return { hidden: plan.hide.length, shown: plan.unhide.length, ...(error ? { error } : {}) };
}

/** 按当前 cursor 与设置同步隐藏状态。总结、改游标、导入、回退、切聊天后调用。 */
export function syncVaultHidden(): Promise<HideResult> {
  if (inFlight) return inFlight;
  if (!vaultMode()) return Promise.resolve({ hidden: 0, shown: 0 });
  const chat = getContext()?.chat ?? [];
  const s = vaultSettings.ui;
  const plan = planVaultHidden(chat, vaultData.cursor, s.keepVisible, s.hideSummarized);
  inFlight = applyPlan(plan, chat).finally(() => { inFlight = null; });
  return inFlight;
}

/** 一键恢复：解除本扩展隐藏过的全部楼层（不改设置，下一次同步会按设置重新隐藏）。 */
export function showAllVaultHidden(): Promise<HideResult> {
  if (inFlight) return inFlight;
  const chat = getContext()?.chat ?? [];
  const unhide = chat.map((m, i) => (m?.extra?.[VAULT_HIDDEN_FLAG] ? i : -1)).filter(i => i >= 0);
  inFlight = applyPlan({ hide: [], unhide, hiddenEnd: 0 }, chat).finally(() => { inFlight = null; });
  return inFlight;
}
