/**
 * dsh-pref-kit · 实验性轨迹视图替换（v0.2.0，默认关闭）。
 *
 * 依赖契约（见 docs/trajectory-replacement-survey.md）：
 * - 注册 `conversation.view` 条目 id = "trajectory"（聊天/工具卡的
 *   inspectCall 硬编码 setView("trajectory")，必须同名接管）；
 * - 根元素带 `data-conversation-composer-overlay`（dsh-plugin-background
 *   的轨迹壁纸以该属性定位面板）；
 * - 实现 inspect 三件套：收 `inspect`（{callId}）→ 定位调用 → 回调
 *   `onInspectDone()`。
 *
 * 数据源：会话快照的 `chat.legacy`（结构身份在流式期间稳定——增量更新
 * 只发生在节点增删/状态翻转时；流式文本走 `partial`，由尾部小组件单独
 * 订阅）。本视图不注册 conversationViews target，不向 assembler 的每帧
 * flush 循环增加任何全量重建负担。
 *
 * 仅在「原轨迹行（ui-trajectory）被禁用」且 experimental.replaceTrajectoryView
 * 开启时注册；二者任一不满足则完全不注册（不触碰原版）。
 */
import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'

interface SlotEntry {
  options?: { id?: string }
}

interface TrajectoryCtx {
  slots: {
    register(options: Record<string, unknown>, component: unknown): () => void
    entries(key: string): SlotEntry[]
  }
  sessions: {
    binding(sessionId: string): { session?: { loadOlder(): Promise<unknown> } } | undefined
  }
}

export const TRAJECTORY_NS = 'trajectory.dsh-pref-kit'

/** 原版轨迹条目是否仍在视图环中（决定我们是否接管 id）。 */
export function originalTrajectoryPresent(ctx: TrajectoryCtx): boolean {
  return ctx.slots.entries('conversation.view').some((entry) => entry.options?.id === 'trajectory')
}

let registeredDispose: (() => void) | null = null

/** 按开关注册/注销替代视图；返回当前是否处于接管状态。 */
export function setTrajectoryReplacement(ctx: TrajectoryCtx, enabled: boolean): boolean {
  if (!enabled || originalTrajectoryPresent(ctx)) {
    if (registeredDispose !== null) {
      registeredDispose()
      registeredDispose = null
    }
    return false
  }
  if (registeredDispose !== null) return true
  registeredDispose = ctx.slots.register(
    {
      name: 'conversation.view',
      id: 'trajectory',
      order: 10,
      locale: TRAJECTORY_NS,
      label: () => 'Trajectory (pref-kit)',
      inject: (sessionId: string) => ({
        loadOlder: async () => {
          const session = ctx.sessions.binding(sessionId)?.session
          if (session === void 0) return
          await session.loadOlder()
        },
      }),
    },
    TrajectoryReplacementView,
  )
  return true
}

/* ---------------------------------- 视图 ---------------------------------- */

interface ViewProps {
  t: (key: string) => string
  useSession: (selector: (snapshot: Record<string, unknown>) => unknown) => unknown
  inspect: { callId?: string } | null
  onInspectDone: () => void
  loadOlder: () => void
}

interface LegacyNode {
  kind?: string
  turn?: number
  step?: number
  seq?: number
  text?: string
  content?: Array<{ type?: string; text?: string }>
  blocks?: Array<{ type?: string; text?: string }>
  name?: string
  callId?: string
  argsRaw?: string
  result?: string
  error?: string | null
  callTime?: number | null
  time?: number
  usage?: unknown
}

interface RunningCall {
  callId?: string
  name?: string
  argsRaw?: string
  turn?: number
  step?: number
  time?: number
}

interface Row {
  key: string
  kind: 'assistant' | 'user' | 'tool' | 'system'
  turn?: number
  step?: number
  text: string
  callId?: string
  toolName?: string
  ok?: boolean
  detail?: string
}

const TRUNCATE = 240

const asText = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((block) => asText(block?.text ?? '')).join('')
  return ''
}

const preview = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > TRUNCATE ? `${flat.slice(0, TRUNCATE)}…` : flat
}

const nodeText = (node: LegacyNode): string => {
  if (typeof node.text === 'string') return node.text
  const fromBlocks = asText(node.blocks ?? node.content)
  return fromBlocks
}

const rowOf = (node: LegacyNode, index: number): Row | null => {
  switch (node.kind) {
    case 'assistant':
      return {
        key: `a-${node.seq ?? index}`,
        kind: 'assistant',
        turn: node.turn,
        step: node.step,
        text: preview(nodeText(node)),
      }
    case 'user':
      return { key: `u-${node.seq ?? index}`, kind: 'user', text: preview(nodeText(node)) }
    case 'tool-result':
      return {
        key: `t-${node.seq ?? index}`,
        kind: 'tool',
        turn: node.turn,
        callId: node.callId,
        toolName: node.name ?? 'tool',
        ok: node.error === undefined || node.error === null,
        text: preview(node.error ?? asText(node.result) ?? ''),
        detail: node.argsRaw,
      }
    case 'turn-error':
    case 'turn-max-tokens':
      return { key: `e-${node.seq ?? index}`, kind: 'system', text: node.kind ?? '' }
    case 'command':
      return { key: `c-${node.seq ?? index}`, kind: 'system', text: `command: ${node.name ?? ''}` }
    case 'compaction':
    case 'steering':
    case 'context':
      return { key: `s-${node.seq ?? index}`, kind: 'system', text: node.kind ?? '' }
    default:
      return { key: `x-${node.seq ?? index}`, kind: 'system', text: node.kind ?? 'event' }
  }
}

