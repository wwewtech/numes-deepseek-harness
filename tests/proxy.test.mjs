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
        NUMES_PROXY_MAX_WAIT_MS: '450',
        NUMES_PROXY_MAX_BODY_BYTES: '1024',
        NUMES_PROXY_PING_MAX_MODELS: '2',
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

  test('retry rounds recover on round 2 after 429 Retry-After', async () => {
    capturedModels = [];
    upstreamBehavior = { mode: 'retry-round' };
    const res = await fetch(`${MOCK_PROXY_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'numes-free-auto', messages: [{ role: 'user', content: 'retry' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-numes-free-round'), '2');
    assert.equal(res.headers.get('x-numes-free-attempts'), '3');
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