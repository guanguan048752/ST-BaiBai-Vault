/**
 * 事件卡面板与入口。
 *
 * 入口刻意放在显眼处（顶栏 drawer 按钮 + 输入框上方快捷按钮 + 魔杖菜单），
 * 不再藏在某条楼层消息的小图标里。面板是独立的 shadow DOM，样式自给自足，
 * 不改动柏宝书原 Vue 应用/页面注册表，因此不会动到它稳定的 UI 底层。
 *
 * 编辑能力直接做成 CRUD（新增/编辑/删除任意条目），不引入只能改不能增删的记忆 agent。
 */
import { getContext } from '@/st/context';
import { vaultSettings, markVaultBooted } from './settings';
import {
  applyPackage, buildPackage, loadVault, nextEventId, parsePackage, removeCharacter, removeEvent,
  removeItem, removeLocation, resetVault, saveVault, setCursor, undoLastBatch, upsertCharacter,
  removeKeyword, upsertEvent, upsertItem, upsertKeyword, upsertLocation, vaultData, vaultMeta,
} from './store';
import { countVaultHidden, showAllVaultHidden, syncVaultHidden } from './hide';
import { cancelVaultSummary, runVaultSummary, vaultEngineState } from './engine';
import { refreshVaultInjection } from './inject';
import { collectVaultVectorDocs, invalidateVaultRecallCache, vaultRecallDebug } from './recall';
import {
  anchorStats, cancelVaultAnchors, clearAnchorRecords, exportAnchors, generateVaultAnchors,
  importAnchors, vaultAnchorState, type AnchorStats,
} from './anchors';
import {
  cancelVaultVectors, clearVectorDiagnostics, generateVaultVectors, vectorRuntime,
  vectorStats, vectorSwitchText, type VecDoc, type VectorStats,
} from './vectors';
import { convertMemoryVault, mergeVaultData, readMemoryVaultChat } from './import-memory';
import {
  buildOutlineInjectionText, cancelVaultOutline, clearVaultOutline, generateVaultOutline,
  loadOutline, mutateOutline, outlineData, outlineState, refreshOutlineInjection,
  serializeOutlineBeats, setOutlineCursor, setOutlineWish, type OutlineBeat,
} from './outline';
import { formatExcludeTags } from './tags';
import { clearVaultKV, VECTOR_STORE } from './idb';
import { VAULT_MEMORY_ROLES } from './types';
import type { VaultAnchor, VaultArc, VaultCharacter, VaultEvent, VaultItem, VaultLocation, VaultRelation } from './types';

const HOST_ID = 'bbv-host';
const TOP_BTN_ID = 'bbv-topbar-button';
const QR_BTN_ID = 'bbv-qr-button';
const MENU_ITEM_ID = 'bbv-menu-item';

type Tab = 'events' | 'outline' | 'characters' | 'relations' | 'arcs' | 'locations' | 'items' | 'settings' | 'debug' | 'manage';
const TABS: Array<[Tab, string]> = [
  ['events', '时间线'], ['outline', '大纲'], ['characters', '人物'], ['relations', '关系网'], ['arcs', '弧光'],
  ['locations', '地点'], ['items', '重要物品'], ['settings', '设置'], ['debug', '召回'],
  ['manage', '数据管理'],
];

let tab: Tab = 'events';
let editing: { kind: string; key: string } | null = null;
let statusText = '';
const EMPTY_ANCHOR_STAT: AnchorStats = { built: 0, total: 0, missing: 0, failed: 0, cards: 0, failures: [] };
/** 锚点统计来自 IndexedDB，异步刷新后缓存给管理页渲染。 */
let anchorStat: AnchorStats = { ...EMPTY_ANCHOR_STAT };
async function refreshAnchorStats(redraw = false): Promise<void> {
  const ctx = getContext();
  const chatId = ctx?.getCurrentChatId?.() ?? '';
  anchorStat = chatId ? await anchorStats(chatId, ctx?.chat ?? []) : { ...EMPTY_ANCHOR_STAT };
  if (redraw && tab === 'manage') renderVaultPanel();
}

const EMPTY_VECTOR_STAT: VectorStats = {
  total: 0, cached: 0, missing: 0, byGroup: {}, endpoint: '', model: '', keyMask: '未配置',
};
/** 向量覆盖率与「补齐」用的文档清单，异步统计后缓存，避免每 600ms 扫一次 IndexedDB。 */
let vectorStat: VectorStats = { ...EMPTY_VECTOR_STAT };
let vectorDocs: VecDoc[] = [];
/** 上次小白盒导入的提示（楼层估算、事实归并等），管理页展示，不塞进单行状态栏。 */
let importWarnings: string[] = [];
async function refreshVectorStats(redraw = false): Promise<void> {
  try {
    vectorDocs = await collectVaultVectorDocs();
    vectorStat = await vectorStats(vectorDocs);
  } catch (e) {
    statusText = `向量统计失败：${e instanceof Error ? e.message : String(e)}`;
  }
  if (redraw && tab === 'manage') renderVaultPanel();
}

