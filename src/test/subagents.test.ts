import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs/promises';
import * as path from 'path';
import { Agent, AGENT_TOOL, CLAIM_TOOL, DELEGATION_TOOLS, LIST_AGENTS_TOOL, MERGE_TOOL, NOTES_TOOL, PROGRESS_TOOL, REPORT_TOOL, SEND_TOOL, STOP_AGENT_TOOL, WAIT_TOOL } from '../core/agent';
import { AgentType, BUILTIN_AGENT_TYPES, toolsForType } from '../core/agentTypes';
import { createFsTools } from '../core/fstools';
import { ChatMessage, LlmFn, StreamResult } from '../core/llm';
import { SessionManager, UiEvent } from '../core/runtime';
import { SessionStore2 } from '../core/store';
import { tmpDir } from './helpers';

/**
 * Wires SessionManager exactly like the extension host: main agents get the `agent` and `send_message` tools backed
 * by the runtime; sub-agents get their type's tools and prompt, and cannot delegate further.
 */
type Brain = (who: { role: 'main' | 'sub'; type?: string }, msgs: ChatMessage[], tools: string[]) => StreamResult | Promise<StreamResult>;
const text = (content: string): StreamResult => ({ content, toolCalls: [] });
const call = (name: string, args: object, id: string): StreamResult => ({ content: '', toolCalls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const calls = (...cs: Array<[string, object, string]>): StreamResult => ({ content: '', toolCalls: cs.map(([name, args, id]) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lastUser = (m: ChatMessage[]) => String([...m].reverse().find((x) => x.role === 'user')?.content ?? '');
const toolMsgs = (m: ChatMessage[]) => m.filter((x) => x.role === 'tool').map((x) => String(x.content));
const lastIsTool = (m: ChatMessage[]) => m[m.length - 1]?.role === 'tool';

async function harness(brain: Brain, opts: { max?: number; storeDir?: string; types?: AgentType[]; mode?: 'ask' | 'auto'; team?: boolean; limits?: { tokens: number; minutes: number }; merge?: (sid: string, aid: string) => Promise<{ ok: boolean; text: string }>; worktree?: boolean } = {}) {
  const root = await tmpDir('sa-root-');
  const store = new SessionStore2(opts.storeDir ?? await tmpDir('sa-store-'));
  const types = opts.types ?? BUILTIN_AGENT_TYPES;
  const seenTools: Record<string, string[]> = {};
  const events: Array<[string, UiEvent]> = [];
  let n = 0;
  const mgr: SessionManager = new SessionManager({
    store, agentTypes: () => types, maxConcurrent: () => opts.max ?? 4, newSessionId: () => `s${++n}`, saveThrottleMs: 10,
    defaults: () => ({ mode: opts.mode ?? 'auto', effort: 'medium', model: 'm' }),
    onEvent: (_s, a, e) => events.push([a, e]),
    ...(opts.limits ? { agentLimits: () => opts.limits! } : {}),
    ...(opts.merge ? { mergeWorktree: opts.merge } : {}),
    ...(opts.worktree ? { prepareWorktree: async (_s: string, aid: string) => ({ path: root, branch: `agent/${aid}`, base: 'main' }) } : {}),
    createAgent: (sid, aid, spec) => {
      const sub = spec?.role === 'sub' ? spec.type : undefined;
      const llm: LlmFn = async (_c, msgs, tools, onToken, signal) => {
        seenTools[aid] = tools.map((t) => t.function.name);
        const r = await brain(sub ? { role: 'sub', type: sub.name } : { role: 'main' }, msgs, seenTools[aid]);
        if (signal.aborted) { throw new Error('Cancelled'); }
        if (r.content) { onToken(r.content); }
        return r;
      };
      return new Agent({
        root, llm, getConfig: () => ({ baseUrl: '', apiKey: '', model: 'm', temperature: 0, allowSelfSigned: true }),
        tools: () => (sub ? toolsForType(createFsTools(), sub, DELEGATION_TOOLS) : createFsTools()),
        subagent: !!sub, extraSystem: sub?.prompt, agentTypes: () => types,
        spawn: sub ? undefined : (req) => mgr.spawn(sid, aid, req),
        fileGuard: mgr.fileGuardFor(sid, aid),
        // Sub-agents work with their peers only in the tests that ask for it (the host's teamwork setting).
        sendToAgent: sub && !opts.team ? undefined : (to, m) => mgr.message(sid, to, m, sub ? aid : undefined),
        agentControl: sub && !opts.team ? undefined : mgr.controlFor(sid, sub ? aid : undefined),
      });
    },
  });
  return { mgr, store, root, seenTools, events };
}

const subs = (h: Awaited<ReturnType<typeof harness>>, sid: string) => h.mgr.snapshot().find((s) => s.id === sid)!.agents.filter((a) => a.role === 'sub');

test('foreground agent: runs in its own empty context, its report is the tool result, and it is tracked', async () => {
  let subSaw: ChatMessage[] = [];
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { subSaw = msgs; return text('REPORT: config lives in settings.py:12'); }
    return lastIsTool(msgs) ? text(`Summary: ${toolMsgs(msgs)[0].split('\n')[0]}`) : call(AGENT_TOOL, { description: 'Find config', prompt: 'Where is the config loaded?', subagent_type: 'explore' }, 'T1');
  });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'secret main context');
  assert.deepEqual(subSaw.filter((m) => m.role !== 'system').map((m) => m.content), ['Where is the config loaded?'], 'fresh context: only its task');
  assert.match(String(subSaw[0].content), /SUB-AGENT/);
  assert.match(String(subSaw[0].content), /fast codebase explorer/, 'type prompt applied');
  const main = h.mgr.agent(s.id, 'a1');
  assert.match(String(main.agent.history.at(-1)!.content), /Summary: REPORT: config lives in settings\.py:12/);
  const [sub] = subs(h, s.id);
  assert.deepEqual([sub.type, sub.description, sub.outcome, sub.parentId, sub.background], ['explore', 'Find config', 'completed', 'a1', false]);
  assert.ok(main.log.some((e) => e.type === 'agentLink' && e.toolId === 'T1' && e.agentId === sub.id), 'tool card links to the agent');
});

test('types control tools: explore/plan are read-only, general-purpose can edit, nobody can delegate further', async () => {
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { return text('done'); }
    return lastIsTool(msgs) ? text('ok') : calls([AGENT_TOOL, { description: 'e', prompt: 'p', subagent_type: 'explore' }, 'x1'], [AGENT_TOOL, { description: 'g', prompt: 'p' }, 'x2']);
  });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  const [e, g] = subs(h, s.id);
  assert.ok(h.seenTools.a1.includes(AGENT_TOOL) && h.seenTools.a1.includes(SEND_TOOL));
  assert.ok(!h.seenTools[e.id].includes('write_file') && h.seenTools[e.id].includes('grep'));
  assert.ok(h.seenTools[g.id].includes('write_file') && h.seenTools[g.id].includes('run_command'));
  for (const id of [e.id, g.id]) { assert.ok(!h.seenTools[id].includes(AGENT_TOOL) && !h.seenTools[id].includes(SEND_TOOL), 'no nesting'); }
});

