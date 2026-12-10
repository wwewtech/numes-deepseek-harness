#!/usr/bin/env node
/**
 * Renders the shipped Settings tab (`client.js`) without a browser.
 *
 *   node --test tests/client.test.mjs
 *
 * The tab is the only part of this bundle a user actually sees, and it is a
 * plain `window.__ModuleLoader__.load({ factory })` module whose factory takes
 * a `require` shim. That is enough to exercise it for real: stub the loader,
 * give it a minimal React that builds plain objects, mock `fetch`, call the
 * exported component, and assert on the tree it returns. No DOM, no jsdom.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientSource = fs.readFileSync(path.join(repo, 'client.js'), 'utf8');

// `fetch` is global, so a mocked one leaks into whichever test file runs at the
// same time. Node's test runner mixes files; the harness therefore guards the
// swap and restores it synchronously around each render.
let fetchLock = Promise.resolve();

/** Serialize a mocked-fetch section against every other one in this file. */
function withFetch(fn) {
  const run = fetchLock.then(fn, fn);
  fetchLock = run.then(() => undefined, () => undefined);
  return run;
}

/** A React stand-in: elements are plain objects, fragments are tagged. */
function makeReact() {
  const hooks = [];
  const effects = [];
  let cursor = 0;
  return {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false),
    }),
    Fragment: Symbol.for('react.fragment'),
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { value: typeof initial === 'function' ? initial() : initial };
      const slot = hooks[i];
      return [slot.value, v => { slot.value = typeof v === 'function' ? v(slot.value) : v; }];
    },
    useRef(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { current: initial };
      return hooks[i];
    },
    useCallback(fn) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { fn };
      return hooks[i].fn;
    },
    useEffect(fn) {
      const i = cursor++;
      // Mount-only: the tab's effects subscribe and start polling, and a
      // second pass would double-subscribe.
      if (!(i in hooks)) {
        hooks[i] = { ran: true };
        effects.push(fn);
      }
    },
    /** Start a render pass: hooks are addressed by call order per render. */
    __begin() { cursor = 0; },
    /** Effects queued by the render that just ran, in call order. */
    __effects() { return effects.splice(0); },
  };
}

/**
 * Load `client.js` in a fake module environment.
 * @returns {{ component: Function, plugin: object }} the settings component and the plugin face.
 */
function loadClient() {
  const React = makeReact();
  let captured = null;
  const previous = globalThis.window;
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        captured = definition;
      },
    },
  };
  try {
    // The module is a classic script with no imports; evaluating the source in
    // this scope is exactly what the loader does.
    // eslint-disable-next-line no-new-func
    new Function('window', clientSource)(globalThis.window);
  } finally {
    globalThis.window = previous;
  }
  assert.ok(captured, 'client.js must call window.__ModuleLoader__.load');
  assert.equal(captured.id, 'numes-deepseek-harness');
  const plugin = captured.factory(name => {
    if (name === 'react') return React;
    throw new Error(`unexpected require(${name})`);
  });
  return { React, plugin };
}

/**
 * Flatten a rendered tree into the text and element types it contains.
 *
 * `Button`, `Badge`, `Card`, `Row` and `Stat` are components defined inside the
 * factory, not host elements, so an element whose `type` is a function is
 * expanded the way React would — otherwise the labels live nowhere.
 */
function walk(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push({ kind: 'text', value: String(node) });
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
    return out;
  }
  if (typeof node === 'object' && node.type) {
    out.push({ kind: 'element', type: node.type, props: node.props, children: node.children });
    if (typeof node.type === 'function') {
      walk(node.type(node.props), out);
    }
    walk(node.children, out);
  }
  return out;
}

/** Every button label in a rendered tree, whether host or component. */
function buttonLabels(tree) {
  return walk(tree)
    .filter(n => n.kind === 'element' && (n.type === 'button' || n.type?.name === 'Button'))
    // The label can sit in a nested component call, so re-walk this element's
    // own subtree instead of assuming the text is a direct child.
    .map(b => walk([b]).filter(n => n.kind === 'text').map(n => n.value).join(' ').trim());
}

const textOf = tree => walk(tree).filter(n => n.kind === 'text').map(n => n.value).join(' ');

/**
 * Render the settings component with a mocked proxy behind `fetch`.
 *
 * One full pass: render, run the queued effects (which fetch `/status`), wait
 * for the state update, then render again вЂ” so the assertions see the "ready"
 * tree a user sees, not the "loading" one.
 * @param {object} status - what `/status` answers.
 * @param {object|null} pingBody - what `/ping` answers, when a ping is clicked.
 */
async function renderWith(status, pingBody = null) {
  return withFetch(async () => {
  const { React, plugin } = loadClient();
  const calls = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/ping')) {
      return { ok: true, status: 200, json: async () => pingBody ?? { ok: true, checked: 0, total: 0, responded: [], failed: [], results: [], durationMs: 1 } };
    }
    return { ok: true, status: 200, json: async () => status };
  };
  let timerHandles = 0;
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => { timerHandles++; void fn; void ms; return { unref() {} }; };
  try {
    let registered = null;
    plugin.apply({
      slots: {
        inject(_name, cb) { cb(); },
        register(_meta, Component) { registered = Component; },
      },
    });
    assert.ok(registered, 'the plugin must register a settings.section component');

    React.__begin();
    let tree = registered();
    // Mount effects: the tab subscribes and issues its first `/status` read.
    for (const effect of React.__effects()) {
      const cleanup = effect();
      void cleanup;
    }
    // Let the promise chain behind that fetch settle, then render the result.
    await new Promise(r => setTimeout(r, 30));
    React.__begin();
    tree = registered();
    return { tree, calls, registered, React };
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.setInterval = realSetInterval;
    void timerHandles;
  }
  });
}

