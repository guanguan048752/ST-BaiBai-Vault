/**
 * 手动批量总结引擎：点一次 → 把「从游标到目标楼」的完整聊天记录一次性发给模型 →
 * 接收固定格式 JSON → 落盘（含来源楼层）→ 刷新注入。
 *
 * 不注册任何逐轮触发、不做预设拼装、不取世界书/角色卡/人设；请求发送复用柏宝书底层的
 * requestCompletion / requestViaMainApi（服务端代理，无 CORS 问题、带超时与重试）。
 */
import { reactive } from 'vue';
import { requestCompletion, requestViaMainApi, type ChatMsg } from '@/api/client';
import type { ApiChannel } from '@/api/settings';
import { getContext } from '@/st/context';
import { toast } from '@/st/toast';
import { vaultSettings, vaultMode } from './settings';
import { buildSlice, sliceRange, type VaultSlice } from './slice';
import { buildVaultMessages, formatExistingSummary } from './prompt';
import { mergeVaultParsed, nextEventNumber, parseVaultOutput, parsedStats, type VaultParsed } from './parse';
import { mutateVault, pushBatch, undoLastBatch, vaultData } from './store';
import { refreshVaultInjection } from './inject';
import { invalidateVaultRecallCache } from './recall';
import { syncVaultHidden } from './hide';
import { anchorEndpoint, generateVaultAnchors } from './anchors';

export const vaultEngineState = reactive({
  running: false,
  lastError: '',
  lastRunAt: 0,
  lastStats: '',
  status: '' as string,
});

let controller: AbortController | null = null;
let busy = false;

export interface RunVaultOptions {
  /** 目标楼（1-based，含）；省略=总结到最新楼 */
  target?: number;
  onStatus?: (s: string) => void;
}

export interface VaultRunResult {
  success: boolean;
  cancelled?: boolean;
  noContent?: boolean;
  error?: string;
  events: number;
  from: number;
  to: number;
  remaining: number;
  stats?: string;
}

function status(s: string, cb?: (s: string) => void): void {
  vaultEngineState.status = s;
  cb?.(s);
  console.log('[事件卡] ', s);
}

/** 构造副 API 渠道（沿用柏宝书渠道字段，故可直接吃同一类 OpenAI 兼容端点）。 */
function channel(): ApiChannel {
  const r = vaultSettings.request;
  return {
    id: 'vault-summary', name: '事件卡总结', url: r.url, key: r.key, model: r.model,
    temperature: r.temperature, maxTokens: r.maxTokens, timeoutSec: 180, stream: false,
    excludeParams: [], reasoningEffort: '',
  };
}

/** 总结 API 的统一出口：跟随主 API 或独立端点。大纲生成也走这里（同一套配置与渠道）。 */
export function sendVaultRequest(messages: ChatMsg[], signal: AbortSignal): Promise<string> {
  if (vaultSettings.request.followMain) return requestViaMainApi(messages, { signal });
  return requestCompletion(channel(), messages, { signal });
}
const send = sendVaultRequest;

