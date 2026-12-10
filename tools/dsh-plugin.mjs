/**
 * dsh-plugin.mjs — DeepSeek Harness Cordis plugin (`numes-deepseek-harness/plugin`).
 *
 * Registers the `numes-free` provider directly on DSH's `llm` runtime (`inject = ['llm']`),
 * working across DSH 0.2.2-rc.x and 0.2.3+ without touching or overwriting `llm-pi-ai`.
 *
 * Dynamic UI/UX behaviour:
 *   1. Attaches to the standalone failover proxy on 127.0.0.1:8787 (or NUMES_PROXY_PORT)
 *      if running; otherwise auto-starts an embedded failover proxy in-process on 127.0.0.1
 *      using NUMES_API_KEY / credentials service / `$DSH_HOME/.credentials.yaml`.
 *   2. Watches `/v1/models` and updates `listModels('numes-free')` dynamically with
 *      `numes-free-auto` (`$0 · N live` badge) plus every currently live `:free` model.
 *   3. Emits `llm/models-updated('numes-free')` on every catalogue change so the DSH
 *      composer picker and `/model` popup refresh live without restarting DSH.
 *
 * Zero external dependencies. Node 18+.
 */
import { createProxy, resolveKey } from './numes-free-failover.mjs';

export const name = 'numes-free-plugin';
export const inject = ['llm'];

const PROVIDER_ID = 'numes-free';
const PROVIDER_NAME = 'Free models (auto-failover)';

/** Display names for the free pools the proxy can mount. */
const POOL_LABELS = { numes: 'Numes', openrouter: 'OpenRouter' };

// The proxy is a separate process: it can be restarting, still booting, or
// briefly refusing connections. A single failed `fetch` used to surface as
// "numes proxy unreachable ... fetch failed" and end the turn, so the adapter
// now waits it out with the same patient schedule it uses for 429 — ten
// widening gaps (~3 minutes end to end) before giving up for real.
const DEFAULT_TRANSPORT_BACKOFF_MS = [1_000, 2_000, 3_000, 5_000, 8_000, 13_000, 20_000, 30_000, 45_000, 60_000];

function transportBackoffMs() {
  const raw = process.env.NUMES_PLUGIN_TRANSPORT_BACKOFF_MS || DEFAULT_TRANSPORT_BACKOFF_MS.join(',');
  const parsed = raw.split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n >= 0);
  return parsed.length ? parsed : DEFAULT_TRANSPORT_BACKOFF_MS;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function blocksOf(content) {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }];
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return { type: 'text', text: part };
      if (part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text') {
        return { type: 'text', text: String(part.text ?? '') };
      }
      return part;
    }).filter(block => block !== null && typeof block === 'object');
  }
  return [];
}

