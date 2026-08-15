/**
 * dsh-pref-kit · shared compile-time types.
 *
 * Host 插件（持久形态）使用的运行时环境类型。运行时的真实实现来自宿主
 * composition；这里只描述本插件用到的面。
 */

/** LLM stream chunk discriminated union (the `llm/stream` waterfall value domain). */
export interface StreamChunk {
  type: 'text-delta' | 'reasoning-delta' | 'tool-call-delta' | 'block-start' | 'block-end' | 'usage' | 'finish' | 'error' | string
  text?: string
  index?: number
  blockType?: string
  block?: unknown
  id?: string
  name?: string
  argumentsDelta?: string
  usage?: unknown
  reason?: unknown
  replayState?: unknown
  message?: string
}

/** Minimal Cordis Context face used by the plugin. */
export interface PluginContext {
  get(name: string): unknown
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(name: string, listener: (...args: any[]) => unknown): () => void
  effect(callback: () => () => void, label?: string): () => void
  setTimeout(callback: () => void, delay: number): () => void
  interval(callback: () => void, delay: number): () => void
  inject(names: readonly string[], callback: (ctx: PluginContext) => void): void
}
