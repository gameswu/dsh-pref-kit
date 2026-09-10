/**
 * dsh-pref-kit · Client 入口（浏览器 bundle，由 build.mjs 打包为
 * window.__ModuleLoader__.load 格式，id = dsh-pref-kit）v0.5.0。
 *
 * 在 Settings → Plugins 注册 dsh-pref-kit 配置卡片，UI 与内置插件卡片
 * （PluginCard/ValueField）保持一致：折叠框架、暂存编辑 + 保存/放弃、
 * locale 字典、统一设计令牌。卡片分「常规」与「实验」两组：
 * - 常规：合并窗口 windowMs（0.1.0 策略，0 = 严格透传）；
 * - 实验（默认关）：E1/E2 替换轨迹视图、E3 聊天区渲染提示、
 *   E4 运行时行管理（白名单行禁启用，Host 侧即时生效）。
 *
 * 数据经标准客户端 RPC 载体（connection 服务）读写 Host 侧 prefKit
 * Remote（get/set/setExperimental，端点由 typert-loader 按
 * exports["./typert"] 清单自动注册）。
 */
import { createElement as h, useEffect, useMemo, useState } from 'react'
import type { ChangeEvent, ReactNode } from 'react'
import { TRAJECTORY_NS, originalTrajectoryPresent, setTrajectoryReplacement, trajectoryEn, trajectoryZh } from './trajectory.js'
import { ROW_ALLOWLIST, normalizeDisabledRows } from '../shared/rows.js'

/** build.mjs banner 注入的模块包装变量（loader factory 内的 CJS 风格 exports）。 */
declare const exports: Record<string, unknown>
declare const module: { exports: unknown }

interface RpcResult {
  ok: boolean
  error?: { code: string; message: string; details?: Record<string, unknown> }
  value?: unknown
}

interface ClientConfig {
  windowMs: number
  experimental: {
    replaceTrajectoryView: boolean
    chatContainment: boolean
    rowManager: { enabled: boolean; disabledRows: string[] }
  }
}

interface SlotEntry {
  options?: { id?: string }
}

/** Cordis context subset the plugin face needs. */
interface PluginCtx {
  slots: {
    register(options: Record<string, unknown>, component: unknown): () => void
    inject(key: string, callback: () => unknown): void
    entries(key: string): SlotEntry[]
  }
  connection: {
    rpc: {
      call(channel: string, endpoint: string, payload: unknown, signal?: unknown): Promise<RpcResult>
    }
  }
  locale: {
    register(namespace: string, dictionaries: Record<string, Record<string, string>>): unknown
  }
  effect(callback: () => unknown, label?: string): unknown
  sessions: {
    binding(sessionId: string): { session?: { loadOlder(): Promise<unknown> } } | undefined
  }
}

const name = 'dsh-pref-kit'
const inject = ['slots', 'connection', 'locale', 'sessions'] as string[]

const LOCALE_NS = 'settings.dsh-pref-kit'

// E4 行管理白名单与归一化规则由 ../shared/rows.ts 提供，保证与 Host
// 完全一致；设置卡片只展示 ROW_ALLOWLIST。session-query-sqlite 等强制
// 启用的退役行，以及 Agent Teams / 会话持久化 / 官方右侧栏等受保护行
// 都不会出现在输入提示里，也无法通过 disabledRows 停用。
let pluginCtx: PluginCtx | undefined

/* ----------------------------- 远程调用 ----------------------------- */

async function callRemote(endpoint: string, args: Record<string, unknown>): Promise<RpcResult> {
  const rpc = pluginCtx?.connection?.rpc
  if (rpc === undefined) throw new Error('connection rpc unavailable')
  return rpc.call('/api', endpoint, { args })
}

async function fetchConfig(): Promise<ClientConfig | null> {
  const result = await callRemote('prefKit/get', {})
  if (!result.ok || typeof result.value !== 'object' || result.value === null) return null
  return result.value as ClientConfig
}

