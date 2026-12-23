// Pure-logic tests for media/ux-steps.js (step verbs/kinds, grouping, durations, error summaries). No DOM, no network.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

const mediaDir = path.join(__dirname, '..', '..', 'media');
const u = require(path.join(mediaDir, 'ux-steps.js'));

test('splitVerb and kindOf: verb, target and step type', () => {
  assert.deepEqual(u.splitVerb('Read src/a.ts'), { verb: 'Read', target: 'src/a.ts' });
  assert.deepEqual(u.splitVerb('read_file  x.ts'), { verb: 'Read file', target: 'x.ts' });
  assert.equal(u.kindOf('Read', []), 'read');
  assert.equal(u.kindOf('Grep', []), 'search');
  assert.equal(u.kindOf('Fetch', []), 'web');
  assert.equal(u.kindOf('Whatever', ['edit']), 'edit');
  assert.equal(u.kindOf('Read', ['cmd']), 'run');
  assert.equal(u.kindOf('Zap', []), 'other');
  assert.equal(u.kindOf('Anything', ['agent-tool']), 'agent');
});

test('gerund and durations', () => {
  assert.equal(u.gerund('Read'), 'Reading');
  assert.equal(u.gerund('Run'), 'Running');
  assert.equal(u.gerund('Write'), 'Writing');
  assert.equal(u.gerund('Edit'), 'Editing');
  assert.equal(u.fmtClock(42000), '00:42');
  assert.equal(u.fmtClock(125000), '02:05');
  assert.equal(u.fmtDur(450), '450ms');
  assert.equal(u.fmtDur(2500), '2.5s');
  assert.equal(u.fmtDur(59000), '59s');
  assert.equal(u.fmtDur(125000), '2m 5s');
  assert.equal(u.fmtDur(undefined), '');
});

test('groupRuns folds 3+ finished same-kind reads, never running/failed/edit steps', () => {
  const r = (kind: string, extra: object = {}) => ({ kind, ok: true, ...extra });
  const items = [r('read'), r('read'), r('read'), r('read'), r('edit'), r('search'), r('search'), r('read'), r('read'), r('read', { running: true, ok: false })];
  assert.deepEqual(u.groupRuns(items, 3), [{ start: 0, end: 4, key: 'read' }]);
  assert.deepEqual(u.groupRuns([r('read'), r('read'), r('read', { fail: true }), r('read')], 3), []);
  assert.equal(u.groupLabel('read', 10), 'Read 10 files');
  assert.equal(u.groupLabel('search', 3), 'Searched 3 times');
});

test('parseTodoProgress, runTitle, summarizeError, prettyArgs, isLong', () => {
  assert.deepEqual(u.parseTodoProgress('2 of 5 done · 3.1s'), { done: 2, total: 5 });
  assert.equal(u.parseTodoProgress('nothing'), null);
  assert.equal(u.runTitle('working', 3, 42000, 0, 'a.ts'), 'Working · step 3 · 00:42 · a.ts');
  assert.equal(u.runTitle('done', 5, 59000, 0), '✓ 5 steps · 59s');
  assert.equal(u.runTitle('done', 1, undefined, 0), '✓ 1 step');
  assert.equal(u.runTitle('failed', 4, 3000, 2), '✕ 4 steps · 2 failed · 3.0s');
  assert.equal(u.summarizeError('\n\nnpm ERR! something\nmore'), 'npm ERR! something');
  assert.equal(u.summarizeError('x'.repeat(300), 50).length, 50);
  assert.equal(u.summarizeError(''), 'This step failed.');
  assert.equal(u.prettyArgs('{"path":"a.ts","n":2}'), 'path: a.ts\nn: 2');
  assert.equal(u.prettyArgs('not json'), 'not json');
  assert.equal(u.isLong('a\n'.repeat(20)), true);
  assert.equal(u.isLong('short'), false);
});

test('the stylesheet and script avoid external URLs and inline handlers', () => {
  for (const f of ['ux-steps.js', 'ux-steps.css']) {
    const s = fs.readFileSync(path.join(mediaDir, f), 'utf8');
    assert.doesNotMatch(s, /https?:\/\//);
    assert.doesNotMatch(s, /\beval\(|\bonclick\s*=|acquireVsCodeApi\(/);
  }
});