test('several agents launched in one turn run in parallel', async () => {
  let active = 0, peak = 0;
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { active++; peak = Math.max(peak, active); await sleep(60); active--; return text(`r:${lastUser(msgs)}`); }
    return lastIsTool(msgs) ? text(toolMsgs(msgs).map((t) => t.split('\n')[0]).join('|')) : calls([AGENT_TOOL, { description: 'a', prompt: 'A' }, 'p1'], [AGENT_TOOL, { description: 'b', prompt: 'B' }, 'p2'], [AGENT_TOOL, { description: 'c', prompt: 'C' }, 'p3']);
  });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'fan out');
  assert.equal(peak, 3);
  assert.equal(h.mgr.agent(s.id, 'a1').agent.history.at(-1)!.content, 'r:A|r:B|r:C', 'results in call order');
});

test('background agent: returns at once, the main turn ends, then a notification starts a new main turn with the result', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { await gate; return text('BG RESULT 42'); }
    const u = lastUser(msgs);
    if (u.includes('<agent-notification>')) { return text(`Got it: ${/BG RESULT \d+/.exec(u)![0]}`); }
    return lastIsTool(msgs) ? text('Started it; I will report back.') : call(AGENT_TOOL, { description: 'Long scan', prompt: 'scan everything', run_in_background: true }, 'B1');
  });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'do a long scan');
  const main = h.mgr.agent(s.id, 'a1');
  assert.match(toolMsgs(main.agent.history)[0], /Launched general-purpose agent "Long scan" \(id a2\) in the background/);
  assert.equal(main.status, 'idle', 'main is free while the agent works');
  assert.equal(subs(h, s.id)[0].status, 'running');
  release();
  for (let i = 0; i < 300 && main.agent.turnCount < 2; i++) { await sleep(10); }
  await main.run;
  assert.equal(main.agent.turnCount, 2, 'notification became a new turn');
  assert.match(String(main.agent.history.at(-1)!.content), /Got it: BG RESULT 42/);
  const note = main.log.find((e) => e.type === 'userMsg' && e.notification);
  assert.deepEqual(note!.notification, [{ id: 'a2', description: 'Long scan', outcome: 'completed' }]);
  assert.match(note!.text, /^🔔 Agent “Long scan” completed/);
});

test('notifications that arrive while main is busy are queued and delivered when its turn ends', async () => {
  let mainGate!: () => void;
  const mainBusy = new Promise<void>((r) => { mainGate = r; });
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { return text('quick result'); }
    const u = lastUser(msgs);
    if (u.includes('<agent-notification>')) { return text('handled notification'); }
    if (!lastIsTool(msgs)) { return call(AGENT_TOOL, { description: 'Quick', prompt: 'q', run_in_background: true }, 'Q1'); }
    await mainBusy;
    return text('first turn done');
  });
  const s = h.mgr.newSession();
  const first = h.mgr.send(s.id, 'a1', 'go');
  const main = h.mgr.agent(s.id, 'a1');
  for (let i = 0; i < 200 && main.inbox.length === 0; i++) { await sleep(10); }
  assert.equal(main.inbox.length, 1, 'held while main is working');
  assert.equal(main.status, 'running', 'main was still busy when the notification arrived');
  assert.equal(main.agent.turnCount, 1);
  mainGate();
  await first;
  for (let i = 0; i < 300 && main.agent.history.at(-1)!.content !== 'handled notification'; i++) { await sleep(10); }
  assert.equal(main.agent.history.at(-1)!.content, 'handled notification');
  assert.equal(main.inbox.length, 0);
});

test('send_message continues an agent with its context; the reply is delivered as a notification', async () => {
  const subPrompts: string[][] = [];
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { subPrompts.push(msgs.filter((m) => m.role === 'user').map((m) => String(m.content))); return text(`sub turn ${subPrompts.length}`); }
    const u = lastUser(msgs);
    if (u.includes('<agent-notification>')) { return text('noted'); }
    if (u === 'start') { return lastIsTool(msgs) ? text('ok') : call(AGENT_TOOL, { description: 'Helper', prompt: 'first task' }, 'S1'); }
    return lastIsTool(msgs) ? text('sent') : call(SEND_TOOL, { to: 'a2', message: 'now do the second part' }, 'M1');
  });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'start');
  await h.mgr.send(s.id, 'a1', 'follow up with the helper');
  const main = h.mgr.agent(s.id, 'a1');
  assert.match(toolMsgs(main.agent.history).at(-1)!, /Message sent to agent a2/);
  for (let i = 0; i < 300 && main.agent.history.at(-1)!.content !== 'noted'; i++) { await sleep(10); }
  assert.deepEqual(subPrompts[1], ['first task', 'now do the second part'], 'the agent kept its context');
  assert.equal(main.agent.history.at(-1)!.content, 'noted');
  assert.match(await h.mgr.message(s.id, 'zz', 'x').then((r) => r.text), /no sub-agent "zz"/);
  assert.match(await h.mgr.message(s.id, 'a1', 'x').then((r) => r.text), /no sub-agent "a1"/, 'the main agent is not a message target');
});

