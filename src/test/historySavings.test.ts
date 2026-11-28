/**
 * Token savings phase 2: old edit arguments are shortened (the line counts survive for the Working state), old tool
 * results are cleared behind a setting and can be recalled, the full text stays in `original` (never sent, still
 * shown in the UI), and a long chat gets a one-time note suggesting a new chat. Pure helpers are tested directly;
 * the agent tests use a fake model over real files.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs/promises';
import * as path from 'path';
import {
  CLEAR_KEEP_RESULTS, FINISHED_KEEP_CHARS, RECALL_TOOL, changedFilesFrom, clearFinishedRequests, clearOldToolResults, hasClearedResults, recallResult, shortenOldEditArgs,
} from '../core/compaction';
import { historyToUi } from '../core/sessions';
import { ChatMessage, stripUiFields } from '../core/llm';
import { Agent, LONG_CHAT_TOKENS } from '../core/agent';
import { HeadTail, OUTPUT_KEEP_CHARS, createFsTools } from '../core/fstools';
import { call, fakeLlm, recordingUi, text, tmpDir } from './helpers';

const asst = (id: string, name: string, args: object): ChatMessage => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const tool = (id: string, c: string): ChatMessage => ({ role: 'tool', tool_call_id: id, content: c });
const isEdit = (n: string) => ['write_file', 'edit_file', 'multi_edit'].includes(n);

test('shortenOldEditArgs: old large edits keep path and line counts; the full arguments move to original', () => {
  const big = 'line\n'.repeat(200);
  const h: ChatMessage[] = [
    asst('w', 'write_file', { path: 'a.ts', content: big }), tool('w', 'Wrote a.ts'),
    asst('e', 'edit_file', { path: 'b.ts', old_string: big, new_string: `${big}x\n` }), tool('e', 'Edited b.ts'),
    asst('bad', 'edit_file', { path: 'c.ts', old_string: big, new_string: 'y' }), tool('bad', 'ERROR: not found'),
    asst('small', 'edit_file', { path: 'd.ts', old_string: 'a', new_string: 'b' }), tool('small', 'Edited d.ts'),
    { role: 'user', content: 'next' },
  ];
  const out = shortenOldEditArgs(h, 1);
  const args = (i: number) => JSON.parse(out[i].tool_calls![0].function.arguments);
  assert.equal(args(0).path, 'a.ts');
  assert.match(args(0).omitted, /omitted to save context/);
  assert.equal(out[0].original?.args?.w, h[0].tool_calls![0].function.arguments, 'full arguments kept');
  assert.equal(out[4], h[4], 'a failed edit is left alone');
  assert.equal(out[6], h[6], 'a small edit is left alone');
  assert.deepEqual(changedFilesFrom(out, isEdit), changedFilesFrom(h, isEdit), 'Working state counts unchanged');
  assert.equal(shortenOldEditArgs(h, 20)[0], h[0], 'recent messages are left alone');
  assert.ok(!('original' in stripUiFields(out)[0]), 'original never reaches the model');
  const ui = historyToUi(out, [8]);
  assert.equal((ui.find((x: any) => x.id === 'w') as any).args, h[0].tool_calls![0].function.arguments, 'the chat still shows the full edit');
});

test('clearOldToolResults: above the trigger, all but the newest results are cleared and can be recalled', () => {
  const body = 'x'.repeat(5000);
  const h: ChatMessage[] = [];
  for (let i = 0; i < CLEAR_KEEP_RESULTS + 5; i++) { h.push(asst(`r${i}`, 'read_file', { path: `f${i}` }), tool(`r${i}`, body)); }
  h.push(asst('todo', 'todo_write', { todos: [] }), tool('todo', 'y'.repeat(5000)));
  h.push(asst('tiny', 'grep', {}), tool('tiny', 'short'));
  assert.equal(clearOldToolResults(h, CLEAR_KEEP_RESULTS, 10_000_000), h, 'below the trigger nothing changes');
  // The newest three are the small search, the task list and r24.
  const out = clearOldToolResults(h, 3, 1000);
  const r0 = out.find((m) => m.role === 'tool' && m.tool_call_id === 'r0')!;
  assert.match(r0.content!, new RegExp(`${RECALL_TOOL} with id "r0"`));
  assert.equal(r0.original?.content, body);
  assert.equal(out.find((m) => m.tool_call_id === 'r24' && m.role === 'tool')!.content, body, 'newest results kept');
  assert.ok(hasClearedResults(out) && !hasClearedResults(h));
  assert.equal(recallResult(out, 'r0'), body);
  assert.match(recallResult(out, 'nope'), /^ERROR/);
  assert.equal(clearOldToolResults(out, 3, 1000)[1].content, r0.content, 'clearing twice changes nothing more');
  assert.equal((historyToUi(out, [0]).find((x: any) => x.id === 'r0') as any).result, body.slice(0, 4000), 'the chat still shows the result');
});

async function bigChat(clear: boolean) {
  const root = await tmpDir();
  // Fifteen different 20 KB files read once each: about 85k tokens, none out of date, so only clearing can free them.
  for (let i = 0; i < 15; i++) { await fs.writeFile(path.join(root, `f${i}.txt`), `${String(i).repeat(100)}\n`.repeat(200)); }
  const seen: string[][] = [];
  const script: Parameters<typeof fakeLlm>[0] = [];
  for (let i = 0; i < 15; i++) { script.push(call('read_file', { path: `f${i}.txt` }, `r${i}`)); }
  for (let i = 0; i < 22; i++) { script.push(call('glob_files', { pattern: `*${i}*` }, `g${i}`)); }
  script.push((m) => {
    seen.push(m.map((x: any) => x.content ?? ''));
    return call(RECALL_TOOL, { id: 'r0' }, 'rec');
  });
  script.push(text('done'));
  const llm = fakeLlm(script);
  const agent = new Agent({
    root, llm: llm.fn, getConfig: () => ({ baseUrl: '', apiKey: '', model: 'm', temperature: 0, allowSelfSigned: true }),
    tools: () => createFsTools(), contextLimit: () => 1_000_000, clearOldResults: () => clear,
  });
  await agent.send('go', { mode: 'auto', effort: 'medium', model: 'm' }, recordingUi());
  return { agent, seen };
}

test('agent: with the setting on, old results are cleared, recall_result is offered and returns the text', async () => {
  const { agent, seen } = await bigChat(true);
  const cleared = agent.history.find((m) => m.tool_call_id === 'r0' && m.role === 'tool')!;
  assert.match(cleared.content!, /cleared to save context/);
  assert.ok(!seen[0].some((c) => c.startsWith('0000000000')), 'the model no longer receives the cleared text');
  const recalled = agent.history.find((m) => m.tool_call_id === 'rec' && m.role === 'tool')!;
  assert.match(recalled.content!, /^1\t0{100}/, 'recall_result hands the text back');
});

test('agent: with the setting off, nothing is cleared', async () => {
  const { agent } = await bigChat(false);
  assert.match(agent.history.find((m) => m.tool_call_id === 'r0' && m.role === 'tool')!.content!, /^1\t0{100}/);
});

test('clearFinishedRequests: earlier results keep their start and an id; small ones, decisions and edits are handled', () => {
  const big = 'r'.repeat(5000);
  const h: ChatMessage[] = [
    asst('r1', 'read_file', { path: 'a' }), tool('r1', big),
    asst('t1', 'todo_write', { todos: [] }), tool('t1', 't'.repeat(5000)),
    asst('s1', 'grep', {}), tool('s1', 'small result'),
    asst('w1', 'write_file', { path: 'b.ts', content: 'line\n'.repeat(200) }), tool('w1', 'Wrote b.ts'),
  ];
  const out = clearFinishedRequests(h);
  const r1 = out[1];
  assert.ok(r1.content!.startsWith('r'.repeat(FINISHED_KEEP_CHARS)), 'the start is kept');
  assert.match(r1.content!, new RegExp(`${RECALL_TOOL} with id "r1"`));
  assert.ok(r1.content!.length < 600);
  assert.equal(r1.original?.content, big);
  assert.equal(recallResult(out, 'r1'), big);
  assert.equal(out[3], h[3], 'the task list is never cleared');
  assert.equal(out[5], h[5], 'small results stay');
  assert.match(JSON.parse(out[6].tool_calls![0].function.arguments).omitted, /omitted/, 'edits are shortened');
  assert.deepEqual(clearFinishedRequests(out), out, 'clearing again changes nothing');
  assert.equal(clearOldToolResults(out, 0, 0)[1].content, r1.content, 'the other clearing leaves it alone');
});

test('agent: with clearFinishedRequests on, a new request sends earlier results shortened; off, it sends them whole', async () => {
  const run = async (on: boolean) => {
    const root = await tmpDir();
    for (let i = 0; i < 3; i++) { await fs.writeFile(path.join(root, `f${i}.txt`), `${'z'.repeat(80)}\n`.repeat(100)); }
    const llm = fakeLlm([call('read_file', { path: 'f0.txt' }, 'a'), call('read_file', { path: 'f1.txt' }, 'b'), call('read_file', { path: 'f2.txt' }, 'c'), text('one'), text('two')]);
    const agent = new Agent({
      root, llm: llm.fn, getConfig: () => ({ baseUrl: '', apiKey: '', model: 'm', temperature: 0, allowSelfSigned: true }),
      tools: () => createFsTools(), contextLimit: () => 1_000_000, clearFinishedRequests: () => on,
    });
    await agent.send('first', { mode: 'auto', effort: 'low', model: 'm' }, recordingUi());
    await agent.send('second', { mode: 'auto', effort: 'low', model: 'm' }, recordingUi());
    return llm.calls.at(-1)!.find((m: any) => m.role === 'tool' && m.tool_call_id === 'a')!.content as string;
  };
  assert.match(await run(true), /cleared to save context/);
  assert.doesNotMatch(await run(false), /cleared/);
});

test('HeadTail: endless command output keeps the start and the end, not everything', () => {
  const h = new HeadTail();
  for (let i = 0; i < 10; i++) { h.push(String(i).repeat(OUTPUT_KEEP_CHARS / 2)); }
  const t = h.text();
  assert.ok(t.length < 2 * OUTPUT_KEEP_CHARS + 100, `kept ${t.length}`);
  assert.ok(t.startsWith('0') && t.endsWith('9'));
  assert.match(t, /\[3000000 characters of output omitted\]/);
  const small = new HeadTail(); small.push('a'); small.push('b');
  assert.equal(small.text(), 'ab');
});

test('agent: a new message in a long chat gets a one-time note, not sent to the model', async () => {
  const llm = fakeLlm([text('a'.repeat(LONG_CHAT_TOKENS * 4)), text('b'), text('c')]);
  const agent = new Agent({
    root: '.', llm: llm.fn, getConfig: () => ({ baseUrl: '', apiKey: '', model: 'm', temperature: 0, allowSelfSigned: true }),
    tools: () => createFsTools(), contextLimit: () => 10_000_000,
  });
  const ui = recordingUi();
  await agent.send('one', { mode: 'ask', effort: 'medium', model: 'm' }, ui);
  await agent.send('two', { mode: 'ask', effort: 'medium', model: 'm' }, ui);
  await agent.send('three', { mode: 'ask', effort: 'medium', model: 'm' }, ui);
  assert.equal(ui.events.filter((e) => e.includes('This chat is long')).length, 1);
  assert.ok(!llm.calls.at(-1)!.some((m: any) => String(m.content).includes('This chat is long')));
});
