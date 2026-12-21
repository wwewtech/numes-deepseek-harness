# Free-model failover proxy

Local OpenAI-compatible endpoint that tries every **`:free`** Numes model in turn until one answers — and if they all fail, waits and tries again with an exponential backoff, forever, instead of giving up.

```mermaid
flowchart LR
    Client["DSH / curl"] --> Proxy["127.0.0.1:8787<br/>numes-free-failover<br/>provider.max_price = 0 on every request"]
    Proxy -->|"one attempt per :free model"| Numes["Numes :free models"]
    Numes -->|"all failed"| Wait["wait 5s → 10s → … → 5m<br/>then retry"]
    Wait --> Proxy
```

## Why it exists

`:free` requests never fall back to a paid endpoint — that is the guarantee that keeps them at $0. The cost of that guarantee is that a single unavailable free pool returns `503 provider_unavailable` and the turn fails. This proxy turns both dead ends into "keep trying":

1. **Failover** moves to the next free model when one fails.
2. **Retry rounds** wait out a fully exhausted free pool: every round walks the whole chain again, spaced `5s → 10s → 15s → 30s → 1m → 2m → 5m`, then every 5 minutes forever. A temporarily exhausted pool recovers without the caller doing anything.
3. **Auto-discovery** refreshes the free-model list from `GET /models` every 5 minutes, so a removed free offer disappears from routing and a newly free model joins it — no config edits.

**It never routes to a paid model.** The free guard is doubled:

- every candidate must end with `:free` — enforced on the configured chain *and* per-request overrides, with a `400` before any traffic leaves your machine;
- every request carries `provider.max_price {prompt: 0, completion: 0}`, Numes's own per-request price cap, so even a catalogue mistake cannot route a call to a paid endpoint. A `:free` request never falls back to a paid endpoint anyway.

There is no path to a charge.

## Requirements

- Node.js 18+ (uses built-in `fetch`).
- A Numes inference key in `NUMES_API_KEY`, or already stored by DSH at `~/.dsh/.credentials.yaml` (the script reads it automatically; the value is never logged).

No packages to install.

## Run

```powershell
# Windows PowerShell
node tools\numes-free-failover.mjs
```

```bash
# macOS / Linux
node tools/numes-free-failover.mjs
```

Expected output:

```text
2026-11-17T18:27:06.713Z listening on http://127.0.0.1:8787 (chain of 9 free models)
2026-11-17T18:27:06.716Z retry rounds: backoff 5s → 10s → 15s → 30s → 60s → 120s → 300s → then 300s forever, max rounds ∞
```

Leave it running in its own terminal window. Stop with `Ctrl+C`.

## Connect DSH to it

**Easiest (dynamic UI updates, no placeholder key):** install the repo as a DSH bundle (`dsh plugin --profile desktop add github:wwewtech/numes-deepseek-harness`). Its plugin ([`tools/dsh-plugin.mjs`](dsh-plugin.mjs)) automatically attaches to this proxy on `127.0.0.1:8787` when running — or starts an embedded failover proxy in-process if not — and refreshes DSH's model picker live via `llm/models-updated`.

**Or connect manually via `llm-pi-ai`:** add a second provider that points at the proxy instead of at Numes. See [`../configs/numes-failover.patch.yml`](../configs/numes-failover.patch.yml), or in the GUI use **Settings → Models → Add model provider → Custom model API**:

| Field | Value |
| --- | --- |
| Provider ID | `numes-free` |
| Base URL | `http://127.0.0.1:8787/v1` |
| Protocol | OpenAI Chat Completions |
| API key | any non-empty placeholder, e.g. `local-proxy` |

The placeholder is only required because the adapter wants a credential; the real Numes key stays inside the proxy process.

Keep the original `numes` provider for direct `:free` access if you want it, and pick the `numes-free` models when you want automatic failover and retries.

## Endpoints

| Route | Purpose |
| --- | --- |
| `POST /v1/chat/completions` | Chat completion with failover + retry rounds (streaming and non-streaming) |
| `GET /v1/models` | The current (live-discovered) chain, so discovery in DSH succeeds |
| `GET /health` | `lastGood`, current chain, backoff, counters — machine-readable |
| `GET /status` | One-glance status: what we route to, the free guard, retry state |
| `GET /ping` | Probe every free model and report which ones answer |

