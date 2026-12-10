#!/usr/bin/env node
/**
 * numes-free-failover.mjs — local OpenAI-compatible failover proxy for free
 * (`:free`) catalogues, with persistent retry rounds.
 *
 * Pools: Numes (`:free` Numes catalogue, the original pool) and, when a key
 * resolves, OpenRouter (`:free` OpenRouter catalogue). Every pool is gated by
 * the same free guard and driven by the same retry engine, so a `:free` model
 * from either pool is probed by GET /ping and retried by the same rounds.
 *
 * Listens on 127.0.0.1 only. For every chat completion it tries the free
 * models in order (last successful one first) until one returns a usable
 * response, then pipes that response straight through, streaming included.
 * The order is cross-pool: a Numes-first default keeps the original routing,
 * and a request that names a pool-qualified model is pinned to that pool.
 *
 * If every model fails, it does NOT give up: it waits and starts a new
 * round over all models. Rounds are spaced by an exponential backoff
 * (5s → 10s → 15s → 30s → 1m → 2m → 5m, then every 5m forever) so a
 * temporarily exhausted free pool recovers without the caller retrying.
 *
 * It never routes to a paid endpoint: every candidate ends with `:free`,
 * so a failed attempt costs nothing and there is no path to a charge.
 * The two Numes errors that mean "stop retrying" (401 bad key, 402 out
 * of funds) abort the rounds early instead of hammering a dead account.
 *
 * No dependencies. Node.js 18+. Keys are read from the environment or from
 * DSH's own credential file; they are never logged.
 *
 * Optional environment:
 *   NUMES_PROXY_PORT                default 8787
 *   NUMES_CHAIN                     comma-separated model override
 *   NUMES_PROXY_HEADER_TIMEOUT_MS   first-byte deadline per attempt (stream), default 180000
 *   NUMES_PROXY_BODY_TIMEOUT_MS     overall deadline per attempt (non-stream), default 300000
 *   NUMES_PROXY_IDLE_TIMEOUT_MS     stalled-stream watchdog, default 120000
 *   NUMES_PROXY_BACKOFF_MS          comma-separated round delays in ms;
 *                                  default "5000,10000,15000,30000,60000,120000,300000"
 *   NUMES_PROXY_429_BACKOFF_MS       same-model retry gaps when a model answers
 *                                  429: default "1000,2000,3000,5000,8000,
 *                                  13000,20000,30000,45000,60000" (10 tries)
 *   NUMES_PROXY_MAX_ROUNDS          give up after N rounds (0 = never), default 0
 *   NUMES_PROXY_DISCOVERY_MS        refresh the free-model catalogue from
 *                                  GET /models every N ms; 0 disables. Default 300000.
 *   NUMES_PROXY_MIN_BACKOFF_MS      floor for Retry-After-aware waits, default 1000
 *   NUMES_PROXY_MAX_WAIT_MS         cap on total request lifetime across rounds,
 *                                   default 900000 (15 min); 0 disables the cap
 *   NUMES_PROXY_MAX_BODY_BYTES      request body size cap, default 33554432 (32 MiB)
 *   NUMES_PROXY_PING_TIMEOUT_MS     per-model deadline for GET /ping, default 60000
 *   NUMES_PROXY_PING_CONCURRENCY    models probed in parallel by GET /ping, default 4
 *   NUMES_PROXY_PING_MAX_MODELS     max models probed per GET /ping call, default 40
 *
 * Optional second free pool (OpenRouter), enabled by a resolvable key:
 *   NUMES_OPENROUTER_DISABLED=1      never mount the pool, even with a key
 *                                   stored (tests and single-pool setups)
 *   NUMES_OPENROUTER_KEY            OpenRouter key; falls back to
 *                                   OPENROUTER_API_KEY in the environment and
 *                                   then to refs.OPENROUTER_API_KEY in DSH's
 *                                   ~/.dsh/.credentials.yaml. No key = the pool
 *                                   is not mounted at all.
 *   NUMES_OPENROUTER_UPSTREAM       default https://openrouter.ai/api/v1
 *   NUMES_OPENROUTER_CHAIN          comma-separated pinned OpenRouter chain;
 *                                   default meta/muse-ember-1.1:free
 *   NUMES_OPENROUTER_REASONING      reasoning effort sent when the caller names
 *                                   none (some free endpoints refuse "no
 *                                   reasoning"), default "medium"; "" disables
 *
 * Optional request headers:
 *   X-Numes-Force-Model  try this single model only
 *   X-Numes-Chain        comma-separated chain override for this request
 *   X-Numes-Max-Rounds   per-request round limit (0 = never stop)
 *
 * GET /ping probes the whole free catalogue (or the models you name with
 * ?model=) with one 1-token request each and reports who answers — the
 * free guard and the zero price cap apply to probes exactly as to chats.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

function numEnv(name, fallback, min = 0) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

const DEFAULT_BACKOFF_MS = [5_000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000];
// 429 is different from "no provider": the model exists and will serve again
// once the shared free capacity frees up, so retry the *same* model a few times
// with a widening spread before spending the next model's quota on it.
// Ten gaps, roughly 3 minutes end to end.
const DEFAULT_429_BACKOFF_MS = [1_000, 2_000, 3_000, 5_000, 8_000, 13_000, 20_000, 30_000, 45_000, 60_000];
const DEFAULT_CHAIN = [
  'moonshotai/kimi-k3.1-pro:free',
  'deepseek/deepseek-v4.1-flash:free',
  'z-ai/glm-5.3-flash:free',
  'z-ai/glm-5.3:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'dealignai/deepseek-v4.1-flash-uncensored-fp8:free',
  'dealignai/glm-5.3-flash-uncensored-fp8:free',
  'dealignai/glm-5.3-uncensored-fp8:free',
  'uniboshi/kimi-k3-abliterated-v1:free',
];
// The second pool's own fallback: with no discovery yet (a blocked probe, a
// cold start) the model still has to be visible and selectable, so the free
// endpoint the user asked for is listed by default. Discovery replaces this
// list as soon as it answers.
const DEFAULT_OPENROUTER_CHAIN = ['meta/muse-ember-1.1:free'];

// Free-model guard: strip a `:free` model down to its paid twin?  Never.
// Any model id that reaches the upstream MUST end with :free.  Guard on
// both the configured chain and per-request overrides.
export function assertFree(id) {
  if (typeof id !== 'string' || !id.endsWith(':free')) {
    throw new Error(`refusing non-free model "${id}" (paid endpoints are off-limits)`);
  }
  return id;
}

export function resolveKey() {
  return resolveCredential('NUMES_API_KEY');
}

/**
 * Resolve one credential by name, in DSH's own precedence order: the
 * launching environment first, then `refs.<name>` in `$DSH_HOME/.credentials.yaml`.
 * A value is never logged, and only the plain `refs:` section is read — the
 * `records:` section holds structured grants, not simple keys.
 * @param {string} name - reference name, e.g. `OPENROUTER_API_KEY`.
 * @returns {string|null} the secret text, or null when nothing is stored.
 */
