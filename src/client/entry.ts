/**
 * dsh-pref-kit · Client 入口（浏览器 bundle，由 build.mjs 打包为
 * window.__ModuleLoader__.load 格式，id = dsh-pref-kit）。
 *
 * 在 Settings → Plugins 注册 dsh-pref-kit 配置卡片，UI 与内置插件卡片
 * （dsh-client-ui-settings-plugins 的 PluginCard/ValueField）保持一致：
 * 同款折叠卡片框架（名称 + 描述 + 展开箭头 + 未保存徽标）、暂存编辑 +
 * 保存/放弃 按钮、locale 字典、统一设计令牌（--dsw-alias-*）。类名使用
 * 本包私有前缀（pk-*），不触碰任何渲染器与原版样式。
 *
 * 数据经 Web 客户端通用 RPC 载体（connection 服务，与内置 Remote 相同的
 * `POST /api/<namespace>/<method>` 通道）读写 Host 侧 prefKit Remote
 * （类插件 + @Remote，端点由 typert-loader 按本包 exports["./typert"]
 * 清单自动注册）。
 */
import { createElement as h, useEffect, useState } from 'react'
import { IconChevronDownOutline14 } from '@deepseek-ai/dsh-client-ui-primitives'

/** build.mjs banner 注入的模块包装变量（loader factory 内的 CJS 风格 exports）。 */
declare const exports: Record<string, unknown>
declare const module: { exports: unknown }

interface RpcResult {
  ok: boolean
  error?: { code: string; message: string; details?: Record<string, unknown> }
  value?: unknown
}

