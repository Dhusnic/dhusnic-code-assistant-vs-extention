import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

const ux = require(path.join(__dirname, '..', '..', 'media', 'ux-answer.js'));

test('parseRef: path with line range is shortened, folder kept for the tooltip', () => {
  const r = ux.parseRef('src/host/hub.ts:211-220');
  assert.equal(r.label, 'hub.ts:211-220');
  assert.equal(r.dir, 'src/host');
  assert.equal(r.path, 'src/host/hub.ts');
  assert.equal(r.start, 211); assert.equal(r.end, 220);
  assert.equal(ux.parseRef('package.json').label, 'package.json');
});

test('parseRef: rejects non-files', () => {
  for (const s of ['hello world', '1.2.3', 'foo', 'https://x.com/a.ts', 'e.g.', 'a b.ts', '']) { assert.equal(ux.parseRef(s), null, s); }
});

test('findRefs: finds refs in prose, ignores URLs and trailing punctuation', () => {
  const t = 'See src/core/agent.ts:10-12, and also media/session.js. Not https://example.com/a/b.ts nor v1.2.3.';
  const hits = ux.findRefs(t).map((h: any) => t.slice(h.index, h.index + h.length));
  assert.deepEqual(hits, ['src/core/agent.ts:10-12', 'media/session.js']);
});

test('parseStepLabel / summarizeFiles: read vs edited, unique, edits not listed as reads', () => {
  assert.deepEqual(ux.parseStepLabel('Edit src/a.ts (2 changes)'), { verb: 'edit', path: 'src/a.ts' });
  assert.equal(ux.parseStepLabel('Run: npm test'), null);
  assert.equal(ux.parseStepLabel('Search "x" in y'), null);
  const s = ux.summarizeFiles([
    { label: 'Read src/a.ts' }, { label: 'Read src/a.ts' }, { label: 'Read src/b.ts' },
    { label: 'Edit src/a.ts +3 −1', edit: true }, { label: 'Write src/c.ts', edit: true }, { label: 'Run: ls' },
  ]);
  assert.deepEqual(s.read, ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(s.edited, ['src/a.ts', 'src/c.ts']);
});

test('wantsTldr: only long replies with a short opening paragraph', () => {
  const long = 'x'.repeat(2500);
  assert.equal(ux.wantsTldr(long, 120, false), true);
  assert.equal(ux.wantsTldr('short', 120, false), false);
  assert.equal(ux.wantsTldr(long, 900, false), false);
  assert.equal(ux.wantsTldr('## Summary\n' + long, 120, false), false);
});

test('foldPlan: folds long later sections only when the reply is long with 3+ sections', () => {
  assert.deepEqual(ux.foldPlan([2000, 2000], 4000), [false, false]);
  assert.deepEqual(ux.foldPlan([100, 100, 100], 300), [false, false, false]);
  assert.deepEqual(ux.foldPlan([2000, 2000, 500, 3000], 7500), [false, true, false, true]);
});

test('toMarkdown quotes the prompt', () => {
  assert.equal(ux.toMarkdown('a\nb', 'reply'), '> a\n> b\n\nreply\n');
  assert.equal(ux.toMarkdown('', 'reply'), 'reply');
});

test('source files: header comment, prefixed classes, no inline handlers or URLs', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'ux-answer.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'ux-answer.css'), 'utf8');
  assert.match(js, /^\/\*\s*\n \* ux-answer/);
  assert.doesNotMatch(js, /https?:\/\/|eval\(|\.onclick\s*=|fetch\(/);
  for (const m of css.matchAll(/\.(uxd-[\w-]+)/g)) { assert.ok(m[1].startsWith('uxd-')); }
  assert.doesNotMatch(css, /url\(|https?:/);
});
