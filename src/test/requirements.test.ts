/**
 * Tests for the requirement checklist (requirements.ts) and its end-of-turn gate in agent.ts: quotes must come from
 * the request, inline checks must assert, a turn that changed code is reminded once for the list and once for checks
 * that have not passed since the last change, and the summary says what was proven. The agent runs with a scripted
 * LLM and a fake run_command (exit code chosen per command), so nothing runs a real shell or touches the network.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as fsSync from 'fs';
import { Agent } from '../core/agent';
import { createFsTools } from '../core/fstools';
import { LlmFn, StreamResult, ToolSpec } from '../core/llm';
import { RunOptions } from '../core/agentContracts';
import { Tool, fnSpec } from '../core/tool';
import {
  REQUIREMENTS_TOOL, RequirementsState, lacksAssertion, normalizeCommand, quoteFound, validateRequirements,
} from '../core/requirements';
import { call, recordingUi, text, tmpDir } from './helpers';

const REQUEST = 'Fix flag() in src/env.js: an unset or empty variable returns the fallback. Any other value throws an Error whose message names the variable.';

test('quoteFound: the request\'s own words match whatever the case, spacing or punctuation; a paraphrase does not', () => {
  assert.ok(quoteFound('An unset or empty variable returns the fallback', REQUEST));
  assert.ok(quoteFound('unset  OR empty variable, returns the fallback.', REQUEST));
  assert.ok(quoteFound('throws an Error whose message names the variable', REQUEST));
  assert.ok(!quoteFound('blank values use the default', REQUEST), 'a reworded rule is not a quote');
  assert.ok(!quoteFound('fla', REQUEST), 'a word fragment is not a quote');
  assert.ok(!quoteFound('a', REQUEST), 'too short');
});

test('normalizeCommand: a leading cd and extra spaces do not make a different command', () => {
  assert.equal(normalizeCommand('cd /tmp/repo && npm  test'), 'npm test');
  assert.equal(normalizeCommand('cd "/a b/repo" &&   node -e "x"'), 'node -e "x"');
  assert.equal(normalizeCommand('  npm test '), 'npm test');
});

test('lacksAssertion: inline code that only prints is flagged; asserting code and test runners are not', () => {
  assert.ok(lacksAssertion(`node -e "console.log(require('./src/invoice').invoiceTotals([{price:1.005,quantity:1}],0))"`));
  assert.ok(lacksAssertion('python3 -c "print(parse(\'2m\'))"'));
  assert.ok(!lacksAssertion(`node -e "const assert=require('assert'); assert.equal(f(1), 2)"`));
  assert.ok(!lacksAssertion('node -e "if (f(1) !== 2) throw new Error(\'bad\')"'));
  assert.ok(!lacksAssertion('node -e "process.exit(f(1) === 2 ? 0 : 1)"'), 'an exit code that depends on the result');
  assert.ok(lacksAssertion('node -e "console.log(f(1)); process.exit(0)"'), 'exit 0 alone cannot fail');
  assert.ok(!lacksAssertion('python -c "assert parse(\'2m\') == 120"'));
  assert.ok(!lacksAssertion('npm test'));
  assert.ok(!lacksAssertion('node --test test/env.test.js'));
});

test('validateRequirements: every field is needed, quotes must be in the request, printing checks get a warning', () => {
  assert.match((validateRequirements({}, REQUEST) as any).error, /non-empty array/);
  assert.match((validateRequirements({ items: [{ quote: 'empty variable returns the fallback', expect: '', check: 'npm test' }] }, REQUEST) as any).error, /item 1: expect/);
  const bad = validateRequirements({ items: [{ quote: 'blank uses default', expect: 'x', check: 'npm test' }] }, REQUEST) as any;
  assert.match(bad.error, /item 1: quote "blank uses default" is not in the request/);
  const ok = validateRequirements({
    items: [
      { quote: 'empty variable returns the fallback', expect: "flag('F', {F: ''}, true) is true", check: `node -e "const assert=require('assert'); assert.equal(require('./src/env').flag('F',{F:''},true), true)"` },
      { quote: 'message names the variable', expect: 'junk throws naming FEATURE_BETA', check: `node -e "console.log(require('./src/env').flag('X',{X:'maybe'}))"` },
    ],
  }, REQUEST);
  assert.ok('items' in ok);
  assert.equal(ok.items.length, 2);
  assert.equal(ok.warnings.length, 1);
  assert.match(ok.warnings[0], /^item 2: the check only prints/);
});

test('RequirementsState: reminds once for the list, once for unproven checks; a change clears earlier runs', () => {
  const s = new RequirementsState();
  assert.match(s.nextNudge()!.content, /call record_requirements/);
  assert.equal(s.nextNudge(), undefined, 'the list is asked for once');
  const r = new RequirementsState();
  r.record([{ quote: 'q1', expect: 'e1', check: 'npm test' }, { quote: 'q2', expect: 'e2', check: 'node -e "assert(1)"' }]);
  r.noteRun('cd /repo && npm test', 0);
  r.noteRun('node -e "assert(1)"', 1);
  assert.equal(r.summary(), 'Requirements: 1/2 proven after the last change; not proven: "q2".');
  r.noteRun('node -e "assert(1)"', 0);
  assert.equal(r.nextNudge(), undefined, 'all proven');
  r.changed();
  const n = r.nextNudge()!;
  assert.match(n.content, /- "q1": npm test\n- "q2": node -e "assert\(1\)"/);
  assert.equal(n.display, 'Asked to run 2 requirement checks');
  assert.equal(r.nextNudge(), undefined, 'the runs are asked for once');
  assert.equal(new RequirementsState().summary(), '');
});

/* ------------------------------------------------------------------------------------------- the gate in agent.ts */

