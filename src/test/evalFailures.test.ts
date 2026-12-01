/**
 * Tests for failures.ts: naming the first failing test in a grader's output (node:test TAP, Python unittest, plain
 * grader text) and the per-repeat pass-rate spread the eval reports show. The samples are trimmed copies of real
 * grader output from eval runs. Pure string tests: no files, no network.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { describeFailure, firstFailure, formatSpread, repeatSpread } from '../eval/failures';

const TAP_BLOCK = `TAP version 13
# Subtest: chunk
ok 1 - chunk
  ---
  duration_ms: 0.55
  ...
# Subtest: hidden: contacts are merged by normalized email
not ok 3 - hidden: contacts are merged by normalized email
  ---
  duration_ms: 0.79
  location: '/tmp/x/repo/test/unique.hidden.test.js:14:1'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly deep-equal:
    + actual - expected ... Lines skipped
  code: 'ERR_ASSERTION'
  ...
# Subtest: hidden: later
not ok 4 - hidden: later
  ---
  error: 'second failure'
  ...
1..4
# fail 2

[exit 1]`;

test('firstFailure: TAP with a block error message names the first failing test', () => {
  assert.deepEqual(firstFailure(TAP_BLOCK), {
    test: 'hidden: contacts are merged by normalized email',
    message: 'Expected values to be strictly deep-equal: + actual - expected ... Lines skipped',
  });
});

test('firstFailure: TAP with a quoted one-line error', () => {
  const out = `not ok 1 - hidden: fetchUsers takes an options object with defaults
  ---
  error: "Cannot read properties of undefined (reading 'page')"
  code: 'ERR_TEST_FAILURE'
  ...
[exit 1]`;
  assert.deepEqual(firstFailure(out), { test: 'hidden: fetchUsers takes an options object with defaults', message: "Cannot read properties of undefined (reading 'page')" });
});

test('firstFailure: a named test wins over a file-level failure; the file alone is reported by its name', () => {
  const fileOnly = `not ok 1 - /private/var/T/ica-eval-x/repo/test/cursor.hidden.test.js
  ---
  error: 'test failed'
  ...
[exit 1]`;
  assert.deepEqual(firstFailure(fileOnly), { test: 'cursor.hidden.test.js', message: 'test failed' });
  const both = `${fileOnly.replace('[exit 1]', '')}not ok 2 - hidden: cursor pages
  ---
  error: |-
    Expected values to be strictly equal:

    120 !== null
  ...
[exit 1]`;
  assert.deepEqual(firstFailure(both), { test: 'hidden: cursor pages', message: 'Expected values to be strictly equal: 120 !== null' });
});

test('firstFailure: the spec reporter (Node 23 and later) names the first failing test, not the last output line', () => {
  const out = ['✖ hidden: dates are YYYY-MM-DD (9.8ms)', 'ℹ tests 3', 'ℹ fail 1', '', '✖ failing tests:', '',
    'test at test/format-date.hidden.test.js:6:1', '✖ hidden: dates are YYYY-MM-DD (9.8634ms)',
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:', '  + actual - expected', '    code: 1', '  }', '[exit 1]'].join('\n');
  assert.deepEqual(firstFailure(out), { test: 'hidden: dates are YYYY-MM-DD', message: 'Expected values to be strictly equal:' });
});

test('firstFailure: Python unittest names the test and the exception line', () => {
  const out = `======================================================================
ERROR: test_minutes_are_not_confused_with_ms (tests.test_duration_hidden.Hidden)
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/tmp/repo/tests/test_duration_hidden.py", line 18, in test_minutes_are_not_confused_with_ms
    self.assertAlmostEqual(parse_duration("2m5ms"), 120.005)
ValueError: duplicate unit 'm' in '2m5ms'

----------------------------------------------------------------------
Ran 6 tests in 0.000s

FAILED (errors=2)

[exit 1]`;
  assert.deepEqual(firstFailure(out), { test: 'test_minutes_are_not_confused_with_ms', message: "ValueError: duplicate unit 'm' in '2m5ms'" });
});

test('firstFailure: other graders give their last line; a passing check gives nothing', () => {
  assert.deepEqual(firstFailure('Wrong answer: ["src/a.js"]\n\n[exit 1]'), { message: 'Wrong answer: ["src/a.js"]' });
  assert.deepEqual(firstFailure('src/reports/summary.js still refers to utils/strings\n\n[exit 1]'), { message: 'src/reports/summary.js still refers to utils/strings' });
  assert.equal(firstFailure('# pass 3\n\n[exit 0]'), undefined);
  assert.equal(firstFailure(''), undefined);
});

test('firstFailure: long messages are cut to one short line', () => {
  const f = firstFailure(`not ok 1 - t\n  ---\n  error: '${'x'.repeat(500)}'\n  ...\n[exit 1]`)!;
  assert.ok(f.message.length <= 240);
  assert.ok(f.message.endsWith('…'));
});

test('describeFailure: test and message, or the message alone', () => {
  assert.equal(describeFailure({ test: 'hidden: a', message: 'boom' }), 'hidden: a: boom');
  assert.equal(describeFailure({ message: 'Wrong answer' }), 'Wrong answer');
});

test('repeatSpread: the pass rate of each repeat, its range and the points one task is worth', () => {
  const runs = [
    { run: 1, passed: true }, { run: 1, passed: true }, { run: 1, passed: false }, { run: 1, passed: true },
    { run: 2, passed: true }, { run: 2, passed: false }, { run: 2, passed: false }, { run: 2, passed: true },
  ];
  const s = repeatSpread(runs);
  assert.deepEqual(s.rates, [0.75, 0.5]);
  assert.equal(s.rangePts, 25);
  assert.equal(s.taskPts, 25);
  assert.equal(formatSpread(s), '75.0%, 50.0% (range 25.0 pts; one task = 25.0 pts)');
  assert.equal(formatSpread(repeatSpread([{ run: 1, passed: true }])), '', 'a single repeat has no spread');
  assert.deepEqual(repeatSpread([]), { rates: [], rangePts: 0, taskPts: 0 });
});