test('unknown type and nested delegation attempts are reported, never crash', async () => {
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { return lastIsTool(msgs) ? text('could not nest') : call(AGENT_TOOL, { description: 'nested', prompt: 'x' }, 'N1'); }
    if (lastIsTool(msgs)) { return text('done'); }
    return lastUser(msgs) === 'bad type' ? call(AGENT_TOOL, { description: 'x', prompt: 'x', subagent_type: 'wizard' }, 'U1') : call(AGENT_TOOL, { description: 'outer', prompt: 'x' }, 'O1');
  });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'bad type');
  assert.match(toolMsgs(h.mgr.agent(s.id, 'a1').agent.history)[0], /unknown agent type "wizard"\. Available types: general-purpose, explore, plan, researcher, tester, fork/);
  await h.mgr.send(s.id, 'a1', 'nest');
  const outer = subs(h, s.id)[0];
  assert.match(toolMsgs(h.mgr.agent(s.id, outer.id).agent.history)[0], /sub-agents cannot start further sub-agents/);
});

test('fork type inherits the conversation up to (not including) the call that launched it', async () => {
  let forkSaw: string[] = [];
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { forkSaw = msgs.filter((m) => m.role !== 'system').map((m) => `${m.role}:${m.content ?? ''}`); return text('fork done'); }
    if (lastUser(msgs) === 'earlier question') { return text('earlier answer'); }
    return lastIsTool(msgs) ? text('ok') : call(AGENT_TOOL, { description: 'side quest', prompt: 'try the alternative', subagent_type: 'fork' }, 'F1');
  });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'earlier question');
  await h.mgr.send(s.id, 'a1', 'now fork');
  assert.deepEqual(forkSaw, ['user:earlier question', 'assistant:earlier answer', 'user:now fork', 'user:try the alternative']);
});

test('stopping the main conversation stops its foreground agents; background agents keep running', async () => {
  let bgGate!: () => void;
  const bgWait = new Promise<void>((r) => { bgGate = r; });
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') {
      if (lastUser(msgs) === 'bg') { await bgWait; return text('bg finished'); }
      await sleep(5000); return text('never');
    }
    if (lastUser(msgs).includes('<agent-notification>')) { return text('saw bg'); }
    return lastIsTool(msgs) ? text('x') : calls([AGENT_TOOL, { description: 'bg', prompt: 'bg', run_in_background: true }, 'K1'], [AGENT_TOOL, { description: 'fg', prompt: 'fg' }, 'K2']);
  });
  const s = h.mgr.newSession();
  const run = h.mgr.send(s.id, 'a1', 'go');
  for (let i = 0; i < 300 && subs(h, s.id).filter((a) => a.status === 'running').length < 2; i++) { await sleep(10); }
  h.mgr.stop(s.id, 'a1');
  await run;
  const [bg, fg] = subs(h, s.id);
  assert.equal(fg.outcome, 'cancelled');
  assert.equal(bg.status, 'running', 'background work survives a stop of the main turn');
  bgGate();
  const main = h.mgr.agent(s.id, 'a1');
  for (let i = 0; i < 300 && main.agent.history.at(-1)!.content !== 'saw bg'; i++) { await sleep(10); }
  assert.equal(main.agent.history.at(-1)!.content, 'saw bg');
});

test('a foreground agent never deadlocks on the concurrency limit (limit 1)', async () => {
  const h = await harness(async (who, msgs) => (who.role === 'sub' ? text('sub ok') : lastIsTool(msgs) ? text('main ok') : call(AGENT_TOOL, { description: 'd', prompt: 'p' }, 'L1')), { max: 1 });
  const s = h.mgr.newSession();
  await Promise.race([h.mgr.send(s.id, 'a1', 'go'), sleep(3000).then(() => { throw new Error('deadlock'); })]);
  assert.equal(h.mgr.agent(s.id, 'a1').agent.history.at(-1)!.content, 'main ok');
});

test('sub-agent approvals follow the session mode and are answered on the sub-agent', async () => {
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { return lastIsTool(msgs) ? text('wrote it') : call('write_file', { path: 'from-sub.txt', content: 'hi' }, 'W1'); }
    // A finished background agent notifies main; main must not start another writer in reply (that would loop forever).
    return lastIsTool(msgs) || lastUser(msgs).includes('<agent-notification>') ? text('ok') : call(AGENT_TOOL, { description: 'writer', prompt: 'write a file', run_in_background: true }, 'A1');
  }, { mode: 'ask' });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  const sub = h.mgr.agent(s.id, 'a2');
  for (let i = 0; i < 300 && sub.status !== 'waiting'; i++) { await sleep(10); }
  assert.equal(sub.status, 'waiting');
  assert.match(subs(h, s.id)[0].activity, /Waiting for approval: Write from-sub\.txt/);
  h.mgr.resolveApproval(s.id, 'a2', 'W1', true);
  await sub.run;
  assert.equal(await fs.readFile(path.join(h.root, 'from-sub.txt'), 'utf8'), 'hi');
});

test('spawnFromUser: a user-started agent runs in the background and reports to the main conversation', async () => {
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { return text('found 3 TODOs'); }
    return text(lastUser(msgs).includes('<agent-notification>') ? 'The explore agent found 3 TODOs.' : 'hi');
  });
  const s = h.mgr.newSession();
  const r = await h.mgr.spawnFromUser(s.id, 'explore', 'List the TODO comments in src');
  assert.equal(r.ok, true);
  const main = h.mgr.agent(s.id, 'a1');
  assert.ok(main.log.some((e) => e.type === 'info' && e.agentId === r.agentId), 'a "started" note with a link');
  for (let i = 0; i < 300 && main.agent.turnCount < 1; i++) { await sleep(10); }
  await main.run;
  assert.equal(main.agent.history.at(-1)!.content, 'The explore agent found 3 TODOs.');
});