export function resolveCredential(name) {
  if (!name) return null;
  if (process.env[name]) return process.env[name];
  try {
    const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    const file = path.join(dshHome, '.credentials.yaml');
    const text = fs.readFileSync(file, 'utf8');
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = text.match(new RegExp(`^\\s*${escaped}:\\s*(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)'|([^\\s#\\r\\n]+))`, 'm'));
    if (m) return m[1] || m[2] || m[3];
  } catch { /* fall through */ }
  return null;
}

/**
 * Resolve the OpenRouter key for the second free pool. Three names are tried
 * so a user can store it under whichever reference the rest of their setup
 * already uses; the first non-empty one wins.
 * @returns {string|null} the key, or null when the pool should not mount.
 */
export function resolveOpenRouterKey() {
  for (const name of ['NUMES_OPENROUTER_KEY', 'OPENROUTER_API_KEY']) {
    const value = resolveCredential(name);
    if (value) return value;
  }
  return null;
}

/**
 * Parse a Retry-After header into milliseconds. The header is either a
 * number of seconds or an HTTP-date; return 0 for anything unusable.
 */
function parseRetryAfter(value) {
  if (!value) return 0;
  const trimmed = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const when = Date.parse(trimmed);
  return Number.isFinite(when) ? Math.max(0, when - Date.now()) : 0;
}

function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  if (res.headersSent) { res.end(); return; }
  const headers = { 'Content-Type': 'application/json' };
  if (status === 413) headers.Connection = 'close';
  res.writeHead(status, headers);
  res.end(JSON.stringify(obj));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Create an isolated local failover proxy instance. Useful both from the CLI
 * entrypoint and embedded inside the DSH plugin (`tools/dsh-plugin.mjs`).
 */
