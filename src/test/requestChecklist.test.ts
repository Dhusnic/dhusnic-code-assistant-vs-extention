import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs/promises';
import * as path from 'path';
import { Agent } from '../core/agent';
import { createFsTools } from '../core/fstools';
import { CHECKLIST_MESSAGE, CONFIRM_ANSWER_MESSAGE, checklistText, looksLikeQuestion, requirementList } from '../core/requestChecklist';
import { TRY_IT_MESSAGE } from '../core/snippet';
import { call, fakeLlm, recordingUi, text, tmpDir } from './helpers';

test('requirementList: one item per sentence or ";" clause, keeping code spans, paths and decimals whole', () => {
  const r = requirementList('Change fetchUsers in src/api/users.js to take an options object: `fetchUsers(client, { page = 1 })`. Update every caller. Round 0.5 away from zero; DEFAULTS must never be modified.');
  assert.deepEqual(r, [
    'Change fetchUsers in src/api/users.js to take an options object: `fetchUsers(client, { page = 1 })`.',
    'Update every caller.',
    'Round 0.5 away from zero',
    'DEFAULTS must never be modified.',
  ]);
});

test('requirementList: a one-sentence request has no checklist; long requests are capped', () => {
  assert.deepEqual(requirementList('make a return 2'), []);
  assert.equal(checklistText('make a return 2'), '');
  const many = Array.from({ length: 15 }, (_, i) => `Do step number ${i}.`).join(' ');
  assert.equal(requirementList(many).length, 10);
  assert.match(checklistText('Fix it. Also add a test.'), /point by point:\n1\. Fix it\.\n2\. Also add a test\./);
});

test('looksLikeQuestion: questions about the code yes, change requests no', () => {
  assert.ok(looksLikeQuestion('Question from support (no code change needed): which environment variable sets the folder?'));
  assert.ok(looksLikeQuestion('which files call chargeCard?'));
  assert.ok(looksLikeQuestion('What does parseDuration return for "1h30m"?'));
  assert.ok(!looksLikeQuestion('Fix loadSettings so a BOM is accepted.'));
  assert.ok(!looksLikeQuestion('Why does the build fail? Fix it.'));
  // Everyday questions do not pay for an extra model call.
  assert.ok(!looksLikeQuestion('what does a.txt say?'));
  assert.ok(!looksLikeQuestion('question for agent two'));
  assert.ok(!looksLikeQuestion('hello'));
});

async function build(script: Parameters<typeof fakeLlm>[0]) {
  const root = await tmpDir();
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'a.js'), 'module.exports = () => 1;\n');
  const llm = fakeLlm(script);
  const agent = new Agent({
    root, llm: llm.fn, tools: () => createFsTools(),
    getConfig: () => ({ baseUrl: '', apiKey: '', model: 'm', temperature: 0, allowSelfSigned: true }),
  });
  return { agent, root, llm };
}

const read = call('read_file', { path: 'src/a.js' });
const edit = call('edit_file', { path: 'src/a.js', old_string: '() => 1', new_string: '() => 2' });
const snippet = call('run_snippet', { language: 'node', code: `console.log(require('./src/a.js')())` });
const opts = { mode: 'auto', effort: 'medium', model: 'm' } as const;
const userMsgs = (agent: Agent) => agent.history.filter((m) => m.role === 'user').map((m) => String(m.content));

test('a several-part request: the try-it reminder carries the request as a numbered checklist', async () => {
  const { agent } = await build([read, edit, text('Done.'), snippet, text('Checked both.')]);
  await agent.send('Make a return 2. Also keep the export a function.', opts, recordingUi());
  const msg = userMsgs(agent).find((m) => m.startsWith(TRY_IT_MESSAGE));
  assert.ok(msg);
  assert.match(msg!, /1\. Make a return 2\.\n2\. Also keep the export a function\./);
});

test('already tried: a several-part request still gets the checklist once; a one-sentence one does not', async () => {
  const multi = await build([read, edit, snippet, text('Done.'), text('All points done.')]);
  await multi.agent.send('Make a return 2. Also keep the export a function.', opts, recordingUi());
  assert.equal(userMsgs(multi.agent).filter((m) => m.startsWith(CHECKLIST_MESSAGE)).length, 1);
  assert.equal(multi.agent.history.at(-1)!.content, 'All points done.');

  const single = await build([read, edit, snippet, text('Done.')]);
  await single.agent.send('make a return 2', opts, recordingUi());
  assert.equal(userMsgs(single.agent).filter((m) => m.startsWith(CHECKLIST_MESSAGE)).length, 0);
});

test('a question answered without running anything is asked once to confirm it; one that ran code is not', async () => {
  const answer = call('write_file', { path: 'ANSWER.txt', content: 'X=1\n' });
  const plain = await build([read, answer, text('X=1.'), snippet, text('Confirmed: X=1.')]);
  await plain.agent.send('Question (no code change needed): which variable sets the folder? Write it to ANSWER.txt.', opts, recordingUi());
  assert.equal(userMsgs(plain.agent).filter((m) => m === CONFIRM_ANSWER_MESSAGE).length, 1);
  assert.equal(plain.agent.history.at(-1)!.content, 'Confirmed: X=1.');

  const ran = await build([read, snippet, answer, text('X=1.')]);
  await ran.agent.send('which variable sets the folder?', opts, recordingUi());
  assert.equal(userMsgs(ran.agent).filter((m) => m === CONFIRM_ANSWER_MESSAGE).length, 0);

  const change = await build([read, edit, snippet, text('Done.')]);
  await change.agent.send('make a return 2', opts, recordingUi());
  assert.equal(userMsgs(change.agent).filter((m) => m === CONFIRM_ANSWER_MESSAGE).length, 0);
});