test('the agent hierarchy is saved and restored; old multi-agent sessions load as main + sub-agents', async () => {
  const storeDir = await tmpDir('sa-persist-');
  const h = await harness(async (who, msgs) => (who.role === 'sub' ? text('plan: 1. do x') : lastIsTool(msgs) ? text('planned') : call(AGENT_TOOL, { description: 'Make a plan', prompt: 'plan it', subagent_type: 'plan' }, 'P1')), { storeDir });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'plan please');
  await h.mgr.shutdown();

  const h2 = await harness(async () => text('x'), { storeDir });
  const re = (await h2.mgr.open(s.id))!;
  const sub = re.agents.get('a2')!;
  assert.deepEqual([re.main().id, sub.role, sub.type, sub.description, sub.outcome, sub.result, sub.parentId], ['a1', 'sub', 'plan', 'Make a plan', 'completed', 'plan: 1. do x', 'a1']);
  assert.ok(re.main().log.some((e) => e.type === 'toolStart' && e.name === 'agent'));

  // a v2 session from the "parallel conversations" era: second agent has no role
  const legacy = new SessionStore2(storeDir);
  const rec = (id: string, name: string) => ({ v: 2, id, sessionId: 'old', name, createdAt: 1, updatedAt: 2, status: 'idle' as const, model: 'm', mode: 'ask', effort: 'medium', history: [{ role: 'user' as const, content: `hi from ${name}` }, { role: 'assistant' as const, content: 'yo' }], turnStarts: [0] });
  await legacy.saveAgent(rec('a1', 'Agent 1')); await legacy.saveAgent(rec('a2', 'Agent 2'));
  await legacy.saveMeta({ v: 2, id: 'old', title: 'old', createdAt: 1, updatedAt: 2, agents: [] });
  const old = (await h2.mgr.open('old'))!;
  assert.equal(old.main().id, 'a1');
  assert.deepEqual([old.agents.get('a2')!.role, old.agents.get('a2')!.type, old.agents.get('a2')!.description], ['sub', 'general-purpose', 'Agent 2']);
});

test('control tools: list_agents, agent_report and stop_agent steer a running background agent; sub-agents never get them', async () => {
  const gate = new Promise<void>(() => undefined);   // the agent works until it is stopped
  const seen: string[] = [];
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { await gate; return text('never'); }
    const u = lastUser(msgs);
    if (u.includes('<agent-notification>')) { seen.push(`note:${/<status>(\w+)/.exec(u)?.[1]}`); return text('noted'); }
    if (u === 'launch') { return lastIsTool(msgs) ? text('launched') : call(AGENT_TOOL, { description: 'Long scan', prompt: 'scan', run_in_background: true }, 'L1'); }
    if (u === 'steer') {
      const done = toolMsgs(msgs).length - 1;   // the launch result is already in history
      if (done === 0) { return calls([LIST_AGENTS_TOOL, {}, 'C1'], [REPORT_TOOL, { agent_id: 'a2' }, 'C2'], [REPORT_TOOL, { agent_id: 'zz' }, 'C3']); }
      if (done === 3) { return call(STOP_AGENT_TOOL, { agent_id: 'a2' }, 'C4'); }
      if (done === 4) { return call(REPORT_TOOL, { agent_id: 'a2' }, 'C5'); }
      return text('steered');
    }
    return text('ok');
  });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'launch');
  const main = h.mgr.agent(s.id, 'a1');
  await h.mgr.send(s.id, 'a1', 'steer');
  const out = toolMsgs(main.agent.history).slice(1);   // after the launch result
  assert.match(out[0], /^a2 \[general-purpose\] "Long scan" - (running|waiting|queued).*background/);
  assert.match(out[1], /Agent a2 \("Long scan"\) is still (running|waiting|queued)/);
  assert.match(out[2], /no sub-agent "zz".*Known agents: a2/);
  assert.match(out[3], /Stopped agent a2/);
  for (let i = 0; i < 300 && h.mgr.agent(s.id, 'a2').busy; i++) { await sleep(10); }
  assert.equal(h.mgr.agent(s.id, 'a2').cancelled, true);
  assert.match(out[3], /send_message can continue it/);
  for (const id of ['a2']) { for (const t of [LIST_AGENTS_TOOL, REPORT_TOOL, STOP_AGENT_TOOL]) { assert.ok(!(h.seenTools[id] ?? []).includes(t), `${t} is not offered to a sub-agent`); } }
  assert.ok(h.seenTools.a1.includes(LIST_AGENTS_TOOL) && h.seenTools.a1.includes(REPORT_TOOL) && h.seenTools.a1.includes(STOP_AGENT_TOOL));
});

test('control tools: report of a finished agent repeats its report; stop on a finished agent is a no-op; none -> says so', async () => {
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { return text('FINAL REPORT 7'); }
    const u = lastUser(msgs);
    if (u === 'list') { return lastIsTool(msgs) ? text('x') : call(LIST_AGENTS_TOOL, {}, 'N1'); }
    if (u === 'run') { return lastIsTool(msgs) ? text('x') : call(AGENT_TOOL, { description: 'quick', prompt: 'q' }, 'N2'); }
    if (u === 'again') {
      const n = toolMsgs(msgs).length - 2;   // the list and run results are already in history
      return n === 0 ? call(REPORT_TOOL, { agent_id: 'a2' }, 'N3') : n === 1 ? call(STOP_AGENT_TOOL, { agent_id: 'a2' }, 'N4') : text('x');
    }
    return text('ok');
  });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'list');
  assert.equal(toolMsgs(h.mgr.agent(s.id, 'a1').agent.history)[0], 'No sub-agents in this conversation.');
  await h.mgr.send(s.id, 'a1', 'run');
  await h.mgr.send(s.id, 'a1', 'again');
  const out = toolMsgs(h.mgr.agent(s.id, 'a1').agent.history);
  assert.match(out[2], /FINAL REPORT 7/);
  assert.match(out[3], /not running \(completed\); nothing to stop/);
});