export function createProxy(options = {}) {
  const PORT = options.port !== undefined ? options.port : numEnv('NUMES_PROXY_PORT', 8787, 1);
  let boundPort = PORT;
  const HOST = '127.0.0.1';
  const UPSTREAM = options.upstream || process.env.NUMES_UPSTREAM || 'https://api.numes.ai/api/v1';
  const HEADER_TIMEOUT_MS = numEnv('NUMES_PROXY_HEADER_TIMEOUT_MS', 180000, 1);
  const BODY_TIMEOUT_MS = numEnv('NUMES_PROXY_BODY_TIMEOUT_MS', 300000, 1);
  const IDLE_TIMEOUT_MS = numEnv('NUMES_PROXY_IDLE_TIMEOUT_MS', 120000, 1);

  const BACKOFF_MS = (process.env.NUMES_PROXY_BACKOFF_MS || DEFAULT_BACKOFF_MS.join(','))
    .split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n >= 0);
  const MAX_ROUNDS = numEnv('NUMES_PROXY_MAX_ROUNDS', 0, 0);
  const DISCOVERY_MS = options.discoveryMs !== undefined ? options.discoveryMs : numEnv('NUMES_PROXY_DISCOVERY_MS', 300_000, 0);
  const MIN_BACKOFF_MS = numEnv('NUMES_PROXY_MIN_BACKOFF_MS', 1_000, 0);
  const RATE_LIMIT_BACKOFF_MS = (process.env.NUMES_PROXY_429_BACKOFF_MS || DEFAULT_429_BACKOFF_MS.join(','))
    .split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n >= 0);
  // How many times the SAME model is retried on 429 before moving on.
  const MAX_429_RETRIES = RATE_LIMIT_BACKOFF_MS.length;
  // Never keep a request hanging past this, whatever the backoff table or
  // Retry-After hints say: a caller (DSH) with its own idle timeout otherwise
  // drops the connection while the proxy is still "about to retry".
  const MAX_WAIT_MS = numEnv('NUMES_PROXY_MAX_WAIT_MS', 900_000, 0);

  const CHAIN = (options.chain || (process.env.NUMES_CHAIN || DEFAULT_CHAIN.join(','))
    .split(',').map(s => s.trim()).filter(Boolean));
  CHAIN.forEach(assertFree);

  const pinnedChain = Boolean(options.chain || process.env.NUMES_CHAIN);
  const KEY = options.apiKey || resolveKey();
  if (!KEY) {
    throw new Error('no Numes key: set NUMES_API_KEY or store it in ~/.dsh/.credentials.yaml');
  }

  // ── Free pools ──────────────────────────────────────────────────────────
  // Every pool is the same four facts: where its API lives, which key
  // authenticates it, which `:free` models it currently offers, and which of
  // those the user pinned. Routing, discovery, GET /ping and the retry rounds
  // all read from this one table, so a new pool inherits the guard, the
  // schedule and the counters instead of growing its own copy of them.
  //
  // `reasoningEffort`, when set, is merged into a request that names no
  // reasoning at all: some `:free` endpoints (OpenRouter's Muse Ember) answer
  // 400 to an explicit "no reasoning" and think by default, so staying silent
  // would leave the caller's intent unstated rather than honoured.
  const OPENROUTER_UPSTREAM = options.openrouterUpstream || process.env.NUMES_OPENROUTER_UPSTREAM || 'https://openrouter.ai/api/v1';
  // `openrouterKey: null` (or NUMES_OPENROUTER_DISABLED=1) is an explicit
  // "do not mount this pool", distinct from "no key was found": the first must
  // stay off even after a key is later stored, the second is retried.
  const OPENROUTER_OFF = options.openrouterKey === null
    || (options.openrouterKey === undefined && process.env.NUMES_OPENROUTER_DISABLED === '1');
  const OPENROUTER_KEY = OPENROUTER_OFF
    ? null
    : (options.openrouterKey !== undefined ? options.openrouterKey : resolveOpenRouterKey());
  const OPENROUTER_CHAIN = (options.openrouterChain
    || (process.env.NUMES_OPENROUTER_CHAIN || DEFAULT_OPENROUTER_CHAIN.join(','))
      .split(',').map(s => s.trim()).filter(Boolean));
  const OPENROUTER_PINNED = Boolean(options.openrouterChain || process.env.NUMES_OPENROUTER_CHAIN);
  const OPENROUTER_REASONING = options.openrouterReasoning !== undefined
    ? options.openrouterReasoning
    : (process.env.NUMES_OPENROUTER_REASONING !== undefined
      ? process.env.NUMES_OPENROUTER_REASONING
      : 'medium');

  /** @type {Map<string, object>} pool id -> pool state, in routing order. */
  const pools = new Map();
  pools.set('numes', {
    id: 'numes',
    label: 'Numes',
    upstream: UPSTREAM,
    key: KEY,
    chain: CHAIN,
    pinned: pinnedChain,
    autoChain: null,
    lastGood: null,
    discoveredMeta: new Map(),
    armsFreePriceCap: true,
    reasoningEffort: null,
    // Numes answers 401 for a bad key and 402 for an empty balance: neither
    // fixes itself by waiting, so those stop the rounds. 403 means "forbidden"
    // on the account itself and is treated the same way here.
    fatalStatuses: [401, 402, 403],
    headers: () => ({}),
  });
  if (OPENROUTER_KEY) {
    OPENROUTER_CHAIN.forEach(assertFree);
    pools.set('openrouter', {
      id: 'openrouter',
      label: 'OpenRouter',
      upstream: OPENROUTER_UPSTREAM.replace(/\/+$/, ''),
      key: OPENROUTER_KEY,
      chain: OPENROUTER_CHAIN,
      pinned: OPENROUTER_PINNED,
      autoChain: null,
      lastGood: null,
      discoveredMeta: new Map(),
      // OpenRouter's own per-request price ceiling. `max_price` is a Numes /
      // OpenRouter-style router knob; the pool flag keeps it from being sent
      // to a gateway that would reject an unknown `provider` object.
      armsFreePriceCap: true,
      reasoningEffort: OPENROUTER_REASONING === '' ? null : OPENROUTER_REASONING,
      // Only 401 (bad key) and 402 (out of credit) are final on OpenRouter.
      // Its 403 is `Access denied by security policy` from the edge: Cloudflare
      // refuses one minute and serves the next, so treating it as fatal threw
      // away a request the same model answered seconds later. On a `$0` route
      // a retry costs nothing, so 403 joins the retryable set here.
      fatalStatuses: [401, 402],
      // Attribution headers OpenRouter publishes for app rankings; they carry
      // no secrets and identify the harness, not the user.
      headers: () => ({
        'HTTP-Referer': 'https://github.com/wwewtech/numes-deepseek-harness',
        'X-Title': 'DeepSeek Harness',
      }),
    });
  }

  let lastGood = null;
  const stats = {
    started: new Date().toISOString(),
    attempts: 0, successes: 0, failovers: 0, failures: 0,
    rounds: 0, retries: 0, rateLimited429: 0, lastError: null,
    pings: 0, pingFailures: 0,
  };

  const log = options.log || ((...a) => console.log(new Date().toISOString(), ...a));
  const onDiscovery = typeof options.onDiscovery === 'function' ? options.onDiscovery : null;

  const poolList = () => [...pools.values()];

  /** The models one pool routes to right now. */
  function poolChain(pool) {
    return !pool.pinned && pool.autoChain && pool.autoChain.length ? pool.autoChain : pool.chain;
  }

  /** The model list routing actually uses right now, across every pool. */
  function activeChain() {
    const out = [];
    for (const pool of poolList()) {
      for (const id of poolChain(pool)) if (!out.includes(id)) out.push(id);
    }
    return out;
  }

  /** The pool that owns a model id, or null for an id no pool lists. */
  function poolOf(model) {
    for (const pool of poolList()) {
      if (poolChain(pool).includes(model)) return pool;
    }
    return null;
  }

  function listModelsPayload() {
    const out = [];
    for (const pool of poolList()) {
      for (const id of poolChain(pool)) {
        const meta = pool.discoveredMeta.get(id);
        out.push({
          id,
          object: 'model',
          owned_by: `numes-free-failover:${pool.id}`,
          pool: pool.id,
          ...(meta?.name ? { name: meta.name } : {}),
          ...(meta?.contextWindow ? { context_window: meta.contextWindow } : {}),
          ...(meta?.maxTokens ? { max_tokens: meta.maxTokens } : {}),
        });
      }
    }
    return out;
  }

  /**
   * Catalogue discovery for one pool: GET /models returns every model its key
   * can see; free entries appear as their own `:free` rows. Refresh the pool's
   * autoChain so a removed free offer disappears from routing and a new one
   * joins it, without touching a user-pinned chain. Failure keeps the last
   * good list; discovery never blocks or kills requests, and one broken pool
   * never hides another pool's models.
   * @param {object} pool - the pool to refresh.
   * @returns {Promise<void>} resolves once the pool's chain is as fresh as it gets.
   */
  async function discoverPool(pool) {
    try {
      const res = await fetch(`${pool.upstream}/models`, {
        headers: { Authorization: `Bearer ${pool.key}`, ...pool.headers() },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = await res.json();
      const freeRows = (list.data || []).filter(m => typeof m?.id === 'string' && m.id.endsWith(':free'));
      const free = freeRows.map(m => m.id);
      const before = pool.autoChain ? pool.autoChain.join(',') : '(none)';
      pool.discovered = { free: free.length, at: new Date().toISOString() };
      for (const row of freeRows) {
        const cw = Number(row.context_length);
        const mt = Number(row.top_provider?.max_completion_tokens ?? row.max_completion_tokens);
        pool.discoveredMeta.set(row.id, {
          id: row.id,
          name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : null,
          contextWindow: Number.isFinite(cw) && cw > 0 ? cw : null,
          maxTokens: Number.isFinite(mt) && mt > 0 ? mt : null,
        });
      }
      if (free.length) {
        pool.autoChain = free;
        if (before !== free.join(',')) {
          log(`discovery[${pool.id}]: ${free.length} free models in catalogue${pool.pinned ? ` (${pool.id} chain pinned, not applied)` : ''}`);
          if (!pool.pinned) log(`discovery[${pool.id}]: chain now ${free.join(', ')}`);
          // Discovery of a pinned pool changes nothing routable, so it must
          // not wake the picker with the same list it already had.
          if (!pool.pinned) onDiscovery?.(listModelsPayload());
        }
      } else {
        log(`discovery[${pool.id}]: 0 free models in catalogue (keeping current chain)`);
      }
    } catch (err) {
      log(`discovery[${pool.id}] failed (keeping last list): ${err.message}`);
    }
  }

  /**
   * Refresh every pool's free catalogue. Each pool is probed independently so
   * one upstream being blocked or down cannot stall the others.
   * @returns {Promise<void>} resolves after all pools finished their attempt.
   */
  async function discoverFreeModels() {
    await Promise.all(poolList().map(pool => discoverPool(pool)));
    const free = poolList().reduce((n, pool) => n + (pool.discovered?.free ?? 0), 0);
    if (poolList().some(pool => pool.discovered)) {
      stats.discovered = { free, at: new Date().toISOString() };
    }
  }

  const MAX_BODY_BYTES = numEnv('NUMES_PROXY_MAX_BODY_BYTES', 32 * 1024 * 1024, 1);
  // GET /ping: how long one probe may take, how many run at once, and how many
  // models a single call may probe. Probes are the cheapest real request the
  // upstream has (1 token of output), so the defaults stay gentle on a free
  // key while still answering "is anything alive?" in seconds.
  const PING_TIMEOUT_MS = numEnv('NUMES_PROXY_PING_TIMEOUT_MS', 60_000, 1);
  const PING_CONCURRENCY = numEnv('NUMES_PROXY_PING_CONCURRENCY', 4, 1);
  const PING_MAX_MODELS = numEnv('NUMES_PROXY_PING_MAX_MODELS', 40, 1);

  /**
   * Read a request body with a size cap and a read deadline, so one oversized
   * or half-sent request cannot pin memory or a socket forever.
   */
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const cl = Number(req.headers['content-length']);
      if (Number.isFinite(cl) && cl > MAX_BODY_BYTES) {
        req.pause();
        reject(new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`));
        return;
      }
      const chunks = [];
      let size = 0;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        req.pause();
        reject(new Error('request body timeout'));
      }, BODY_TIMEOUT_MS);
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(arg);
      };
      req.on('data', (c) => {
        if (settled) return;
        size += c.length;
        if (size > MAX_BODY_BYTES) {
          req.pause();
          done(reject, new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`));
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => done(resolve, Buffer.concat(chunks)));
      req.on('error', (err) => done(reject, err));
      req.on('aborted', () => done(reject, new Error('client aborted')));
    });
  }

  /**
   * Build the request one pool receives for one model.
   *
   * Two guards ride along: every id must end in `:free`, and (where the
   * upstream understands it) `provider.max_price {0,0}` caps every rate at
   * zero per request, so even a catalogue mistake cannot route this call to a
   * paid endpoint. A caller-supplied provider block keeps its own fields, but
   * the zero cap always wins. A pool that states a `reasoningEffort` fills it
   * in only when the caller named none, which keeps an explicit choice intact.
   * @param {object} pool - the pool serving this model.
   * @param {string} model - the `:free` model id.
   * @param {object} parsedBody - the caller's Chat Completions body.
   * @returns {object} the upstream request body.
   */
  function requestBody(pool, model, parsedBody) {
    const body = { ...parsedBody, model };
    if (pool.armsFreePriceCap) {
      body.provider = {
        ...(parsedBody.provider && typeof parsedBody.provider === 'object' ? parsedBody.provider : {}),
        max_price: { prompt: 0, completion: 0 },
      };
    }
    if (pool.reasoningEffort && body.reasoning === undefined && body.reasoning_effort === undefined) {
      body.reasoning = { effort: pool.reasoningEffort };
    }
    return body;
  }

  /**
   * One upstream try. Returns {ok:true,text,ms} or {ok:false,status,body}.
   * Errors that mean "the account is dead" are marked fatal.
   * `deadlineMs` bounds the call (headers plus body): free models can need a
   * minute to first output, so callers say how patient they are.
   */
  async function attempt(model, parsedBody, clientSignal, stream, deadlineMs) {
    assertFree(model);
    const pool = poolOf(model) ?? pools.get('numes');
    const controller = new AbortController();
    const onClientAbort = () => controller.abort();
    clientSignal.addEventListener('abort', onClientAbort, { once: true });
    const deadline = deadlineMs || (stream ? HEADER_TIMEOUT_MS : BODY_TIMEOUT_MS);
    const timer = setTimeout(() => controller.abort(new Error(`no response within ${deadline} ms`)), deadline);
    const started = Date.now();
    let streamingSuccess = false;
    try {
      const res = await fetch(`${pool.upstream}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${pool.key}`,
          'Content-Type': 'application/json',
          Accept: stream ? 'text/event-stream' : 'application/json',
          ...pool.headers(),
        },
        body: JSON.stringify(requestBody(pool, model, parsedBody)),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        // "Fatal" is a per-pool question: 403 ends a Numes account but is a
        // transient edge refusal on OpenRouter, so each pool states its own set.
        const fatal = pool.fatalStatuses.includes(res.status);
        // 429 rate_limited and 503 service_unavailable can carry Retry-After:
        // the platform's own "wait this long" hint, in seconds or as a date.
        const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
        return { ok: false, status: res.status, body: text.slice(0, 400), fatal, retryAfter, pool: pool.id };
      }
      if (stream) {
        if (!res.body) {
          return { ok: false, status: 502, body: 'upstream returned empty stream body' };
        }
        streamingSuccess = true;
        return {
          ok: true,
          res,
          text: null,
          cleanup: (doneNormally = false) => {
            if (!doneNormally) controller.abort();
            clientSignal.removeEventListener('abort', onClientAbort);
          },
          ms: Date.now() - started,
        };
      }
      // Read the body under the same deadline: otherwise the timer is cleared
      // as soon as the headers arrive and a stalled body hangs forever.
      const text = await res.text();
      return { ok: true, res: null, text, ms: Date.now() - started };
    } catch (err) {
      return { ok: false, status: 0, body: String(err?.cause?.message || err?.message || err) };
    } finally {
      clearTimeout(timer);
      if (!streamingSuccess) clientSignal.removeEventListener('abort', onClientAbort);
    }
  }

