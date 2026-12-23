// Tests for the next-prompt suggestion: what is sent, what is accepted back, when it is asked for, and the key rules of
// media/ux-suggest.js. No DOM, no network.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ChatMessage, LlmConfig } from '../core/llm';
import { PromptSuggester, SUGGESTION_MAX_CHARS, SUGGESTION_MAX_TOKENS, buildSuggestionMessages, cleanSuggestion, suggestNextPrompt } from '../core/promptSuggestion';
import { fakeLlm, text } from './helpers';

const ux = require('../../media/ux-suggest.js');
const cfg: LlmConfig = { baseUrl: 'http://x/v1', apiKey: 'k', model: 'm', temperature: 0.7, allowSelfSigned: false };

const history: ChatMessage[] = [
  { role: 'user', content: 'add a parser\n<file>SECRET FILE BODY</file>', display: 'add a parser', at: 1 },
  { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'write_file', arguments: '{"content":"ARGS"}' } }] },
  { role: 'tool', tool_call_id: 'c', content: 'TOOL OUTPUT' },
  { role: 'user', content: 'AUTOMATIC NUDGE', display: 'Checks failed' },
  { role: 'assistant', content: 'Added the parser. Want me to run its tests?' },
];

test('the request holds what was typed, the replies and tool names, not files, tool output or automatic messages', () => {
  const sent = buildSuggestionMessages(history)!;
  assert.equal(sent.length, 2);
  const body = sent[1].content!;
  assert.match(body, /Developer: add a parser/);
  assert.match(body, /assistant used: write_file/);
  assert.match(body, /run its tests\?/);
  assert.doesNotMatch(body, /SECRET FILE BODY|TOOL OUTPUT|ARGS|AUTOMATIC NUDGE/);
});

test('nothing to go on: no typed message, or no reply to it yet', () => {
  assert.equal(buildSuggestionMessages([]), undefined);
  assert.equal(buildSuggestionMessages([{ role: 'user', content: 'hi', at: 1 }]), undefined);
});

test('a long conversation is cut to the last exchanges and keeps the end of a long reply', () => {
  const long: ChatMessage[] = [];
  for (let i = 0; i < 10; i++) { long.push({ role: 'user', content: `request ${i}`, at: i + 1 }, { role: 'assistant', content: `${'x'.repeat(9000)} END${i}` }); }
  const body = buildSuggestionMessages(long)![1].content!;
  assert.doesNotMatch(body, /request 6\b/);
  assert.match(body, /request 9/);
  assert.match(body, /END9/);
  assert.ok(body.length < 8000);
});

test('cleanSuggestion keeps one line in the developer\'s voice', () => {
  assert.equal(cleanSuggestion('run the parser tests'), 'run the parser tests');
  assert.equal(cleanSuggestion('"commit these changes"\n'), 'commit these changes');
  assert.equal(cleanSuggestion('Developer: yes, run them'), 'yes, run them');
  assert.equal(cleanSuggestion('<think>hmm\nmaybe</think>\nrun the tests'), 'run the tests');
  assert.equal(cleanSuggestion('reasoning…</think>run the tests'), 'run the tests');
});

test('cleanSuggestion drops anything else', () => {
  for (const bad of ['', 'NONE', 'none.', 'one\ntwo', '<think>cut off while', 'I can run the tests for you', 'Would you like me to commit?', 'Let me check that', 'Sure, here you go', 'x'.repeat(SUGGESTION_MAX_CHARS + 1)]) {
    assert.equal(cleanSuggestion(bad), '', bad);
  }
});

test('suggestNextPrompt: a small, low-temperature call with no tools', async () => {
  let seen: LlmConfig | undefined;
  const llm = fakeLlm([text('run the tests')]);
  const out = await suggestNextPrompt((c, m, tools, ...rest) => { seen = c; assert.equal(tools.length, 0); return llm.fn(c, m, tools, ...rest); }, cfg, history, new AbortController().signal);
  assert.equal(out, 'run the tests');
  assert.equal(seen!.maxTokens, SUGGESTION_MAX_TOKENS);
  assert.equal(seen!.temperature, 0.2);
  assert.equal(await suggestNextPrompt(llm.fn, cfg, [], new AbortController().signal), '');
  assert.equal(llm.calls.length, 1, 'an empty conversation asks nothing');
});

const tick = () => new Promise((r) => setTimeout(r, 20));
function harness(generate: (signal: AbortSignal) => Promise<string>) {
  const log: string[] = [];
  const errors: unknown[] = [];
  const s: PromptSuggester = new PromptSuggester({ generate, show: () => log.push(`show:${s.current}`), clear: () => log.push('clear'), onError: (e) => errors.push(e), delayMs: 0 });
  return { s, log, errors };
}

test('PromptSuggester: shows after a turn and clears when something else happens', async () => {
  const h = harness(async () => 'run the tests');
  h.s.turnEnded(true);
  await tick();
  assert.equal(h.s.current, 'run the tests');
  h.s.reset();
  assert.equal(h.s.current, '');
  assert.deepEqual(h.log, ['show:run the tests', 'clear']);
});

test('PromptSuggester: a late answer is dropped and its request cancelled', async () => {
  let signal: AbortSignal | undefined;
  let answer!: (t: string) => void;
  const h = harness((s) => { signal = s; return new Promise<string>((r) => { answer = r; }); });
  h.s.turnEnded(true);
  await tick();
  h.s.reset();   // the user sent another message
  answer('stale');
  await tick();
  assert.equal(signal!.aborted, true);
  assert.equal(h.s.current, '');
  assert.deepEqual(h.log, []);
});

test('PromptSuggester: a hidden tab asks only once it is looked at', async () => {
  let calls = 0;
  const h = harness(async () => { calls++; return 'go'; });
  h.s.turnEnded(false);
  await tick();
  assert.equal(calls, 0);
  h.s.becameVisible();
  h.s.becameVisible();
  await tick();
  h.s.becameVisible();
  await tick();
  assert.equal(calls, 1);
});

test('PromptSuggester: a failed request is only reported', async () => {
  const h = harness(async () => { throw new Error('gateway down'); });
  h.s.turnEnded(true);
  await tick();
  assert.equal(h.errors.length, 1);
  assert.deepEqual(h.log, []);
});

test('ux-suggest: visible only over an empty, idle, shown composer', () => {
  const base = { text: 'run the tests', value: '', busy: false, attached: false, hidden: false };
  assert.equal(ux.visible(base), true);
  for (const off of [{ text: '' }, { value: 'a' }, { busy: true }, { attached: true }, { hidden: true }]) { assert.equal(ux.visible({ ...base, ...off }), false); }
});

test('ux-suggest: Tab and → accept, Esc dismisses; Enter and Shift+Tab are not taken', () => {
  assert.equal(ux.keyAction({ key: 'Tab' }), 'accept');
  assert.equal(ux.keyAction({ key: 'ArrowRight' }), 'accept');
  assert.equal(ux.keyAction({ key: 'Escape' }), 'dismiss');
  assert.equal(ux.keyAction({ key: 'Enter' }), '');
  assert.equal(ux.keyAction({ key: 'Tab', shiftKey: true }), '');
});