/* ---------------------------------------------- agents working with each other */

const said = (rt: { agent: { history: ChatMessage[] } }): string => rt.agent.history.filter((m) => m.role === 'assistant').map((m) => String(m.content ?? '')).join('\n');
const toolsSinceUser = (m: ChatMessage[]): string[] => { const i = m.map((x) => x.role).lastIndexOf('user'); return toolMsgs(m.slice(i + 1)); };
const waitFor = async (cond: () => boolean) => { for (let i = 0; i < 400 && !cond(); i++) { await sleep(10); } };

test('team: a sub-agent waits for a peer by task name and gets its report; tools offered are the team set only', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const h = await harness(async (who, msgs) => {
    const u = lastUser(msgs);
    if (who.role === 'sub') {
      if (u === 'write the schema') { await gate; return text('SCHEMA READY: users(id,name)'); }
      // the consumer
      await sleep(40);
      return lastIsTool(msgs) ? text(`consumer used: ${toolMsgs(msgs)[0]}`) : call(WAIT_TOOL, { agent_ids: ['Schema'] }, 'W1');
    }
    if (u.includes('<agent-notification>')) { return text('noted'); }
    return lastIsTool(msgs) ? text('launched both') : calls([AGENT_TOOL, { description: 'Schema', prompt: 'write the schema', run_in_background: true }, 'S1'], [AGENT_TOOL, { description: 'Consumer', prompt: 'build the API after the schema', run_in_background: true }, 'S2']);
  }, { team: true });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'build it');
  await waitFor(() => /waiting for a2/i.test(h.mgr.agent(s.id, 'a3').activity));
  assert.match(h.mgr.agent(s.id, 'a3').activity, /Waiting for a2/);
  release();
  await waitFor(() => !h.mgr.agent(s.id, 'a3').busy && !!h.mgr.agent(s.id, 'a3').result);
  assert.match(h.mgr.agent(s.id, 'a3').result!, /consumer used: .*SCHEMA READY: users\(id,name\)/s);
  assert.deepEqual(h.seenTools.a3.filter((t) => DELEGATION_TOOLS.includes(t)).sort(), [CLAIM_TOOL, LIST_AGENTS_TOOL, NOTES_TOOL, PROGRESS_TOOL, REPORT_TOOL, SEND_TOOL, WAIT_TOOL].sort(), 'peers see the team tools, not agent/stop_agent');
});

test('team: a waiting agent gives its concurrency slot up, so the agent it waits for can run (limit 1)', async () => {
  const h = await harness(async (who, msgs) => {
    const u = lastUser(msgs);
    if (who.role === 'sub') {
      if (u === 'do the work') { return text('WORK DONE'); }
      await sleep(40);
      return lastIsTool(msgs) ? text(`got ${toolMsgs(msgs)[0].includes('WORK DONE')}`) : call(WAIT_TOOL, { agent_ids: ['Worker'], timeout_seconds: 20 }, 'W1');
    }
    if (u.includes('<agent-notification>')) { return text('noted'); }
    return lastIsTool(msgs) ? text('ok') : calls([AGENT_TOOL, { description: 'Waiter', prompt: 'wait for the worker', run_in_background: true }, 'A1'], [AGENT_TOOL, { description: 'Worker', prompt: 'do the work', run_in_background: true }, 'A2']);
  }, { team: true, max: 1 });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  await waitFor(() => !!h.mgr.agent(s.id, 'a2').result && !!h.mgr.agent(s.id, 'a3').result);
  assert.equal(h.mgr.agent(s.id, 'a2').result, 'got true');
  assert.equal(h.mgr.agent(s.id, 'a3').result, 'WORK DONE');
  assert.equal(h.mgr.running, 0, 'every slot is returned');
});

test('team: a wait that could never end is refused (self, parent, a circle, an unknown agent)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const out: Record<string, string> = {};
  const h = await harness(async (who, msgs) => {
    const u = lastUser(msgs);
    if (who.role !== 'sub') { return u.includes('<agent-notification>') ? text('noted') : lastIsTool(msgs) ? text('ok') : calls([AGENT_TOOL, { description: 'One', prompt: 'one', run_in_background: true }, 'A1'], [AGENT_TOOL, { description: 'Two', prompt: 'two', run_in_background: true }, 'A2']); }
    await sleep(40);
    const n = toolMsgs(msgs).length;
    if (u === 'one') {
      if (n === 0) { return calls([WAIT_TOOL, { agent_ids: ['a2'] }, 'X1'], [WAIT_TOOL, { agent_ids: ['main'] }, 'X2'], [WAIT_TOOL, { agent_ids: ['nobody'] }, 'X3'], [WAIT_TOOL, { agent_ids: ['Two'], timeout_seconds: 20 }, 'X4']); }
      return text('one done');
    }
    // "two" waits for One, which waits for Two: the second wait would close a circle
    if (n === 0) { await sleep(120); return call(WAIT_TOOL, { agent_ids: ['One'], timeout_seconds: 20 }, 'Y1'); }
    out.circle = toolMsgs(msgs)[0];
    release();
    return text('two done');
  }, { team: true });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  await waitFor(() => !!h.mgr.agent(s.id, 'a2').result && !!h.mgr.agent(s.id, 'a3').result);
  const one = h.mgr.agent(s.id, 'a2').agent.history.filter((m) => m.role === 'tool').map((m) => String(m.content));
  assert.match(one[0], /cannot wait for yourself/);
  assert.match(one[1], /no sub-agent "main"/);
  assert.match(one[2], /no sub-agent "nobody"/);
  assert.match(out.circle, /waiting for you, so waiting for it would never end/);
  void gate;
});