const opts = (mode: RunOptions['mode'] = 'auto'): RunOptions => ({ mode, effort: 'medium', model: 'm' });
const ASSERTING = `node -e "require('assert').equal(1, 1)"`;
const FAILING = `node -e "require('assert').equal(1, 2)"`;

/** An agent over a temp folder with a.js, a scripted model, and run_command answering [exit 1] for FAILING only. */
async function setup(script: StreamResult[], requirements: boolean | 'missing' = true) {
  const root = await tmpDir();
  await fs.writeFile(path.join(root, 'a.js'), 'module.exports = 1;\n');
  await fs.writeFile(path.join(root, 'README.md'), 'hello\n');
  const ran: string[] = [];
  const tools: ToolSpec[][] = [];
  let i = 0;
  const llm: LlmFn = async (_cfg, _messages, specs) => {
    tools.push(specs);
    return script[Math.min(i++, script.length - 1)];
  };
  const run: Tool = {
    kind: 'exec', spec: fnSpec('run_command', '', {}, []), describe: (a) => `Run: ${a.command}`,
    run: async (a) => { ran.push(String(a.command)); return `ran\n[exit ${a.command === FAILING ? 1 : 0}]`; },
  };
  const agent = new Agent({
    root, llm, // No run_snippet, so the try-your-change reminder (snippet.ts) stays out of the way of the gate under test.
    tools: () => [...createFsTools().filter((t) => !['run_command', 'run_snippet'].includes(t.spec.function.name)), run],
    getConfig: () => ({ baseUrl: '', apiKey: '', model: 'm', temperature: 0, allowSelfSigned: true }),
    ...(requirements === 'missing' ? {} : { requirements: () => requirements }),
  });
  const ui = recordingUi(true);
  return { agent, ui, ran, tools, calls: () => i, history: () => agent.exportState().history };
}

const read = call('read_file', { path: 'a.js' }, 'R');
const editA = (id = 'E', from = '1', to = '2') => call('edit_file', { path: 'a.js', old_string: from, new_string: to }, id);
const record = (checks: string[], quote = 'set a to 2') => call(REQUIREMENTS_TOOL, { items: checks.map((check) => ({ quote, expect: 'a is 2', check })) }, `Q${checks.length}`);
const runCmd = (command: string, id = 'X') => call('run_command', { command }, id);
const userNudges = (h: any[]) => h.filter((m) => m.role === 'user' && /^Before you finish/.test(m.content ?? '')).map((m) => m.display);

test('agent: a code change without a checklist is reminded once, then the turn ends', async () => {
  const s = await setup([read, editA(), text('Done.'), text('Still done.')]);
  await s.agent.send('set a to 2', opts(), s.ui);
  assert.deepEqual(userNudges(s.history()), ['Asked for the requirement checklist']);
  assert.equal(s.calls(), 4);
  assert.ok(s.ui.events.includes('info:Asked for the requirement checklist.'));
});

