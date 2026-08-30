/**
 * dsh-pref-kit · Host 插件（类形态，官方约定）v0.2.0。
 *
 * 数据流策略与 0.1.0 一致：`llm/stream` 瀑布上合并同 index 同类
 * text/reasoning delta（窗口 windowMs，0 = 严格透传）；不改事件字段、
 * 不改顺序语义、不改线上协议。
 *
 * v0.2.0 只新增「实验性配置面」（全部默认关闭，且不改变任何数据流行为）：
 * - experimental.replaceTrajectoryView：客户端替换轨迹视图（见
 *   src/client/trajectory.ts，本侧只存配置）；
 * - experimental.chatContainment：客户端聊天区渲染提示（本侧只存配置）；
 * - experimental.rowManager：运行时按白名单禁用/启用官方行（组合层操作，
 *   经 loader 的 Entry.update + 树持久化，重启后保持）。
 *
 * Remote 端点由 typert-loader 依据 exports["./typert"] 工件自动注册进
 * typert 注册表；get 读全量配置，set 是 0.1.0 导线（只改 windowMs），
 * setExperimental 写实验项（含行管理即时生效）。
 */
import z from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
import type { PluginContext, StreamChunk } from '../types'

/** 组合行 config（官方约定：loader 按同名 schema 校验并填默认值）。 */
export interface Config {
  windowMs?: number
  experimental?: {
    replaceTrajectoryView?: boolean
    chatContainment?: boolean
    rowManager?: {
      enabled?: boolean
      disabledRows?: string[]
    }
  }
}

export const Config = z.object({
  windowMs: z.number().min(0).max(200).default(30),
  experimental: z
    .object({
      replaceTrajectoryView: z.boolean().default(false),
      chatContainment: z.boolean().default(false),
      rowManager: z
        .object({
          enabled: z.boolean().default(false),
          disabledRows: z.array(z.string()).default([]),
        })
        .default({ enabled: false, disabledRows: [] }),
    })
    .default({ replaceTrajectoryView: false, chatContainment: false, rowManager: { enabled: false, disabledRows: [] } }),
})

// 0.1.2-alpha.2 起 dsh-settings 不再导出 settingsNamespace 助手：
// 命名空间按同一文法（^[a-z][a-z0-9-]*$）直接以字符串注册。
const SETTINGS_NS = 'dsh-pref-kit'
const WINDOW_MIN_MS = 0
const WINDOW_MAX_MS = 200
const WINDOW_DEFAULT_MS = 30

/** 行管理白名单（运行时允许禁用的官方行；核心行不可出现在此）。 */
const ROW_ALLOWLIST = [
  'ui-trajectory',
  'session-telemetry-otel',
  'token-meter',
  'session-stats',
  'session-projection-cache',
  'session-query-sqlite',
]

const clampWindow = (value: number): number =>
  Math.min(WINDOW_MAX_MS, Math.max(WINDOW_MIN_MS, Math.round(value)))

/** settings 命名空间 scope 的最小面（本插件只用这些；update 入参为局部补丁）。 */
interface DurableScope {
  update(patch: object): void
  get(): Config
  watch(callback: () => void): () => void
}

/** loader 条目运行时所需要的最小面。 */
interface LoaderEntry {
  options: { id?: string; name?: string; disabled?: boolean }
  update(patch: { disabled?: boolean }): Promise<unknown>
  parent: { tree: { write(): unknown } }
}

export default class PrefKitPlugin extends TypertRemoteService {
  static inject = ['timer'] as string[]

  private windowMs: number
  private experimental: Required<NonNullable<Config['experimental']>>
  private durable: DurableScope | undefined
  private rowStates = new Map<string, boolean>()

  constructor(ctx: Context, config?: Config) {
    super(ctx, 'prefKit')
    this.windowMs = clampWindow(config?.windowMs ?? WINDOW_DEFAULT_MS)
    this.experimental = {
      replaceTrajectoryView: config?.experimental?.replaceTrajectoryView ?? false,
      chatContainment: config?.experimental?.chatContainment ?? false,
      rowManager: {
        enabled: config?.experimental?.rowManager?.enabled ?? false,
        disabledRows: config?.experimental?.rowManager?.disabledRows ?? [],
      },
    }
    this.installCoalescer(ctx)
    this.installSettings(ctx, config)
    ctx.logger.info(`[dsh-pref-kit] llm/stream coalescer active, window = ${this.windowMs}ms`)
  }

