"""dsh-pref-kit 合并器离线基准（Python 版）。

- 不连接 DSH 进程，不读取任何真实会话 / 配置 / 凭据；
- 合并逻辑是生产代码（src/host/index.ts 编译产物）的忠实镜像：
  同一套规则 —— 仅合并 text/reasoning delta、仅限同一 block index 同一类型、
  窗口计时冲刷、窗口 0 严格透传、非合并 chunk 先冲刷挂起文本保证顺序；
- 数据为固定种子的合成 DeepSeek 风格流（block-start / delta / tool-call-delta /
  block-end / usage / finish），可复现；
- 结果输出到本目录：results.json（原始数据）与 coalescer-baseline.png（图表）。

运行：uv run --project benchmark python benchmark/benchmark.py
"""
from __future__ import annotations

import json
import random
import time
from dataclasses import dataclass, field
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Patch

BENCH_DIR = Path(__file__).resolve().parent

# ---------------------------------------------------------------------------
# 合并器（生产代码镜像）
# ---------------------------------------------------------------------------


@dataclass
class Coalescer:
    """与生产合并器同语义的增量实现：feed() 返回本应产出的 chunk 列表。"""

    window_ms: float = 30.0
    held_kind: str | None = None
    held_text: str | None = None
    held_has_index: bool = False
    held_index: int = 0
    hold_start: float | None = None
    _out: list[dict] = field(default_factory=list)

    def _flush_held(self) -> None:
        if self.held_text is None:
            return
        merged: dict = {
            "type": "reasoning-delta" if self.held_kind == "reasoning" else "text-delta",
            "text": self.held_text,
        }
        if self.held_has_index:
            merged["index"] = self.held_index
        self._out.append(merged)
        self.held_kind = None
        self.held_text = None
        self.held_has_index = False
        self.hold_start = None

    def feed(self, chunk: dict, now: float) -> list[dict]:
        """推入一个 chunk，返回此刻应产出的 chunk 列表。"""
        self._out = []
        is_mergeable = (
            self.window_ms > 0
            and isinstance(chunk, dict)
            and chunk.get("type") in ("text-delta", "reasoning-delta")
        )
        if is_mergeable:
            kind = "reasoning" if chunk["type"] == "reasoning-delta" else "text"
            has_index = chunk.get("index") is not None
            index = chunk["index"] if has_index else 0
            piece = chunk.get("text") if isinstance(chunk.get("text"), str) else ""
            if (
                self.held_text is not None
                and self.hold_start is not None
                and now - self.hold_start >= self.window_ms / 1000.0
            ):
                self._flush_held()  # 计时冲刷（生产实现里由定时器触发）
            if self.held_text is not None and (
                self.held_kind != kind
                or self.held_has_index != has_index
                or (has_index and self.held_index != index)
            ):
                self._flush_held()  # 跨 index / 跨类型边界冲刷
            if self.held_text is None:
                self.hold_start = now
            self.held_kind = kind
            self.held_text = (self.held_text or "") + piece
            self.held_has_index = has_index
            self.held_index = index
        else:
            self._flush_held()  # 非合并 chunk：先冲刷挂起文本，保证顺序
            self._out.append(chunk)
        return self._out

    def finish(self) -> list[dict]:
        """流结束：冲刷残余挂起文本。"""
        self._out = []
        self._flush_held()
        return self._out


# ---------------------------------------------------------------------------
# 合成流（DeepSeek 适配器形状，固定种子）
# ---------------------------------------------------------------------------

WORD_POOL = "the quick brown fox jumps over a lazy dog model streams tokens into the session log".split()
TOOL_NAMES = ["read", "write", "grep", "pwsh", "web_search", "todo_write"]