function textOf(blocks) {
  const parts = [];
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function toolResultsOf(message) {
  if (message?.role === 'tool') {
    const id = String(message?.toolCallId ?? message?.source?.callId ?? '');
    return id ? [{ callId: id, content: blocksOf(message.content) }] : [];
  }
  const out = [];
  for (const block of blocksOf(message?.content)) {
    if (block?.type !== 'tool-result') continue;
    const id = String(block.toolCallId ?? message?.source?.callId ?? '');
    if (id) out.push({ callId: id, content: blocksOf(block.content) });
  }
  return out;
}

/**
 * Drop unanswered tool calls and orphan tool results so interrupted turns
 * never trigger 400 invalid_request_error on subsequent turns.
 */
export function repairToolPairing(messages) {
  const list = messages ?? [];
  const answered = new Set();
  for (const m of list) {
    for (const r of toolResultsOf(m)) answered.add(r.callId);
  }
  const keptCalls = new Set();
  const out = [];
  for (const m of list) {
    const results = toolResultsOf(m);
    if (results.length > 0) {
      if (m.role === 'tool') {
        if (keptCalls.has(results[0].callId)) out.push(m);
        continue;
      }
      const kept = new Set(results.filter(r => keptCalls.has(r.callId)).map(r => r.callId));
      const blocks = blocksOf(m.content);
      const rest = blocks.filter(b => b?.type !== 'tool-result' || kept.has(String(b.toolCallId ?? m.source?.callId ?? '')));
      if (rest.length === blocks.length) out.push(m);
      else if (rest.length > 0) out.push({ ...m, content: rest });
      continue;
    }
    if (m?.role === 'tool') continue;
    if (m?.role !== 'assistant') { out.push(m); continue; }
    const blocks = blocksOf(m.content);
    const toolBlocks = blocks.filter(b => b?.type === 'tool-call');
    const calls = toolBlocks.filter(b => answered.has(String(b.id ?? '')) && String(b.name ?? '') !== '');
    for (const call of calls) keptCalls.add(String(call.id));
    if (calls.length === toolBlocks.length) {
      if (calls.length > 0 || blocks.some(b => b?.type === 'text' && b.text)) out.push(m);
      continue;
    }
    if (calls.length === 0) {
      if (blocks.some(b => b?.type === 'text' && b.text)) {
        out.push({ ...m, content: blocks.filter(b => b?.type !== 'tool-call') });
      }
      continue;
    }
    out.push({ ...m, content: blocks.filter(b => b?.type !== 'tool-call' || calls.includes(b)) });
  }
  return out;
}

/** Convert DSH GenerateOptions messages + system prompt to OpenAI Chat Completions messages. */
export function toOpenAiMessages(options) {
  const out = [];
  if (typeof options?.system === 'string' && options.system.trim()) {
    out.push({ role: 'system', content: options.system });
  }
  for (const m of repairToolPairing(options?.messages ?? [])) {
    const results = toolResultsOf(m);
    if (results.length > 0) {
      for (const r of results) {
        out.push({ role: 'tool', tool_call_id: r.callId, content: textOf(r.content) || '(no output)' });
      }
      const rest = blocksOf(m.content).filter(b => b?.type !== 'tool-result');
      if (m.role === 'user') {
        const t = textOf(rest);
        if (t) out.push({ role: 'user', content: t });
      }
      continue;
    }
    const blocks = blocksOf(m.content);
    if (m.role === 'system' || m.role === 'developer') {
      const t = textOf(blocks);
      if (t) out.push({ role: 'system', content: t });
    } else if (m.role === 'user') {
      const t = textOf(blocks);
      if (t) out.push({ role: 'user', content: t });
    } else if (m.role === 'assistant') {
      const t = textOf(blocks);
      const calls = blocks
        .filter(b => b?.type === 'tool-call')
        .map(b => ({
          id: String(b.id ?? ''),
          type: 'function',
          function: {
            name: String(b.name ?? ''),
            arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}),
          },
        }));
      if (!t && calls.length === 0) continue;
      const entry = { role: 'assistant', content: t || null };
      if (calls.length > 0) entry.tool_calls = calls;
      out.push(entry);
    }
  }
  return out;
}

function toOpenAiTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  return tools.map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || { type: 'object', properties: {} },
    },
  }));
}

/**
 * Build dynamic DSH catalog entries from proxy `/v1/models` payload.
 *
 * The payload is cross-pool: a row may name `pool: 'numes'` or
 * `pool: 'openrouter'`, and the display name says which catalogue served it
 * so a picker full of `:free` ids stays readable. A row without a pool is
 * treated as Numes, which is what an older proxy sends.
 * @param {Array<object>} items - `/v1/models` rows.
 * @returns {Array<object>} DSH catalog entries: the auto-failover row first.
 */