## Request headers (optional)

| Header | Effect |
| --- | --- |
| `X-Numes-Chain` | Comma-separated model IDs to try instead of the default chain (each must end `:free`) |
| `X-Numes-Force-Model` | Try exactly one model, no failover (must end `:free`) |
| `X-Numes-Max-Rounds` | Give up after this many rounds for this request (`0` = never stop) |

## Response headers

| Header | Meaning |
| --- | --- |
| `X-Numes-Free-Model` | Which model actually answered |
| `X-Numes-Free-Attempts` | Total tries across all rounds (2 = one failover) |
| `X-Numes-Free-Round` | Which round succeeded (1 = immediate) |

## Pinging every model

`GET /ping` answers "which free models actually work?" in one call. It sends one 1-token chat completion to each model in the active chain (a few at a time) and reports who answered:

```powershell
Invoke-RestMethod http://127.0.0.1:8787/ping |
  Select-Object -ExpandProperty results |
  Select-Object model, ok, status, latencyMs | Format-Table -AutoSize
```

Results from Nov 27 2026 against the then nine-model catalogue, trimmed to the interesting columns and sorted the way the endpoint returns them:

| model | ok | status | latencyMs |
| --- | --- | --- | --- |
| `z-ai/glm-5.3:free` | yes | 200 | 2509 |
| `nvidia/nemotron-3-ultra-550b-a55b:free` | yes | 200 | 2651 |
| `deepseek/deepseek-v4.1-flash:free` | yes | 200 | 3675 |
| `moonshotai/kimi-k3.1-pro:free` | yes | 200 | 13023 |
| `z-ai/glm-5.3-flash:free` | yes | 200 | 15289 |
| `dealignai/deepseek-v4.1-flash-uncensored-fp8:free` | yes | 200 | 11911 |
| `uniboshi/kimi-k3-abliterated-v1:free` | yes | 200 | 24009 |
| `dealignai/glm-5.3-flash-uncensored-fp8:free` | yes | 200 | 75107 |
| `dealignai/glm-5.3-uncensored-fp8:free` | no | 0 | 120009 |

**Eight answer, one does not.** The dead one is the third dealign mirror, which produced nothing even when the deadline was raised to 120s — every other model did answer, the slowest after 75s. That gap is why the default deadline is 60s rather than the 20s this route started at: a slow-but-alive model should be reported as slow, not as broken.

### The free catalogue shrank hard (checked again on 5 Dec 2026)

The offer set is not stable, and the probe is how you find out. On 5 December 2026 `GET /models` listed 334 ids and only **two** carried `:free`:

```text
amazon/ergo-1.0:free
deepseek/deepseek-v4.1-flash:free
```

Both answered: 2.2s and 2.2s. The eight November ids that no longer exist as free offers fail in about a second rather than hanging — six with `503 no provider is available`, two with `404 no endpoints found for this model`:

| model | status | what the platform says |
| --- | --- | --- |
| `moonshotai/kimi-k3.1-pro:free` | 503 | no provider is available |
| `z-ai/glm-5.3:free` | 503 | no provider is available |
| `z-ai/glm-5.3-flash:free` | 503 | no provider is available |
| `uniboshi/kimi-k3-abliterated-v1:free` | 503 | no provider is available |
| `dealignai/glm-5.3-flash-uncensored-fp8:free` | 503 | no provider is available |
| `dealignai/glm-5.3-uncensored-fp8:free` | 503 | no provider is available |
| `dealignai/deepseek-v4.1-flash-uncensored-fp8:free` | 404 | no endpoints found |
| `nvidia/nemotron-3-ultra-550b-a55b:free` | 404 | no endpoints found |

Two runs nine hours apart returned the identical verdict, and the same result came back with `?timeout=600000&concurrency=32`, so this was not a deadline problem. Auto-discovery had already dropped these ids from routing; the probe is what tells you *why* — "gone from the catalogue" reads very differently from "still listed, no capacity".

Query parameters:

| Parameter | Effect |
| --- | --- |
| `?model=id:free` | Probe only this model (repeatable, comma lists accepted). Non-`:free` ids are refused exactly like chats. |
| `?concurrency=4` | How many models to probe at once (clamped to 32) |
| `?timeout=120000` | Per-model deadline in ms (clamped to 10 minutes) |
| `?discover=0` | Skip the catalogue refresh that precedes a full-catalogue ping |

