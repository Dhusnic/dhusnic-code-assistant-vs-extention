import { test } from 'node:test';
import * as assert from 'node:assert/strict';

/** Pure helpers of media/ux-agents.js (agent lanes). The DOM half is guarded by `typeof document`, so requiring it is safe. */
const ux = require('../../media/ux-agents.js');

test('parseAgentLabel splits type, title and background flag', () => {
  assert.deepEqual(ux.parseAgentLabel('Agent (explore): Map the host · background'), { type: 'explore', title: 'Map the host', background: true });
  assert.deepEqual(ux.parseAgentLabel('Agent (general): Fix tests'), { type: 'general', title: 'Fix tests', background: false });
  assert.equal(ux.parseAgentLabel('weird').title, 'weird');
});

test('hueFor is stable and in range', () => {
  assert.equal(ux.hueFor('a'), ux.hueFor('a'));
  assert.notEqual(ux.hueFor('alpha'), ux.hueFor('beta'));
  assert.ok(ux.hueFor('x'.repeat(50)) < 360);
});

test('fmtDuration', () => {
  assert.equal(ux.fmtDuration(900), '1s');
  assert.equal(ux.fmtDuration(59000), '59s');
  assert.equal(ux.fmtDuration(65000), '1m 05s');
  assert.equal(ux.fmtDuration(3900000), '1h 5m');
});

test('firstLine strips markdown prefixes and truncates', () => {
  assert.equal(ux.firstLine('\n## Found it\nmore'), 'Found it');
  assert.equal(ux.firstLine('x'.repeat(300), 10), 'xxxxxxxxx…');
});

test('summarize counts and header text', () => {
  const s = ux.summarize([{ status: 'running' }, { status: 'running' }, { status: 'done' }]);
  assert.equal(s.text, '2 agents running · 1 done');
  assert.equal(s.allDone, false);
  assert.ok(Math.abs(s.fraction - 1 / 3) < 1e-9);
  const f = ux.summarize([{ status: 'done' }, { status: 'failed' }]);
  assert.equal(f.text, '2 agents finished · 1 done · 1 failed');
  assert.equal(f.allDone, true);
});

test('outcomeStatus', () => {
  assert.equal(ux.outcomeStatus('completed'), 'done');
  assert.equal(ux.outcomeStatus('cancelled'), 'cancelled');
  assert.equal(ux.outcomeStatus('error'), 'failed');
});