/** 时间格式只给诊断表看，避免引入额外依赖。 */
function diagTime(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
function attr(v: unknown): string { return esc(v); }
function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function floorsOf(v: string): number[] {
  return v.split(/[,，、\s]+/).map(s => Number(s.replace(/^#/, '').trim())).filter(n => Number.isSafeInteger(n) && n > 0);
}

const CSS = `
:host{all:initial}
*{box-sizing:border-box}
.v-wrap{position:fixed;inset:0;z-index:10050;display:flex;align-items:center;justify-content:center;
  background:rgba(10,14,20,.55);font-family:'MiSans','PingFang SC','Microsoft YaHei',system-ui,sans-serif;
  font-size:14px;color:var(--v-fg,#22303c)}
.v-panel{width:min(1080px,94vw);height:min(820px,92vh);display:flex;flex-direction:column;
  background:var(--v-bg,#fbfcfe);border:1px solid var(--v-border,#dde4ec);border-radius:14px;
  box-shadow:0 18px 60px rgba(0,0,0,.28);overflow:hidden}
.v-head{display:flex;align-items:center;gap:12px;padding:12px 16px;border-bottom:1px solid var(--v-border,#dde4ec);
  background:var(--v-head,#f2f6fb)}
.v-title{font-weight:700;font-size:16px;white-space:nowrap}
.v-progress{color:var(--v-muted,#6b7c8d);font-size:12px;flex:1}
button,.v-btn{font:inherit;padding:6px 11px;border-radius:8px;border:1px solid var(--v-border,#d3dce6);
  background:var(--v-btn,#fff);color:inherit;cursor:pointer;white-space:nowrap}
button:hover,.v-btn:hover{border-color:var(--v-accent,#4b8bf4)}
button:disabled{opacity:.5;cursor:not-allowed}
.v-primary{background:var(--v-accent,#4b8bf4);border-color:var(--v-accent,#4b8bf4);color:#fff}
.v-danger{color:#c0392b}
input,select,textarea{font:inherit;padding:5px 8px;border:1px solid var(--v-border,#d3dce6);border-radius:7px;
  background:var(--v-input,#fff);color:inherit;max-width:100%}
textarea{width:100%;min-height:64px;resize:vertical}
.v-tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 16px;border-bottom:1px solid var(--v-border,#dde4ec)}
.v-tools label{display:inline-flex;align-items:center;gap:5px;color:var(--v-muted,#6b7c8d);font-size:12px}
.v-status{padding:6px 16px;font-size:12px;color:var(--v-muted,#6b7c8d);min-height:26px;
  background:var(--v-head,#f2f6fb);border-bottom:1px solid var(--v-border,#dde4ec)}
.v-tabs{display:flex;gap:4px;padding:8px 16px 0;overflow-x:auto;border-bottom:1px solid var(--v-border,#dde4ec)}
.v-tabs button{border:none;border-bottom:2px solid transparent;border-radius:0;background:transparent;padding:7px 10px}
.v-tabs button.on{border-bottom-color:var(--v-accent,#4b8bf4);color:var(--v-accent,#4b8bf4);font-weight:600}
.v-body{flex:1;overflow:auto;padding:14px 16px 24px}
.v-card{border:1px solid var(--v-border,#e2e8f0);border-radius:10px;padding:10px 12px;margin-bottom:9px;background:var(--v-card,#fff)}
.v-card h4{margin:0 0 5px;font-size:14px}
.v-meta{color:var(--v-muted,#6b7c8d);font-size:12px;margin:3px 0}
.v-text{line-height:1.65;white-space:pre-wrap;word-break:break-word}
.v-actions{display:flex;gap:6px;margin-top:7px;flex-wrap:wrap}
.v-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:9px}
.v-field{display:flex;flex-direction:column;gap:3px;font-size:12px;color:var(--v-muted,#6b7c8d)}
.v-field input,.v-field textarea,.v-field select{width:100%}
.v-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px}
.v-section{border:1px dashed var(--v-border,#d3dce6);border-radius:10px;padding:12px;margin-bottom:14px}
.v-section h3{margin:0 0 10px;font-size:14px}
.v-empty{color:var(--v-muted,#6b7c8d);padding:24px;text-align:center}
.v-pill{display:inline-block;padding:1px 7px;border-radius:10px;background:var(--v-head,#eef4fb);font-size:11px;margin-right:4px}
.v-table{width:100%;border-collapse:collapse;font-size:12px}
.v-table td,.v-table th{border-bottom:1px solid var(--v-border,#e6ebf1);padding:5px 7px;text-align:left}
@media(prefers-color-scheme:dark){
  .v-wrap{--v-bg:#1b222b;--v-head:#232c37;--v-card:#202933;--v-btn:#2a3542;--v-input:#1a222c;
    --v-border:#384656;--v-fg:#e6edf5;--v-muted:#9aabbb;--v-accent:#5b9bff}
}
@media(max-width:700px){.v-panel{width:100vw;height:100vh;border-radius:0}.v-grid{grid-template-columns:1fr}}
`;

function shadow(): ShadowRoot | null {
  let host = document.getElementById(HOST_ID) as HTMLElement | null;
  if (!host) {
    host = document.createElement('div');
    host.id = HOST_ID;
    document.body.appendChild(host);
  }
  return host.shadowRoot ?? host.attachShadow({ mode: 'open' });
}

function chatLength(): number { return getContext()?.chat?.length ?? 0; }

function headHtml(): string {
  const total = chatLength();
  const pending = Math.max(0, total - vaultData.cursor);
  return `<div class="v-head">
    <div class="v-title">剧情总结 · 事件卡</div>
    <div class="v-progress">已总结到第 <b>${vaultData.cursor}</b> 楼 / 共 ${total} 楼 · 未总结 ${pending} 楼 · ${vaultData.events.length} 张卡</div>
    <button data-action="close">关闭</button>
  </div>`;
}

function toolsHtml(): string {
  const running = vaultEngineState.running;
  return `<div class="v-tools">
    <button class="v-primary" data-action="summarize" ${running ? 'disabled' : ''}>总结未总结楼层</button>
    <label>截止到<input type="number" id="v-target" min="1" max="${chatLength()}" value="${Math.max(1, chatLength() - vaultSettings.batch.delayFloors)}" style="width:78px"></label>
    <button data-action="summarize-to" ${running ? 'disabled' : ''}>按截止楼总结</button>
    <button data-action="cancel" ${running ? '' : 'disabled'}>停止</button>
  </div>`;
}

/** L0 锚点的状态与操作，跟其它不常用操作一起放在数据管理页。 */
function anchorsHtml(): string {
  const a = vaultSettings.anchors;
  const s = anchorStat;
  const running = vaultAnchorState.running;
  // 会话内的即时失败 + 库里持久化的失败记录，按楼去重，最近 12 条。
  const seen = new Set<number>();
  const failures = [...vaultAnchorState.failures, ...s.failures]
    .filter(f => { if (seen.has(f.floor)) return false; seen.add(f.floor); return true; })
    .sort((x, y) => y.at - x.at).slice(0, 12);
  return `<div class="v-section"><h3>L0 逐楼记忆锚点（免费 Qwen3-8B 场景卡）</h3>
    <div class="v-meta">把每楼原文写成 60～180 字场景卡，用于「提起某个动作/物件/地点」时的细粒度召回。已成功楼层记正文指纹，原文不变就不会重复调用；失败楼层会记下原因并留作缺口，下次点补齐自动重试。</div>
    <div class="v-row" style="margin-top:9px"><span class="v-meta" id="v-anchor-status">${running ? esc(vaultAnchorState.status) : `已生成 ${s.built}/${s.total} 楼 · 缺漏 ${s.missing} 楼 · 失败 ${s.failed} 楼 · ${s.cards} 张场景卡`}</span></div>
    ${failures.length ? `<div class="v-meta" style="color:#c0392b">最近失败：#${failures[0].floor} ${esc(failures[0].reason)}</div>` : ''}
    <div class="v-actions">
      <button class="v-primary" data-action="anchor-generate" ${running || !a.enabled ? 'disabled' : ''}>生成 / 补齐缺漏（含重试失败楼）</button>
      <button data-action="anchor-stop" ${running ? '' : 'disabled'}>停止</button>
      <button data-action="anchor-refresh">刷新统计</button>
      <button class="v-danger" data-action="anchor-clear" ${running ? 'disabled' : ''}>清空本聊天锚点</button>
    </div>
    <div class="v-row" style="margin-top:9px">
      <label>并发数（1-16）<input data-s="anchors.concurrency" type="number" min="1" max="16" value="${a.concurrency}" style="width:70px"></label>
      <label>单次最多楼数<input data-s="anchors.maxFloorsPerRun" type="number" min="1" value="${a.maxFloorsPerRun}" style="width:78px"></label>
      <button data-action="save-settings">保存并发/楼数</button>
    </div>
    ${failures.length ? `<div class="v-section" style="margin:10px 0 0"><h3>失败原因明细（最近 ${failures.length} 楼）</h3>
      <table class="v-table"><tr><th>楼层</th><th>时间</th><th>原因</th></tr>
      ${failures.map(f => `<tr><td>#${f.floor}</td><td>${diagTime(f.at)}</td><td>${esc(f.reason)}</td></tr>`).join('')}</table>
      <div class="v-meta">常见原因：429 限流（可把并发调低或填多个 Key 轮询）、超时、模型返回非 JSON。修好后再点「补齐缺漏」即可，只重试失败楼。</div></div>` : ''}
    <div class="v-meta" style="margin-top:7px">端点/模型/Key 与「总结后自动补齐」开关在「设置」页；不填 Key 时自动补齐会安静跳过。生成过程中可以继续聊天，已完成的楼层会保留。</div>
  </div>`;
}

/** 不常用的操作集中放这里，避免顶部工具栏挡住下面各页的内容。 */
function manageHtml(): string {
  const hidden = countVaultHidden();
  const u = vaultSettings.ui;
  return `${anchorsHtml()}
  <div class="v-section"><h3>自动隐藏已总结的原文</h3>
    <div class="v-meta">按「已总结到第几楼」计算边界：只隐藏已总结且不在最近可见窗口的楼，走 ST 原生 /hide，原文仍留在聊天文件里，回退游标或「全部显示」即可恢复。</div>
    <div class="v-row" style="margin-top:9px">
      <label><input type="checkbox" data-s="ui.hideSummarized" ${u.hideSummarized ? 'checked' : ''}> 自动隐藏已总结原文</label>
      <label>最近保留可见楼数<input type="number" data-s="ui.keepVisible" min="0" max="999" value="${u.keepVisible}" style="width:78px"></label>
      <button data-action="save-settings">保存隐藏设置</button>
    </div>
    <div class="v-row"><span class="v-meta">当前本扩展隐藏了 ${hidden} 楼 · 边界：第 ${Math.max(0, u.hideSummarized ? vaultData.cursor - u.keepVisible : 0)} 楼及以前</span></div>
    <div class="v-actions">
      <button data-action="hide-sync">立即同步隐藏状态</button>
      <button data-action="hide-show-all">全部显示（解除本扩展的隐藏）</button>
    </div>
  </div>
  <div class="v-section"><h3>游标与批次</h3>
    <div class="v-row">
      <label>已总结到第<input type="number" id="v-cursor" min="0" max="${chatLength()}" value="${vaultData.cursor}" style="width:78px"> 楼</label>
      <button data-action="set-cursor">改游标</button>
      <button data-action="undo" ${vaultData.batches.length ? '' : 'disabled'}>回退最近一次总结</button>
    </div>
    <div class="v-meta">游标不会自动跳到最新楼；改完会按新边界同步隐藏状态。批次记录 ${vaultData.batches.length} 条。</div>
  </div>
  <div class="v-section"><h3>导入 / 导出</h3>
    <div class="v-actions">
      <button data-action="export">导出记忆包</button>
      <button data-action="import">导入记忆包</button>
      <input type="file" id="v-file" accept="application/json,.json" style="display:none">
    </div>
    <div class="v-row" style="margin-top:8px"><label><input type="checkbox" id="v-export-anchors" checked> 导出时一并带上逐楼锚点（${anchorStat.cards} 张）</label></div>
    <div class="v-meta">导出包含游标、每张卡的来源楼层、人物、关系、地点、物品、回退批次与可选锚点；导入时可选使用包内游标或当前面板填写的游标。</div>
    <h3 style="margin-top:14px">从 MemoryVault（小白盒）导入已总结的记忆</h3>
    <div class="v-meta">可直接读当前聊天里 <code>chat_metadata.extensions.LittleWhiteBox</code> 的存档，或选上游「导出记忆包」的 JSON。事件卡、人物/别名、有向关系、弧光、关键词、逐楼场景卡都会转换；导入前可选「合并」或「替换」。</div>
    <div class="v-actions" style="margin-top:8px">
      <button data-action="mv-import-chat">从本聊天的小白盒存档导入</button>
      <button data-action="mv-import-file">选择上游记忆包 JSON</button>
      <input type="file" id="v-mv-file" accept="application/json,.json" style="display:none">
    </div>
    ${importWarnings.length ? `<div class="v-section" style="margin:10px 0 0"><h3>上次导入提示</h3>
      ${importWarnings.map(w => `<div class="v-meta">· ${esc(w)}</div>`).join('')}</div>` : ''}
  </div>
  <div class="v-section"><h3>向量运行 / 本地缓存</h3>
    <div class="v-row"><span class="v-meta" id="v-vector-status">${esc(vectorRuntime.status)}</span></div>
    <table class="v-table"><tr><th>文档类型</th><th>应有</th><th>已缓存</th><th>缺失</th></tr>
      ${([['evt', '事件卡'], ['atom', '逐楼锚点'], ['ev', '原文片段']] as const).map(([k, label]) => {
        const g = vectorStat.byGroup[k] ?? { total: 0, cached: 0, missing: 0 };
        return `<tr><td>${label}</td><td>${g.total}</td><td>${g.cached}</td><td>${g.missing}</td></tr>`;
      }).join('')}
      <tr><td><b>合计</b></td><td><b>${vectorStat.total}</b></td><td><b>${vectorStat.cached}</b></td><td><b>${vectorStat.missing}</b></td></tr>
    </table>
    <div class="v-meta" style="margin-top:8px">${esc(vectorSwitchText())}<br>
      embedding：${esc(vectorStat.endpoint || vectorRuntime.endpoint || '未配置')} · ${esc(vectorStat.model || vectorRuntime.model || '')} · ${esc(vectorStat.keyMask)}<br>
      本次页面会话：${vectorRuntime.requests} 次请求 / 新算 ${vectorRuntime.embedded} 条 / 缓存命中 ${vectorRuntime.cached} 条 / 失败 ${vectorRuntime.failed} 次${vectorRuntime.lastRunAt ? ` · 上次运行 ${diagTime(vectorRuntime.lastRunAt)}` : ''}
      ${vectorRuntime.lastError ? `<br><span style="color:#c0392b">最近错误：${esc(vectorRuntime.lastError)}</span>` : ''}
    </div>
    <div class="v-actions" style="margin-top:8px">
      <button class="v-primary" data-action="vector-fill" ${vectorRuntime.running ? 'disabled' : ''}>一键补齐缺失向量</button>
      <button data-action="vector-stop" ${vectorRuntime.running ? '' : 'disabled'}>停止</button>
      <button data-action="vector-stats">刷新统计</button>
      <button data-action="vector-diag-clear">清空诊断</button>
      <button class="v-danger" data-action="vector-clear" ${vectorRuntime.running ? 'disabled' : ''}>清空本聊天的向量缓存</button>
    </div>
    <div class="v-meta" style="margin-top:7px">「应有」= 按当前设置，一轮召回真正会用到的文档（窗口外事件卡 + 逐楼锚点 + 经词法粗排的原文片段）。补齐只算缺失文档，30 条一批，单次最多 ${vaultSettings.recall.vectorMaxDocs} 个文档（设置页可调）；端点与 Key 用召回设置里的 embedding 配置。原文不变不重复请求。清空缓存只是让下次召回重新算一遍，不影响聊天记录、事件卡与锚点。</div>
  </div>
  <div class="v-section"><h3>删档</h3>
    <div class="v-meta">只清空当前聊天的事件卡记忆（chat_metadata 里的本扩展 key），不删聊天记录、不动原版柏宝书数据。建议先导出一份再删档，用来测试重新导入能否还原。</div>
    <div class="v-row" style="margin-top:8px"><label><input type="checkbox" id="v-reset-unhide" checked> 删档时同时恢复被隐藏的原文</label>
      <label><input type="checkbox" id="v-reset-anchors" checked> 同时清空本聊天的 L0 锚点</label>
      <label><input type="checkbox" id="v-reset-vectors" checked> 同时清空本聊天的向量缓存</label></div>
    <div class="v-actions"><button class="v-danger" data-action="reset">删档（清空本聊天记忆）</button></div>
  </div>`;
}

function eventForm(e?: VaultEvent): string {
  const v = e ?? {
    id: nextEventId(), title: '', timeLabel: '', summary: '', participants: [],
    memoryRole: '具体经历' as const, causedBy: [], sourceFloors: [vaultData.cursor, vaultData.cursor] as [number, number],
    batchId: 'manual', addedAt: vaultData.cursor,
  };
  return `<div class="v-section"><h3>${e ? '编辑事件卡' : '新增事件卡'}</h3>
    <div class="v-grid">
      <label class="v-field">标题<input data-f="title" value="${attr(v.title)}"></label>
      <label class="v-field">时间线时间<input data-f="timeLabel" value="${attr(v.timeLabel)}"></label>
      <label class="v-field">参与人（顿号分隔）<input data-f="participants" value="${attr(v.participants.join('、'))}"></label>
      <label class="v-field">记忆用途<select data-f="memoryRole">${VAULT_MEMORY_ROLES.map(r => `<option ${r === v.memoryRole ? 'selected' : ''}>${r}</option>`).join('')}</select></label>
      <label class="v-field">来源起始楼<input data-f="floorStart" type="number" min="1" value="${v.sourceFloors[0]}"></label>
      <label class="v-field">来源结束楼<input data-f="floorEnd" type="number" min="1" value="${v.sourceFloors[1]}"></label>
      <label class="v-field">前因 id（顿号分隔）<input data-f="causedBy" value="${attr(v.causedBy.join('、'))}"></label>
    </div>
    <label class="v-field" style="margin-top:9px">概要（末尾来源标记自动补）<textarea data-f="summary">${esc(v.summary.replace(/\s*[（(]\s*#\d+(?:\s*[-、,，]\s*#?\d+)*\s*[)）]\s*$/u, ''))}</textarea></label>
    <div class="v-actions"><button class="v-primary" data-action="save-event" data-key="${attr(v.id)}">保存</button><button data-action="cancel-edit">取消</button></div>
  </div>`;
}

/** 关键词在模型输出里是 keywords 一组，之前只进已有总结状态、没在 UI 露面，这里补上可增删改的展示。 */
function keywordsHtml(): string {
  const list = vaultData.keywords;
  return `<div class="v-section"><h3>剧情标签 <span class="v-meta">模型每批可替换整组，也可手动增删改</span></h3>
    <div class="v-row">${list.length ? list.map(k => `<span class="v-pill">${esc(k.text)} · ${esc(k.weight)} <button data-action="del-keyword" data-key="${attr(k.text)}" title="删除标签" style="padding:0 4px;border:none;background:transparent;color:inherit">×</button></span>`).join('') : '<span class="v-meta">暂无标签（模型还没输出，或已被删空）</span>'}</div>
    <div class="v-row"><input id="v-keyword" placeholder="标签 2-5 字" style="width:140px">
      <select id="v-keyword-weight"><option>核心</option><option>重要</option><option selected>一般</option></select>
      <button data-action="add-keyword">新增 / 更新标签</button></div>
  </div>`;
}

function eventsHtml(): string {
  const list = [...vaultData.events].reverse();
  return keywordsHtml() + `${editing?.kind === 'event' ? eventForm(vaultData.events.find(e => e.id === editing!.key)) : '<div class="v-row"><button class="v-primary" data-action="add-event">+ 新增事件卡</button></div>'}
    ${list.length ? list.map(e => `<div class="v-card">
      <h4>${e.timeLabel ? `【${esc(e.timeLabel)}】` : ''}${esc(e.title)} <span class="v-pill">${esc(e.memoryRole)}</span><span class="v-pill">#${e.sourceFloors[0]}${e.sourceFloors[0] !== e.sourceFloors[1] ? `-${e.sourceFloors[1]}` : ''}</span></h4>
      <div class="v-text">${esc(e.summary)}</div>
      <div class="v-meta">参与：${esc(e.participants.join('、') || '未写明')} ｜ ${esc(e.id)}${e.causedBy.length ? ` ｜ 前因：${esc(e.causedBy.join('、'))}` : ''}</div>
      <div class="v-actions"><button data-action="edit-event" data-key="${attr(e.id)}">编辑</button><button class="v-danger" data-action="del-event" data-key="${attr(e.id)}">删除</button></div>
    </div>`).join('') : '<div class="v-empty">还没有事件卡，点「总结未总结楼层」开始。</div>'}`;
}

function characterForm(c?: VaultCharacter): string {
  const keys: Array<[keyof VaultCharacter, string]> = [
    ['name', '名字'], ['aliases', '别名（顿号分隔）'], ['title', '身份/职业'], ['gender', '性别'],
    ['appearance', '固定外貌'], ['personality', '性格'], ['outfit', '当前着装'], ['condition', '当前状态'],
    ['relation', '与主角的关系'], ['ties', '与其他角色的关系'], ['stance', '对主角的态度'], ['location', '所在地'],
  ];
  return `<div class="v-section"><h3>${c ? '编辑人物' : '新增人物'}</h3><div class="v-grid">${keys.map(([k, label]) =>
    `<label class="v-field">${label}<input data-f="${k}" value="${attr(k === 'aliases' ? (c?.aliases ?? []).join('、') : (c?.[k] ?? ''))}"></label>`).join('')}
    <label class="v-field">主要角色<select data-f="important"><option value="0" ${!c?.important ? 'selected' : ''}>否</option><option value="1" ${c?.important ? 'selected' : ''}>是</option></select></label></div>
    <div class="v-actions"><button class="v-primary" data-action="save-character" data-key="${attr(c?.name ?? '')}">保存</button><button data-action="cancel-edit">取消</button></div></div>`;
}

function charactersHtml(): string {
  return `${editing?.kind === 'character' ? characterForm(vaultData.characters.find(c => c.name === editing!.key)) : '<div class="v-row"><button class="v-primary" data-action="add-character">+ 新增人物</button></div>'}
    ${vaultData.characters.length ? vaultData.characters.map(c => `<div class="v-card"><h4>${esc(c.name)} ${c.important ? '<span class="v-pill">主要</span>' : ''}</h4>
      <div class="v-text">${esc([c.title, c.gender, c.appearance, c.personality, c.relation, c.ties, c.stance, c.outfit, c.condition, c.location].filter(Boolean).join('；')) || '（暂无档案）'}</div>
      <div class="v-actions"><button data-action="edit-character" data-key="${attr(c.name)}">编辑</button><button class="v-danger" data-action="del-character" data-key="${attr(c.name)}">删除</button></div></div>`).join('') : '<div class="v-empty">暂无人物。</div>'}`;
}

function relationsHtml(): string {
  const editingRel = editing?.kind === 'relation' ? vaultData.relations.find(r => `${r.a}|${r.b}|${r.label}` === editing!.key) : undefined;
  const form = editing?.kind === 'relation' ? `<div class="v-section"><h3>${editingRel ? '编辑单向关系' : '新增单向关系'}</h3><div class="v-grid">
    ${(['a', 'b', 'label', 'trend', 'attitude', 'note'] as const).map(k => `<label class="v-field">${({ a: '看法主体（a，谁在看待）', b: '被看待的人（b）', label: '关系称谓', trend: '态度档位（破裂/厌恶/反感/陌生/投缘/亲密/交融）', attitude: 'a 对 b 的具体看法与缘由', note: '剧情依据' })[k]}<input data-f="${k}" value="${attr(editingRel?.[k] ?? '')}"></label>`).join('')}</div>
    <div class="v-actions"><button class="v-primary" data-action="save-relation" data-key="${attr(editing!.key)}">保存</button><button data-action="cancel-edit">取消</button></div></div>` : '<div class="v-row"><button class="v-primary" data-action="add-relation">+ 新增单向关系</button></div>';
  return form + `<div class="v-meta" style="margin-bottom:9px">每条只代表 a 单方面对 b 的看法；「角色对主角」与「主角对角色」各一条，一个恨一个爱时分别写，不要合成笼统关系。旧版无向关系在导入时已自动拆成双向，可逐条修正。</div>` +
    (vaultData.relations.length ? vaultData.relations.map(r => `<div class="v-card"><div class="v-text">${esc(r.a)} → ${esc(r.b)}：${esc(r.label)}${r.trend ? `（${esc(r.trend)}）` : ''}${r.attitude ? `，${esc(r.attitude)}` : ''}${r.note ? `；依据：${esc(r.note)}` : ''}${r.migrated ? ' <span class="v-pill">旧包拆分·待核对</span>' : ''}</div>
    <div class="v-actions"><button data-action="edit-relation" data-key="${attr(`${r.a}|${r.b}|${r.label}`)}">编辑</button><button data-action="add-reverse" data-key="${attr(`${r.a}|${r.b}|${r.label}`)}">补一条反向</button><button class="v-danger" data-action="del-relation" data-key="${attr(`${r.a}|${r.b}|${r.label}`)}">删除</button></div></div>`).join('') : '<div class="v-empty">暂无关系。</div>');
}

function arcsHtml(): string {
  const editingArc = editing?.kind === 'arc' ? vaultData.arcs.find(a => a.name === editing!.key) : undefined;
  const form = editing?.kind === 'arc' ? `<div class="v-section"><h3>${editingArc ? '编辑弧光' : '新增弧光'}</h3><div class="v-grid">
    <label class="v-field">名字（主角也可以填）<input data-f="name" value="${attr(editingArc?.name ?? '')}"></label>
    <label class="v-field">当前阶段<input data-f="trajectory" value="${attr(editingArc?.trajectory ?? '')}"></label>
    <label class="v-field">进度 0-100<input data-f="progress" type="number" value="${editingArc?.progress ?? 0}"></label>
    <label class="v-field">新增关键时刻<input data-f="newMoment" value=""></label></div>
    <div class="v-actions"><button class="v-primary" data-action="save-arc" data-key="${attr(editing!.key)}">保存</button><button data-action="cancel-edit">取消</button></div></div>` : '<div class="v-row"><button class="v-primary" data-action="add-arc">+ 新增弧光（含主角）</button><span class="v-meta">主角与配角都能记弧光</span></div>';
  return form + (vaultData.arcs.length ? vaultData.arcs.map(a => `<div class="v-card"><h4>${esc(a.name)} · ${esc(a.trajectory)}（${a.progress}）</h4>
    <div class="v-meta">${a.moments.map(m => esc(m.text)).join(' ｜ ') || '暂无时刻'}</div>
    <div class="v-actions"><button data-action="edit-arc" data-key="${attr(a.name)}">编辑</button><button class="v-danger" data-action="del-arc" data-key="${attr(a.name)}">删除</button></div></div>`).join('') : '<div class="v-empty">暂无弧光。</div>');
}

function worldForm(kind: 'location' | 'item'): string {
  const isLoc = kind === 'location';
  const cur = isLoc
    ? (editing?.kind === 'location' ? vaultData.locations.find(l => l.name === editing!.key) : undefined)
    : (editing?.kind === 'item' ? vaultData.items.find(i => i.name === editing!.key) : undefined);
  const fields: Array<[string, string, string]> = isLoc
    ? [['name', '地点名', ''], ['path', '层级路径（/分隔）', ''], ['desc', '描述', ''], ['note', '此地发生过什么', ''], ['floors', '出现楼层（逗号分隔）', '']]
    : [['name', '物品名', ''], ['desc', '描述', ''], ['significance', '剧情作用（为什么重要）', ''], ['owner', '归属', ''], ['location', '位置', ''], ['status', '当前状态', ''], ['floors', '出现楼层（逗号分隔）', '']];
  const c = cur as any;
  return `<div class="v-section"><h3>${cur ? '编辑' : '新增'}${isLoc ? '地点' : '物品'}</h3><div class="v-grid">${fields.map(([k, label]) =>
    `<label class="v-field">${label}<input data-f="${k}" value="${attr(k === 'floors' ? (c?.floors ?? []).join(',') : k === 'path' ? (c?.path ?? []).join('/') : (c?.[k] ?? ''))}"></label>`).join('')}</div>
    <div class="v-actions"><button class="v-primary" data-action="save-world" data-kind="${kind}" data-key="${attr(editing?.key ?? '')}">保存</button><button data-action="cancel-edit">取消</button></div></div>`;
}

function worldHtml(kind: 'location' | 'item'): string {
  const isLoc = kind === 'location';
  const list = isLoc ? vaultData.locations : vaultData.items;
  const form = editing?.kind === kind ? worldForm(kind) : `<div class="v-row"><button class="v-primary" data-action="add-world" data-kind="${kind}">+ 新增${isLoc ? '地点' : '物品'}</button></div>`;
  return form + (list.length ? list.map(x => {
    const w = x as VaultLocation & VaultItem;
    return `<div class="v-card"><h4>${esc(w.name)} <span class="v-pill">#${esc(w.floors.join('、#')) || '未标楼层'}</span></h4>
      <div class="v-text">${esc([w.path?.join('/'), w.desc, w.note, w.significance && `剧情作用：${w.significance}`, w.owner && `归属：${w.owner}`, w.location && `位置：${w.location}`, w.status && `状态：${w.status}`].filter(Boolean).join('；')) || '（无补充信息）'}</div>
      <div class="v-actions"><button data-action="edit-world" data-kind="${kind}" data-key="${attr(w.name)}">编辑</button><button class="v-danger" data-action="del-world" data-kind="${kind}" data-key="${attr(w.name)}">删除</button></div></div>`;
  }).join('') : `<div class="v-empty">暂无${isLoc ? '地点' : '物品'}记录。总结时会单独盘点这两本台账。</div>`);
}

/** 单个阶段的编辑表单（沿用各台账页的 data-f 表单写法）。 */
function outlineBeatForm(index: number): string {
  const b: OutlineBeat = outlineData.beats[index] ?? {
    time: '', title: '', type: '', line: '', outcome: '', scene: '', subtext: '', think: '',
  };
  const f = (name: keyof OutlineBeat, label: string) =>
    `<label class="v-field">${label}<input data-f="${name}" value="${attr(b[name])}"></label>`;
  const t = (name: keyof OutlineBeat, label: string) =>
    `<label class="v-field">${label}<textarea data-f="${name}">${esc(b[name])}</textarea></label>`;
  return `<div class="v-section"><h3>${index >= 0 ? `编辑第 ${index + 1} 阶段` : '新增阶段'}</h3>
    <div class="v-grid">${f('time', '推演时间')}${f('title', '标题')}${f('type', '类型')}${f('line', '所属故事线')}${f('outcome', '可能达到的阶段局面')}</div>
    <div class="v-grid" style="margin-top:9px">${t('scene', 'Scene：行动与局面变化')}${t('subtext', 'Subtext：文学化题记')}${t('think', 'Think：成立依据与叙事作用')}</div>
    <div class="v-actions"><button class="v-primary" data-action="outline-save-beat" data-key="${index}">保存阶段</button><button data-action="cancel-edit">取消</button></div>
  </div>`;
}

/** 大纲页状态行纯文本：生成进度、已存阶段与最近错误，轮询时复用同一口径。 */
function outlineStatusText(): string {
  const base = outlineState.running ? outlineState.status
    : outlineState.status === '未运行'
      ? (outlineData.beats.length ? `已存 ${outlineData.beats.length} 个阶段，当前第 ${outlineData.cursor} 阶段` : '尚未生成大纲')
      : outlineState.status;
  return outlineState.lastError ? `${base} · 最近错误：${outlineState.lastError}` : base;
}

/** 新模块「大纲」：填创作要求 → 走总结 API 生成阶段 → 人工维护当前阶段 → 注入当前+后一阶段。 */
function outlineHtml(): string {
  const d = outlineData;
  const total = d.beats.length;
  const current = d.cursor;
  const injectText = buildOutlineInjectionText(d.beats, current);
  const cards = d.beats.map((b, i) => {
    const no = i + 1;
    const on = no === current;
    return `<div class="v-card" ${on ? 'style="border-color:var(--v-accent,#4b8bf4)"' : ''}>
      <h4>${on ? '<span class="v-pill">当前阶段</span>' : ''}第 ${no} 阶段 · ${esc([b.time, b.title ? `《${b.title}》` : '', b.type].filter(Boolean).join('·'))}</h4>
      ${b.line || b.outcome ? `<div class="v-meta">所属线：${esc(b.line || '未写')} · 阶段局面：${esc(b.outcome || '未写')}</div>` : ''}
      <div class="v-text">${esc(b.scene)}</div>
      ${b.subtext ? `<div class="v-meta">题记：${esc(b.subtext)}</div>` : ''}
      ${b.think ? `<div class="v-meta">依据：${esc(b.think)}</div>` : ''}
      <div class="v-actions">
        <button class="${on ? '' : 'v-primary'}" data-action="outline-set-current" data-key="${no}" ${on ? 'disabled' : ''}>${on ? '已是当前' : '设为当前'}</button>
        <button data-action="outline-edit" data-key="${i}">编辑</button>
        <button class="v-danger" data-action="outline-del-beat" data-key="${i}">删除</button>
      </div></div>`;
  }).join('');
  return `<div class="v-section"><h3>剧情大纲（简略版「间 → 面」）</h3>
    <div class="v-meta">写下你希望后续剧情如何推动的建议，或整块主线；点「生成大纲」会走总结 API，并把本库记忆与最近原文一并交给模型，接收固定格式 <code>&lt;outline_widget&gt;</code> 后存成阶段节点。当前阶段由你人工点选，不做小模型判定。</div>
    <label class="v-field" style="margin-top:9px">后续剧情推动建议 / 整块主线<textarea id="v-outline-wish" style="min-height:92px">${esc(d.wish)}</textarea></label>
    <div class="v-actions">
      <button class="v-primary" data-action="outline-generate" ${outlineState.running ? 'disabled' : ''}>生成大纲（走总结 API）</button>
      <button data-action="outline-save-wish">只保存输入</button>
      <button data-action="outline-stop" ${outlineState.running ? '' : 'disabled'}>停止</button>
      <button class="v-danger" data-action="outline-clear" ${outlineState.running ? 'disabled' : ''}>清空大纲</button>
    </div>
    <div class="v-row" style="margin-top:8px"><span class="v-meta" id="v-outline-status">${esc(outlineStatusText())}</span></div>
    <div class="v-meta">附带记忆 = 本库全量台账（事件/人物/有向关系/弧光/地点/物品/标签）+ 最近 ${vaultSettings.outline.recentFloors} 楼去标签原文，上限 ${vaultSettings.outline.memoryMaxChars} 字；设置页可调。标签剔除规则对这里同样生效。</div>
  </div>
  <div class="v-section"><h3>当前阶段与注入预览</h3>
    <div class="v-row">
      <span class="v-meta">当前第 <b>${current}</b> / ${total} 阶段</span>
      <button data-action="outline-prev" ${current <= 1 ? 'disabled' : ''}>← 上一阶段</button>
      <button data-action="outline-next" ${!total || current >= total ? 'disabled' : ''}>下一阶段 →</button>
      <label><input type="checkbox" data-s="outline.inject" ${vaultSettings.outline.inject ? 'checked' : ''}> 注入当前+后一阶段给正文模型</label>
      <button data-action="save-settings">保存注入开关</button>
    </div>
    <div class="v-meta">注入用独立槽，措辞要求模型含蓄把握方向、不点破、不替玩家决定未决事项；只带当前与后一阶段，不带整份大纲。</div>
    <div class="v-text" style="margin-top:8px;padding:9px;border:1px dashed var(--v-border,#d3dce6);border-radius:8px">${injectText ? esc(injectText) : '<span class="v-meta">（暂无可注入的阶段：先生成大纲或设置当前阶段）</span>'}</div>
  </div>
  <div class="v-section"><h3>阶段列表（${total}）</h3>
    ${editing?.kind === 'outline' ? outlineBeatForm(num(editing.key, -1)) : '<div class="v-row"><button class="v-primary" data-action="outline-add">+ 新增阶段</button></div>'}
    ${cards || '<div class="v-empty">还没有阶段。填好上面的创作要求后点「生成大纲」。</div>'}
  </div>`;
}

function settingsHtml(): string {
  const s = vaultSettings;
  const r = s.recall;
  const chk = (key: string, on: boolean, label: string) => `<label class="v-row"><input type="checkbox" data-s="${key}" ${on ? 'checked' : ''}> ${label}</label>`;
  return `<div class="v-section"><h3>引擎</h3>
    ${chk('enabled', s.enabled, '启用事件卡模式（开启后原版逐楼自动摘要停止）')}
    ${chk('request.followMain', s.request.followMain, '总结请求跟随主 API（关闭则用下面的独立端点）')}
    <div class="v-grid">
      <label class="v-field">端点 URL<input data-s="request.url" value="${attr(s.request.url)}"></label>
      <label class="v-field">API Key<input data-s="request.key" type="password" value="${attr(s.request.key)}"></label>
      <label class="v-field">模型<input data-s="request.model" value="${attr(s.request.model)}" placeholder="留空跟随主 API 时不用填"></label>
      <label class="v-field">最大输出 token<input data-s="request.maxTokens" type="number" value="${s.request.maxTokens}"></label>
      <label class="v-field">温度<input data-s="request.temperature" type="number" step="0.1" value="${s.request.temperature}"></label>
      <label class="v-field">失败重试次数<input data-s="request.retries" type="number" value="${s.request.retries}"></label>
    </div>
    <div class="v-grid" style="margin-top:9px">
      <label class="v-field">一次最多总结楼数<input data-s="batch.maxFloors" type="number" value="${s.batch.maxFloors}"></label>
      <label class="v-field">一次最多字数<input data-s="batch.maxChars" type="number" value="${s.batch.maxChars}"></label>
      <label class="v-field">最近 N 楼不总结<input data-s="batch.delayFloors" type="number" min="0" value="${s.batch.delayFloors}"></label>
    </div>
    <div class="v-meta" style="margin-top:6px">「最近 N 楼不总结」会把最后 N 楼排除在批量总结之外（工具栏「截止到」默认值也跟着变），L0 锚点自动补齐同样只补到这批截止楼。设为 0 表示总结到最新楼。</div>
    <div class="v-actions"><button data-action="save-settings">保存设置</button><span class="v-meta">设置随 ST 服务器跨设备同步</span></div>
  </div>
  <div class="v-section"><h3>记忆注入</h3>
    ${chk('injection.enabled', s.injection.enabled, '注入常态记忆')}
    ${chk('injection.includeCharacters', s.injection.includeCharacters, '人物名册')}
    ${chk('injection.includeKeywords', s.injection.includeKeywords, '剧情标签')}
    ${chk('injection.includeRelations', s.injection.includeRelations, '关系网')}
    ${chk('injection.includeArcs', s.injection.includeArcs, '人物弧光')}
    ${chk('injection.includeWorld', s.injection.includeWorld, '地点与重要物品')}
    <div class="v-grid" style="margin-top:8px">
      <label class="v-field">注入深度<input data-s="injection.depth" type="number" value="${s.injection.depth}"></label>
      <label class="v-field">最近事件卡条数<input data-s="injection.maxRecentEvents" type="number" value="${s.injection.maxRecentEvents}"></label>
      <label class="v-field">包裹头<input data-s="injection.wrapperHead" value="${attr(s.injection.wrapperHead)}"></label>
      <label class="v-field">包裹尾<input data-s="injection.wrapperTail" value="${attr(s.injection.wrapperTail)}"></label>
    </div>
    <div class="v-actions"><button data-action="save-settings">保存设置</button></div>
  </div>
  <div class="v-section"><h3>召回（默认全本地零调用；打开向量后走硅基流动免费模型）</h3>
    ${chk('recall.enabled', r.enabled, '启用多关卡召回')}
    ${chk('recall.useVector', r.useVector, '启用向量关 + 精排关（BAAI/bge-m3 与 bge-reranker-v2-m3）')}
    ${chk('recall.cache', r.cache, '重生成/翻页复用召回结果')}
    <div class="v-grid" style="margin-top:8px">
      <label class="v-field">embedding 端点<input data-s="recall.embedding.url" value="${attr(r.embedding.url)}"></label>
      <label class="v-field">embedding 模型<input data-s="recall.embedding.model" value="${attr(r.embedding.model)}"></label>
      <label class="v-field">Key（可用逗号/分号/换行填多个，自动轮询；留空复用柏宝书设置里的 key）<input data-s="recall.embedding.key" type="password" value="${attr(r.embedding.key)}"></label>
      <label class="v-field">rerank 模型<input data-s="recall.rerank.model" value="${attr(r.rerank.model)}"></label>
      <label class="v-field">词法候选<input data-s="recall.lexicalTopK" type="number" value="${r.lexicalTopK}"></label>
      <label class="v-field">查询词上限（0=不限）<input data-s="recall.queryTermsMax" type="number" value="${r.queryTermsMax}"></label>
      <label class="v-field">单次补齐向量上限<input data-s="recall.vectorMaxDocs" type="number" value="${r.vectorMaxDocs}"></label>
      <label class="v-field">向量候选<input data-s="recall.denseTopK" type="number" value="${r.denseTopK}"></label>
      <label class="v-field">向量阈值<input data-s="recall.denseThreshold" type="number" step="0.05" value="${r.denseThreshold}"></label>
      <label class="v-field">精排阈值<input data-s="recall.rerankThreshold" type="number" step="0.05" value="${r.rerankThreshold}"></label>
      <label class="v-field">最终条数<input data-s="recall.finalCount" type="number" value="${r.finalCount}"></label>
      <label class="v-field">注入字符预算<input data-s="recall.budgetChars" type="number" value="${r.budgetChars}"></label>
      <label class="v-field">最近窗口楼数<input data-s="recall.recentWindow" type="number" value="${r.recentWindow}"></label>
      <label class="v-field">起召最少楼层<input data-s="recall.minFloors" type="number" value="${r.minFloors}"></label>
    </div>
    <div class="v-row" style="margin-top:8px">${(['lexical', 'dense', 'rerank', 'entity', 'causal', 'budget'] as const).map(k =>
      `<label><input type="checkbox" data-s="recall.gates.${k}" ${r.gates[k] ? 'checked' : ''}> ${k}</label>`).join('')}</div>
    <h3 style="margin-top:14px">原文证据层（词法/向量双路 + MMR 去冗余）</h3>
    <div class="v-meta">事件卡是二手摘要，细节问到「原话怎么说」时靠这一层把窗口外原文片段附进召回。关闭向量时只跑词法，零外部调用；打开向量后共用同一份文档向量缓存，不额外发查询向量。</div>
    <div class="v-row" style="margin-top:8px">${chk('recall.evidence.enabled', r.evidence.enabled, '启用原文证据层')}</div>
    <div class="v-grid" style="margin-top:8px">
      <label class="v-field">最多片段数<input data-s="recall.evidence.maxChunks" type="number" value="${r.evidence.maxChunks}"></label>
      <label class="v-field">每片字数<input data-s="recall.evidence.chunkChars" type="number" value="${r.evidence.chunkChars}"></label>
      <label class="v-field">字符预算<input data-s="recall.evidence.budgetChars" type="number" value="${r.evidence.budgetChars}"></label>
      <label class="v-field">余弦门槛<input data-s="recall.evidence.minSimilarity" type="number" step="0.05" value="${r.evidence.minSimilarity}"></label>
      <label class="v-field">MMR λ<input data-s="recall.evidence.lambda" type="number" step="0.05" value="${r.evidence.lambda}"></label>
      <label class="v-field">向量化候选上限<input data-s="recall.evidence.maxCandidates" type="number" value="${r.evidence.maxCandidates}"></label>
    </div>
    <div class="v-actions"><button data-action="save-settings">保存设置</button></div>
  </div>
  <div class="v-section"><h3>L0 逐楼锚点（免费 Qwen3-8B 场景卡，补细粒度召回）</h3>
    <div class="v-meta">每楼一次小模型调用，把原文写成 60～180 字场景卡（scene / edges / where）；成功楼记正文指纹，永不重复请求。只在「数据管理 → 生成/补齐」或总结后自动补齐时运行，不逐轮触发。</div>
    <div class="v-row" style="margin-top:8px">
      ${chk('anchors.enabled', s.anchors.enabled, '启用 L0 锚点')}
      ${chk('anchors.autoAfterSummary', s.anchors.autoAfterSummary, '总结后自动补齐本批楼层')}
      ${chk('anchors.includeInRecall', s.anchors.includeInRecall, '召回时纳入逐楼场景卡')}
      ${chk('anchors.useVector', s.anchors.useVector, '锚点也跑向量关（需先开向量）')}
      ${chk('anchors.diffusion', s.anchors.diffusion, 'PPR 图扩散（多跳叙事关联，需先开锚点向量）')}
    </div>
    <div class="v-grid" style="margin-top:8px">
      <label class="v-field">L0 端点 URL<input data-s="anchors.api.url" value="${attr(s.anchors.api.url)}"></label>
      <label class="v-field">L0 模型<input data-s="anchors.api.model" value="${attr(s.anchors.api.model)}"></label>
      <label class="v-field">Key（留空复用召回设置里的 key）<input data-s="anchors.api.key" type="password" value="${attr(s.anchors.api.key)}"></label>
      <label class="v-field">单次超时秒<input data-s="anchors.api.timeoutSec" type="number" value="${s.anchors.api.timeoutSec}"></label>
      <label class="v-field">并发数（1-16）<input data-s="anchors.concurrency" type="number" value="${s.anchors.concurrency}"></label>
      <label class="v-field">单次最多楼数<input data-s="anchors.maxFloorsPerRun" type="number" value="${s.anchors.maxFloorsPerRun}"></label>
      <label class="v-field">锚点词法候选<input data-s="anchors.lexicalTopK" type="number" value="${s.anchors.lexicalTopK}"></label>
      <label class="v-field">锚点最终条数<input data-s="anchors.finalCount" type="number" value="${s.anchors.finalCount}"></label>
      <label class="v-field">锚点字符预算<input data-s="anchors.budgetChars" type="number" value="${s.anchors.budgetChars}"></label>
    </div>
    <div class="v-actions"><button data-action="save-settings">保存设置</button><span class="v-meta">生成/补齐按钮在「数据管理」页</span></div>
  </div>
  <div class="v-section"><h3>标签剔除（作用于所有发给模型的正文）</h3>
    <div class="v-meta">内置固定剔除 <code>&lt;think&gt;</code> / <code>&lt;thinking&gt;</code> / <code>&lt;analysis&gt;</code> / 代码块。下面填的是**额外**要整块删掉的包裹符：四项出口共用——批量总结原文、召回查询与原文片段、交给 embedding 的文档、L0 锚点的逐楼原文。聊天记录本身不改。</div>
    <label class="v-field" style="margin-top:9px">额外剔除标签（逗号 / 分号 / 换行分隔）<textarea data-s="filters.excludeTags" style="min-height:72px">${esc(s.filters.excludeTags)}</textarea></label>
    <div class="v-meta">写法：<code>think</code> 或 <code>&lt;think&gt;</code> 会展开成成对标签；<code>[DRAFT]</code> 或 <code>[DRAFT]...[/DRAFT]</code> 支持命名中括号；也可用 <code>START...END</code> 指定任意成对包裹符。保存后会自动规范化成 <code>START...END</code> 形式。</div>
    <div class="v-actions"><button data-action="save-settings">保存设置</button></div>
  </div>
  <div class="v-section"><h3>大纲（生成设置）</h3>
    ${chk('outline.inject', s.outline.inject, '注入当前+后一阶段给正文模型')}
    <div class="v-grid" style="margin-top:8px">
      <label class="v-field">生成时附带记忆字数上限<input data-s="outline.memoryMaxChars" type="number" value="${s.outline.memoryMaxChars}"></label>
      <label class="v-field">附带最近原文楼数<input data-s="outline.recentFloors" type="number" min="0" value="${s.outline.recentFloors}"></label>
    </div>
    <div class="v-meta" style="margin-top:6px">生成大纲走「总结 API」的同一套端点/模型/Key；页面与阶段维护在「大纲」页，数据存在聊天的独立 key 里，不进记忆包、不随删档或回退批次清空。</div>
    <div class="v-actions"><button data-action="save-settings">保存设置</button></div>
  </div>
  <div class="v-section"><h3>提示词附加</h3>
    <label class="v-field">写作风格覆盖<textarea data-s="prompts.style">${esc(s.prompts.style)}</textarea></label>
    <label class="v-field" style="margin-top:8px">附加要求<textarea data-s="prompts.extra">${esc(s.prompts.extra)}</textarea></label>
    <div class="v-row" style="margin-top:8px">
      ${chk('ui.showTopBar', s.ui.showTopBar, '顶栏按钮')}${chk('ui.showQuickReply', s.ui.showQuickReply, '输入框上方按钮')}${chk('ui.showMenu', s.ui.showMenu, '魔杖菜单项')}
    </div>
    <div class="v-actions"><button data-action="save-settings">保存设置</button></div>
  </div>`;
}

function debugHtml(): string {
  const alerts = [...vaultRecallDebug.errors, ...vectorRuntime.errors]
    .sort((a, b) => b.at - a.at).slice(0, 12);
  return `<div class="v-section"><h3>向量运行状况</h3>
    <div class="v-meta">${esc(vectorSwitchText())} · ${esc(vectorRuntime.status)}</div>
    <table class="v-table"><tr><th>项目</th><th>值</th></tr>
      <tr><td>embedding 端点</td><td>${esc(vectorStat.endpoint || vectorRuntime.endpoint || '未配置')}</td></tr>
      <tr><td>模型 / Key</td><td>${esc(vectorStat.model || vectorRuntime.model || '')} · ${esc(vectorStat.keyMask)}</td></tr>
      <tr><td>缓存覆盖</td><td>${vectorStat.cached}/${vectorStat.total} 条（缺 ${vectorStat.missing} 条）</td></tr>
      <tr><td>本次会话请求</td><td>${vectorRuntime.requests} 次 · 新算 ${vectorRuntime.embedded} 条 · 命中 ${vectorRuntime.cached} 条 · 失败 ${vectorRuntime.failed} 次</td></tr>
      <tr><td>最近运行 / 错误</td><td>${vectorRuntime.lastRunAt ? diagTime(vectorRuntime.lastRunAt) : '未运行'} ${vectorRuntime.lastError ? `· <span style="color:#c0392b">${esc(vectorRuntime.lastError)}</span>` : ''}</td></tr>
    </table>
    <div class="v-meta">一键补齐与清空缓存在「数据管理」页；打开向量关后，查询向量每轮一次，文档向量只在正文指纹变化时补算。</div>
  </div>
  <div class="v-section"><h3>运行告警（${alerts.length}）</h3>
    <table class="v-table"><tr><th>时间</th><th>关卡</th><th>原因</th></tr>
      ${alerts.map(e => `<tr><td>${diagTime(e.at)}</td><td>${esc(e.scope)}</td><td>${esc(e.message)}</td></tr>`).join('')}</table>
    ${alerts.length ? '' : '<div class="v-meta">本轮没有降级或失败记录。外部关卡（查询向量 / 文档向量 / 精排）若失败，原因会记在这里而不是只进 console。</div>'}
  </div>
  <div class="v-section"><h3>最近一次召回：${esc(vaultRecallDebug.status)}</h3>
    <table class="v-table"><tr><th>关卡</th><th>进入</th><th>通过</th><th>备注</th></tr>
    ${vaultRecallDebug.gates.map(g => `<tr><td>${esc(g.name)}</td><td>${g.input}</td><td>${g.output}</td><td>${esc(g.note ?? '')}</td></tr>`).join('')}</table>
    ${vaultRecallDebug.gates.length ? '' : '<div class="v-empty">还没有跑过召回。生成新回复前会自动执行。</div>'}
  </div>
  <div class="v-section"><h3>命中详情</h3><table class="v-table"><tr><th>事件</th><th>分数</th><th>命中关卡</th></tr>
    ${vaultRecallDebug.hits.map(h => `<tr><td>${esc(h.id)}</td><td>${h.score}</td><td>${esc(h.reason)}</td></tr>`).join('')}</table></div>
  <div class="v-section"><h3>逐楼锚点命中（${vaultRecallDebug.anchorHits.length}）</h3><table class="v-table"><tr><th>锚点</th><th>楼层</th></tr>
    ${vaultRecallDebug.anchorHits.map(h => `<tr><td>${esc(h.id)}</td><td>#${h.floor}</td></tr>`).join('')}</table>
    ${vaultRecallDebug.anchorHits.length ? '' : '<div class="v-meta">本轮没有锚点达标。可到「数据管理」页生成/补齐锚点。</div>'}</div>
  <div class="v-section"><h3>原文片段命中（${vaultRecallDebug.evidenceHits.length}）</h3><table class="v-table"><tr><th>片段</th><th>分数</th><th>命中关卡</th></tr>
    ${vaultRecallDebug.evidenceHits.map(h => `<tr><td>${esc(h.id)}</td><td>${h.score}</td><td>${esc(h.reason)}</td></tr>`).join('')}</table></div>`;
}

function bodyHtml(): string {
  switch (tab) {
    case 'events': return eventsHtml();
    case 'outline': return outlineHtml();
    case 'characters': return charactersHtml();
    case 'relations': return relationsHtml();
    case 'arcs': return arcsHtml();
    case 'locations': return worldHtml('location');
    case 'items': return worldHtml('item');
    case 'settings': return settingsHtml();
    case 'debug': return debugHtml();
    case 'manage': return manageHtml();
  }
}

/**
 * 重绘整个面板（数据非响应式触发时手动调用）。
 * 整体重建 DOM 会让 .v-body 的 scrollTop 与 .v-tabs 的 scrollLeft 归零——前者是「保存设置后
 * 页面滚回顶部」，后者是「点了靠后的标签后标签栏又滑回最前」。两种滚动位置都在重绘后原样恢复。
 */
export function renderVaultPanel(): void {
  const root = shadow();
  if (!root) return;
  const oldBody = q<HTMLElement>(root, '.v-body');
  const oldTab = oldBody?.dataset.tab ?? '';
  const oldScroll = oldBody?.scrollTop ?? 0;
  const oldTabsScroll = q<HTMLElement>(root, '.v-tabs')?.scrollLeft ?? 0;
  root.innerHTML = `<style>${CSS}</style><div class="v-wrap" data-action="backdrop">
    <div class="v-panel" data-panel>
      ${headHtml()}${toolsHtml()}
      <div class="v-status">${esc(vaultEngineState.running ? vaultEngineState.status : (statusText || vaultEngineState.lastError || '就绪'))}</div>
      <div class="v-tabs">${TABS.map(([k, label]) => `<button data-action="tab" data-tab="${k}" class="${tab === k ? 'on' : ''}">${label}</button>`).join('')}</div>
      <div class="v-body" data-tab="${tab}">${bodyHtml()}</div>
    </div></div>`;
  if (oldTab === tab) {
    const body = q<HTMLElement>(root, '.v-body');
    if (body) body.scrollTop = oldScroll;
  }
  const tabs = q<HTMLElement>(root, '.v-tabs');
  if (tabs) tabs.scrollLeft = oldTabsScroll;
  // 字体/样式晚一帧才稳定时再校一次，避免内容宽度变化把 scrollLeft 顶回去。
  if (oldTabsScroll > 0) requestAnimationFrame(() => { const t = q<HTMLElement>(root, '.v-tabs'); if (t) t.scrollLeft = oldTabsScroll; });
  bindPanelEvents(root);
}

function q<T extends Element = HTMLElement>(root: ShadowRoot, sel: string): T | null {
  return root.querySelector(sel) as T | null;
}
function field(root: ShadowRoot, name: string): string {
  return q<HTMLInputElement>(root, `[data-f="${name}"]`)?.value?.trim() ?? '';
}

function setSetting(path: string, value: unknown): void {
  const parts = path.split('.');
  let obj: any = vaultSettings;
  for (let i = 0; i < parts.length - 1; i++) obj = obj[parts[i]];
  obj[parts[parts.length - 1]] = value;
}

function saveSettingsFrom(root: ShadowRoot): void {
  root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-s]').forEach(el => {
    const key = el.dataset.s!;
    const value = el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked
      : el instanceof HTMLInputElement && el.type === 'number' ? num(el.value)
        : el.value;
    setSetting(key, key === 'filters.excludeTags' ? formatExcludeTags(String(value)) : value);
  });
  statusText = '设置已保存';
  refreshVaultInjection();
  refreshOutlineInjection();
  invalidateVaultRecallCache();
  syncVaultButtons();
  void syncVaultHidden();
  renderVaultPanel();
}

function saveEntry(root: ShadowRoot, action: string, key: string, kind?: string): void {
  if (action === 'save-event') {
    const a = Math.max(1, num(field(root, 'floorStart'), vaultData.cursor || 1));
    const b = Math.max(a, num(field(root, 'floorEnd'), a));
    const prose = field(root, 'summary').replace(/\s*[（(]\s*#\d+(?:\s*[-、,，]\s*#?\d+)*\s*[)）]\s*$/u, '').trim();
    const ev: VaultEvent = {
      id: key || nextEventId(), title: field(root, 'title'), timeLabel: field(root, 'timeLabel'),
      summary: `${prose} ${a === b ? `(#${a})` : `(#${a}-${b})`}`,
      participants: field(root, 'participants').split(/[、,，]/).map(s => s.trim()).filter(Boolean),
      memoryRole: (field(root, 'memoryRole') || '具体经历') as VaultEvent['memoryRole'],
      causedBy: field(root, 'causedBy').split(/[、,，]/).map(s => s.trim()).filter(Boolean),
      sourceFloors: [a, b], batchId: 'manual', addedAt: b,
    };
    upsertEvent(ev);
  } else if (action === 'save-character') {
    const c: VaultCharacter = {
      name: field(root, 'name'), aliases: field(root, 'aliases').split(/[、,，]/).map(s => s.trim()).filter(Boolean),
      title: field(root, 'title') || undefined, gender: field(root, 'gender') || undefined,
      appearance: field(root, 'appearance') || undefined, personality: field(root, 'personality') || undefined,
      outfit: field(root, 'outfit') || undefined, condition: field(root, 'condition') || undefined,
      relation: field(root, 'relation') || undefined, ties: field(root, 'ties') || undefined,
      stance: field(root, 'stance') || undefined, location: field(root, 'location') || undefined,
      important: field(root, 'important') === '1',
    };
    if (!c.name) return;
    if (key && key !== c.name) removeCharacter(key);
    upsertCharacter(c);
  } else if (action === 'save-relation') {
    const a = field(root, 'a'), b = field(root, 'b'), label = field(root, 'label');
    if (!a || !b || !label) return;
    const rel: VaultRelation = {
      a, b, label,
      trend: field(root, 'trend') || undefined,
      attitude: field(root, 'attitude') || undefined,
      note: field(root, 'note') || undefined,
    };
    const list = vaultData.relations.filter(r => `${r.a}|${r.b}|${r.label}` !== key);
    vaultData.relations.splice(0, vaultData.relations.length, ...list, rel);
    saveVault(true);
  } else if (action === 'save-arc') {
    const name = field(root, 'name');
    if (!name) return;
    const moment = field(root, 'newMoment');
    const old = vaultData.arcs.find(a => a.name === (key || name));
    const arc: VaultArc = {
      name, trajectory: field(root, 'trajectory'), progress: Math.max(0, Math.min(100, num(field(root, 'progress')))),
      moments: [...(old?.moments ?? []), ...(moment ? [{ text: moment }] : [])].slice(-20),
    };
    const list = vaultData.arcs.filter(a => a.name !== key && a.name !== name);
    vaultData.arcs.splice(0, vaultData.arcs.length, ...list, arc);
    saveVault(true);
  } else if (action === 'save-world') {
    const floors = floorsOf(field(root, 'floors'));
    if (kind === 'location') {
      const l: VaultLocation = {
        name: field(root, 'name'), path: field(root, 'path').split('/').map(s => s.trim()).filter(Boolean),
        desc: field(root, 'desc') || undefined, note: field(root, 'note') || undefined, floors,
        firstFloor: floors[0], lastFloor: floors[floors.length - 1],
      };
      if (!l.name) return;
      if (key && key !== l.name) removeLocation(key);
      upsertLocation(l);
    } else {
      const it: VaultItem = {
        name: field(root, 'name'), desc: field(root, 'desc') || undefined,
        significance: field(root, 'significance') || undefined,
        owner: field(root, 'owner') || undefined,
        location: field(root, 'location') || undefined, status: field(root, 'status') || undefined, floors,
        firstFloor: floors[0], lastFloor: floors[floors.length - 1],
      };
      if (!it.name) return;
      if (key && key !== it.name) removeItem(key);
      upsertItem(it);
    }
  }
  editing = null;
  invalidateVaultRecallCache();
  refreshVaultInjection();
  renderVaultPanel();
}

/** 小白盒导入落盘：转换 → 合并/替换 → 锚点导入 → 刷新注入/隐藏/统计。 */
async function applyMemoryVaultImport(raw: unknown, merge: boolean): Promise<void> {
  const offset = merge
    ? vaultData.events.reduce((m, e) => Math.max(m, Number(/^evt-(\d+)$/.exec(e.id)?.[1] ?? 0)), 0)
    : 0;
  const conv = convertMemoryVault(raw, chatLength(), offset);
  if (!conv.ok || !conv.data) { statusText = `小白盒导入失败：${conv.error}`; return; }
  importWarnings = conv.warnings;
  applyPackage(merge ? mergeVaultData(vaultData, conv.data) : conv.data);
  if (conv.anchors?.length) {
    const chatId = getContext()?.getCurrentChatId?.() ?? '';
    const byFloor = new Map<number, VaultAnchor[]>();
    if (merge) for (const a of await exportAnchors(chatId)) byFloor.set(a.floor, [...(byFloor.get(a.floor) ?? []), a]);
    // 同楼层用上游卡覆盖，避免合并出重复场景卡。
    for (const floor of new Set(conv.anchors.map(a => a.floor))) byFloor.delete(floor);
    await importAnchors(chatId, [...byFloor.values()].flat().concat(conv.anchors));
  }
  invalidateVaultRecallCache();
  refreshVaultInjection();
  void syncVaultHidden();
  await refreshAnchorStats();
  await refreshVectorStats();
  const s = conv.stats!;
  statusText = `已${merge ? '合并' : '替换'}导入小白盒记忆：${s.events} 事件 / ${s.characters} 人物 / ${s.relations} 关系 / ${s.arcs} 弧光 / ${s.keywords} 标签 / ${s.anchors} 锚点，游标到第 ${s.cursor} 楼（${conv.warnings.length} 条提示见本页）`;
}

function bindPanelEvents(root: ShadowRoot): void {
  const panel = q(root, '[data-panel]');
  panel?.addEventListener('click', async ev => {
    const target = (ev.target as HTMLElement)?.closest<HTMLElement>('[data-action]');
    if (!target) return;
    const action = target.dataset.action!;
    const key = target.dataset.key ?? '';
    const kind = target.dataset.kind;
    if (action === 'backdrop') { if (target === ev.target) closeVaultPanel(); return; }
    ev.stopPropagation();
    // 大纲页任何按钮都可能触发整页重绘：先把创作要求草稿存下来，避免未提交的输入被冲掉。
    const wishEl = q<HTMLTextAreaElement>(root, '#v-outline-wish');
    if (wishEl && wishEl.value !== outlineData.wish) setOutlineWish(wishEl.value);
    switch (action) {
      case 'close': closeVaultPanel(); break;
      case 'tab':
        tab = (target.dataset.tab as Tab) || 'events'; editing = null; renderVaultPanel();
        if (tab === 'manage') void refreshAnchorStats(true);
        break;
      case 'anchor-generate': {
        statusText = '开始提取逐楼锚点…'; renderVaultPanel();
        const r = await generateVaultAnchors({ onProgress: (d, t) => { statusText = `锚点提取 ${d}/${t}`; } });
        statusText = r.ok ? (r.cancelled ? `已停止，成功 ${r.done} 楼` : `锚点完成：新增 ${r.done} 楼、失败 ${r.failed} 楼`) : `锚点失败：${r.error}`;
        invalidateVaultRecallCache();
        await refreshAnchorStats(); renderVaultPanel();
        break;
      }
      case 'anchor-stop': cancelVaultAnchors(); statusText = '已请求停止锚点任务'; renderVaultPanel(); break;
      case 'anchor-refresh': await refreshAnchorStats(); statusText = `锚点：已生成 ${anchorStat.built}/${anchorStat.total} 楼`; renderVaultPanel(); break;
      case 'anchor-clear': {
        if (!window.confirm('确定清空当前聊天的全部 L0 锚点？事件卡记忆不受影响，可重新生成或从记忆包导入。')) break;
        await clearAnchorRecords(getContext()?.getCurrentChatId?.() ?? '');
        invalidateVaultRecallCache(); await refreshAnchorStats();
        statusText = '已清空本聊天的逐楼锚点'; renderVaultPanel();
        break;
      }
      case 'vector-stats': {
        await refreshVectorStats();
        statusText = `向量统计：${vectorStat.cached}/${vectorStat.total} 条已缓存，缺 ${vectorStat.missing} 条`; renderVaultPanel();
        break;
      }
      case 'vector-diag-clear': {
        clearVectorDiagnostics();
        vaultRecallDebug.errors.splice(0);
        statusText = '已清空向量与召回的运行告警'; renderVaultPanel();
        break;
      }
      case 'vector-fill': {
        await refreshVectorStats();
        if (!vectorStat.missing) { statusText = '向量已完整，无需补齐'; renderVaultPanel(); break; }
        statusText = `开始补齐向量：共缺 ${vectorStat.missing} 条（上限 ${vaultSettings.recall.vectorMaxDocs}）…`;
        renderVaultPanel();
        const r = await generateVaultVectors(vectorDocs, {
          maxDocs: vaultSettings.recall.vectorMaxDocs,
          onProgress: (done, total) => { statusText = `向量补齐 ${done}/${total}`; },
        });
        statusText = r.ok
          ? (r.cancelled ? `已停止：补齐 ${r.done} 条` : `补齐完成：新增 ${r.done} 条向量${vectorRuntime.lastError ? `（${vectorRuntime.lastError}）` : ''}`)
          : `向量补齐失败：${r.error}`;
        invalidateVaultRecallCache();
        await refreshVectorStats(true);
        break;
      }
      case 'vector-stop': cancelVaultVectors(); statusText = '已请求停止向量补齐'; renderVaultPanel(); break;
      case 'vector-clear': {
        const chatId = getContext()?.getCurrentChatId?.() ?? '';
        const n = await clearVaultKV(VECTOR_STORE, `${chatId}|`);
        invalidateVaultRecallCache();
        await refreshVectorStats();
        statusText = `已清空本聊天的 ${n} 条向量缓存（下次召回按指纹重新补算）`; renderVaultPanel();
        break;
      }
      case 'mv-import-chat': {
        const raw = readMemoryVaultChat(getContext()?.chatMetadata);
        if (!raw) { statusText = '当前聊天里没有找到小白盒（LittleWhiteBox）的记忆存档'; renderVaultPanel(); break; }
        const merge = window.confirm('与当前 Vault 记忆合并？\n确定 = 合并（保留现有事件卡与人物）；取消 = 替换（清空当前 Vault 记忆）。');
        await applyMemoryVaultImport(raw, merge);
        renderVaultPanel();
        break;
      }
      case 'mv-import-file': q<HTMLInputElement>(root, '#v-mv-file')?.click(); break;
      case 'outline-save-wish':
        setOutlineWish(q<HTMLTextAreaElement>(root, '#v-outline-wish')?.value ?? '');
        statusText = '大纲创作要求已保存'; renderVaultPanel(); break;
      case 'outline-generate': {
        setOutlineWish(q<HTMLTextAreaElement>(root, '#v-outline-wish')?.value ?? '');
        statusText = '开始生成大纲（附带本库记忆）…'; renderVaultPanel();
        const r = await generateVaultOutline();
        statusText = r.success ? `大纲已生成：${r.beats} 个阶段，当前第 1 阶段`
          : (r.cancelled ? '已停止大纲生成' : `大纲生成失败：${r.error}`);
        renderVaultPanel(); break;
      }
      case 'outline-stop': cancelVaultOutline(); statusText = '已请求停止大纲生成'; renderVaultPanel(); break;
      case 'outline-clear': {
        if (!window.confirm('确定清空本聊天的大纲？（事件卡记忆与聊天记录不受影响）')) break;
        clearVaultOutline(); statusText = '已清空大纲'; renderVaultPanel(); break;
      }
      case 'outline-set-current':
        setOutlineCursor(num(key, 1));
        statusText = `当前阶段已设为第 ${outlineData.cursor} 阶段`; renderVaultPanel(); break;
      case 'outline-prev': setOutlineCursor(outlineData.cursor - 1); statusText = `当前阶段：第 ${outlineData.cursor} 阶段`; renderVaultPanel(); break;
      case 'outline-next': setOutlineCursor(outlineData.cursor + 1); statusText = `当前阶段：第 ${outlineData.cursor} 阶段`; renderVaultPanel(); break;
      case 'outline-add': editing = { kind: 'outline', key: '-1' }; renderVaultPanel(); break;
      case 'outline-edit': editing = { kind: 'outline', key }; renderVaultPanel(); break;
      case 'outline-del-beat': {
        const idx = num(key, -1);
        mutateOutline(d => {
          if (idx < 0 || idx >= d.beats.length) return;
          d.beats.splice(idx, 1);
          d.raw = serializeOutlineBeats(d.beats);
          if (d.cursor > d.beats.length) d.cursor = d.beats.length;
          else if (idx + 1 < d.cursor) d.cursor--;
        }, true);
        statusText = '已删除该阶段'; renderVaultPanel(); break;
      }
      case 'outline-save-beat': {
        const idx = num(key, -1);
        const beat: OutlineBeat = {
          time: field(root, 'time'), title: field(root, 'title'), type: field(root, 'type'),
          line: field(root, 'line'), outcome: field(root, 'outcome'), scene: field(root, 'scene'),
          subtext: field(root, 'subtext'), think: field(root, 'think'),
        };
        if (!beat.title || !beat.scene) { statusText = '标题与 Scene 不能为空'; renderVaultPanel(); break; }
        mutateOutline(d => {
          if (idx >= 0 && idx < d.beats.length) d.beats[idx] = beat;
          else d.beats.push(beat);
          d.raw = serializeOutlineBeats(d.beats);
          if (!d.cursor) d.cursor = 1;
        }, true);
        editing = null;
        statusText = `已保存阶段（共 ${outlineData.beats.length} 个）`; renderVaultPanel(); break;
      }
      case 'summarize': case 'summarize-to': {
        statusText = '开始总结…'; renderVaultPanel();
        const targetFloor = action === 'summarize-to' ? num(q<HTMLInputElement>(root, '#v-target')?.value) : undefined;
        const r = await runVaultSummary({ target: targetFloor, onStatus: s => { statusText = s; renderVaultPanel(); } });
        statusText = r.success ? (r.noContent ? '没有新的对话需要总结' : `完成：${r.stats}（已到第 ${r.to} 楼）`) : `失败：${r.error}`;
        renderVaultPanel();
        break;
      }
      case 'cancel': cancelVaultSummary(); statusText = '已请求停止'; renderVaultPanel(); break;
      case 'add-keyword': {
        const text = q<HTMLInputElement>(root, '#v-keyword')?.value?.trim() ?? '';
        const weight = q<HTMLSelectElement>(root, '#v-keyword-weight')?.value ?? '一般';
        if (!text) { statusText = '标签不能为空'; renderVaultPanel(); break; }
        upsertKeyword(text, weight);
        statusText = `标签「${text}」已保存（共 ${vaultData.keywords.length} 个）`;
        refreshVaultInjection(); renderVaultPanel();
        break;
      }
      case 'del-keyword':
        removeKeyword(key);
        statusText = `已删除标签「${key}」`;
        refreshVaultInjection(); renderVaultPanel();
        break;
      case 'undo':
        undoLastBatch();
        statusText = `已回退，当前总结到第 ${vaultData.cursor} 楼`;
        invalidateVaultRecallCache(); refreshVaultInjection(); void syncVaultHidden(); renderVaultPanel();
        break;
      case 'set-cursor': {
        const v = num(q<HTMLInputElement>(root, '#v-cursor')?.value, vaultData.cursor);
        setCursor(v);
        statusText = `已把「已总结到第几楼」改为 ${vaultData.cursor}（不会自动跳到最新楼）`;
        invalidateVaultRecallCache(); refreshVaultInjection(); void syncVaultHidden(); renderVaultPanel();
        break;
      }
      case 'hide-sync': {
        const r = await syncVaultHidden();
        statusText = r.error ? `隐藏同步部分失败：${r.error}` : `隐藏同步完成：新隐藏 ${r.hidden} 楼、恢复 ${r.shown} 楼`;
        renderVaultPanel();
        break;
      }
      case 'hide-show-all': {
        const r = await showAllVaultHidden();
        statusText = r.error ? `恢复显示部分失败：${r.error}` : `已恢复 ${r.shown} 楼（若自动隐藏仍开启，下次同步会重新隐藏）`;
        renderVaultPanel();
        break;
      }
      case 'reset': {
        if (!window.confirm('确定删档？将清空当前聊天的全部事件卡记忆（聊天记录不会被删除）。\n建议先导出一份记忆包以便重新导入验证。')) break;
        const unhide = q<HTMLInputElement>(root, '#v-reset-unhide')?.checked !== false;
        resetVault();
        if (unhide) await showAllVaultHidden();
        const clearA = q<HTMLInputElement>(root, '#v-reset-anchors')?.checked !== false;
        if (clearA) await clearAnchorRecords(getContext()?.getCurrentChatId?.() ?? '');
        const clearV = q<HTMLInputElement>(root, '#v-reset-vectors')?.checked !== false;
        if (clearV) await clearVaultKV(VECTOR_STORE, `${getContext()?.getCurrentChatId?.() ?? ''}|`);
        invalidateVaultRecallCache();
        refreshVaultInjection();
        await refreshAnchorStats();
        statusText = `已删档：游标归 0、${vaultData.events.length} 张卡${unhide ? '，并已恢复被隐藏的原文' : ''}${clearA ? '，锚点也已清空' : ''}。现在可以重新导入记忆包验证还原。`;
        renderVaultPanel();
        break;
      }
      case 'export': {
        const ctx = getContext();
        const withAnchors = q<HTMLInputElement>(root, '#v-export-anchors')?.checked !== false;
        const anchors = withAnchors ? await exportAnchors(ctx?.getCurrentChatId?.() ?? '') : [];
        const pkg = buildPackage(vaultData, {
          id: ctx?.getCurrentChatId?.(), characterName: ctx?.name2, length: chatLength(),
        }, anchors);
        const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `vault-memory-${(ctx?.name2 || 'chat').replace(/[^\w\u4e00-\u9fff-]/g, '_')}-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        statusText = `已导出：cursor=${pkg.data.cursor}，${pkg.data.events.length} 条事件（含来源楼层）${pkg.anchors?.length ? `，${pkg.anchors.length} 张锚点` : ''}`;
        renderVaultPanel();
        break;
      }
      case 'import': q<HTMLInputElement>(root, '#v-file')?.click(); break;
      case 'add-event': case 'add-character': case 'add-relation': case 'add-arc': case 'add-world':
        editing = { kind: action.replace('add-', '').replace('world', kind ?? 'location'), key: '' }; renderVaultPanel(); break;
      case 'edit-event': case 'edit-character': case 'edit-relation': case 'edit-arc': case 'edit-world':
        editing = { kind: action.replace('edit-', '').replace('world', kind ?? 'location'), key }; renderVaultPanel(); break;
      case 'cancel-edit': editing = null; renderVaultPanel(); break;
      case 'del-event': removeEvent(key); invalidateVaultRecallCache(); refreshVaultInjection(); renderVaultPanel(); break;
      case 'del-character': removeCharacter(key); renderVaultPanel(); break;
      case 'add-reverse': {
        const r = vaultData.relations.find(x => `${x.a}|${x.b}|${x.label}` === key);
        if (r && !vaultData.relations.some(x => x.a === r.b && x.b === r.a && x.label === r.label)) {
          vaultData.relations.push({ a: r.b, b: r.a, label: r.label, trend: undefined, attitude: undefined });
          saveVault(true);
          statusText = `已补上「${r.b} → ${r.a}」这条反向关系，请编辑填写态度`;
        } else statusText = '反向关系已存在';
        refreshVaultInjection(); renderVaultPanel(); break;
      }
      case 'del-relation': {
        const list = vaultData.relations.filter(r => `${r.a}|${r.b}|${r.label}` !== key);
        vaultData.relations.splice(0, vaultData.relations.length, ...list);
        saveVault(true); renderVaultPanel(); break;
      }
      case 'del-arc': {
        const list = vaultData.arcs.filter(a => a.name !== key);
        vaultData.arcs.splice(0, vaultData.arcs.length, ...list);
        saveVault(true); renderVaultPanel(); break;
      }
      case 'del-world': kind === 'location' ? removeLocation(key) : removeItem(key); renderVaultPanel(); break;
      case 'save-event': case 'save-character': case 'save-relation': case 'save-arc': case 'save-world':
        saveEntry(root, action, key, kind); break;
      case 'save-settings': saveSettingsFrom(root); break;
    }
  });
  q<HTMLInputElement>(root, '#v-mv-file')?.addEventListener('change', async ev => {
    const file = (ev.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      const raw = JSON.parse(await file.text());
      const merge = window.confirm('与当前 Vault 记忆合并？\n确定 = 合并（保留现有事件卡与人物）；取消 = 替换（清空当前 Vault 记忆）。');
      await applyMemoryVaultImport(raw, merge);
    } catch (e) {
      statusText = `小白盒导入失败：${e instanceof Error ? e.message : String(e)}`;
    }
    renderVaultPanel();
  });
  q<HTMLInputElement>(root, '#v-file')?.addEventListener('change', async ev => {
    const file = (ev.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      const raw = JSON.parse(await file.text());
      const useOwn = window.confirm('使用记忆包里的「已总结到第几楼」？\n确定 = 用包里的值（推荐）；取消 = 用当前面板里填的游标值。');
      const ownCursor = useOwn ? undefined : num(q<HTMLInputElement>(root, '#v-cursor')?.value, vaultData.cursor);
      const res = parsePackage(raw, chatLength(), ownCursor);
      if (!res.ok || !res.data) { statusText = `导入失败：${res.error}`; renderVaultPanel(); return; }
      applyPackage(res.data);
      if (res.anchors?.length) await importAnchors(getContext()?.getCurrentChatId?.() ?? '', res.anchors);
      invalidateVaultRecallCache();
      refreshVaultInjection();
      void syncVaultHidden();
      await refreshAnchorStats();
      statusText = `导入成功：已还原到第 ${res.summary?.cursor} 楼、${res.summary?.withSource} 条概要带来源楼层${res.summary?.anchors ? `、${res.summary.anchors} 张锚点` : ''}${res.summary?.fixed.length ? `；${res.summary.fixed.join('；')}` : ''}`;
      renderVaultPanel();
    } catch (e) {
      statusText = `导入失败：${e instanceof Error ? e.message : String(e)}`;
      renderVaultPanel();
    }
  });
}

export function openVaultPanel(page?: Tab): void {
  if (page) tab = page;
  renderVaultPanel();
}
export function closeVaultPanel(): void {
  const root = shadow();
  if (root) root.innerHTML = '';
}

/* ============ 入口按钮 ============ */

function buildTopButton(): HTMLElement {
  const btn = document.createElement('div');
  btn.id = TOP_BTN_ID;
  btn.className = 'drawer';
  btn.innerHTML = '<div class="drawer-toggle"><div class="drawer-icon fa-solid fa-timeline fa-fw closedIcon" title="剧情总结（事件卡）"></div></div>';
  btn.querySelector('.drawer-toggle')?.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); openVaultPanel(); });
  return btn;
}

