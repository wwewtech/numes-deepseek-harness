# Changelog

All notable changes to this project. Format follows [Keep a Changelog](https://keepachangelog.com/), versioning follows [SemVer](https://semver.org/).

## [1.6.6] — 2026-12-11

### Fixed

- **`GET /ping` no longer calls a tool-only endpoint dead.** Some free models answer only tool-calling requests and refuse a plain chat with `400 … requires a non-empty 'tools' array` (`scaledown/toolcall:free` on OpenRouter does exactly this). A 1-token chat probe cannot exercise them, so they were listed under `failed` even though a normal chat with tools reaches them. They now carry `probe: "incompatible"` with a `reason`, appear in a separate `incompatible` list, are excluded from `failed`, from the `ok` verdict and from `stats.pingFailures` (counted as `stats.pingIncompatible` instead). Verified against the live endpoint: the model answers a real chat with `200` while `/ping` reports `incompatible`.

## [1.6.5] — 2026-12-11

### Added

- **The Settings tab is tested, not just written.** `tests/client.test.mjs` loads the shipped `client.js` through a stub `window.__ModuleLoader__` and a minimal React, runs its mount effects against a mocked proxy, and asserts on the tree: both pool blocks with their model ids and upstreams, one **Ping** per pool plus **Ping all free models**, and an unreachable proxy that still renders instead of throwing. The tab is the only part of the bundle a user sees, so leaving it unrendered was the last untested surface.

### Fixed

- **A transient OpenRouter `403` no longer ends the request.** Observed live: a pinned `meta/muse-ember-1.1:free` request failed with `fatal error 403: stopping rounds`, and the identical request succeeded ten seconds later. Numes uses `403` for a forbidden account; OpenRouter answers `403 Access denied by security policy` from Cloudflare on the edge. Fatality is now per pool (`fatalStatuses`): Numes keeps `401/402/403`, OpenRouter keeps `401/402` and retries `403`. A regression test asserts both directions — the OpenRouter `403` is retried into a `200`, and a Numes `403` still ends the request.

### Changed

- **The duplicate OpenRouter route was removed from the profile.** The static `llm-pi-ai` route listed exactly one model, so the picker showed `meta/muse-ember-1.1:free` twice — once plain, once with failover. The pool row is strictly better (retries, `/ping`, Settings controls), so the static route is gone and the model appears once.

## [1.6.4] — 2026-12-11

### Changed

- **The Settings tab shows pools, not one flat list.** The panel is now "Free Model Pools": a Pools stat, one block per mounted pool (label, `$0` count, pinned flag, upstream) and a per-model ping verdict (latency or failure status), with **Ping** per pool or **Ping all free models**. Matches the `?pool=` parameter the proxy accepts.
- **README documents the cross-pool model.** The architecture diagram shows both upstreams, a "Free pools" table covers when each pool mounts, and the routing rule (Numes first, per-pool sticky `lastGood`) plus the five `NUMES_OPENROUTER_*` variables are listed.

## [1.6.3] — 2026-12-10

### Added

- **Optional second free pool (OpenRouter).** The proxy now routes across more than one free catalogue. Storing an OpenRouter key (`NUMES_OPENROUTER_KEY`, `OPENROUTER_API_KEY`, or `refs.OPENROUTER_API_KEY` in DSH's credential file) mounts a second pool; without a key nothing changes and routing stays Numes-only. Both pools share one `:free` guard, one retry schedule and one set of counters, and the default order is Numes-first with OpenRouter appended, so adding the pool cannot move a request that Numes can still serve. `/health` and `/status` report per-pool chains, freshness and `lastGood`; `GET /ping` gains `?pool=numes|openrouter` and stamps a `pool` field on every result. `NUMES_OPENROUTER_DISABLED=1` keeps the pool off even when a key is stored. Documented in `tools/README.md`.

### Fixed

- **`numes proxy unreachable … fetch failed` no longer ends the turn.** The plugin's `stream()` did a single `fetch` against the local proxy, so a proxy that was still booting or restarting surfaced as an immediate `TRANSPORT` failure — the same symptom as a crashed proxy, but self-healing within seconds. Transport failures are now retried on the same ten-gap schedule used for 429 (`1s → 2s → 3s → 5s → 8s → 13s → 20s → 30s → 45s → 60s`, `NUMES_PLUGIN_TRANSPORT_BACKOFF_MS`), aborting immediately on client cancellation. `providerRetryPolicy()` now reports that schedule to DSH instead of the previous `maxRetries: 1` / `maxDelayMs: 3000`, so the host does not impose a shorter one. Real HTTP answers from the proxy (`401`/`429`/`503`) are still not retried at this layer. A regression test starts the proxy in the middle of the retry window and asserts the call reaches it instead of failing transport.

### Changed

- **`429` no longer abandons the model that answered it.** A rate limit means the model exists and its shared free capacity is momentarily busy — switching to the next model just spends another offer's quota and usually 429s too. The proxy now retries **the same model** with ten widening gaps, `1s → 2s → 3s → 5s → 8s → 13s → 20s → 30s → 45s → 60s` (`NUMES_PROXY_429_BACKOFF_MS`, ~3 minutes end to end), before moving down the chain. A `Retry-After` hint larger than the gap always wins, the request-lifetime cap still applies, and retries are counted in `stats.rateLimited429` and reported by `/status` under `retry.rateLimit429BackoffMs`. `503` behaviour is unchanged: no capacity means move on immediately.

## [1.6.2] — 2026-12-10

### Added

- **`.github/CODEOWNERS`** names the maintainer for every path; `check-repo.mjs` verifies it exists.

### Removed

- `publishConfig` in `package.json` claimed an npm registry the package was never published to (the name is still unclaimed). Use the git/DSH-bundle install path; nothing pointed at npm.

The v1.6.1 tag was cut before these changes, so its tarball still carried the `publishConfig` field and had no `CODEOWNERS`. This release is the artifact that matches `master`.

## [1.6.1] — 2026-12-10

### Security

- **The proxy no longer reflects an arbitrary `Origin`.** `Access-Control-Allow-Origin` is sent only for loopback origins (`http://127.0.0.1[:port]`, `http://localhost[:port]`, `http://[::1][:port]`); anything else gets no grant and is refused at preflight with `403`. Previously `req.headers.origin` was reflected verbatim, so any website a user visited could read `/status` and drive `POST /v1/chat/completions` through the local proxy — spending the free quota from a page the user merely opened. Cross-origin `POST` is no longer advertised; the Settings tab only needs `GET`.

### Added

- **Release artifacts** — a tag-triggered `release.yml` now attaches a `numes-deepseek-harness-<tag>.tar.gz` plus `SHA256SUMS` to the GitHub release. Every previous release had zero assets.
- **CI matrix** — the workflow now runs on Node 18, 20 and 22, matching `engines.node >=18` instead of only testing the middle of the range.

### Fixed

- Integration test count in `README.md` and `README.zh.md` said 31 while the suite had grown to 44.
- **The first v1.6.1 tarball embedded itself** (`./dist/` inside the archive, which also broke its own checksum) because `release.yml` built into a directory it then archived. The builder now writes to `$RUNNER_TEMP`, refuses to publish an archive containing `dist/`, and derives release notes from the matching CHANGELOG section via `tools/release-notes.cjs` (the initial body was the placeholder "See CHANGELOG.md…"). `check-repo.mjs` gains a release-tooling section so this cannot regress.

## [1.6.0] — 2026-12-08

### Added

- **Settings tab in the DSH Web UI (`client.js`, `exports["./client"]`)** — a proper `settings.section` contribution titled **Numes Free** with live proxy status, model inventory, stats, routing details, Pin controls, one-click copy buttons, and a 5 s auto-refresh. Uses the host theme tokens and `dsh.client.inject` only; no duplicated React or iframe.
- **New package root entry (`index.mjs`)** — re-exports the Cordis plugin (`apply`, `name`, `inject`) and proxy helpers (`createProxy`, `assertFree`, `resolveKey`) from the bare package specifier. Required because DSH's client-modules resolves `dsh.client` through `exactPackageSpecifier()`, which rejects subpath rows such as `numes-deepseek-harness/plugin`.
- **CORS headers on the proxy** — loopback browser clients (the Settings tab, dashboards) can now call `/health`, `/status`, `/v1/models`, and `/v1/chat/completions` directly. Preflight `OPTIONS` requests return `204`; `Access-Control-Allow-Origin` reflects the caller's origin.
- **Real screenshot** of the new Settings tab in `docs/assets/dsh-settings-numes-tab.png`.

### Changed

- **`cordis.patch.yml` row now uses the bare package name** (`name: "numes-deepseek-harness"` instead of `numes-deepseek-harness/plugin`) so `dsh.client` is discovered and the browser bundle is served under `/plugins`. The row remains a non-destructive `insert:` and never touches `llm-pi-ai`.
- **`package.json` exports** — `.` now points to `./index.mjs`; `./proxy` points to `./tools/numes-free-failover.mjs`; `./plugin` is preserved as an explicit alias; `./client` added; `files` includes `index.mjs` and `client.js`.
- **CI validates the client bundle** — `tools/check-repo.mjs` now checks `client.js`, the `dsh.client` declaration, locale metadata, the bare package row, and the new root entry.

### Fixed

- Settings tab no longer fails to load: client bundle was absent from `__DSH_BOOT__` because the Loader row used a subpath specifier.

## [1.5.0] — 2026-12-06

### Added

- **Native dynamic DSH plugin (`tools/dsh-plugin.mjs`, exported as `numes-deepseek-harness/plugin`)** — registers `numes-free` directly via `ctx.llm.registerAdapter(['numes-free'], ...)` (`inject = ['llm']`), working across DSH `0.2.2-rc.x` and `0.2.3+`.
- **Live UI/UX model picker synchronization** — watches `/v1/models` and emits `llm/models-updated` on catalogue changes so `numes-free-auto` (`$0 · N live` badge) and every currently live `:free` model update live in DSH's composer picker and `/model` popup without restarting DSH.
- **Standalone proxy attach + embedded auto-proxy fallback** — connects automatically to a running `127.0.0.1:8787` (`NUMES_PROXY_PORT`) daemon or starts an in-process embedded proxy via `createProxy({ port: 0, unref: true })` using `NUMES_API_KEY`, `$DSH_HOME/.credentials.yaml`, or DSH's `credentials` service (no placeholder API key needed).
- **5 new tests (`tests/proxy.test.mjs`, now 31 total)** — covers `buildCatalogEntries` (`:free` filtering, deduplication, `$0 · N live` badges), `repairToolPairing` / `toOpenAiMessages`, `sseToStreamChunks` (reasoning, text, split tool calls, usage, finish reasons), and `apply()` lifecycle (external attach, `llm/models-updated` deduplication, embedded fallback, duplicate-adapter guard, and HTTP SSE + `401` `AUTH` mapping).

### Changed

- **Non-destructive DSH bundle (`cordis.patch.yml` & `package.json`)** — switched `cordis.patch.yml` from overriding `- id: llm-pi-ai` (which could wipe existing user providers) to `- insert: { after: llm } plugin: { name: "numes-deepseek-harness/plugin" }`, exported `./plugin` in `package.json`, and updated `tools/check-repo.mjs` to validate the new bundle layout.
- **`tools/numes-free-failover.mjs` `createProxy()` refactor** — exported `createProxy()`, `assertFree`, and `resolveKey`; enriched `GET /v1/models` entries with `name`, `context_window`, and `max_tokens`; added `onDiscovery`, `unref`, `boundPort` reporting, and `closeAllConnections()`.
- **Updated EN/RU/ZH docs & setup guides** — documented dynamic bundle installation, non-destructive `llm-pi-ai` coexistence, and migration from static `numes-free` entries.

## [1.4.2] — 2026-12-06

### Fixed

- **`tools/merge-providers.mjs` YAML indentation & inline values** — fixed an indentation bug where preserved providers' child keys were shifted onto the same column as the provider name, preserved inline mappings like `{}`, added `--help` / flag-value validation, and exported helpers for unit testing.
- **JSON `model` free-guard & lifetime cap edges** — an explicit `author/model` slug without `:free` in the JSON body is now rejected with `400` even without `X-Numes-Force-Model` (and an explicit `:free` slug is tried first); fixed a listener leak in `handlePing`; ensured `MAX_WAIT_MS` exits cleanly when remaining budget is below `MIN_BACKOFF_MS`.
- **Healthcheck workflow permissions & cleanup** — added `issues: write` to `.github/workflows/free-healthcheck.yml` so scheduled failure issue creation does not fail with 403, and added `trap` cleanup for smoke-test background processes in `ci.yml` and `free-healthcheck.yml`.
- **Square plugin icon** — replaced the duplicated wide `900×240` banner in `assets/logo.svg` with a dedicated `256×256` square emblem for DSH Plugin Manager.

### Added

- **Dependabot & Contributor Covenant 2.1** — added `.github/dependabot.yml` for weekly `github-actions` updates and expanded `CODE_OF_CONDUCT.md` to full Contributor Covenant 2.1 with private vulnerability reporting instructions.
- **5 more tests (`tests/proxy.test.mjs`, now 26 total)** — covers JSON-body `author/model` guard & `:free` priority, mid-stream client abort, and `tools/merge-providers.mjs` YAML preservation + `--help`.

## [1.4.1] — 2026-12-06

### Fixed

- **Streaming (`stream: true`) pass-through** — `attempt()` previously returned without `res` on streaming requests, causing `r.res.body.getReader()` to throw after HTTP 200 headers were already sent. Now returns the response stream, keeps client-abort cancellation wired for the full stream lifetime, guards `drain` against closed sockets, and avoids `ERR_HTTP_HEADERS_SENT` in `sendJson()`.
- **Oversize-body `413` delivery** — `readBody()` previously called `req.destroy()` before `sendJson()` wrote the `413` reply, resetting the shared socket mid-flight; it now pauses the request stream, rejects early on oversized `Content-Length`, and sends `413` with `Connection: close`.
- **Example scripts** — fixed a Python docstring syntax error (`"""`) in `examples/node.mjs` and added SSE parsing for `-Stream` in `examples/powershell.ps1`.
- **Proxy robustness** — `resolveKey()` strips optional YAML quotes in `~/.dsh/.credentials.yaml`, route matching uses `url.pathname` (so query strings don't 404), `X-Numes-Force-Model` trims whitespace, `discoverFreeModels()` records `0`-model snapshots in `/status`, and numeric env vars safely handle invalid values.
- **Docs & templates** — updated `README.zh.md` (bundle warning, all 15 env vars, real DSH screenshot, CI test list), fixed the English `docs/SETUP.md` link in `README.md`, fixed the missing `models:` key in `docs/SETUP.md` snippet, aligned `docs/SETUP.zh.md`, merged duplicate `Retry-After` text in `tools/README.md`, and un-hardcoded the test count in `.github/pull_request_template.md`.

### Added

- **Mock-upstream end-to-end tests (`tests/proxy.test.mjs`)** — expanded from 13 to 21 offline tests covering auto-discovery filtering, failover + `provider.max_price` merge + `lastGood` stickiness, SSE streaming (`stream: true`), `429 Retry-After` recovery rounds, `401` fatal abort, `413` body-size rejection, `NUMES_PROXY_MAX_WAIT_MS` lifetime cap, and `GET /ping` truncation & `suggestedChain` sorting.
- **Repository check hardening (`tools/check-repo.mjs`)** — checks JS syntax (`node --check`) on every `.mjs` file, enforces version parity between `package.json` and `.dsh-plugin/manifest.json`, and checks EN/RU/ZH README cross-links.

## [1.4.0] — 2026-12-06

### Added

- **`GET /ping` (also `/v1/ping`)** — probe every free model in one call and report which answer. One 1-token chat per model, 4 in parallel by default, each under its own deadline; the reply is always HTTP 200 with `ok`, `checked`, `total`, `truncated`, `responded`, `failed`, `results[]` (model, ok, status, latencyMs, error), `suggestedChain` and `durationMs`. Parameters: `?model=id:free[,…]` (repeatable; non-`:free` ids refused by the same guard as chats), `?concurrency=4` (clamped to 32), `?timeout=ms` (clamped to 10 min), `?discover=0` to skip the catalogue refresh. Probes run through the same `attempt()` as chats, so the `:free` guard and the zero `max_price` cap still hold and nothing can be routed to a paid endpoint; probe counters (`pings`, `pingFailures`) are kept apart from the chat statistics `/status` reports. No key or prompt text is logged. Integration tests cover shape, the suggested order, concurrency/timeout clamping, the free guard, the pinned-catalogue path and log hygiene.
- **Ping honesty fixes** — `truncated` now means "models were omitted" (it previously never fired, comparing a probe count with the already-probed list); `total` reports the full catalogue size before the `NUMES_PROXY_PING_MAX_MODELS` cap. `?concurrency` is clamped to 32 and `?timeout` to 10 minutes so a typo cannot open an unbounded fan-out or stall a caller for hours. Probes no longer stop after `timeoutMs × 4` of wall clock (which silently skipped models on long sweeps), and a full-catalogue ping now really refreshes the catalogue first unless `?discover=0` is given — previously the refresh only ran when the chain was empty.
- **Request-body limits** — `NUMES_PROXY_MAX_BODY_BYTES` (default 32 MiB) caps the request body; oversize bodies are rejected with `413` before any upstream call, and a stalled upload is cut by a read deadline instead of leaking a socket. `NUMES_PROXY_MAX_WAIT_MS` (default 900 s) caps the total request lifetime across all retry rounds, so an unlucky client can never sit in an endless wait.
- **Graceful shutdown** — `SIGINT`/`SIGTERM` now close the listener, drain in-flight requests and exit cleanly with a 3 s forced-exit backstop instead of being killed mid-request.
- **`tools/merge-providers.mjs`** — generates a `--patch` overlay preserving every provider already configured on a profile's `llm-pi-ai` row while adding `numes-free`. For profiles carrying hand-edited providers that the default bundle install would otherwise overwrite. Emit with `node tools/merge-providers.mjs --profile <name> > numes-merge.yml`, apply with `dsh --profile <name> --patch numes-merge.yml`.
- **Bundle verification recipe** — `dsh --profile <name> --dump-config | grep -A 4 numes-free` — proves the `cordis.patch.yml` row applied to the stock `llm-pi-ai` provider list without manual profile editing. Documented in `docs/SETUP.md`, `docs/SETUP.ru.md`, `docs/SETUP.zh.md` and `README.md`.
- Verified against DSH 0.2.2-rc.3: clean-profile install of `github:wwewtech/numes-deepseek-harness` followed by `--dump-config` prints the merged Loader view carrying `numes-free`.
- **`docs/SETUP.zh.md`** — full Chinese setup guide, mirroring the EN/RU walkthroughs.
- **Integration tests (`tests/proxy.test.mjs`)** — 13 `node:test` cases spinning up the proxy on a random port with zero runtime dependencies and verifying `/health`, `/status`, `/v1/models`, the paid-model guard, chain override validation, unknown-route 404, bad-JSON 400, and the full `GET /ping` surface. Wired into CI via `npm test`.
- **DSH Plugin Manager locale metadata** — `locale/en.json`, `locale/ru.json`, `locale/zh.json`, plus `dsh.displayName` and `dsh.category` in `package.json`.
- **Real DSH Desktop screenshots** (`docs/assets/dsh-model-picker.png`, `docs/assets/dsh-model-list.png`) replacing placeholder mockups in the visual tour.
- **Hourly free-model healthcheck workflow** (`.github/workflows/free-healthcheck.yml`) — runs the offline paid-model guard plus an optional live `:free` probe when `NUMES_HEALTHCHECK_KEY` is configured.
- **Community files** — `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1), GitHub issue forms for bug reports and feature requests, a PR checklist, and `config.yml` routing security reports to private advisories instead of public issues. The bug form asks for `GET /ping` output and the Numes `X-Request-Id`, and requires a confirmation that no key, prompt, or account data was pasted — a public issue is the most likely place for someone to leak a key by accident.

### Changed

- `package.json` adds `test` and `check` scripts used by CI; no new runtime dependencies (`node:test` is built in).
- **Ping deadline default 20 s → 60 s** (`NUMES_PROXY_PING_TIMEOUT_MS`) after a live sweep of the default nine-model catalogue on 2026-11-27: eight of nine models answered, with latencies 2.5 s (`z-ai/glm-5.3:free`), 2.7 s (`nvidia/nemotron-3-ultra-550b-a55b:free`), 3.7 s (`deepseek/deepseek-v4.1-flash:free`), 11.9 s (`dealignai/deepseek-v4.1-flash-uncensored-fp8:free`), 13.0 s (`moonshotai/kimi-k3.1-pro:free`), 15.3 s (`z-ai/glm-5.3-flash:free`), 24.0 s (`uniboshi/kimi-k3-abliterated-v1:free`) and 75.1 s (`dealignai/glm-5.3-flash-uncensored-fp8:free`). Only `dealignai/glm-5.3-uncensored-fp8:free` produced nothing within a 120 s deadline. A slow-but-alive model should be reported as slow, not as dead — hence 60 s as the default and `?timeout=120000` for a full sweep.
- **Free catalogue shrank to two offers (observed 2026-12-05)** — `GET /models` listed 334 ids with only `amazon/ergo-1.0:free` and `deepseek/deepseek-v4.1-flash:free` carrying `:free`, both answering in ~2.2 s. The eight November ids now fail in about a second: six `503 no provider is available`, two `404 no endpoints found` (including `nvidia/nemotron-3-ultra-550b-a55b:free`). Identical verdict nine hours apart and with `?timeout=600000&concurrency=32`, so this was availability, not a deadline. Auto-discovery had already dropped those ids from routing; `/ping` is what distinguishes "gone from the catalogue" from "still listed, no capacity". Dated measurements in `README.md`, `README.ru.md`, `README.zh.md`, the three SETUP guides and `tools/README.md` were extended rather than rewritten — the November numbers stay as history.
- **Free-guard provider block is merged, not replaced** — a caller-supplied `provider` object is now spread into the upstream request so any options it carries survive, while the `max_price {prompt: 0, completion: 0}` zero-price cap is always applied on top. Previously the caller's block would have dropped the cap.
- `Retry-After` parsing now accepts full HTTP-dates as well as delta-seconds, and unusable values fall back to `0` rather than being ignored. Documented in `README.md`, `README.zh.md` and `tools/README.md`.

### Fixed

- Client disconnects mid-body no longer leave the request hanging: `req.on('aborted')` aborts the attempt immediately.
- **Healthcheck no longer opens an issue every hour.** The failure handler ran even when the `NUMES_HEALTHCHECK_KEY` secret was absent — every scheduled run was a "skipped" verification, yet a failure would have filed a duplicate issue hourly. It now requires `verify == 'true'` and checks for an existing open `healthcheck` issue before creating one.

### Removed

- `.announcements.md` (personal Reddit/HN drafts) is no longer tracked and is git-ignored; the check script now fails if that ignore rule disappears.

## [1.3.0] — 2026-11-19

### Added

- **Installable DSH bundle.** The repo is now a first-class DSH plugin — `dsh plugin add github:wwewtech/numes-deepseek-harness` adds the provider config automatically. The proxy still needs to be run separately.
- Root `package.json` (`dsh.bundle.patch: ./cordis.patch.yml`), [`cordis.patch.yml`](cordis.patch.yml), and [`.dsh-plugin/manifest.json`](.dsh-plugin/manifest.json) for source-level installability proof.
- **Chinese README** (`README.zh.md`) with bundle quickstart.
- **Bundle quickstart** in `README.md`, `README.ru.md`, `docs/SETUP.md`, `docs/SETUP.ru.md`.
- **CI installability check** — `tools/check-repo.mjs` now verifies `dsh.bundle.patch`, the manifest references real files, and the entry point exists.

### Changed

- Removed leftover empty PNG placeholders from the failed headless capture attempt.

## [1.2.0] — 2026-11-18

### Added

- **Free-model auto-discovery** — the `:free` list now refreshes from `GET /models` every 5 minutes (`NUMES_PROXY_DISCOVERY_MS`). A removed offer drops out of routing; a model that gains a `:free` entry joins automatically. Failures keep the last good list and never block requests.
- **`Retry-After` awareness** — `429 rate_limited` and `503 service_unavailable` hints are read and honoured: the proxy waits the larger of the platform's hint and its own backoff.
- **`GET /status`** — one-glance state: current chain, pinned/auto mode, the free guard, retry configuration, and every counter.
- **`provider.max_price {prompt: 0, completion: 0}`** on every upstream request as a second, platform-side free guard.
- `NUMES_PROXY_MIN_BACKOFF_MS` to floor `Retry-After`-driven waits.

### Changed

- `/v1/models` and `/health` report the live discovered chain instead of the hard-coded list.
- `NUMES_CHAIN` now pins your own order and makes discovery informational rather than silently ignored.

## [1.1.0] — 2026-11-17

### Added

- **Persistent retry rounds** — when every free model fails, the proxy waits and retries the whole chain: `5s → 10s → 15s → 30s → 1m → 2m → 5m`, then every 5 minutes forever. An exhausted free pool recovers without the caller doing anything.
- **Paid-model guard** — every candidate must end with `:free`, enforced on the configured chain and on per-request overrides, returning `400` before any traffic leaves the machine.
- **Smart abort** — `401`/`402`/`403` stop the rounds immediately: a rejected key cannot be fixed by waiting.
- `NUMES_PROXY_BACKOFF_MS` and `NUMES_PROXY_MAX_ROUNDS` controls.

### Changed

- Response headers now report `X-Numes-Free-Round` alongside the model and attempt count.

## [1.0.0] — 2026-11-17

### Added

- Local OpenAI-compatible failover proxy for the Numes `:free` catalogue (`tools/numes-free-failover.mjs`), zero dependencies, Node 18+.
- Failover across all free models, sticky to the last model that worked.
- Streaming pass-through with an idle watchdog; failover is impossible after the first byte, by design.
- `GET /health` and `GET /v1/models` for discovery and diagnostics.
- DSH configuration blocks for both the direct route (`configs/numes.patch.yml`) and the proxy route (`configs/numes-failover.patch.yml`).
- Bilingual setup guides: [docs/SETUP.ru.md](docs/SETUP.ru.md) and [docs/SETUP.md](docs/SETUP.md).
- Key resolution from `NUMES_API_KEY` or DSH's own `~/.dsh/.credentials.yaml`; the value is never logged.