export function buildCatalogEntries(items = []) {
  const seen = new Set();
  const live = [];
  for (const item of items) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id || !id.endsWith(':free') || seen.has(id)) continue;
    seen.add(id);
    const cw = Number(item.context_window);
    const mt = Number(item.max_tokens);
    const pool = typeof item.pool === 'string' && item.pool.trim() ? item.pool.trim() : 'numes';
    const poolLabel = POOL_LABELS[pool] ?? pool;
    live.push({
      id,
      pool,
      name: typeof item.name === 'string' && item.name.trim()
        ? `${poolLabel} free — ${item.name.trim()}`
        : `${poolLabel} free — ${id}`,
      contextWindow: Number.isFinite(cw) && cw > 0 ? cw : 1048576,
      maxTokens: Number.isFinite(mt) && mt > 0 ? mt : 65536,
    });
  }
  const maxContext = live.reduce((m, x) => Math.max(m, x.contextWindow), 1048576);
  const pools = [...new Set(live.map(m => m.pool))];
  const autoEntry = {
    id: 'numes-free-auto',
    name: 'Free models (auto-failover)',
    description: live.length
      ? `Automatic failover across ${live.length} live :free models from ${pools.map(p => POOL_LABELS[p] ?? p).join(' + ')}`
      : 'Automatic failover across free :free models',
    badge: {
      text: { en: live.length ? `$0 · ${live.length} live` : '$0 · auto' },
      tone: live.length ? 'success' : 'warning',
    },
    contextWindow: maxContext,
    maxTokens: 65536,
  };
  return [
    autoEntry,
    ...live.map(m => ({
      ...m,
      description: `Tries ${m.id} first (${POOL_LABELS[m.pool] ?? m.pool}) with automatic :free failover`,
      badge: { text: { en: '$0' }, tone: 'success' },
    })),
  ];
}

function mapFinishReason(reason) {
  if (reason === 'tool_calls') return { kind: 'tool-calls' };
  if (reason === 'length') return { kind: 'max-tokens' };
  return { kind: 'stop' };
}

function mapHttpErrorCode(status) {
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 402) return 'QUOTA';
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 400 && status <= 599) return `HTTP_${status}`;
  return 'TRANSPORT';
}

/**
 * Translate an OpenAI Chat Completions SSE response stream into DSH `StreamChunk`s.
 */
