import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs/promises';
import * as path from 'path';
import { Agent } from '../core/agent';
import { MANY_PROBES, PROBE_LOOP_NOTE, inlineCodeWithQuotes, redirectTargets, shellTrapNotes, withNotes } from '../core/shellTraps';
import { Tool, fnSpec } from '../core/tool';
import { call, fakeLlm, recordingUi, text, tmpDir } from './helpers';

test('redirectTargets: > and >> targets and Out-File paths, not stream merges or discards', () => {
  assert.deepEqual(redirectTargets(`echo '{"a":1}' > test.json; node x.js test.json`), ['test.json']);
  assert.deepEqual(redirectTargets('echo a >> "my file.txt"'), ['my file.txt']);
  assert.deepEqual(redirectTargets('node x.js 2>&1; node y.js 2>$null; node z.js > $null'), []);
  assert.deepEqual(redirectTargets("'x' | Out-File -FilePath out.txt"), ['out.txt']);
  assert.deepEqual(redirectTargets('npm test'), []);
});

test('inlineCodeWithQuotes: node -e / python -c code with double quotes, not without', () => {
  assert.equal(inlineCodeWithQuotes(`node -e 'console.log("x")'`), 'node');
  assert.equal(inlineCodeWithQuotes('node -e "console.log(\\"x\\")"'), 'node');
  assert.equal(inlineCodeWithQuotes(`python -c 'print("x")'`), 'python');
  assert.equal(inlineCodeWithQuotes(`node -e "console.log('x')"`), undefined);
  assert.equal(inlineCodeWithQuotes('node bin/cli.js "a b"'), undefined);
});

test('shellTrapNotes: names a redirect target that is UTF-16 on disk, only on Windows, only inside the cwd', async () => {
  const dir = await tmpDir();
  await fs.writeFile(path.join(dir, 'u16.json'), Buffer.from([0xff, 0xfe, 0x7b, 0x00]));
  await fs.writeFile(path.join(dir, 'u8.json'), '{}');
  const notes = await shellTrapNotes(`echo x > u16.json; echo y > u8.json; echo z > ../outside.json`, dir, 'win32');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /u16\.json as UTF-16/);
  assert.doesNotMatch(notes[0], /u8\.json/);
  assert.deepEqual(await shellTrapNotes('echo x > u16.json', dir, 'linux'), []);
  const quotes = await shellTrapNotes(`node -e 'console.log("x")'`, dir, 'win32');
  assert.match(quotes[0], /run_snippet/);
  assert.equal(withNotes('ok\n[exit 0]', []), 'ok\n[exit 0]');
  assert.equal(withNotes('ok\n[exit 0]', ['Note: a']), 'ok\n[exit 0]\n\nNote: a');
});

/** A fake run_command that only echoes, so the agent test does not depend on a shell. */
const fakeRun: Tool = {
  kind: 'exec',
  spec: fnSpec('run_command', 'run', { command: { type: 'string' } }, ['command']),
  describe: () => 'run',
  async run(a) { return `ran ${a.command}\n[exit 0]`; },
};
const fakeEdit: Tool = {
  kind: 'edit',
  spec: fnSpec('edit_file', 'edit', { path: { type: 'string' } }, ['path']),
  describe: () => 'edit',
  async run() { return 'ok'; },
};

test(`after ${MANY_PROBES} commands in a row without a file change the agent is told once to decide; an edit resets the count`, async () => {
  const root = await tmpDir();
  const probes = (n: number, from = 0) => Array.from({ length: n }, (_, i) => call('run_command', { command: `node probe${from + i}.js` }));
  const llm = fakeLlm([...probes(MANY_PROBES - 1), call('edit_file', { path: 'a.js' }), ...probes(MANY_PROBES + 2, 100), text('Done.')]);
  const agent = new Agent({
    root, llm: llm.fn, tools: () => [fakeRun, fakeEdit],
    getConfig: () => ({ baseUrl: '', apiKey: '', model: 'm', temperature: 0, allowSelfSigned: true }),
  });
  await agent.send('check it', { mode: 'auto', effort: 'medium', model: 'm' }, recordingUi());
  const noted = agent.history.filter((m) => m.role === 'tool' && String(m.content).includes(PROBE_LOOP_NOTE));
  assert.equal(noted.length, 1, 'once per turn');
  assert.match(String(noted[0].content), /probe109\.js/, `the ${MANY_PROBES}th command after the edit`);
});