test('team: a message to a busy peer is delivered at its next step as an agent message (not as the user)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let peerSaw = '';
  const h = await harness(async (who, msgs) => {
    const u = lastUser(msgs);
    if (who.role === 'sub') {
      if (String(msgs.find((m) => m.role === 'user')?.content) === 'consume') {
        if (!toolMsgs(msgs).length) { await gate; return call(LIST_AGENTS_TOOL, {}, 'L1'); }
        peerSaw = msgs.filter((m) => m.role === 'user').map((m) => String(m.content)).join('\n');
        return text('consumer done');
      }
      return lastIsTool(msgs) ? text('producer done') : call(SEND_TOOL, { to: 'Consumer', message: 'use column user_id, not id' }, 'M1');
    }
    if (u.includes('<agent-notification>')) { return text('noted'); }
    return lastIsTool(msgs) ? text('ok') : calls([AGENT_TOOL, { description: 'Consumer', prompt: 'consume', run_in_background: true }, 'A1'], [AGENT_TOOL, { description: 'Producer', prompt: 'produce', run_in_background: true }, 'A2']);
  }, { team: true });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  await waitFor(() => h.mgr.agent(s.id, 'a3').agent.history.some((m) => m.role === 'tool' && /queued for agent a2/.test(String(m.content))));
  assert.equal(h.mgr.agent(s.id, 'a2').userQueue.length, 1, 'queued for the busy peer');
  release();
  await waitFor(() => h.mgr.agent(s.id, 'a2').result === 'consumer done');
  assert.match(peerSaw, /<agent-message from="a3" name="Producer">\s*use column user_id, not id/);
  assert.ok(!/The user sent/.test(peerSaw), 'not framed as a user message');
});

test('team: a sub-agent can message its parent (an idle main agent starts a turn on it)', async () => {
  let mainSaw = '';
  const h = await harness(async (who, msgs) => {
    const u = lastUser(msgs);
    if (who.role === 'sub') { return lastIsTool(msgs) ? text('sub done') : call(SEND_TOOL, { to: 'parent', message: 'need the API key name' }, 'P1'); }
    if (u.includes('<agent-message')) { mainSaw = u; return text('answered'); }
    if (u.includes('<agent-notification>')) { return text('noted'); }
    return lastIsTool(msgs) ? text('ok') : call(AGENT_TOOL, { description: 'Helper', prompt: 'help', run_in_background: true }, 'A1');
  }, { team: true });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  await waitFor(() => !!mainSaw);
  assert.match(mainSaw, /from="a2" name="Helper"[\s\S]*need the API key name/);
});

test('team: a parent that waits for a background agent gets its report once, with no notification turn afterwards', async () => {
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { await sleep(60); return text('BG REPORT 9'); }
    const n = toolMsgs(msgs).length;
    if (lastUser(msgs).includes('<agent-notification>')) { return text('SECOND TURN'); }
    if (n === 0) { return call(AGENT_TOOL, { description: 'Slow', prompt: 's', run_in_background: true }, 'A1'); }
    if (n === 1) { return call(WAIT_TOOL, { agent_ids: ['a2'] }, 'W1'); }
    return text(`final: ${toolMsgs(msgs)[1].includes('BG REPORT 9')}`);
  });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  const main = h.mgr.agent(s.id, 'a1');
  assert.equal(main.agent.history.at(-1)!.content, 'final: true');
  await sleep(150);
  assert.equal(main.agent.turnCount, 1, 'the report was not delivered again as a notification');
  assert.ok(!main.agent.history.some((m) => String(m.content).includes('SECOND TURN')));
});

/* ---------------------------------------------- file ownership, notes, progress, limits, merge */

test('ownership: a file one sub-agent edited is refused to another until the first finishes; the main agent is refused too', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let refusedB = '';
  const h = await harness(async (who, msgs) => {
    const first = String(msgs.find((m) => m.role === 'user')?.content);
    const n = toolMsgs(msgs).length;
    if (who.role === 'sub' && first === 'owner') { if (n === 0) { return call('write_file', { path: 'shared.txt', content: 'from A' }, 'WA'); } await gate; return text('A done'); }
    if (who.role === 'sub') { await sleep(60); if (n === 0) { return call('write_file', { path: 'shared.txt', content: 'from B' }, 'WB'); } refusedB = toolMsgs(msgs)[0]; return text('B done'); }
    if (lastUser(msgs).includes('<agent-notification>')) { return text('noted'); }
    if (lastUser(msgs) === 'main edit') { return toolsSinceUser(msgs).length === 0 ? call('write_file', { path: 'shared.txt', content: 'from main' }, 'WM') : text(`main saw: ${toolsSinceUser(msgs).at(-1)}`); }
    return lastIsTool(msgs) ? text('ok') : calls([AGENT_TOOL, { description: 'Owner', prompt: 'owner', run_in_background: true }, 'A1'], [AGENT_TOOL, { description: 'Other', prompt: 'other', run_in_background: true }, 'A2']);
  });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  await waitFor(() => !!refusedB);
  assert.match(refusedB, /REFUSED: shared\.txt is owned by agent a2 \("Owner"\).*send_message a2/);
  assert.equal(await fs.readFile(path.join(h.root, 'shared.txt'), 'utf8'), 'from A', 'the owner\'s content survived');
  await h.mgr.send(s.id, 'a1', 'main edit');
  assert.match(said(h.mgr.agent(s.id, 'a1')), /main saw: REFUSED: shared\.txt is owned by agent a2.*wait_for_agents/);
  assert.equal(h.mgr.session(s.id).team.ownerOf(path.join(h.root, 'shared.txt')), 'a2');
  release();
  await waitFor(() => !h.mgr.agent(s.id, 'a2').busy);
  assert.equal(h.mgr.session(s.id).team.ownerOf(path.join(h.root, 'shared.txt')), undefined, 'ownership ends with the run');
  await h.mgr.send(s.id, 'a1', 'main edit');
  const saw = said(h.mgr.agent(s.id, 'a1')).split('\n').filter((l) => l.startsWith('main saw:'));
  assert.equal(saw.length, 2);
  assert.ok(!saw[1].includes('REFUSED'), 'no longer refused once the owner finished (the write itself then asks for a read first)');
});