The response always carries HTTP 200 — the report is the answer, not the status line:

```json
{
  "ok": false,
  "checked": 2,
  "total": 2,
  "truncated": false,
  "pinned": true,
  "concurrency": 4,
  "timeoutMs": 60000,
  "responded": ["z-ai/glm-5.3:free"],
  "failed": ["dealignai/glm-5.3-uncensored-fp8:free"],
  "results": [
    { "model": "z-ai/glm-5.3:free", "ok": true, "status": 200, "latencyMs": 2509 },
    { "model": "dealignai/glm-5.3-uncensored-fp8:free", "ok": false, "status": 0,
      "latencyMs": 60009, "error": "no response within 60000 ms", "fatal": false,
      "retryAfterMs": null }
  ],
  "suggestedChain": ["z-ai/glm-5.3:free", "dealignai/glm-5.3-uncensored-fp8:free"],
  "durationMs": 60215,
  "at": "2026-11-27T12:00:00.000Z",
  "note": "each probe is one 1-token chat completion: a free model that answers is routed-ready, a failed probe costs nothing"
}
```

`results` is ordered best-first (answering models by latency, then failures), and `suggestedChain` carries that order as a plain id list. The proxy does **not** silently reorder the live chain from a probe — pin `suggestedChain` into `NUMES_CHAIN` if that is the order you want. Probes go through the same `attempt()` path as chats: the `:free` guard and the zero `max_price` cap apply, so a probe can never be routed to a paid endpoint. Probe counters are tracked separately (`pings`, `pingFailures`) and do not pollute the chat statistics `/status` reports.

This is a health check, not a load test: four probes at a time on a free key is a modest load, and each probe costs nothing because it delivers one token of output.

### Tool-only endpoints are not dead

A few free models answer only tool-calling requests — `scaledown/toolcall:free` on OpenRouter is one — and refuse a plain chat with `400 The toolcall model requires a non-empty 'tools' array`. A 1-token chat probe cannot exercise those, so reporting them under `failed` would claim a working model is broken. They are listed separately instead:

```json
{
  "ok": true,
  "responded": ["deepseek/deepseek-v4.1-flash:free"],
  "failed": [],
  "incompatible": ["scaledown/toolcall:free"],
  "results": [
    { "model": "scaledown/toolcall:free", "ok": false, "status": 400,
      "probe": "incompatible",
      "reason": "this endpoint requires a non-empty tools array; a plain chat probe cannot exercise it" }
  ]
}
```

`ok` ignores them, the failure counter does not count them, and a real chat request with `tools` still routes to them normally. `NUMES_PROXY_PING_MAX_MODELS` and `?model=` work unchanged.

## Behaviour worth knowing