  @Remote('get')
  get(): Config {
    return { windowMs: this.windowMs, experimental: this.experimental }
  }

  /** 0.1.0 导线：只改 windowMs。 */
  @Remote('set')
  set(windowMs?: number): Config {
    const next = clampWindow(Number(windowMs ?? this.windowMs))
    if (next !== this.windowMs) {
      this.windowMs = next
      this.persist()
      this.ctx.logger.info(`[dsh-pref-kit] coalesce window = ${this.windowMs}ms`)
    }
    return this.get()
  }

  /** 写实验项；rowManager 的禁启用即时生效（组合层）。 */
  @Remote('setExperimental')
  setExperimental(patch?: Config['experimental']): Config {
    const next = {
      replaceTrajectoryView: patch?.replaceTrajectoryView ?? this.experimental.replaceTrajectoryView,
      chatContainment: patch?.chatContainment ?? this.experimental.chatContainment,
      rowManager: {
        enabled: patch?.rowManager?.enabled ?? this.experimental.rowManager.enabled,
        disabledRows: patch?.rowManager?.disabledRows ?? this.experimental.rowManager.disabledRows,
      },
    }
    this.experimental = next
    this.persist()
    void this.applyRowManager()
    this.ctx.logger.info(`[dsh-pref-kit] experimental updated (rowManager=${next.rowManager.enabled})`)
    return this.get()
  }

  private persist(): void {
    this.durable?.update({ windowMs: this.windowMs, experimental: this.experimental })
  }

  /** 设置持久层（宿主内部读写）；watch 热生效。 */
  private installSettings(ctx: Context, config?: Config): void {
    ctx.inject(['settings'], (sctx) => {
      // cordis 4.0.2 的 Context 类型不再带任意服务属性：显式 get。
      const settings = sctx.get('settings') as unknown as {
        register(ns: string, schema: unknown, options?: Record<string, unknown>): DurableScope
      }
      // Schemastery 的 register base 类型要求嵌套对象全字段，运行时由 schema 填默认值。
      const scope = settings.register(SETTINGS_NS, Config, { base: (config ?? {}) as never })
      this.durable = {
        get: () => scope.get(),
        update: (patch) => scope.update(patch as never),
        watch: (cb) => scope.watch(cb),
      }
      const adopt = (): void => {
        const raw = scope.get()
        const nextWindow = clampWindow(Number(raw.windowMs ?? WINDOW_DEFAULT_MS))
        if (nextWindow !== this.windowMs) {
          this.windowMs = nextWindow
          this.ctx.logger.info(`[dsh-pref-kit] coalesce window = ${this.windowMs}ms`)
        }
        const exp = raw.experimental
        if (exp !== undefined) {
          this.experimental = {
            replaceTrajectoryView: exp.replaceTrajectoryView ?? false,
            chatContainment: exp.chatContainment ?? false,
            rowManager: {
              enabled: exp.rowManager?.enabled ?? false,
              disabledRows: exp.rowManager?.disabledRows ?? [],
            },
          }
          void this.applyRowManager()
        }
      }
      adopt()
      this.durable.watch(adopt)
    })
  }

  /** E4 运行时行管理：按白名单 + 配置禁启用官方行（Entry.update + 树持久化）。 */
  private async applyRowManager(): Promise<void> {
    const loader = this.ctx.get('loader') as
      | { entries(): Array<{ options?: { id?: string; name?: string; disabled?: boolean } }> }
      | undefined
    if (loader === undefined) return
    const rowManager = this.experimental.rowManager
    const wanted = new Map<string, boolean>()
    for (const id of ROW_ALLOWLIST) wanted.set(id, false)
    if (rowManager.enabled) {
      for (const id of rowManager.disabledRows ?? []) {
        if (ROW_ALLOWLIST.includes(id)) wanted.set(id, true)
      }
    }
    for (const entry of loader.entries()) {
      const id = entry.options?.id
      if (id === undefined || !wanted.has(id)) continue
      const disabled = wanted.get(id) === true
      if (this.rowStates.get(id) === disabled) continue
      try {
        await (entry as unknown as LoaderEntry).update({ disabled })
        ;(entry as unknown as LoaderEntry).parent?.tree.write()
        this.rowStates.set(id, disabled)
        this.ctx.logger.info(`[dsh-pref-kit] rowManager ${id} -> disabled=${disabled}`)
      } catch (error) {
        this.ctx.logger.error(`[dsh-pref-kit] rowManager failed for ${id}: ${String(error)}`)
      }
    }
  }