def generate_stream(tokens: int, reasoning_tokens: int, tool_calls: int, seed: int):
    """产出与 dsh-llm-deepseek translate() 同形状的 chunk 序列。"""
    rng = random.Random(seed)
    next_index = 0
    blocks: list[dict] = []

    reasoning_block = None
    if reasoning_tokens > 0:
        reasoning_block = {"index": next_index, "kind": "reasoning", "text": ""}
        next_index += 1
        blocks.append(reasoning_block)
        yield {"type": "block-start", "index": reasoning_block["index"], "blockType": "reasoning"}
    text_block = {"index": next_index, "kind": "text", "text": ""}
    next_index += 1
    blocks.append(text_block)
    yield {"type": "block-start", "index": text_block["index"], "blockType": "text"}
    tool_blocks = []
    for _ in range(tool_calls):
        block = {"index": next_index, "kind": "tool-call", "text": ""}
        next_index += 1
        blocks.append(block)
        tool_blocks.append(block)
        yield {"type": "block-start", "index": block["index"], "blockType": "tool-call"}

    text_left = tokens
    reasoning_left = reasoning_tokens
    fragment_left = tool_calls * 40
    while text_left > 0 or reasoning_left > 0 or fragment_left > 0:
        if reasoning_left > 0 and rng.random() < 0.35:
            piece = rng.choice(WORD_POOL) + " "
            reasoning_block["text"] += piece
            reasoning_left -= 1
            yield {"type": "reasoning-delta", "index": reasoning_block["index"], "text": piece}
        if text_left > 0:
            piece = rng.choice(WORD_POOL) + " "
            text_block["text"] += piece
            text_left -= 1
            yield {"type": "text-delta", "index": text_block["index"], "text": piece}
        if fragment_left > 0 and rng.random() < 0.08:
            block = tool_blocks[-1 - (fragment_left % len(tool_blocks))]
            piece = "true" if rng.random() < 0.5 else '"' + rng.choice(WORD_POOL) + '"'
            block["text"] += piece
            fragment_left -= 1
            yield {
                "type": "tool-call-delta",
                "index": block["index"],
                "id": f"call_{block['index']}",
                "name": TOOL_NAMES[block["index"] % len(TOOL_NAMES)],
                "argumentsDelta": piece,
            }

    for block in blocks:
        if block["kind"] == "text":
            yield {"type": "block-end", "index": block["index"], "block": {"type": "text", "text": block["text"]}}
        elif block["kind"] == "reasoning":
            yield {
                "type": "block-end",
                "index": block["index"],
                "block": {"type": "reasoning", "text": block["text"]},
            }
        else:
            yield {
                "type": "block-end",
                "index": block["index"],
                "block": {
                    "type": "tool-call",
                    "id": f"call_{block['index']}",
                    "name": TOOL_NAMES[block["index"] % len(TOOL_NAMES)],
                    "arguments": block["text"],
                },
            }
    yield {"type": "usage", "usage": {"promptTokens": tokens, "outputTokens": tokens + reasoning_tokens}}
    yield {"type": "finish", "reason": {"kind": "stop"}}


def frame_bytes(seq: int, chunk: dict) -> int:
    """模拟 session/event 帧的 JSON 字节数（日志与线上共用同一形状）。"""
    frame = {
        "type": "session/event",
        "sessionId": "benchmark-session",
        "event": {"seq": seq, "time": seq, "type": "assistant/chunk", "data": {"turn": 1, "step": 1, "chunk": chunk}},
    }
    return len(json.dumps(frame, ensure_ascii=False).encode("utf-8"))


# ---------------------------------------------------------------------------
# 场景
# ---------------------------------------------------------------------------

SCENARIOS = [
    {"name": "SHORT", "tokens": 600, "reasoning_tokens": 120, "tool_calls": 2, "seed": 11, "agents": 1},
    {"name": "LONG", "tokens": 8000, "reasoning_tokens": 1500, "tool_calls": 4, "seed": 23, "agents": 1},
    {"name": "6 AGENTS", "tokens": 5000, "reasoning_tokens": 800, "tool_calls": 3, "seed": 37, "agents": 6},
]


def run_scenario(spec: dict) -> dict:
    """基线（原始 token 流）与合并（30ms 窗口）对比。"""
    baseline_events = 0
    baseline_bytes = 0
    seq = 0
    for agent in range(spec["agents"]):
        for chunk in generate_stream(
            spec["tokens"], spec["reasoning_tokens"], spec["tool_calls"], spec["seed"] + agent * 7919
        ):
            baseline_events += 1
            baseline_bytes += frame_bytes(seq, chunk)
            seq += 1

    coalescer = Coalescer(window_ms=30.0)
    now = time.monotonic()
    merged_events = 0
    merged_bytes = 0
    seq = 0
    for agent in range(spec["agents"]):
        for chunk in generate_stream(
            spec["tokens"], spec["reasoning_tokens"], spec["tool_calls"], spec["seed"] + agent * 7919
        ):
            for emitted in coalescer.feed(chunk, now):  # 突发喂入：同一时刻，边界冲刷主导
                merged_events += 1
                merged_bytes += frame_bytes(seq, emitted)
                seq += 1
    for emitted in coalescer.finish():
        merged_events += 1
        merged_bytes += frame_bytes(seq, emitted)
        seq += 1

    return {
        "name": spec["name"],
        "baseline_events": baseline_events,
        "merged_events": merged_events,
        "baseline_bytes": baseline_bytes,
        "merged_bytes": merged_bytes,
        "event_reduction": 1.0 - merged_events / baseline_events,
        "byte_reduction": 1.0 - merged_bytes / baseline_bytes,
    }