function tryTop(): boolean {
  const holder = document.getElementById('top-settings-holder');
  if (!holder) return false;
  if (document.getElementById(TOP_BTN_ID)) return true;
  const persona = document.getElementById('persona-management-button');
  if (persona) persona.before(buildTopButton()); else holder.appendChild(buildTopButton());
  return true;
}

function tryQr(): boolean {
  const form = document.getElementById('send_form');
  if (!form) return false;
  if (document.getElementById(QR_BTN_ID)) return true;
  let bar = Array.from(form.querySelectorAll('div')).find(d => d.id === 'qr--bar') as HTMLElement | undefined;
  if (!bar) { bar = document.createElement('div'); bar.id = 'qr--bar'; bar.className = 'bbv-qr-bar flex-container flexGap5'; form.prepend(bar); }
  let holder = bar.querySelector('.qr--buttons') as HTMLElement | null;
  if (!holder) { holder = document.createElement('div'); holder.className = 'qr--buttons'; bar.appendChild(holder); }
  const btn = document.createElement('div');
  btn.id = QR_BTN_ID;
  btn.className = 'qr--button menu_button interactable';
  btn.textContent = '剧情总结';
  btn.title = '打开剧情总结（事件卡）';
  btn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); openVaultPanel(); });
  holder.appendChild(btn);
  return true;
}