async function saveWindowMs(windowMs: number): Promise<ClientConfig | null> {
  const result = await callRemote('prefKit/set', { windowMs })
  if (!result.ok || typeof result.value !== 'object' || result.value === null) return null
  return result.value as ClientConfig
}

async function saveExperimental(patch: Record<string, unknown>): Promise<ClientConfig | null> {
  const result = await callRemote('prefKit/setExperimental', { experimental: patch })
  if (!result.ok || typeof result.value !== 'object' || result.value === null) return null
  return result.value as ClientConfig
}

/* --------------------------- 实验项本地生效 --------------------------- */

const CONTAIN_ATTRIBUTE = 'data-dsh-prefkit-contain'

function applyChatContainment(enabled: boolean): void {
  if (typeof document === 'undefined') return
  if (enabled) document.documentElement.setAttribute(CONTAIN_ATTRIBUTE, 'on')
  else document.documentElement.removeAttribute(CONTAIN_ATTRIBUTE)
}

function applyExperimentalEffects(config: ClientConfig): void {
  applyChatContainment(config.experimental.chatContainment)
  if (pluginCtx !== undefined) setTrajectoryReplacement(pluginCtx, config.experimental.replaceTrajectoryView)
}

/* ------------------------------ 样式 ------------------------------ */

const CARD_CSS = [
  '.pk-card{list-style:none;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-3);transition:border-color .16s,background .16s}',
  '.pk-card:hover{border-color:var(--dsw-alias-label-dimmed)}',
  '.pk-card-open{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-label-dimmed)}',
  '.pk-header{width:100%;appearance:none;border:0;background:0 0;font:inherit;color:inherit;text-align:left;cursor:pointer;align-items:center;gap:12px;padding:14px 16px;border-radius:12px;display:flex}',
  '.pk-header:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
  '.pk-head-text{flex-direction:column;flex:1;gap:4px;min-width:0;display:flex}',
  '.pk-name{color:var(--dsw-alias-label-primary);font-size:15px;font-weight:600;line-height:1.4}',
  '.pk-desc{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:1.5}',
  '.pk-pending{white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);border-radius:999px;flex:none;padding:1px 8px;font-size:11px;font-weight:500;line-height:17px}',
  '.pk-chevron{flex:none;color:var(--dsw-alias-label-tertiary);transition:transform .16s}',
  '.pk-chevron-open{transform:rotate(180deg)}',
  '.pk-body{border-top:1px solid var(--dsw-alias-border-l2);margin:0 16px;padding-bottom:8px}',
  '.pk-section-title{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:1.5;margin:12px 0 0}',
  '.pk-section-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5;margin:2px 0 0}',
  '.pk-field{flex-direction:column;gap:6px;padding:10px 0;display:flex}',
  '.pk-field-head{align-items:center;gap:8px;display:flex}',
  '.pk-label{min-width:0;color:var(--dsw-alias-label-primary);flex:1;font-size:13px;font-weight:500;line-height:1.5}',
  '.pk-input{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);height:34px;font:inherit;color:var(--dsw-alias-label-primary);border-radius:8px;padding:0 12px;font-size:13px;line-height:1.5}',
  '.pk-input:focus-visible{border-color:var(--dsw-alias-brand-primary);outline:none}',
  '.pk-input-invalid{border-color:var(--dsw-alias-label-error)}',
  '.pk-input:disabled{opacity:.4;cursor:default}',
  '.pk-hint{color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px;line-height:1.5}',
  '.pk-invalid{color:var(--dsw-alias-label-error);margin:0;font-size:12px;line-height:1.5}',
  '.pk-toggle{appearance:none;width:36px;height:20px;border-radius:999px;background:var(--dsw-alias-bg-module-platform);cursor:pointer;flex:none;border:0;position:relative;transition:background .16s}',
  '.pk-toggle:after{content:"";width:16px;height:16px;border-radius:999px;background:var(--dsw-alias-label-secondary);position:absolute;top:2px;left:2px;transition:transform .16s}',
  '.pk-toggle[aria-checked=true]{background:var(--dsw-alias-brand-primary)}',
  '.pk-toggle[aria-checked=true]:after{transform:translateX(16px);background:var(--dsw-alias-bg-layer-3)}',
  '.pk-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
  '.pk-toggle:disabled{opacity:.4;cursor:default}',
  '.pk-code{display:block;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);border-radius:8px;color:var(--dsw-alias-label-secondary);font:12px/1.6 var(--ds-font-family-code,monospace);white-space:pre-wrap;word-break:break-word;padding:8px 10px;margin:6px 0 0}',
  '.pk-status{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5;margin:4px 0 0}',
  '.pk-status-warn{color:var(--dsw-alias-state-warning-primary,var(--dsw-alias-label-secondary))}',
  '.pk-footer{border-top:1px solid var(--dsw-alias-border-l2);justify-content:flex-end;align-items:center;gap:8px;padding:12px 0 4px;display:flex}',
  '.pk-failed{min-width:0;color:var(--dsw-alias-label-error);flex:1;margin:0;font-size:12px;line-height:1.5}',
  '.pk-discard,.pk-save{appearance:none;font:inherit;cursor:pointer;border:1px solid #0000;border-radius:8px;padding:5px 14px;font-size:13px;line-height:1.5}',
  '.pk-discard{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:0 0}',
  '.pk-discard:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed)}',
  '.pk-save{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}',
  '.pk-discard:disabled,.pk-save:disabled{opacity:.4;cursor:default}',
  '.pk-discard:focus-visible,.pk-save:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
  // 实验开关开启时注入的聊天区渲染提示（content-visibility，视觉结果不变）。
  // 0.1.5-rc.1：节点行带稳定 data-chat-flow-key（ui-chat ChatNodeSeat）；
  // 旧哈希类选择器保留给更早版本，在 0.1.5 上无匹配但无害。
  `html[${CONTAIN_ATTRIBUTE}=on] [data-conversation-scroll] .Md3f7G_flowItem,html[${CONTAIN_ATTRIBUTE}=on] [data-conversation-scroll] [data-chat-flow-key]{content-visibility:auto;contain-intrinsic-size:auto 500px}`,
].join('\n')

