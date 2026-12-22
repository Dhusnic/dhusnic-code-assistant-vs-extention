import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { AutoRouter, AutoContext, classifyTask, chooseModel, isAutoModel, pickAutoModel, rankModels } from '../core/autoModel';
import { profileOf, priorOf, recordTurn, ModelStats } from '../core/modelProfiles';

const models = ['qwen3-coder-next', 'gpt-oss-120b', 'deepseek-v4-flash', 'nomic-embed-text', 'llava-vision'];
const ctx = (over: Partial<AutoContext> = {}): AutoContext => ({ available: models, base: 'qwen3-coder-next', ...over });

test('classifyTask: quick questions are fast, builds and hard bugs are strong, the rest standard', () => {
  assert.equal(classifyTask({ text: 'where is the login handler defined?' }).tier, 'fast');
  assert.equal(classifyTask({ text: 'Build a REST API service for invoices with tests' }).tier, 'strong');
  assert.equal(classifyTask({ text: 'debug the intermittent crash in the worker' }).tier, 'strong');
  assert.equal(classifyTask({ text: 'rename the variable foo to bar in utils.ts' }).tier, 'standard');
  assert.equal(classifyTask({ text: 'x'.repeat(900) }).tier, 'strong');
  assert.equal(classifyTask({ text: 'hi', effort: 'high' }).tier, 'strong');
  assert.equal(classifyTask({ text: 'anything', mode: 'plan' }).tier, 'strong');
});

test('measured models beat their names: deepseek-v4-flash is the most accurate despite "flash"', () => {
  assert.ok(priorOf('deepseek-v4-flash').quality > priorOf('gpt-oss-120b').quality);
  assert.ok(priorOf('gpt-oss-120b').quality > priorOf('qwen3-coder-next').quality);
  assert.ok(priorOf('some-unknown-70b').quality < priorOf('deepseek-v4-flash').quality);
  assert.equal(priorOf('some-unknown-70b').known, false);
});

test('pickAutoModel: strong = most accurate, standard and fast lean on speed, non-chat models never chosen', () => {
  assert.equal(pickAutoModel('strong', ctx()), 'deepseek-v4-flash');
  assert.equal(pickAutoModel('standard', ctx()), 'gpt-oss-120b');
  assert.equal(pickAutoModel('fast', ctx()), 'gpt-oss-120b');
  for (const t of ['fast', 'standard', 'strong'] as const) { assert.ok(!/embed|llava/.test(pickAutoModel(t, ctx()))); }
});

test('pickAutoModel: pins win when listed, a model that is down is skipped, one model is always chosen', () => {
  assert.equal(pickAutoModel('strong', ctx({ config: { strong: 'qwen3-coder-next' } })), 'qwen3-coder-next');
  assert.equal(pickAutoModel('strong', ctx({ config: { strong: 'missing' } })), 'deepseek-v4-flash');
  assert.equal(pickAutoModel('strong', ctx({ exclude: ['deepseek-v4-flash'] })), 'gpt-oss-120b');
  for (const t of ['fast', 'standard', 'strong'] as const) { assert.equal(pickAutoModel(t, { available: ['only-one'], base: 'only-one' }), 'only-one'); }
  assert.equal(pickAutoModel('fast', { available: [], base: 'b' }), 'b');
});

test('experience outweighs the prior: a model that keeps failing drops, one that keeps passing rises', () => {
  let stats: Record<string, ModelStats> = {};
  for (let i = 0; i < 20; i++) { stats = recordTurn(stats, 'deepseek-v4-flash', false, 60_000); }
  assert.ok(profileOf('deepseek-v4-flash', stats).quality < priorOf('deepseek-v4-flash').quality - 40);
  assert.equal(pickAutoModel('strong', ctx({ stats })), 'gpt-oss-120b');
  let up: Record<string, ModelStats> = {};
  for (let i = 0; i < 40; i++) { up = recordTurn(up, 'qwen3-coder-next', true, 20_000); }
  assert.ok(profileOf('qwen3-coder-next', up).quality > priorOf('qwen3-coder-next').quality + 5);
  assert.deepEqual(rankModels('strong', ctx()).slice(0, 1), ['deepseek-v4-flash']);
});

test('chooseModel explains itself; isAutoModel is case-insensitive', () => {
  const p = chooseModel({ text: 'create a new app from scratch' }, ctx());
  assert.equal(p.tier, 'strong'); assert.equal(p.model, 'deepseek-v4-flash'); assert.ok(p.reason);
  assert.ok(isAutoModel('Auto')); assert.ok(!isAutoModel('qwen'));
});

test('AutoRouter escalates a struggling turn up the tiers, then to the next-best model, and stops after MAX_SWITCHES', () => {
  const r = new AutoRouter({ text: 'where is main defined?' }, () => ctx({ available: ['qwen3-coder-next', 'gpt-oss-120b', 'deepseek-v4-flash'] }));
  assert.equal(r.start().tier, 'fast');
  assert.equal(r.model, 'gpt-oss-120b');
  const up = r.escalate();
  assert.equal(up?.model, 'deepseek-v4-flash'); assert.equal(up?.tier, 'strong');
  const next = r.escalate();
  assert.ok(next && next.model !== 'deepseek-v4-flash');
  r.escalate();
  assert.equal(r.escalate(), undefined);
});

test('AutoRouter with a single model has nowhere to escalate or fail over', () => {
  const r = new AutoRouter({ text: 'build an app' }, () => ({ available: ['only'], base: 'only' }));
  r.start();
  assert.equal(r.escalate(), undefined);
  assert.equal(r.failover('only'), undefined);
});

test('AutoRouter failover rules out the failed model for the rest of the turn', () => {
  const r = new AutoRouter({ text: 'build an app from scratch' }, () => ctx());
  assert.equal(r.start().model, 'deepseek-v4-flash');
  assert.equal(r.failover('deepseek-v4-flash')?.model, 'gpt-oss-120b');
  assert.equal(r.failover('gpt-oss-120b')?.model, 'qwen3-coder-next');
});

test('AutoRouter reviewer is a different, comparably accurate model, or none', () => {
  const r = new AutoRouter({ text: 'build an app from scratch' }, () => ctx());
  r.start();
  assert.equal(r.reviewer(), 'gpt-oss-120b');
  const weak = new AutoRouter({ text: 'build an app' }, () => ctx({ available: ['deepseek-v4-flash', 'tiny-1b'] }));
  weak.start();
  assert.equal(weak.reviewer(), undefined);
});
