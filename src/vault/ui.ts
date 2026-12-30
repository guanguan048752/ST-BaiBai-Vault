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
  removeItem, removeLocation, saveVault, setCursor, undoLastBatch, upsertCharacter, upsertEvent,
  upsertItem, upsertLocation, vaultData, vaultMeta,
} from './store';
import { cancelVaultSummary, runVaultSummary, vaultEngineState } from './engine';
import { refreshVaultInjection } from './inject';
import { invalidateVaultRecallCache, vaultRecallDebug } from './recall';
import { VAULT_MEMORY_ROLES } from './types';
import type { VaultArc, VaultCharacter, VaultEvent, VaultItem, VaultLocation, VaultRelation } from './types';

const HOST_ID = 'bbs-vault-host';
const TOP_BTN_ID = 'bbs-vault-topbar-button';
const QR_BTN_ID = 'bbs-vault-qr-button';
const MENU_ITEM_ID = 'bbs-vault-menu-item';

type Tab = 'events' | 'characters' | 'relations' | 'arcs' | 'locations' | 'items' | 'settings' | 'debug';
const TABS: Array<[Tab, string]> = [
  ['events', '时间线'], ['characters', '人物'], ['relations', '关系网'], ['arcs', '弧光'],
  ['locations', '地点'], ['items', '重要物品'], ['settings', '设置'], ['debug', '召回'],
];

let tab: Tab = 'events';
let editing: { kind: string; key: string } | null = null;
let statusText = '';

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
    <button data-action="undo" ${vaultData.batches.length ? '' : 'disabled'}>回退最近一次</button>
    <label>已总结到<input type="number" id="v-cursor" min="0" max="${chatLength()}" value="${vaultData.cursor}" style="width:78px"></label>
    <button data-action="set-cursor">改游标</button>
    <button data-action="export">导出记忆包</button>
    <button data-action="import">导入记忆包</button>
    <input type="file" id="v-file" accept="application/json,.json" style="display:none">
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