function injectCardCss(): void {
  if (typeof document === 'undefined') return
  const id = 'dsh-pref-kit/card.css'
  if (document.querySelector(`style[data-plugin-css=${JSON.stringify(id)}]`) !== null) return
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-pref-kit'
  tag.dataset.pluginCss = id
  tag.textContent = CARD_CSS
  document.head.appendChild(tag)
}

/** 内联展开箭头（为让客户端 bundle 自足而本地实现；0.1.5-rc.1 平台基线仍提供 dsh-client-ui-primitives，但无需为单个图标引入共享模块）。 */
function Chevron(props: { open: boolean }): ReactNode {
  return h(
    'svg',
    {
      viewBox: '0 0 14 14',
      width: 14,
      height: 14,
      fill: 'none',
      className: props.open ? 'pk-chevron pk-chevron-open' : 'pk-chevron',
      'aria-hidden': true,
    },
    h('path', {
      d: 'M3 5l4 4 4-4',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

/* ------------------------------ 卡片 ------------------------------ */

interface Draft {
  windowMs: string
  replaceTrajectory: boolean
  chatContainment: boolean
  rowManagerEnabled: boolean
  disabledRows: string
}

const DEFAULT_CONFIG: ClientConfig = {
  windowMs: 30,
  experimental: {
    replaceTrajectoryView: false,
    chatContainment: false,
    rowManager: { enabled: false, disabledRows: [] },
  },
}

const draftOf = (config: ClientConfig | null): Draft => ({
  windowMs: String(config?.windowMs ?? DEFAULT_CONFIG.windowMs),
  replaceTrajectory: config?.experimental.replaceTrajectoryView ?? false,
  chatContainment: config?.experimental.chatContainment ?? false,
  rowManagerEnabled: config?.experimental.rowManager.enabled ?? false,
  disabledRows: normalizeDisabledRows(config?.experimental.rowManager.disabledRows ?? []).disabledRows.join(', '),
})

interface CardProps {
  t: (key: string) => string
}

function Toggle(props: { checked: boolean; disabled?: boolean; label: string; onToggle: () => void }): ReactNode {
  return h(
    'div',
    { className: 'pk-field-head' },
    h('span', { className: 'pk-label' }, props.label),
    h('button', {
      type: 'button',
      role: 'switch',
      className: 'pk-toggle',
      'aria-checked': props.checked,
      disabled: props.disabled ?? false,
      onClick: props.onToggle,
    }),
  )
}

function Card(props: CardProps): ReactNode {
  const { t } = props
  const [open, setOpen] = useState(false)
  const [saved, setSaved] = useState<ClientConfig | null>(null)
  const [draft, setDraft] = useState<Draft>(draftOf(null))
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)

  const adopt = (config: ClientConfig | null): void => {
    setSaved(config)
    setDraft(draftOf(config))
    if (config !== null) applyExperimentalEffects(config)
  }

  useEffect(() => {
    let alive = true
    fetchConfig().then(
      (config) => {
        if (!alive) return
        if (config === null) setFailed(true)
        else adopt(config)
      },
      () => {
        if (alive) setFailed(true)
      },
    )
    return () => {
      alive = false
    }
  }, [])

  const windowParsed = draft.windowMs.trim() === '' ? null : Number(draft.windowMs.trim())
  const invalidWindow = windowParsed === null || !Number.isFinite(windowParsed) || windowParsed < 0 || windowParsed > 200
  const rows = draft.disabledRows
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '')
  const invalidRows = rows.some((id) => !ROW_ALLOWLIST.includes(id))
  const invalid = invalidWindow || invalidRows
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(draftOf(saved)), [draft, saved])
  const saveBlocked = !dirty || invalid || saving

  const commit = (): void => {
    if (saveBlocked || windowParsed === null) return
    setSaving(true)
    setFailed(false)
    const windowTask =
      windowParsed === saved?.windowMs
        ? Promise.resolve(saved)
        : saveWindowMs(Math.round(windowParsed))
    windowTask
      .then((config) => {
        if (config === null) return Promise.reject(new Error('set failed'))
        return saveExperimental({
          replaceTrajectoryView: draft.replaceTrajectory,
          chatContainment: draft.chatContainment,
          rowManager: { enabled: draft.rowManagerEnabled, disabledRows: rows },
        })
      })
      .then(
        (config) => {
          setSaving(false)
          if (config === null) setFailed(true)
          else adopt(config)
        },
        () => {
          setSaving(false)
          setFailed(true)
        },
      )
  }

  const discard = (): void => {
    if (!dirty || saving) return
    setDraft(draftOf(saved))
    setFailed(false)
  }

  const originalPresent = pluginCtx !== undefined && originalTrajectoryPresent(pluginCtx)

  return h(
    'li',
    { className: open ? 'pk-card pk-card-open' : 'pk-card' },
    h(
      'button',
      {
        type: 'button',
        className: 'pk-header',
        'aria-expanded': open,
        'aria-label': `${t(open ? 'card.collapse' : 'card.expand')}: ${t('card.name')}`,
        onClick: () => setOpen(!open),
      },
      h(
        'span',
        { className: 'pk-head-text' },
        h('span', { className: 'pk-name' }, t('card.name')),
        h('span', { className: 'pk-desc' }, t('card.description')),
      ),
      dirty ? h('span', { className: 'pk-pending' }, t('unsaved')) : null,
      h(Chevron, { open }),
    ),
    open
      ? h(
          'div',
          { className: 'pk-body' },
          h('div', { className: 'pk-section-title' }, t('section.regular')),
          h(
            'div',
            { className: 'pk-field' },
            h('label', { className: 'pk-label', htmlFor: 'pk-window-ms' }, t('field.windowMs')),
            h('input', {
              id: 'pk-window-ms',
              className: invalidWindow ? 'pk-input pk-input-invalid' : 'pk-input',
              type: 'text',
              inputMode: 'numeric',
              value: draft.windowMs,
              disabled: saving,
              'aria-invalid': invalidWindow ? true : undefined,
              onChange: (event: ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, windowMs: event.target.value }),
            }),
            h('p', { className: 'pk-hint' }, t('field.windowMsHint')),
          ),
          h('div', { className: 'pk-section-title' }, t('section.experimental')),
          h('p', { className: 'pk-section-hint' }, t('section.experimentalHint')),
          Toggle({
            label: t('field.replaceTrajectory'),
            checked: draft.replaceTrajectory,
            onToggle: () => setDraft({ ...draft, replaceTrajectory: !draft.replaceTrajectory }),
          }),
          h(
            'p',
            { className: originalPresent ? 'pk-status pk-status-warn' : 'pk-status' },
            t(originalPresent ? 'status.originalPresent' : 'status.originalAbsent'),
          ),
          Toggle({
            label: t('field.chatContainment'),
            checked: draft.chatContainment,
            onToggle: () => setDraft({ ...draft, chatContainment: !draft.chatContainment }),
          }),
          h('p', { className: 'pk-hint' }, t('field.chatContainmentHint')),
          Toggle({
            label: t('field.rowManager'),
            checked: draft.rowManagerEnabled,
            onToggle: () => setDraft({ ...draft, rowManagerEnabled: !draft.rowManagerEnabled }),
          }),
          h(
            'div',
            { className: 'pk-field' },
            h('label', { className: 'pk-label', htmlFor: 'pk-disabled-rows' }, t('field.disabledRows')),
            h('input', {
              id: 'pk-disabled-rows',
              className: invalidRows ? 'pk-input pk-input-invalid' : 'pk-input',
              type: 'text',
              value: draft.disabledRows,
              disabled: !draft.rowManagerEnabled || saving,
              'aria-invalid': invalidRows ? true : undefined,
              onChange: (event: ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, disabledRows: event.target.value }),
            }),
            h('p', { className: invalidRows ? 'pk-invalid' : 'pk-hint' }, invalidRows ? t('field.disabledRowsInvalid') : t('field.disabledRowsHint')),
          ),
          h('code', { className: 'pk-code' }, `允许的行 id：${ROW_ALLOWLIST.join(', ')}`),
          h(
            'div',
            { className: 'pk-footer' },
            failed ? h('p', { className: 'pk-failed', role: 'status' }, t('saveFailed')) : null,
            h(
              'button',
              { type: 'button', className: 'pk-discard', disabled: !dirty || saving, onClick: discard },
              t('discard'),
            ),
            h(
              'button',
              { type: 'button', className: 'pk-save', disabled: saveBlocked, onClick: commit },
              t(saving ? 'saving' : 'save'),
            ),
          ),
        )
      : null,
  )
}

