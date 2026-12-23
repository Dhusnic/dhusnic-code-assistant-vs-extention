import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';

const ux = require(path.join(__dirname, '..', '..', 'media', 'ux-status.js'));

test('ux-status: durations and clock', () => {
  assert.equal(ux.fmtDuration(59000), '59s');
  assert.equal(ux.fmtDuration(125000), '2m 05s');
  assert.equal(ux.fmtDuration(3700000), '1h 01m');
  assert.equal(ux.fmtDuration(-5), '0s');
  assert.equal(ux.fmtClock(42000), '00:42');
  assert.equal(ux.fmtClock(125000), '02:05');
});

test('ux-status: context title parsing', () => {
  assert.deepEqual(ux.parseCtxTitle('Context: 12.3k / 128k tokens (9.6%)\nClick for details'), { used: '12.3k', limit: '128k' });
  assert.equal(ux.parseCtxTitle('Context usage'), null);
});

test('ux-status: status priority puts approval first, error only when idle', () => {
  assert.equal(ux.statusOf({ busy: true, approval: true, error: true }), 'approval');
  assert.equal(ux.statusOf({ busy: true, error: true }), 'working');
  assert.equal(ux.statusOf({ error: true }), 'error');
  assert.equal(ux.statusOf({}), 'idle');
});

test('ux-status: risk classification of approval titles', () => {
  assert.equal(ux.riskOf('Allow file change?').level, 'write');
  assert.equal(ux.riskOf('Allow command?').level, 'exec');
  assert.equal(ux.riskOf('Proposed plan').level, 'plan');
  assert.equal(ux.riskOf('Allow read_file?').level, 'read');
  assert.equal(ux.riskOf('Allow mcp_thing?').level, 'tool');
});

test('ux-status: button roles', () => {
  assert.equal(ux.buttonRole('Deny'), 'deny');
  assert.equal(ux.buttonRole('Keep planning'), 'deny');
  assert.equal(ux.buttonRole('Allow'), 'allow');
  assert.equal(ux.buttonRole('Allow all edits'), 'allow-all');
  assert.equal(ux.buttonRole('Approve & edit automatically'), 'allow-all');
});

test('ux-status: prefs, density cycle, font clamp, tab title', () => {
  assert.equal(ux.nextDensity('spacious'), 'compact');
  assert.equal(ux.clampFont(100), 20);
  assert.equal(ux.clampFont(2), 11);
  assert.equal(ux.clampFont('x'), 0);
  assert.deepEqual(ux.sanitizePrefs({ density: 'bogus', font: 14 }), { density: 'comfortable', font: 14 });
  assert.deepEqual(ux.sanitizePrefs(null), { density: 'comfortable', font: 0 });
  assert.equal(ux.titleFor('Chat', 'done'), '✓ Chat');
  assert.equal(ux.titleFor('✓ Chat', 'approval'), '⚠ Chat');
  assert.equal(ux.titleFor('✓ Chat', null), 'Chat');
  assert.equal(ux.shouldNotify(true, 20000), true);
  assert.equal(ux.shouldNotify(true, 2000), false);
  assert.equal(ux.shouldNotify(false, 20000), false);
});
