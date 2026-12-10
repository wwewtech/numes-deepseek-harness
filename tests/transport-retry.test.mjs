#!/usr/bin/env node
/**
 * Regression test for "numes proxy unreachable at http://127.0.0.1:8787:
 * fetch failed".
 *
 * The DSH plugin must not end a turn just because the standalone proxy is
 * still booting or restarting. This starts the adapter against a dead port,
 * brings the proxy up in the middle of its retry schedule, and asserts the
 * request completes normally.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { NumesFreeAdapter } from '../tools/dsh-plugin.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const proxyPath = path.join(repo, 'tools', 'numes-free-failover.mjs');

test('a proxy that starts mid-retry does not fail the turn', {
  timeout: 20_000,
}, async (t) => {
  // Short schedule so the test stays fast: 5 attempts, ~1.5 s of waiting.
  process.env.NUMES_PLUGIN_TRANSPORT_BACKOFF_MS = '150,250,400,500';
  const port = 18921;
  let proxy;
  t.after(() => { try { proxy?.kill('SIGKILL'); } catch {} });

  const adapter = new NumesFreeAdapter(() => ({
    baseUrl: `http://127.0.0.1:${port}`,
    entries: [],
    ready: async () => {},
  }));
  await adapter.resolveModel('numes-free', 'mock/live:free');

  // Nothing is listening yet: spawn the real proxy after a short delay.
  const spawnTimer = setTimeout(() => {
    proxy = spawn(process.execPath, [proxyPath], {
      env: {
        ...process.env,
        NUMES_API_KEY: 'sk-test-transport',
        NUMES_PROXY_PORT: String(port),
        NUMES_PROXY_DISCOVERY_MS: '0',
        NUMES_CHAIN: 'mock/live:free',
      },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
  }, 400);
  t.after(() => clearTimeout(spawnTimer));

  const call = await adapter.prepareCall('numes-free', 'mock/live:free');
  const chunks = [];
  for await (const chunk of call.stream({
    model: 'mock/live:free',
    messages: [{ role: 'user', content: 'recover' }],
  })) {
    chunks.push(chunk);
  }

  const last = chunks[chunks.length - 1];
  assert.equal(last?.type, 'finish');
  // The point of the test: the adapter reached the proxy instead of dying with
  // "numes proxy unreachable ... fetch failed". With a dummy key the proxy then
  // answers 401, which is a real response from a live proxy — exactly what must
  // happen instead of a TRANSPORT failure.
  const code = last?.reason?.failure?.code;
  const message = String(last?.reason?.failure?.message ?? '');
  assert.notEqual(
    code,
    'TRANSPORT',
    `expected the request to reach the proxy, got TRANSPORT: ${message}`,
  );
  assert.doesNotMatch(message, /unreachable|fetch failed/i);
  assert.equal(code, 'AUTH', `expected a real proxy response (AUTH for the dummy key), got ${code}: ${message}`);
});