test('agent: a recorded check must run and pass after the last change; then the summary says it is proven', async () => {
  const s = await setup([read, editA(), record([ASSERTING]), runCmd(ASSERTING), text('Done.')]);
  await s.agent.send('set a to 2', opts(), s.ui);
  assert.deepEqual(userNudges(s.history()), [], 'nothing missing, no reminder');
  assert.equal(s.calls(), 5);
  assert.ok(s.ui.events.some((e) => e.startsWith('info:') && e.includes('Requirements: 1/1 proven after the last change.')), s.ui.events.join('\n'));
});

test('agent: a check run before a later edit, or a failing check, is not proof; it is asked for once', async () => {
  const s = await setup([read, editA(), record([ASSERTING, FAILING]), runCmd(ASSERTING, 'X1'), runCmd(FAILING, 'X2'), editA('E2', '2', '3'), text('Done.'), text('Done anyway.')]);
  await s.agent.send('set a to 2', opts(), s.ui);
  const nudges = s.history().filter((m: any) => m.role === 'user' && /have not passed since your last change/.test(m.content ?? ''));
  assert.equal(nudges.length, 1);
  assert.match(String(nudges[0].content), /require\('assert'\)\.equal\(1, 1\)/);
  assert.match(String(nudges[0].content), /require\('assert'\)\.equal\(1, 2\)/);
  assert.ok(s.ui.events.some((e) => e.includes('Requirements: 0/2 proven after the last change; not proven: "set a to 2", "set a to 2".')), s.ui.events.join('\n'));
});

test('agent: a reworded quote is refused with the reason, and a printing check gets a warning', async () => {
  const s = await setup([read, editA(), call(REQUIREMENTS_TOOL, { items: [{ quote: 'make a two', expect: 'x', check: 'npm test' }] }, 'Q'),
    record(['node -e "console.log(1)"']), runCmd('node -e "console.log(1)"'), text('Done.')]);
  await s.agent.send('set a to 2', opts(), s.ui);
  const results = s.history().filter((m: any) => m.role === 'tool').map((m: any) => m.content as string);
  assert.ok(results.some((r) => /^ERROR: item 1: quote "make a two" is not in the request/.test(r)), results.join('\n---\n'));
  assert.ok(results.some((r) => /Recorded 1 requirement[\s\S]*the check only prints/.test(r)));
});

test('agent: no gate for a documentation-only change, with the setting off, or in plan mode; the tool is offered only when on', async () => {
  const docs = await setup([call('read_file', { path: 'README.md' }, 'R'), call('edit_file', { path: 'README.md', old_string: 'hello', new_string: 'hi' }, 'E'), text('Done.')]);
  await docs.agent.send('say hi in the readme', opts(), docs.ui);
  assert.deepEqual(userNudges(docs.history()), []);
  assert.ok(docs.tools[0].some((t) => t.function.name === REQUIREMENTS_TOOL), 'offered when on');

  for (const setting of [false, 'missing'] as const) {
    const off = await setup([read, editA(), text('Done.')], setting);
    await off.agent.send('set a to 2', opts(), off.ui);
    assert.deepEqual(userNudges(off.history()), [], `no reminder (setting ${setting})`);
    assert.equal(off.calls(), 3);
    assert.ok(!off.tools[0].some((t) => t.function.name === REQUIREMENTS_TOOL), `not offered (setting ${setting})`);
  }

  const plan = await setup([read, text('Here is my plan.')]);
  await plan.agent.send('set a to 2', opts('plan'), plan.ui);
  assert.ok(!plan.tools[0].some((t) => t.function.name === REQUIREMENTS_TOOL), 'not offered in plan mode');
});

test('agent: a mid-turn message counts as part of the request for quotes', async () => {
  const s = await setup([read, editA(), record([ASSERTING], 'also keep the export'), runCmd(ASSERTING), text('Done.')]);
  let sent = false;
  s.agent.pendingInput = () => (sent ? [] : (sent = true, [{ text: 'also keep the export', display: 'also keep the export' }]));
  await s.agent.send('set a to 2', opts(), s.ui);
  const results = s.history().filter((m: any) => m.role === 'tool').map((m: any) => m.content as string);
  assert.ok(results.some((r) => /^Recorded 1 requirement/.test(r)), results.join('\n---\n'));
});

test('the checklist is off by default in package.json (measured: a gain within noise at about 2.7x the tokens)', () => {
  const pkg = JSON.parse(fsSync.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
  const setting = pkg.contributes.configuration.flatMap((c: any) => Object.entries(c.properties ?? {})).find(([k]: [string]) => k === 'infraonAssistant.requirementChecklist')?.[1] as any;
  assert.equal(setting?.type, 'boolean');
  assert.equal(setting.default, false);
});