/**
 * Answer "which free models actually answer?" — GET /ping.
 *
 * One 1-token chat request per model, a few in parallel, each under its own
 * deadline. Probes go through the same attempt() the chat route uses, so the
 * free-only guard and the zero price cap cannot be bypassed by this path, and
 * no key or prompt text is ever logged. Every mounted pool is probed, so one
 * call answers for Numes and OpenRouter alike. Question parameters:
 *
 *   ?model=id[:free][&model=...]  probe exactly these (comma lists and
 *                                 repeated params accepted; all must be :free)
 *   ?pool=numes|openrouter        probe only this pool's active chain
 *   ?concurrency=N                models probed at once (default 4, clamped to 32)
 *   ?timeout=ms                   per-model deadline (default 60s, clamped to 10 min)
 *   ?discover=0                   skip refreshing the catalogue first
 *
 * Without ?model= the whole active catalogue is probed, so "did anything
 * wake up?" is one call. HTTP is always 200: the report itself is the answer.
 *
 * Defaults are deliberately patient. Observed Nov 27 2026 on the default
 * nine-model catalogue: eight answered, and the slowest one (a dealign
 * uncensored mirror) took 75s to first output, so 60s per probe separates
 * "slow" from "dead" without guessing — ?timeout= tightens it, and
 * ?model= narrows the question.
 */
