/**
 * 事件卡剧情总结（Vault）独立插件入口。
 *
 * 只启动 src/vault/：设置回灌 → 面板/入口按钮/生命周期 → 生成前多关卡召回。
 * 刻意不挂载原版柏宝书的 Vue 应用、逐楼摘要引擎、公共 API、更新检查、
 * 原版顶栏/菜单/楼层面板，以便与原版柏宝书**同时安装、互不干扰**。
 * 全局标识、chat_metadata key、extension_settings key、注入槽、IndexedDB 库名也都与原版分开。
 */
import { hydrateVaultSettings, vaultMode } from '@/vault/settings';
import { bindVaultUI } from '@/vault/ui';
import { runVaultRecall } from '@/vault/recall';

/** manifest.generate_interceptor 指名的全局函数名，不带 bbs_ 前缀以免覆盖原版拦截器。 */
const INTERCEPTOR_NAME = 'bbsVault_generateInterceptor';

/** 续写/安静/扮演不推进剧情，不必召回旧记忆（沿用柏宝书的类型判断，去掉对原版模块的依赖）。 */
function shouldRecallForType(type: string | undefined): boolean {
  return type !== 'continue' && type !== 'quiet' && type !== 'impersonate';
}

(globalThis as Record<string, unknown>)[INTERCEPTOR_NAME] = async (
  _chat: unknown,
  _contextSize: number,
  _abort: (immediately: boolean) => void,
  type: string | undefined,
): Promise<void> => {
  if (!vaultMode() || !shouldRecallForType(type)) return;
  try {
    await runVaultRecall();
  } catch (e) {
    // 召回永远不能阻断生成；失败时由 recall 内部清槽。
    console.warn('[事件卡] 召回异常（放行本次生成）', e);
  }
};

$(() => bindWhenReady());

/** getContext 可能比扩展加载晚，沿用柏宝书的轮询等待范式（最多约 20s）。 */
function bindWhenReady(attempt = 0): void {
  if (window.SillyTavern?.getContext) {
    try {
      hydrateVaultSettings();
      bindVaultUI();
      console.log('[事件卡] 独立插件启动完成');
    } catch (e) {
      console.error('[事件卡] 启动链绑定失败', e);
    }
    return;
  }
  if (attempt > 40) return;
  setTimeout(() => bindWhenReady(attempt + 1), 500);
}
