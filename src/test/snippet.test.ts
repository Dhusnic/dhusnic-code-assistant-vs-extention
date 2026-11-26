import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs/promises';
import * as path from 'path';
import { Agent } from '../core/agent';
import { createFsTools } from '../core/fstools';
import { TRY_IT_MESSAGE, changedSource, createSnippetTool, interpreters, isEsm, wrapCommonJs, ESM_ONLY_ERROR } from '../core/snippet';
import { evaluatePermission, parseRule, PermissionRule, RuleEffect } from '../core/permissions';
import { call, fakeLlm, recordingUi, text, tmpDir } from './helpers';

const ctx = (root: string) => ({ root, signal: new AbortController().signal } as any);
const rule = (raw: string, effect: RuleEffect): PermissionRule => parseRule(raw, effect, 'user')!;

test('run_snippet runs CommonJS from the workspace root: relative require, quotes and non-ASCII survive, exit code last', async () => {
  const root = await tmpDir();
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'm.js'), 'module.exports = { twice: (s) => s + s };\n');
  const out = await createSnippetTool().run({ language: 'node', code: `const { twice } = require('./src/m.js');\nconsole.log("say \\"hi\\"", twice('ü'));` }, ctx(root));
  assert.match(out, /say "hi" üü/);
  assert.match(out, /\[exit 0\]$/);
});

test('run_snippet runs ES modules, and CommonJS that mixes require with a top-level await (which Node refuses as written)', async () => {
  const root = await tmpDir();
  await fs.writeFile(path.join(root, 'm.mjs'), 'export const f = (x) => x * 2;\n');
  await fs.writeFile(path.join(root, 'c.js'), 'module.exports = { later: (v) => new Promise((r) => setTimeout(() => r(v), 5)) };\n');
  const esm = await createSnippetTool().run({ language: 'node', code: `import { f } from './m.mjs';\nconsole.log('esm', f(21));` }, ctx(root));
  assert.match(esm, /esm 42/);
  const mixed = await createSnippetTool().run({ language: 'node', code: `const { later } = require('./c.js');\nconst v = await later(7);\nconsole.log('mixed', v);` }, ctx(root));
  assert.match(mixed, /mixed 7/);
  assert.match(mixed, /\[exit 0\]$/);
  const rejected = await createSnippetTool().run({ language: 'node', code: `await Promise.reject(new Error('boom'));` }, ctx(root));
  assert.match(rejected, /boom/);
  assert.match(rejected, /\[exit 1\]$/);
});

test('wrapCommonJs keeps the first line of code on line 1, so error line numbers stay right', () => {
  const w = wrapCommonJs('a();\nb();');
  assert.equal(w.split('\n')[0], '(async () => { a();');
  assert.equal(w.split('\n')[1], 'b();');
});

test('run_snippet reports a failing script with its error and a non-zero exit code', async () => {
  const root = await tmpDir();
  const out = await createSnippetTool().run({ language: 'node', code: `require('assert').strictEqual(1 + 1, 3, 'math is off');` }, ctx(root));
  assert.match(out, /math is off/);
  assert.match(out, /\[exit 1\]$/);
});

test('run_snippet refuses empty code, unknown languages and a cwd outside the workspace', async () => {
  const root = await tmpDir();
  const t = createSnippetTool();
  await assert.rejects(t.run({ language: 'node', code: '  ' }, ctx(root)), /code is empty/);
  await assert.rejects(t.run({ language: 'ruby', code: 'puts 1' }, ctx(root)), /language must be node or python/);
  await assert.rejects(t.run({ language: 'node', code: 'console.log(1)', cwd: '..' }, ctx(root)), /outside workspace/);
});

test('isEsm, ESM_ONLY_ERROR and interpreters pick the right Node mode and Python names', () => {
  assert.equal(isEsm(`import { a } from './a.js';`), true);
  assert.equal(isEsm(`import './side.js';`), true);
  assert.equal(isEsm(`export const x = 1;`), true);
  assert.equal(isEsm(`const a = require('./a');\n// import { b } from './b'`), false);
  assert.equal(isEsm(`const m = await import('./a.mjs');`), false, 'dynamic import works in CommonJS (inside the async wrapper)');
  assert.match('SyntaxError: Cannot use import statement outside a module', ESM_ONLY_ERROR);
  assert.deepEqual(interpreters('node', `import x from 'y'`), [{ file: 'node', args: ['--input-type=module', '-'] }]);
  assert.deepEqual(interpreters('node', `require('y')`), [{ file: 'node', args: ['--input-type=commonjs', '-'] }]);
  assert.deepEqual(interpreters('python', '', 'win32').map((c) => c.file), ['python', 'py', 'python3']);
  assert.deepEqual(interpreters('python', '', 'linux').map((c) => c.file), ['python3', 'python']);
});