/* ------------------------------ 词典 ------------------------------ */

const zh = {
  'card.name': 'dsh-pref-kit',
  'card.description': '会话事件流合并（常规）与实验性页面/组合选项（默认关闭）',
  'card.expand': '展开插件设置',
  'card.collapse': '收起插件设置',
  unsaved: '未保存',
  'section.regular': '常规',
  'section.experimental': '实验（默认关闭）',
  'section.experimentalHint': '以下选项可能改变页面呈现或组合面貌，按需开启；不改变任何接口与协议。',
  'field.windowMs': '合并窗口 windowMs（ms）',
  'field.windowMsHint': '0 = 关闭合并（逐 token 透传）；窗口越大事件削减越多，首个 chunk 延迟 ≈ 窗口。',
  'field.replaceTrajectory': '替换轨迹视图（接管 conversation.view 的 trajectory 入口）',
  'status.originalPresent': '官方轨迹页仍在视图环中：替换暂不生效。可开启下方「运行时行管理」并加入 ui-trajectory，或手工在 profile 补丁禁用该行后重启/刷新。',
  'status.originalAbsent': '官方轨迹页未挂载：开启后本插件接管轨迹视图（刷新后生效）。',
  'field.chatContainment': '聊天区渲染提示（content-visibility，视觉结果不变）',
  'field.chatContainmentHint': '浏览器按需跳过视口外消息的绘制；上游升级后选择器可能失效，属实验特性。',
  'field.rowManager': '运行时行管理（按白名单禁用/启用官方行，Host 侧即时生效、持久化）',
  'field.disabledRows': '禁用的行 id（逗号分隔，仅白名单内）',
  'field.disabledRowsHint': '例如 ui-trajectory、session-telemetry-otel。客户端侧生效需刷新页面。',
  'field.disabledRowsInvalid': '包含白名单之外的行 id，请按下方列表填写。',
  save: '保存',
  discard: '放弃',
  saving: '保存中…',
  saveFailed: '保存失败，请重试',
}

