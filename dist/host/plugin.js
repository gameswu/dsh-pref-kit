var __runInitializers = (this && this.__runInitializers) || function (thisArg, initializers, value) {
    var useValue = arguments.length > 2;
    for (var i = 0; i < initializers.length; i++) {
        value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
    }
    return useValue ? value : void 0;
};
var __esDecorate = (this && this.__esDecorate) || function (ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
    function accept(f) { if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected"); return f; }
    var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
    var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
    var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
    var _, done = false;
    for (var i = decorators.length - 1; i >= 0; i--) {
        var context = {};
        for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
        for (var p in contextIn.access) context.access[p] = contextIn.access[p];
        context.addInitializer = function (f) { if (done) throw new TypeError("Cannot add initializers after decoration has completed"); extraInitializers.push(accept(f || null)); };
        var result = (0, decorators[i])(kind === "accessor" ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context);
        if (kind === "accessor") {
            if (result === void 0) continue;
            if (result === null || typeof result !== "object") throw new TypeError("Object expected");
            if (_ = accept(result.get)) descriptor.get = _;
            if (_ = accept(result.set)) descriptor.set = _;
            if (_ = accept(result.init)) initializers.unshift(_);
        }
        else if (_ = accept(result)) {
            if (kind === "field") initializers.unshift(_);
            else descriptor[key] = _;
        }
    }
    if (target) Object.defineProperty(target, contextIn.name, descriptor);
    done = true;
};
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
import z from '@deepseek-ai/schemastery';
import { settingsNamespace } from '@deepseek-ai/dsh-settings';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
export const Config = z.object({
    windowMs: z.number().min(0).max(200).default(30),
});
const SETTINGS_NS = settingsNamespace('dsh-pref-kit');
const WINDOW_MIN_MS = 0;
const WINDOW_MAX_MS = 200;
const WINDOW_DEFAULT_MS = 30;
const clampWindow = (value) => Math.min(WINDOW_MAX_MS, Math.max(WINDOW_MIN_MS, Math.round(value)));
let PrefKitPlugin = (() => {
    var _a;
    let _classSuper = TypertRemoteService;
    let _instanceExtraInitializers = [];
    let _get_decorators;
    let _set_decorators;
    return _a = class PrefKitPlugin extends _classSuper {
            constructor(ctx, config) {
                super(ctx, 'prefKit');
                this.windowMs = __runInitializers(this, _instanceExtraInitializers);
                this.windowMs = clampWindow(config?.windowMs ?? WINDOW_DEFAULT_MS);
                this.installCoalescer(ctx);
                this.installSettings(ctx, config);
                ctx.logger.info(`[dsh-pref-kit] llm/stream coalescer active, window = ${this.windowMs}ms`);
            }
            get() {
                return { windowMs: this.windowMs };
            }
            /** 导线字段 windowMs（由 typert.ts 清单声明），客户端发送 { args: { windowMs } }。 */
            set(windowMs) {
                const next = clampWindow(Number(windowMs ?? this.windowMs));
                this.durable?.update({ windowMs: next });
                this.applyWindow(next);
                return { windowMs: this.windowMs };
            }
            applyWindow(next) {
                if (next === this.windowMs)
                    return;
                this.windowMs = next;
                this.ctx.logger.info(`[dsh-pref-kit] coalesce window = ${this.windowMs}ms`);
            }
            /** 设置持久层（宿主内部读写，不受远程暴露白名单限制）；watch 热生效。 */
            installSettings(ctx, config) {
                ctx.inject(['settings'], (sctx) => {
                    const scope = sctx.settings.register(SETTINGS_NS, Config, { base: config ?? {} });
                    this.durable = {
                        get: () => scope.get(),
                        update: (patch) => scope.update(patch),
                        watch: (cb) => scope.watch(cb),
                    };
                    const adopt = () => this.applyWindow(clampWindow(Number(scope.get().windowMs ?? WINDOW_DEFAULT_MS)));
                    adopt();
                    this.durable.watch(adopt);
                });
            }
            /** llm/stream 合并器（同 index 同类 delta 合并、窗口计时冲刷、窗口 0 严格透传）。 */
            installCoalescer(ctx) {
                const pctx = ctx;
                const liveTimers = new Set();
                const schedule = (fn, ms) => {
                    const dispose = pctx.setTimeout(() => {
                        liveTimers.delete(dispose);
                        fn();
                    }, ms);
                    liveTimers.add(dispose);
                    return dispose;
                };
                const cancel = (dispose) => {
                    if (dispose === null)
                        return;
                    liveTimers.delete(dispose);
                    try {
                        dispose();
                    }
                    catch {
                        // already fired — nothing to cancel
                    }
                };
                pctx.effect(() => () => {
                    for (const dispose of liveTimers) {
                        try {
                            dispose();
                        }
                        catch {
                            // already fired — nothing to cancel
                        }
                    }
                    liveTimers.clear();
                }, 'pref-kit: cancel held chunk timers');
                const coalesce = (upstream) => {
                    const queue = [];
                    let heldKind = null;
                    let heldText = null;
                    let heldHasIndex = false;
                    let heldIndex = 0;
                    let timer = null;
                    let wake = null;
                    let done = false;
                    let error = null;
                    const wakeUp = () => {
                        if (wake === null)
                            return;
                        const attempt = wake;
                        attempt();
                    };
                    const flushHeld = () => {
                        cancel(timer);
                        timer = null;
                        if (heldText !== null) {
                            const merged = {
                                type: heldKind === 'reasoning' ? 'reasoning-delta' : 'text-delta',
                                text: heldText,
                            };
                            if (heldHasIndex)
                                merged.index = heldIndex;
                            queue.push(merged);
                        }
                        heldKind = null;
                        heldText = null;
                        heldHasIndex = false;
                        wakeUp();
                    };
                    const pump = (async () => {
                        try {
                            for await (const chunk of upstream) {
                                // windowMs === 0 表示关闭合并：严格透传，不挂起任何 delta。
                                const mergeable = this.windowMs > 0 &&
                                    chunk !== null &&
                                    typeof chunk === 'object' &&
                                    (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta');
                                if (mergeable) {
                                    const kind = chunk.type === 'reasoning-delta' ? 'reasoning' : 'text';
                                    const hasIndex = chunk.index !== undefined && chunk.index !== null;
                                    const index = hasIndex ? chunk.index : 0;
                                    const piece = typeof chunk.text === 'string' ? chunk.text : '';
                                    // Consecutive deltas merge only within the same block index and kind.
                                    if (heldText !== null &&
                                        (heldKind !== kind || heldHasIndex !== hasIndex || (hasIndex && heldIndex !== index))) {
                                        flushHeld();
                                    }
                                    heldKind = kind;
                                    heldText = (heldText === null ? '' : heldText) + piece;
                                    heldHasIndex = hasIndex;
                                    heldIndex = index;
                                    if (timer === null) {
                                        timer = schedule(() => {
                                            timer = null;
                                            flushHeld();
                                        }, this.windowMs);
                                    }
                                    continue;
                                }
                                flushHeld();
                                queue.push(chunk);
                                wakeUp();
                            }
                        }
                        catch (caught) {
                            error = caught;
                        }
                        done = true;
                        flushHeld();
                        wakeUp();
                    })();
                    return {
                        [Symbol.asyncIterator]() {
                            return {
                                next: () => {
                                    if (error !== null)
                                        return Promise.reject(error);
                                    if (queue.length > 0) {
                                        return Promise.resolve({ value: queue.shift(), done: false });
                                    }
                                    if (done)
                                        return Promise.resolve({ value: undefined, done: true });
                                    return new Promise((resolve, reject) => {
                                        // 可重新武装的唤醒回调：每次状态推进（入队 / done / error）都会
                                        // 调用 attempt；能交付则结算（并把 wake 清空，避免陈旧回调在
                                        // 后续 wakeUp 中重复消费队列），否则重新挂回 wake 等待下一次推进。
                                        // 这保证空唤醒（flushHeld 在入队之前触发）不会消费掉挂起的
                                        // next() 而不结算——否则流的第一个 block-start 就会永久挂起。
                                        const attempt = () => {
                                            if (error !== null) {
                                                wake = null;
                                                reject(error);
                                                return;
                                            }
                                            if (queue.length > 0) {
                                                wake = null;
                                                resolve({ value: queue.shift(), done: false });
                                                return;
                                            }
                                            if (done) {
                                                wake = null;
                                                resolve({ value: undefined, done: true });
                                                return;
                                            }
                                            wake = attempt;
                                        };
                                        wake = attempt;
                                    });
                                },
                            };
                        },
                    };
                };
                pctx.on('llm/stream', (_options, next) => coalesce(next()));
            }
        },
        (() => {
            const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
            _get_decorators = [Remote('get')];
            _set_decorators = [Remote('set')];
            __esDecorate(_a, null, _get_decorators, { kind: "method", name: "get", static: false, private: false, access: { has: obj => "get" in obj, get: obj => obj.get }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(_a, null, _set_decorators, { kind: "method", name: "set", static: false, private: false, access: { has: obj => "set" in obj, get: obj => obj.set }, metadata: _metadata }, null, _instanceExtraInitializers);
            if (_metadata) Object.defineProperty(_a, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: _metadata });
        })(),
        _a.inject = ['timer'],
        _a;
})();
export default PrefKitPlugin;
