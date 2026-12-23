import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { MAX_NOTES, MAX_NOTE_CHARS, TeamState } from '../core/teamState';

/** File ownership and the shared notebook (teamState.ts): pure state, no agents involved. */
const W = path.resolve('/w');
const f = (...p: string[]) => path.join(W, ...p);
const sub = (id: string) => ({ id, role: 'sub' as const });
const main = { id: 'a1', role: 'main' as const };

test('a sub-agent owns a file from its first edit; others are refused with the owner named', () => {
  const t = new TeamState();
  t.label('a2', 'Schema');
  assert.equal(t.check(sub('a2'), f('db.sql')), undefined);
  assert.equal(t.ownerOf(f('db.sql')), 'a2');
  assert.equal(t.check(sub('a2'), f('db.sql')), undefined, 'the owner may keep editing');
  assert.match(String(t.check(sub('a3'), f('db.sql'), 'db.sql')), /^REFUSED: db\.sql is owned by agent a2 \("Schema"\).*send_message a2/);
  assert.match(String(t.check(main, f('db.sql'))), /wait_for_agents.*stop_agent/);
});

test('the main agent never claims, and edits files nobody owns', () => {
  const t = new TeamState();
  assert.equal(t.check(main, f('a.ts')), undefined);
  assert.equal(t.ownerOf(f('a.ts')), undefined);
  assert.equal(t.check(sub('a2'), f('a.ts')), undefined, 'so a sub-agent can still take it');
});

test('a folder claim covers everything below it, not its siblings', () => {
  const t = new TeamState();
  assert.deepEqual(t.claim('a2', [f('src', 'api') + path.sep]), { granted: [f('src', 'api') + path.sep], denied: [] });
  assert.equal(t.ownerOf(f('src', 'api', 'v1', 'user.ts')), 'a2');
  assert.equal(t.ownerOf(f('src', 'api')), 'a2');
  assert.equal(t.ownerOf(f('src', 'apix', 'user.ts')), undefined);
  assert.equal(t.ownerOf(f('src', 'ui', 'view.ts')), undefined);
  assert.ok(t.check(sub('a3'), f('src', 'api', 'x.ts')));
});

test('a claim on something owned is denied; the rest of the list is granted', () => {
  const t = new TeamState();
  t.claim('a2', [f('one.ts')]);
  const r = t.claim('a3', [f('one.ts'), f('two.ts')]);
  assert.deepEqual(r.granted, [f('two.ts')]);
  assert.deepEqual(r.denied, [{ path: f('one.ts'), owner: 'a2' }]);
  assert.deepEqual(t.claim('a3', [f('two.ts')]).granted, [f('two.ts')], 're-claiming your own is fine');
});

test('release gives back named paths, or everything the agent owns', () => {
  const t = new TeamState();
  t.claim('a2', [f('a.ts'), f('b.ts'), f('dir') + path.sep]);
  assert.deepEqual(t.release('a2', [f('a.ts')]), [f('a.ts')]);
  assert.equal(t.ownerOf(f('a.ts')), undefined);
  assert.deepEqual(t.release('a3', [f('b.ts')]), [], 'nobody releases another agent\'s claim');
  assert.equal(t.release('a2').length, 2);
  assert.equal(t.claimsOf('a2').length, 0);
});

test('notes: added, listed with their author, newest kept first when the listing is cut, and capped', () => {
  const t = new TeamState();
  assert.equal(t.readNotes(), 'The notebook is empty.');
  t.label('a2', 'Schema');
  assert.equal(t.addNote('a2', 'schema', 'users(id, name)'), 'Note 1 added.');
  assert.match(t.readNotes(), /^#1 \[schema\] from a2 \("Schema"\):\nusers\(id, name\)$/);
  assert.match(t.addNote('a2', 'x', '   '), /^ERROR: "text" is required/);
  assert.match(t.addNote('a2', 'x', 'y'.repeat(MAX_NOTE_CHARS + 1)), /at most 4000 characters/);
  for (let i = 0; i < 6; i++) { t.addNote('a3', `n${i}`, 'z'.repeat(3000)); }
  const listing = t.readNotes();
  assert.match(listing, /older notes left out/);
  assert.ok(listing.includes('#7 [n5]') && !listing.includes('#1 [schema]'));
  const full = new TeamState();
  for (let i = 0; i < MAX_NOTES; i++) { full.addNote('a2', 't', 'x'); }
  assert.match(full.addNote('a2', 't', 'x'), /notebook is full/);
});