function tryMenu(): boolean {
  const $menu = typeof $ === 'function' ? $('#extensionsMenu') : null;
  if (!$menu?.length) return false;
  if ($(`#${MENU_ITEM_ID}`).length) return true;
  const $item = $(`<div class="extension_container interactable" tabindex="0"><a id="${MENU_ITEM_ID}" class="list-group-item" href="#" title="剧情总结（事件卡）"><i class="fa-solid fa-timeline"></i><span>剧情总结</span></a></div>`);
  $item.on('click', (e: { preventDefault: () => void }) => { e.preventDefault(); openVaultPanel(); $('#extensionsMenu').hide(); });
  $menu.append($item);
  return true;
}

/** 按设置同步三个入口（幂等）。顶栏/输入框懒加载时轮询补齐，封顶约 20s。 */
let buttonPoll: ReturnType<typeof setInterval> | null = null;
export function syncVaultButtons(): void {
  if (buttonPoll) { clearInterval(buttonPoll); buttonPoll = null; }
  const s = vaultSettings.ui;
  if (!s.showTopBar) document.getElementById(TOP_BTN_ID)?.remove();
  if (!s.showQuickReply) document.getElementById(QR_BTN_ID)?.remove();
  if (!s.showMenu && typeof $ === 'function') $(`#${MENU_ITEM_ID}`).parent().remove();
  const step = (): boolean => {
    const top = !s.showTopBar || tryTop();
    const qr = !s.showQuickReply || tryQr();
    const menu = !s.showMenu || tryMenu();
    return top && qr && menu;
  };
  if (step()) return;
  let attempts = 0;
  buttonPoll = setInterval(() => {
    if (step() || ++attempts > 40) {
      if (buttonPoll) clearInterval(buttonPoll);
      buttonPoll = null;
    }
  }, 500);
}