function eventsHtml(): string {
  const list = [...vaultData.events].reverse();
  return `${editing?.kind === 'event' ? eventForm(vaultData.events.find(e => e.id === editing!.key)) : '<div class="v-row"><button class="v-primary" data-action="add-event">+ 新增事件卡</button></div>'}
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
  const form = editing?.kind === 'relation' ? `<div class="v-section"><h3>${editingRel ? '编辑关系' : '新增关系'}</h3><div class="v-grid">
    ${(['a', 'b', 'label', 'trend', 'note'] as const).map(k => `<label class="v-field">${({ a: '人物甲', b: '人物乙', label: '关系称谓', trend: '趋势', note: '依据' })[k]}<input data-f="${k}" value="${attr(editingRel?.[k] ?? '')}"></label>`).join('')}</div>
    <div class="v-actions"><button class="v-primary" data-action="save-relation" data-key="${attr(editing!.key)}">保存</button><button data-action="cancel-edit">取消</button></div></div>` : '<div class="v-row"><button class="v-primary" data-action="add-relation">+ 新增关系</button></div>';
  return form + (vaultData.relations.length ? vaultData.relations.map(r => `<div class="v-card"><div class="v-text">${esc(r.a)} ↔ ${esc(r.b)}：${esc(r.label)}${r.trend ? `（${esc(r.trend)}）` : ''}${r.note ? `，${esc(r.note)}` : ''}</div>
    <div class="v-actions"><button data-action="edit-relation" data-key="${attr(`${r.a}|${r.b}|${r.label}`)}">编辑</button><button class="v-danger" data-action="del-relation" data-key="${attr(`${r.a}|${r.b}|${r.label}`)}">删除</button></div></div>`).join('') : '<div class="v-empty">暂无关系。</div>');
}

function arcsHtml(): string {
  const editingArc = editing?.kind === 'arc' ? vaultData.arcs.find(a => a.name === editing!.key) : undefined;
  const form = editing?.kind === 'arc' ? `<div class="v-section"><h3>${editingArc ? '编辑弧光' : '新增弧光'}</h3><div class="v-grid">
    <label class="v-field">名字<input data-f="name" value="${attr(editingArc?.name ?? '')}"></label>
    <label class="v-field">当前阶段<input data-f="trajectory" value="${attr(editingArc?.trajectory ?? '')}"></label>
    <label class="v-field">进度 0-100<input data-f="progress" type="number" value="${editingArc?.progress ?? 0}"></label>
    <label class="v-field">新增关键时刻<input data-f="newMoment" value=""></label></div>
    <div class="v-actions"><button class="v-primary" data-action="save-arc" data-key="${attr(editing!.key)}">保存</button><button data-action="cancel-edit">取消</button></div></div>` : '<div class="v-row"><button class="v-primary" data-action="add-arc">+ 新增弧光</button></div>';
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
    : [['name', '物品名', ''], ['desc', '描述', ''], ['owner', '归属', ''], ['location', '位置', ''], ['status', '当前状态', ''], ['floors', '出现楼层（逗号分隔）', '']];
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
      <div class="v-text">${esc([w.path?.join('/'), w.desc, w.note, w.owner && `归属：${w.owner}`, w.location && `位置：${w.location}`, w.status && `状态：${w.status}`].filter(Boolean).join('；')) || '（无补充信息）'}</div>
      <div class="v-actions"><button data-action="edit-world" data-kind="${kind}" data-key="${attr(w.name)}">编辑</button><button class="v-danger" data-action="del-world" data-kind="${kind}" data-key="${attr(w.name)}">删除</button></div></div>`;
  }).join('') : `<div class="v-empty">暂无${isLoc ? '地点' : '物品'}记录。总结时会单独盘点这两本台账。</div>`);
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
      <label class="v-field">末尾延迟楼数<input data-s="batch.delayFloors" type="number" value="${s.batch.delayFloors}"></label>
    </div>
    <div class="v-actions"><button data-action="save-settings">保存设置</button><span class="v-meta">设置随 ST 服务器跨设备同步</span></div>
  </div>
  <div class="v-section"><h3>记忆注入</h3>
    ${chk('injection.enabled', s.injection.enabled, '注入常态记忆')}
    ${chk('injection.includeCharacters', s.injection.includeCharacters, '人物名册')}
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
      <label class="v-field">Key（留空复用柏宝书设置里的 key）<input data-s="recall.embedding.key" type="password" value="${attr(r.embedding.key)}"></label>
      <label class="v-field">rerank 模型<input data-s="recall.rerank.model" value="${attr(r.rerank.model)}"></label>
      <label class="v-field">词法候选<input data-s="recall.lexicalTopK" type="number" value="${r.lexicalTopK}"></label>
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
  return `<div class="v-section"><h3>最近一次召回：${esc(vaultRecallDebug.status)}</h3>
    <table class="v-table"><tr><th>关卡</th><th>进入</th><th>通过</th><th>备注</th></tr>
    ${vaultRecallDebug.gates.map(g => `<tr><td>${esc(g.name)}</td><td>${g.input}</td><td>${g.output}</td><td>${esc(g.note ?? '')}</td></tr>`).join('')}</table>
    ${vaultRecallDebug.gates.length ? '' : '<div class="v-empty">还没有跑过召回。生成新回复前会自动执行。</div>'}
  </div>
  <div class="v-section"><h3>命中详情</h3><table class="v-table"><tr><th>事件</th><th>分数</th><th>命中关卡</th></tr>
    ${vaultRecallDebug.hits.map(h => `<tr><td>${esc(h.id)}</td><td>${h.score}</td><td>${esc(h.reason)}</td></tr>`).join('')}</table></div>`;
}

function bodyHtml(): string {
  switch (tab) {
    case 'events': return eventsHtml();
    case 'characters': return charactersHtml();
    case 'relations': return relationsHtml();
    case 'arcs': return arcsHtml();
    case 'locations': return worldHtml('location');
    case 'items': return worldHtml('item');
    case 'settings': return settingsHtml();
    case 'debug': return debugHtml();
  }
}

