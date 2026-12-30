/**
 * 多 Key 轮询：沿用 MemoryVault siliconflow.js 的口径（逗号/分号/竖线/换行分隔），
 * 但把状态收敛到一处，embedding / rerank / L0 三个出口共用。
 * 免费额度下并发请求会均匀分布到各 Key，单 Key 时行为与之前完全一致。
 */
const SEP = /[,;|\n]+/;

export function parseApiKeys(raw: unknown): string[] {
  return String(raw ?? '')
    .split(SEP)
    .map(k => k.trim())
    .filter(Boolean);
}

let cursor = 0;

/** 每次调用返回下一个 Key；无 Key 返回空串（调用方自行降级）。 */
export function pickApiKey(raw: unknown): string {
  const keys = parseApiKeys(raw);
  if (!keys.length) return '';
  if (keys.length === 1) return keys[0];
  const key = keys[cursor % keys.length];
  cursor = (cursor + 1) % keys.length;
  return key;
}

export function apiKeyCount(raw: unknown): number { return Math.max(1, parseApiKeys(raw).length); }