const VIEW_CSS = [
  '.pk-tr-root{flex-direction:column;min-width:0;height:100%;display:flex;background:var(--dsw-alias-bg-layer-1)}',
  '.pk-tr-header{flex:none;align-items:center;gap:12px;padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l2);display:flex}',
  '.pk-tr-title{flex:1;min-width:0;color:var(--dsw-alias-label-primary);font-size:14px;font-weight:600;line-height:1.4}',
  '.pk-tr-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5}',
  '.pk-tr-older{appearance:none;font:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:0 0;border-radius:8px;padding:4px 12px;font-size:12px;line-height:1.5}',
  '.pk-tr-older:hover:not(:disabled){color:var(--dsw-alias-label-primary)}',
  '.pk-tr-older:disabled{opacity:.4;cursor:default}',
  '.pk-tr-list{flex:1;min-height:0;overflow-y:auto;padding:12px 16px;display:flex;flex-direction:column;gap:8px}',
  '.pk-tr-row{content-visibility:auto;contain-intrinsic-size:auto 44px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);border-radius:8px;padding:8px 12px;display:flex;flex-direction:column;gap:4px}',
  '.pk-tr-row-meta{flex:none;align-items:center;gap:8px;display:flex}',
  '.pk-tr-row-tag{white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:500;line-height:17px}',
  '.pk-tr-row-turn{white-space:nowrap;color:var(--dsw-alias-label-caption);font-size:11px;line-height:17px}',
  '.pk-tr-row-text{color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;word-break:break-word;white-space:pre-wrap}',
  '.pk-tr-row-detail{border-top:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font:12px/1.5 var(--ds-font-family-code,monospace);white-space:pre-wrap;word-break:break-word;padding-top:6px}',
  '.pk-tr-row-tool{cursor:pointer}',
  '.pk-tr-row-tool:hover{border-color:var(--dsw-alias-label-dimmed)}',
  '.pk-tr-row-error{color:var(--dsw-alias-state-error-primary)}',
  '.pk-tr-row-selected{border-color:var(--dsw-alias-brand-primary)}',
  '.pk-tr-empty{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:1.5;padding:16px 0;text-align:center}',
].join('\n')

let viewCssInjected = false

function injectViewCss(): void {
  if (viewCssInjected || typeof document === 'undefined') return
  viewCssInjected = true
  const id = 'dsh-pref-kit/trajectory.css'
  if (document.querySelector(`style[data-plugin-css=${JSON.stringify(id)}]`) !== null) return
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-pref-kit'
  tag.dataset.pluginCss = id
  tag.textContent = VIEW_CSS
  document.head.appendChild(tag)
}

function StreamingTail(props: { useSession: ViewProps['useSession'] }): ReactNode {
  const partial = props.useSession(
    (snapshot) => (snapshot as { chat?: { legacy?: { partial?: { turn?: number; step?: number; blocks?: Array<{ type?: string; text?: string }> } | null } } }).chat?.legacy?.partial ?? null,
  ) as { turn?: number; step?: number; blocks?: Array<{ type?: string; text?: string }> } | null
  if (partial === null) return null
  const text = partial.blocks?.map((block) => asText(block?.text ?? '')).join('') ?? ''
  if (text.trim() === '') return null
  return h(
    'div',
    { className: 'pk-tr-row pk-tr-row-selected' },
    h(
      'div',
      { className: 'pk-tr-row-meta' },
      h('span', { className: 'pk-tr-row-tag' }, 'streaming'),
      partial.turn !== undefined ? h('span', { className: 'pk-tr-row-turn' }, `turn ${partial.turn} step ${partial.step ?? 0}`) : null,
    ),
    h('div', { className: 'pk-tr-row-text' }, preview(text)),
  )
}

function ToolRow(props: { row: Row; selected: boolean; onSelect: (callId: string | null) => void }): ReactNode {
  const { row, selected, onSelect } = props
  return h(
    'div',
    {
      className: ['pk-tr-row', 'pk-tr-row-tool', selected ? 'pk-tr-row-selected' : '', !row.ok ? 'pk-tr-row-error' : ''].filter(Boolean).join(' '),
      onClick: () => onSelect(selected ? null : (row.callId ?? null)),
    },
    h(
      'div',
      { className: 'pk-tr-row-meta' },
      h('span', { className: 'pk-tr-row-tag' }, 'tool'),
      h('span', { className: 'pk-tr-row-turn' }, row.toolName ?? ''),
      row.turn !== undefined ? h('span', { className: 'pk-tr-row-turn' }, `turn ${row.turn}`) : null,
      h('span', { className: 'pk-tr-row-turn' }, row.ok === false ? 'error' : 'done'),
    ),
    row.text !== '' ? h('div', { className: 'pk-tr-row-text' }, row.text) : null,
    selected && row.detail !== undefined ? h('div', { className: 'pk-tr-row-detail' }, preview(String(row.detail))) : null,
  )
}