/** 发请求 + 解析 + 重试；第 2 次起去掉伪对话收尾以兼容不接受 assistant 续写的端点。 */
async function sendAndParse(
  messagesFor: (noPrefill: boolean) => ChatMsg[],
  options: Parameters<typeof parseVaultOutput>[1],
  signal: AbortSignal,
): Promise<VaultParsed> {
  const retries = Math.max(0, Math.floor(vaultSettings.request.retries));
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal.aborted) throw new Error('已停止');
    try {
      const raw = await send(messagesFor(attempt > 0), signal);
      if (signal.aborted) throw new Error('已停止');
      console.log('[事件卡] 总结原始返回:\n', raw);
      return parseVaultOutput(raw, options);
    } catch (e) {
      lastErr = e;
      if (attempt < retries) status(`第 ${attempt + 1} 次尝试失败，重试：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 停止当前总结（批次边界生效：已发出的请求会中断，已落盘的不回滚）。 */
export function cancelVaultSummary(): void {
  controller?.abort();
}

/** 执行一次批量总结。 */
export async function runVaultSummary(opts: RunVaultOptions = {}): Promise<VaultRunResult> {
  const fail = (error: string): VaultRunResult => ({ success: false, error, events: 0, from: 0, to: 0, remaining: 0 });
  if (!vaultMode()) return fail('事件卡模式未启用或尚未进入聊天');
  if (busy) return fail('已有总结任务在进行中');
  const ctx = getContext();
  if (!ctx) return fail('SillyTavern 上下文不可用');
  const chat = ctx.chat ?? [];
  const b = vaultSettings.batch;
  const slice: VaultSlice = buildSlice(chat, {
    cursor: vaultData.cursor,
    target: opts.target,
    maxFloors: b.maxFloors,
    maxChars: b.maxChars,
    delayFloors: b.delayFloors,
    name1: ctx.name1,
    name2: ctx.name2,
  });
  if (!slice.text || !slice.floors.length) {
    status('没有新的对话需要总结', opts.onStatus);
    return { success: true, noContent: true, events: 0, from: slice.from, to: slice.to, remaining: 0 };
  }

  busy = true;
  controller = new AbortController();
  vaultEngineState.running = true;
  vaultEngineState.lastError = '';
  const chatId = ctx.getCurrentChatId?.() ?? '';
  try {
    status(`正在总结 ${sliceRange(slice)}（${slice.floors.length} 楼新内容，${slice.text.length} 字）…`, opts.onStatus);
    const existing = formatExistingSummary(vaultData);
    const range = sliceRange(slice);
    const messagesFor = (noPrefill: boolean) => buildVaultMessages({
      existingSummary: existing,
      newHistoryText: slice.text,
      historyRange: range,
      existingEventCount: vaultData.events.length,
      style: vaultSettings.prompts.style,
      extra: vaultSettings.prompts.extra,
      protagonistName: ctx.name1,
      noPrefill,
    });
    // 先登记批次：pushBatch 取的是「合并前」快照，回退一次即可精确还原到点击之前。
    // 失败路径用 undoLastBatch 把这一步撤销，游标与数据都不会漂移。
    const batchId = pushBatch(slice.from, slice.endFloor, []);
    let parsed: VaultParsed;
    try {
      parsed = await sendAndParse(messagesFor, {
        startFloor: slice.from,
        endFloor: slice.endFloor,
        allowedFloors: slice.floors,
        existingEventIds: new Set(vaultData.events.map(e => e.id)),
        nextEventNumber: nextEventNumber(vaultData),
        batchId,
      }, controller.signal);

      // 只校验「还是同一个聊天、切片里的楼还在、游标没被别处推进」；
      // 请求期间用户继续聊出新楼层是允许的（本批不扩展），避免长批次被无谓判成过期。
      const now = getContext();
      if (!now || (now.getCurrentChatId?.() ?? '') !== chatId) {
        throw new Error('对话在请求期间已切换，本次结果未保存');
      }
      if ((now.chat ?? []).length < slice.endFloor) throw new Error('聊天楼层在请求期间被删除，本次结果未保存');
    } catch (e) {
      undoLastBatch();
      throw e;
    }

    const stats = parsedStats(parsed);
    mutateVault(d => {
      mergeVaultParsed(d, parsed, slice.endFloor);
      const batch = d.batches.find(x => x.id === batchId);
      if (batch) batch.eventIds = parsed.events.map(e => e.id);
    }, true);

    invalidateVaultRecallCache();
    refreshVaultInjection();
    void syncVaultHidden(); // 已总结的旧原文按「保留最近 N 楼」自动隐藏，失败只记日志不影响总结
    // L0 锚点是独立的免费小模型管线：只补本批楼层、只补缺口，不阻塞总结结果返回。
    if (vaultSettings.anchors.enabled && vaultSettings.anchors.autoAfterSummary && anchorEndpoint().key) {
      void generateVaultAnchors({ from: slice.from, to: slice.endFloor })
        .then(() => invalidateVaultRecallCache())
        .catch(e => console.warn('[事件卡] 自动补齐锚点失败', e));
    }
    vaultEngineState.lastRunAt = Date.now();
    vaultEngineState.lastStats = stats;
    status(`已保存至第 ${slice.endFloor} 楼：${stats}${slice.remaining ? `，还有 ${slice.remaining} 楼未装下` : ''}`, opts.onStatus);
    return { success: true, events: parsed.events.length, from: slice.from, to: slice.endFloor, remaining: slice.remaining, stats };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    vaultEngineState.lastError = msg;
    status(`总结失败：${msg}`, opts.onStatus);
    return { ...fail(msg), from: slice.from, to: slice.to, remaining: slice.remaining };
  } finally {
    busy = false;
    controller = null;
    vaultEngineState.running = false;
  }
}

/** 回退最近一次总结并刷新注入。 */
export function undoVaultSummary(): boolean {
  const ok = undoLastBatch();
  if (ok) {
    invalidateVaultRecallCache();
    refreshVaultInjection();
    void syncVaultHidden();
    status('已回退最近一次总结');
  } else toast('没有可回退的总结批次', 'warning');
  return ok;
}
