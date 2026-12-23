// Tests for the pure helpers of media/ux-prompt.js (collapse threshold, outline parsing, one-line preview). No DOM, no network.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';

const ux = require('../../media/ux-prompt.js');

test('isLong: short prompts are untouched, long or many-line ones collapse', () => {
  assert.equal(ux.isLong('fix the bug'), false);
  assert.equal(ux.isLong('a\nb\nc\nd'), false);
  assert.equal(ux.isLong('a\nb\nc\nd\ne'), true);
  assert.equal(ux.isLong('x'.repeat(281)), true);
  assert.equal(ux.isLong('a\nb\n\n\n'), false);
});

test('parseOutline: numbered list with a title', () => {
  const o = ux.parseOutline('Please do these:\n1. read a\n2) edit b\n3. run tests\n4. summarise');
  assert.equal(o.title, 'Please do these:');
  assert.equal(o.ordered, true);
  assert.deepEqual(o.items, ['read a', 'edit b', 'run tests', 'summarise']);
});

test('parseOutline: bullets, no title falls back to first item, fewer than 3 is null', () => {
  const o = ux.parseOutline('- one\n* two\n• three');
  assert.equal(o.ordered, false);
  assert.equal(o.title, 'one');
  assert.equal(ux.parseOutline('Do:\n- one\n- two'), null);
  assert.equal(ux.parseOutline('just prose\nmore prose'), null);
});

test('oneLine collapses whitespace and truncates', () => {
  assert.equal(ux.oneLine('a \n  b', 10), 'a b');
  assert.equal(ux.oneLine('abcdefghij', 5), 'abcd…');
});
