#!/usr/bin/env node
/**
 * Bundle contract tests — verify the package shape that makes the DSH
 * Settings tab and the Host plugin work, without needing a DSH install.
 *
 *   node --test tests/bundle.test.mjs
 *
 * Guards the two failure modes that are otherwise invisible:
 *   1. the Loader row uses a bare package specifier (client-modules rejects
 *      subpaths, so a `/plugin` row silently loses the browser bundle);
 *   2. `dsh.client` + `exports["./client"]` + the client file all agree.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(repo, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));

test('package declares dsh.bundle.patch and the patch file exists', () => {
  assert.ok(pkg.dsh?.bundle?.patch, 'dsh.bundle.patch missing');
  assert.ok(existsSync(path.join(repo, pkg.dsh.bundle.patch)), 'bundle patch file missing');
});

test('package declares dsh.client for the web platform', () => {
  assert.ok(pkg.dsh?.client, 'dsh.client missing — the Settings tab needs it');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.deepEqual(pkg.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-settings']);
});

test('exports["./client"] resolves to an existing file that self-registers', () => {
  const clientExport = pkg.exports['./client'];
  assert.ok(clientExport, 'exports["./client"] missing');
  const rel = typeof clientExport === 'string' ? clientExport : clientExport.default;
  assert.equal(typeof rel, 'string');
  assert.ok(existsSync(path.join(repo, rel)), `client bundle missing: ${rel}`);
  const src = read(rel);
  assert.match(src, /window\.__ModuleLoader__\.load\(/);
  assert.match(src, /settings\.section/);
});

test('loader row uses the BARE package specifier so client-modules finds it', () => {
  const patch = read(pkg.dsh.bundle.patch);
  const rows = [...patch.matchAll(/^\s*-?\s*name:\s*["']?([^"'\s]+)["']?\s*$/gm)].map((m) => m[1]);
  assert.ok(rows.includes(pkg.name), `patch must insert a row named exactly "${pkg.name}", found: ${rows.join(', ') || '(none)'}`);
  for (const row of rows) {
    if (row === pkg.name) continue;
    assert.ok(!row.startsWith(`${pkg.name}/`), `subpath row "${row}" would be skipped by exactPackageSpecifier()`);
  }
});

test('bundle patch never overrides llm-pi-ai (non-destructive requirement)', () => {
  const patch = read(pkg.dsh.bundle.patch);
  assert.ok(!/^\s*-\s*id:\s*llm-pi-ai\s*$/m.test(patch), 'patch must not target the llm-pi-ai row');
  assert.match(patch, /insert:/, 'patch should insert a new row');
});

test('package root entry exists and re-exports the Host plugin face', async () => {
  const rootExport = pkg.exports['.'];
  const rel = typeof rootExport === 'string' ? rootExport : rootExport.default;
  const abs = path.join(repo, rel);
  assert.ok(existsSync(abs), `root entry missing: ${rel}`);
  const mod = await import(pathToFileURL(abs).href);
  assert.equal(typeof mod.apply, 'function', 'root entry must export apply()');
  assert.equal(typeof mod.name, 'string', 'root entry must export name');
  assert.ok(Array.isArray(mod.inject), 'root entry must export inject');
  assert.equal(typeof mod.createProxy, 'function', 'root entry should keep the proxy API');
});

test('locale metadata exists for EN, RU and ZH', () => {
  for (const lang of ['en', 'ru', 'zh']) {
    const rel = `locale/${lang}.json`;
    assert.ok(existsSync(path.join(repo, rel)), `${rel} missing`);
    const meta = JSON.parse(read(rel)).meta || {};
    assert.ok(meta.title, `${rel} meta.title missing`);
    assert.ok(meta.description, `${rel} meta.description missing`);
  }
});

test('icon export resolves to an SVG inside the package', () => {
  const icon = pkg.exports['./icon'];
  const rel = typeof icon === 'string' ? icon : icon?.default;
  assert.ok(rel, 'exports["./icon"] missing');
  assert.ok(existsSync(path.join(repo, rel)), `icon missing: ${rel}`);
  assert.match(read(rel), /<svg/i);
});

test('files list ships everything the client and Host halves need', () => {
  const files = pkg.files || [];
  for (const needed of ['client.js', 'cordis.patch.yml', 'locale', 'assets/logo.svg']) {
    assert.ok(files.includes(needed), `files[] missing ${needed}`);
  }
  assert.ok(
    files.some((f) => f.endsWith('numes-free-failover.mjs')),
    'files[] missing the proxy entry',
  );
});