def run_window_sensitivity(chunk_count: int = 100, interval: float = 0.004) -> list[dict]:
    """虚拟时钟下按 4ms 间隔流式喂入：衡量窗口 0/30/100ms 的事件数与首 chunk 延迟。

    生产实现的计时冲刷由定时器完成（自挂起起算窗口，与到达节奏无关）；
    虚拟时钟逐 chunk 推进 now，与定时器语义一致且跨平台确定性复现。
    """
    rows = []
    for window in (0.0, 30.0, 100.0):
        coalescer = Coalescer(window_ms=window)
        events = 0
        first_emit_ms: float | None = None
        now = 0.0
        for i in range(chunk_count):
            for emitted in coalescer.feed({"type": "text-delta", "index": 0, "text": f"tok{i} "}, now):
                if first_emit_ms is None:
                    first_emit_ms = now
                events += 1
            now += interval
        for emitted in coalescer.finish():
            if first_emit_ms is None:
                first_emit_ms = now
            events += 1
        rows.append({"window_ms": int(window), "events": events, "first_chunk_ms": round((first_emit_ms or 0.0) * 1000.0)})
    return rows


# ---------------------------------------------------------------------------
# 图表（matplotlib，三栏布局）
# ---------------------------------------------------------------------------

COLOR_BASELINE = "#94A3B8"
COLOR_MERGED = "#3B82F6"


def format_count(n: float) -> str:
    if n >= 1e6:
        return f"{n / 1e6:.1f}M"
    if n >= 1e3:
        return f"{n / 1e3:.1f}k"
    return f"{n:.0f}"


def format_mb(n: float) -> str:
    return f"{n / 1e6:.1f}MB"


