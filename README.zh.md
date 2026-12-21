<div align="center">

<img src="docs/assets/banner.svg" alt="Numes × DeepSeek Harness — 免费模型，硬性 $0 路由，永不放弃重试，自动发现" width="900">

# Numes × DeepSeek Harness

**免费模型，智能重试，零付费回退风险 — 作为本地代理接入 [DSH](https://github.com/deepseek-ai/deepseek-harness)。**

[![CI](https://github.com/wwewtech/numes-deepseek-harness/actions/workflows/ci.yml/badge.svg)](https://github.com/wwewtech/numes-deepseek-harness/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![无依赖](https://img.shields.io/badge/dependencies-none-6ead4a.svg)](tools/numes-free-failover.mjs)
[![Node 18+](https://img.shields.io/badge/node-18%2B-339933.svg)](https://nodejs.org)
[![Numes API](https://img.shields.io/badge/Numes-%240%20free%20route-8b5cf6.svg)](https://numes.ai/docs/models#free-models)

[English](README.md) · [Русский](README.ru.md) · **中文** · [完整设置指南 (EN)](docs/SETUP.md) · [完整设置指南 (RU)](docs/SETUP.ru.md) · [完整设置指南 (中文)](docs/SETUP.zh.md) · [更新日志](CHANGELOG.md)

<sub>已收录于 [vvlife/awesome-deepseek-harness-plugins](https://github.com/vvlife/awesome-deepseek-harness-plugins)。独立项目 — 非 DeepSeek 或 Numes 官方产品。</sub>

</div>

---

> ### 这是什么？
>
> [Numes](https://numes.ai) 是一个兼容 OpenAI 的模型市场，部分报价为 **`$0`** — 通过 `author/model:free` 路由，**绝不会** 回退到付费端点。
> [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) 是一个基于插件的编码代理框架。
>
> 本仓库将它们连接在一起：既支持一键安装为**非破坏性 DSH bundle**（自动同步在线 `:free` 模型到 UI 选择器，并内置嵌入式代理兜底），也可以**无需插件**仅填一次 `Custom model API` 表单，搭配一个永不放弃且零成本的本地代理。

---

## ✨ 核心特性

| 特性 | 价值 |
|---|---|
| 💸 **硬性 `$0` 路由** | 每个模型 ID 以 `:free` 结尾，每个请求携带 `provider.max_price {0,0}`，Numes 保证 `:free` 永不回退付费。**三重防护，零成本。** |
| 🔁 **永不放弃重试** | 所有免费模型返回 `503`？等待 `5s → 10s → 15s → 30s → 1m → 2m → 5m → 5m…` 再次遍历链。耗尽的免费池会自动恢复，无需人工干预。 |
| 🤖 **自动发现** | 免费模型列表每 5 分钟从 `GET /models` 刷新一次。移除的报价自动退出路由；新出现的免费模型自动加入。 |
| ⏱️ **`Retry-After` 感知** | Numes 在 `429`/`503` 时提示 "等待 2s"？代理读取提示且**绝不**等待少于平台要求的时间。 |
| ⏳ **`429` 同模型重试** | 429 表示模型存在但免费容量正忙。默认对**同一模型**重试 10 次（`1s→2s→3s→5s→8s→13s→20s→30s→45s→60s`），而不是立刻跳到下一个模型、白白消耗另一个免费额度。 |
| 🚫 **智能中止** | `401`/`402`/`403`（密钥失效、无余额）立即停止轮次 — 重试被拒绝的密钥纯属无效噪音。 |
| 🔒 **付费模型防护** | 误发 `moonshotai/kimi-k3.1-pro` (付费) 而非 `...:free`？瞬间返回 `400`，流量不出本机。 |
| 📊 **`/status` 仪表盘** | 单次请求显示防护状态、实时链、重试状态及所有计数器。 |
| 🛰️ **`/ping` 健康探测** | 一次请求探测所有免费模型，报告哪些模型有响应及延迟。 |
| 🧩 **零依赖** | 单个 `.mjs` 文件，Node 18+，无需 `npm install`。密钥从 DSH 自身凭据存储读取。 |

## 🚀 快速开始 (2 分钟)

> 想用 DSH bundle 安装？执行：`dsh plugin --profile <profile> add github:wwewtech/numes-deepseek-harness` — 捆绑会通过 [`cordis.patch.yml`](cordis.patch.yml) 的 `- insert:` 挂载 [`tools/dsh-plugin.mjs`](tools/dsh-plugin.mjs)（`numes-free-plugin`），**不会覆盖或破坏你现有的 `llm-pi-ai` 配置**，也无需填写占位 API key。运行中已启动 `127.0.0.1:8787` 代理则直接复用；否则只要配置了 `NUMES_API_KEY`（或 `~/.dsh/.credentials.yaml`）就会自动拉起内置故障转移代理，并持续监听 `/v1/models`，在列表变化时发送 `llm/models-updated` 实时刷新选择器（带 `$0 · N live` 标签）。验证：`dsh --profile <profile> --dump-config` 中可见 `numes-deepseek-harness/plugin`。

**1.** 在 [numes.ai/dashboard/keys](https://numes.ai/dashboard/keys) 创建 Numes **推理密钥**（货币永久；免费请求需要验证邮箱）。

**2.** 运行代理：

```bash
node tools/numes-free-failover.mjs
```

```text
listening on http://127.0.0.1:8787 (chain of 2 free models)
free guard: :free suffix + provider.max_price{0,0} on every request; paid routes impossible
catalogue discovery: every 300s from GET /models
```

**3.** 在 DSH 中：**Settings → Models → Add model provider → Custom model API**

| 字段 | 值 |
|---|---|
| Provider ID | `numes-free` |
| Base URL | `http://127.0.0.1:8787/v1` |
| Protocol | **OpenAI Chat Completions** |
| API key | 任意占位符（真实密钥留在代理中） |

**4.** 在模型选择器中选择 `Numes free (auto-failover)`。完成。

> [!TIP]
> 不想用代理？跳过步骤 2–3，直接让 DSH 指向 `https://api.numes.ai/api/v1`，自行选择 **`:free`** 模型 — 详见 [docs/SETUP.md](docs/SETUP.md)。代理仅提供故障转移、重试和发现功能。

## 🏗️ 工作原理

```
                        DSH (agent, coding sessions)
                                      │  OpenAI Chat Completions
                                      ▼
                  ┌───────────────────────────────────────┐
                  │  numes-free-failover  127.0.0.1:8787  │
                  │                                       │
                  │  guard: id ends with ":free"?         │── no ──▶ 400 refused
                  │  guard: max_price {0,0} always        │
                  │                                       │
                  │  chain: live, auto-discovered         │
                  │  (auto-discovered, sticky)            │
                  │                                       │
                  │  all failed? ─▶ wait ─▶ retry         │
                  │  5s→10s→15s→30s→1m→2m→5m→5m…          │
                  │  (Retry-After honoured)               │
                  │                                       │
                  │  401/402/403? ──▶ stop now            │
                  └───────────────────────────────────────┘
                                      │  Bearer key (never logged)
                                      ▼
                     Numes API ──▶ free providers ──▶ $0
```

## 🎛️ 调优

| 变量 | 默认值 | 含义 |
|---|---|---|
| `NUMES_PROXY_PORT` | `8787` | 监听端口（仅 `127.0.0.1`） |
| `NUMES_CHAIN` | *(auto)* | 固定你自己的免费模型顺序 |
| `NUMES_PROXY_BACKOFF_MS` | `5000,…,300000` | 轮次延迟；最后一项永远重复 |
| `NUMES_PROXY_429_BACKOFF_MS` | `1000,…,60000` | 同一模型返回 429 时的 10 次重试间隔 |
| `NUMES_PLUGIN_TRANSPORT_BACKOFF_MS` | `1000,…,60000` | 插件：本地代理不可达（`fetch failed`）时的 10 次重试间隔 |
| `NUMES_PROXY_MAX_ROUNDS` | `0` | N 轮后放弃 (`0` = 永不) |
| `NUMES_PROXY_DISCOVERY_MS` | `300000` | 目录刷新间隔 (`0` = 关闭) |
| `NUMES_PROXY_MAX_WAIT_MS` | `900000` | 请求总时长上限 (`0` = 关闭) |
| `NUMES_PROXY_MAX_BODY_BYTES` | `33554432` | 请求体大小上限 (32 MiB) |
| `NUMES_PROXY_HEADER_TIMEOUT_MS` | `180000` | 单次尝试等待响应头超时 |
| `NUMES_PROXY_BODY_TIMEOUT_MS` | `300000` | 单次尝试非流式响应体超时 |
| `NUMES_PROXY_IDLE_TIMEOUT_MS` | `120000` | 流式传输空闲超时阈值 |
| `NUMES_PROXY_MIN_BACKOFF_MS` | `1000` | `Retry-After` 等待下限 |
| `NUMES_PROXY_PING_TIMEOUT_MS` | `60000` | `GET /ping` 单模型超时 |
| `NUMES_PROXY_PING_CONCURRENCY` | `4` | `GET /ping` 并发探测数（上限 32） |
| `NUMES_PROXY_PING_MAX_MODELS` | `40` | 单次 `/ping` 最多探测模型数 |
| `NUMES_UPSTREAM` | `https://api.numes.ai/api/v1` | 上游 API 基地址 |

## 🎯 试用

```bash
# 代理状态
curl http://127.0.0.1:8787/status | jq .free,.retry

# 现在哪些免费模型真的有响应？
curl http://127.0.0.1:8787/ping | jq '.responded, .failed'

# 真实免费请求
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"auto","max_tokens":1500,"reasoning":{"effort":"none"},
       "messages":[{"role":"user","content":"Say PONG"}]}'
# → X-Numes-Free-Model: <哪个模型响应>   X-Numes-Free-Round: 1
#   usage.cost: 0
```

## ⚠️ 诚实限制

- **`$0` ≠ 无限。** 免费报价随供应商价格出现和消失；自动发现保持列表最新但无法凭空创造容量。如果所有免费报价都没了，轮次会**诚实地**持续失败。
- **`$0` ≠ 即时。** 免费池首 token 测得 50–85s（短 ping：~3–8s）。设置充足的 `max_tokens` (1500+) — 推理 token 吃预算，`max_tokens: 40` 会导致空回答并 `finish_reason: "length"`。
- **`$0` ≠ 隐私。** 供应商自行声明数据政策；发送机密前请阅读。代理本身从不记录你的密钥或提示词。
- **免费目录会缩水。** 2026 年 11 月 27 日探测时九个 ID 中八个有响应（最慢 75s）；到 2026 年 12 月 5 日，`GET /models` 只列出**两个** `:free`，两者都在约 2.2s 内响应，其余八个约 1 秒即失败（`503 no provider` 或 `404 no endpoints`）。`GET /ping` 告诉你哪个是哪个；响应里的 `suggestedChain` 是按延迟排列的顺序，可固定到 `NUMES_CHAIN`，代理本身不会据此重排实时链路。
- **非 Numes 或 DeepSeek 产品。** 独立胶水层，在 DSH Desktop 0.2.2-rc.3 + USD 密钥上验证 (17 Nov 2026)。DSH rc.4/rc.5 仅改变服务端搜索和修复，不影响本仓库文档的 provider 设置。

## 🖼️ 视觉预览

<table>
  <tr>
    <td align="center"><strong>终端</strong></td>
    <td align="center"><strong>DSH 模型选择器（真实截图）</strong></td>
    <td align="center"><strong>重试流程</strong></td>
  </tr>
  <tr>
    <td><img src="docs/assets/terminal.png" width="280" alt="代理终端输出：启动、/status JSON、成本防护"/></td>
    <td><img src="docs/assets/dsh-model-picker.png" width="280" alt="DSH 模型选择器中选中 Numes free (auto-failover)"/></td>
    <td><img src="docs/assets/flow.png" width="280" alt="请求生命周期：防护 → max_price → Numes → 流式或重试"/></td>
  </tr>
</table>

<sub>🛡️ `dsh-model-picker.png` 和 `dsh-model-list.png` 是来自 DSH Desktop 0.2.2-rc.3 的**真实截图**（展示 bundle 安装后的提供方）。`terminal.png` 与 `flow.png` 为示意模拟图；SVG 源文件见 [`docs/assets/`](docs/assets/)。</sub>

---

## 📚 其它资源

| | |
|---|---|
| 🇨🇳 **中文完整指南** | [docs/SETUP.zh.md](docs/SETUP.zh.md) — 完整安装、排错与 API 用法 |
| 🇬🇧 Full setup guide | [docs/SETUP.md](docs/SETUP.md) — same, in English |
| 🇷🇺 **Полный гайд (RU)** | [docs/SETUP.ru.md](docs/SETUP.ru.md) — от установки DSH до первого ответа |
| 🔧 Proxy reference | [tools/README.md](tools/README.md) — 所有环境变量、头、行为 |
| ⚙️ DSH config blocks | [configs/](configs/) — direct and proxy routes |
| 📦 DSH bundle | [`.dsh-plugin/manifest.json`](.dsh-plugin/manifest.json) + `package.json` — `dsh plugin add github:wwewtech/numes-deepseek-harness` |
| 📋 Changelog | [CHANGELOG.md](CHANGELOG.md) — 每个版本的变更 |
| 🛡️ Security & contributing | [SECURITY.md](SECURITY.md) · [CONTRIBUTING.md](CONTRIBUTING.md) |
| 🧪 **Examples** | [`examples/`](examples/) — curl, Python, PowerShell, Node, tool-calls |
| 📸 **真实截图** | [`dsh-model-picker.png`](docs/assets/dsh-model-picker.png) · [`dsh-model-list.png`](docs/assets/dsh-model-list.png) |

## ✅ CI 检查什么

每次推送运行 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)，验证上述声明而非盲目信任：

- 代理解析、启动、返回 `/health` 且链非空；
- **付费模型防护真正对非 free id 返回 `400`**，在任何网络 I/O 前；
- 所有相对 Markdown 链接可解析；
- 未提交 Numes 密钥（或 GitHub token）；
- 每个配置仅列出 `:free` Numes id；
- 源码仍包含 guard、`max_price`、backoff、`Retry-After`、discovery、fatal-abort 代码；
- **根 `package.json`** 导出 `./plugin`（`tools/dsh-plugin.mjs`），`cordis.patch.yml` 非破坏性地挂载 `numes-deepseek-harness/plugin`（不覆盖 `llm-pi-ai`），且 `.dsh-plugin/manifest.json` 指向真实的入口文件且版本一致；
- **61 个集成测试**（`tests/*.test.mjs`）覆盖防护（含 JSON 请求体中的 `author/model`）、`/health`、`/status`、`/v1/models`、链路覆盖、404/400、`GET /ping`（含 `suggestedChain` 排序、截断、参数限幅与日志脱敏）、CORS origin 规则、基于本地 mock 上游的 SSE 流式传输（`stream: true`）、流中断处理、故障转移与 `lastGood` 粘性、`Retry-After` 重试、同一模型 429 重试与可配置退避、401 致命中止、413 请求体上限、`MAX_WAIT_MS`、`tools/merge-providers.mjs` 的 YAML 缩进保留，以及 `tools/dsh-plugin.mjs` 动态目录刷新（`$0 · N live` 标签、`llm/models-updated` 事件、工具调用修复、SSE 分块解析与嵌入式代理生命周期）。

本地运行相同检查：

```bash
node tools/check-repo.mjs
npm test
```

## 📄 许可证

[MIT](LICENSE)。非 DeepSeek 或 Numes 官方产品。适用 Numes [ToS](https://numes.ai/legal/terms) 和 [AUP](https://numes.ai/legal/acceptable-use)；禁止账号自动化、配额规避。