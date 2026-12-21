<div align="center">

<img src="docs/assets/banner.svg" alt="Numes × DeepSeek Harness — free models, hard $0 route, never-give-up retries, auto-discovery" width="900">

# Numes × DeepSeek Harness

**Free models, smart retries, zero paid-fallback risk — as a local proxy in front of [DSH](https://github.com/deepseek-ai/deepseek-harness).**

[![CI](https://github.com/wwewtech/numes-deepseek-harness/actions/workflows/ci.yml/badge.svg)](https://github.com/wwewtech/numes-deepseek-harness/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![No dependencies](https://img.shields.io/badge/dependencies-none-6ead4a.svg)](tools/numes-free-failover.mjs)
[![Node 18+](https://img.shields.io/badge/node-18%2B-339933.svg)](https://nodejs.org)
[![Numes API](https://img.shields.io/badge/Numes-%240%20free%20route-8b5cf6.svg)](https://numes.ai/docs/models#free-models)

[English](README.md) · [Русский](README.ru.md) · [中文](README.zh.md) · [Full setup (EN)](docs/SETUP.md) · [Full setup (RU)](docs/SETUP.ru.md) · [Full setup (中文)](docs/SETUP.zh.md) · [Changelog](CHANGELOG.md)

<sub>Listed in [vvlife/awesome-deepseek-harness-plugins](https://github.com/vvlife/awesome-deepseek-harness-plugins). Independent project — not affiliated with DeepSeek or Numes.</sub>

</div>

---

> ### What is this?
>
> [Numes](https://numes.ai) is an OpenAI-compatible model marketplace where some offers are **`$0`** — routed via `author/model:free`, they *cannot* fall back to a paid endpoint.
> [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) is a plugin-based coding agent.
>
> This repo glues them together: installable as a **non-destructive DSH bundle** (live `:free` UI picker updates + embedded proxy fallback) or with **zero plugin setup** via one `Custom model API` form and a local proxy that never gives up and never spends a cent.

---

## ✨ What you get

| Feature | Why it matters |
|---|---|
| 💸 **Hard `$0` route** | Every model id ends with `:free`, every request carries `provider.max_price {0,0}`, and Numes guarantees `:free` never falls back to paid. **Three guards, zero charge.** |
| 🔁 **Never-give-up retries** | `503` on all free models? Wait `5s → 10s → 15s → 30s → 1m → 2m → 5m → 5m…` and walk the chain again. Exhausted free pools recover without you touching anything. |
| 🤖 **Auto-discovery** | The free-model list refreshes from `GET /models` every 5 minutes. A removed offer drops out of routing; a newly-free model joins automatically. |
| ⏱️ **`Retry-After` aware** | Numes says "wait 2s" on `429`/`503`? The proxy reads the hint and never waits *less* than the platform asked. |
| ⏳ **`429` stays on the same model** | A `429` means the model exists but its free capacity is busy. Instead of hopping to the next model and burning another free offer, the proxy retries **the same one** ten times by default (`1s→2s→3s→5s→8s→13s→20s→30s→45s→60s`). |
| 🚫 **Smart abort** | `401`/`402`/`403` (dead key, no funds) stop the rounds immediately — retrying a rejected key is pointless noise. |
| 🔒 **Paid-model guard** | Send `moonshotai/kimi-k3.1-pro` (paid) instead of `...:free`? Instant `400` before any traffic leaves your machine. |
| 📊 **`/status` dashboard** | One request shows the guard, the live chain, the retry state, and every counter. |
| 🛰️ **`/ping` health probe** | One call probes every free model and reports which answer, with latency. |
| 🧩 **Zero dependencies** | One `.mjs` file, Node 18+, no `npm install`. The key is read from DSH's own credential store. |

## 🚀 Quick start (2 minutes)

> Prefer installing as a DSH bundle? `dsh plugin --profile <your-profile> add github:wwewtech/numes-deepseek-harness` — the bundle mounts [`tools/dsh-plugin.mjs`](tools/dsh-plugin.mjs) (`numes-free-plugin`) via `- insert:` in [`cordis.patch.yml`](cordis.patch.yml) **without modifying or overwriting `llm-pi-ai`**. It attaches to `127.0.0.1:8787` when running (or auto-starts an embedded failover proxy from your Numes key), tracks `/v1/models`, and emits `llm/models-updated` so `numes-free-auto` (`$0 · N live`) and every live `:free` model stay current in DSH's picker without a restart or placeholder key. Verify with `dsh --profile <your-profile> --dump-config` (look for `numes-deepseek-harness/plugin`) or `dsh plugin --profile <your-profile> list`.

**1.** Create a Numes **inference key** at [numes.ai/dashboard/keys](https://numes.ai/dashboard/keys) (currency is permanent; free requests need a verified email).

**2.** Run the proxy:

```bash
node tools/numes-free-failover.mjs
```

```text
listening on http://127.0.0.1:8787 (chain of 2 free models)
free guard: :free suffix + provider.max_price{0,0} on every request; paid routes impossible
catalogue discovery: every 300s from GET /models
```

**3.** In DSH: **Settings → Models → Add model provider → Custom model API**

| Field | Value |
|---|---|
| Provider ID | `numes-free` |
| Base URL | `http://127.0.0.1:8787/v1` |
| Protocol | **OpenAI Chat Completions** |
| API key | any placeholder (the real key stays in the proxy) |

**4.** Pick `Numes free (auto-failover)` in the model picker. Done.

> [!TIP]
> No proxy wanted? Skip steps 2–3 and point DSH straight at `https://api.numes.ai/api/v1`, selecting the **`:free`** models yourself — see [docs/SETUP.md](docs/SETUP.md). The proxy only adds failover, retries, and discovery.

## 🏗️ How it works

```
                        DSH (agent, coding sessions)
                                      │  OpenAI Chat Completions
                                      ▼
                  ┌───────────────────────────────────────┐
                  │  numes-free-failover  127.0.0.1:8787  │
                  │                                       │
                  │  guard: id ends with ":free"?         │── no ──→ 400 refused
                  │  guard: max_price {0,0} always        │
                  │                                       │
                  │  pools: Numes + OpenRouter            │
                  │  one cross-pool chain, sticky         │
                  │  per pool, auto-discovered            │
                  │                                       │
                  │  all failed? ─→ wait ─→ retry         │
                  │  5s→10s→15s→30s→1m→2m→5m→5m…          │
                  │  (Retry-After honoured)               │
                  │                                       │
                  │  401/402/403? ──→ stop now            │
                  └──────┬─────────────────────────────┬──┘
                         │                             │
               Bearer NUMES_API_KEY        Bearer OPENROUTER_API_KEY
                         ▼                             ▼
            Numes API ─→ free providers   OpenRouter ─→ :free routes
                         └──────────── $0 ─────────────┘
```

### Free pools

The proxy routes across **pools** of `:free` models. Every pool gets the same
guard, the same cross-pool retry rounds, the same `/ping` probe and its own
sticky "last good" model; adding a pool does not add a second provider row in
DSH.

| Pool | Mounted when | Catalogue | Default chain |
|---|---|---|---|
| `numes` | a Numes key resolves | `GET {NUMES_UPSTREAM}/models`, `:free` rows | the nine published Numes `:free` ids |
| `openrouter` | an OpenRouter key resolves | `GET https://openrouter.ai/api/v1/models`, `:free` rows | `meta/muse-ember-1.1:free` |

The OpenRouter pool is **off unless a key resolves** (`NUMES_OPENROUTER_KEY`,
then `OPENROUTER_API_KEY` in the environment, then `refs.OPENROUTER_API_KEY`
in `$DSH_HOME/.credentials.yaml`). `NUMES_OPENROUTER_DISABLED=1` keeps it off
even when a key is stored.

Requests route Numes-first, then OpenRouter, with each pool's last good model
hoisted to the front of its own segment. Naming a pool-qualified model (for
example `meta/muse-ember-1.1:free`) pins that request to its pool, which is
what the Settings tab's **Pin** button uses.

Some free endpoints refuse to disable reasoning and cost thinking tokens
against `max_tokens`; the pool can therefore state an effort to send when the
caller names none (`NUMES_OPENROUTER_REASONING`, default `medium`). An explicit
`reasoning`/`reasoning_effort` from the caller is never overwritten.

## ⚙️ Settings tab in the DSH Web UI

![DSH Settings → Free Model Pools](docs/assets/dsh-settings-numes-tab.png)

The bundle ships a **client plugin** (`client.js`, declared through `dsh.client` and exported as `./client`) that adds a first-class **Free Model Pools** section to DSH's Settings panel, next to Account / General / Models:

| Panel block | What it shows |
|---|---|
| Header | Online/offline badge driven by the proxy's `/status` |
| Stats | Models discovered, pools mounted, successes, failovers, retries |
| Routing | Upstream, listen address, active guard, discovery time, last good model, retry backoff ladder |
| Free pools | One block per pool (label, `$0` count, pinned flag, upstream) listing every live `:free` id with a **Pin** button and the last probe latency |
| Ping | **Ping** per pool or **Ping all free models**, then per-model latency or the failure status, with the answered/total summary |
| Actions | Refresh, ping, copy install command, copy proxy command, copy base URL |
| Meta | Last check time, auto-refresh cadence, zero-cost guarantee, error detail when the proxy is down |

It refreshes every 5 seconds and reads the proxy directly from the page — which is why the proxy sends CORS headers for **loopback** clients. A foreign origin gets no `Access-Control-Allow-Origin` at all, and `OPTIONS` preflights from it are refused with 403, so a website you happen to visit cannot drive your local proxy or burn the free quota. When the proxy is not running the panel still renders and shows an explicit offline state with the command needed to start it.

> The Loader row uses the **bare package specifier** (`name: "numes-deepseek-harness"`) deliberately: DSH's client-modules resolves `dsh.client` through `exactPackageSpecifier()`, which rejects subpath rows, so a `numes-deepseek-harness/plugin` row would never be scanned and the tab would silently not appear. Because the row is also the Host plugin row, the package root (`index.mjs`) re-exports `apply`, `name`, and `inject`.

## 🎛️ Tuning

| Variable | Default | Meaning |
|---|---|---|
| `NUMES_PROXY_PORT` | `8787` | Listen port (`127.0.0.1` only) |
| `NUMES_CHAIN` | *(auto)* | Pin your own free-model order |
| `NUMES_PROXY_BACKOFF_MS` | `5000,…,300000` | Round delays; last repeats forever |
| `NUMES_PROXY_429_BACKOFF_MS` | `1000,…,60000` | 10 same-model retries when a model returns 429 |
| `NUMES_PLUGIN_TRANSPORT_BACKOFF_MS` | `1000,…,60000` | Plugin: 10 retries when the local proxy is unreachable (`fetch failed`) |
| `NUMES_PROXY_MAX_ROUNDS` | `0` | Give up after N rounds (`0` = never) |
| `NUMES_PROXY_DISCOVERY_MS` | `300000` | Catalogue refresh interval (`0` = off) |
| `NUMES_PROXY_MAX_WAIT_MS` | `900000` | Total request lifetime cap (`0` = off) |
| `NUMES_PROXY_MAX_BODY_BYTES` | `33554432` | Max request body size (32 MiB) |
| `NUMES_PROXY_HEADER_TIMEOUT_MS` | `180000` | Per-attempt wait for response headers |
| `NUMES_PROXY_BODY_TIMEOUT_MS` | `300000` | Per-attempt wait for body (non-streaming) |
| `NUMES_PROXY_IDLE_TIMEOUT_MS` | `120000` | Streaming idle gap before abort |
| `NUMES_PROXY_MIN_BACKOFF_MS` | `1000` | Floor for `Retry-After`-driven waits |
| `NUMES_PROXY_PING_TIMEOUT_MS` | `60000` | `GET /ping` per-model deadline |
| `NUMES_PROXY_PING_CONCURRENCY` | `4` | `GET /ping` parallel probes (clamped to 32) |
| `NUMES_PROXY_PING_MAX_MODELS` | `40` | Max models probed per `/ping` call |
| `NUMES_UPSTREAM` | `https://api.numes.ai/api/v1` | Numes upstream base URL |
| `NUMES_OPENROUTER_KEY` | *(none)* | OpenRouter key; also read as `OPENROUTER_API_KEY` / `refs.OPENROUTER_API_KEY`. No key = pool off |
| `NUMES_OPENROUTER_DISABLED` | *(unset)* | `1` keeps the OpenRouter pool off even with a stored key |
| `NUMES_OPENROUTER_UPSTREAM` | `https://openrouter.ai/api/v1` | OpenRouter upstream base URL |
| `NUMES_OPENROUTER_CHAIN` | *(auto)* | Pin the OpenRouter `:free` order (default `meta/muse-ember-1.1:free`) |
| `NUMES_OPENROUTER_REASONING` | `medium` | Effort sent when the caller names none; empty string disables |

## 🎯 Try it

```bash
# what's the proxy up to?  (free.pools carries one row per catalogue)
curl http://127.0.0.1:8787/status | jq '.free.pools,.retry'

# which free models actually answer, right now?  (both pools)
curl http://127.0.0.1:8787/ping | jq '.responded, .failed'

# …or just the OpenRouter pool
curl 'http://127.0.0.1:8787/ping?pool=openrouter' | jq '.results'

# a real free request
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"auto","max_tokens":1500,
       "messages":[{"role":"user","content":"Say PONG"}]}'
# → X-Numes-Free-Model: <which model answered>   X-Numes-Free-Pool: openrouter
#   X-Numes-Free-Round: 1   usage.cost: 0

# pin one request to the OpenRouter free model
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"meta/muse-ember-1.1:free","max_tokens":1500,
       "messages":[{"role":"user","content":"Say PONG"}]}'
```

## ⚠️ Honest limits

- **`$0` ≠ unlimited.** Free offers appear and vanish with provider prices; auto-discovery keeps the list current but cannot conjure capacity. If every free offer is gone, rounds keep failing *honestly*.
- **`$0` ≠ instant.** The free pool measured 50–85s to first token (short pings: ~3–8s). Set a generous `max_tokens` (1500+) — reasoning tokens eat the budget, and `max_tokens: 40` yields an empty answer with `finish_reason: "length"`.
- **`$0` ≠ private.** Providers declare their own data policies; read them before sending secrets. The proxy itself never logs your key or prompts.
- **The free catalogue shrinks.** On 27 Nov 2026 eight of the nine listed models answered (slowest 75s); by 5 Dec 2026 `GET /models` carried only **two** `:free` ids, and both answered in ~2.2s — the other eight now fail in about a second with `503 no provider` or `404 no endpoints`. `GET /ping` tells you which is which; its `suggestedChain` field is the latency-ranked order to paste into `NUMES_CHAIN` if you want to route that way.
- **A mandatory-reasoning free model still thinks.** `meta/muse-ember-1.1:free` refuses `reasoning.effort: "none"` with `400 Reasoning is mandatory for this endpoint`, and its thinking tokens are charged against `max_tokens`. Leave the default `medium` effort and a generous `max_tokens`; a 64-token cap yields an empty `content` with `finish_reason: "length"`.
- **OpenRouter can refuse the whole IP.** On 10 Dec 2026 `openrouter.ai` (site and API, keyed or not) answered `403 Access denied by security policy` from this machine for a while, so the pool's discovery found nothing. The pool then keeps its configured chain, `GET /ping` shows the `403`, and the Numes pool keeps serving — one blocked pool does not take the other down.
- **Not a Numes or DeepSeek product.** Independent glue, verified on DSH Desktop 0.2.2-rc.3 with a USD key on 17 Nov 2026. DSH rc.4/rc.5 only change server-side search and bug fixes, not the provider setup this repo documents.

## 🖼️ Visual tour

<table>
  <tr>
    <td align="center"><strong>Terminal</strong></td>
    <td align="center"><strong>DSH model picker (real screenshot)</strong></td>
    <td align="center"><strong>Settings tab (real screenshot)</strong></td>
  </tr>
  <tr>
    <td><img src="docs/assets/terminal.png" width="280" alt="Proxy terminal output: startup, /status JSON, cost guard"/></td>
    <td><img src="docs/assets/dsh-model-picker.png" width="280" alt="DSH model picker showing Numes free (auto-failover) selected"/></td>
    <td><img src="docs/assets/dsh-settings-numes-tab.png" width="280" alt="DSH Settings → Free Model Pools tab with live proxy status, pools, and Pin controls"/></td>
  </tr>
</table>

<sub>🛡️ `dsh-model-picker.png`, `dsh-model-list.png`, and `dsh-settings-numes-tab.png` are **real screenshots** from DSH Desktop 0.2.2-rc.5 showing the bundle-installed provider and the **Settings → Free Model Pools** tab. `terminal.png` and `flow.png` are illustrative mockups. SVG originals in [`docs/assets/`](docs/assets/).</sub>

---

## 📚 Everything else

| | |
|---|---|
| 🇷🇺 **Полный гайд (рекомендуется)** | [docs/SETUP.ru.md](docs/SETUP.ru.md) — от установки DSH до первого ответа, с разбором ошибок |
| 🇬🇧 Full setup guide | [docs/SETUP.md](docs/SETUP.md) — the same, in English |
| 🇨🇳 **中文全指南** | [docs/SETUP.zh.md](docs/SETUP.zh.md) — 完整安装、排错与 API 用法 |
| 🇨🇳 **中国人（README）** | [README.zh.md](README.zh.md) — 项目总览 |
| 🔧 Proxy reference | [tools/README.md](tools/README.md) — every env var, header, and behaviour |
| ⚙️ DSH config blocks | [configs/](configs/) — direct and proxy routes |
| 📦 DSH bundle | [`.dsh-plugin/manifest.json`](.dsh-plugin/manifest.json) + root `package.json` — `dsh plugin add github:wwewtech/numes-deepseek-harness` |
| 📋 Changelog | [CHANGELOG.md](CHANGELOG.md) — what changed in each version |
| 🛡️ Security & contributing | [SECURITY.md](SECURITY.md) · [CONTRIBUTING.md](CONTRIBUTING.md) |
| 🧪 **Examples** | [`examples/`](examples/) — curl, Python, PowerShell, Node, tool-calls |
| 📸 **Real screenshots** | [`dsh-model-picker.png`](docs/assets/dsh-model-picker.png) · [`dsh-model-list.png`](docs/assets/dsh-model-list.png) · [`dsh-settings-numes-tab.png`](docs/assets/dsh-settings-numes-tab.png) |
| ⚙️ **Settings tab** | [Settings → **Free Model Pools**](#-settings-tab-in-the-dsh-web-ui) — live status, pools, Pin, ping, copy actions |

## ✅ What CI checks

Every push runs [`.github/workflows/ci.yml`](.github/workflows/ci.yml), which verifies the claims made above rather than trusting them:

- the proxy parses, boots, and answers `/health` with a non-empty chain;
- the **paid-model guard really returns `400`** for a non-free id, before any network I/O;
- every relative Markdown link resolves;
- no Numes key (or GitHub token) is committed;
- each config lists only `:free` Numes ids;
- the source still contains the guard, `max_price`, backoff, `Retry-After`, discovery, and fatal-abort code the README advertises;
- the **root `package.json`** exports `./plugin` (`tools/dsh-plugin.mjs`), `cordis.patch.yml` mounts `numes-deepseek-harness/plugin` non-destructively (without clobbering `llm-pi-ai`), and `.dsh-plugin/manifest.json` + entry files resolve cleanly;
- **61 integration tests** (`tests/*.test.mjs`) covering the guard (including `author/model` slugs in JSON), `/health`, `/status`, `/v1/models`, chain override, unknown routes, bad JSON, the `/ping` surface (including `suggestedChain` ordering, truncation, `?concurrency`/`?timeout` clamping, `?pool=` narrowing, and log hygiene), CORS origin rules, mock-upstream end-to-end checks for SSE streaming (`stream: true`), mid-stream client abort, failover + `lastGood` stickiness, cross-pool failover, `Retry-After` rounds, same-model 429 retries with the configured backoff, `401` fatal abort, `413` body limits, `MAX_WAIT_MS`, the second pool's `max_price` merge and reasoning default, `tools/merge-providers.mjs` YAML preservation, and the Settings tab itself (`tests/client.test.mjs` renders `client.js` through a stub loader: both pool blocks, per-pool and global Ping controls, and an unreachable proxy that still renders), and `tools/dsh-plugin.mjs` dynamic catalogue sync (`$0 · N live` badges, cross-pool catalog entries, `llm/models-updated` events, tool-call repair, SSE chunking, and embedded proxy lifecycle).

Run the same checks locally:

```bash
node tools/check-repo.mjs
npm test
```

## 📄 License

[MIT](LICENSE). Not affiliated with DeepSeek or Numes. Applies Numes [ToS](https://numes.ai/legal/terms) and [AUP](https://numes.ai/legal/acceptable-use); no account automation, no quota evasion.