const en = {
  'card.name': 'dsh-pref-kit',
  'card.description': 'Session event coalescing (regular) and experimental page/composition options (off by default)',
  'card.expand': 'Expand plugin settings',
  'card.collapse': 'Collapse plugin settings',
  unsaved: 'Unsaved',
  'section.regular': 'Regular',
  'section.experimental': 'Experimental (off by default)',
  'section.experimentalHint': 'These options may change page presentation or the composition; enable on demand. No interfaces or protocols are modified.',
  'field.windowMs': 'Coalescing window windowMs (ms)',
  'field.windowMsHint': '0 disables coalescing (per-token passthrough); larger windows cut more events, first-chunk latency ≈ window.',
  'field.replaceTrajectory': 'Replace the trajectory view (take over the conversation.view trajectory entry)',
  'status.originalPresent': 'The official trajectory page is still in the view ring: replacement stays inactive. Enable the row manager below and add ui-trajectory, or disable that row in the profile patch and restart/refresh.',
  'status.originalAbsent': 'The official trajectory page is not mounted: enabling this takes over the trajectory view (after refresh).',
  'field.chatContainment': 'Chat rendering hints (content-visibility; visual result unchanged)',
  'field.chatContainmentHint': 'The browser skips painting off-viewport messages; the selector may break after upstream upgrades (experimental).',
  'field.rowManager': 'Runtime row manager (disable/enable allowlisted official rows; hot on host, persisted)',
  'field.disabledRows': 'Row ids to disable (comma-separated, allowlist only)',
  'field.disabledRowsHint': 'e.g. ui-trajectory, session-telemetry-otel. A page refresh is needed for client-side effect.',
  'field.disabledRowsInvalid': 'Contains row ids outside the allowlist; use the list below.',
  save: 'Save',
  discard: 'Discard',
  saving: 'Saving…',
  saveFailed: 'Save failed, please retry',
}

/* ------------------------------ 应用 ------------------------------ */

function apply(ctx: PluginCtx): void {
  pluginCtx = ctx
  injectCardCss()
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'dsh-pref-kit: settings section dictionaries')
  ctx.effect(() => ctx.locale.register(TRAJECTORY_NS, { zh: trajectoryZh, en: trajectoryEn }), 'dsh-pref-kit: trajectory view dictionaries')
  ctx.slots.inject('settings.plugin.item', () =>
    // DSH 0.1.0-rc.7：settings.plugin.item 改为按 settings 命名空间分派的
    // keyed 槽位（key = 卡片所编辑的命名空间），不再使用 id/order。
    ctx.slots.register({ name: 'settings.plugin.item', key: 'dsh-pref-kit', locale: LOCALE_NS }, Card),
  )
  // 启动时按持久化配置应用实验项（轨迹替换 / 聊天区渲染提示）。
  void fetchConfig().then((config) => {
    if (config !== null) applyExperimentalEffects(config)
  })
}

/** 组装 loader 模块导出（loader 以对象插件形态挂载；同 dsh-plugin-background 先例）。 */
Object.assign(exports, { name, inject, apply })
void module
