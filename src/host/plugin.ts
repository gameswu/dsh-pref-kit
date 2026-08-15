/**
 * dsh-pref-kit · Host 插件（类形态，官方约定）。
 *
 * 类插件由 loader 直接 `new PrefKitPlugin(ctx, config)` 挂载：prefKit 服务
 * 注册在本行 fiber 上；Remote 端点由 typert-loader 依据本包的 exports["./typert"]
 * 工件（见 typert.ts）自动注册进 typert 注册表，Web 客户端经标准
 * /api/prefKit/get|set 通道读写（与内置 Remote 同一网关通道）。
 *
 * 功能：在 `llm/stream` 瀑布上合并模型流式输出的同类 delta（同一 block
 * index、同一类型），削减 `assistant/chunk` 事件量；不改渲染、不改事件
 * 语义与线上协议。
 *
 * 配置：导出与 Config 同名的 Schemastery schema（loader 校验组合行 config
 * 并填默认值）；settings 命名空间 `dsh-pref-kit` 作为持久层（宿主内部读写），
 * set 写持久层并热生效。
 */
import z from '@deepseek-ai/schemastery'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
import type { PluginContext, StreamChunk } from '../types'

/** 组合行 config（官方约定：loader 按同名 schema 校验并填默认值）。 */
export interface Config {
  windowMs?: number
}

export const Config = z.object({
  windowMs: z.number().min(0).max(200).default(30),
})

const SETTINGS_NS = settingsNamespace('dsh-pref-kit')
const WINDOW_MIN_MS = 0
const WINDOW_MAX_MS = 200
const WINDOW_DEFAULT_MS = 30

const clampWindow = (value: number): number =>
  Math.min(WINDOW_MAX_MS, Math.max(WINDOW_MIN_MS, Math.round(value)))

/** settings 命名空间 scope 的最小面（本插件只用这些）。 */
interface DurableScope {
  update(patch: Config): void
  get(): Config
  watch(callback: () => void): () => void
}

export default class PrefKitPlugin extends TypertRemoteService {
  static inject = ['timer'] as string[]

  private windowMs: number
  private durable: DurableScope | undefined

  constructor(ctx: Context, config?: Config) {
    super(ctx, 'prefKit')
    this.windowMs = clampWindow(config?.windowMs ?? WINDOW_DEFAULT_MS)
    this.installCoalescer(ctx)
    this.installSettings(ctx, config)
    ctx.logger.info(`[dsh-pref-kit] llm/stream coalescer active, window = ${this.windowMs}ms`)
  }

  @Remote('get')
  get(): Config {
    return { windowMs: this.windowMs }
  }

  /** 导线字段 windowMs（由 typert.ts 清单声明），客户端发送 { args: { windowMs } }。 */
  @Remote('set')
  set(windowMs?: number): Config {
    const next = clampWindow(Number(windowMs ?? this.windowMs))
    this.durable?.update({ windowMs: next })
    this.applyWindow(next)
    return { windowMs: this.windowMs }
  }

  private applyWindow(next: number): void {
    if (next === this.windowMs) return
    this.windowMs = next
    this.ctx.logger.info(`[dsh-pref-kit] coalesce window = ${this.windowMs}ms`)
  }

  /** 设置持久层（宿主内部读写，不受远程暴露白名单限制）；watch 热生效。 */
  private installSettings(ctx: Context, config?: Config): void {
    ctx.inject(['settings'], (sctx) => {
      const scope = sctx.settings.register(SETTINGS_NS, Config, { base: config ?? {} })
      this.durable = {
        get: () => scope.get(),
        update: (patch) => scope.update(patch),
        watch: (cb) => scope.watch(cb),
      }
      const adopt = (): void => this.applyWindow(clampWindow(Number(scope.get().windowMs ?? WINDOW_DEFAULT_MS)))
      adopt()
      this.durable.watch(adopt)
    })
  }

  /** llm/stream 合并器（同 index 同类 delta 合并、窗口计时冲刷、窗口 0 严格透传）。 */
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
    pctx.effect(() => () => {
      for (const dispose of liveTimers) {
        try {
          dispose()
        } catch {
          // already fired — nothing to cancel
        }
      }
      liveTimers.clear()
    }, 'pref-kit: cancel held chunk timers')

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
            // windowMs === 0 表示关闭合并：严格透传，不挂起任何 delta。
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
              // Consecutive deltas merge only within the same block index and kind.
              if (
                heldText !== null &&
                (heldKind !== kind || heldHasIndex !== hasIndex || (hasIndex && heldIndex !== index))
              ) {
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
                // 这保证空唤醒（flushHeld 在入队之前触发）不会消费掉挂起的
                // next() 而不结算——否则流的第一个 block-start 就会永久挂起。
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