- **Empty answer with a small output cap.** The free models reason by default and reasoning tokens count toward `max_tokens`. With `max_tokens: 40` a reply came back as `finish_reason: "length"` with empty `content` and 40 reasoning tokens. Use a generous cap (1500+), or send `reasoning: {"effort": "none"}`, which produced `PONG` with 0 reasoning tokens in testing.
- **Sticky:** the last model that worked is tried first on the next request, so a healthy model is not re-probed every time.
- **Retries never hammer a dead account.** Numes errors that mean "the key or funds are the problem" (`401` invalid credentials, `402` insufficient credits, `403` forbidden) abort the rounds immediately with a clear message — waiting cannot fix a rejected key. `503 no provider` moves straight to the next model: the offer is gone or has no capacity. `429 rate limited` is different — the model exists and its shared free capacity is busy — so the proxy waits it out **on the same model first**: ten widening gaps by default, `1s → 2s → 3s → 5s → 8s → 13s → 20s → 30s → 45s → 60s` (`NUMES_PROXY_429_BACKOFF_MS`), before spending another offer's quota on it. A `Retry-After` hint larger than the gap always wins.
- **A proxy that is not up yet is not a failed turn.** The DSH plugin talks to the proxy over HTTP, so "proxy restarting" and "proxy crashed" look identical: `fetch failed`. The plugin treats that as transient and retries on the same ten-gap schedule (`NUMES_PLUGIN_TRANSPORT_BACKOFF_MS`, ~3 minutes) before surfacing `TRANSPORT`, and its `providerRetryPolicy()` reports the same schedule so DSH does not apply a shorter one of its own. A real HTTP answer from the proxy — including `401`, `429` or `503` — is never retried at this layer, because the proxy already owns that policy.
- **`Retry-After` is honoured.** Numes rate limits answer `429 rate_limited` and overload answers `503 service_unavailable` with a `Retry-After` hint (seconds or an HTTP-date, usually 2 seconds). The proxy reads it and waits the larger of the hint and its own backoff (never less than `NUMES_PROXY_MIN_BACKOFF_MS`). A rate-limited request does not consume its `X-Request-Id`, and failed attempts are never charged (no output, no charge), so waiting costs nothing.
- **The catalogue keeps itself current.** `GET /models` is re-read every 5 minutes (default). A free offer that disappears stops being tried; a model that gains a `:free` entry joins the chain automatically. A failure keeps the last good list; discovery never blocks or kills requests. Setting `NUMES_CHAIN` pins your own order and makes discovery informational.
- **Streaming:** once the first byte arrives, output is piped straight through. Failover cannot happen after partial output — restarting mid-answer would corrupt it, and tool effects may already have run. A stalled stream is closed by the idle watchdog.
- **Failures are free.** Per the [Principles](https://numes.ai/docs/principles): "a request that fails without delivering output to you isn't charged". Only delivered output is charged, and here it always comes from a `:free` endpoint.
- **Disconnects stop everything.** If the caller (DSH) disconnects mid-rounds, the proxy aborts attempts and backoff promptly rather than retrying to a dead connection.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `NUMES_PROXY_PORT` | `8787` | Listen port on `127.0.0.1` |
| `NUMES_CHAIN` | the nine `:free` IDs | Comma-separated failover order (each must end `:free`) |
| `NUMES_UPSTREAM` | `https://api.numes.ai/api/v1` | Upstream base URL |
| `NUMES_PROXY_HEADER_TIMEOUT_MS` | `180000` | First-byte deadline per attempt |
| `NUMES_PROXY_BODY_TIMEOUT_MS` | `300000` | Overall deadline, non-streaming |
| `NUMES_PROXY_IDLE_TIMEOUT_MS` | `120000` | Stalled-stream watchdog |
| `NUMES_PROXY_BACKOFF_MS` | `5000,10000,15000,30000,60000,120000,300000` | Round delays; the last value repeats forever |
| `NUMES_PROXY_429_BACKOFF_MS` | `1000,2000,3000,5000,8000,13000,20000,30000,45000,60000` | Same-model retries when a model answers `429` (10 by default) |
| `NUMES_PLUGIN_TRANSPORT_BACKOFF_MS` | same ten-gap schedule | Plugin only: retries when the local proxy cannot be reached at all (`fetch failed`), e.g. while it restarts |
| `NUMES_PLUGIN_SYNC_MS` | `60000` | Plugin only: catalogue resync interval (minimum 5000) |
| `NUMES_PROXY_MAX_ROUNDS` | `0` | Give up after N rounds (`0` = never) |
| `NUMES_PROXY_DISCOVERY_MS` | `300000` | Refresh the free-model catalogue from `GET /models` every N ms (`0` disables) |
| `NUMES_PROXY_MIN_BACKOFF_MS` | `1000` | Floor for `Retry-After`-aware waits |
| `NUMES_PROXY_MAX_WAIT_MS` | `900000` | Total request lifetime cap across all rounds (`0` disables) |
| `NUMES_PROXY_MAX_BODY_BYTES` | `33554432` | Max request body size (32 MiB); larger bodies are rejected |
| `NUMES_PROXY_PING_TIMEOUT_MS` | `60000` | Per-model deadline for `GET /ping` |
| `NUMES_PROXY_PING_CONCURRENCY` | `4` | Models probed in parallel by `GET /ping` |
| `NUMES_PROXY_PING_MAX_MODELS` | `40` | Max models probed per `GET /ping` call |

The default chain is the nine `:free` entries observed on 17 November 2026 — but with auto-discovery on (the default) it is only the fallback until the first `GET /models` succeeds, after which routing always uses the live list. Setting `NUMES_CHAIN` pins your own order instead.

The default backoff (5s → 10s → 15s → 30s → 1m → 2m → 5m → 5m forever) matches the observed behaviour of the free pool: short blips recover in seconds, exhausted capacity recovers in minutes. Free endpoints legitimately need 50–85 s before first output, so the per-attempt timeouts (180 s / 300 s) must stay generous.

## Verify it yourself

```powershell
# health, chain, backoff and counters
Invoke-RestMethod http://127.0.0.1:8787/health

# one real request; the headers name the model that answered
$body = @{ model='auto'; messages=@(@{role='user';content='Reply with one word: PONG'}) } | ConvertTo-Json -Depth 5
$r = Invoke-WebRequest http://127.0.0.1:8787/v1/chat/completions -Method POST -ContentType 'application/json' -Body $body -TimeoutSec 300 -UseBasicParsing
$r.Headers['X-Numes-Free-Model']
($r.Content | ConvertFrom-Json).usage.cost    # 0

# the paid-model guard in action
$dead = Invoke-WebRequest http://127.0.0.1:8787/v1/chat/completions -Method POST -Headers @{'X-Numes-Force-Model'='moonshotai/kimi-k3.1-pro'} -ContentType 'application/json' -Body $body -TimeoutSec 30 -UseBasicParsing -SkipHttpErrorCheck
$dead.StatusCode   # 400
($dead.Content | ConvertFrom-Json).error.message   # refusing non-free model ...
```

## A second free pool (OpenRouter)

The proxy can front more than one free catalogue at once. Mount a second pool by
storing an OpenRouter key — no other configuration is required:

```sh
export NUMES_OPENROUTER_KEY=sk-or-...        # or OPENROUTER_API_KEY
# or add `OPENROUTER_API_KEY:` under `refs:` in ~/.dsh/.credentials.yaml
```

Without a key the pool is not mounted at all: `/health` reports a single pool and
routing is exactly the Numes-only behaviour described above. With a key:

| Variable | Default | Meaning |
| --- | --- | --- |
| `NUMES_OPENROUTER_KEY` | *(none)* | OpenRouter key; falls back to `OPENROUTER_API_KEY`, then `refs.OPENROUTER_API_KEY` |
| `NUMES_OPENROUTER_UPSTREAM` | `https://openrouter.ai/api/v1` | Pool base URL |
| `NUMES_OPENROUTER_CHAIN` | `meta/muse-ember-1.1:free` | Pinned chain for this pool (auto-discovery replaces it otherwise) |
| `NUMES_OPENROUTER_REASONING` | `medium` | Reasoning effort filled in when the caller names none; `""` disables |
| `NUMES_OPENROUTER_DISABLED` | *(unset)* | `1` never mounts the pool, even with a key stored — used by tests and single-pool setups |

Both pools share one guard, one retry schedule and one set of counters: a
`:free` id from either catalogue is probed by `GET /ping`, retried by the same
rounds, and can never be routed to a paid endpoint. The default order is
Numes-first with OpenRouter appended, so adding the pool cannot change where a
request goes when Numes can still serve it:

```bash
curl -s http://127.0.0.1:8787/health | jq '.pools[] | {id, chain: (.chain|length)}'
curl -s "http://127.0.0.1:8787/ping?pool=openrouter" | jq '.responded, .failed'
```

`/ping` accepts `?pool=numes|openrouter` to probe one pool, and every result
carries a `pool` field so a report tells you which catalogue answered.

## Security

- Binds to `127.0.0.1` only; it is not reachable from your network.
- Holds the Numes key in memory and sends it only to the configured upstream.
- Logs model IDs and error text, never the key or full prompts.
- No account creation, no captcha handling, no rate-limit evasion: a `429` is passed through with its `Retry-After` semantics intact.

## Limitations

- **Not a scheduler.** It serialises nothing; concurrent requests each run their own chain.
- **Not persistent.** `lastGood` and counters reset when the process restarts.
- **Does not make free pools reliable.** It converts "fail fast" into "wait and try again", which is what an exhausted pool needs — but if Numes removes every free offer, retry rounds keep failing honestly.
- **Untested against paid routes on purpose** — the `:free` guard makes a paid route impossible, which is the point.