export async function* sseToStreamChunks(response, signal) {
  if (!response.body) {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: 'proxy returned empty stream body', code: 'EMPTY_RESPONSE' } } };
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let nextBlockIndex = 0;
  let reasoningIdx = null;
  let textIdx = null;
  let reasoningBuf = '';
  let textBuf = '';
  const toolSlots = new Map(); // upstream tool_call index -> { index, id, name, args }
  let finishReason = null;
  let usageChunk = null;

  const closeActiveText = function* () {
    if (reasoningIdx !== null) {
      yield { type: 'block-end', index: reasoningIdx, block: { type: 'reasoning', text: reasoningBuf } };
      reasoningIdx = null;
    }
    if (textIdx !== null) {
      yield { type: 'block-end', index: textIdx, block: { type: 'text', text: textBuf } };
      textIdx = null;
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } };
        return;
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let parsed;
        try { parsed = JSON.parse(payload); } catch { continue; }

        if (parsed.usage) {
          const u = parsed.usage;
          usageChunk = {
            inputTokens: Number(u.prompt_tokens ?? u.input_tokens ?? 0),
            outputTokens: Number(u.completion_tokens ?? u.output_tokens ?? 0),
            ...(Number.isFinite(Number(u.total_tokens)) ? { totalTokens: Number(u.total_tokens) } : {}),
            ...(Number.isFinite(Number(u.prompt_tokens_details?.cached_tokens)) ? { cacheReadTokens: Number(u.prompt_tokens_details.cached_tokens) } : {}),
            ...(Number.isFinite(Number(u.completion_tokens_details?.reasoning_tokens)) ? { reasoningTokens: Number(u.completion_tokens_details.reasoning_tokens) } : {}),
          };
        }

        const choice = parsed.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const delta = choice.delta || {};

        const rText = delta.reasoning_content ?? delta.reasoning;
        if (typeof rText === 'string' && rText.length > 0) {
          if (reasoningIdx === null) {
            reasoningIdx = nextBlockIndex++;
            yield { type: 'block-start', index: reasoningIdx, blockType: 'reasoning' };
          }
          reasoningBuf += rText;
          yield { type: 'reasoning-delta', index: reasoningIdx, text: rText };
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          if (reasoningIdx !== null) {
            yield { type: 'block-end', index: reasoningIdx, block: { type: 'reasoning', text: reasoningBuf } };
            reasoningIdx = null;
          }
          if (textIdx === null) {
            textIdx = nextBlockIndex++;
            yield { type: 'block-start', index: textIdx, blockType: 'text' };
          }
          textBuf += delta.content;
          yield { type: 'text-delta', index: textIdx, text: delta.content };
        }

        if (Array.isArray(delta.tool_calls)) {
          yield* closeActiveText();
          for (const tc of delta.tool_calls) {
            const slotKey = Number.isInteger(tc.index) ? tc.index : 0;
            let slot = toolSlots.get(slotKey);
            if (!slot) {
              slot = {
                index: nextBlockIndex++,
                id: tc.id || `call_${slotKey}`,
                name: tc.function?.name || '',
                args: '',
              };
              toolSlots.set(slotKey, slot);
              yield { type: 'block-start', index: slot.index, blockType: 'tool-call' };
            }
            if (tc.id) slot.id = tc.id;
            if (tc.function?.name) slot.name = tc.function.name;
            const argDelta = typeof tc.function?.arguments === 'string' ? tc.function.arguments : '';
            slot.args += argDelta;
            yield {
              type: 'tool-call-delta',
              index: slot.index,
              id: slot.id,
              ...(tc.function?.name ? { name: tc.function.name } : {}),
              argumentsDelta: argDelta,
            };
          }
        }
      }
    }
    yield* closeActiveText();
    for (const slot of toolSlots.values()) {
      yield {
        type: 'block-end',
        index: slot.index,
        block: { type: 'tool-call', id: slot.id, name: slot.name, arguments: slot.args },
      };
    }
    if (usageChunk) yield { type: 'usage', usage: usageChunk };
    yield { type: 'finish', reason: mapFinishReason(finishReason) };
  } catch (err) {
    reader.cancel().catch(() => {});
    if (signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } };
      return;
    }
    yield {
      type: 'finish',
      reason: { kind: 'error', failure: { message: String(err?.message || err), code: 'TRANSPORT' } },
    };
  }
}