test('claim_files reserves a folder ahead of any edit; a second claim is denied; release gives it back', async () => {
  const out: string[] = [];
  const h = await harness(async (who, msgs) => {
    const first = String(msgs.find((m) => m.role === 'user')?.content);
    const n = toolMsgs(msgs).length;
    if (who.role !== 'sub') { return lastUser(msgs).includes('<agent-notification>') ? text('noted') : lastIsTool(msgs) ? text('ok') : calls([AGENT_TOOL, { description: 'First', prompt: 'first', run_in_background: true }, 'A1']); }
    if (first === 'first') {
      if (n === 0) { return call(CLAIM_TOOL, { paths: ['src/api/'] }, 'C1'); }
      await sleep(150);
      return text('first done');
    }
    return text('x');
  }, { team: true });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  await waitFor(() => h.mgr.session(s.id).team.claimsOf('a2').length === 1);
  const team = h.mgr.session(s.id).team;
  assert.equal(team.ownerOf(path.join(h.root, 'src/api/routes/user.ts')), 'a2', 'a folder claim covers everything below it');
  const ctl = h.mgr.controlFor(s.id, 'a9');
  out.push(ctl.claim([path.join(h.root, 'src/api/')], false));
  assert.match(out[0], /NOT claimed: .*owned by agent a2/);
  await waitFor(() => !h.mgr.agent(s.id, 'a2').busy);
  assert.equal(team.ownerOf(path.join(h.root, 'src/api/x.ts')), undefined);
});

test('team_notes: a note one agent adds is read by another and by the main agent', async () => {
  let readByB = '';
  const h = await harness(async (who, msgs) => {
    const first = String(msgs.find((m) => m.role === 'user')?.content);
    const n = toolMsgs(msgs).length;
    if (who.role === 'sub' && first === 'decide') { return n === 0 ? call(NOTES_TOOL, { action: 'add', title: 'schema', text: 'users(id, user_id, name)' }, 'N1') : text('decided'); }
    if (who.role === 'sub') { await sleep(80); if (n === 0) { return call(NOTES_TOOL, { action: 'read' }, 'N2'); } readByB = toolMsgs(msgs)[0]; return text('read it'); }
    if (lastUser(msgs).includes('<agent-notification>')) { return text('noted'); }
    if (lastUser(msgs) === 'notes?') { return toolsSinceUser(msgs).length === 0 ? call(NOTES_TOOL, { action: 'read' }, 'N3') : text(String(toolsSinceUser(msgs).at(-1))); }
    return lastIsTool(msgs) ? text('ok') : calls([AGENT_TOOL, { description: 'Decider', prompt: 'decide', run_in_background: true }, 'A1'], [AGENT_TOOL, { description: 'Reader', prompt: 'read', run_in_background: true }, 'A2']);
  }, { team: true });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  await waitFor(() => !!readByB);
  assert.match(readByB, /#1 \[schema\] from a2 \("Decider"\):\nusers\(id, user_id, name\)/);
  await h.mgr.send(s.id, 'a1', 'notes?');
  assert.match(said(h.mgr.agent(s.id, 'a1')), /users\(id, user_id, name\)/);
});

test('report_progress shows in list_agents and in the agent view, and clears when a new run starts', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const h = await harness(async (who, msgs) => {
    const n = toolMsgs(msgs).length;
    if (who.role === 'sub') { if (n === 0) { return call(PROGRESS_TOOL, { status: 'schema done', percent: 40 }, 'P1'); } await gate; return text('finished'); }
    return lastUser(msgs).includes('<agent-notification>') ? text('noted') : lastIsTool(msgs) ? text('ok') : call(AGENT_TOOL, { description: 'Builder', prompt: 'build', run_in_background: true }, 'A1');
  }, { team: true });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  await waitFor(() => !!h.mgr.agent(s.id, 'a2').progress);
  assert.deepEqual(subs(h, s.id)[0].progress, { text: 'schema done', percent: 40 });
  assert.match(h.mgr.controlFor(s.id).list(), /Builder.*\| progress: schema done \(40%\)/);
  release();
  await waitFor(() => !h.mgr.agent(s.id, 'a2').busy);
});

test('limits: a sub-agent over its token limit is stopped and the parent is told why; its work is kept', async () => {
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { return { content: '', toolCalls: [{ id: `t${msgs.length}`, type: 'function', function: { name: 'list_dir', arguments: '{}' } }], usage: { prompt: 900, completion: 100 } } as StreamResult; }
    return lastIsTool(msgs) ? text(`parent saw: ${toolMsgs(msgs)[0]}`) : call(AGENT_TOOL, { description: 'Spender', prompt: 'loop forever' }, 'A1');
  }, { limits: { tokens: 1500, minutes: 0 } });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  const said = String(h.mgr.agent(s.id, 'a1').agent.history.at(-1)!.content);
  assert.match(said, /was stopped because it used [\d,]+ tokens \(limit 1,500\)/);
  assert.match(said, /send_message to continue it/);
  assert.ok(h.mgr.agent(s.id, 'a2').runTokens <= 3000, 'stopped within a step or two of the limit');
});

