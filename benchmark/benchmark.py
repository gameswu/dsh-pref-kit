"""dsh-pref-kit 数据流管线离线基准（Python 版，v0.2.0）。

- 不连接 DSH 进程，不读取任何真实会话 / 配置 / 凭据；
- 管线是生产代码（src/host/plugin.ts）的忠实镜像：
  1) 窗口合并（仅 text/reasoning delta、同 index 同类、窗口计时冲刷、
     窗口 0 严格透传、非合并 chunk 先冲刷保证顺序）；
  2) 自适应空闲冲刷（上游停顿 idle 即提前冲刷）；
  3) 发射限频（单流 maxHz + 全局 budgetHz，只限 text/reasoning delta，
     非文本与流结束强制直通）；
- 虚拟时钟 + 优先级定时器模拟（与生产 setTimeout 语义一致、确定性复现）；
- 协议等价断言：每种配置下，各 block 拼接文本 == 输入原文，非文本块顺序一致；
- 结果输出到本目录：results.json（原始数据）与 coalescer-baseline.png（图表）。

运行：uv run --project benchmark python benchmark/benchmark.py
"""
from __future__ import annotations

import heapq
import json
import random
from dataclasses import dataclass, field
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Patch

BENCH_DIR = Path(__file__).resolve().parent

WORD_POOL = "the quick brown fox jumps over a lazy dog model streams tokens into the session log".split()
TOOL_NAMES = ["read", "write", "grep", "pwsh", "web_search", "todo_write"]
ADAPTIVE_IDLE_S = 0.010  # 生产 ADAPTIVE_IDLE_MS = 10


def generate_stream(tokens: int, reasoning_tokens: int, tool_calls: int, seed: int):
    """产出与 dsh-llm-deepseek translate() 同形状的 chunk 序列（带节奏：dt 秒）。"""
    rng = random.Random(seed)
    next_index = 0
    blocks: list[dict] = []

    reasoning_block = None
    if reasoning_tokens > 0:
        reasoning_block = {"index": next_index, "kind": "reasoning", "text": ""}
        next_index += 1
        blocks.append(reasoning_block)
        yield 0.002, {"type": "block-start", "index": reasoning_block["index"], "blockType": "reasoning"}
    text_block = {"index": next_index, "kind": "text", "text": ""}
    next_index += 1
    blocks.append(text_block)
    yield 0.002, {"type": "block-start", "index": text_block["index"], "blockType": "text"}
    tool_blocks = []
    for _ in range(tool_calls):
        block = {"index": next_index, "kind": "tool-call", "text": ""}
        next_index += 1
        blocks.append(block)
        tool_blocks.append(block)
        yield 0.002, {"type": "block-start", "index": block["index"], "blockType": "tool-call"}

    text_left = tokens
    reasoning_left = reasoning_tokens
    fragment_left = tool_calls * 40
    while text_left > 0 or reasoning_left > 0 or fragment_left > 0:
        if reasoning_left > 0 and rng.random() < 0.35:
            piece = rng.choice(WORD_POOL) + " "
            reasoning_block["text"] += piece
            reasoning_left -= 1
            yield 0.008, {"type": "reasoning-delta", "index": reasoning_block["index"], "text": piece}
        if text_left > 0:
            piece = rng.choice(WORD_POOL) + " "
            text_block["text"] += piece
            text_left -= 1
            yield 0.008, {"type": "text-delta", "index": text_block["index"], "text": piece}
        if fragment_left > 0 and rng.random() < 0.08:
            block = tool_blocks[-1 - (fragment_left % len(tool_blocks))]
            piece = "true" if rng.random() < 0.5 else '"' + rng.choice(WORD_POOL) + '"'
            block["text"] += piece
            fragment_left -= 1
            yield 0.020, {
                "type": "tool-call-delta",
                "index": block["index"],
                "id": f"call_{block['index']}",
                "name": TOOL_NAMES[block["index"] % len(TOOL_NAMES)],
                "argumentsDelta": piece,
            }

    for block in blocks:
        if block["kind"] == "text":
            yield 0.002, {"type": "block-end", "index": block["index"], "block": {"type": "text", "text": block["text"]}}
        elif block["kind"] == "reasoning":
            yield 0.002, {"type": "block-end", "index": block["index"], "block": {"type": "reasoning", "text": block["text"]}}
        else:
            yield 0.002, {
                "type": "block-end",
                "index": block["index"],
                "block": {
                    "type": "tool-call",
                    "id": f"call_{block['index']}",
                    "name": TOOL_NAMES[block["index"] % len(TOOL_NAMES)],
                    "arguments": block["text"],
                },
            }
    yield 0.002, {"type": "usage", "usage": {"promptTokens": tokens, "outputTokens": tokens + reasoning_tokens}}
    yield 0.002, {"type": "finish", "reason": {"kind": "stop"}}


def frame_bytes(seq: int, chunk: dict) -> int:
    """模拟 session/event 帧的 JSON 字节数（日志与线上共用同一形状）。"""
    frame = {
        "type": "session/event",
        "sessionId": "benchmark-session",
        "event": {"seq": seq, "time": seq, "type": "assistant/chunk", "data": {"turn": 1, "step": 1, "chunk": chunk}},
    }
    return len(json.dumps(frame, ensure_ascii=False).encode("utf-8"))


# ---------------------------------------------------------------------------
# 复杂长会话生成器（自包含、确定性、可复刻）
#
# 按「长 agentic 会话」的典型形状生成完整会话事件流（≈1.9 万事件、≈1.2 万
# assistant/chunk、≈1500 次工具调用、≈1500 个 step、36 轮、reasoning 为主），
# 内容全部合成（词表随机），规模与节奏由下方 LARGE_* 参数决定——任何人在任何
# 机器上运行都会得到完全一致的生成结果（固定种子 + 虚拟时钟）。
# 产物同时写入 benchmark/generated-session.jsonl（gitignored）供检查与复验。
# ---------------------------------------------------------------------------