async function handlePing(req, res, url, signal) {
  const raw = [...url.searchParams.getAll('model'), ...url.searchParams.getAll('models')]
    .join(',').split(',').map(s => s.trim()).filter(Boolean);
  const pinned = raw.length > 0;
  if (pinned) {
    try { raw.forEach(assertFree); }
    catch (e) {
      return sendJson(res, 400, {
        error: { message: e.message, code: 400 },
        hint: 'every ?model= must be a :free id, e.g. ?model=moonshotai/kimi-k3.1-pro:free',
      });
    }
  }
  const poolFilter = (url.searchParams.get('pool') || '').trim();
  if (poolFilter && !pools.has(poolFilter)) {
    return sendJson(res, 400, {
      error: { message: `unknown pool "${poolFilter}"`, code: 400 },
      hint: `mounted pools: ${poolList().map(p => p.id).join(', ')}`,
    });
  }
  const concurrency = Math.min(32, Math.max(1, Math.floor(Number(url.searchParams.get('concurrency'))) || PING_CONCURRENCY));
  const timeoutMs = Math.min(600_000, Math.max(1, Math.floor(Number(url.searchParams.get('timeout'))) || PING_TIMEOUT_MS));
  const discover = url.searchParams.get('discover') !== '0';

  const startedAt = Date.now();
  // No pinned list: first refresh the catalogue (unless told not to), so the
  // result reflects what the key can see right now, not a stale chain.
  if (!pinned && discover) {
    log('ping: refreshing catalogue before probing');
    await discoverFreeModels();
  }
  const requested = pinned
    ? raw
    : (poolFilter ? poolChain(pools.get(poolFilter)) : activeChain());
  const total = requested.length;
  const models = requested
    .filter(id => typeof id === 'string' && id.endsWith(':free'))
    .slice(0, Math.max(1, PING_MAX_MODELS));
  if (!models.length) {
    return sendJson(res, 503, {
      ok: false,
      error: 'no free models to probe: discovery found none and no chain is configured',
    });
  }

  log(`ping: probing ${models.length} free model(s), ${concurrency} at a time, ${timeoutMs}ms each`);
  const results = new Array(models.length);
  let next = 0;
  const clientAbort = new AbortController();
  const onClose = () => { if (!res.writableEnded) clientAbort.abort(); };
  res.on('close', onClose);
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= models.length) return;
      if (clientAbort.signal.aborted) return;
      const model = models[i];
      const before = Date.now();
      const r = await attempt(
        model,
        { max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] },
        clientAbort.signal,
        false,
        timeoutMs,
      );
      // The pool rides along so a caller can tell "Numes is down" from
      // "OpenRouter is down" without re-reading /v1/models.
      const pool = poolOf(model)?.id ?? null;
      // A 400 that complains about `tools` is not a dead model: it is a
      // tool-only endpoint that refuses a plain chat. Reporting it as failed
      // would be a false negative — it answers real chat requests that carry
      // tools — so the row says "not probeable" instead.
      const toolOnly = !r.ok && r.status === 400 && /tools/i.test(String(r.body || ''));
      results[i] = r.ok
        ? { model, pool, ok: true, status: 200, latencyMs: r.ms }
        : {
            model,
            pool,
            ok: false,
            status: r.status,
            latencyMs: Date.now() - before,
            error: String(r.body || '').slice(0, 160),
            fatal: r.fatal === true,
            retryAfterMs: r.retryAfter || null,
            ...(toolOnly ? { probe: 'incompatible', reason: 'this endpoint requires a non-empty tools array; a plain chat probe cannot exercise it' } : {}),
          };
      // Count probes separately: they are not chat traffic, and /status must
      // keep reporting the failover engine's own numbers. A tool-only endpoint
      // is not a ping failure either — the probe simply does not apply.
      stats.pings++;
      if (!r.ok && !toolOnly) stats.pingFailures++;
      if (toolOnly) stats.pingIncompatible = (stats.pingIncompatible || 0) + 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, models.length) }, worker));
  res.off('close', onClose);

  const responded = results.filter(Boolean).filter(r => r.ok).map(r => r.model);
  const incompatible = results.filter(Boolean).filter(r => r.probe === 'incompatible').map(r => r.model);
  // A tool-only endpoint is neither alive nor dead from a plain-chat probe, so
  // it is reported separately instead of inflating the failure count.
  const failed = results.filter(Boolean).filter(r => !r.ok && r.probe !== 'incompatible').map(r => r.model);
  const ranked = results.filter(Boolean).sort((a, b) => (b.ok - a.ok) || (a.latencyMs - b.latencyMs));
  return sendJson(res, 200, {
    ok: failed.length === 0,
    checked: ranked.length,
    total,
    truncated: ranked.length < total,
    pinned,
    pool: poolFilter || null,
    pools: poolList().map(p => ({ id: p.id, label: p.label, models: poolChain(p).length })),
    concurrency,
    timeoutMs,
    responded,
    failed,
    ...(incompatible.length ? { incompatible } : {}),
    // Fastest first: the order worth trying them in.  Not applied to routing
    // here — paste suggestedChain into NUMES_CHAIN to make it the chain.
    results: ranked,
    suggestedChain: ranked.map(r => r.model),
    durationMs: Date.now() - startedAt,
    at: new Date().toISOString(),
    note: 'each probe is one 1-token chat completion: a free model that answers is routed-ready, a failed probe costs nothing',
  });
}

