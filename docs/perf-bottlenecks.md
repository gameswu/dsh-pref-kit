# DSH 会话事件数据流瓶颈分析与处理报告

| 项 | 内容 |
|---|---|
| 对象 | `@deepseek-ai/dsh` 0.1.0-rc.6 |
| 处理 | `dsh-pref-kit`：`llm/stream` chunk 合并（已实现并运行） |

## 摘要

模型流式输出的每个 token 生成一个 `assistant/chunk` 事件，同时进入宿主日志内存、JSONL 磁盘与
浏览器会话状态，并逐条推送给每个客户端；事件量随 token 线性放大，多 agent 并发时各会话事件
汇入同一条连接，浏览器事件速率 = Σ token 速率。本工作在事件源头（`llm/stream` 瀑布）合并同类
delta，事件量显著下降（离线基准实测 54–70%，见[验证](#验证)），不改渲染、不改事件语义与线上协议。

## 问题定位

- 产生：`dsh-agent-loop` `step()` 对流中每个 chunk 执行 `session.append("assistant/chunk", …)`，每 token 一个事件；
- 驻留：`Session.log` 追加常驻；`dsh-session-persistence-jsonl` 逐条落盘；客户端 `Session.events` 窗口常驻并保留投影副本；
- 推送：`dsh-host-apiproxy` `events.mux` 对每个事件、每个已连接客户端逐条推送，无过滤无批量。

## 处理内容

1. Host 插件（`src/host/plugin.ts`，类形态 `PrefKitPlugin extends TypertRemoteService`）：
   在 `llm/stream` 瀑布包装模型流：
   - 合并 `text-delta` / `reasoning-delta`，仅限同一 block index、同一类型；
   - `tool-call-delta`、`usage`、`finish` 等立即透传，先冲刷挂起文本，保持顺序；
   - 窗口默认 30ms，0–200ms；唤醒回调可重新武装（修复流首 chunk 为 block-start 时
     永久挂起的死锁），窗口 0 严格透传。
2. 配置（Settings → Plugins 卡片，字段 windowMs）：
   - Host 侧注册 settings 命名空间 `dsh-pref-kit` 作持久层；组合行 config 是 base 层，
     UI 保存写入用户设置层并热生效，跨重启保留，无需重启；
   - 配置读写经 Remote `prefKit/get|set`：本包 `exports["./typert"]` 工件由 typert-loader
     自动注册进 typert 注册表，客户端卡片走标准 RPC 通道（与内置 Remote 同一网关）；
   - 卡片与内置插件卡片（PluginCard/ValueField）同构：折叠框架、暂存编辑 + 保存/放弃、
     统一设计令牌（--dsw-alias-*）与 locale 字典，不改渲染与原版样式。

## 兼容性

合并产物仍是合法 `StreamChunk`：`BlockAssembler` 按 index 累加文本、`session-stats` 取首个
token 时间与 `usage`、客户端 `updateChunk` 按 index 拼接，结果与不合并时一致；线上帧形状不变，仅帧数减少。

## 验证

### 离线基准

uv 隔离环境中对合并逻辑的忠实镜像做基线对比（合成 DeepSeek 风格流、固定种子、虚拟时钟，
不连接 DSH 进程；脚本见 `benchmark/benchmark.py`）：

| 场景 | 事件数（基线 → 合并） | 线上+日志字节（基线 → 合并） |
|---|---|---|
| 短回复（600 token + 推理 + 2 工具） | 810 → 375（−53.7%） | 0.2MB → 0.1MB（−49.9%） |
| 长回复（8000 token + 推理 + 4 工具） | 9674 → 3281（−66.1%） | 2.2MB → 0.8MB（−62.6%） |
| 6 个并发 agent（各 5000 token） | 35592 → 10847（−69.5%） | 8.1MB → 2.7MB（−66.0%） |

窗口灵敏度（100 条 delta、4ms 间隔）：窗口 0/30/100ms → 100/13/4 个事件，
首个 chunk 延迟 0/32/100ms（≈窗口大小）。

![fig1：合并器离线基准](figures/fig1-coalescer-baseline.png)

### 完整性校验

- `scripts/verify-session-log.js`：校验日志中 `tool/call` 参数与 `assistant/message` 内容块完整，统计最近一轮 chunk 事件数；
- UI：Settings → Plugins 的 `dsh-pref-kit` 卡片可改 windowMs（热生效、跨重启保留），窗口调 0 可关闭合并做对比；
- Remote：`POST /api/prefKit/get|set` 与内置 Remote 同一网关通道（typert 严格清单校验参数与返回值）；
- 日志：启动时输出 `[dsh-pref-kit] llm/stream coalescer active, window = …ms`，窗口变更时输出新值。

## 取舍

- 首个 token 延迟增加 ≤ 窗口大小（默认 ≤30ms）；
- 组合行 config 是设置 base；用户设置写入用户设置文档，跨重启保留。