/** 重绘整个面板（数据非响应式触发时手动调用；vue 的 reactive 变化由 bindVaultUI 里 watch 触发）。 */
export function renderVaultPanel(): void {
  const root = shadow();
  if (!root) return;
  root.innerHTML = `<style>${CSS}</style><div class="v-wrap" data-action="backdrop">
    <div class="v-panel" data-panel>
      ${headHtml()}${toolsHtml()}
      <div class="v-status">${esc(vaultEngineState.running ? vaultEngineState.status : (statusText || vaultEngineState.lastError || '就绪'))}</div>
      <div class="v-tabs">${TABS.map(([k, label]) => `<button data-action="tab" data-tab="${k}" class="${tab === k ? 'on' : ''}">${label}</button>`).join('')}</div>
      <div class="v-body">${bodyHtml()}</div>
    </div></div>`;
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
      : key.endsWith('maxTokens') || key.endsWith('maxFloors') || key.endsWith('maxChars') || key.endsWith('delayFloors')
        || key.endsWith('retries') || key.endsWith('depth') || key.endsWith('maxRecentEvents') || key.endsWith('TopK')
        || key.endsWith('finalCount') || key.endsWith('budgetChars') || key.endsWith('recentWindow') || key.endsWith('minFloors')
        || key.endsWith('denseThreshold') || key.endsWith('rerankThreshold') || key === 'request.temperature'
        ? num(el.value) : el.value;
    setSetting(key, value);
  });
  statusText = '设置已保存';
  refreshVaultInjection();
  invalidateVaultRecallCache();
  syncVaultButtons();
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
    const rel: VaultRelation = { a, b, label, trend: field(root, 'trend') || undefined, note: field(root, 'note') || undefined };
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
        name: field(root, 'name'), desc: field(root, 'desc') || undefined, owner: field(root, 'owner') || undefined,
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
    switch (action) {
      case 'close': closeVaultPanel(); break;
      case 'tab': tab = (target.dataset.tab as Tab) || 'events'; editing = null; renderVaultPanel(); break;
      case 'summarize': case 'summarize-to': {
        statusText = '开始总结…'; renderVaultPanel();
        const targetFloor = action === 'summarize-to' ? num(q<HTMLInputElement>(root, '#v-target')?.value) : undefined;
        const r = await runVaultSummary({ target: targetFloor, onStatus: s => { statusText = s; renderVaultPanel(); } });
        statusText = r.success ? (r.noContent ? '没有新的对话需要总结' : `完成：${r.stats}（已到第 ${r.to} 楼）`) : `失败：${r.error}`;
        renderVaultPanel();
        break;
      }
      case 'cancel': cancelVaultSummary(); statusText = '已请求停止'; renderVaultPanel(); break;
      case 'undo': undoLastBatch(); statusText = `已回退，当前总结到第 ${vaultData.cursor} 楼`; refreshVaultInjection(); renderVaultPanel(); break;
      case 'set-cursor': {
        const v = num(q<HTMLInputElement>(root, '#v-cursor')?.value, vaultData.cursor);
        setCursor(v);
        statusText = `已把「已总结到第几楼」改为 ${vaultData.cursor}（不会自动跳到最新楼）`;
        invalidateVaultRecallCache(); refreshVaultInjection(); renderVaultPanel();
        break;
      }
      case 'export': {
        const ctx = getContext();
        const pkg = buildPackage(vaultData, {
          id: ctx?.getCurrentChatId?.(), characterName: ctx?.name2, length: chatLength(),
        });
        const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `vault-memory-${(ctx?.name2 || 'chat').replace(/[^\w\u4e00-\u9fff-]/g, '_')}-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        statusText = `已导出：cursor=${pkg.data.cursor}，${pkg.data.events.length} 条事件（含来源楼层）`;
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
      invalidateVaultRecallCache();
      refreshVaultInjection();
      statusText = `导入成功：已还原到第 ${res.summary?.cursor} 楼、${res.summary?.withSource} 条概要带来源楼层${res.summary?.fixed.length ? `；${res.summary.fixed.join('；')}` : ''}`;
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
  if (!bar) { bar = document.createElement('div'); bar.id = 'qr--bar'; bar.className = 'bbs-vault-qr-bar flex-container flexGap5'; form.prepend(bar); }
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
  syncVaultButtons();
  refreshVaultInjection();
  const ctx = getContext();
  if (ctx?.eventSource?.on && ctx.eventTypes?.CHAT_CHANGED) {
    ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => {
      loadVault();
      closeVaultPanel();
      refreshVaultInjection();
    });
  }
  // 数据/引擎状态变化时重绘；面板未打开则跳过，避免无谓 DOM 操作。
  let rev = vaultMeta.rev;
  let lastState = '';
  setInterval(() => {
    const sig = `${vaultEngineState.running}|${vaultEngineState.status}|${vaultRecallDebug.status}`;
    const root = shadow();
    // 正在编辑表单时不自动重绘，否则会冲掉用户还没提交的输入。
    if ((vaultMeta.rev === rev && sig === lastState) || !root?.querySelector('[data-panel]') || root.querySelector('[data-f]')) return;
    rev = vaultMeta.rev; lastState = sig;
    statusText = statusText || vaultEngineState.status;
    renderVaultPanel();
  }, 600);
}