  /** llm/stream 合并器（0.1.0 策略：窗口合并，0 = 严格透传）。 */
  private installCoalescer(ctx: Context): void {
    const pctx = ctx as unknown as PluginContext
    const liveTimers = new Set<() => void>()

    const schedule = (fn: () => void, ms: number): (() => void) => {
      const dispose = pctx.setTimeout(() => {
        liveTimers.delete(dispose)
        fn()
      }, ms)
      liveTimers.add(dispose)
      return dispose
    }
    const cancel = (dispose: (() => void) | null): void => {
      if (dispose === null) return
      liveTimers.delete(dispose)
      try {
        dispose()
      } catch {
        // already fired — nothing to cancel
      }
    }
    pctx.effect(
      () => () => {
        for (const dispose of liveTimers) {
          try {
            dispose()
          } catch {
            // already fired — nothing to cancel
          }
        }
        liveTimers.clear()
      },
      'pref-kit: cancel held chunk timers',
    )

    const coalesce = (upstream: AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> => {
      const queue: StreamChunk[] = []
      let heldKind: 'text' | 'reasoning' | null = null
      let heldText: string | null = null
      let heldHasIndex = false
      let heldIndex = 0
      let timer: (() => void) | null = null
      let wake: (() => void) | null = null
      let done = false
      let error: unknown = null

      const wakeUp = (): void => {
        if (wake === null) return
        const attempt = wake
        attempt()
      }
      const flushHeld = (): void => {
        cancel(timer)
        timer = null
        if (heldText !== null) {
          const merged: StreamChunk = {
            type: heldKind === 'reasoning' ? 'reasoning-delta' : 'text-delta',
            text: heldText,
          }
          if (heldHasIndex) merged.index = heldIndex
          queue.push(merged)
        }
        heldKind = null
        heldText = null
        heldHasIndex = false
        wakeUp()
      }

      const pump = (async () => {
        try {
          for await (const chunk of upstream) {
            const mergeable =
              this.windowMs > 0 &&
              chunk !== null &&
              typeof chunk === 'object' &&
              (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')
            if (mergeable) {
              const kind: 'text' | 'reasoning' = chunk.type === 'reasoning-delta' ? 'reasoning' : 'text'
              const hasIndex = chunk.index !== undefined && chunk.index !== null
              const index = hasIndex ? (chunk.index as number) : 0
              const piece = typeof chunk.text === 'string' ? chunk.text : ''
              if (heldText !== null && (heldKind !== kind || heldHasIndex !== hasIndex || (hasIndex && heldIndex !== index))) {
                flushHeld()
              }
              heldKind = kind
              heldText = (heldText === null ? '' : heldText) + piece
              heldHasIndex = hasIndex
              heldIndex = index
              if (timer === null) {
                timer = schedule(() => {
                  timer = null
                  flushHeld()
                }, this.windowMs)
              }
              continue
            }
            flushHeld()
            queue.push(chunk)
            wakeUp()
          }
        } catch (caught) {
          error = caught
        }
        done = true
        flushHeld()
        wakeUp()
      })()

      return {
        [Symbol.asyncIterator]() {
          return {
            next: (): Promise<IteratorResult<StreamChunk>> => {
              if (error !== null) return Promise.reject(error)
              if (queue.length > 0) {
                return Promise.resolve({ value: queue.shift() as StreamChunk, done: false })
              }
              if (done) return Promise.resolve({ value: undefined as never, done: true })
              return new Promise((resolve, reject) => {
                // 可重新武装的唤醒回调：每次状态推进（入队 / done / error）都会
                // 调用 attempt；能交付则结算（并把 wake 清空，避免陈旧回调在
                // 后续 wakeUp 中重复消费队列），否则重新挂回 wake 等待下一次推进。
                const attempt = (): void => {
                  if (error !== null) {
                    wake = null
                    reject(error)
                    return
                  }
                  if (queue.length > 0) {
                    wake = null
                    resolve({ value: queue.shift() as StreamChunk, done: false })
                    return
                  }
                  if (done) {
                    wake = null
                    resolve({ value: undefined as never, done: true })
                    return
                  }
                  wake = attempt
                }
                wake = attempt
              })
            },
          }
        },
      }
    }

    pctx.on('llm/stream', (_options: unknown, next: () => AsyncIterable<StreamChunk>) => coalesce(next()))
  }
}