const server = http.createServer(async (req, res) => {
  const clientAbort = new AbortController();
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      clientAbort.abort();
      // End the socket promptly so the client's own socket does not linger
      // in TIME_WAIT on the proxy side after a mid-round disconnect.
      res.end();
    }
  });

  // CORS: the DSH Settings tab calls /health, /status and /v1/models straight
  // from the page, so those GETs are readable.  The origin is NOT reflected
  // blindly: any website you visit could otherwise drive this proxy and burn
  // the free quota.  Only loopback origins are allowed, and state-changing
  // POSTs are not exposed cross-origin at all.
  const ALLOWED_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
  const requestOrigin = req.headers.origin;
  const originAllowed = typeof requestOrigin === 'string' && ALLOWED_ORIGIN.test(requestOrigin);
  if (originAllowed) {
    res.setHeader('Access-Control-Allow-Origin', requestOrigin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Numes-Force-Model, X-Numes-Chain, X-Numes-Max-Rounds',
    );
    res.setHeader('Access-Control-Max-Age', '600');
  } else if (requestOrigin) {
    log(`cors: refused foreign origin ${requestOrigin}`);
  }
  if (req.method === 'OPTIONS') {
    // A preflight must not invite a foreign page to POST chats through us.
    res.writeHead(originAllowed ? 204 : 403);
    res.end();
    return;
  }

  try {
    const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${boundPort}`}`);
    const routePath = url.pathname;
    if (req.method === 'GET' && (routePath === '/health' || routePath === '/v1/health')) {
      return sendJson(res, 200, {
        ok: true,
        lastGood,
        chain: activeChain(),
        pools: poolList().map(pool => ({
          id: pool.id,
          label: pool.label,
          chain: poolChain(pool),
          pinned: pool.pinned,
          lastGood: pool.lastGood,
          discoveredAt: pool.discovered?.at || null,
          discoveredCount: pool.discovered?.free ?? null,
        })),
        backoff: BACKOFF_MS,
        stats,
      });
    }
    if (req.method === 'GET' && (routePath === '/status' || routePath === '/v1/status')) {
      // Human-friendly one-glance status: what we route to, what we avoid,
      // and how the retry engine has been doing since start.
      return sendJson(res, 200, {
        ok: true,
        proxy: { host: HOST, port: boundPort, upstream: UPSTREAM, started: stats.started },
        free: {
          pinnedChain,
          models: activeChain(),
          discoveredAt: stats.discovered?.at || null,
          discoveredCount: stats.discovered?.free ?? null,
          lastGood,
          guard: ':free suffix + provider.max_price {prompt:0, completion:0} on every request',
          // Per-pool detail: the UI (and any script) can tell which catalogue
          // a model came from, how fresh that catalogue is, and whether the
          // pool is user-pinned, without guessing from the id.
          pools: poolList().map(pool => ({
            id: pool.id,
            label: pool.label,
            upstream: pool.upstream,
            pinned: pool.pinned,
            configuredChain: pool.chain,
            chain: poolChain(pool),
            models: poolChain(pool),
            discoveredAt: pool.discovered?.at || null,
            discoveredCount: pool.discovered?.free ?? null,
            lastGood: pool.lastGood,
            reasoningEffort: pool.reasoningEffort,
          })),
        },
        retry: {
          backoffMs: BACKOFF_MS,
          rateLimit429BackoffMs: RATE_LIMIT_BACKOFF_MS,
          maxRounds: MAX_ROUNDS || 'infinite',
          rounds: stats.rounds,
          retries: stats.retries,
          rateLimited429: stats.rateLimited429,
          honourRetryAfter: true,
        },
        stats,
      });
    }
    if (req.method === 'GET' && (routePath === '/v1/models' || routePath === '/models')) {
      return sendJson(res, 200, {
        object: 'list',
        data: listModelsPayload(),
      });
    }
    if (req.method === 'GET' && (routePath === '/ping' || routePath === '/v1/ping')) {
      return void handlePing(req, res, url, clientAbort.signal)
        .catch(err => sendJson(res, 500, { ok: false, error: String(err?.message || err) }));
    }
    const isChat = req.method === 'POST' &&
      (routePath === '/v1/chat/completions' || routePath === '/chat/completions');
    if (!isChat) return sendJson(res, 404, { error: { message: `no route ${req.method} ${req.url}` } });

    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      // Body-level failures happen before any routing decision: report them
      // as the client error they are instead of a generic handler 500.
      const tooBig = /exceeds/.test(err.message);
      return sendJson(res, tooBig ? 413 : 400, {
        error: { message: err.message, code: tooBig ? 413 : 400 },
      });
    }
    let parsed;
    try { parsed = JSON.parse(raw.toString('utf8') || '{}'); }
    catch { return sendJson(res, 400, { error: { message: 'invalid JSON body', code: 400 } }); }
    const stream = parsed.stream === true;

    const force = req.headers['x-numes-force-model'];
    const chainOverride = req.headers['x-numes-chain'];
    const reqMaxRounds = Number(req.headers['x-numes-max-rounds'] || 0);
    const route = activeChain();
    const requestedModel = typeof parsed.model === 'string' ? parsed.model.trim() : '';
    // If a client passes an explicit provider/model slug in JSON without headers
    // (rather than a short alias like `auto` or `numes-free-auto`), enforce `:free`
    // immediately and prefer that `:free` model first in the failover order.
    if (!force && !chainOverride && requestedModel.includes('/')) {
      try { assertFree(requestedModel); }
      catch (e) { return sendJson(res, 400, { error: { message: e.message, code: 400 } }); }
    }
    // The chain is cross-pool: naming a pool-qualified model pins the request
    // to that pool (that is how the UI's per-model "use this one" works
    // without a second provider row), while the default order keeps Numes
    // first and appends OpenRouter, exactly as `activeChain()` reports.
    let chain;
    if (force) {
      chain = [String(force).trim()];
    } else if (chainOverride) {
      chain = String(chainOverride).split(',').map(s => s.trim()).filter(Boolean);
    } else if (requestedModel.includes('/')) {
      const pool = poolOf(requestedModel);
      const rest = pool ? poolChain(pool) : route;
      chain = [requestedModel, ...rest.filter(m => m !== requestedModel)];
    } else {
      // Stickiness is per pool: a success on OpenRouter must not reorder the
      // Numes pool (or the other way round) for the next request.
      const sticky = [];
      for (const pool of poolList()) {
        if (pool.lastGood && poolChain(pool).includes(pool.lastGood) && !sticky.includes(pool.lastGood)) {
          sticky.push(pool.lastGood);
        }
      }
      chain = [...sticky, ...route.filter(m => !sticky.includes(m))];
    }
    try { chain.forEach(assertFree); }
    catch (e) { return sendJson(res, 400, { error: { message: e.message, code: 400 } }); }
    // An empty override (`X-Numes-Chain: ,`) would otherwise spin rounds with
    // zero attempts until the lifetime cap: fall back to the active chain.
    if (!chain.length) chain = route;
    if (!chain.length) {
      return sendJson(res, 503, {
        error: { code: 503, message: 'no free models to try: discovery found none and no chain is configured' },
      });
    }

    const roundsLimit = reqMaxRounds > 0 ? reqMaxRounds : MAX_ROUNDS;
    const startedAt = Date.now();
    let round = 0;
    let lastError = null;
    let totalAttempts = 0;

    // Persistent retry rounds: each round walks the whole chain; between
    // rounds we back off exponentially (default 5s..5m, then 5m forever).
    while (true) {
      round++;
      stats.rounds++;
      for (let i = 0; i < chain.length; i++) {
        const model = chain[i];
        stats.attempts++; totalAttempts++;
        log(`round ${round}, attempt ${i + 1}/${chain.length}: ${model}`);
        const r0 = await attempt(model, parsed, clientAbort.signal, stream);
        if (clientGone) return log('client disconnected; stopping rounds');
        let r = r0;
        // 429 is not "this model is gone": it means the model exists but its
        // shared free capacity is busy right now. Switching models on 429 just
        // spends another offer's quota and usually 429s too, so wait out the
        // same model first — ten widening gaps by default, never less than the
        // platform's own Retry-After hint, and bounded by the request lifetime.
        for (let rl = 0; !r.ok && r.status === 429 && rl < MAX_429_RETRIES; rl++) {
          let wait = RATE_LIMIT_BACKOFF_MS[Math.min(rl, RATE_LIMIT_BACKOFF_MS.length - 1)];
          if (r.retryAfter && r.retryAfter > wait) {
            wait = r.retryAfter;
            log(`429 on ${model}: honouring upstream Retry-After of ${(wait / 1000).toFixed(0)}s`);
          }
          wait = Math.max(wait, MIN_BACKOFF_MS);
          if (MAX_WAIT_MS > 0) {
            const remaining = startedAt + MAX_WAIT_MS - Date.now();
            if (remaining < MIN_BACKOFF_MS) {
              log(`429 on ${model}: request lifetime budget exhausted; moving on`);
              break;
            }
            if (wait > remaining) wait = remaining;
          }
          stats.rateLimited429++;
          log(`429 on ${model}: retry ${rl + 1}/${MAX_429_RETRIES} in ${(wait / 1000).toFixed(1)}s`);
          const until429 = Date.now() + wait;
          while (Date.now() < until429) {
            if (clientGone) return log('client disconnected during 429 backoff');
            await sleep(Math.min(250, until429 - Date.now()));
          }
          stats.attempts++; totalAttempts++;
          r = await attempt(model, parsed, clientAbort.signal, stream);
          if (clientGone) return log('client disconnected; stopping rounds');
        }
        if (r.ok) {
          stats.successes++;
          if (i > 0) stats.failovers++;
          if (round > 1) stats.retries++;
          const wonPool = poolOf(model);
          if (wonPool) wonPool.lastGood = model;
          lastGood = model;
          log(`success via ${model}${wonPool ? ` [${wonPool.id}]` : ''} in ${(r.ms / 1000).toFixed(1)}s (round ${round}, attempt ${i + 1}, total tries ${totalAttempts})`);
          res.writeHead(200, {
            'Content-Type': stream ? 'text/event-stream' : 'application/json',
            'Cache-Control': 'no-cache',
            'X-Numes-Free-Model': model,
            'X-Numes-Free-Pool': wonPool?.id ?? 'numes',
            'X-Numes-Free-Attempts': String(totalAttempts),
            'X-Numes-Free-Round': String(round),
          });
          if (!stream) {
            return void res.end(r.text ?? '');
          }
          // Stream through with an idle watchdog: a stalled upstream ends
          // the response; failover after partial output is unsafe.
          const reader = r.res.body.getReader();
          let idle = null;
          let streamDone = false;
          const armIdle = () => new Promise((_, rej) => {
            idle = setTimeout(() => rej(new Error('idle timeout')), IDLE_TIMEOUT_MS);
          });
          const onAbort = () => { reader.cancel().catch(() => {}); };
          clientAbort.signal.addEventListener('abort', onAbort, { once: true });
          try {
            while (!clientGone) {
              const readPromise = reader.read();
              // Avoid unhandled rejection if the idle timer wins the race first.
              readPromise.catch(() => {});
              const chunk = await Promise.race([readPromise, armIdle()]);
              clearTimeout(idle);
              if (chunk.done) { streamDone = true; break; }
              if (!res.write(Buffer.from(chunk.value)) && !clientGone) {
                await new Promise((resolve) => {
                  const finish = () => { res.off('close', finish); resolve(); };
                  res.once('drain', finish);
                  res.once('close', finish);
                });
              }
            }
          } catch (err) {
            log(`stream aborted via ${model}: ${err.message}`);
            reader.cancel().catch(() => {});
          } finally {
            if (idle) clearTimeout(idle);
            clientAbort.signal.removeEventListener('abort', onAbort);
            r.cleanup?.(streamDone);
            if (!res.writableEnded) res.end();
          }
          return;
        }
        stats.failures++;
        stats.lastError = { model, pool: r.pool ?? null, status: r.status, at: new Date().toISOString() };
        lastError = r;
        log(`fail ${model}${r.pool ? ` [${r.pool}]` : ''}: ${r.status} ${String(r.body).slice(0, 160)}`);
        // 401/402/403 mean the account or key is unusable: rounds are futile.
        if (r.fatal) {
          log(`fatal error ${r.status}: stopping rounds`);
          const poolLabel = poolOf(model)?.label ?? 'The provider';
          return sendJson(res, r.status, {
            error: {
              code: r.status,
              message: `${poolLabel} rejected the key (HTTP ${r.status}); retrying cannot fix this`,
              metadata: { error_type: r.status === 401 ? 'invalid_credentials' : 'insufficient_or_forbidden', last_upstream: String(r.body).slice(0, 300) },
            },
          });
        }
        if (i === chain.length - 1) break;
      }

      // Every model failed this round.  Decide whether to have another one.
      if (roundsLimit > 0 && round >= roundsLimit) break;
      if (MAX_WAIT_MS > 0 && Date.now() >= startedAt + MAX_WAIT_MS) {
        log(`round ${round}: request lifetime cap ${MAX_WAIT_MS / 1000}s reached; giving up`);
        break;
      }
      // Retry-After-aware wait: when the platform said how long to wait
      // (429 rate_limited, 503 service_unavailable), honour the larger of
      // its hint and our own backoff; never wait less than the hint.
      let wait = BACKOFF_MS.length ? BACKOFF_MS[Math.min(round - 1, BACKOFF_MS.length - 1)] : 5000;
      if (lastError?.retryAfter && lastError.retryAfter > wait) {
        wait = lastError.retryAfter;
        log(`round ${round}: honouring upstream Retry-After of ${(wait / 1000).toFixed(0)}s`);
      }
      wait = Math.max(wait, MIN_BACKOFF_MS);
      // Cap the total request lifetime: do not sleep past MAX_WAIT_MS or
      // start another round if less than MIN_BACKOFF_MS of budget remains.
      if (MAX_WAIT_MS > 0) {
        const remaining = startedAt + MAX_WAIT_MS - Date.now();
        if (remaining < MIN_BACKOFF_MS) {
          log(`round ${round}: request lifetime budget exhausted (${Math.max(0, remaining)}ms left); giving up`);
          break;
        }
        if (wait > remaining) {
          wait = remaining;
          log(`round ${round}: clamping wait to ${Math.round(wait / 1000)}s (request lifetime cap ${MAX_WAIT_MS / 1000}s)`);
        }
      }
      log(`round ${round} exhausted (${totalAttempts} tries); retrying in ${wait / 1000}s`);
      // Sleep in short slices so a disconnecting client aborts promptly.
      const until = Date.now() + wait;
      while (Date.now() < until) {
        if (clientGone) return log('client disconnected during backoff');
        await sleep(Math.min(1000, until - Date.now()));
      }
    }

    log(`all rounds exhausted: ${round} rounds, ${totalAttempts} tries`);
    sendJson(res, lastError?.status && lastError.status >= 400 ? lastError.status : 503, {
      error: {
        code: lastError?.status || 503,
        message: `all Numes free models failed after ${round} round(s) / ${totalAttempts} attempt(s); nothing was charged for failed attempts`,
        metadata: {
          error_type: 'provider_unavailable',
          rounds: round,
          attempts: totalAttempts,
          last_model: chain[chain.length - 1],
          last_upstream: String(lastError?.body || '').slice(0, 300),
        },
      },
    });
  } catch (err) {
    log('handler error:', err?.message || err);
    sendJson(res, 500, { error: { message: 'proxy handler error', detail: String(err?.message || err) } });
  } finally {
    if (clientGone && !res.writableEnded) res.end();
  }
});

  let discoveryTimer = null;

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(PORT, HOST, () => {
        server.off('error', reject);
        boundPort = server.address().port;
        if (!options.quiet) {
          log(`listening on http://${HOST}:${boundPort} (${activeChain().length} free models across ${pools.size} pool(s))`);
          for (const pool of poolList()) {
            log(`pool ${pool.id}: ${poolChain(pool).length} free model(s) from ${pool.upstream}${pool.pinned ? ' (pinned chain)' : ''}`);
          }
          log(`primary upstream ${UPSTREAM}; key source: ${options.apiKey ? 'explicit' : (process.env.NUMES_API_KEY ? 'env' : '~/.dsh/.credentials.yaml')}`);
          log(`retry rounds: backoff ${BACKOFF_MS.map(m => m / 1000 + 's').join(' → ') || 'none'}${BACKOFF_MS.length ? ' → then ' + (BACKOFF_MS[BACKOFF_MS.length - 1] / 1000) + 's forever' : ''}, max rounds ${MAX_ROUNDS || '∞'}`);
          log(`free guard: :free suffix + provider.max_price{0,0} on every request; paid routes impossible`);
          log(`request lifetime cap: ${MAX_WAIT_MS > 0 ? (MAX_WAIT_MS / 1000) + 's' : 'none'}`);
        }
        if (DISCOVERY_MS > 0) {
          if (!options.quiet) log(`catalogue discovery: every ${DISCOVERY_MS / 1000}s from GET /models per pool`);
          void discoverFreeModels();
          discoveryTimer = setInterval(() => { void discoverFreeModels(); }, DISCOVERY_MS);
          discoveryTimer.unref?.();
        } else if (!options.quiet) {
          log('catalogue discovery: disabled (NUMES_PROXY_DISCOVERY_MS=0)');
        }
        if (options.unref) server.unref();
        resolve({
          server,
          port: boundPort,
          url: `http://${HOST}:${boundPort}`,
          discoverFreeModels,
          activeChain,
          listModelsPayload,
          pools: () => poolList().map(pool => ({
            id: pool.id,
            label: pool.label,
            upstream: pool.upstream,
            pinned: pool.pinned,
            chain: poolChain(pool),
            lastGood: pool.lastGood,
            discovered: pool.discovered ?? null,
          })),
          close: () => new Promise(done => {
            if (discoveryTimer) clearInterval(discoveryTimer);
            server.close(() => done());
            server.closeAllConnections?.();
          }),
        });
      });
    });
  }

  return { start, server, discoverFreeModels, activeChain, listModelsPayload };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const key = resolveKey();
  if (!key) {
    console.error('[numes-proxy] no key: set NUMES_API_KEY or store it in ~/.dsh/.credentials.yaml');
    process.exit(1);
  }
  const proxy = createProxy({ apiKey: key });
  const running = await proxy.start();
  // Close the listener on shutdown so a restart can rebind the port at once.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      console.log(new Date().toISOString(), `${signal}: closing listener`);
      void running.close().then(() => process.exit(0));
      // Do not wait forever for in-flight rounds (they can span minutes).
      setTimeout(() => process.exit(0), 3_000).unref();
    });
  }
}