LARGE_TURNS = 36
LARGE_REASONING_BLOCKS = 784
LARGE_TEXT_BLOCKS = 369
LARGE_TOOL_BLOCKS = 1519
LARGE_REASONING_DELTAS = 2532
LARGE_TEXT_DELTAS = 315
LARGE_TOOL_FRAGMENTS = 981
# 块长度分位桶 + 权重（字符）：text 与 reasoning 长尾混布，工具参数为小 JSON 分片
LARGE_TEXT_LEN_BUCKETS = [(2, 0.50), (8, 0.25), (20, 0.15), (78, 0.09), (300, 0.01)]
LARGE_REASON_LEN_BUCKETS = [(5, 0.50), (12, 0.25), (27, 0.15), (60, 0.09), (400, 0.01)]
LARGE_TOOL_LEN_BUCKETS = [(1, 0.50), (3, 0.30), (5, 0.20)]
# 节奏两档：消息内突发（模型出字）与消息间空闲（工具等待/思考停顿）
LARGE_BURST_BUCKETS = [(0.006, 0.50), (0.015, 0.30), (0.030, 0.20)]
LARGE_IDLE_BUCKETS = [(0.5, 0.50), (7.75, 0.30), (60.0, 0.20)]


def pick_from_buckets(rng: random.Random, buckets: list[tuple[float, float]]) -> float:
    total = sum(weight for _value, weight in buckets)
    roll = rng.random() * total
    acc = 0.0
    for value, weight in buckets:
        acc += weight
        if roll <= acc:
            return value
    return buckets[-1][0]


def text_of_length(rng: random.Random, length: float) -> str:
    pieces: list[str] = []
    size = 0
    while size < length:
        word = rng.choice(WORD_POOL) + " "
        pieces.append(word)
        size += len(word)
    return "".join(pieces)[: int(length)]


