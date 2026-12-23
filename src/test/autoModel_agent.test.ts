import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Agent } from '../core/agent';
import { createFsTools } from '../core/fstools';
import { text, recordingUi, tmpDir } from './helpers';

const LISTED = ['qwen3-coder-next', 'gpt-oss-120b', 'deepseek-v4-flash'];

async function build(failing: string[] = []) {
  const used: string[] = [];
  const outcomes: Array<[string, boolean]> = [];
  const failed: string[] = [];
  const agent = new Agent({
    root: await tmpDir('auto-'), tools: () => createFsTools(),
    llm: (async (cfg: any) => { used.push(cfg.model); if (failing.includes(cfg.model)) { throw new Error('502 bad gateway'); } return text('done'); }) as any,
    getConfig: (o: any) => ({ baseUrl: '', apiKey: '', model: o.model, temperature: 0, allowSelfSigned: true }),
    autoModel: () => ({ available: LISTED, base: 'qwen3-coder-next', exclude: failed }),
    autoOutcome: (m: string, ok: boolean) => { outcomes.push([m, ok]); },
    autoFailed: (m: string) => { failed.push(m); },
  } as any);
  return { agent, used, outcomes };
}

test('Auto: a build request runs on the most accurate model and says why', async () => {
  const { agent, used, outcomes } = await build();
  const ui = recordingUi();
  await agent.send('Build a REST API service for invoices', { mode: 'auto', effort: 'medium', model: 'auto' }, ui);
  assert.equal(used[0], 'deepseek-v4-flash');
  assert.ok(ui.events.some((e) => /Auto: using deepseek-v4-flash \(strong\)/.test(e)));
  assert.deepEqual(outcomes, [['deepseek-v4-flash', true]]);
});

test('Auto: a quick question runs on a fast model', async () => {
  const { agent, used } = await build();
  await agent.send('where is main defined?', { mode: 'auto', effort: 'medium', model: 'auto' }, recordingUi());
  assert.equal(used[0], 'gpt-oss-120b');
});

test('Auto: a model that errors out is replaced by the next best in the same turn', async () => {
  const { agent, used, outcomes } = await build(['deepseek-v4-flash']);
  const ui = recordingUi();
  await agent.send('Build a REST API service for invoices', { mode: 'auto', effort: 'medium', model: 'auto' }, ui);
  assert.deepEqual(used, ['deepseek-v4-flash', 'gpt-oss-120b']);
  assert.ok(ui.events.some((e) => /Auto: switching to gpt-oss-120b/.test(e)));
  assert.deepEqual(outcomes.map((o) => o[0]), ['deepseek-v4-flash', 'gpt-oss-120b']);
});

test('a named model is used as chosen: Auto does not interfere', async () => {
  const { agent, used, outcomes } = await build();
  await agent.send('Build a REST API service for invoices', { mode: 'auto', effort: 'medium', model: 'qwen3-coder-next' }, recordingUi());
  assert.deepEqual(used, ['qwen3-coder-next']);
  assert.deepEqual(outcomes, []);
});
