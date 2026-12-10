#!/usr/bin/env node
/**
 * Offline repository checks. No network, no key required.
 *
 *   node tools/check-repo.mjs
 *
 * Verifies:
 *   1. every relative Markdown link resolves;
 *   2. no Numes key or token-like string is committed;
 *   3. the YAML configs parse and their model ids are all `:free`;
 *   4. the proxy source still contains the guards the README advertises.
 *
 * Exit code 0 = all good. Used by CI and handy before a commit.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const note = (message) => console.log(`  ${message}`);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const files = walk(root);
const rel = (p) => path.relative(root, p);

// 1. Relative Markdown links ------------------------------------------------
console.log('1. Relative Markdown links');
let linkCount = 0;
for (const file of files.filter(f => f.endsWith('.md'))) {
  const text = fs.readFileSync(file, 'utf8');
  for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = match[1].trim();
    if (/^(https?:|#|mailto:)/.test(target)) continue;
    linkCount++;
    const resolved = path.resolve(path.dirname(file), target.split('#')[0]);
    if (!fs.existsSync(resolved)) problems.push(`broken link in ${rel(file)}: ${target}`);
  }
}
note(`${linkCount} relative links checked`);

// 2. Secret patterns --------------------------------------------------------
console.log('2. Committed secrets');
const secretPatterns = [
  { name: 'Numes inference key', re: /sk-numes-v1-[0-9a-z]{16,}/ },
  { name: 'GitHub token', re: /gh[pous]_[A-Za-z0-9]{20,}/ },
];
const scannable = files.filter(f => /\.(md|yml|yaml|mjs|js|json|svg|txt)$/.test(f));
for (const file of scannable) {
  const text = fs.readFileSync(file, 'utf8');
  for (const { name, re } of secretPatterns) {
    if (re.test(text)) problems.push(`possible ${name} in ${rel(file)}`);
  }
}
note(`${scannable.length} files scanned`);

// 3. Config sanity ---------------------------------------------------------
// Two kinds of provider block live here and they have different rules:
//   * a DIRECT Numes route talks to api.numes.ai, so every listed id must be a
//     canonical `author/model:free` slug;
//   * a PROXY route talks to the local failover proxy, which accepts a single
//     friendly alias (`numes-free-auto`) and picks the real model itself.
console.log('3. Provider configs');
const configs = files.filter(f => f.includes(`${path.sep}configs${path.sep}`) && f.endsWith('.yml'));
for (const file of configs) {
  const text = fs.readFileSync(file, 'utf8');
  const ids = [...text.matchAll(/^\s*-\s*(?:\{?\s*)?id:\s*([A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)?)/gm)]
    .map(m => m[1])
    .filter(id => id !== 'llm-pi-ai');           // drop the plugin row itself
  const isProxy = /baseURL:\s*http:\/\/127\.0\.0\.1/.test(text);
  const isDirect = /https:\/\/api\.numes\.ai/.test(text);
  if (!ids.length) problems.push(`no model ids found in ${rel(file)}`);
  if (isDirect) {
    const notFree = ids.filter(id => !id.endsWith(':free'));
    if (notFree.length) problems.push(`${rel(file)} lists non-free ids: ${notFree.join(', ')}`);
  } else if (isProxy) {
    // The proxy refuses anything that is not `:free`, but its own alias is the
    // single allowed exception: it never reaches Numes as a model id.
    const bad = ids.filter(id => id.includes('/') && !id.endsWith(':free'));
    if (bad.length) problems.push(`${rel(file)} lists non-free Numes ids: ${bad.join(', ')}`);
  }
  if (/\bapiKey:\s*\S/.test(text)) problems.push(`${rel(file)} appears to contain a literal apiKey`);
  note(`${rel(file)}: ${ids.length} model id(s) [${isProxy ? 'proxy' : isDirect ? 'direct' : 'unknown'}]`);
}

// 4. Advertised guards exist in the source ---------------------------------
console.log('4. Proxy guards');
const proxyPath = path.join(root, 'tools', 'numes-free-failover.mjs');
const proxy = fs.readFileSync(proxyPath, 'utf8');
const required = [
  ['free-model guard', /function assertFree/],
  ['max_price cap', /max_price:\s*\{\s*prompt:\s*0,\s*completion:\s*0\s*\}/],
  ['exponential retry rounds', /DEFAULT_BACKOFF_MS/],
  ['Retry-After handling', /retry-after/],
  ['discovery', /discoverFreeModels/],
  ['fatal-error abort', /fatal/],
];
for (const [label, re] of required) {
  if (!re.test(proxy)) problems.push(`proxy is missing "${label}" (README would be inaccurate)`);
  else note(`${label}: present`);
}

// 5. Bundle / install evidence ----------------------------------------------
// walkinglabs / SihanTeng / awesome-deepseekharness all require actual bundle
// evidence, not just proxy files: `package.json` with `dsh.bundle.patch`,
// a `.dsh-plugin/manifest.json`, and a real `cordis.patch.yml` on disk.
console.log('5. DSH bundle install evidence');
const pkgPath = path.join(root, 'package.json');
let pkg = null;
if (!fs.existsSync(pkgPath)) {
  problems.push('root package.json missing (required for dsh plugin add)');
} else {
  pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (!pkg.dsh?.bundle?.patch) problems.push('package.json missing dsh.bundle.patch');
  else note(`dsh.bundle.patch = ${pkg.dsh.bundle.patch}`);
  if (!pkg.name) problems.push('package.json missing name');
  if (!pkg.main) problems.push('package.json missing main entry');
  if (pkg.main && !fs.existsSync(path.join(root, pkg.main))) problems.push(`package.json main entry missing: ${pkg.main}`);
}
const manifestPath = path.join(root, '.dsh-plugin', 'manifest.json');
if (!fs.existsSync(manifestPath)) {
  problems.push('.dsh-plugin/manifest.json missing (required by DSH Inclusion Policy)');
} else {
  const mf = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const field of ['name', 'version', 'description', 'entry', 'patch']) {
    if (!mf[field]) problems.push(`.dsh-plugin/manifest.json missing required field: ${field}`);
  }
  if (mf.entry && !fs.existsSync(path.join(root, mf.entry))) problems.push(`.dsh-plugin/manifest.json entry missing: ${mf.entry}`);
  if (mf.patch && !fs.existsSync(path.join(root, mf.patch))) problems.push(`.dsh-plugin/manifest.json patch missing: ${mf.patch}`);
  if (pkg?.version && mf.version && pkg.version !== mf.version) {
    problems.push(`version mismatch: package.json=${pkg.version} vs manifest=${mf.version}`);
  }
  note(`manifest ${mf.name}@${mf.version} ok`);
}
const rootPatch = path.join(root, 'cordis.patch.yml');
if (!fs.existsSync(rootPatch)) problems.push('root cordis.patch.yml missing (bundle points at it)');
else {
  const text = fs.readFileSync(rootPatch, 'utf8');
  if (!/numes-deepseek-harness\/plugin/.test(text) && !/- id: llm-pi-ai/.test(text)) {
    problems.push('cordis.patch.yml does not register numes-deepseek-harness/plugin or an llm-pi-ai provider');
  } else {
    note('cordis.patch.yml registers Numes dynamic DSH plugin');
  }
}
if (pkg && (!pkg.exports?.['./plugin'] || !pkg.files?.includes('tools/dsh-plugin.mjs'))) {
  problems.push('package.json must export ./plugin and list tools/dsh-plugin.mjs in files');
}
if (!fs.existsSync(path.join(root, 'tools', 'dsh-plugin.mjs'))) {
  problems.push('tools/dsh-plugin.mjs missing (referenced by cordis.patch.yml)');
}

// 6. Community files --------------------------------------------------------
// A public repo with no issue templates or code of conduct reads as abandoned,
// and the issue templates exist mainly to stop key/prompt pastes in reports.
console.log('6. Community files');
for (const file of [
  'CODE_OF_CONDUCT.md',
  '.github/pull_request_template.md',
  '.github/CODEOWNERS',
  '.github/ISSUE_TEMPLATE/bug_report.yml',
  '.github/ISSUE_TEMPLATE/feature_request.yml',
  '.github/ISSUE_TEMPLATE/config.yml',
]) {
  if (!fs.existsSync(path.join(root, file))) problems.push(`missing community file: ${file}`);
  else note(`${file} present`);
}

// Personal working drafts must not be public; .gitignore is the guard.
const ignorePath = path.join(root, '.gitignore');
const ignoreText = fs.existsSync(ignorePath) ? fs.readFileSync(ignorePath, 'utf8') : '';
if (!/^\.announcements\.md$/m.test(ignoreText)) {
  problems.push('.gitignore must keep personal .announcements.md drafts out of the repo');
} else note('.announcements.md drafts are git-ignored');

// 7. Syntax check all .mjs files & README parity -------------------------
console.log('7. Script syntax & doc parity');
const mjsFiles = files.filter(f => f.endsWith('.mjs'));
for (const file of mjsFiles) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    problems.push(`syntax error in ${rel(file)}: ${err.stderr?.toString().trim() || err.message}`);
  }
}
note(`${mjsFiles.length} .mjs files parsed cleanly`);
for (const [readme, peer] of [
  ['README.md', 'README.ru.md'],
  ['README.md', 'README.zh.md'],
  ['README.ru.md', 'README.md'],
  ['README.ru.md', 'README.zh.md'],
  ['README.zh.md', 'README.md'],
  ['README.zh.md', 'README.ru.md'],
]) {
  const txt = fs.readFileSync(path.join(root, readme), 'utf8');
  if (!txt.includes(peer)) problems.push(`${readme} is missing cross-link to ${peer}`);
}
note('EN/RU/ZH README cross-links present');

// 8. Release tooling ------------------------------------------------------
// The tarball used to be built into ./dist and then tarred along with ".",
// so it embedded itself and its checksum covered a file that no longer
// matched. Both bugs were shipped once; keep them from coming back.
console.log('8. Release tooling');
const releaseYml = path.join(root, '.github', 'workflows', 'release.yml');
if (!fs.existsSync(releaseYml)) {
  problems.push('.github/workflows/release.yml missing (releases would ship no artifacts)');
} else {
  const yml = fs.readFileSync(releaseYml, 'utf8');
  if (/tar .*-czf "?dist\//.test(yml) || /mkdir -p dist/.test(yml)) {
    problems.push('release.yml builds the tarball inside the repo; it would contain itself');
  } else note('release.yml builds outside the tree');
  if (!/sha256sum/.test(yml)) problems.push('release.yml does not publish a checksum');
  if (!/release-notes\.cjs/.test(yml)) problems.push('release.yml does not derive notes from CHANGELOG');
}
const notesTool = path.join(root, 'tools', 'release-notes.cjs');
if (!fs.existsSync(notesTool)) {
  problems.push('tools/release-notes.cjs missing (release notes extraction)');
} else {
  try {
    const out = execFileSync(process.execPath, [notesTool], {
      cwd: root, stdio: 'pipe', env: { ...process.env, GITHUB_REF_NAME: 'v0.0.0-nonexistent' },
    }).toString();
    if (!/CHANGELOG\.md/.test(out)) problems.push('release-notes.cjs fallback message is unhelpful');
    else note('release-notes.cjs falls back cleanly for an unknown tag');
  } catch (err) {
    problems.push(`release-notes.cjs failed: ${err.message}`);
  }
}

// Report -------------------------------------------------------------------
console.log('');
if (problems.length) {
  console.error(`FAILED with ${problems.length} problem(s):`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log('All checks passed.');