test('changedSource: source files count, tests, docs and config do not', () => {
  assert.equal(changedSource(['src/settings.js']), true);
  assert.equal(changedSource(['app/models.py']), true);
  assert.equal(changedSource(['README.md', 'package.json']), false);
  assert.equal(changedSource(['test/settings.test.js', 'src/__tests__/a.ts', 'tests/test_models.py', 'src/a.spec.ts']), false);
});

test('permissions: run_snippet is judged as `node -` / `python -` under run_command rules, and by its own rules', () => {
  const q = (language: string) => ({ tool: 'run_snippet', kind: 'exec' as const, args: { language, code: 'x' }, root: 'C:/w', platform: 'win32' as const });
  assert.equal(evaluatePermission([], q('node')).effect, undefined, 'no rules: the mode decides');
  assert.equal(evaluatePermission([rule('run_command', 'deny')], q('node')).effect, 'deny');
  assert.equal(evaluatePermission([rule('run_command(node*)', 'deny')], q('node')).effect, 'deny');
  assert.equal(evaluatePermission([rule('run_command(node*)', 'deny')], q('python')).effect, undefined);
  assert.equal(evaluatePermission([rule('run_command(python*)', 'ask')], q('python')).effect, 'ask');
  assert.equal(evaluatePermission([rule('run_command(npm test*)', 'allow')], q('node')).effect, undefined, 'an unrelated allow does not cover it');
  assert.equal(evaluatePermission([rule('run_command(node *)', 'allow')], q('node')).effect, 'allow');
  assert.equal(evaluatePermission([rule('run_snippet', 'deny'), rule('run_command(node *)', 'allow')], q('node')).effect, 'deny');
  assert.equal(evaluatePermission([rule('run_snippet', 'allow')], q('node')).effect, 'allow');
  assert.equal(evaluatePermission([rule('run_*', 'ask')], q('node')).effect, 'ask', 'a wildcard naming it applies');
});

/** An agent with the real file tools in a temp workspace holding src/a.js. */
async function build(script: Array<ReturnType<typeof text>>) {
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

const edit = call('edit_file', { path: 'src/a.js', old_string: '() => 1', new_string: '() => 2' });
const read = call('read_file', { path: 'src/a.js' });
const snippet = call('run_snippet', { language: 'node', code: `console.log('got', require('./src/a.js')())` });
const reminders = (agent: Agent) => agent.history.filter((m) => m.role === 'user' && m.content === TRY_IT_MESSAGE).length;

test('a turn that changed source code and never ran a snippet is asked once to try it; the snippet result counts as evidence', async () => {
  const { agent } = await build([read, edit, text('Done.'), snippet, text('It returns 2.')]);
  const ui = recordingUi();
  await agent.send('make a return 2', { mode: 'auto', effort: 'medium', model: 'm' }, ui);
  assert.equal(reminders(agent), 1);
  const out = agent.history.find((m) => m.role === 'tool' && /got 2/.test(String(m.content)));
  assert.ok(out, 'the snippet ran the changed code');
  assert.equal(agent.history.at(-1)!.content, 'It returns 2.');
});

test('no reminder when a snippet already ran after the last change, at low effort, or when only docs changed', async () => {
  const tried = await build([read, edit, snippet, text('Done.')]);
  await tried.agent.send('make a return 2', { mode: 'auto', effort: 'medium', model: 'm' }, recordingUi());
  assert.equal(reminders(tried.agent), 0);

  const low = await build([read, edit, text('Done.')]);
  await low.agent.send('make a return 2', { mode: 'auto', effort: 'low', model: 'm' }, recordingUi());
  assert.equal(reminders(low.agent), 0);

  const docs = await build([call('write_file', { path: 'NOTES.md', content: 'hi\n' }), text('Done.')]);
  await docs.agent.send('write notes', { mode: 'auto', effort: 'medium', model: 'm' }, recordingUi());
  assert.equal(reminders(docs.agent), 0);
});

test('a snippet that ran before the last edit does not count: the reminder still comes', async () => {
  const { agent } = await build([read, snippet, edit, text('Done.'), text('Cannot be called from a script.')]);
  await agent.send('make a return 2', { mode: 'auto', effort: 'medium', model: 'm' }, recordingUi());
  assert.equal(reminders(agent), 1);
});
