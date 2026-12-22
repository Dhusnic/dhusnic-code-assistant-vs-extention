import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Agent } from '../core/agent';
import { LlmFn, StreamResult, ToolSpec, parseUsage } from '../core/llm';
import { Tool, fnSpec } from '../core/tool';
import { DELEGATION_GROUP, LOAD_TOOLS, deferRare, deferredGroups, groupFor, groupsUsedIn, inGroup, loadToolsSpec, parseLoadArgs } from '../core/toolGroups';
import { UsageTracker } from '../core/usage';
import { call, recordingUi, text, tmpDir } from './helpers';

const tool = (name: string, ran: string[] = []): Tool => ({
  spec: fnSpec(name, `${name} tool`, { x: { type: 'string' } }, []),
  kind: 'read',
  describe: () => name,
  run: async () => { ran.push(name); return `${name} ok`; },
});

const OPTS = { mode: 'auto', effort: 'medium', model: 'm' } as const;

/** Scripted LLM that records the tool names sent with every request. */
function recordingLlm(script: StreamResult[]): { fn: LlmFn; toolNames: string[][] } {
  const toolNames: string[][] = [];
  let i = 0;
  const fn: LlmFn = async (_cfg, _messages, tools) => {
    toolNames.push((tools ?? []).map((t) => t.function.name));
    return script[Math.min(i++, script.length - 1)];
  };
  return { fn, toolNames };
}

function agentWith(root: string, llm: LlmFn, tools: Tool[], deferTools?: () => boolean) {
  return new Agent({
    root, llm, getConfig: () => ({ baseUrl: '', apiKey: '', model: 'm', temperature: 0, allowSelfSigned: true }),
    tools: () => tools, ...(deferTools ? { deferTools } : {}),
  });
}

test('parseUsage: reads cached prompt tokens in OpenAI/vLLM and DeepSeek form', () => {
  assert.deepEqual(parseUsage({ prompt_tokens: 100, completion_tokens: 5 }), { prompt: 100, completion: 5 });
  assert.deepEqual(parseUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } }), { prompt: 100, completion: 5, cached: 80 });
  assert.deepEqual(parseUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 64 }), { prompt: 100, completion: 5, cached: 64 });
  assert.deepEqual(parseUsage({ prompt_tokens: 1, completion_tokens: 1, prompt_tokens_details: { cached_tokens: null } }), { prompt: 1, completion: 1 });
});

test('UsageTracker: adds cached tokens per day and over the week; old days without the field still sum', () => {
  const now = new Date(2026, 10, 23);
  const t = new UsageTracker({ '2026-11-22': { requests: 1, prompt: 50, completion: 1, errors: 0, estimated: 0 } }, () => {}, () => now);
  t.record('s', { prompt: 100, completion: 2, cached: 70 }, [], '');
  t.record('s', { prompt: 100, completion: 2 }, [], '');
  const s = t.summary();
  assert.equal(s.today.cached, 70);
  assert.equal(s.week.cached, 70);
  assert.equal(s.week.prompt, 250);
});

test('toolGroups: deferred groups, load_tools spec and argument checks', () => {
  const tools = [tool('read_file'), ...inGroup('testing', [tool('browser_open'), tool('db_query')]), ...inGroup('research', [tool('package_info')])];
  const d = deferredGroups(tools, new Set(['research']));
  assert.deepEqual([...d], [['testing', ['browser_open', 'db_query']]]);
  const spec = loadToolsSpec(d);
  assert.equal(spec.function.name, LOAD_TOOLS);
  assert.match(spec.function.description, /testing: .*\(browser_open, db_query\)/);
  assert.deepEqual(parseLoadArgs('{"groups":["testing"]}', ['testing']), { groups: ['testing'] });
  assert.deepEqual(parseLoadArgs('{"groups":"testing"}', ['testing']), { groups: ['testing'] });
  assert.match(parseLoadArgs('{"groups":["nope"]}', ['testing']).error ?? '', /unknown group nope/);
  assert.match(parseLoadArgs('{}', ['testing']).error ?? '', /at least one group/);
  assert.match(parseLoadArgs('{bad', ['testing']).error ?? '', /not valid JSON/);
});

test('toolGroups: only the browser tools are deferred (tools with a stand-in stay loaded)', () => {
  for (const n of ['browser_open', 'browser_act', 'browser_read', 'browser_close']) { assert.equal(groupFor(n), 'browser'); }
  for (const n of ['api_test', 'db_query', 'data_compare', 'web_search', 'package_info', 'paper_search', 'read_file']) { assert.equal(groupFor(n), undefined); }
  const tagged = deferRare([tool('browser_open'), tool('api_test')]);
  assert.equal(tagged[0].group, 'browser');
  assert.equal(tagged[1].group, undefined);
});

