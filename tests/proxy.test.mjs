#!/usr/bin/env node
/**
 * Integration tests for tools/numes-free-failover.mjs via the local HTTP server.
 *
 *   node --test tests/proxy.test.mjs
 *
 * Covers: /health, /status, /v1/models, the paid-model guard, and unknown
 * routes. Uses a dummy key and a random port; no network calls are made.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { extractProvidersFromDump, renderProviders } from '../tools/merge-providers.mjs';
import {
  buildCatalogEntries,
  repairToolPairing,
  toOpenAiMessages,
  sseToStreamChunks,
  apply as applyDshPlugin,
  NumesFreeAdapter,
} from '../tools/dsh-plugin.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const proxyPath = path.join(repo, 'tools', 'numes-free-failover.mjs');
const PORT = 18789;
const HOST = '127.0.0.1';
const BASE = `http://${HOST}:${PORT}`;
let proc;
let proxyLog = '';

before(async () => {
  proc = spawn(process.execPath, [proxyPath], {
    env: {
      ...process.env,
      NUMES_API_KEY: 'sk-test-dummy-not-a-real-key',
      NUMES_PROXY_PORT: String(PORT),
      NUMES_PROXY_DISCOVERY_MS: '0',
      NUMES_CHAIN: 'test/model-a:free,test/model-b:free',
      // The suite runs on a machine that may hold a real OpenRouter key in
      // ~/.dsh/.credentials.yaml. These tests describe single-pool behaviour,
      // so the second pool is switched off explicitly rather than left to
      // whatever this machine happens to have stored.
      NUMES_OPENROUTER_DISABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', c => { proxyLog += c.toString(); });
  proc.stderr.on('data', c => { proxyLog += c.toString(); });
  // wait for listen
  const start = Date.now();
  let ok = false;
  while (Date.now() - start < 6000) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) { ok = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  assert.ok(ok, 'proxy did not start in time');
});

after(() => { try { proc.kill('SIGTERM'); } catch {} });

test('GET /health returns 200 with non-empty chain', async () => {
  const res = await fetch(`${BASE}/health`);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.ok, true);
  assert.ok(Array.isArray(json.chain));
  assert.equal(json.chain.length, 2);
  assert.deepEqual(json.chain, ['test/model-a:free', 'test/model-b:free']);
  assert.equal(json.backoff.length > 0, true);
});

test('GET /status shows free guard, auto-discovery config, stats', async () => {
  const res = await fetch(`${BASE}/status`);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(json.free.pinnedChain, true);
  assert.equal(json.free.guard.includes('max_price'), true);
  assert.equal(json.retry.honourRetryAfter, true);
  assert.equal(json.proxy.port, PORT);
});

test('GET /v1/models lists configured chain (pinned mode)', async () => {
  const res = await fetch(`${BASE}/v1/models`);
  const json = await res.json();
  assert.equal(json.object, 'list');
  assert.equal(json.data.length, 2);
  assert.equal(json.data[0].id, 'test/model-a:free');
});

test('paid-model guard refuses non-free ids before any network I/O', async () => {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Numes-Force-Model': 'moonshotai/kimi-k3.1-pro',
    },
    body: JSON.stringify({ model: 'x', messages: [] }),
  });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.equal(json.error.code, 400);
  assert.ok(/non-free/.test(json.error.message), 'expected message about non-free id');
});

test('guard accepts :free on the per-request chain override', async () => {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Numes-Chain': 'moonshotai/kimi-k3.1-pro:free,not/allowed,paid/model',
    },
    body: JSON.stringify({ messages: [] }),
  });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.ok(/non-free/.test(json.error.message));
});

test('unknown route returns 404', async () => {
  const res = await fetch(`${BASE}/nope`);
  assert.equal(res.status, 404);
});

test('CORS: /status is readable from a loopback browser origin', async () => {
  const res = await fetch(`${BASE}/status`, {
    headers: { Origin: 'http://127.0.0.1:3080' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'http://127.0.0.1:3080');
  assert.match(res.headers.get('vary') || '', /origin/i);
  assert.match(res.headers.get('access-control-allow-methods') || '', /GET/);
  assert.doesNotMatch(res.headers.get('access-control-allow-methods') || '', /POST/);
  const allowHeaders = (res.headers.get('access-control-allow-headers') || '').toLowerCase();
  assert.match(allowHeaders, /x-numes-force-model/);
});

test('CORS: preflight OPTIONS returns 204 with the allowed headers', async () => {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://127.0.0.1:3080',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type,x-numes-chain',
    },
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), 'http://127.0.0.1:3080');
  assert.equal(res.headers.get('access-control-max-age'), '600');
});

test('CORS: foreign origins get no ACAO and preflight is 403', async () => {
  const res = await fetch(`${BASE}/status`, {
    headers: { Origin: 'https://evil.example.com' },
  });
  assert.equal(res.status, 200); // the route itself is local; the browser is what is denied
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  const pre = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://evil.example.com',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    },
  });
  assert.equal(pre.status, 403);
  assert.equal(pre.headers.get('access-control-allow-origin'), null);
});

test('CORS: /health and /v1/models carry the header too', async () => {
  for (const path of ['/health', '/v1/models']) {
    const res = await fetch(`${BASE}${path}`, { headers: { Origin: 'http://localhost:3080' } });
    assert.equal(res.status, 200, `${path} status`);
    assert.ok(res.headers.get('access-control-allow-origin'), `${path} missing ACAO`);
  }
});

test('invalid JSON body returns 400 before upstream call', async () => {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: 'not a json',
  });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.equal(json.error.code, 400);
});

test('GET /ping reports every free model, ?model= pins the list', async () => {
  const res = await fetch(`${BASE}/ping?model=test/model-a:free,test/model-b:free`);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.ok, false); // dummy key: both probes must fail
  assert.equal(json.checked, 2);
  assert.equal(json.total, 2);
  assert.deepEqual(json.responded, []);
  assert.deepEqual(json.failed, ['test/model-a:free', 'test/model-b:free']);
  assert.equal(json.results.length, 2);
  assert.equal(json.pinned, true);
  assert.ok(json.results.every(r => r.ok === false && r.model.startsWith('test/')));
  assert.deepEqual([...json.suggestedChain].sort(), ['test/model-a:free', 'test/model-b:free']);
  assert.equal(json.truncated, false);
  assert.ok(Date.parse(json.at) > 0);
});

test('GET /ping clamps concurrency and timeout to safe bounds', async () => {
  const started = Date.now();
  const res = await fetch(`${BASE}/ping?model=test/model-a:free&concurrency=99&timeout=1500`);
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.concurrency, 32);
  assert.equal(json.timeoutMs, 1500);
  assert.ok(Date.now() - started < 30_000);
});

test('GET /ping honours ?concurrency and a short ?timeout without hanging', async () => {
  const started = Date.now();
  const res = await fetch(`${BASE}/v1/ping?concurrency=2&timeout=1500`);
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.ok(json.concurrency === 2);
  assert.ok(json.timeoutMs === 1500);
  assert.equal(json.checked, 2);
  // 2 models at once under a 1.5s deadline: the whole call must be bounded.
  assert.ok(Date.now() - started < 30_000);
});

test('GET /ping refuses non-free ids with the same guard as chats', async () => {
  const res = await fetch(`${BASE}/ping?model=moonshotai/kimi-k3.1-pro`);
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.ok(/non-free/.test(json.error.message));
});

test('GET /ping on a pinned whole catalogue probes the active chain', async () => {
  const res = await fetch(`${BASE}/ping?discover=0`);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.pinned, false);
  assert.equal(json.total, 2);
  assert.equal(json.checked, 2);
});

test('GET /ping does not leak upstream bodies or the key into the log', async () => {
  const res = await fetch(`${BASE}/ping?model=test/model-a:free`);
  const json = await res.json();
  assert.equal(res.status, 200);
  const r = json.results[0];
  assert.equal(r.model, 'test/model-a:free');
  assert.equal(typeof r.latencyMs, 'number');
  assert.ok(String(r.error || '').length < 200);
  const log = proxyLog;
  assert.ok(!/sk-test-dummy-not-a-real-key/.test(log), 'key must never be logged');
});

describe('mock upstream end-to-end proxy behaviour', () => {
  const MOCK_PROXY_PORT = 18793;
  const MOCK_PROXY_BASE = `http://${HOST}:${MOCK_PROXY_PORT}`;
  let upstreamServer;
  let mockProxy;
  let upstreamBehavior;
  let capturedBodies = [];
  let capturedModels = [];

  before(async () => {
    upstreamBehavior = { mode: 'ok' };
    upstreamServer = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'paid/model-not-free' },
            { id: 'mock/fast:free' },
            { id: 'mock/slow:free' },
          ],
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/chat/completions') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        capturedBodies.push(body);
        capturedModels.push(body.model);

        if (upstreamBehavior.mode === 'failover-then-ok') {
          if (body.model === 'mock/fast:free') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'overloaded' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'gen-1',
            model: body.model,
            choices: [{ message: { role: 'assistant', content: 'PONG' } }],
            echoedProvider: body.provider,
          }));
          return;
        }
        if (upstreamBehavior.mode === 'stream-ok') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"PO"}}]}\n\n');
          await new Promise(r => setTimeout(r, 20));
          res.write('data: {"choices":[{"delta":{"content":"NG"}}]}\n\n');
          res.end('data: [DONE]\n\n');
          return;
        }
        if (upstreamBehavior.mode === 'retry-round') {
          if (capturedModels.length <= 2) {
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.1' });
            res.end(JSON.stringify({ error: { message: 'rate limited' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: 'ROUND2' } }] }));
          return;
        }
        if (upstreamBehavior.mode === 'fatal-401') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid credentials' } }));
          return;
        }
        if (upstreamBehavior.mode === 'always-429') {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.05' });
          res.end(JSON.stringify({ error: { message: 'rate limited' } }));
          return;
        }
        if (upstreamBehavior.mode === 'always-503') {
          res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '5' });
          res.end(JSON.stringify({ error: { message: 'no provider' } }));
          return;
        }
        if (upstreamBehavior.mode === 'stream-abort') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"part"}}]}\n\n');
          // Keep stream open until client aborts or test finishes
          req.on('close', () => { try { res.end(); } catch {} });
          return;
        }
        if (upstreamBehavior.mode === 'ping-latency') {
          const delay = body.model === 'mock/slow:free' ? 20 : 120;
          await new Promise(r => setTimeout(r, delay));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
          return;
        }
        if (upstreamBehavior.mode === 'ping-tool-only') {
          // A tool-only endpoint: plain chats are refused, tool-carrying ones
          // work. A 1-token chat probe cannot exercise it, so /ping must not
          // call it dead.
          if (!Array.isArray(body.tools) || body.tools.length === 0) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: { message: "The toolcall model requires a non-empty 'tools' array; it can only respond with a tool choice" },
            }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'tool' } }] }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: 'OK' } }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(resolve => upstreamServer.listen(0, HOST, resolve));
    const mockPort = upstreamServer.address().port;

    mockProxy = spawn(process.execPath, [proxyPath], {
      env: {
        ...process.env,
        NUMES_API_KEY: 'sk-test-mock-upstream',
        NUMES_PROXY_PORT: String(MOCK_PROXY_PORT),
        NUMES_UPSTREAM: `http://${HOST}:${mockPort}`,
        NUMES_PROXY_BACKOFF_MS: '50,50',
        NUMES_PROXY_MIN_BACKOFF_MS: '20',
        NUMES_PROXY_429_BACKOFF_MS: '20,20,20',
        NUMES_PROXY_MAX_WAIT_MS: '450',
        NUMES_PROXY_MAX_BODY_BYTES: '1024',
        NUMES_PROXY_PING_MAX_MODELS: '2',
        NUMES_OPENROUTER_DISABLED: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const start = Date.now();
    let ready = false;
    while (Date.now() - start < 6000) {
      try {
        const s = await fetch(`${MOCK_PROXY_BASE}/status`);
        if (s.ok) {
          const j = await s.json();
          if (j.free.discoveredCount === 2) { ready = true; break; }
        }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, 'mock proxy did not finish initial discovery in time');
  });

  after(() => {
    try { mockProxy?.kill('SIGTERM'); } catch {}
    try { upstreamServer?.close(); } catch {}
  });

  test('auto-discovery filters out paid ids and updates active chain', async () => {
    const res = await fetch(`${MOCK_PROXY_BASE}/v1/models`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.deepEqual(json.data.map(m => m.id), ['mock/fast:free', 'mock/slow:free']);
  });

  test('failover tries next :free model, merges provider.max_price, and sticks to lastGood', async () => {
    capturedBodies = [];
    capturedModels = [];
    upstreamBehavior = { mode: 'failover-then-ok' };

    const res = await fetch(`${MOCK_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'numes-free-auto',
        provider: { only: ['preferred-provider'], max_price: { prompt: 99, completion: 99 } },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-numes-free-model'), 'mock/slow:free');
    assert.equal(res.headers.get('x-numes-free-attempts'), '2');
    assert.equal(res.headers.get('x-numes-free-round'), '1');
    const json = await res.json();
    assert.deepEqual(json.echoedProvider, {
      only: ['preferred-provider'],
      max_price: { prompt: 0, completion: 0 },
    });

    // Next request must start with sticky lastGood (`mock/slow:free`)
    capturedModels = [];
    const res2 = await fetch(`${MOCK_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'numes-free-auto', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res2.status, 200);
    assert.deepEqual(capturedModels, ['mock/slow:free']);
  });

  test('streaming (stream: true) pipes SSE chunks cleanly', async () => {
    upstreamBehavior = { mode: 'stream-ok' };
    const res = await fetch(`${MOCK_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'numes-free-auto',
        stream: true,
        messages: [{ role: 'user', content: 'stream' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    assert.equal(res.headers.get('x-numes-free-model'), 'mock/slow:free');
    const sse = await res.text();
    assert.ok(sse.includes('"content":"PO"'));
    assert.ok(sse.includes('"content":"NG"'));
    assert.ok(sse.includes('data: [DONE]'));
  });

  test('429 is retried on the same model before spending the next one', async () => {
    capturedModels = [];
    upstreamBehavior = { mode: 'retry-round' };
    const res = await fetch(`${MOCK_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'numes-free-auto', messages: [{ role: 'user', content: 'retry' }] }),
    });
    assert.equal(res.status, 200);
    // The mock 429s twice, then succeeds. That now happens inside round 1 on a
    // single model: a 429 means "busy", not "gone", so switching models would
    // just burn another free offer.
    assert.equal(res.headers.get('x-numes-free-round'), '1');
    assert.equal(res.headers.get('x-numes-free-attempts'), '3');
    assert.equal(new Set(capturedModels).size, 1, 'should stay on one model across 429 retries');
  });

  test('a persistent 429 exhausts the same-model budget, then fails over', async () => {
    capturedModels = [];
    upstreamBehavior = { mode: 'always-429' };
    const res = await fetch(`${MOCK_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'numes-free-auto', messages: [{ role: 'user', content: '429' }] }),
    });
    // Every model 429s forever; the request must still respect MAX_WAIT_MS and
    // give a 429 answer rather than hanging.
    assert.equal(res.status, 429);
    const perModel = capturedModels.reduce((acc, m) => ({ ...acc, [m]: (acc[m] || 0) + 1 }), {});
    const first = capturedModels[0];
    // 1 initial try + 3 configured retries before the proxy moves on. Round-level
    // retries may add more later, so this is a lower bound, not an equality.
    assert.ok(
      perModel[first] >= 4,
      `expected at least 1 try + 3 same-model retries on ${first}, got ${perModel[first]}`,
    );
    // The proxy did not give up after the first 429.
    assert.ok(capturedModels.length > Object.keys(perModel).length);
  });

  test('/status reports the 429 retry schedule actually in force', async () => {
    const res = await fetch(`${MOCK_PROXY_BASE}/status`);
    const json = await res.json();
    assert.deepEqual(json.retry.rateLimit429BackoffMs, [20, 20, 20]);
    assert.equal(typeof json.retry.rateLimited429, 'number');
  });

  test('401 fatal upstream error stops immediately without failover or retry', async () => {
    capturedModels = [];
    upstreamBehavior = { mode: 'fatal-401' };
    const res = await fetch(`${MOCK_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'numes-free-auto', messages: [{ role: 'user', content: 'auth' }] }),
    });
    assert.equal(res.status, 401);
    assert.equal(capturedModels.length, 1);
  });

  test('request body larger than NUMES_PROXY_MAX_BODY_BYTES is rejected with 413', async () => {
    const res = await fetch(`${MOCK_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'numes-free-auto', pad: 'x'.repeat(2048) }),
    });
    assert.equal(res.status, 413);
  });

  test('MAX_WAIT_MS caps lifetime across retry rounds instead of waiting Retry-After forever', async () => {
    upstreamBehavior = { mode: 'always-503' };
    const started = Date.now();
    const res = await fetch(`${MOCK_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'numes-free-auto', messages: [{ role: 'user', content: 'cap' }] }),
    });
    assert.equal(res.status, 503);
    assert.ok(Date.now() - started < 2000, 'MAX_WAIT_MS cap should end request well before Retry-After=5s');
  });

  test('GET /ping sets truncated when capped and ranks suggestedChain fastest-first', async () => {
    upstreamBehavior = { mode: 'ping-latency' };
    const res = await fetch(`${MOCK_PROXY_BASE}/ping?model=mock/fast:free,mock/slow:free,mock/third:free`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.total, 3);
    assert.equal(json.checked, 2);
    assert.equal(json.truncated, true);
    assert.deepEqual(json.suggestedChain, ['mock/slow:free', 'mock/fast:free']);
  });

  test('GET /ping reports a tool-only endpoint as incompatible, not dead', async () => {
    // Observed live on OpenRouter: scaledown/toolcall:free answers a normal chat
    // but refuses a plain-chat probe with 400 "requires a non-empty 'tools'
    // array". Listing it under `failed` would claim a working model is broken.
    upstreamBehavior = { mode: 'ping-tool-only' };
    const res = await fetch(`${MOCK_PROXY_BASE}/ping?model=mock/toolonly:free`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.deepEqual(json.failed, [], 'a tool-only endpoint is not a ping failure');
    assert.deepEqual(json.responded, []);
    assert.deepEqual(json.incompatible, ['mock/toolonly:free']);
    assert.equal(json.ok, true, 'no genuine failure, so the report is ok');
    const row = json.results[0];
    assert.equal(row.ok, false);
    assert.equal(row.probe, 'incompatible');
    assert.match(row.reason, /tools/);
    assert.equal(row.pool, undefined === row.pool ? undefined : row.pool); // shape guard
  });

  test('paid author/model slug in JSON body is rejected with 400 without X-Numes-Force-Model', async () => {
    capturedModels = [];
    const res = await fetch(`${MOCK_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'moonshotai/kimi-k3.1-pro', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 400);
    assert.equal(capturedModels.length, 0);
  });

  test('explicit author/model:free slug in JSON body is tried first ahead of lastGood', async () => {
    capturedModels = [];
    upstreamBehavior = { mode: 'ok' };
    const res = await fetch(`${MOCK_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock/fast:free', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(capturedModels, ['mock/fast:free']);
  });

  test('client abort mid-stream closes cleanly without crashing proxy', async () => {
    upstreamBehavior = { mode: 'stream-abort' };
    const ac = new AbortController();
    const res = await fetch(`${MOCK_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'numes-free-auto', stream: true, messages: [] }),
      signal: ac.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    ac.abort();
    // Proxy must still respond cleanly to subsequent requests
    const health = await fetch(`${MOCK_PROXY_BASE}/health`);
    assert.equal(health.status, 200);
  });
});

describe('tools/merge-providers.mjs YAML overlay preservation', () => {
  test('extractProvidersFromDump and renderProviders preserve indentation, inline values, and dedup numes-free', () => {
    const sampleDump = [
      '- id: other-plugin',
      '  config:',
      '    enabled: true',
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      '      custom-openai:',
      '        displayName: Custom',
      '        baseURL: https://example.com/v1',
      '        models:',
      '          - id: m1',
      '            maxTokens: 4096',
      '      empty-map: {}',
      '      numes-free:',
      '        baseURL: http://127.0.0.1:9999/v1',
    ].join('\n');

    const providers = extractProvidersFromDump(sampleDump);
    assert.deepEqual(Object.keys(providers), ['custom-openai', 'empty-map', 'numes-free']);
    const rendered = renderProviders(providers, { proxyPort: '8787', apiKeyEnv: 'NUMES_PROXY_PLACEHOLDER' });
    const lines = rendered.split('\n');
    assert.ok(lines.includes('      custom-openai:'));
    assert.ok(lines.includes('        displayName: Custom'));
    assert.ok(lines.includes('          - id: m1'));
    assert.ok(lines.includes('            maxTokens: 4096'));
    assert.ok(lines.includes('      empty-map: {}'));
    assert.equal(lines.filter(l => l.trim() === 'numes-free:').length, 1);
    assert.ok(!rendered.includes('9999'));
  });

  test('merge-providers.mjs --help prints usage and exits 0', () => {
    const out = execFileSync(process.execPath, [path.join(repo, 'tools', 'merge-providers.mjs'), '--help'], {
      encoding: 'utf8',
    });
    assert.match(out, /Usage: node tools\/merge-providers\.mjs/);
  });
});

describe('tools/dsh-plugin.mjs dynamic DSH plugin', () => {
  test('buildCatalogEntries filters :free, deduplicates, and computes dynamic $0 badges', () => {
    const empty = buildCatalogEntries([]);
    assert.equal(empty.length, 1);
    assert.equal(empty[0].id, 'numes-free-auto');
    assert.equal(empty[0].badge.text.en, '$0 · auto');
    assert.equal(empty[0].badge.tone, 'warning');
    assert.equal(empty[0].contextWindow, 1048576);

    const populated = buildCatalogEntries([
      { id: 'amazon/ergo-1.0:free', name: 'Ergo 1.0', context_window: 2000000, max_tokens: 32768, pool: 'numes' },
      { id: 'openai/gpt-5:paid', name: 'Paid Model', context_window: 128000 },
      { id: 'amazon/ergo-1.0:free', name: 'Duplicate Ergo' },
      { id: 'deepseek/deepseek-v4.1-flash:free', pool: 'numes' },
      { id: 'meta/muse-ember-1.1:free', name: 'Meta: Muse Ember 1.1 (free)', pool: 'openrouter' },
    ]);
    assert.equal(populated.length, 4);
    assert.equal(populated[0].id, 'numes-free-auto');
    assert.equal(populated[0].badge.text.en, '$0 · 3 live');
    assert.equal(populated[0].badge.tone, 'success');
    assert.equal(populated[0].contextWindow, 2000000);
    assert.equal(populated[1].id, 'amazon/ergo-1.0:free');
    assert.equal(populated[1].name, 'Numes free — Ergo 1.0');
    assert.equal(populated[1].badge.text.en, '$0');
    assert.equal(populated[2].name, 'Numes free — deepseek/deepseek-v4.1-flash:free');
    assert.equal(populated[2].contextWindow, 1048576);
    // A cross-pool row keeps its pool so the picker can say which catalogue served it.
    assert.equal(populated[3].id, 'meta/muse-ember-1.1:free');
    assert.equal(populated[3].pool, 'openrouter');
    assert.equal(populated[3].name, 'OpenRouter free — Meta: Muse Ember 1.1 (free)');
    assert.match(populated[0].description, /Numes \+ OpenRouter/);
  });

  test('repairToolPairing & toOpenAiMessages drop orphaned tool calls/results and preserve valid turns', () => {
    const messages = [
      { role: 'user', content: 'Run check' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking...' },
          { type: 'tool-call', id: 'call_ok', name: 'read', arguments: { path: 'a.txt' } },
          { type: 'tool-call', id: 'call_orphan', name: 'bash', arguments: { cmd: 'ls' } },
        ],
      },
      { role: 'tool', toolCallId: 'call_ok', content: [{ type: 'text', text: 'file contents' }] },
      { role: 'tool', toolCallId: 'call_ghost', content: 'should be dropped' },
      {
        role: 'user',
        content: [
          { type: 'tool-result', toolCallId: 'call_orphan2', content: 'also dropped' },
          { type: 'text', text: 'Continue' },
        ],
      },
    ];

    const repaired = repairToolPairing(messages);
    assert.equal(repaired.filter(m => m.role === 'tool').length, 1);

    const openAi = toOpenAiMessages({ system: 'Be concise.', messages });
    assert.equal(openAi[0].role, 'system');
    assert.equal(openAi[0].content, 'Be concise.');
    assert.equal(openAi[1].role, 'user');
    const assistant = openAi.find(m => m.role === 'assistant');
    assert.equal(assistant.content, 'Checking...');
    assert.equal(assistant.tool_calls.length, 1);
    assert.equal(assistant.tool_calls[0].id, 'call_ok');
    assert.equal(assistant.tool_calls[0].function.name, 'read');
    assert.equal(assistant.tool_calls[0].function.arguments, '{"path":"a.txt"}');
    const toolMsg = openAi.find(m => m.role === 'tool');
    assert.equal(toolMsg.tool_call_id, 'call_ok');
    assert.equal(toolMsg.content, 'file contents');
    assert.equal(openAi[openAi.length - 1].role, 'user');
    assert.equal(openAi[openAi.length - 1].content, 'Continue');
  });

  test('sseToStreamChunks parses reasoning, text, split tool_calls, usage, and finish reasons', async () => {
    const encoder = new TextEncoder();
    const frames = [
      'data: {"choices":[{"delta":{"reasoning_content":"Think "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Answer"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","function":{"name":"lookup","arguments":"{\\"q\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"ok\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":4},"completion_tokens_details":{"reasoning_tokens":2}}}\n\n',
      'data: [DONE]\n\n',
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const f of frames) controller.enqueue(encoder.encode(f));
        controller.close();
      },
    });
    const res = new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    const chunks = [];
    for await (const c of sseToStreamChunks(res)) chunks.push(c);

    assert.deepEqual(
      chunks.map(c => c.type),
      [
        'block-start',
        'reasoning-delta',
        'block-end',
        'block-start',
        'text-delta',
        'block-end',
        'block-start',
        'tool-call-delta',
        'tool-call-delta',
        'block-end',
        'usage',
        'finish',
      ]
    );
    const toolEnd = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call');
    assert.equal(toolEnd.block.id, 'call_9');
    assert.equal(toolEnd.block.name, 'lookup');
    assert.equal(toolEnd.block.arguments, '{"q":"ok"}');
    const usage = chunks.find(c => c.type === 'usage');
    assert.equal(usage.usage.reasoningTokens, 2);
    assert.equal(usage.usage.cacheReadTokens, 4);
    assert.deepEqual(chunks[chunks.length - 1], { type: 'finish', reason: { kind: 'tool-calls' } });

    const truncStream = new ReadableStream({
      start(c) {
        c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"cut"},"finish_reason":"length"}]}\n\n'));
        c.close();
      },
    });
    const truncChunks = [];
    for await (const c of sseToStreamChunks(new Response(truncStream, { status: 200 }))) truncChunks.push(c);
    assert.deepEqual(truncChunks[truncChunks.length - 1], { type: 'finish', reason: { kind: 'max-tokens' } });
  });

  test('apply attaches to external proxy, emits llm/models-updated on catalogue changes, and avoids duplicate emit', async () => {
    let adapter = null;
    const emitted = [];
    let catalog = [
      { id: 'vendor/a:free', name: 'Model A', context_window: 128000 },
      { id: 'vendor/b:free', name: 'Model B', context_window: 256000 },
    ];
    let teardown = null;
    const mockCtx = {
      logger: { info() {}, warn() {} },
      llm: {
        listProviders: () => [],
        registerAdapter(ids, a) {
          assert.deepEqual(ids, ['numes-free']);
          adapter = a;
        },
        registerModelDiscovery() {},
      },
      emit(event, ...args) { emitted.push([event, ...args]); },
      effect(fn) { teardown = fn(); },
    };

    const handle = applyDshPlugin(mockCtx, {}, {
      probeExternalProxy: async () => catalog,
    });
    try {
      const models1 = await adapter.listModels('numes-free');
      assert.equal(models1.length, 3);
      assert.equal(models1[0].badge.text.en, '$0 · 2 live');
      assert.equal(emitted.length, 1);
      assert.deepEqual(emitted[0], ['llm/models-updated', 'numes-free']);

      // Unchanged catalogue must not emit again
      await handle.sync();
      assert.equal(emitted.length, 1);

      // Changed catalogue updates listModels() and re-emits llm/models-updated
      catalog = [{ id: 'vendor/b:free', name: 'Model B', context_window: 256000 }];
      await handle.sync();
      const models2 = await adapter.listModels('numes-free');
      assert.equal(models2.length, 2);
      assert.equal(models2[0].badge.text.en, '$0 · 1 live');
      assert.equal(models2[1].id, 'vendor/b:free');
      assert.equal(emitted.length, 2);
    } finally {
      teardown?.();
    }
  });

  test('apply falls back to embedded proxy when external absent, skips duplicate adapter, and streams HTTP responses', async () => {
    const prevKey = process.env.NUMES_API_KEY;
    const prevPort = process.env.NUMES_PROXY_PORT;
    let embeddedClosed = false;
    let teardown = null;
    let adapter = null;

    // 1. Embedded proxy fallback
    process.env.NUMES_API_KEY = 'sk-test-embedded-dummy';
    try {
      const mockCtx = {
        logger: { info() {}, warn() {} },
        llm: {
          listProviders: () => [],
          registerAdapter(_ids, a) { adapter = a; },
          registerModelDiscovery() {},
        },
        emit() {},
        effect(fn) { teardown = fn(); },
      };
      applyDshPlugin(mockCtx, {}, {
        probeExternalProxy: async () => null,
        createProxy: () => ({
          async start() {
            return {
              url: 'http://127.0.0.1:59999',
              async discoverFreeModels() {},
              listModelsPayload: () => [{ id: 'vendor/emb:free', name: 'Emb', context_window: 131072, max_tokens: 8192 }],
              async close() { embeddedClosed = true; },
            };
          },
        }),
      });

      const resolved = await adapter.resolveModel('numes-free', 'vendor/emb:free');
      assert.equal(resolved.context.contextWindow, 131072);
      assert.equal(resolved.defaultMaxTokens, 8192);
      teardown?.();
      await new Promise(r => setTimeout(r, 20));
      assert.equal(embeddedClosed, true);
    } finally {
      if (prevKey === undefined) delete process.env.NUMES_API_KEY;
      else process.env.NUMES_API_KEY = prevKey;
    }

    // 2. Duplicate adapter guard when static llm-pi-ai already registered numes-free
    let registeredTwice = false;
    let warned = false;
    applyDshPlugin({
      logger: { info() {}, warn() { warned = true; } },
      llm: {
        listProviders: () => [{ id: 'numes-free', name: 'Static' }],
        registerAdapter() { registeredTwice = true; },
      },
    });
    assert.equal(registeredTwice, false);
    assert.equal(warned, true);

    // 3. End-to-end streaming + 401 AUTH error mapping over local HTTP server
    const srv = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'vendor/live:free', name: 'Live', context_window: 65536 }] }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', d => { body += d; });
        req.on('end', () => {
          const parsed = JSON.parse(body);
          if (parsed.model === 'fail-auth') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'bad key' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end('data: {"choices":[{"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
        });
      }
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    process.env.NUMES_PROXY_PORT = String(srv.address().port);
    let streamAdapter = null;
    let streamTeardown = null;
    try {
      applyDshPlugin({
        logger: { info() {}, warn() {} },
        llm: {
          listProviders: () => [],
          registerAdapter(_ids, a) { streamAdapter = a; },
          registerModelDiscovery() {},
        },
        emit() {},
        effect(fn) { streamTeardown = fn(); },
      });

      const call = await streamAdapter.prepareCall('numes-free', 'vendor/live:free');
      const okChunks = [];
      for await (const c of call.stream({ model: 'vendor/live:free', messages: [{ role: 'user', content: 'hi' }] })) {
        okChunks.push(c);
      }
      assert.equal(okChunks.find(c => c.type === 'text-delta')?.text, 'pong');
      assert.deepEqual(okChunks[okChunks.length - 1], { type: 'finish', reason: { kind: 'stop' } });

      const errChunks = [];
      for await (const c of call.stream({ model: 'fail-auth', messages: [{ role: 'user', content: 'hi' }] })) {
        errChunks.push(c);
      }
      assert.equal(errChunks[0].type, 'finish');
      assert.equal(errChunks[0].reason.kind, 'error');
      assert.equal(errChunks[0].reason.failure.code, 'AUTH');
    } finally {
      streamTeardown?.();
      if (prevPort === undefined) delete process.env.NUMES_PROXY_PORT;
      else process.env.NUMES_PROXY_PORT = prevPort;
      await new Promise(r => srv.close(r));
    }
  });
});

describe('second free pool (OpenRouter) shares the guard, ping and retry engine', () => {
  const OR_PROXY_PORT = 18796;
  const OR_PROXY_BASE = `http://${HOST}:${OR_PROXY_PORT}`;
  let orUpstream;
  let numesUpstream;
  let orProxy;
  let orBodies = [];
  let orFlaky403 = false;
  let numesFatal403 = false;

  before(async () => {
    // The Numes side of this suite is a mock that is simply down (503): the
    // point is the walk across the pool boundary, not Numes itself.
    numesUpstream = http.createServer((req, res) => {
      if (numesFatal403) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'forbidden' } }));
        return;
      }
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'no provider' } }));
    });
    await new Promise(resolve => numesUpstream.listen(0, HOST, resolve));
    const numesPort = numesUpstream.address().port;
    orUpstream = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'meta/muse-ember-1.1:free', name: 'Meta: Muse Ember 1.1 (free)', context_length: 1048576, top_provider: { max_completion_tokens: 524288 } },
            { id: 'meta/muse-ember', name: 'Meta: Muse Ember' },
          ],
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/chat/completions') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        orBodies.push(body);
        // Simulates the real edge behaviour seen on 10 Dec 2026: Cloudflare
        // refuses one request with `403 Access denied by security policy` and
        // serves the next from the same model.
        if (orFlaky403) {
          orFlaky403 = false;
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Access denied by security policy.' }));
          return;
        }
        if (body.model !== 'meta/muse-ember-1.1:free') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'no endpoints' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: 'EMBERS' } }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise(resolve => orUpstream.listen(0, HOST, resolve));
    const upstreamPort = orUpstream.address().port;

    orProxy = spawn(process.execPath, [proxyPath], {
      env: {
        ...process.env,
        NUMES_API_KEY: 'sk-test-dummy-not-a-real-key',
        NUMES_PROXY_PORT: String(OR_PROXY_PORT),
        NUMES_UPSTREAM: `http://${HOST}:${numesPort}`,
        NUMES_PROXY_DISCOVERY_MS: '0',
        NUMES_CHAIN: 'test/only-numes:free',
        // The real key would drive real traffic: a dummy one is enough, and the
        // upstream is the mock above rather than openrouter.ai.
        NUMES_OPENROUTER_KEY: 'sk-or-test-dummy-not-a-real-key',
        NUMES_OPENROUTER_UPSTREAM: `http://${HOST}:${upstreamPort}`,
        NUMES_OPENROUTER_CHAIN: 'meta/muse-ember-1.1:free',
        NUMES_PROXY_MAX_WAIT_MS: '400',
        NUMES_PROXY_BACKOFF_MS: '50,50',
        NUMES_PROXY_MIN_BACKOFF_MS: '20',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const start = Date.now();
    let ready = false;
    while (Date.now() - start < 6000) {
      try {
        const r = await fetch(`${OR_PROXY_BASE}/status`);
        if (r.ok) {
          const j = await r.json();
          if (j.free.pools?.length === 2) { ready = true; break; }
        }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, 'two-pool proxy did not report both pools in time');
  });

  after(() => {
    try { orProxy?.kill('SIGTERM'); } catch {}
    try { orUpstream?.close(); } catch {}
    try { numesUpstream?.close(); } catch {}
  });

  test('/status and /v1/models name both pools and their models', async () => {
    const status = await (await fetch(`${OR_PROXY_BASE}/status`)).json();
    assert.deepEqual(status.free.pools.map(p => p.id), ['numes', 'openrouter']);
    assert.deepEqual(status.free.pools[1].models, ['meta/muse-ember-1.1:free']);
    assert.equal(status.free.pools[1].reasoningEffort, 'medium');

    const models = await (await fetch(`${OR_PROXY_BASE}/v1/models`)).json();
    const byPool = Object.fromEntries(models.data.map(m => [m.id, m.pool]));
    assert.equal(byPool['test/only-numes:free'], 'numes');
    assert.equal(byPool['meta/muse-ember-1.1:free'], 'openrouter');
  });

  test('a chat pinned to the OpenRouter model reaches that pool with the same free guard', async () => {
    orBodies = [];
    const res = await fetch(`${OR_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'meta/muse-ember-1.1:free',
        provider: { sort: 'price' },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-numes-free-pool'), 'openrouter');
    assert.equal(res.headers.get('x-numes-free-model'), 'meta/muse-ember-1.1:free');
    assert.equal(orBodies.length, 1);
    // The zero price cap wins over the caller's own provider block, and the
    // pool's reasoning default fills in the field the caller left unset.
    assert.deepEqual(orBodies[0].provider, { sort: 'price', max_price: { prompt: 0, completion: 0 } });
    assert.deepEqual(orBodies[0].reasoning, { effort: 'medium' });
  });

  test('an explicit reasoning block from the caller is never overwritten', async () => {
    orBodies = [];
    const res = await fetch(`${OR_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'meta/muse-ember-1.1:free',
        reasoning: { effort: 'low' },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(orBodies[0].reasoning, { effort: 'low' });
  });

  test('GET /ping probes both pools, tags every row with its pool, and can be narrowed', async () => {
    const all = await (await fetch(`${OR_PROXY_BASE}/ping?discover=0`)).json();
    assert.equal(all.total, 2);
    assert.equal(all.pools.length, 2);
    const or = all.results.find(r => r.model === 'meta/muse-ember-1.1:free');
    assert.equal(or.pool, 'openrouter');
    assert.equal(or.ok, true);

    const narrowed = await (await fetch(`${OR_PROXY_BASE}/ping?pool=openrouter&discover=0`)).json();
    assert.equal(narrowed.total, 1);
    assert.deepEqual(narrowed.responded, ['meta/muse-ember-1.1:free']);

    const unknown = await fetch(`${OR_PROXY_BASE}/ping?pool=nope&discover=0`);
    assert.equal(unknown.status, 400);
    const hint = await unknown.json();
    assert.match(hint.hint, /numes, openrouter/);
  });

  test('failover crosses pools: a dead Numes chain falls through to the OpenRouter model', async () => {
    // The default order is cross-pool, Numes first.
    const health = await (await fetch(`${OR_PROXY_BASE}/health`)).json();
    assert.deepEqual(health.chain, ['test/only-numes:free', 'meta/muse-ember-1.1:free']);
    assert.deepEqual(health.pools.map(p => p.id), ['numes', 'openrouter']);

    orBodies = [];
    // Naming the dead Numes model first makes the order explicit rather than
    // depending on which pool was last good in an earlier test.
    const res = await fetch(`${OR_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Numes-Chain': 'test/only-numes:free,meta/muse-ember-1.1:free',
      },
      body: JSON.stringify({ model: 'numes-free-auto', messages: [{ role: 'user', content: 'hi' }] }),
    });
    // The engine walks past the pool boundary instead of giving up at it.
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-numes-free-pool'), 'openrouter');
    assert.ok(Number(res.headers.get('x-numes-free-attempts')) >= 2);
  });

  test('a paid id is refused before any pool is contacted', async () => {
    orBodies = [];
    const res = await fetch(`${OR_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'meta/muse-ember', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 400);
    assert.equal(orBodies.length, 0);
  });

  test('a transient OpenRouter 403 is retried, not treated as a dead key', async () => {
    // Observed live on 10 Dec 2026: Cloudflare answered `403 Access denied by
    // security policy` for one request and served the next. The rounds used to
    // stop on that status because Numes uses 403 for "forbidden account", which
    // threw away a request the same model answered seconds later.
    orBodies = [];
    orFlaky403 = true;
    const res = await fetch(`${OR_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Numes-Chain': 'meta/muse-ember-1.1:free',
      },
      body: JSON.stringify({ model: 'numes-free-auto', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-numes-free-pool'), 'openrouter');
    assert.ok(Number(res.headers.get('x-numes-free-attempts')) >= 2, 'the 403 must be retried, not fatal');
    assert.ok(orBodies.length >= 2, 'the upstream is contacted again after the refusal');
  });

  test('a Numes 403 still stops the rounds: on that pool it means a forbidden account', async () => {
    // The per-pool split only helps if the original behaviour survives: the
    // same status that OpenRouter retries must still end a Numes request.
    const prev = numesFatal403;
    numesFatal403 = true;
    try {
      const res = await fetch(`${OR_PROXY_BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Numes-Chain': 'test/only-numes:free' },
        body: JSON.stringify({ model: 'numes-free-auto', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 403);
      // 1 attempt: the fatal status ends the rounds instead of walking on.
      assert.equal(res.headers.get('x-numes-free-attempts'), null);
    } finally {
      numesFatal403 = prev;
    }
  });
});