/** 启动链调用：装载数据、绑定生命周期、同步按钮、变化重绘。 */
export function bindVaultUI(): void {
  markVaultBooted();
  loadVault();
  loadOutline();
  syncVaultButtons();
  refreshVaultInjection();
  refreshOutlineInjection();
  const ctx = getContext();
  if (ctx?.eventSource?.on && ctx.eventTypes?.CHAT_CHANGED) {
    ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => {
      loadVault();
      loadOutline();
      closeVaultPanel();
      refreshVaultInjection();
      refreshOutlineInjection();
      // 切聊天后按新聊天的 cursor 重算隐藏边界（稍延迟，等 ST 完成聊天渲染）。
      setTimeout(() => void syncVaultHidden(), 300);
      void refreshAnchorStats();
      void refreshVectorStats();
    });
  }
  void syncVaultHidden(); // 启动后把旧存档里「已总结但还露在外面」的原文收起来
  void refreshAnchorStats();
  void refreshVectorStats();
  // 数据/引擎状态变化时重绘；面板未打开则跳过，避免无谓 DOM 操作。
  let rev = vaultMeta.rev;
  let lastState = '';
  let anchorLastRun = vaultAnchorState.lastRunAt;
  setInterval(() => {
    const sig = `${vaultEngineState.running}|${vaultEngineState.status}|${vaultRecallDebug.status}|${vaultAnchorState.status}|${outlineState.status}`;
    const root = shadow();
    if (!root?.querySelector('[data-panel]')) return;
    // 状态栏单独更新，不必整页重建。
    const status = q<HTMLElement>(root, '.v-status');
    const text = vaultEngineState.running ? vaultEngineState.status : (statusText || vaultEngineState.lastError || '就绪');
    if (status && status.textContent !== text) status.textContent = text;
    // 锚点任务可能跑几分钟：只更新管理页那一行进度，不整页重绘（会冲掉按钮/勾选框状态）。
    const anchorLabel = q<HTMLElement>(root, '#v-anchor-status');
    if (anchorLabel) {
      const t = vaultAnchorState.running
        ? `${vaultAnchorState.status}（${vaultAnchorState.done + vaultAnchorState.failed}/${vaultAnchorState.total}）`
        : `已生成 ${anchorStat.built}/${anchorStat.total} 楼 · 缺漏 ${anchorStat.missing} 楼 · 失败 ${anchorStat.failed} 楼 · ${anchorStat.cards} 张场景卡`;
      if (anchorLabel.textContent !== t) anchorLabel.textContent = t;
    }
    // 向量补齐可能跑几十批，只更新状态行，不整页重绘（会冲掉输入框与勾选框）。
    const vectorLabel = q<HTMLElement>(root, '#v-vector-status');
    if (vectorLabel && vectorLabel.textContent !== vectorRuntime.status) vectorLabel.textContent = vectorRuntime.status;
    // 大纲生成可能耗时较久：同样只更新大纲页那一行状态，不冲掉创作要求输入框。
    const outlineLabel = q<HTMLElement>(root, '#v-outline-status');
    if (outlineLabel && outlineLabel.textContent !== outlineStatusText()) outlineLabel.textContent = outlineStatusText();
    if (anchorLastRun !== vaultAnchorState.lastRunAt) {
      anchorLastRun = vaultAnchorState.lastRunAt;
      void refreshAnchorStats(tab === 'manage');
      void refreshVectorStats();
    }
    // 正在编辑表单、或停在设置/数据管理页时不整页重绘：会冲掉未提交的控件值。
    if (root.querySelector('[data-f]') || tab === 'settings' || tab === 'manage' || tab === 'outline') {
      rev = vaultMeta.rev; lastState = sig;
      return;
    }
    if (vaultMeta.rev === rev && sig === lastState) return;
    rev = vaultMeta.rev; lastState = sig;
    statusText = statusText || vaultEngineState.status;
    renderVaultPanel();
  }, 600);
}