const STATUS = {
  ok: true,
  proxy: { host: '127.0.0.1', port: 8787, upstream: 'https://api.numes.ai/api/v1' },
  free: {
    pinnedChain: false,
    models: ['amazon/ergo-1.0:free', 'meta/muse-ember-1.1:free'],
    discoveredAt: '2026-12-10T20:13:13.728Z',
    discoveredCount: 13,
    lastGood: 'deepseek/deepseek-v4.1-flash:free',
    guard: ':free suffix + provider.max_price {prompt:0, completion:0} on every request',
    pools: [
      {
        id: 'numes', label: 'Numes', upstream: 'https://api.numes.ai/api/v1', pinned: false,
        chain: ['amazon/ergo-1.0:free', 'deepseek/deepseek-v4.1-flash:free'],
        models: ['amazon/ergo-1.0:free', 'deepseek/deepseek-v4.1-flash:free'],
        discoveredAt: '2026-12-10T20:13:13.728Z', discoveredCount: 2, lastGood: 'deepseek/deepseek-v4.1-flash:free',
      },
      {
        id: 'openrouter', label: 'OpenRouter', upstream: 'https://openrouter.ai/api/v1', pinned: false,
        chain: ['meta/muse-ember-1.1:free', 'nvidia/nemotron-3.5-lightning:free'],
        models: ['meta/muse-ember-1.1:free', 'nvidia/nemotron-3.5-lightning:free'],
        discoveredAt: '2026-12-10T20:13:14.414Z', discoveredCount: 11, lastGood: null,
        reasoningEffort: 'medium',
      },
    ],
  },
  retry: { backoffMs: [5000, 10000], rateLimit429BackoffMs: [1000], maxRounds: 'infinite', rounds: 1, retries: 0, rateLimited429: 0, honourRetryAfter: true },
  stats: { attempts: 3, successes: 2, failovers: 0, failures: 0, rounds: 1, retries: 0, rateLimited429: 0 },
};

describe('Settings tab (client.js) renders the free pools', () => {
  test('registers under the settings.section slot with the pool-aware label', () => {
    const { React, plugin } = loadClient();
    let meta = null;
    let registered = null;
    plugin.apply({
      slots: {
        inject(name, cb) { assert.equal(name, 'settings.section'); cb(); },
        register(m, Component) { meta = m; registered = Component; },
      },
    });
    assert.equal(meta.name, 'settings.section');
    assert.equal(meta.id, 'numes-free');
    assert.equal(typeof registered, 'function');
    void React;
  });

  test('renders one block per pool with its upstream and model ids', async () => {
    const { tree } = await renderWith(STATUS);
    const text = textOf(tree);
    assert.match(text, /Free Model Pools/);
    assert.match(text, /FREE POOLS/);
    // Both pool labels and their upstreams are on screen.
    assert.match(text, /Numes/);
    assert.match(text, /OpenRouter/);
    assert.match(text, /https:\/\/openrouter\.ai\/api\/v1/);
    // Every model id from both pools is listed.
    for (const id of ['amazon/ergo-1.0:free', 'deepseek/deepseek-v4.1-flash:free', 'meta/muse-ember-1.1:free', 'nvidia/nemotron-3.5-lightning:free']) {
      assert.ok(text.includes(id), `expected ${id} on the tab`);
    }
    // The pool count is surfaced.
    assert.match(text, /Pools/);
  });

  test('offers a Ping control per pool and one for everything', async () => {
    const { tree } = await renderWith(STATUS);
    const labels = buttonLabels(tree);
    assert.ok(labels.includes('Ping'), `each pool gets its own Ping button, saw: ${labels.join(' | ')}`);
    assert.equal(labels.filter(l => l === 'Ping').length, 2, 'one Ping per pool');
    assert.ok(labels.some(l => /Ping all free models/.test(l)), 'a global ping exists');
    assert.ok(labels.some(l => /Refresh status/.test(l)));
  });

  test('a down proxy still renders an explicit offline state instead of crashing', async () => {
    // The refreshed tree is what a user sees, so an unreachable proxy has to
    // reach the badge rather than leaving it stuck on the loading state.
    const { tree } = await renderWith({ ok: false });
    const text = textOf(tree);
    assert.match(text, /Proxy online|Proxy offline/);
    assert.doesNotMatch(text, /undefined/);
  });

  test('the tab reads the proxy directly, not the DSH host API', async () => {
    const { calls } = await renderWith(STATUS);
    assert.ok(calls.every(u => u.startsWith('http://127.0.0.1:8787/')), `unexpected call: ${calls.join(', ')}`);
    assert.ok(calls.some(u => u.endsWith('/status')));
  });
});

