/**
 * Token savings on file reads: an unchanged re-read is stored as a note pointing at the earlier copy, out-of-date
 * reads are dropped between compactions once that frees enough, and a read cut by the size limit says which lines it
 * showed. Pure helpers are tested directly; the agent tests drive a fake model over real files in a temp folder.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs/promises';
import * as path from 'path';
import { OUTDATED_REWRITE_MIN_CHARS, dropSupersededReads, expandUnchangedReads, unchangedReadNote } from '../core/compaction';
import { Agent } from '../core/agent';
import { ChatMessage } from '../core/llm';
import { MAX_OUT, createFsTools, numberedLines } from '../core/fstools';
import { call, fakeLlm, recordingUi, text, tmpDir } from './helpers';

const a = (calls: Array<[string, object]>): ChatMessage => ({
  role: 'assistant', content: null,
  tool_calls: calls.map(([id, args]) => ({ id, type: 'function' as const, function: { name: 'read_file', arguments: JSON.stringify(args) } })),
});
const t = (id: string, c: string): ChatMessage => ({ role: 'tool', tool_call_id: id, content: c });
const OPTS = { mode: 'auto', effort: 'medium', model: 'm' } as const;
const NOTE = /^\[unchanged since an earlier read:/;

test('unchangedReadNote: only when the latest earlier read of the file asked for the same lines and got the same text', () => {
  const h = [a([['r1', { path: 'src/a.ts' }]]), t('r1', '1\tx')];
  assert.match(unchangedReadNote(h, '{"path":"./src/a.ts"}', '1\tx')!, NOTE, 'same file (normalised path), same text');
  assert.equal(unchangedReadNote(h, '{"path":"src/a.ts"}', '1\ty'), undefined, 'the file changed');
  assert.equal(unchangedReadNote(h, '{"path":"src/a.ts","start_line":1,"end_line":1}', '1\tx'), undefined, 'another range');
  assert.equal(unchangedReadNote(h, '{"path":"src/b.ts"}', '1\tx'), undefined, 'another file');
  const changedBack = [...h, a([['r2', { path: 'src/a.ts' }]]), t('r2', '1\ty')];
  assert.equal(unchangedReadNote(changedBack, '{"path":"src/a.ts"}', '1\tx'), undefined, 'only the latest copy counts');
  assert.equal(unchangedReadNote(h, '{"path":"src/a.ts"}', 'ERROR: gone'), undefined, 'a failed read is stored as it is');
});

test('expandUnchangedReads restores the text, and a note never supersedes the copy it points at', () => {
  const h = [a([['r1', { path: 'a.ts' }]]), t('r1', 'FULL'), { role: 'user', content: 'next' } as ChatMessage, a([['r2', { path: 'a.ts' }]])];
  h.push(t('r2', unchangedReadNote(h, '{"path":"a.ts"}', 'FULL')!));
  assert.equal(dropSupersededReads(h, 0)[1].content, 'FULL', 'the earlier copy stays while only a note follows it');
  const expanded = expandUnchangedReads(h);
  assert.equal(expanded[4].content, 'FULL');
  assert.equal(h[4].content!.startsWith('[unchanged'), true, 'input not mutated');
  assert.match(dropSupersededReads(expanded, 0)[1].content!, /older read of a\.ts removed/, 'once expanded, the later full copy wins');
});

test('numberedLines cuts at a whole line and says which lines it showed; compaction counts only those', () => {
  const lines = Array.from({ length: 5000 }, (_, i) => `line ${i}`);
  const out = numberedLines(lines, 1, lines.length);
  const m = /\[showing lines 1-(\d+) of 5000; read the rest with start_line (\d+)\]$/.exec(out)!;
  assert.ok(m, out.slice(-120));
  assert.equal(Number(m[2]), Number(m[1]) + 1);
  assert.ok(out.length < MAX_OUT + 200);
  assert.equal(numberedLines(['a', 'b'], 1, 2), '1\ta\n2\tb', 'short files unchanged');
  // The cut read covers lines 1..n only, so a later read of lines beyond n is not dropped because of it.
  const h = [a([['r1', { path: 'f', start_line: 4000, end_line: 4010 }]]), t('r1', 'tail'), a([['r2', { path: 'f' }]]), t('r2', out)];
  assert.equal(dropSupersededReads(h, 0)[1].content, 'tail');
  // Two cut reads of the same file showing the same lines: the later one covers the earlier.
  const twice = [a([['c1', { path: 'f' }]]), t('c1', out), a([['c2', { path: 'f' }]]), t('c2', out)];
  assert.match(dropSupersededReads(twice, 0)[1].content!, /older read of f removed/);
});

async function agentIn(root: string, script: Parameters<typeof fakeLlm>[0]) {
  const llm = fakeLlm(script);
  const agent = new Agent({
    root, llm: llm.fn, getConfig: () => ({ baseUrl: '', apiKey: '', model: 'm', temperature: 0, allowSelfSigned: true }),
    tools: () => createFsTools(), contextLimit: () => 1_000_000,
  });
  return { agent, llm };
}

test('agent: an unchanged re-read is stored as a note; a changed file is stored in full', async () => {
  const root = await tmpDir();
  const file = path.join(root, 'a.txt');
  await fs.writeFile(file, 'hello\n');
  const { agent } = await agentIn(root, [
    call('read_file', { path: 'a.txt' }, 'r1'), call('read_file', { path: 'a.txt' }, 'r2'),
    () => { require('fs').writeFileSync(file, 'changed\n'); return call('read_file', { path: 'a.txt' }, 'r3'); },
    text('done'),
  ]);
  await agent.send('go', OPTS, recordingUi());
  const result = (id: string) => agent.history.find((m) => m.role === 'tool' && m.tool_call_id === id)!.content!;
  assert.match(result('r1'), /hello/);
  assert.match(result('r2'), NOTE);
  assert.match(result('r3'), /changed/);
});

test('agent: out-of-date reads are dropped between compactions only once that frees enough', async () => {
  const run = async (reads: number) => {
    const root = await tmpDir();
    const file = path.join(root, 'big.txt');
    const write = (n: number) => require('fs').writeFileSync(file, `version ${n}\n${'x'.repeat(120)}\n`.repeat(400));
    write(0);
    const script: Parameters<typeof fakeLlm>[0] = [];
    // Arguments differ on every call, so the repeated-call guard (loopGuard.ts) stays out of the way.
    for (let i = 1; i <= reads; i++) { script.push(() => { write(i); return call('read_file', { path: 'big.txt', start_line: 1, end_line: 1000 + i }, `r${i}`); }); }
    for (let i = 0; i < 5; i++) { script.push(call('glob_files', { pattern: `*${i}*` }, `l${i}`)); }
    script.push(text('done'));
    const { agent, llm } = await agentIn(root, script);
    await agent.send('go', OPTS, recordingUi());
    return { agent, llm };
  };
  const dropped = (agent: Agent, id: string) => /older read of big\.txt removed/.test(agent.history.find((m) => m.tool_call_id === id)!.content!);
  const few = await run(2);
  assert.ok(!dropped(few.agent, 'r1'), 'one out-of-date copy frees too little to break the cache');
  const many = await run(Math.ceil(OUTDATED_REWRITE_MIN_CHARS / MAX_OUT) + 2);
  assert.ok(dropped(many.agent, 'r1') && dropped(many.agent, 'r2'), 'enough out-of-date copies are dropped');
  assert.ok(!many.llm.calls.some((m) => /summarize a conversation/i.test(m[0].content)), 'without a summary');
});