/** Cordis context subset the plugin face needs. */
interface PluginCtx {
  slots: {
    register(options: Record<string, unknown>, component: unknown): () => void
    inject(key: string, callback: () => unknown): void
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
}

const name = 'dsh-pref-kit'
const inject = ['slots', 'connection', 'locale'] as string[]

const LOCALE_NS = 'settings.dsh-pref-kit'

let pluginCtx: PluginCtx | undefined

/** 包级样式：仅作用于本卡片的 pk-* 类，令牌与内置 PluginCard/ValueField 一致。 */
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
  '.pk-field{flex-direction:column;gap:6px;padding:12px 0;display:flex}',
  '.pk-field-head{align-items:center;gap:8px;display:flex}',
  '.pk-label{min-width:0;color:var(--dsw-alias-label-primary);flex:1;font-size:13px;font-weight:500;line-height:1.5}',
  '.pk-input{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);height:34px;font:inherit;color:var(--dsw-alias-label-primary);border-radius:8px;padding:0 12px;font-size:13px;line-height:1.5}',
  '.pk-input:focus-visible{border-color:var(--dsw-alias-brand-primary);outline:none}',
  '.pk-input-invalid{border-color:var(--dsw-alias-label-error)}',
  '.pk-hint{color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px;line-height:1.5}',
  '.pk-invalid{color:var(--dsw-alias-label-error);margin:0;font-size:12px;line-height:1.5}',
  '.pk-footer{border-top:1px solid var(--dsw-alias-border-l2);justify-content:flex-end;align-items:center;gap:8px;padding:12px 0 4px;display:flex}',
  '.pk-failed{min-width:0;color:var(--dsw-alias-label-error);flex:1;margin:0;font-size:12px;line-height:1.5}',
  '.pk-discard,.pk-save{appearance:none;font:inherit;cursor:pointer;border:1px solid #0000;border-radius:8px;padding:5px 14px;font-size:13px;line-height:1.5}',
  '.pk-discard{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:0 0}',
  '.pk-discard:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed)}',
  '.pk-save{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}',
  '.pk-discard:disabled,.pk-save:disabled{opacity:.4;cursor:default}',
  '.pk-discard:focus-visible,.pk-save:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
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

/** 经 connection RPC 调用 prefKit Remote；失败抛错（调用方转为 UI 文案）。 */
async function callRemote(endpoint: string, args: Record<string, unknown>): Promise<RpcResult> {
  const rpc = pluginCtx?.connection?.rpc
  if (rpc === undefined) throw new Error('connection rpc unavailable')
  return rpc.call('/api', endpoint, { args })
}

function readWindowMs(result: RpcResult): number | null {
  if (!result.ok) return null
  const value = result.value as { windowMs?: unknown } | undefined
  const parsed = Number(value?.windowMs)
  return Number.isFinite(parsed) ? parsed : null
}

const WINDOW_MIN = 0
const WINDOW_MAX = 200

interface CardProps {
  t: (key: string) => string
}

/** 与内置 PluginCard 同构的折叠卡片：暂存编辑 + 保存/放弃。 */
function Card(props: CardProps): unknown {
  const { t } = props
  const [open, setOpen] = useState(false)
  const [saved, setSaved] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    callRemote('prefKit/get', {}).then(
      (result) => {
        if (!alive) return
        const value = readWindowMs(result)
        if (value === null) setFailed(true)
        else {
          setSaved(value)
          setDraft(String(value))
        }
      },
      () => {
        if (alive) setFailed(true)
      },
    )
    return () => {
      alive = false
    }
  }, [])

  const trimmed = draft.trim()
  const parsed = Number(trimmed)
  const invalid = trimmed !== '' && (!Number.isFinite(parsed) || parsed < WINDOW_MIN || parsed > WINDOW_MAX)
  const dirty = draft !== String(saved ?? '')
  const saveBlocked = !dirty || invalid || saving

  const commit = (): void => {
    if (saveBlocked) return
    setSaving(true)
    setFailed(false)
    callRemote('prefKit/set', { windowMs: parsed }).then(
      (result) => {
        setSaving(false)
        const value = readWindowMs(result)
        if (value === null) setFailed(true)
        else {
          setSaved(value)
          setDraft(String(value))
        }
      },
      () => {
        setSaving(false)
        setFailed(true)
      },
    )
  }

  const discard = (): void => {
    if (!dirty || saving) return
    setDraft(String(saved ?? ''))
    setFailed(false)
  }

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
      h(IconChevronDownOutline14, { className: open ? 'pk-chevron pk-chevron-open' : 'pk-chevron', size: 14 }),
    ),
    open
      ? h(
          'div',
          { className: 'pk-body' },
          h(
            'div',
            { className: 'pk-field' },
            h(
              'div',
              { className: 'pk-field-head' },
              h('label', { className: 'pk-label', htmlFor: 'pk-window-ms' }, t('field.label')),
            ),
            h('input', {
              id: 'pk-window-ms',
              className: invalid ? 'pk-input pk-input-invalid' : 'pk-input',
              type: 'text',
              inputMode: 'numeric',
              value: draft,
              placeholder: '30',
              disabled: saving,
              'aria-invalid': invalid ? true : undefined,
              onChange: (event: { target: { value: string } }) => {
                setDraft(event.target.value)
                setFailed(false)
              },
            }),
            h('p', { className: invalid ? 'pk-invalid' : 'pk-hint' }, invalid ? t('field.invalid') : t('field.hint')),
          ),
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

/** 中文词典（键的源头）。 */
const zh = {
  'card.name': 'dsh-pref-kit',
  'card.description': '在 llm/stream 源头合并同类 delta，削减会话事件量（合并窗口可调）',
  'card.expand': '展开插件设置',
  'card.collapse': '收起插件设置',
  unsaved: '未保存',
  'field.label': '合并窗口 windowMs（ms）',
  'field.hint': '0 = 关闭合并（逐 token 透传）；窗口越大事件削减越多，首个 chunk 延迟 ≈ 窗口。',
  'field.invalid': '请输入 0–200 之间的数字',
  save: '保存',
  discard: '放弃',
  saving: '保存中…',
  saveFailed: '保存失败，请重试',
}

/** 英文词典（与中文键集一致）。 */
const en = {
  'card.name': 'dsh-pref-kit',
  'card.description': 'Coalesces same-kind llm/stream deltas at the source to cut session event volume (tunable window)',
  'card.expand': 'Expand plugin settings',
  'card.collapse': 'Collapse plugin settings',
  unsaved: 'Unsaved',
  'field.label': 'Coalescing window windowMs (ms)',
  'field.hint': '0 disables coalescing (per-token passthrough); larger windows cut more events, first-chunk latency ≈ window.',
  'field.invalid': 'Enter a number between 0 and 200',
  save: 'Save',
  discard: 'Discard',
  saving: 'Saving…',
  saveFailed: 'Save failed, please retry',
}

function apply(ctx: PluginCtx): void {
  pluginCtx = ctx
  injectCardCss()
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'dsh-pref-kit: settings section dictionaries')
  ctx.slots.inject('settings.plugin.item', () =>
    ctx.slots.register({ name: 'settings.plugin.item', id: 'pref-kit', order: 5, locale: LOCALE_NS }, Card),
  )
}

/** 组装 loader 模块导出（loader 以对象插件形态挂载；同 dsh-plugin-background 先例）。 */
Object.assign(exports, { name, inject, apply })
void module
