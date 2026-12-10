#!/usr/bin/env node
/**
 * Extract one version's section from CHANGELOG.md for a release body.
 *
 *   GITHUB_REF_NAME=v1.6.1 node tools/release-notes.cjs > notes.md
 *
 * Prints a heading plus the matching "## [x.y.z]" section body.
 * Falls back to a pointer when the tag has no matching section.
 * Writes through process.stdout.write: the caller may redirect, but the
 * script itself never emits a BOM.
 */
const fs = require('node:fs');
const path = require('node:path');

const tag = process.env.GITHUB_REF_NAME || process.argv[2] || '';
const version = tag.replace(/^v/, '');
const root = path.resolve(__dirname, '..');
const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8').replace(/^\uFEFF/, '');
const lines = changelog.split('\n');
const start = lines.findIndex(line => line.startsWith(`## [${version}]`));

const emit = (text) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);

if (start === -1) {
  emit(`See CHANGELOG.md for the notes of ${tag}.`);
  process.exit(0);
}
let end = lines.findIndex((line, i) => i > start && line.startsWith('## ['));
if (end === -1) end = lines.length;
const heading = `## ${tag}`;
const body = lines.slice(start + 1, end).join('\n').trim();
emit(body ? `${heading}\n\n${body}` : heading);