export class NumesFreeAdapter {
  constructor(getState) {
    this.getState = getState;
  }

  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAME };
  }

  providerRetryPolicy() {
    // The proxy retries model failover, 429 and 503 itself; this policy only
    // governs DSH-level retries of a call that failed before the proxy could
    // answer. Keep them aligned with the transport schedule so a restarting
    // proxy is not turned into a failed turn by the host either.
    const schedule = transportBackoffMs();
    return Object.freeze({
      mode: 'normal',
      maxRetries: Math.max(1, schedule.length),
      retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
      initialDelayMs: schedule[0] ?? 500,
      maxDelayMs: schedule[schedule.length - 1] ?? 60_000,
      jitterRatio: 0.1,
    });
  }

  imageRequestPricing() {
    return {
      priceImages(images) {
        return images.map(image => image?.offloaded === true
          ? { visualTokens: 0, text: '[image omitted]' }
          : { visualTokens: 1024, text: '[image]' });
      },
    };
  }

  async listModels(provider) {
    await this.getState().ready?.();
    const { entries } = this.getState();
    return entries.map(e => ({
      provider,
      id: e.id,
      name: e.name,
      description: e.description,
      badge: e.badge,
      inputModalities: ['text'],
    }));
  }

  async resolveModel(provider, model) {
    await this.getState().ready?.();
    const { entries } = this.getState();
    const hit = entries.find(e => e.id === model);
    return {
      provider,
      id: model,
      name: hit?.name || model,
      inputModalities: ['text'],
      context: { contextWindow: hit?.contextWindow || 1048576 },
      defaultMaxTokens: Math.min(hit?.maxTokens || 16384, 16384),
    };
  }

  async prepareCall(provider, model) {
    await this.getState().ready?.();
    const snapshot = this.getState();
    const resolved = await this.resolveModel(provider, model);
    return {
      model: resolved,
      stream: options => this.streamWithBase(options, snapshot.baseUrl),
    };
  }

  stream(options) {
    return this.streamWithReady(options);
  }

  async * streamWithReady(options) {
    await this.getState().ready?.();
    yield* this.streamWithBase(options, this.getState().baseUrl);
  }

  async * streamWithBase(options, baseUrl) {
    if (options.signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } };
      return;
    }
    const messages = toOpenAiMessages(options);
    const tools = toOpenAiTools(options.tools);
    const body = {
      model: options.model || 'numes-free-auto',
      stream: true,
      max_tokens: options.maxTokens || 16384,
      messages,
      ...(tools ? { tools } : {}),
      ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
      ...(Array.isArray(options.stop) && options.stop.length ? { stop: options.stop } : {}),
    };
    let response;
    try {
      response = await fetchWithTransportRetry(`${baseUrl.replace(/\/+$/, '')}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: options.signal,
      }, options.signal, baseUrl);
    } catch (err) {
      if (options.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } };
        return;
      }
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message: `numes proxy unreachable at ${baseUrl}: ${err?.message || err}`, code: 'TRANSPORT' } },
      };
      return;
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      let message = errText.slice(0, 300) || `HTTP ${response.status}`;
      try {
        const j = JSON.parse(errText);
        if (j?.error?.message) message = j.error.message;
      } catch { /* raw text */ }
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message, code: mapHttpErrorCode(response.status), status: response.status } },
      };
      return;
    }

    yield* sseToStreamChunks(response, options.signal);
  }
}

/**
 * `fetch` that survives a proxy which is not listening yet.
 *
 * A transport failure here means the local proxy process is down, restarting
 * or still booting — all states that fix themselves within seconds. Retrying
 * on the same widening schedule used for 429 keeps a session alive instead of
 * ending the turn with "numes proxy unreachable ... fetch failed".
 *
 * HTTP error responses are NOT retried here: they are real answers from a live
 * proxy (503/429 already have their own handling inside it).
 */
async function fetchWithTransportRetry(url, init, signal, baseUrl) {
  const schedule = transportBackoffMs();
  let lastErr;
  for (let attempt = 0; attempt <= schedule.length; attempt++) {
    if (signal?.aborted) throw lastErr ?? new Error('request aborted');
    try {
      return await fetch(url, init);
    } catch (err) {
      lastErr = err;
      if (signal?.aborted) throw err;
      if (attempt === schedule.length) break;
      const wait = schedule[Math.min(attempt, schedule.length - 1)];
      console.warn(`[numes-free] proxy at ${baseUrl} unreachable (${err?.message || err}); retry ${attempt + 1}/${schedule.length} in ${(wait / 1000).toFixed(1)}s`);
      const until = Date.now() + wait;
      while (Date.now() < until) {
        if (signal?.aborted) throw err;
        await sleep(Math.min(250, until - Date.now()));
      }
    }
  }
  throw lastErr;
}

async function probeExternalProxy(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const json = await res.json();
    return Array.isArray(json?.data) ? json.data : [];
  } catch {
    return null;
  }
}

async function resolveNumesKey(ctx) {
  const local = resolveKey();
  if (local) return local;
  try {
    const creds = ctx.get?.('credentials');
    const resolved = await creds?.resolve?.('NUMES_API_KEY');
    if (resolved?.value) return String(resolved.value).trim();
  } catch { /* fall through */ }
  return null;
}

export function apply(ctx, _config, deps = {}) {
  const logger = ctx.logger ?? console;
  const externalPort = Number(process.env.NUMES_PROXY_PORT || 8787);
  const externalUrl = `http://127.0.0.1:${externalPort}`;
  const syncIntervalMs = Math.max(5_000, Number(process.env.NUMES_PLUGIN_SYNC_MS || 60_000));
  const createEmbeddedProxy = deps.createProxy || createProxy;
  const probeProxy = deps.probeExternalProxy || probeExternalProxy;

  // Avoid creating an empty auto-generated settings tab for this plugin.
  try {
    ctx.inject?.(['settings'], (child) => {
      child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
    });
  } catch { /* optional service */ }

  let disposed = false;
  let embedded = null;
  let syncInFlight = null;
  let initialSynced = false;
  let lastSnapshotKey = '';
  let state = {
    baseUrl: externalUrl,
    entries: buildCatalogEntries([]),
    ready: async () => { if (!initialSynced) await sync(); },
  };

  // Skip registering if a user manually defined `numes-free` in `llm-pi-ai` already.
  const existingProviders = ctx.llm.listProviders?.() || [];
  if (existingProviders.some(p => p.id === PROVIDER_ID)) {
    logger.warn?.('[numes-free] provider "numes-free" is already registered by another adapter (likely static llm-pi-ai in cordis.patch.yml); remove the static entry to enable dynamic updates');
    return { sync: async () => {} };
  }

  const adapter = new NumesFreeAdapter(() => state);
  ctx.llm.registerAdapter([PROVIDER_ID], adapter);

  function updateState(baseUrl, items) {
    if (disposed) return;
    const entries = buildCatalogEntries(items);
    const key = JSON.stringify({ baseUrl, entries });
    state = { baseUrl, entries, ready: state.ready };
    if (key !== lastSnapshotKey) {
      lastSnapshotKey = key;
      try {
        ctx.emit?.('llm/models-updated', PROVIDER_ID);
      } catch { /* optional listener */ }
    }
  }

  async function ensureEmbedded(apiKey) {
    if (disposed || embedded) return embedded;
    const proxy = createEmbeddedProxy({
      port: 0,
      apiKey,
      quiet: true,
      unref: true,
      log: (...a) => logger.info?.('[numes-free]', ...a),
      onDiscovery: (items) => {
        if (embedded && !disposed) updateState(embedded.url, items);
      },
    });
    const started = await proxy.start();
    if (disposed) {
      await started.close();
      return null;
    }
    embedded = started;
    logger.info?.(`[numes-free] embedded failover proxy listening on ${embedded.url}`);
    return embedded;
  }

  async function stopEmbedded() {
    if (!embedded) return;
    const current = embedded;
    embedded = null;
    await current.close().catch(() => {});
  }

  async function sync() {
    if (disposed) return;
    if (syncInFlight) return syncInFlight;
    syncInFlight = (async () => {
      try {
        const externalModels = await probeProxy(externalUrl);
        if (externalModels !== null) {
          if (embedded) await stopEmbedded();
          updateState(externalUrl, externalModels);
          return;
        }
        if (embedded) {
          await embedded.discoverFreeModels();
          updateState(embedded.url, embedded.listModelsPayload());
          return;
        }
        const key = await resolveNumesKey(ctx);
        if (key) {
          const started = await ensureEmbedded(key);
          if (started) {
            await started.discoverFreeModels();
            updateState(started.url, started.listModelsPayload());
          }
        }
      } catch (err) {
        logger.warn?.(`[numes-free] sync error: ${err?.message || err}`);
      }
    })();
    try { await syncInFlight; } finally { syncInFlight = null; initialSynced = true; }
  }

  ctx.llm.registerModelDiscovery?.(ctx.fiber?.entry?.options?.id ?? name, async () => {
    await sync();
    return state.entries.map(e => ({
      id: e.id,
      name: e.name,
      contextWindow: e.contextWindow,
      maxTokens: e.maxTokens,
      inputModalities: ['text'],
    }));
  });

  void sync();
  const timer = setInterval(() => { void sync(); }, syncIntervalMs);
  timer.unref?.();

  ctx.on?.('credentials/record-updated', () => { void sync(); });
  ctx.on?.('credentials/reference-updated', () => { void sync(); });

  const teardown = () => {
    disposed = true;
    clearInterval(timer);
    void stopEmbedded();
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => teardown, 'numes-free-plugin');
  } else {
    ctx.on?.('dispose', teardown);
  }

  return { sync };
}