test('limits: a sub-agent over its time limit is stopped; time spent waiting for another agent does not count', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const h = await harness(async (who, msgs) => {
    const first = String(msgs.find((m) => m.role === 'user')?.content);
    const n = toolMsgs(msgs).length;
    if (who.role === 'sub' && first === 'slow') { await sleep(1500); return text('never'); }
    if (who.role === 'sub' && first === 'blocked') { return n === 0 ? call(WAIT_TOOL, { agent_ids: ['Gate'], timeout_seconds: 30 }, 'W1') : text('unblocked'); }
    if (who.role === 'sub') { await gate; return text('gate done'); }
    return lastUser(msgs).includes('<agent-notification>') ? text('noted') : lastIsTool(msgs) ? text('ok')
      : calls([AGENT_TOOL, { description: 'Slow', prompt: 'slow', run_in_background: true }, 'A1'], [AGENT_TOOL, { description: 'Blocked', prompt: 'blocked', run_in_background: true }, 'A2'], [AGENT_TOOL, { description: 'Gate', prompt: 'gate', run_in_background: true }, 'A3']);
  }, { team: true, limits: { tokens: 0, minutes: 0.003 } });   // 180 ms
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  await waitFor(() => h.mgr.agent(s.id, 'a2').cancelled);
  assert.equal(h.mgr.agent(s.id, 'a2').cancelled, true, 'Slow was stopped');
  assert.match(h.mgr.agent(s.id, 'a2').budgetHit ?? '', /ran for .* minutes \(limit 0\.003\)/);
  await sleep(300);   // Blocked has now been waiting longer than the limit
  assert.equal(h.mgr.agent(s.id, 'a3').cancelled, false, 'waiting is not counted');
  release();
  await waitFor(() => h.mgr.agent(s.id, 'a3').result === 'unblocked');
  assert.equal(h.mgr.agent(s.id, 'a3').result, 'unblocked');
});

test('broadcast: send_message to "all" reaches the agents that are working, not idle ones', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let sawB = '';
  let out = '';
  const h = await harness(async (who, msgs) => {
    const first = String(msgs.find((m) => m.role === 'user')?.content);
    const n = toolMsgs(msgs).length;
    if (who.role === 'sub' && first === 'announce') { await sleep(80); return n === 0 ? call(SEND_TOOL, { to: 'all', message: 'freeze the API names' }, 'B1') : (out = toolMsgs(msgs)[0], text('announced')); }
    if (who.role === 'sub' && first === 'listen') { if (n === 0) { await gate; return call(LIST_AGENTS_TOOL, {}, 'L1'); } sawB = msgs.filter((m) => m.role === 'user').map((m) => String(m.content)).join('\n'); return text('listened'); }
    if (who.role === 'sub') { return text('quick'); }
    return lastUser(msgs).includes('<agent-notification>') ? text('noted') : lastIsTool(msgs) ? text('ok')
      : calls([AGENT_TOOL, { description: 'Announcer', prompt: 'announce', run_in_background: true }, 'A1'], [AGENT_TOOL, { description: 'Listener', prompt: 'listen', run_in_background: true }, 'A2'], [AGENT_TOOL, { description: 'Idle', prompt: 'idle', run_in_background: true }, 'A3']);
  }, { team: true });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  await waitFor(() => !!out);
  assert.match(out, /Delivered to a3/);
  assert.ok(!/a4/.test(out), 'the finished agent was not restarted');
  release();
  await waitFor(() => !!sawB);
  assert.match(sawB, /<agent-message from="a2" name="Announcer">\s*freeze the API names/);
});

test('merge_agent: asks the user, merges a finished worktree agent through the host, and refuses busy or non-worktree agents', async () => {
  const merged: string[] = [];
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { return text('built it on my branch'); }
    const u = lastUser(msgs);
    if (u.includes('<agent-notification>')) { return text('noted'); }
    if (u === 'merge') { return toolsSinceUser(msgs).length === 0 ? call(MERGE_TOOL, { agent_id: 'a2' }, 'G1') : text(`merge: ${toolsSinceUser(msgs).at(-1)}`); }
    return lastIsTool(msgs) ? text('ok') : call(AGENT_TOOL, { description: 'Builder', prompt: 'build', run_in_background: true }, 'A1');
  }, { worktree: true, merge: async (_s, aid) => { merged.push(aid); return { ok: true, text: `Merged agent ${aid}'s work.` }; } });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  await waitFor(() => !h.mgr.agent(s.id, 'a2').busy && !!h.mgr.agent(s.id, 'a2').result);
  const main = h.mgr.agent(s.id, 'a1');
  await waitFor(() => !main.busy);
  const run = h.mgr.send(s.id, 'a1', 'merge');
  await waitFor(() => main.pending.has('G1'));
  assert.deepEqual(merged, [], 'nothing merged before the user approves');
  h.mgr.resolveApproval(s.id, 'a1', 'G1', true);
  await run;
  assert.deepEqual(merged, ['a2']);
  assert.match(said(main), /merge: Merged agent a2's work\.\nRun the project checks now/);
});

test('merge_agent: a denied approval merges nothing; an agent without a worktree has nothing to merge', async () => {
  const merged: string[] = [];
  const h = await harness(async (who, msgs) => {
    if (who.role === 'sub') { return text('done'); }
    const u = lastUser(msgs);
    if (u.includes('<agent-notification>')) { return text('noted'); }
    if (u === 'merge') { return toolsSinceUser(msgs).length === 0 ? call(MERGE_TOOL, { agent_id: 'a2' }, 'G1') : text(`r: ${toolsSinceUser(msgs).at(-1)}`); }
    return lastIsTool(msgs) ? text('ok') : call(AGENT_TOOL, { description: 'Builder', prompt: 'build', run_in_background: true }, 'A1');
  }, { worktree: true, merge: async (_s, aid) => { merged.push(aid); return { ok: true, text: 'merged' }; } });
  const s = h.mgr.newSession();
  await h.mgr.send(s.id, 'a1', 'go');
  const main = h.mgr.agent(s.id, 'a1');
  await waitFor(() => !h.mgr.agent(s.id, 'a2').busy && !!h.mgr.agent(s.id, 'a2').result && !main.busy);
  const run = h.mgr.send(s.id, 'a1', 'merge');
  await waitFor(() => main.pending.has('G1'));
  h.mgr.resolveApproval(s.id, 'a1', 'G1', false);
  await run;
  assert.deepEqual(merged, []);
  assert.match(said(main), /r: DENIED by user/);
  // the shared-workspace agent: the control layer says there is nothing to merge
  h.mgr.agent(s.id, 'a2').worktree = undefined;
  const r = await h.mgr.controlFor(s.id).merge('a2');
  assert.match(r.text, /nothing to merge/);
});
