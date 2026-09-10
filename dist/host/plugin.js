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
 * dsh-pref-kit · Host 插件（类形态，官方约定）v0.5.0。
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
import z from '@deepseek-ai/schemastery';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { buildWantedRows } from '../shared/rows.js';
import { applyRowManagerToLoader, normalizeAndPersistRowManagerDisabledRows, normalizeRowManagerDisabledRows } from './row-manager.js';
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
});
// 0.1.2-alpha.2 起 dsh-settings 不再导出 settingsNamespace 助手：
// 命名空间按同一文法（^[a-z][a-z0-9-]*$）直接以字符串注册。
const SETTINGS_NS = 'dsh-pref-kit';
const WINDOW_MIN_MS = 0;
const WINDOW_MAX_MS = 200;
const WINDOW_DEFAULT_MS = 30;
// 行管理策略（ROW_ALLOWLIST / RETIRED_FORCE_ENABLED_ROWS / 归一化 /
// wanted 映射）由 ../shared/rows.ts 与客户端卡片共享，避免两端白名单漂移。
// 0.1.5-rc.1 审计：session-query-sqlite 的 schema 默认 openAt 是 startup，
// 但 base/web 组合把它设为 never；它仍是唯一的 ctx.sessionQuery provider，
// 不能被行管理器永久禁用，因此列入 RETIRED_FORCE_ENABLED_ROWS。
// Agent Teams 行（agent-team/tool-agent-team/ui-agent-team）及其前置行
// session-persistence-jsonl/session-projection 不在白名单、也不被托管，
// 行管理器不会触碰它们（禁用 session-persistence-jsonl 会破坏 Team 激活）。
const clampWindow = (value) => Math.min(WINDOW_MAX_MS, Math.max(WINDOW_MIN_MS, Math.round(value)));
let PrefKitPlugin = (() => {
    var _a;
    let _classSuper = TypertRemoteService;
    let _instanceExtraInitializers = [];
    let _get_decorators;
    let _set_decorators;
    let _setExperimental_decorators;
    return _a = class PrefKitPlugin extends _classSuper {
            constructor(ctx, config) {
                super(ctx, 'prefKit');
                this.windowMs = __runInitializers(this, _instanceExtraInitializers);
                this.rowStates = new Map();
                this.rowManagerQueue = Promise.resolve();
                this.windowMs = clampWindow(config?.windowMs ?? WINDOW_DEFAULT_MS);
                this.experimental = {
                    replaceTrajectoryView: config?.experimental?.replaceTrajectoryView ?? false,
                    chatContainment: config?.experimental?.chatContainment ?? false,
                    rowManager: {
                        enabled: config?.experimental?.rowManager?.enabled ?? false,
                        disabledRows: normalizeRowManagerDisabledRows(config?.experimental?.rowManager?.disabledRows ?? []).disabledRows,
                    },
                };
                this.installCoalescer(ctx);
                this.installSettings(ctx, config);
                void this.applyRowManager();
                ctx.logger.info(`[dsh-pref-kit] llm/stream coalescer active, window = ${this.windowMs}ms`);
            }
            get() {
                return { windowMs: this.windowMs, experimental: this.experimental };
            }
            /** 0.1.0 导线：只改 windowMs。 */
            set(windowMs) {
                const next = clampWindow(Number(windowMs ?? this.windowMs));
                if (next !== this.windowMs) {
                    this.windowMs = next;
                    this.persist();
                    this.ctx.logger.info(`[dsh-pref-kit] coalesce window = ${this.windowMs}ms`);
                }
                return this.get();
            }
            /** 写实验项；rowManager 的禁启用即时生效（组合层）。 */
            setExperimental(patch) {
                const rawDisabledRows = patch?.rowManager?.disabledRows ?? this.experimental.rowManager.disabledRows ?? [];
                const normalized = normalizeRowManagerDisabledRows(rawDisabledRows);
                const next = {
                    replaceTrajectoryView: patch?.replaceTrajectoryView ?? this.experimental.replaceTrajectoryView,
                    chatContainment: patch?.chatContainment ?? this.experimental.chatContainment,
                    rowManager: {
                        enabled: patch?.rowManager?.enabled ?? this.experimental.rowManager.enabled,
                        disabledRows: normalized.disabledRows,
                    },
                };
                this.experimental = next;
                this.persist();
                void this.applyRowManager();
                this.ctx.logger.info(`[dsh-pref-kit] experimental updated (rowManager=${next.rowManager.enabled})`);
                return this.get();
            }
            persist() {
                const durable = this.durable;
                if (durable === undefined)
                    return;
                void durable.update({ windowMs: this.windowMs, experimental: this.experimental }).catch((error) => {
                    this.ctx.logger.error(`[dsh-pref-kit] persist failed: ${String(error)}`);
                });
            }
            /** 设置持久层（宿主内部读写）；watch 热生效。 */
            installSettings(ctx, config) {
                ctx.inject(['settings'], (sctx) => {
                    // cordis 4.0.2 的 Context 类型不再带任意服务属性：显式 get。
                    const settings = sctx.get('settings');
                    // Schemastery 的 register base 类型要求嵌套对象全字段，运行时由 schema 填默认值。
                    const scope = settings.register(SETTINGS_NS, Config, { base: (config ?? {}) });
                    this.durable = {
                        get: () => scope.get(),
                        update: (patch) => scope.update(patch),
                        watch: (cb) => scope.watch(cb),
                    };
                    const adopt = () => {
                        const raw = scope.get();
                        const nextWindow = clampWindow(Number(raw.windowMs ?? WINDOW_DEFAULT_MS));
                        if (nextWindow !== this.windowMs) {
                            this.windowMs = nextWindow;
                            this.ctx.logger.info(`[dsh-pref-kit] coalesce window = ${this.windowMs}ms`);
                        }
                        const exp = raw.experimental;
                        if (exp !== undefined) {
                            let shouldPersist = false;
                            const disabledRows = normalizeAndPersistRowManagerDisabledRows(exp.rowManager?.disabledRows ?? [], () => {
                                shouldPersist = true;
                            });
                            this.experimental = {
                                replaceTrajectoryView: exp.replaceTrajectoryView ?? false,
                                chatContainment: exp.chatContainment ?? false,
                                rowManager: {
                                    enabled: exp.rowManager?.enabled ?? false,
                                    disabledRows,
                                },
                            };
                            void this.applyRowManager();
                            if (shouldPersist)
                                this.persist();
                        }
                    };
                    adopt();
                    this.durable.watch(adopt);
                });
            }
            /** E4 运行时行管理：按白名单 + 配置禁启用官方行（Entry.update + 树持久化）。 */
            applyRowManager() {
                const run = this.rowManagerQueue.then(() => this.applyRowManagerNow());
                this.rowManagerQueue = run.catch(() => { });
                return run;
            }
            async applyRowManagerNow() {
                const loader = this.ctx.get('loader');
                const rowManager = this.experimental.rowManager;
                const wanted = buildWantedRows(rowManager.enabled ? (rowManager.disabledRows ?? []) : []);
                await applyRowManagerToLoader(loader, wanted, this.rowStates, this.ctx.logger);
            }
            /** llm/stream 合并器（0.1.0 策略：窗口合并，0 = 严格透传）。 */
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
                                const mergeable = this.windowMs > 0 &&
                                    chunk !== null &&
                                    typeof chunk === 'object' &&
                                    (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta');
                                if (mergeable) {
                                    const kind = chunk.type === 'reasoning-delta' ? 'reasoning' : 'text';
                                    const hasIndex = chunk.index !== undefined && chunk.index !== null;
                                    const index = hasIndex ? chunk.index : 0;
                                    const piece = typeof chunk.text === 'string' ? chunk.text : '';
                                    if (heldText !== null && (heldKind !== kind || heldHasIndex !== hasIndex || (hasIndex && heldIndex !== index))) {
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
            _setExperimental_decorators = [Remote('setExperimental')];
            __esDecorate(_a, null, _get_decorators, { kind: "method", name: "get", static: false, private: false, access: { has: obj => "get" in obj, get: obj => obj.get }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(_a, null, _set_decorators, { kind: "method", name: "set", static: false, private: false, access: { has: obj => "set" in obj, get: obj => obj.set }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(_a, null, _setExperimental_decorators, { kind: "method", name: "setExperimental", static: false, private: false, access: { has: obj => "setExperimental" in obj, get: obj => obj.setExperimental }, metadata: _metadata }, null, _instanceExtraInitializers);
            if (_metadata) Object.defineProperty(_a, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: _metadata });
        })(),
        _a.inject = ['timer'],
        _a;
})();
export default PrefKitPlugin;