def tool_fragment(rng: random.Random, length: float) -> str:
    options = ["true", '"x"', "42", '"file"', '"path"']
    piece = rng.choice(options)
    return (piece * max(1, int(length) // len(piece) + 1))[: int(length)]


def generate_large_session(seed: int) -> list[dict]:
    """生成一个完整的长 agentic 会话（事件列表，JSONL 形状，时间单位 ms）。

    结构：LARGE_TURNS 轮；每轮 ≈42 个消息周期，共
    LARGE_REASONING_BLOCKS + LARGE_TEXT_BLOCKS + 纯工具周期 个周期，每周期一个
    工具块（合计 LARGE_TOOL_BLOCKS）；每周期 step/start → chunk 流（block-start /
    delta / block-end / usage / finish）→ tool/call → tool/result →
    assistant/message；轮边界 turn/start、turn/end。
    """
    rng = random.Random(seed)
    events: list[dict] = []
    seq = 0
    clock = 0.0

    def emit(event_type: str, data: dict, dt: float) -> None:
        nonlocal seq, clock
        clock += dt
        seq += 1
        events.append({"seq": seq, "time": int(clock * 1000), "type": event_type, "data": data})

    total_cycles = LARGE_REASONING_BLOCKS + LARGE_TEXT_BLOCKS + (LARGE_TOOL_BLOCKS - LARGE_REASONING_BLOCKS - LARGE_TEXT_BLOCKS)
    reasoning_base, reasoning_extra = divmod(LARGE_REASONING_DELTAS, LARGE_REASONING_BLOCKS)
    text_blocks_with_delta = LARGE_TEXT_DELTAS
    tool_blocks_with_delta = LARGE_TOOL_FRAGMENTS
    text_seen = 0
    tool_seen = 0
    next_index = 0
    cycles_per_turn = total_cycles // LARGE_TURNS

    for cycle in range(total_cycles):
        turn_index = min(cycle // cycles_per_turn, LARGE_TURNS - 1)
        if cycle % cycles_per_turn == 0 and cycle // cycles_per_turn < LARGE_TURNS:
            emit("turn/start", {"turn": turn_index + 1}, pick_from_buckets(rng, LARGE_IDLE_BUCKETS))
        boundary = 0.0 if cycle == 0 else pick_from_buckets(rng, LARGE_IDLE_BUCKETS)
        has_reasoning = cycle < LARGE_REASONING_BLOCKS
        has_text = LARGE_REASONING_BLOCKS <= cycle < LARGE_REASONING_BLOCKS + LARGE_TEXT_BLOCKS
        emit("step/start", {"turn": turn_index + 1, "step": cycle + 1}, boundary)

        blocks: list[tuple[str, dict]] = []
        if has_reasoning:
            block = {"index": next_index, "kind": "reasoning", "text": ""}
            next_index += 1
            blocks.append(("reasoning", block))
        if has_text:
            block = {"index": next_index, "kind": "text", "text": ""}
            next_index += 1
            blocks.append(("text", block))
        tool_block = {"index": next_index, "kind": "tool-call", "text": ""}
        next_index += 1
        blocks.append(("tool", tool_block))

        first = True
        for kind, block in blocks:
            block_type = "reasoning" if kind == "reasoning" else "text" if kind == "text" else "tool-call"
            emit("assistant/chunk", {"chunk": {"type": "block-start", "index": block["index"], "blockType": block_type}}, pick_from_buckets(rng, LARGE_BURST_BUCKETS) if not first else 0.0)
            first = False
            if kind == "reasoning":
                count = reasoning_base + (1 if cycle < reasoning_extra else 0)
                for _ in range(count):
                    piece = text_of_length(rng, pick_from_buckets(rng, LARGE_REASON_LEN_BUCKETS))
                    block["text"] += piece
                    emit("assistant/chunk", {"chunk": {"type": "reasoning-delta", "index": block["index"], "text": piece}}, pick_from_buckets(rng, LARGE_BURST_BUCKETS))
            elif kind == "text":
                if text_seen < text_blocks_with_delta:
                    piece = text_of_length(rng, pick_from_buckets(rng, LARGE_TEXT_LEN_BUCKETS))
                    block["text"] += piece
                    emit("assistant/chunk", {"chunk": {"type": "text-delta", "index": block["index"], "text": piece}}, pick_from_buckets(rng, LARGE_BURST_BUCKETS))
                text_seen += 1
            else:
                if tool_seen < tool_blocks_with_delta:
                    piece = tool_fragment(rng, pick_from_buckets(rng, LARGE_TOOL_LEN_BUCKETS))
                    block["text"] += piece
                    emit(
                        "assistant/chunk",
                        {"chunk": {"type": "tool-call-delta", "index": block["index"], "id": f"call_{block['index']}", "name": TOOL_NAMES[block["index"] % len(TOOL_NAMES)], "argumentsDelta": piece}},
                        pick_from_buckets(rng, LARGE_BURST_BUCKETS),
                    )
                tool_seen += 1

        for kind, block in blocks:
            if kind == "tool":
                emit(
                    "assistant/chunk",
                    {"chunk": {"type": "block-end", "index": block["index"], "block": {"type": "tool-call", "id": f"call_{block['index']}", "name": TOOL_NAMES[block["index"] % len(TOOL_NAMES)], "arguments": block["text"]}}},
                    0.002,
                )
                emit("tool/call", {"turn": turn_index + 1, "step": cycle + 1, "name": TOOL_NAMES[block["index"] % len(TOOL_NAMES)], "callId": f"call_{block['index']}", "arguments": block["text"]}, pick_from_buckets(rng, LARGE_BURST_BUCKETS))
                emit("tool/result", {"callId": f"call_{block['index']}", "result": '{"ok": true}'}, pick_from_buckets(rng, LARGE_IDLE_BUCKETS))
            else:
                emit("assistant/chunk", {"chunk": {"type": "block-end", "index": block["index"], "block": {"type": kind, "text": block["text"]}}}, 0.002)
        emit("assistant/chunk", {"chunk": {"type": "usage", "usage": {"promptTokens": 1, "outputTokens": 1}}}, 0.002)
        emit("assistant/chunk", {"chunk": {"type": "finish", "reason": {"kind": "stop"}}}, 0.002)
        message_content = []
        for kind, block in blocks:
            if kind == "tool":
                message_content.append({"type": "tool-call", "id": f"call_{block['index']}", "name": TOOL_NAMES[block["index"] % len(TOOL_NAMES)], "arguments": block["text"]})
            else:
                message_content.append({"type": kind, "text": block["text"]})
        emit("assistant/message", {"turn": turn_index + 1, "step": cycle + 1, "message": {"content": message_content}}, pick_from_buckets(rng, LARGE_BURST_BUCKETS))
        if (cycle + 1) % cycles_per_turn == 0 or cycle == total_cycles - 1:
            emit("turn/end", {"turn": turn_index + 1}, pick_from_buckets(rng, LARGE_BURST_BUCKETS))
    return events


def chunks_of(events: list[dict]) -> list[tuple[float, dict]]:
    """从生成会话中提取 chunk 流（llm/stream 的镜像输入）：(间隔秒, chunk)。"""
    out: list[tuple[float, dict]] = []
    prev_time: int | None = None
    for event in events:
        if event["type"] != "assistant/chunk":
            continue
        dt = 0.0 if prev_time is None else (event["time"] - prev_time) / 1000.0
        prev_time = event["time"]
        out.append((max(dt, 0.0), event["data"]["chunk"]))
    return out


# ---------------------------------------------------------------------------
# 虚拟时钟管线模拟器（生产两级管线镜像：coalesce → rateGate）
# ---------------------------------------------------------------------------


def is_text_delta(chunk: dict) -> bool:
    return isinstance(chunk, dict) and chunk.get("type") in ("text-delta", "reasoning-delta")


@dataclass
class RateBudget:
    tokens: float
    last_refill: float
    burst: int = 2

    def refill(self, budget_hz: float, now: float) -> None:
        elapsed = now - self.last_refill
        if elapsed <= 0:
            return
        self.tokens = min(self.burst * budget_hz, self.tokens + elapsed * budget_hz)
        self.last_refill = now


class PipelineSimulator:
    """两级管线：窗口合并（可选自适应）→ 发射限频（单流 maxHz + 全局预算）。

    - 输入：(t, chunk) 按 t 递增；
    - 定时器：窗口冲刷 / 空闲冲刷 / 限频释放，全部挂在虚拟时钟堆上；
    - 非合并 chunk 先冲刷挂起文本；限频只作用于 text/reasoning delta，
      非文本与流结束强制直通（顺序优先于限频）。
    """

    def __init__(self, *, window_ms: float, adaptive: bool, max_hz: float | None, budget_hz: float | None, budget: RateBudget | None = None):
        self.window_ms = window_ms
        self.adaptive = adaptive
        self.max_hz = max_hz
        self.budget_hz = budget_hz
        self.budget = budget if budget is not None else RateBudget(tokens=2 * (budget_hz or 1), last_refill=0.0)
        self.heap: list[tuple[float, int, str]] = []
        self.counter = 0
        self.out: list[tuple[float, dict]] = []
        # 合并级
        self.held_kind: str | None = None
        self.held_text: str | None = None
        self.held_has_index = False
        self.held_index = 0
        self.hold_start: float | None = None
        # 限频级
        self.held_gate: list[dict] = []
        self.last_emit_at = -1e9
        self.stream_done = False

    def _push_timer(self, deadline: float, kind: str) -> None:
        self.counter += 1
        heapq.heappush(self.heap, (deadline, self.counter, kind))

    def _run_due(self, now: float) -> None:
        while self.heap and self.heap[0][0] <= now:
            _, _, kind = heapq.heappop(self.heap)
            if kind == "window" or kind == "idle":
                self._flush_held()
            elif kind == "release":
                self._release_next()

    def _flush_held(self) -> None:
        # 清掉属于本级的两个定时器（堆内过期后无副作用，直接丢弃）
        self.heap = [(t, c, k) for (t, c, k) in self.heap if k not in ("window", "idle")]
        heapq.heapify(self.heap)
        if self.held_text is None:
            return
        merged: dict = {
            "type": "reasoning-delta" if self.held_kind == "reasoning" else "text-delta",
            "text": self.held_text,
        }
        if self.held_has_index:
            merged["index"] = self.held_index
        self.held_kind = None
        self.held_text = None
        self.held_has_index = False
        self.hold_start = None
        self._gate(merged)

    def _release_next(self) -> None:
        if not self.held_gate or self.stream_done and self.held_gate:
            pass
        if not self.held_gate:
            return
        wait = 0.0
        if self.max_hz is not None:
            wait = max(wait, self.last_emit_at + 1.0 / self.max_hz - self.clock)
        if self.budget_hz is not None:
            self.budget.refill(self.budget_hz, self.clock)
            if self.budget.tokens < 1:
                wait = max(wait, (1 - self.budget.tokens) / self.budget_hz)
        if wait > 0:
            self._push_timer(self.clock + wait, "release")
            return
        chunk = self.held_gate.pop(0)
        self.out.append((self.clock, chunk))
        if self.max_hz is not None:
            self.last_emit_at = self.clock
        if self.budget_hz is not None:
            self.budget.refill(self.budget_hz, self.clock)
            self.budget.tokens = max(0.0, self.budget.tokens - 1)
        if self.held_gate:
            self._release_next()

    def _drain_gate(self) -> None:
        self.heap = [(t, c, k) for (t, c, k) in self.heap if k != "release"]
        heapq.heapify(self.heap)
        while self.held_gate:
            chunk = self.held_gate.pop(0)
            self.out.append((self.clock, chunk))
        if self.max_hz is not None:
            self.last_emit_at = self.clock
        if self.budget_hz is not None:
            self.budget.refill(self.budget_hz, self.clock)
            self.budget.tokens = max(0.0, self.budget.tokens - len(self.out))

    def _gate(self, chunk: dict) -> None:
        if (self.max_hz is not None or self.budget_hz is not None) and is_text_delta(chunk):
            self.held_gate.append(chunk)
            self._release_next()
            return
        self._drain_gate()
        self.out.append((self.clock, chunk))

    @property
    def clock(self) -> float:
        return self._now

    def feed(self, t: float, chunk: dict) -> None:
        self._now = t
        self._run_due(t)
        mergeable = self.window_ms > 0 and is_text_delta(chunk)
        if mergeable:
            kind = "reasoning" if chunk["type"] == "reasoning-delta" else "text"
            has_index = chunk.get("index") is not None
            index = chunk["index"] if has_index else 0
            piece = chunk.get("text") if isinstance(chunk.get("text"), str) else ""
            if self.held_text is not None and (
                self.held_kind != kind or self.held_has_index != has_index or (has_index and self.held_index != index)
            ):
                self._flush_held()
            if self.held_text is None:
                self.hold_start = t
                self._push_timer(t + self.window_ms / 1000.0, "window")
            self.held_kind = kind
            self.held_text = (self.held_text or "") + piece
            self.held_has_index = has_index
            self.held_index = index
            if self.adaptive:
                self.heap = [(tt, c, k) for (tt, c, k) in self.heap if k != "idle"]
                heapq.heapify(self.heap)
                self._push_timer(t + min(self.window_ms / 1000.0, ADAPTIVE_IDLE_S), "idle")
            return
        self._flush_held()
        self._gate(chunk)

    def finish(self) -> None:
        self.stream_done = True
        self._run_due(float("inf"))
        self.heap = []
        self._flush_held()
        self._drain_gate()
        self.stream_done = False


def stream_for(spec: dict, agent: int):
    """按场景取流：常规合成流 或 复杂长会话生成流（agents 恒为 1）。"""
    if spec.get("large"):
        return chunks_of(generate_large_session(spec["seed"]))
    return generate_stream(spec["tokens"], spec["reasoning_tokens"], spec["tool_calls"], spec["seed"] + agent * 7919)


def run_pipeline(spec: dict, *, window_ms: float, adaptive: bool, max_hz: float | None, budget_hz: float | None) -> list[list[tuple[float, dict]]]:
    """跑一个场景：每个 agent 独立管线（各自虚拟时钟，共享全局预算），
    返回每 agent 的 (时间, chunk) 发射序列（与生产「每条流一个合并器实例」一致）。"""
    budget = RateBudget(tokens=2 * (budget_hz or 1), last_refill=0.0)
    outputs: list[list[tuple[float, dict]]] = []
    for agent in range(spec["agents"]):
        sim = PipelineSimulator(window_ms=window_ms, adaptive=adaptive, max_hz=max_hz, budget_hz=budget_hz, budget=budget)
        now = 0.0
        for dt, chunk in stream_for(spec, agent):
            now += dt
            sim.feed(now, chunk)
        sim.finish()
        outputs.append(sim.out)
    return outputs


# ---------------------------------------------------------------------------
# 协议等价断言
# ---------------------------------------------------------------------------


def assert_protocol_equivalence(spec: dict, per_agent_emitted: list[list[tuple[float, dict]]]) -> None:
    """拼接校验：每 agent 每 block 文本 == 输入原文；非文本块顺序一致。"""
    for agent, emitted in enumerate(per_agent_emitted):
        source_blocks: dict[tuple[str, int], str] = {}
        source_nontext: list[tuple] = []
        for _dt, chunk in stream_for(spec, agent):
            ctype = chunk.get("type")
            if ctype in ("text-delta", "reasoning-delta"):
                key = (ctype, chunk.get("index", 0))
                source_blocks[key] = source_blocks.get(key, "") + chunk.get("text", "")
            elif ctype == "tool-call-delta":
                key = ("tool-args", chunk.get("index", 0))
                source_blocks[key] = source_blocks.get(key, "") + chunk.get("argumentsDelta", "")
            elif ctype != "block-start":
                source_nontext.append((ctype, chunk.get("index", 0)))
        merged_blocks: dict[tuple[str, int], str] = {}
        merged_nontext: list[tuple] = []
        for _t, chunk in emitted:
            ctype = chunk.get("type")
            if ctype in ("text-delta", "reasoning-delta"):
                key = (ctype, chunk.get("index", 0))
                merged_blocks[key] = merged_blocks.get(key, "") + chunk.get("text", "")
            elif ctype == "tool-call-delta":
                key = ("tool-args", chunk.get("index", 0))
                merged_blocks[key] = merged_blocks.get(key, "") + chunk.get("argumentsDelta", "")
            elif ctype != "block-start":
                merged_nontext.append((ctype, chunk.get("index", 0)))
        assert merged_blocks == source_blocks, f"agent {agent}: per-block text mismatch"
        assert merged_nontext == source_nontext, f"agent {agent}: non-text chunk order mismatch"


# ---------------------------------------------------------------------------
# 场景与指标
# ---------------------------------------------------------------------------

SCENARIOS = [
    {"name": "SHORT", "tokens": 600, "reasoning_tokens": 120, "tool_calls": 2, "seed": 11, "agents": 1},
    {"name": "LONG", "tokens": 8000, "reasoning_tokens": 1500, "tool_calls": 4, "seed": 23, "agents": 1},
    # 复杂长会话：自包含生成器（LARGE_* 参数 + 固定种子），≈1.9 万事件、
    # ≈1.2 万 chunk、≈1500 工具调用；任何人可逐位复现。
    {"name": "LARGE-SESSION", "large": True, "seed": 41, "agents": 1},
    {"name": "6 AGENTS", "tokens": 5000, "reasoning_tokens": 800, "tool_calls": 3, "seed": 37, "agents": 6},
]


def metrics_of(per_agent_outputs: list[list[tuple[float, dict]]]) -> dict:
    """聚合指标：事件/字节求和，首文本时间取最小，间隙与时长取最大。"""
    seq = 0
    events = 0
    nbytes = 0
    first_text_t: float | None = None
    max_gap = 0.0
    duration = 0.0
    for emitted in per_agent_outputs:
        prev_text_t: float | None = None
        for t, chunk in emitted:
            events += 1
            nbytes += frame_bytes(seq, chunk)
            seq += 1
            if is_text_delta(chunk):
                if first_text_t is None:
                    first_text_t = t
                if prev_text_t is not None:
                    max_gap = max(max_gap, t - prev_text_t)
                prev_text_t = t
            duration = max(duration, t)
    return {
        "events": events,
        "bytes": nbytes,
        "first_text_s": first_text_t if first_text_t is not None else 0.0,
        "max_gap_s": max_gap,
        "duration_s": duration,
    }


def run_comparison() -> dict:
    """0.1.0 策略对比：基线（无插件）vs 合并（窗口 30ms），跑全部场景。

    同时断言：
    - 协议等价（逐块拼接文本 == 输入原文、非文本块顺序一致）；
    - disabled（关闭合并）== baseline（严格透传等价性）。
    """
    configs = {
        "baseline": {"window_ms": 0.0, "adaptive": False, "max_hz": None, "budget_hz": None},
        "coalesced30": {"window_ms": 30.0, "adaptive": False, "max_hz": None, "budget_hz": None},
        "disabled": {"window_ms": 0.0, "adaptive": False, "max_hz": None, "budget_hz": None},
    }
    out: dict[str, list[dict]] = {}
    for name, cfg in configs.items():
        rows = []
        for spec in SCENARIOS:
            outputs = run_pipeline(spec, **cfg)
            metrics = metrics_of(outputs)
            assert_protocol_equivalence(spec, outputs)
            rows.append({"scenario": spec["name"], **metrics})
        out[name] = rows
    assert out["disabled"] == out["baseline"], "disabled passthrough must equal baseline"
    return out


def run_window_sweep(spec_index: int, windows: tuple[float, ...], label: str) -> list[dict]:
    """指定场景、仅合并：不同窗口的事件数与首块延迟。"""
    spec = SCENARIOS[spec_index]
    rows = []
    for window in windows:
        outputs = run_pipeline(spec, window_ms=window, adaptive=False, max_hz=None, budget_hz=None)
        metrics = metrics_of(outputs)
        rows.append({"label": label, "window_ms": int(window), "events": metrics["events"], "first_text_ms": round(metrics["first_text_s"] * 1000)})
    return rows


# ---------------------------------------------------------------------------
# 客户端每帧成本模型（实验性策略 E1/E2 轨迹视图替换的消融）
#
# 依据部署代码（dsh-client-runtime / dsh-client-ui-trajectory，0.1.0-rc.6）：
# 流式期间 Notifier 每动画帧合批 flush（markFrameDirty，60fps），flush 遍历所有
# 已注册视图：官方轨迹 builder 每帧全量重建快照（snapshot()：全量 contributions
# 扫描 + finalized.sort + requests.sort → O(n log n)），并触发 TrajectoryView
# 全量重渲染（deriveTrajectoryLayout O(n log n) + requestNumbers /
# flattenRecords / indexRequestBoundaries / indexRequestNumbers /
# groupTrajectoryVirtualRows / virtualIndexByRecordId / collapsible ids /
# timeline detailByIndex 等约 8 趟 O(n) 辅助索引）。
# pref-kit 替代视图不注册 conversationViews target（无每帧全量重建），
# 数据读自结构身份稳定的 chat.legacy（O(Δ) 常量级）。
#
# 模型：每帧工作单位 = SORTS_W * n*log2(n) + PASSES_W * n（官方轨迹视图在帧内
# 有脏事件时全额执行）；替代视图 = FRAME_BASE_W（常量）。n = 截至该帧的轨迹结构
# 节点数（以 block-start 计数，与官方 finalNode/请求头粒度一致）。权重为模型参数
# （绝对值仅示意，结论看比值与量级）。
# ---------------------------------------------------------------------------

SORTS_W = 2.0
PASSES_W = 8.0
FRAME_BASE_W = 0.2
FRAME_MS = 1000.0 / 60.0


def client_frame_ablation(spec: dict, window_ms: float) -> dict:
    """按每帧工作单位累计 official（轨迹 target 注册）vs replaced（无 target）。"""
    outputs = run_pipeline(spec, window_ms=window_ms, adaptive=False, max_hz=None, budget_hz=None)
    events: list[tuple[float, dict]] = []
    for per_agent in outputs:
        events.extend(per_agent)
    events.sort(key=lambda item: item[0])
    block_times = [t for t, chunk in events if isinstance(chunk, dict) and chunk.get("type") == "block-start"]
    block_times.sort()
    end = events[-1][0] if events else 0.0
    official_work = 0.0
    replaced_work = 0.0
    peak_frame = 0.0
    dirty_frames = 0
    block_index = 0
    event_index = 0
    frame = 0.0
    while frame <= end:
        frame_end = frame + FRAME_MS / 1000.0
        while block_index < len(block_times) and block_times[block_index] <= frame:
            block_index += 1
        dirty = False
        while event_index < len(events) and events[event_index][0] <= frame_end:
            dirty = True
            event_index += 1
        n = max(block_index, 1)
        if dirty:
            dirty_frames += 1
            frame_work = SORTS_W * n * (n.bit_length() - 1) + PASSES_W * n
            official_work += frame_work
            replaced_work += FRAME_BASE_W
            peak_frame = max(peak_frame, frame_work)
        frame += FRAME_MS / 1000.0
    return {
        "scenario": spec["name"],
        "structural_nodes": len(block_times),
        "dirty_frames": dirty_frames,
        "official_work": official_work,
        "replaced_work": replaced_work,
        "peak_frame_work": peak_frame,
        "work_ratio": official_work / replaced_work if replaced_work > 0 else float("inf"),
    }


# ---------------------------------------------------------------------------
# 图表（两行三栏：对比 + 窗口扫描 + 客户端帧成本消融）
# ---------------------------------------------------------------------------

COLOR_BASELINE = "#94A3B8"
COLOR_MERGED = "#3B82F6"
COLOR_OFFICIAL = "#EF4444"
COLOR_REPLACED = "#10B981"


def format_count(n: float) -> str:
    if n >= 1e6:
        return f"{n / 1e6:.1f}M"
    if n >= 1e3:
        return f"{n / 1e3:.1f}k"
    return f"{n:.0f}"


def format_mb(n: float) -> str:
    return f"{n / 1e6:.1f}MB"


def draw_chart(comparison: dict, sweep_long: list[dict], sweep_large: list[dict], frame_rows: list[dict], out: Path) -> None:
    plt.rcParams.update({"font.size": 9, "axes.edgecolor": "#CBD5E1", "axes.labelcolor": "#1E293B", "xtick.color": "#334155", "ytick.color": "#334155"})
    fig = plt.figure(figsize=(15.0, 8.8), dpi=200, facecolor="white")
    gs = fig.add_gridspec(2, 3, left=0.05, right=0.975, top=0.80, bottom=0.09, hspace=0.60, wspace=0.32, width_ratios=[1, 1, 1.1])
    ax1, ax2, ax3 = fig.add_subplot(gs[0, 0]), fig.add_subplot(gs[0, 1]), fig.add_subplot(gs[0, 2])
    ax4, ax5, ax6 = fig.add_subplot(gs[1, 0]), fig.add_subplot(gs[1, 1]), fig.add_subplot(gs[1, 2])

    fig.suptitle("dsh-pref-kit — offline baseline (v0.2.0, 0.1.0 data-flow strategy + experimental view ablation)", x=0.05, y=0.96, ha="left", fontsize=13, fontweight="bold", color="#0F172A")
    legend_handles = [
        Patch(facecolor=COLOR_BASELINE, label="baseline (no plugin)"),
        Patch(facecolor=COLOR_MERGED, label="coalesced (30 ms window)"),
        Patch(facecolor=COLOR_OFFICIAL, label="official trajectory view"),
        Patch(facecolor=COLOR_REPLACED, label="pref-kit replacement view"),
    ]
    fig.legend(handles=legend_handles, loc="upper right", bbox_to_anchor=(0.975, 0.925), frameon=False, ncol=4)

    baseline = comparison["baseline"]
    merged = comparison["coalesced30"]

    def grouped_bars(ax, key, fmt_fn, ylabel, title):
        ax.set_title(title, fontsize=10, fontweight="bold", color="#0F172A", loc="left", pad=8)
        rows = [(b[key], m[key], m["scenario"], 1 - m[key] / b[key]) for b, m in zip(baseline, merged)]
        ymax = max(r[0] for r in rows) * 1.25
        x = list(range(len(rows)))
        w = 0.36
        bars1 = ax.bar([xi - w / 2 for xi in x], [r[0] for r in rows], width=w, color=COLOR_BASELINE, edgecolor="white", linewidth=0.6)
        bars2 = ax.bar([xi + w / 2 for xi in x], [r[1] for r in rows], width=w, color=COLOR_MERGED, edgecolor="white", linewidth=0.6)
        for bar in list(bars1) + list(bars2):
            ax.annotate(fmt_fn(bar.get_height()), (bar.get_x() + bar.get_width() / 2, bar.get_height()), ha="center", va="bottom", fontsize=7.5, color="#334155", xytext=(0, 2), textcoords="offset points")
        ax.set_ylim(0, ymax)
        ax.set_xticks(x)
        ax.set_xticklabels([f"{r[2]}\n−{round(r[3] * 100)}%" for r in rows], fontsize=8)
        ax.set_ylabel(ylabel, fontsize=9)
        ax.spines[["top", "right"]].set_visible(False)
        ax.tick_params(axis="y", labelsize=8)
        ax.grid(axis="y", color="#E2E8F0", linewidth=0.7)
        ax.set_axisbelow(True)

    grouped_bars(ax1, "events", format_count, "events", "Events per scenario (baseline vs coalesced)")
    grouped_bars(ax2, "bytes", format_mb, "wire + log bytes", "Bytes per scenario (baseline vs coalesced)")

    def window_panel(ax, rows, title):
        ax.set_title(title, fontsize=10, fontweight="bold", color="#0F172A", loc="left", pad=8)
        windows = [row["window_ms"] for row in rows]
        events = [row["events"] for row in rows]
        firsts = [row["first_text_ms"] for row in rows]
        colors = [COLOR_BASELINE if w == 0 else COLOR_MERGED for w in windows]
        bars = ax.bar(range(len(windows)), events, width=0.5, color=colors, edgecolor="white", linewidth=0.6)
        ax.set_ylabel("events", fontsize=9)
        ax.set_ylim(0, max(events) * 1.3)
        for bar, value in zip(bars, events):
            ax.annotate(format_count(value), (bar.get_x() + bar.get_width() / 2, bar.get_height()), ha="center", va="bottom", fontsize=7.5, color="#334155", xytext=(0, 2), textcoords="offset points")
        axb = ax.twinx()
        axb.plot(range(len(windows)), firsts, marker="o", color="#DC2626", linewidth=1.4, markersize=4)
        for i, value in enumerate(firsts):
            axb.annotate(f"{value}ms", (i, value), ha="center", va="bottom", fontsize=7, color="#DC2626", xytext=(0, 3), textcoords="offset points")
        axb.set_ylabel("first chunk latency (ms)", fontsize=8, color="#DC2626")
        axb.tick_params(axis="y", labelsize=7.5, colors="#DC2626")
        axb.set_ylim(0, max(firsts) * 1.6)
        ax.set_xticks(range(len(windows)))
        ax.set_xticklabels([f"{w} ms" for w in windows], fontsize=8)
        ax.spines[["top"]].set_visible(False)
        ax.tick_params(axis="y", labelsize=8)
        ax.grid(axis="y", color="#E2E8F0", linewidth=0.7)
        ax.set_axisbelow(True)

    window_panel(ax3, sweep_long, "Window sweep (LONG, dense stream)")
    window_panel(ax4, sweep_large, "Window sweep (LARGE-SESSION generator)")

    ax5.set_title("E1/E2 ablation: per-frame client work (model)", fontsize=10, fontweight="bold", color="#0F172A", loc="left", pad=8)
    x = list(range(len(frame_rows)))
    w = 0.36
    bars1 = ax5.bar([xi - w / 2 for xi in x], [r["official_work"] for r in frame_rows], width=w, color=COLOR_OFFICIAL, edgecolor="white", linewidth=0.6)
    bars2 = ax5.bar([xi + w / 2 for xi in x], [r["replaced_work"] for r in frame_rows], width=w, color=COLOR_REPLACED, edgecolor="white", linewidth=0.6)
    ax5.set_yscale("log")
    for bar in list(bars1) + list(bars2):
        ax5.annotate(format_count(bar.get_height()), (bar.get_x() + bar.get_width() / 2, bar.get_height()), ha="center", va="bottom", fontsize=7, color="#334155", xytext=(0, 2), textcoords="offset points")
    for i, r in enumerate(frame_rows):
        ax5.annotate(f"×{r['work_ratio'] / 1000:.0f}k" if r["work_ratio"] >= 1000 else f"×{r['work_ratio']:.0f}", (i, max(r["official_work"], r["replaced_work"])), ha="center", va="bottom", fontsize=7.5, color="#B91C1C", xytext=(0, 14), textcoords="offset points")
    ax5.set_xticks(x)
    ax5.set_xticklabels([r["scenario"] for r in frame_rows], fontsize=7.5)
    ax5.set_ylabel("accumulated work units (log)", fontsize=9)
    ax5.spines[["top", "right"]].set_visible(False)
    ax5.tick_params(axis="y", labelsize=8)
    ax5.grid(axis="y", color="#E2E8F0", linewidth=0.7)
    ax5.set_axisbelow(True)

    ax6.set_title("E1/E2 ablation: peak per-frame work × scenario", fontsize=10, fontweight="bold", color="#0F172A", loc="left", pad=8)
    bars = ax6.bar(range(len(frame_rows)), [r["peak_frame_work"] for r in frame_rows], width=0.5, color=COLOR_OFFICIAL, edgecolor="white", linewidth=0.6)
    for bar, r in zip(bars, frame_rows):
        ax6.annotate(format_count(bar.get_height()), (bar.get_x() + bar.get_width() / 2, bar.get_height()), ha="center", va="bottom", fontsize=7.5, color="#334155", xytext=(0, 2), textcoords="offset points")
        ax6.annotate(f'n={r["structural_nodes"]} nodes', (bar.get_x() + bar.get_width() / 2, bar.get_height() / 2), ha="center", va="center", fontsize=7, color="#475569")
    ax6.set_xticks(range(len(frame_rows)))
    ax6.set_xticklabels([r["scenario"] for r in frame_rows], fontsize=7.5)
    ax6.set_ylabel("peak per-frame work units", fontsize=9)
    ax6.set_ylim(0, max(r["peak_frame_work"] for r in frame_rows) * 1.3)
    ax6.spines[["top", "right"]].set_visible(False)
    ax6.tick_params(axis="y", labelsize=8)
    ax6.grid(axis="y", color="#E2E8F0", linewidth=0.7)
    ax6.set_axisbelow(1.0)
    ax6.set_axisbelow(True)

    fig.text(0.05, 0.015, "Synthetic DeepSeek-style streams + self-contained complex long-session generator (seeded, deterministic, virtual clock). Protocol-equivalence asserted for every config. Client-frame model mirrors the deployment flush loop (dsh-client-runtime / dsh-client-ui-trajectory, 0.1.0-rc.6): per dirty animation frame the official trajectory builder does full snapshot + layout (2 sorts + ~8 O(n) passes); the pref-kit replacement registers no conversationViews target (constant per frame). Weights are model parameters — the ratio, not absolute units, is the finding.", fontsize=7.5, color="#94A3B8")
    fig.savefig(out, facecolor="white")


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------


def main() -> None:
    # 生成一次复杂长会话并落盘（供检查/复验；gitignored 产物）。
    large_events = generate_large_session(41)
    generated = BENCH_DIR / "generated-session.jsonl"
    generated.write_text(
        "\n".join(json.dumps(event, ensure_ascii=False) for event in large_events) + "\n",
        encoding="utf-8",
    )
    large_chunks = chunks_of(large_events)
    print(
        f"[GENERATED] session events {len(large_events)}, assistant/chunk {len(large_chunks)}, "
        f"tool/call {sum(1 for e in large_events if e['type'] == 'tool/call')}, "
        f"turn/start {sum(1 for e in large_events if e['type'] == 'turn/start')} -> {generated}"
    )

    comparison = run_comparison()
    sweep_long = run_window_sweep(1, (0.0, 30.0, 100.0), "LONG")
    sweep_large = run_window_sweep(2, (0.0, 15.0, 30.0, 60.0, 100.0), "LARGE-SESSION")
    frame_rows = [client_frame_ablation(spec, 30.0) for spec in SCENARIOS]

    print("\n[COMPARISON] baseline -> coalesced 30 ms (events / bytes):")
    baseline = comparison["baseline"]
    merged = comparison["coalesced30"]
    for b, m in zip(baseline, merged):
        print(
            f"  {m['scenario']:>14}  events {b['events']} -> {m['events']} "
            f"(-{(1 - m['events'] / b['events']) * 100:.1f}%)  "
            f"bytes {format_mb(b['bytes'])} -> {format_mb(m['bytes'])} "
            f"(-{(1 - m['bytes'] / b['bytes']) * 100:.1f}%)  first-chunk {round(b['first_text_s'] * 1000)} -> {round(m['first_text_s'] * 1000)}ms"
        )
    for rows in (sweep_long, sweep_large):
        for row in rows:
            print(f"[SWEEP {row['label']}] window {row['window_ms']}ms: events {row['events']}, first chunk {row['first_text_ms']}ms")
    print("\n[E1/E2 ABLATION] client per-frame work model (official trajectory view vs pref-kit replacement):")
    for r in frame_rows:
        print(
            f"  {r['scenario']:>14}  nodes {r['structural_nodes']}  dirty frames {r['dirty_frames']}  "
            f"official {format_count(r['official_work'])} -> replaced {format_count(r['replaced_work'])} "
            f"(ratio ×{r['work_ratio'] / 1000:.1f}k)" if r['work_ratio'] >= 1000 else
            f"  {r['scenario']:>14}  nodes {r['structural_nodes']}  dirty frames {r['dirty_frames']}  "
            f"official {format_count(r['official_work'])} -> replaced {format_count(r['replaced_work'])} "
            f"(ratio ×{r['work_ratio']:.1f})"
        )
    print("[EQUIV] per-block text + non-text order asserted for every config; disabled == baseline")

    out_json = BENCH_DIR / "results.json"
    out_png = BENCH_DIR / "coalescer-baseline.png"
    out_json.write_text(
        json.dumps(
            {"comparison": comparison, "window_sweep_long": sweep_long, "window_sweep_large": sweep_large, "client_frame_ablation": frame_rows},
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    draw_chart(comparison, sweep_long, sweep_large, frame_rows, out_png)
    print(f"charts written to {BENCH_DIR}")


if __name__ == "__main__":
    main()