test('toolGroups: groups used in a conversation are recovered from load_tools calls and direct calls', () => {
  const tools = [...inGroup('testing', [tool('browser_open')]), ...inGroup('research', [tool('package_info')]), ...inGroup('other', [tool('x')])];
  const history = [
    { role: 'assistant' as const, content: '', tool_calls: [{ id: '1', type: 'function' as const, function: { name: LOAD_TOOLS, arguments: '{"groups":["testing"]}' } }] },
    { role: 'assistant' as const, content: '', tool_calls: [{ id: '2', type: 'function' as const, function: { name: 'package_info', arguments: '{}' } }] },
  ];
  assert.deepEqual([...groupsUsedIn(history, tools)].sort(), ['research', 'testing']);
});

test('agent: a deferred group is not sent until load_tools loads it, and stays loaded after', async () => {
  const ran: string[] = [];
  const tools = [tool('read_file', ran), ...inGroup('testing', [tool('browser_open', ran)])];
  const llm = recordingLlm([call(LOAD_TOOLS, { groups: ['testing'] }), call('browser_open', {}), text('done'), text('again')]);
  const agent = agentWith(await tmpDir(), llm.fn, tools);
  await agent.send('test the page', OPTS, recordingUi());
  assert.ok(!llm.toolNames[0].includes('browser_open'), 'deferred spec left out of the first request');
  assert.ok(llm.toolNames[0].includes(LOAD_TOOLS));
  assert.ok(llm.toolNames[0].includes('read_file'));
  assert.ok(llm.toolNames[1].includes('browser_open'), 'loaded from the next request on');
  assert.ok(llm.toolNames[1].includes(LOAD_TOOLS), 'still offered: the delegation group is left to load');
  assert.deepEqual(ran, ['browser_open']);
  await agent.send('more', OPTS, recordingUi());
  assert.ok(llm.toolNames[llm.toolNames.length - 1].includes('browser_open'));
});

test('agent: the sub-agent tools and the fan-out section wait for the delegation group', async () => {
  const seen: { tools: ToolSpec[]; system: string }[] = [];
  const script = [call(LOAD_TOOLS, { groups: [DELEGATION_GROUP] }), text('done')];
  let i = 0;
  const fn: LlmFn = async (_cfg, messages, tools) => { seen.push({ tools: tools ?? [], system: messages[0].content ?? '' }); return script[Math.min(i++, script.length - 1)]; };
  await agentWith(await tmpDir(), fn, [tool('read_file')]).send('two tasks', OPTS, recordingUi());
  const names = (n: number) => seen[n].tools.map((t) => t.function.name);
  assert.ok(!names(0).includes('agent'), 'not sent before it is loaded');
  assert.match(seen[0].tools.find((t) => t.function.name === LOAD_TOOLS)!.function.description, /delegation: .*several independent tasks/);
  assert.doesNotMatch(seen[0].system, /one sub-agent per task/);
  assert.doesNotMatch(seen[0].system, /# The internet/, 'no web tool offered, no internet section');
  assert.ok(names(1).includes('agent'));
  assert.match(seen[1].system, /one sub-agent per task/);
  assert.ok(names(1).includes('ask_user_question'), 'questions are never deferred');
});

test('rare file tools are deferred in the files group', () => {
  assert.equal(groupFor('create_dir'), 'files');
  assert.equal(groupFor('copy_path'), 'files');
  assert.equal(groupFor('file_info'), 'files');
  assert.equal(groupFor('move_path'), undefined);
  assert.equal(groupFor('delete_path'), undefined);
});

test('agent: a deferred tool called by name still runs and loads its group', async () => {
  const ran: string[] = [];
  const tools = [tool('read_file', ran), ...inGroup('testing', [tool('browser_open', ran)])];
  const llm = recordingLlm([call('browser_open', {}), text('done')]);
  await agentWith(await tmpDir(), llm.fn, tools).send('go', OPTS, recordingUi());
  assert.deepEqual(ran, ['browser_open']);
  assert.ok(llm.toolNames[1].includes('browser_open'));
});

test('agent: with deferral off every tool is sent and load_tools is not offered', async () => {
  const tools = [tool('read_file'), ...inGroup('testing', [tool('browser_open')])];
  const llm = recordingLlm([text('hi')]);
  await agentWith(await tmpDir(), llm.fn, tools, () => false).send('hello', OPTS, recordingUi());
  assert.ok(llm.toolNames[0].includes('browser_open'));
  assert.ok(!llm.toolNames[0].includes(LOAD_TOOLS));
});

test('agent: a restored session keeps the groups it had loaded', async () => {
  const tools = [tool('read_file'), ...inGroup('testing', [tool('browser_open')])];
  const llm = recordingLlm([text('hi')]);
  const agent = agentWith(await tmpDir(), llm.fn, tools);
  agent.loadState({
    history: [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'l1', type: 'function', function: { name: LOAD_TOOLS, arguments: '{"groups":["testing"]}' } }] },
      { role: 'tool', content: 'Loaded.', tool_call_id: 'l1' },
      { role: 'assistant', content: 'ok' },
    ],
    turnStarts: [0],
  });
  await agent.send('again', OPTS, recordingUi());
  assert.ok(llm.toolNames[0].includes('browser_open'));
});
