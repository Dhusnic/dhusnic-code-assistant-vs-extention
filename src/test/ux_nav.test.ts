import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';

/* Pure helpers of media/ux-nav.js (no DOM: the file guards every document access). */
const ROOT = require('fs').existsSync(path.join(__dirname, '..', '..', 'media', 'ux-nav.js')) ? path.join(__dirname, '..', '..') : process.cwd();
const nav = require(path.join(ROOT, 'media', 'ux-nav.js'));

const ev = (key: string, target: unknown = { tagName: 'BODY' }, mods: object = {}) => ({ key, target, ...mods });

test('keyAction ignores typing targets and modifiers', () => {
  assert.equal(nav.keyAction(ev('j', { tagName: 'TEXTAREA' })), null);
  assert.equal(nav.keyAction(ev('j', { tagName: 'INPUT' })), null);
  assert.equal(nav.keyAction(ev('j', { tagName: 'DIV', isContentEditable: true })), null);
  assert.equal(nav.keyAction(ev('j', { tagName: 'BODY' }, { ctrlKey: true })), null);
  assert.equal(nav.keyAction(ev('c', { tagName: 'BODY' }, { metaKey: true })), null);
});
test('keyAction maps keys', () => {
  assert.equal(nav.keyAction(ev('j')), 'next');
  assert.equal(nav.keyAction(ev('K')), 'prev');
  assert.equal(nav.keyAction(ev('e')), 'expandAll');
  assert.equal(nav.keyAction(ev('C')), 'collapseAll');
  assert.equal(nav.keyAction(ev('?')), 'help');
  assert.equal(nav.keyAction(ev('Enter')), 'toggle');
  assert.equal(nav.keyAction(ev('Enter', { tagName: 'BUTTON' })), null);
  assert.equal(nav.keyAction(ev('Enter', { tagName: 'SUMMARY' })), null);
  assert.equal(nav.keyAction(ev('x')), null);
});
test('stepIndex clamps, wrapIndex wraps', () => {
  assert.equal(nav.stepIndex(-1, 3, 1), 0);
  assert.equal(nav.stepIndex(-1, 3, -1), 2);
  assert.equal(nav.stepIndex(2, 3, 1), 2);
  assert.equal(nav.stepIndex(0, 3, -1), 0);
  assert.equal(nav.stepIndex(0, 0, 1), -1);
  assert.equal(nav.wrapIndex(2, 3, 1), 0);
  assert.equal(nav.wrapIndex(0, 3, -1), 2);
});
test('matchIndexes is case-insensitive and AND-ed', () => {
  const t = ['Read src/Host/hub.ts', 'edit hub.ts', 'ran npm test'];
  assert.deepEqual(nav.matchIndexes('HUB', t), [0, 1]);
  assert.deepEqual(nav.matchIndexes('hub edit', t), [1]);
  assert.deepEqual(nav.matchIndexes('', t), [0, 1, 2]);
  assert.deepEqual(nav.matchIndexes('zzz', t), []);
});
test('itemKinds, countLabel, tickState, pct, shortTitle', () => {
  assert.deepEqual(nav.itemKinds({ error: true, edit: false, agent: true }), ['all', 'errors', 'agents']);
  assert.equal(nav.countLabel(0), '');
  assert.equal(nav.countLabel(3), '3 new');
  assert.equal(nav.countLabel(150), '99+ new');
  assert.equal(nav.tickState({ fail: true, running: true, edit: true }), 'fail');
  assert.equal(nav.tickState({ running: true, edit: true }), 'run');
  assert.equal(nav.tickState({ edit: true }), 'edit');
  assert.equal(nav.tickState({}), '');
  assert.equal(nav.pct(50, 200), 25);
  assert.equal(nav.pct(5, 0), 0);
  assert.equal(nav.shortTitle('\n  hello   world\nmore', 40), 'hello world');
  assert.equal(nav.shortTitle('abcdefghij', 5), 'abcd…');
});
