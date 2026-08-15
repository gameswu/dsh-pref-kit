# dsh-pref-kit benchmark

合并器（`llm/stream` chunk 合并）的离线基线基准。

- 独立环境：uv 托管依赖（`benchmark/pyproject.toml` + `.python-version`），与主项目隔离；
- 离线：不连接 DSH 进程，不读取任何真实会话 / 配置 / 凭据；
- 被测对象：生产合并逻辑的 Python 忠实镜像（同一套规则：同 index 同类合并、窗口计时冲刷、窗口 0 严格透传）；
- 数据：固定种子的合成 DeepSeek 风格流（block-start / delta / tool-call-delta / block-end / usage / finish），可复现。

## 运行

```sh
uv sync --project benchmark          # 首次：创建 .venv 并安装依赖
uv run --project benchmark python benchmark/benchmark.py
```

或从项目根目录执行 `npm run benchmark`（转发到 uv）。

## 输出

- `coalescer-baseline.png` — 三栏图表：事件量、线上+日志字节、窗口灵敏度（含首个 chunk 延迟）；
- `results.json` — 原始数据（场景对比与窗口灵敏度两节）。