function Row(props: { row: Row }): ReactNode {
  const { row } = props
  const tag = row.kind === 'assistant' ? 'assistant' : row.kind === 'user' ? 'user' : 'system'
  return h(
    'div',
    { className: 'pk-tr-row' },
    h(
      'div',
      { className: 'pk-tr-row-meta' },
      h('span', { className: 'pk-tr-row-tag' }, tag),
      row.turn !== undefined ? h('span', { className: 'pk-tr-row-turn' }, `turn ${row.turn}${row.step !== undefined ? ` · step ${row.step}` : ''}`) : null,
    ),
    row.text !== '' ? h('div', { className: 'pk-tr-row-text' }, row.text) : null,
  )
}

function TrajectoryReplacementView(props: ViewProps): ReactNode {
  const { t, useSession, inspect, onInspectDone, loadOlder } = props
  injectViewCss()
  const snapshot = {
    nodes: useSession(
      (s) => (s as { chat?: { legacy?: { nodes?: LegacyNode[] } } }).chat?.legacy?.nodes ?? [],
    ) as LegacyNode[],
    running: useSession(
      (s) => (s as { chat?: { legacy?: { runningCalls?: RunningCall[] } } }).chat?.legacy?.runningCalls ?? [],
    ) as RunningCall[],
    hasMore: useSession((s) => (s as { hasMore?: boolean }).hasMore ?? false) as boolean,
    loadingOlder: useSession((s) => (s as { loadingOlder?: boolean }).loadingOlder ?? false) as boolean,
  }
  const rows = useMemo(() => snapshot.nodes.map(rowOf).filter((row): row is Row => row !== null), [snapshot.nodes])
  const [selectedCallId, setSelectedCallId] = useState<string | null>(null)
  const inspectTarget = inspect?.callId ?? null
  const appliedInspect = useRef<string | null>(null)

  // inspect 三件套：收到 callId → 选中对应调用 → 回调 onInspectDone 清除宿主状态。
  useEffect(() => {
    if (inspectTarget === null) return
    if (appliedInspect.current === inspectTarget) return
    appliedInspect.current = inspectTarget
    const known = rows.some((row) => row.callId === inspectTarget) || snapshot.running.some((call) => call.callId === inspectTarget)
    if (known) setSelectedCallId(inspectTarget)
    onInspectDone()
  }, [inspectTarget, rows, snapshot.running, onInspectDone])

  const runningRows = snapshot.running.map((call, index) =>
    rowOf(
      {
        kind: 'tool-result',
        seq: index,
        callId: call.callId,
        name: call.name,
        turn: call.turn,
        step: call.step,
        error: null,
        result: 'running…',
        argsRaw: call.argsRaw,
      },
      index,
    ),
  )

  return h(
    'div',
    { className: 'pk-tr-root', 'data-conversation-composer-overlay': '' },
    h(
      'div',
      { className: 'pk-tr-header' },
      h('div', { className: 'pk-tr-title' }, t('view.title')),
      h('span', { className: 'pk-tr-hint' }, t('view.hint')),
      snapshot.hasMore
        ? h(
            'button',
            { type: 'button', className: 'pk-tr-older', disabled: snapshot.loadingOlder, onClick: loadOlder },
            t('view.loadOlder'),
          )
        : null,
    ),
    h(
      'div',
      { className: 'pk-tr-list' },
      rows.length === 0 && runningRows.length === 0 ? h('div', { className: 'pk-tr-empty' }, t('view.empty')) : null,
      rows.map((row) =>
        row.kind === 'tool'
          ? h(ToolRow, { key: row.key, row, selected: selectedCallId === row.callId, onSelect: (id) => setSelectedCallId(id) })
          : h(Row, { key: row.key, row }),
      ),
      runningRows.map((row) => (row === null ? null : h(ToolRow, { key: `r-${row.key}`, row, selected: selectedCallId === row.callId, onSelect: (id) => setSelectedCallId(id) }))),
      h(StreamingTail, { useSession }),
    ),
  )
}

/** 轨迹视图文案（中文源头）。 */
export const trajectoryZh = {
  'view.title': '轨迹（pref-kit 精简版）',
  'view.hint': '实验性视图：仅事件流概览；原版轨迹页可在组合补丁恢复。',
  'view.loadOlder': '加载更早',
  'view.empty': '暂无轨迹记录',
}

/** 轨迹视图文案（英文对照）。 */
export const trajectoryEn = {
  'view.title': 'Trajectory (pref-kit lean)',
  'view.hint': 'Experimental view: event overview only; the original trajectory page can be restored via the composition patch.',
  'view.loadOlder': 'Load earlier',
  'view.empty': 'No trajectory records',
}