def draw_chart(scenarios: list[dict], sensitivity: list[dict], out: Path) -> None:
    plt.rcParams.update({"font.size": 9, "axes.edgecolor": "#CBD5E1", "axes.labelcolor": "#1E293B", "xtick.color": "#334155", "ytick.color": "#334155"})
    fig = plt.figure(figsize=(13.2, 5.6), dpi=200, facecolor="white")
    gs = fig.add_gridspec(1, 3, left=0.055, right=0.97, top=0.72, bottom=0.15, wspace=0.38, width_ratios=[1, 1, 1.12])
    ax1 = fig.add_subplot(gs[0, 0])
    ax2 = fig.add_subplot(gs[0, 1])
    ax3 = fig.add_subplot(gs[0, 2])

    fig.suptitle("dsh-pref-kit  llm/stream coalescer — offline baseline", x=0.055, y=0.965, ha="left", fontsize=13, fontweight="bold", color="#0F172A")
    fig.text(0.055, 0.915, "baseline = raw token stream      merged = 30 ms window", fontsize=9, color="#64748B")
    legend_handles = [Patch(facecolor=COLOR_BASELINE, label="baseline"), Patch(facecolor=COLOR_MERGED, label="merged")]
    fig.legend(handles=legend_handles, loc="upper right", bbox_to_anchor=(0.97, 0.94), frameon=False, ncol=2)

    def grouped_bars(ax, rows, value_fn, fmt_fn, ylabel, title):
        ax.set_title(title, fontsize=10, fontweight="bold", color="#0F172A", loc="left", pad=8)
        values = [r[0] for r in rows] + [r[1] for r in rows]
        ymax = max(values)
        x = list(range(len(rows)))
        w = 0.36
        bars1 = ax.bar([xi - w / 2 for xi in x], [r[0] for r in rows], width=w, color=COLOR_BASELINE, edgecolor="white", linewidth=0.6, label="baseline")
        bars2 = ax.bar([xi + w / 2 for xi in x], [r[1] for r in rows], width=w, color=COLOR_MERGED, edgecolor="white", linewidth=0.6, label="merged")
        for bar in list(bars1) + list(bars2):
            ax.annotate(fmt_fn(bar.get_height()), (bar.get_x() + bar.get_width() / 2, bar.get_height()), ha="center", va="bottom", fontsize=7.5, color="#334155", xytext=(0, 2), textcoords="offset points")
        ax.set_ylim(0, ymax * 1.22)
        ax.set_xticks(x)
        ax.set_xticklabels([f"{r[2]}\n−{round(r[3] * 100)}%" for r in rows], fontsize=8)
        ax.set_ylabel(ylabel, fontsize=9)
        ax.spines[["top", "right"]].set_visible(False)
        ax.tick_params(axis="y", labelsize=8)
        ax.grid(axis="y", color="#E2E8F0", linewidth=0.7)
        ax.set_axisbelow(True)

    grouped_bars(
        ax1,
        [(s["baseline_events"], s["merged_events"], s["name"], s["event_reduction"]) for s in scenarios],
        lambda v: v,
        format_count,
        "events",
        "Events per scenario",
    )
    grouped_bars(
        ax2,
        [(s["baseline_bytes"], s["merged_bytes"], s["name"], s["byte_reduction"]) for s in scenarios],
        lambda v: v,
        format_mb,
        "wire + log bytes",
        "Bytes per scenario",
    )

    ax3.set_title("Window sensitivity — 100 deltas @ 4 ms", fontsize=10, fontweight="bold", color="#0F172A", loc="left", pad=8)
    windows = [row["window_ms"] for row in sensitivity]
    events = [row["events"] for row in sensitivity]
    colors = [COLOR_BASELINE if w == 0 else COLOR_MERGED for w in windows]
    bars = ax3.bar(range(len(windows)), events, width=0.5, color=colors, edgecolor="white", linewidth=0.6)
    for bar, row in zip(bars, sensitivity):
        ax3.annotate(f'{bar.get_height()} events', (bar.get_x() + bar.get_width() / 2, bar.get_height()), ha="center", va="bottom", fontsize=8, color="#334155", xytext=(0, 2), textcoords="offset points")
        ax3.annotate(f'first chunk {row["first_chunk_ms"]} ms', (bar.get_x() + bar.get_width() / 2, bar.get_height() / 2), ha="center", va="center", fontsize=7.5, color="#475569")
    ax3.set_xticks(range(len(windows)))
    ax3.set_xticklabels([f"window {w} ms" for w in windows], fontsize=8)
    ax3.set_ylim(0, max(events) * 1.25)
    ax3.set_ylabel("events", fontsize=9)
    ax3.spines[["top", "right"]].set_visible(False)
    ax3.tick_params(axis="y", labelsize=8)
    ax3.grid(axis="y", color="#E2E8F0", linewidth=0.7)
    ax3.set_axisbelow(True)

    fig.text(0.055, 0.015, "Synthetic DeepSeek-style streams (seeded, deterministic). Offline mirror of the production coalescer — the DSH process is never touched.", fontsize=7.5, color="#94A3B8")
    fig.savefig(out, facecolor="white")


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------


def main() -> None:
    results = [run_scenario(spec) for spec in SCENARIOS]
    for row in results:
        print(
            f"[{row['name']}] events {row['baseline_events']} -> {row['merged_events']} "
            f"(-{row['event_reduction'] * 100:.1f}%)  "
            f"bytes {format_mb(row['baseline_bytes'])} -> {format_mb(row['merged_bytes'])} "
            f"(-{row['byte_reduction'] * 100:.1f}%)"
        )
    sensitivity = run_window_sensitivity()
    for row in sensitivity:
        print(f"[SENSITIVITY] window {row['window_ms']}ms: {row['events']} events, first chunk {row['first_chunk_ms']}ms")

    out_json = BENCH_DIR / "results.json"
    out_png = BENCH_DIR / "coalescer-baseline.png"
    out_json.write_text(
        json.dumps({"scenarios": results, "window_sensitivity": sensitivity}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    draw_chart(results, sensitivity, out_png)
    print(f"charts written to {BENCH_DIR}")


if __name__ == "__main__":
    main()
