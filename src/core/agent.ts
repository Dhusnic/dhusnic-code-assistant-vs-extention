/**
 * The agent loop: one conversation with the model, its tool calls (run in parallel where safe, each one checked by
 * the mode, the permission rules and hooks), approvals, plan mode, sub-agents, compaction, rewind, and the project
 * checks that must pass before a turn that changed files may end.
 *
 * Split across modules, all re-exported from here so callers import from './agent' only:
 *   agentContracts.ts  the interfaces to the UI, the safety layer, the host's dependencies and sub-agent spawning
 *   agentTools.ts      the built-in tools as the model sees them, and the system prompt
 *   checks.ts          which project checks to run for a set of changes, and how their output is read. A fix round is
 *                      verified with the related tests first; the full checks always give the final verdict
 *   loopGuard.ts       notices the model repeating itself within a turn, and the reminders that nudge it out
 *   selfReview.ts      the once-per-turn fresh-context review of the turn's diff before a turn that changed files ends
 *   planFirst.ts       holds the turn's first file change until the model has written a task list (once per turn)
 *   diagnosis.ts       on a bug fix, holds source changes until record_diagnosis proves the root cause; the reproduction
 *                      then becomes a check that must pass before the turn ends
 *   snippet.ts         run_snippet, and the once-per-turn reminder to try changed source code with it before finishing
 *   shellTraps.ts      notes on PowerShell 5.1 traps in run_command output, and the once-per-turn probe-loop note
 *   requestChecklist.ts  the request as a numbered checklist for the end-of-turn reminder; confirming a question's answer
 *   toolGroups.ts      rarely used tools (browser, rare file tools, sub-agents), whose specs are sent only once the
 *                      model loads them with load_tools, so they do not cost tokens on every request
 *   requirements.ts    before a turn that changed code ends: the request's rules, quoted, each proven by a command that
 *                      passed after the last change (record_requirements); reminds once for the list, once for the runs
 */
import { ChatMessage, StreamResult, ToolCall, ToolSpec } from './llm';
import { contextLimitFromError, isContextLengthError } from './modelInfo';
import { parseTextToolCalls } from './textToolCalls';
import { ApprovalPreview, Tool } from './tool';
import { BUILTIN_AGENT_TYPES, DEFAULT_AGENT_TYPE } from './agentTypes';
import { Answers, formatAnswers, validateQuestions } from './questions';
import { TODO_REMINDER_ROUNDS, TodoInput, formatTodos, todoEndReminder, todoReminder, unfinishedTodos, validateTodos } from './todos';
import { SKILL_TOOL, expandSkill, findSkill, skillLoaded, skillToolSpec } from './skills';
import { Mode, effortParams, isAllowed, requiresApproval } from './policy';
import { MAX_PARALLEL_TOOLS, Serializer, isReadOnlyCommand, planBatches } from './scheduler';
import { DEFAULT_CONTEXT, DEFAULT_RATIO, OUTDATED_REWRITE_MIN_CHARS, RECALL_SPEC, RECALL_TOOL, SUMMARY_SYSTEM, attachWorkingState, cleanSummary, clearFinishedRequests, clearOldToolResults, FINISHED_MIN_CHARS, compactHistory, compactLatestTurn, contentChars, dropSupersededReads, estimateTokens, expandUnchangedReads, hasClearedResults, pruneToolOutputs, recallResult, shortenOldEditArgs, shouldCompact, unchangedReadNote, workingStateFor } from './compaction';
import * as path from 'path';
import { FileReadTracker, resolveIn } from './fstools';
import { LoopGuard, withNudge } from './loopGuard';
import { EDIT_STAT_TOOLS } from './editStats';
import { AgentDeps, AgentUi, ApprovalRequest, QueuedInput, RunOptions, ToolRequest } from './agentContracts';
import { selfReview, shouldSelfReview } from './selfReview';
import { AutoRouter, isAutoModel } from './autoModel';
import { REQUIREMENTS_SPEC, REQUIREMENTS_TOOL, RequirementsState, acceptedMessage, validateRequirements } from './requirements';
import { PlanFirstGate, planFirstActive, planFirstMessage } from './planFirst';
import { DIAGNOSE_FIRST_REMINDER, DIAGNOSIS_SPEC, DIAGNOSIS_TOOL, DiagnosisState, MAX_HOLDS, SNIPPET_ID, evaluateDiagnosis, holdMessage, isReproductionPath, looksLikeBugReport, reproCheck, rerunHint, verdictMessage } from './diagnosis';
import { CHECK_OUTPUT_CHARS, CheckCommand, DOC_FILE, NOT_RUN, checkFailureMessage, checkLabel, checkRoundsFor, commandKey, checksPromptSection, digestCheckOutput, exitCodeOf, narrowCheck, narrowedLabel, sameDigest, scopeChecks } from './checks';
import { findTestFiles } from './verify';
import { TRY_IT_MESSAGE, changedSource } from './snippet';
import { MANY_PROBES, PROBE_LOOP_NOTE } from './shellTraps';
import { CHECKLIST_MESSAGE, CONFIRM_ANSWER_MESSAGE, checklistText, looksLikeQuestion, requirementList } from './requestChecklist';

const SNIPPET_TOOL = 'run_snippet';
import { DELEGATION_GROUP, LOAD_TOOLS, asksForDelegation, deferredGroups, groupsUsedIn, loadToolsSpec, parseLoadArgs } from './toolGroups';
import {
  AGENT_TOOL, CLAIM_SPEC, CLAIM_TOOL, CONTROL_TOOLS, DELEGATION_TOOLS, MERGE_SPEC, MERGE_TOOL, NOTES_SPEC, NOTES_TOOL, PROGRESS_SPEC, PROGRESS_TOOL, TEAM_SEND_SPEC, TEAM_TOOLS, WAIT_SPEC, WAIT_TOOL, LIST_AGENTS_SPEC, LIST_AGENTS_TOOL, PLAN_SPEC, PLAN_TOOL, QUESTION_SPEC, QUESTION_TOOL, REPORT_SPEC, REPORT_TOOL, SEND_SPEC, SEND_TOOL, STOP_AGENT_SPEC, STOP_AGENT_TOOL, TODO_SPEC, TODO_TOOL,
  agentToolSpec, buildSystemPrompt, queuedMessageText,
} from './agentTools';

export * from './agentContracts';
export * from './checks';
export * from './agentTools';
export { BASE_PROMPT } from './prompts';

/** The rules and the mode together: run, ask first, refused by a rule, or not allowed in this mode. */
type Verdict = { effect: 'allow' | 'ask' | 'deny' | 'mode'; reason?: string };

/** How many times a Stop hook may send the agent back to work in one turn. */
const MAX_STOP_CONTINUES = 3;
/** Above this many tokens of history, a new message gets a one-time note suggesting a new chat for unrelated work. */
export const LONG_CHAT_TOKENS = 100_000;

/** How many times one turn may recover from a reply cut off at the output-token limit. */
export const MAX_CUT_OFF_RECOVERIES = 3;
/** How many times one turn may compact and retry after the model said the request was too long. */
export const MAX_OVERFLOW_RETRIES = 2;
const isJson = (s: string): boolean => { try { JSON.parse(s || '{}'); return true; } catch { return false; } };

/** How a run of the project checks ended; `index` is the check it stopped at (checks.length when all passed). */
interface CheckOutcome {
  status: 'passed' | 'failed' | 'skipped'; index: number;
  failed?: { name: string; command: string; output: string; narrowed: boolean };
}

/** Tokens one model call consumed: the gateway's own count, or an estimate when it does not report usage. */
export function tokensSpent(res: Pick<StreamResult, 'usage' | 'content' | 'toolCalls'>, sent: ChatMessage[]): number {
  if (res.usage) { return Math.max(0, (res.usage.prompt || 0) + (res.usage.completion || 0)); }
  return estimateTokens([...sent, { role: 'assistant', content: res.content || null, tool_calls: res.toolCalls?.length ? res.toolCalls : undefined }]);
}

export class Agent {
  history: ChatMessage[] = [];
  /** history index at which each user turn begins */
  turnStarts: number[] = [];
  private abort?: AbortController;
  /** Size of everything sent besides the messages (system prompt, memory, tool definitions), from the last request. */
  lastContext?: ContextOverhead;
  /** Parallel tool calls may each need approval; the user is asked one at a time. */
  private approvals = new Serializer();
  /** Supplies (and removes) messages the user queued while this agent was busy. */
  pendingInput?: () => QueuedInput[];
  /**
   * The mode the user has selected right now. When set, a running turn follows it from the next tool call on
   * (instead of the mode the turn started with); call reconsiderApprovals() after it changes.
   */
  liveMode?: () => Mode;
  /** Approvals waiting for the user, by tool call id: each one judges itself again under the current mode. */
  private waiting = new Map<string, () => Promise<void>>();
  /** Which files this agent has read, so edits are based on their current contents. */
  readonly reads = new FileReadTracker();
  /** Deferred tool groups the model has loaded in this conversation (see toolGroups.ts). */
  private loadedGroups = new Set<string>();
  /** Absolute paths changed in this agent's last turn (by any of its tools, commands or sub-agents). */
  lastChanged: string[] = [];
  /** Changes made for this agent outside its own tool calls (a background sub-agent), counted in its next turn. */
  private pendingExternal = new Set<string>();

  /** A background sub-agent changed these files: the next turn's checks and summary must include them. */
  markExternalChanges(paths: string[]): void { for (const p of paths) { this.pendingExternal.add(p); } }
  private takePending(): string[] { const out = [...this.pendingExternal]; this.pendingExternal.clear(); return out; }

  /** The bug fix in progress, when diagnose-first locks source edits (diagnosis.ts); may span turns. */
  private diag?: DiagnosisState;
  /** This turn's requirement checklist (requirements.ts); undefined when the setting is off or for a sub-agent. */
  private reqs?: RequirementsState;
  /** What the user asked in this turn (the message and anything sent mid-turn): quotes are checked against it. */
  private turnRequestText = '';

  constructor(protected deps: AgentDeps) {}

  reset(): void { this.cancel(); this.history = []; this.turnStarts = []; this.reads.clear(); this.diag = undefined; }
  cancel(): void { this.abort?.abort(); }

  /**
   * The user switched modes: every approval still waiting is judged again. One the new mode allows without asking runs
   * now; one the new mode forbids (plan) is refused; rule, protected-path, policy and web asks keep waiting.
   */
  reconsiderApprovals(): void { for (const recheck of [...this.waiting.values()]) { void recheck(); } }

  /** Brings the turn's options up to the user's current mode; returns it. */
  private syncMode(run: RunOptions): Mode {
    const live = this.liveMode?.();
    if (live) { run.mode = live; }
    return run.mode;
  }

  /** What the rules and the mode say about a call. Rule denies and asks hold in every mode; only mode-based asks vary. */
  private async judge(req: ToolRequest): Promise<Verdict> {
    if (!isAllowed(req.mode, req.kind)) { return { effect: 'mode' }; }
    const d = (await this.deps.guard?.decide?.(req)) ?? {};
    if (d.effect === 'deny' || d.effect === 'ask') { return { effect: d.effect, reason: d.reason }; }
    return { effect: d.effect !== 'allow' && requiresApproval(req.mode, req.kind) ? 'ask' : 'allow' };
  }

  /**
   * Asks the user to approve a call, following the live mode: when the mode changes while the call waits (behind
   * another prompt or for the user), it is judged again and runs, or is refused, without asking if the new mode says so.
   * Resolves with true to run it, or with the refusal to return to the model. `req.mode` ends as the mode that decided.
   */
  private async awaitApproval(req: ToolRequest, ask: ApprovalRequest, opts: RunOptions, ui: AgentUi, signal: AbortSignal): Promise<true | string> {
    if (signal.aborted) { return 'DENIED by user.'; }
    const refusal = (v: Verdict, mode: Mode): string => (v.effect === 'mode'
      ? `ERROR: ${req.tool} is not allowed in ${mode} mode.`
      : `DENIED by permission rule${v.reason ? `: ${v.reason}` : '.'}`);
    // It may have waited behind another prompt while the mode changed.
    if (this.syncMode(opts) !== req.mode) {
      req.mode = opts.mode;
      const v = await this.judge(req);
      if (v.effect === 'allow') { return true; }
      if (v.effect !== 'ask') { return refusal(v, req.mode); }
      ask = { ...ask, reason: v.reason };
    }
    return new Promise<true | string>((resolve) => {
      let done = false;
      const settle = (r: true | string, label?: string): void => {
        if (done) { return; }
        done = true;
        this.waiting.delete(ask.id);
        if (label) { ui.approvalSettled?.(ask.id, label); }
        resolve(r);
      };
      this.waiting.set(ask.id, async () => {
        const mode = this.liveMode?.();
        if (done || signal.aborted || !mode || mode === req.mode) { return; }
        let v: Verdict;
        try { v = await this.judge({ ...req, mode }); } catch { return; }
        // Still waiting, the mode did not change again meanwhile, and the new mode decides without the user.
        if (done || this.liveMode?.() !== mode || v.effect === 'ask') { return; }
        req.mode = mode;
        opts.mode = mode;
        if (v.effect === 'allow') { settle(true, `allowed (${mode} mode)`); } else { settle(refusal(v, mode), v.effect === 'mode' ? `not allowed in ${mode} mode` : 'denied by permission rule'); }
      });
      ui.approve(ask).then((ok) => settle(ok ? true : 'DENIED by user.'), () => settle('DENIED by user.'));
    });
  }

  get turnCount(): number { return this.turnStarts.length; }

  private warnedTextCalls = false;

  /** The model's real context limit, learned from a "too long" error (smaller than the configured one). */
  private learnedLimit?: number;
  /** The user asked to compact while a turn was running: done before the turn's next model call. */
  private compactRequested = false;
  /** The "this chat is long" note was shown (once per agent). */
  private longChatNoted = false;

  /** Asks a running turn to compact at its next safe point (before the next model call), not in the middle of a step. */
  requestCompact(): void { this.compactRequested = true; }

  contextUsage(): { used: number; limit: number } {
    const configured = this.deps.contextLimit?.() ?? DEFAULT_CONTEXT;
    return { used: estimateTokens(this.history), limit: this.learnedLimit ? Math.min(configured, this.learnedLimit) : configured };
  }

  /** Tokens of the system prompt, memory and tool definitions, as measured for the latest request (0 before one). */
  private overheadTokens(): number {
    const o = this.lastContext;
    return o ? o.system + o.memory + o.tools + o.mcpTools + o.agentTools : 0;
  }

  /**
   * Keeps the conversation inside the model's context window: first drops old file reads that a later read made out
   * of date and trims old tool output, then (if still too large, or when `force` is set) summarizes everything before
   * the latest turn, and when the latest turn alone is still too large (or is the only one), its earlier steps too. The
   * threshold counts the whole request: messages plus the system prompt, memory and tool definitions. Earlier messages
   * are rewritten only here, so the gateway's prompt prefix cache stays valid in between. Below the threshold the
   * only rewrites are the light ones (out-of-date reads, old edit arguments and, when the setting is on, old tool
   * results), and only when together they free OUTDATED_REWRITE_MIN_CHARS. Notes for
   * unchanged re-reads are expanded back to full text before any rewrite (expandUnchangedReads).
   * Returns true if history changed.
   */
  async compact(opts: RunOptions, ui: AgentUi, force = false): Promise<boolean> {
    const { used, limit } = this.contextUsage();
    const ratio = this.deps.compactRatio?.() ?? DEFAULT_RATIO;
    const overhead = this.overheadTokens();
    const over = (messages: number) => shouldCompact(messages + overhead, limit, ratio);
    const base = expandUnchangedReads(this.history);
    const light = (h: ChatMessage[], keep: number) => {
      const out = shortenOldEditArgs(dropSupersededReads(h, keep), keep);
      return this.deps.clearOldResults?.() ? clearOldToolResults(out) : out;
    };
    if (!force && !over(used)) {
      const lighter = light(base, 8);
      if (contentChars(this.history) - contentChars(lighter) < OUTDATED_REWRITE_MIN_CHARS) { ui.usage?.(used, limit); return false; }
      this.history = lighter;
      ui.usage?.(estimateTokens(lighter), limit);
      return true;
    }

    const keep = force ? 4 : 8;
    const pruned = pruneToolOutputs(light(base, keep), keep);
    if (!force && !over(estimateTokens(pruned))) {
      this.history = pruned;
      ui.usage?.(estimateTokens(pruned), limit);
      return true;
    }
    const signal = this.abort?.signal ?? new AbortController().signal;
    const isEdit = (n: string) => this.toolFor(n)?.kind === 'edit';
    const current = () => ({ changed: this.track.changed, todos: this.todoState().todos, checks: this.track.verified });
    // What was changed, planned and checked so far, appended after the summary so the model does not lose track of it.
    const state = (forSummary: boolean) => workingStateFor(this.history, this.turnStarts, isEdit, current(), forSummary);
    // The latest task list survives the summary, so reminders about unfinished steps keep working afterwards.
    const { todos } = this.todoState();
    const carryFor = (tag: string) => (todos && unfinishedTodos(todos).length
      ? { call: { id: `todo_carry_${tag}${Date.now().toString(36)}`, type: 'function' as const, function: { name: TODO_TOOL, arguments: JSON.stringify({ todos }) } }, result: formatTodos(todos) }
      : undefined);
    // A summary cut off by the token cap (or one that is all thinking) would be taken as complete and silently lose
    // the rest, so it is asked for once more with a larger cap, and refused (falling back to trimming) if still cut.
    const summarize = async (text: string) => {
      const sent: ChatMessage[] = [{ role: 'system', content: SUMMARY_SYSTEM }, { role: 'user', content: text }];
      for (const maxTokens of [2048, 4096]) {
        const cfg = { ...(await this.deps.getConfig(opts)), temperature: 0.1, maxTokens };
        const out = await this.deps.llm(cfg, sent, [], () => {}, signal);
        ui.spent?.(tokensSpent(out, sent));
        const summary = cleanSummary(out.content ?? '');
        if (out.finishReason !== 'length' && summary) { return summary; }
      }
      throw new Error('the summary was cut off');
    };
    let history = pruned;
    let turnStarts = this.turnStarts;
    let summarized = false;
    let failure: string | undefined;
    try {
      const res = await compactHistory(pruned, turnStarts, summarize, carryFor(''), state(true));
      if (res.summarized) { ({ history, turnStarts } = res); summarized = true; }
      // One long turn: summarizing earlier turns cannot help, so its own earlier steps are summarized as well.
      if ((force && !summarized) || over(estimateTokens(history))) {
        const h = history, ts = turnStarts;
        const turn = await compactLatestTurn(h, ts, summarize, force ? 4 : 6, carryFor('turn_'), (cut) => workingStateFor(h, ts, isEdit, current(), cut));
        if (turn.summarized) { history = turn.history; summarized = true; }
      }
    } catch (e: any) {
      if (e.message === 'Cancelled') { throw e; }
      failure = e.message;
    }
    if (summarized) {
      this.history = history;
      this.turnStarts = turnStarts;
    } else {
      this.history = attachWorkingState(pruneToolOutputs(light(base, 2), 2, 600), state(false));
    }
    if (failure) {
      ui.info(summarized
        ? `Could not summarize the earlier steps of this turn (${failure}); kept the summary of earlier turns.`
        : `Could not summarize the conversation (${failure}); trimmed old tool output instead.`);
    }
    const after = estimateTokens(this.history);
    ui.info(`Conversation compacted to save context (~${Math.round(used / 1000)}k → ~${Math.round(after / 1000)}k tokens).`);
    ui.usage?.(after, limit);
    return after < used;
  }

  /** Claude-style context breakdown for the UI: what fills the window, the auto-compact buffer and free space. */
  contextBreakdown(limit: number, ratio: number): ContextBreakdown {
    const o = this.lastContext ?? { system: 0, memory: 0, tools: 0, mcpTools: 0, agentTools: 0, toolCount: 0, mcpCount: 0 };
    const by = { user: 0, assistant: 0, tool: 0 } as Record<'user' | 'assistant' | 'tool', number>;
    const count = { user: 0, assistant: 0, tool: 0, toolCalls: 0 };
    for (const m of this.history) {
      if (m.role === 'system') { continue; }
      by[m.role] += estimateTokens([m]);
      count[m.role]++;
      count.toolCalls += m.tool_calls?.length ?? 0;
    }
    const messages = by.user + by.assistant + by.tool;
    const used = o.system + o.memory + o.tools + o.mcpTools + o.agentTools + messages;
    const buffer = Math.round(limit * (1 - ratio));
    return {
      limit, used, ratio, measured: !!this.lastContext,
      categories: [
        { key: 'system', label: 'System prompt', tokens: o.system },
        { key: 'tools', label: `Tools (${o.toolCount})`, tokens: o.tools },
        { key: 'mcp', label: `MCP tools (${o.mcpCount})`, tokens: o.mcpTools },
        { key: 'agents', label: 'Agents & delegation', tokens: o.agentTools },
        { key: 'memory', label: 'Memory files', tokens: o.memory },
        { key: 'messages', label: 'Messages', tokens: messages },
        { key: 'buffer', label: 'Autocompact buffer', tokens: buffer },
        { key: 'free', label: 'Free space', tokens: Math.max(0, limit - used - buffer) },
      ],
      messages: { userTokens: by.user, assistantTokens: by.assistant, toolResultTokens: by.tool, userCount: count.user, assistantCount: count.assistant, toolResults: count.tool, toolCalls: count.toolCalls, turns: this.turnCount },
    };
  }

  exportState(): { history: ChatMessage[]; turnStarts: number[] } {
    return { history: this.history, turnStarts: this.turnStarts };
  }

  /** Restores a saved conversation; repairs any tool call left unanswered by a crash or cancel. */
  loadState(state: { history: ChatMessage[]; turnStarts: number[] }): void {
    this.cancel();
    this.history = [...state.history];
    this.loadedGroups = groupsUsedIn(this.history, this.deps.tools());
    if (this.history.some((m) => m.tool_calls?.some((tc) => DELEGATION_TOOLS.includes(tc.function.name)))) { this.loadedGroups.add(DELEGATION_GROUP); }
    this.turnStarts = [...state.turnStarts];
    // Files may have changed while the session was closed: everything must be read again before it is edited.
    this.reads.clear();
    this.diag = undefined;
    this.closeDanglingToolCalls();
  }

  /** Rewinds the conversation and (if checkpoints are wired) the files to before `turn`. */
  async rewind(turn: number): Promise<string[]> {
    if (turn < 0 || turn >= this.turnStarts.length) { throw new Error(`No such turn: ${turn}`); }
    this.cancel();
    const files = (await this.deps.restore?.(turn)) ?? [];
    this.history.length = this.turnStarts[turn];
    this.turnStarts.length = turn;
    this.diag = undefined;
    return files;
  }

  protected toolFor(name: string): Tool | undefined { return this.deps.tools().find((t) => t.spec.function.name === name); }
  /** The kind of a tool by name ('read', 'edit', 'exec', ...), for the UI; undefined when no such tool is loaded. */
  toolKind(name: string): string | undefined { try { return this.toolFor(name)?.kind; } catch { return undefined; } }

  /** Whether rarely used tool groups are deferred until loaded (on unless the host turns it off). */
  private get deferring(): boolean { return this.deps.deferTools?.() ?? true; }
  /** Whether the sub-agent tools (and the system prompt's fan-out section) are sent: loaded, or nothing is deferred. */
  private get delegationLoaded(): boolean { return !this.deferring || this.loadedGroups.has(DELEGATION_GROUP); }

  /** Names of the sub-agent tools this agent can offer (the delegation group's listing). */
  private delegationToolNames(): string[] {
    return [AGENT_TOOL, ...(this.deps.sendToAgent ? [SEND_TOOL] : []), ...(this.deps.agentControl ? [...CONTROL_TOOLS, WAIT_TOOL, NOTES_TOOL, MERGE_TOOL] : [])];
  }

  protected specsFor(mode: Mode): ToolSpec[] {
    const all = this.deps.tools().filter((t) => isAllowed(mode, t.kind));
    const deferred = this.deferring ? deferredGroups(all, this.loadedGroups) : new Map<string, string[]>();
    const specs = all.filter((t) => !t.group || !deferred.has(t.group)).map((t) => t.spec);
    // The sub-agent tools are a deferred group too, but specs rather than Tool objects (toolGroups.ts).
    const delegate = !this.deps.subagent && this.delegationLoaded;
    if (!this.deps.subagent && !delegate) { deferred.set(DELEGATION_GROUP, this.delegationToolNames()); }
    if (deferred.size) { specs.push(loadToolsSpec(deferred)); }
    // A sub-agent works with its peers only when the host wired it for that (the teamwork setting).
    const team = this.deps.subagent && this.deps.agentControl ? [LIST_AGENTS_SPEC, REPORT_SPEC, WAIT_SPEC, CLAIM_SPEC, NOTES_SPEC, PROGRESS_SPEC, ...(this.deps.sendToAgent ? [TEAM_SEND_SPEC] : [])] : [];
    const delegation = this.deps.subagent ? team : [
      ...(delegate ? [agentToolSpec(this.deps.agentTypes?.() ?? BUILTIN_AGENT_TYPES.filter((t) => t.readOnly)), ...(this.deps.sendToAgent ? [SEND_SPEC] : []), ...(this.deps.agentControl ? [LIST_AGENTS_SPEC, REPORT_SPEC, WAIT_SPEC, STOP_AGENT_SPEC, NOTES_SPEC, MERGE_SPEC] : [])] : []),
      QUESTION_SPEC,
    ];
    const skill = this.deps.skills ? skillToolSpec(this.deps.skills()) : undefined;
    // Offered only during a bug fix, so other requests do not pay for its definition.
    const diagnosis = this.diag && !this.deps.subagent ? [DIAGNOSIS_SPEC] : [];
    // Offered only once a result was cleared, so chats that never clear one do not pay for its definition.
    const recall = hasClearedResults(this.history) ? [RECALL_SPEC] : [];
    const requirements = this.reqs && mode !== 'plan' ? [REQUIREMENTS_SPEC] : [];
    return [...specs, TODO_SPEC, ...diagnosis, ...requirements, ...recall, ...(skill ? [skill] : []), ...delegation, ...(mode === 'plan' ? [PLAN_SPEC] : [])];
  }

  /** `display` is the text shown in the UI when `userText` was expanded (e.g. @file attachments). */
  async send(userText: string, opts: RunOptions, ui: AgentUi, display?: string): Promise<void> {
    this.autoTurn = undefined;
    const t0 = Date.now();
    let threw = false;
    try { await this.sendTurn(userText, opts, ui, display); }
    catch (e) { threw = true; throw e; }
    finally {
      // Auto: the model that ended the turn learns how it went (modelProfiles.ts). A cancel says nothing about the model.
      const a = this.autoTurn as AutoRouter | undefined;
      if (a && !this.abort?.signal.aborted) { this.deps.autoOutcome?.(a.model, !a.bad && !threw, Date.now() - t0); }
    }
  }

  private autoTurn?: AutoRouter;

  private async sendTurn(userText: string, opts: RunOptions, ui: AgentUi, display?: string): Promise<void> {
    this.turnStarts.push(this.history.length);
    const turn = this.turnStarts.length - 1;
    // The active file goes with the message, not into the system prompt: a system prompt that changes whenever the
    // user switches tabs defeats the server's prefix cache, so every request would re-process the whole conversation.
    const active = this.deps.activeFile?.();
    // Every call resends the whole chat, so a long chat makes each new request expensive. Shown to the user only.
    const before = estimateTokens(this.history);
    if (!this.deps.subagent && before > LONG_CHAT_TOKENS && !this.longChatNoted) {
      this.longChatNoted = true;
      ui.info(`This chat is long (~${Math.round(before / 1000)}k tokens), and every request resends it. For an unrelated task, a new chat uses far fewer tokens.`);
    }
    // Earlier requests are finished: their tool results and edits shrink to a short start plus an id (compaction.ts).
    if (!this.deps.subagent && this.deps.clearFinishedRequests?.() && this.history.length) {
      const cleared = clearFinishedRequests(expandUnchangedReads(this.history));
      if (contentChars(this.history) - contentChars(cleared) >= FINISHED_MIN_CHARS) { this.history = cleared; }
    }
    this.startDiagnosis(display ?? userText);
    const lockNote = this.diag && !this.diag.unlocked ? `\n\n${DIAGNOSE_FIRST_REMINDER}` : '';
    const content = `${userText}${active ? `\n\n(Active editor file: ${active})` : ''}${lockNote}`;
    const shown = display ?? (content !== userText ? userText : undefined);
    this.history.push({ role: 'user', content, ...(shown && shown !== content ? { display: shown } : {}), at: Date.now() });
    this.turnRequestText = userText;
    this.reqs = !this.deps.subagent && this.deps.requirements?.() ? new RequirementsState() : undefined;
    this.abort = new AbortController();
    const { signal } = this.abort;
    // Auto model: size up this request and use the model that fits it (autoModel.ts). It can move up a tier mid-turn.
    if (isAutoModel(opts.model) && this.deps.autoModel?.().available.length) {
      const auto = new AutoRouter({ text: userText, effort: opts.effort, mode: opts.mode, subagent: !!this.deps.subagent }, () => this.deps.autoModel!());
      const pick = auto.start();
      opts.model = pick.model;
      this.autoTurn = auto;
      if (!this.deps.subagent) { ui.info(`Auto: using ${pick.model} (${pick.tier}), because this is ${pick.reason}.`); }
    }
    const run: RunOptions = { ...opts };
    /** Auto only: moves the turn to another model and says so. False when there is nowhere to go. */
    const autoMove = (pick: ReturnType<AutoRouter['escalate']>, why: string): boolean => {
      if (!pick) { return false; }
      this.deps.autoOutcome?.(opts.model, false, 0);
      opts.model = run.model = pick.model;
      ui.info(`Auto: switching to ${pick.model} (${pick.tier}), because ${why}.`);
      return true;
    };
    const ep = { ...effortParams(run.effort) };
    const limits = this.deps.limits?.() ?? {};
    if (limits.maxIterations && limits.maxIterations > 0) { ep.maxIterations = Math.floor(limits.maxIterations); }
    if (limits.maxTokens && limits.maxTokens > 0) { ep.maxTokens = Math.floor(limits.maxTokens); }

    let stopContinues = 0;
    let checkRounds = 0;
    const maxCheckRounds = checkRoundsFor(run.effort);
    let lastDigest = '';
    let cutOffs = 0;
    let overflows = 0;
    /** Tool rounds in this turn, and whether the end-of-turn task-list reminder was sent. */
    let toolRounds = 0;
    // A request that asks for sub-agents or parallel work gets the delegation tools and the fan-out rules from the first call.
    if (!this.deps.subagent && asksForDelegation(userText)) { this.loadedGroups.add(DELEGATION_GROUP); }
    let todoEndNudged = false;
    /** Notices the model repeating itself (same call, failing edits or commands) and nudges it; reset per turn. */
    const loop = new LoopGuard();
    let reviewed = false;
    let reproNudged = false;
    let triedNudged = false;
    let answerNudged = false;
    /** run_command / run_snippet calls since the last file change, and whether PROBE_LOOP_NOTE was sent this turn. */
    let probes = 0;
    let probeNoted = false;
    /** Holds the turn's first file change until a task list exists (planFirst.ts); the setting is read once per turn. */
    const planFirstSetting = this.deps.planFirst?.();
    const planFirstOn = (): boolean => planFirstActive(planFirstSetting, run.effort, run.mode, !!this.deps.subagent);
    const planGate = new PlanFirstGate(planFirstOn, !!unfinishedTodos(this.todoState().todos ?? []).length);
    /** Files changed since the checks last ran. */
    let dirty = false;
    this.track = { changed: new Set(), abs: new Set(), verified: [] };
    const feed = this.deps.fileChanges;
    let cursor = feed?.cursor() ?? 0;
    const roots = this.deps.roots?.();
    const early = this.takePending();
    if (early.length) { dirty = true; this.noteChanged(early); }
    try {
      let checks = await this.loadChecks();
      const checksSection = [checksPromptSection(checks), await this.loadRepoMap()].filter(Boolean).join('\n\n');
      const submitted = await this.deps.guard?.onPrompt?.(userText, signal);
      if (submitted?.blocked) {
        const text = `Blocked by a hook: ${submitted.reason ?? 'no reason given'}`;
        this.history.push({ role: 'assistant', content: text });
        ui.info(text);
        return;
      }
      if (submitted?.context?.length) {
        const last = this.history[this.history.length - 1];
        last.content = `${last.content}\n\n${submitted.context.join('\n')}`;
      }
      for (let i = 0; i < ep.maxIterations; i++) {
        this.injectQueued(ui);
        // The user may have switched modes during the last step: the next model call and its tools follow the new one.
        this.syncMode(run);
        const memory = (await this.deps.memory?.()) ?? '';
        const specs = this.specsFor(run.mode);
        // The skills section goes in only when the model can load skills (the skill tool is offered this round).
        const canLoadSkills = specs.some((sp) => sp.function.name === SKILL_TOOL);
        const system: ChatMessage = {
          role: 'system',
          content: buildSystemPrompt(run.mode, run.effort, this.deps.root, memory, undefined, !!this.deps.subagent, this.deps.extraSystem ?? '', checksSection, roots, planFirstOn(), canLoadSkills,
            specs.map((sp) => sp.function.name)),
        };
        // Measured before compacting, so the threshold counts this request's system prompt and tools too.
        this.lastContext = measureContext(system.content ?? '', memory, specs);
        const forced = this.compactRequested;
        this.compactRequested = false;
        await this.compact(opts, ui, forced);
        const cfg = { ...(await this.deps.getConfig(opts)), maxTokens: ep.maxTokens };
        let res: StreamResult;
        try {
          ui.modelCall?.('waiting');
          try {
            res = await this.deps.llm(cfg, [system, ...this.history], specs, (t) => ui.token(t), signal, (p) => ui.toolWriting?.(p), (ev) => {
              if (ev.type === 'receiving') { ui.modelCall?.('receiving'); return; }
              // A retry is a new request: say why, and wait for its first byte again.
              ui.info(ev.message);
              ui.modelCall?.('waiting');
            });
          } finally { ui.modelCall?.('done'); }
        } catch (e) {
          // Auto: a model that errors out is skipped for a while and the next best takes over.
          if (this.autoTurn && !signal.aborted && (e as Error)?.message !== 'Cancelled' && !isContextLengthError(e)) {
            const failed = opts.model;
            const pick = this.autoTurn.failover(failed);
            if (pick) { this.deps.autoFailed?.(failed); autoMove(pick, `${failed} failed (${String((e as Error)?.message ?? e).slice(0, 120)})`); continue; }
          }
          // Too long for the model: learn its real limit from the error, shorten the conversation and try again.
          if (!isContextLengthError(e) || overflows >= MAX_OVERFLOW_RETRIES) { throw e; }
          overflows++;
          const limit = contextLimitFromError(e);
          if (limit) { this.learnedLimit = limit; ep.maxTokens = Math.min(ep.maxTokens, Math.max(1024, Math.floor(limit / 4))); }
          ui.info(`The conversation is too long for the model${limit ? ` (its limit is ${limit} tokens)` : ''}; compacting it and retrying.`);
          await this.compact(opts, ui, true);
          continue;
        }
        ui.spent?.(tokensSpent(res, [system, ...this.history]));
        // A gateway without a tool-call parser returns the calls as text (<tool_call>…): recognize and run them anyway.
        if (!res.toolCalls.length && res.content) {
          const parsed = parseTextToolCalls(res.content, specs.map((sp) => sp.function.name));
          if (parsed) {
            res = { ...res, content: parsed.rest, toolCalls: parsed.calls };
            if (!this.warnedTextCalls) {
              this.warnedTextCalls = true;
              ui.info('The model wrote its tool calls as text; they were recognized and run. For best results, enable tool-call parsing on the LLM gateway (vLLM: --enable-auto-tool-choice --tool-call-parser <name>).');
            }
          }
        }
        // The reply hit the output-token limit: a cut-off tool call has broken arguments, and cut-off text is unfinished.
        if (res.finishReason === 'length' && cutOffs < MAX_CUT_OFF_RECOVERIES) {
          const broken = res.toolCalls.some((tc) => !isJson(tc.function.arguments));
          if (broken || !res.toolCalls.length) {
            cutOffs++;
            this.history.push({ role: 'assistant', content: res.content || (broken ? '(reply cut off while writing a tool call)' : null) });
            this.history.push(broken
              ? { role: 'user', content: `Your last reply was cut off at the output limit (${ep.maxTokens} tokens) while you were writing a tool call, so it was NOT run. Send it again in smaller pieces: for a large file, write_file a first part, then add the rest with edit_file or multi_edit; for many changes, use several smaller calls.`, display: 'Reply cut off: asked to split it up' }
              : { role: 'user', content: 'Your last reply was cut off at the output limit. Continue exactly where you stopped, without repeating what you already wrote.', display: 'Reply cut off: continuing' });
            ui.info(broken ? 'The reply was cut off at the output limit while writing a tool call; asking the model to split it up.' : 'The reply was cut off at the output limit; asking the model to continue.');
            continue;
          }
        }
        this.history.push({ role: 'assistant', content: res.content || null, tool_calls: res.toolCalls.length ? res.toolCalls : undefined });
        if (!res.toolCalls.length) {
          // A message queued during this reply is answered right away, in the same turn.
          if (this.hasQueued()) { continue; }
          // A project created during this turn (no package.json etc. when it started) gets its checks detected now.
          if (dirty && !checks.length) { checks = await this.loadChecks(); }
          const changedNow = [...this.track.changed];
          // A reproduction that failed before the fix must pass now; it goes first, as the most direct evidence.
          const repro = this.reproToRun();
          const withRepro = repro && scopeChecks([repro], changedNow).length ? [repro, ...checks] : checks;
          const scoped = dirty ? scopeChecks(withRepro, changedNow) : [];
          if (dirty && withRepro.length && !scoped.length) { dirty = false; ui.info('Only documentation changed: project checks skipped.'); }
          // The model already ran every check after its last change and they passed: no need to run them again.
          if (dirty && this.alreadyVerified(withRepro)) { dirty = false; }
          /** Checks still failing after the last allowed fix attempt: a review of that diff would only add noise. */
          let checksUnresolved = false;
          if (dirty && scoped.length && run.mode !== 'plan' && this.toolFor('run_command')) {
            dirty = false;
            // A fix attempt is verified with the tests related to the changed files first (fast feedback). A narrowed
            // run is never the verdict: when it passes, the full form runs before the turn may finish.
            const plan = checkRounds > 0 ? await this.narrowChecks(scoped) : scoped;
            const narrowed = plan.filter((c) => c.narrowed);
            if (narrowed.length) { ui.info(`Running the related tests first: ${narrowed.map(narrowedLabel).join(', ')}.`); }
            let outcome = await this.runChecks(plan, run, ui, signal, turn);
            if (outcome.status === 'passed' && narrowed.length) {
              ui.info(`Related tests passed; running the full suite before finishing: ${narrowed.map((c) => checkLabel(c.narrowed!.full.command)).join(', ')}.`);
              outcome = await this.runChecks(narrowed.map((c) => c.narrowed!.full), run, ui, signal, turn);
            }
            let failed = outcome.failed;
            // A fix attempt that leaves exactly the same failure behind is no progress: stop instead of retrying.
            let digest = failed ? digestCheckOutput(failed.name, failed.command, failed.output, CHECK_OUTPUT_CHARS) : '';
            let stuck = sameDigest(digest, lastDigest);
            // A narrowed failure that ends the retries: the full form (from that check on) gives the verdict instead.
            if (failed?.narrowed && (checkRounds >= maxCheckRounds || stuck)) {
              outcome = await this.runChecks(plan.slice(outcome.index).map((c) => c.narrowed?.full ?? c), run, ui, signal, turn);
              failed = outcome.failed;
              digest = failed ? digestCheckOutput(failed.name, failed.command, failed.output, CHECK_OUTPUT_CHARS) : '';
              stuck = sameDigest(digest, lastDigest);
            }
            lastDigest = digest;
            if (outcome.status === 'passed') { ui.info(`Project checks passed: ${scoped.map((c) => c.name).join(', ')}.`); }
            if (failed) {
              if (checkRounds < maxCheckRounds && !stuck) {
                checkRounds++;
                if (checkRounds >= 2 && this.autoTurn) { autoMove(this.autoTurn.escalate(), `the checks failed ${checkRounds} times in a row`); }
                this.history.push({ role: 'user', content: checkFailureMessage(digest, checkRounds, maxCheckRounds), display: `Checks failed: ${failed.name}` });
                continue;
              }
              checksUnresolved = true;
              if (this.autoTurn) { this.autoTurn.bad = true; }
              ui.info(stuck
                ? `Project checks are still failing (${failed.name}: ${failed.command}) with the same errors after the last fix attempt, so no more automatic retries. Review the output above.`
                : `Project checks are still failing (${failed.name}: ${failed.command}) after ${maxCheckRounds} fix attempts. Review the output above.`);
            }
          }
          // A reproduction whose bug shows only in its output: the model must run it again after its last change.
          if (!reproNudged && this.diag?.unlocked && this.diag.repro && !this.diag.repro.failedBefore && this.track.changed.size && !this.ranAfterLastChange(this.diag.repro.command)) {
            reproNudged = true;
            this.history.push({ role: 'user', content: `Before you finish: ${rerunHint(this.diag.repro.command)} and confirm from its output that the bug is gone. If it is not, the diagnosis was wrong: investigate again.`, display: 'Asked to re-run the reproduction' });
            continue;
          }
          // Source code changed and nothing called it since: existing tests passing is weak evidence (snippet.ts).
          // With the request as a numbered checklist, so a several-part request gets every part checked (requestChecklist.ts).
          const request = this.turnRequest(turn);
          const tryIt = !triedNudged && !checksUnresolved ? this.tryItNeed(run, request) : undefined;
          if (tryIt) {
            triedNudged = true;
            ui.info(tryIt === 'try' ? 'Asking the agent to try the changed code with run_snippet before finishing.' : 'Asking the agent to check the request point by point before finishing.');
            this.history.push({ role: 'user', content: tryIt === 'try' ? TRY_IT_MESSAGE + checklistText(request) : CHECKLIST_MESSAGE + checklistText(request), display: tryIt === 'try' ? 'Asked to try the change' : 'Asked to check every part of the request' });
            continue;
          }
          // A question answered from a first read: once, confirm it by running the code or following each helper.
          if (!answerNudged && this.wantsAnswerCheck(run, request)) {
            answerNudged = true;
            ui.info('Asking the agent to confirm its answer from the code before finishing.');
            this.history.push({ role: 'user', content: CONFIRM_ANSWER_MESSAGE, display: 'Asked to confirm the answer' });
            continue;
          }
          // A turn that changed code: the request's rules must be listed and each proven after the last change (requirements.ts).
          if (this.reqs && run.mode !== 'plan' && !checksUnresolved && this.changedCode()) {
            const nudge = this.reqs.nextNudge();
            if (nudge) {
              ui.info(`${nudge.display}.`);
              this.history.push({ role: 'user', content: nudge.content, display: nudge.display });
              continue;
            }
          }
          // Once per turn that changed files: a fresh-context review of the diff; issues go back to the model (selfReview.ts).
          if (!reviewed && !checksUnresolved && shouldSelfReview(this.deps.selfReview?.(), run.effort, run.mode, !!this.deps.subagent, this.track.abs.size)) {
            reviewed = true;
            const reviewer = this.autoTurn?.reviewer();
            if (reviewer) { ui.info(`Auto: ${reviewer} reviews the changes, so the author does not check its own work.`); }
            const issues = await selfReview({ deps: this.deps, run: reviewer ? { ...run, model: reviewer } : run, turn, turnHistory: this.history.slice(this.turnStarts[turn]), files: [...this.track.abs], ui, signal });
            if (issues) { this.history.push(issues); continue; }
          }
          // Ending a working turn with steps still open leaves the list (and the UI) stuck on a step: ask once to settle it.
          if (!todoEndNudged && toolRounds > 0 && !this.deps.subagent && run.mode !== 'plan') {
            const { todos } = this.todoState();
            if (todos && unfinishedTodos(todos).length) {
              todoEndNudged = true;
              this.history.push({ role: 'user', content: todoEndReminder(todos), display: 'Task list has unfinished steps: asked to update it' });
              continue;
            }
          }
          const stop = await this.deps.guard?.onStop?.(signal);
          if (!stop?.blocked || stopContinues >= MAX_STOP_CONTINUES) { this.settleDiagnosis(); this.reportVerification(ui); return; }
          stopContinues++;
          this.history.push({ role: 'user', content: `A Stop hook asked you to continue: ${stop.reason ?? 'the task is not finished'}`, display: 'Stop hook: continue' });
          continue;
        }
        // Plan first: the turn's first file-changing calls are held (not run) until a task list exists (planFirst.ts).
        // A call that diagnose-first locks is left to that lock (decided when the call runs, since a record_diagnosis
        // earlier in the same response may unlock it), so it does not use up the plan-first gate.
        const before = this.history.slice(this.turnStarts[turn], this.history.length - 1);
        const held = new Set<string>();
        res.toolCalls.forEach((tc, j) => {
          const tool = this.toolFor(tc.function.name);
          const isEdit = tool?.kind === 'edit' && isAllowed(this.syncMode(run), tool.kind) && !this.diagnosisBlocks(tc);
          if (planGate.shouldHold(isEdit, before, res.toolCalls.slice(0, j))) { held.add(tc.id); }
        });
        planGate.endRound();
        if (held.size) { ui.info('Plan first: the agent was asked to write a task list before changing files.'); }
        // A call the loop guard already escalated is refused instead of run again (loopGuard.ts).
        const refused = new Set(res.toolCalls.filter((tc) => !held.has(tc.id) && loop.blocks(tc.function.name, tc.function.arguments)).map((tc) => tc.id));
        const diagHeld = new Set<string>();
        const exec = (tc: ToolCall) => {
          if (held.has(tc.id)) { return Promise.resolve(this.holdForPlan(tc, ui)); }
          if (!refused.has(tc.id) && this.diagnosisBlocks(tc)) {
            diagHeld.add(tc.id);
            held.add(tc.id);
            return Promise.resolve(this.holdForDiagnosis(tc, ui));
          }
          return refused.has(tc.id) ? Promise.resolve(loop.block(tc.function.name))
            : this.execTool(tc.id, tc.function.name, tc.function.arguments, run, ui, signal, turn);
        };
        for (const batch of planBatches(res.toolCalls, (tc) => this.parallelSafe(tc, run.mode), MAX_PARALLEL_TOOLS)) {
          // Changes from before this batch (the user typing, a background agent) are not this batch's doing.
          if (feed) { cursor = feed.cursor(); }
          const results = batch.length === 1 ? [await exec(batch[0])] : await Promise.all(batch.map(exec));
          const mayChange = batch.some((tc) => this.mayChangeFiles(tc, run.mode));
          const seen = feed ? await feed.changedSince(cursor, mayChange) : undefined;
          if (seen) { cursor = seen.cursor; }
          // The feed is workspace-wide (the user saving, other chats, git): a batch of reads and searches cannot have
          // caused what it saw, so those changes are not this turn's and must not trigger checks, review or a summary.
          const external = [...(mayChange ? seen?.paths ?? [] : []), ...this.takePending()];
          if (external.length) { dirty = true; this.noteChanged(external); }
          batch.forEach((tc, j) => {
            // A held or refused call did not run: it is neither a failure or repeat for the loop guard nor a change.
            if (held.has(tc.id) || refused.has(tc.id)) { this.history.push({ role: 'tool', tool_call_id: tc.id, content: results[j] }); return; }
            const loopNudge = loop.observe(tc.function.name, tc.function.arguments, results[j], this.toolFor(tc.function.name)?.kind);
            if (loopNudge && this.autoTurn) { autoMove(this.autoTurn.escalate(), 'the agent started repeating itself'); }
            const lockNote = this.noteDiagnosisRun(tc, results[j], external);
            // Many commands in a row without a file change: once per turn, ask the agent to decide (shellTraps.ts).
            let probeNote = '';
            if (this.toolFor(tc.function.name)?.kind === 'edit' || external.length) { probes = 0; }
            else if (tc.function.name === 'run_command' || tc.function.name === SNIPPET_TOOL) {
              probes++;
              if (probes === MANY_PROBES && !probeNoted) { probeNoted = true; probeNote = `\n\n${PROBE_LOOP_NOTE}`; ui.info('Asked the agent to stop probing and decide.'); }
            }
            const body = results[j] + lockNote + probeNote;
            // A re-read that returned exactly the latest earlier copy is stored as a pointer to it (compaction.ts).
            const stored = (tc.function.name === 'read_file' && !loopNudge && unchangedReadNote(this.history, tc.function.arguments, body)) || body;
            this.history.push({ role: 'tool', tool_call_id: tc.id, content: withNudge(stored, loopNudge, (t) => ui.info(t)) });
            // A command that changed files (a formatter, a code generator) is a change, not a check.
            if (this.noteResult(tc.function.name, tc.function.arguments, results[j], external.length > 0)) { dirty = true; }
          });
        }
        toolRounds++;
        if (diagHeld.size && this.diag) {
          this.diag.holds++;
          ui.info('Diagnose first: source changes are held until the agent proves the root cause of the bug.');
          if (this.diag.holds >= MAX_HOLDS) {
            ui.info(`Stopped: the agent tried to change code ${this.diag.holds} times without proving the root cause. Give it more detail (steps to reproduce, expected behaviour, logs) and send your message to continue, or turn off infraonAssistant.diagnoseFirst.`);
            this.reportVerification(ui);
            return;
          }
        }
        // The task list went stale (many rounds without todo_write): remind the model inside the last tool result.
        const nudge = [this.todoNudge(), withNudge('', loop.endRound(), (t) => ui.info(t)).trim()].filter(Boolean).join('\n\n');
        if (nudge) {
          const last = this.history[this.history.length - 1];
          if (last?.role === 'tool') { last.content = `${last.content ?? ''}\n\n${nudge}`; }
        }
        if (refused.size) { ui.info('The agent tried the same call again after being told to stop; it was not run.'); }
        if (loop.stuck) {
          if (this.autoTurn) { this.autoTurn.bad = true; }
          ui.info('Stopped: the agent kept repeating the same call even after it was blocked. Tell it what to look at next, then send your message to continue.');
          this.reportVerification(ui);
          return;
        }
      }
      // Hitting the round limit also ends the turn: settle open steps on the next turn, as a normal ending would.
      // The reminder goes into the last tool result (as todoNudge does), so no extra user message is added.
      let openSteps = 0;
      if (!this.deps.subagent && run.mode !== 'plan') {
        const { todos } = this.todoState();
        const last = this.history[this.history.length - 1];
        openSteps = todos ? unfinishedTodos(todos).length : 0;
        if (todos && openSteps && last?.role === 'tool') { last.content = `${last.content ?? ''}\n\n<system-reminder>${todoEndReminder(todos)}</system-reminder>`; }
      }
      this.settleDiagnosis();
      ui.info(`Stopped after ${ep.maxIterations} tool rounds${openSteps ? ` with ${openSteps} task step${openSteps === 1 ? '' : 's'} still open` : ''}. Send "continue" to let the agent carry on (or raise Max Iterations in settings).`);
      this.reportVerification(ui);
    } catch (e: any) {
      if (e.message !== 'Cancelled') { throw e; }
      this.closeDanglingToolCalls();
      ui.info('Cancelled.');
    } finally {
      this.lastChanged = [...this.track.abs];
      const u = this.contextUsage();
      ui.usage?.(u.used, u.limit);
    }
  }

  /**
   * Whether a call may run at the same time as its neighbours from the same response: it must not change
   * anything (reads, searches, read-only MCP tools, read-only shell commands) or be a sub-agent launch.
   * Edits, other commands, questions and plan/todo updates run alone, in the order the model sent them.
   */
  protected parallelSafe(tc: ToolCall, mode: Mode): boolean {
    const name = tc.function.name;
    if (name === AGENT_TOOL || name === SKILL_TOOL || name === LOAD_TOOLS) { return true; }
    const tool = this.toolFor(name);
    if (!tool || !isAllowed(mode, tool.kind)) { return false; }
    if (tool.kind === 'read') { return true; }
    if (name !== 'run_command') { return false; }
    try { return isReadOnlyCommand(String(JSON.parse(tc.function.arguments || '{}').command ?? '')); } catch { return false; }
  }

  /** What this turn changed, and what was checked after the latest change. */
  private track: { changed: Set<string>; abs: Set<string>; verified: Array<{ label: string; ok: boolean }> } = { changed: new Set(), abs: new Set(), verified: [] };

  /** Files changed by something other than an edit tool (a command, a sub-agent): they count, and reset the evidence. */
  private noteChanged(absPaths: string[]): void {
    for (const abs of absPaths) {
      this.track.abs.add(path.resolve(abs));
      this.track.changed.add(this.displayPath(abs));
    }
    this.track.verified = [];
    this.reqs?.changed();
  }

  /** Whether this turn changed anything besides documentation (a tool name stands for a change with no path). */
  private changedCode(): boolean {
    return [...this.track.changed].some((f) => !DOC_FILE.test(f));
  }

  /** A path for the summary: relative to the workspace root when inside it, with forward slashes. */
  private displayPath(abs: string): string {
    const rel = path.relative(path.resolve(this.deps.root), path.resolve(abs));
    return (rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : abs).replace(/\\/g, '/');
  }

  /** Whether running this call can change files in ways the agent does not see directly (commands, sub-agents). */
  private mayChangeFiles(tc: ToolCall, mode: Mode): boolean {
    const name = tc.function.name;
    if (name === AGENT_TOOL) { return true; }
    const tool = this.toolFor(name);
    if (!tool || tool.kind === 'read' || tool.kind === 'meta' || tool.kind === 'edit') { return false; }
    if (name === 'run_command') {
      try { return !isReadOnlyCommand(String(JSON.parse(tc.function.arguments || '{}').command ?? '')); } catch { return true; }
    }
    return isAllowed(mode, tool.kind);
  }

  /**
   * Which end-of-turn reminder a turn that changed source code needs, if any: 'try' (TRY_IT_MESSAGE) when no snippet
   * ran since its last change, 'checklist' (CHECKLIST_MESSAGE) when one did but the request has several parts. Only
   * for a main agent outside plan mode, above low effort, with run_snippet available. Both carry the checklist.
   */
  private tryItNeed(run: RunOptions, request: string): 'try' | 'checklist' | undefined {
    if (this.deps.subagent || run.mode === 'plan' || run.effort === 'low' || !this.toolFor(SNIPPET_TOOL)) { return undefined; }
    if (!changedSource([...this.track.changed])) { return undefined; }
    if (!this.track.verified.some((v) => v.label === SNIPPET_TOOL)) { return 'try'; }
    // Already tried: a several-part request still gets its checklist once (a part not tried is the usual miss).
    return requirementList(request).length >= 2 ? 'checklist' : undefined;
  }

  /**
   * Whether a question turn should confirm its answer (CONFIRM_ANSWER_MESSAGE): a main agent outside plan mode, above
   * low effort, with run_snippet available, on a request that reads as a question, that changed no source code and
   * ran no command or snippet this turn.
   */
  private wantsAnswerCheck(run: RunOptions, request: string): boolean {
    if (this.deps.subagent || run.mode === 'plan' || run.effort === 'low' || !this.toolFor(SNIPPET_TOOL)) { return false; }
    if (!looksLikeQuestion(request) || changedSource([...this.track.changed])) { return false; }
    const turnCalls = this.history.slice(this.turnStarts[this.turnStarts.length - 1]).flatMap((m) => m.tool_calls ?? []);
    return !turnCalls.some((tc) => tc.function.name === SNIPPET_TOOL || tc.function.name === 'run_command');
  }

  /** The user's words that started this turn. */
  private turnRequest(turn: number): string {
    const first = this.history[this.turnStarts[turn]];
    return first && first.role === 'user' && typeof first.content === 'string' ? first.content : '';
  }

  /** Every project check already ran, and passed, after the last change. */
  private alreadyVerified(checks: CheckCommand[]): boolean {
    const passed = (cmd: string) => this.track.verified.some((v) => v.ok && v.label === commandKey(cmd, this.deps.root));
    // Only the full commands count: a run limited to related tests is never the verdict.
    return checks.length > 0 && checks.every((c) => passed(c.command));
  }

  /**
   * Records a tool result for the turn's verification summary. Returns true when it changed a file.
   * A change resets the evidence: only checks that ran after the latest change count.
   */
  private noteResult(name: string, rawArgs: string, result: string, changedFiles = false): boolean {
    if (/^(ERROR|DENIED|BLOCKED)/.test(result)) { return false; }
    let args: any = {};
    try { args = JSON.parse(rawArgs || '{}'); } catch { /* ignore */ }
    if (this.toolFor(name)?.kind === 'edit') {
      if (typeof args.path === 'string' && args.path) {
        const abs = path.resolve(this.deps.root, args.path);
        this.track.abs.add(abs);
        this.track.changed.add(this.displayPath(abs));
      } else { this.track.changed.add(name); }
      this.track.verified = [];
      this.reqs?.changed();
      return true;
    }
    if (name === 'run_command' && typeof args.command === 'string' && !changedFiles) {
      this.reqs?.noteRun(args.command, exitCodeOf(result));
      const label = commandKey(args.command, this.deps.root);
      this.track.verified = this.track.verified.filter((v) => v.label !== label);
      this.track.verified.push({ label, ok: exitCodeOf(result) === 0 });
    } else if (name === SNIPPET_TOOL && !changedFiles) {
      // The change was tried. A failing snippet is still evidence (it usually means the agent found something to fix).
      this.track.verified = this.track.verified.filter((v) => v.label !== SNIPPET_TOOL);
      this.track.verified.push({ label: SNIPPET_TOOL, ok: exitCodeOf(result) === 0 });
    } else if (name === 'get_diagnostics') {
      this.track.verified = this.track.verified.filter((v) => v.label !== 'diagnostics');
      this.track.verified.push({ label: 'diagnostics', ok: !/\[Error\]/.test(result) });
    }
    return false;
  }

  /** Tells the user, after a turn that changed files, what was checked after the last change, or that nothing was. */
  private reportVerification(ui: AgentUi): void {
    const { changed, verified } = this.track;
    if (!changed.size || this.deps.subagent) { return; }
    const files = `Changed ${changed.size} file${changed.size === 1 ? '' : 's'}`;
    const docsOnly = [...changed].every((f) => DOC_FILE.test(f));
    const summary = verified.length
      ? `${files}. Checked after the last change: ${verified.map((v) => `${v.ok ? '✓' : '✗'} ${v.label}`).join(' · ')}`
      : docsOnly ? `${files} (documentation only; no checks needed).`
        : `${files}. Not verified: no build, test, lint or diagnostics check ran after the last change.`;
    ui.verification?.({ changed: [...changed], checks: verified.map((v) => ({ ...v })) });
    const reqs = this.reqs?.summary();
    ui.info(reqs ? `${summary}\n${reqs}` : summary);
  }

  /** The project's checks; sub-agents skip them (the parent checks the combined result). */
  private async loadChecks(): Promise<CheckCommand[]> {
    if (this.deps.subagent || !this.deps.checks) { return []; }
    try { return (await this.deps.checks()).filter((c) => c && typeof c.command === 'string' && c.command.trim()); } catch { return []; }
  }

  /** The repo map section (repoMap.ts), once per turn so every request of the turn sends the same system prompt. */
  private async loadRepoMap(): Promise<string> {
    try { return (await this.deps.repoMap?.()) ?? ''; } catch { return ''; }
  }

  /**
   * Runs the checks in order through run_command, so permission rules, approvals, hooks and the audit log apply.
   * Stops at the first failure and returns it (with its index), or at the first check the user declined to run.
   */
  private async runChecks(checks: CheckCommand[], run: RunOptions, ui: AgentUi, signal: AbortSignal, turn: number): Promise<CheckOutcome> {
    for (let i = 0; i < checks.length; i++) {
      const c = checks[i];
      const id = `check_${turn}_${i}_${Date.now().toString(36)}`;
      // A snippet reproduction runs its script again, through run_snippet (approvals and rules apply the same way).
      const out = c.snippet
        ? await this.execTool(id, SNIPPET_TOOL, JSON.stringify({ language: c.snippet.language, code: c.snippet.code, timeout_seconds: c.timeoutSeconds }), run, ui, signal, turn)
        : await this.execTool(id, 'run_command', JSON.stringify({ command: c.command, timeout_seconds: c.timeoutSeconds }), run, ui, signal, turn);
      if (c.snippet) {
        if (!NOT_RUN.test(out) && !out.startsWith('ERROR')) {
          // It counts as the reproduction run and as trying the change with a snippet (no extra reminder needed).
          for (const label of [commandKey(c.command, this.deps.root), SNIPPET_TOOL]) {
            this.track.verified = this.track.verified.filter((v) => v.label !== label);
            this.track.verified.push({ label, ok: exitCodeOf(out) === 0 });
          }
        }
      } else if (!c.narrowed) {
        // A narrowed run is no evidence for the verification summary: only the full check counts there.
        this.noteResult('run_command', JSON.stringify({ command: c.command }), out);
      }
      if (NOT_RUN.test(out)) { ui.info(`Project checks skipped (${c.name} was not run).`); return { status: 'skipped', index: i }; }
      if (exitCodeOf(out) !== 0) { return { status: 'failed', index: i, failed: { name: c.name, command: c.command, output: out, narrowed: !!c.narrowed } }; }
    }
    return { status: 'passed', index: checks.length };
  }

  /**
   * The checks, each test check that has a related form narrowed to this turn's changed files (checks.ts narrowCheck);
   * a check whose mapping is uncertain stays full. pytest and node --test map to the project's test files.
   */
  private async narrowChecks(checks: CheckCommand[]): Promise<CheckCommand[]> {
    const changed = [...this.track.changed];
    return Promise.all(checks.map(async (c) => {
      if (!c.related) { return c; }
      const testFiles = c.related.testGlobs ? await findTestFiles(this.deps.root, c.related.testGlobs).catch(() => []) : [];
      return narrowCheck(c, changed, testFiles) ?? c;
    }));
  }

  private hasQueued(): boolean {
    const items = this.pendingInput?.() ?? [];
    if (!items.length) { return false; }
    this.queuedBuffer.push(...items);
    return true;
  }

  private queuedBuffer: QueuedInput[] = [];

  /** Appends messages the user sent mid-turn after the latest tool results, so the next model call sees them. */
  private injectQueued(ui: AgentUi): void {
    const all = [...this.queuedBuffer.splice(0), ...(this.pendingInput?.() ?? [])];
    if (!all.length) { return; }
    // Messages from other agents are handed over as they are; only the user's are framed as "the user sent this".
    const agents = all.filter((q) => q.agent);
    const items = all.filter((q) => !q.agent);
    if (agents.length) { this.history.push({ role: 'user', content: agents.map((q) => q.text).join('\n\n'), display: agents.map((q) => q.display).join('\n\n'), at: Date.now() }); }
    if (items.length) {
      this.history.push({ role: 'user', content: queuedMessageText(items.map((q) => q.text)), display: items.map((q) => q.display).join('\n\n'), at: Date.now() });
      this.turnRequestText += `\n\n${items.map((q) => q.text).join('\n\n')}`;
    }
    ui.userInjected?.(all);
  }

  /** After a cancel, every assistant tool_call must still have a tool reply or the next request is invalid. */
  private closeDanglingToolCalls(): void {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const m = this.history[i];
      if (m.role !== 'assistant') { continue; }
      const answered = new Set(this.history.slice(i + 1).filter((x) => x.role === 'tool').map((x) => x.tool_call_id));
      for (const tc of m.tool_calls ?? []) {
        if (!answered.has(tc.id)) { this.history.push({ role: 'tool', tool_call_id: tc.id, content: 'Cancelled by user.' }); }
      }
      return;
    }
  }

  /** The agent tool: hands the task to the session runtime (tracked sub-agent), or runs it inline as a fallback. */
  private async execTask(id: string, rawArgs: string, run: RunOptions, ui: AgentUi, signal: AbortSignal): Promise<string> {
    let args: { description?: string; prompt?: string; subagent_type?: string; run_in_background?: boolean } = {};
    try { args = JSON.parse(rawArgs || '{}'); } catch { /* reported below */ }
    const title = String(args.description ?? 'Sub-agent task').trim() || 'Sub-agent task';
    const type = typeof args.subagent_type === 'string' && args.subagent_type.trim() ? args.subagent_type.trim() : DEFAULT_AGENT_TYPE;
    const background = args.run_in_background === true;
    ui.toolStart(id, AGENT_TOOL, 'meta', rawArgs, `Agent (${type}): ${title}${background ? ' · background' : ''}`);
    const finish = (ok: boolean, text: string): string => { ui.toolEnd(id, ok, text.slice(0, 4000)); return text; };
    const prompt = String(args.prompt ?? '').trim();
    if (this.deps.subagent) { return finish(false, 'ERROR: sub-agents cannot start further sub-agents.'); }
    if (!prompt) { return finish(false, 'ERROR: prompt must be a non-empty string.'); }
    if (this.deps.spawn) {
      try {
        const r = await this.deps.spawn({ parentToolId: id, description: title, prompt, type, background, settings: { ...run }, signal, history: this.history });
        // A foreground sub-agent's changes are this turn's changes: they must be checked before the turn ends.
        if (r.changed?.length) { this.markExternalChanges(r.changed); }
        return finish(r.ok, r.text);
      } catch (e: any) {
        if (e.message === 'Cancelled') { ui.toolEnd(id, false, 'Cancelled'); throw e; }
        return finish(false, `ERROR: ${e.message ?? e}`);
      }
    }

    const child = new Agent({
      ...this.deps, subagent: true, snapshot: undefined, restore: undefined, spawn: undefined, sendToAgent: undefined, agentControl: undefined, fileGuard: undefined,
      extraSystem: 'You have read-only tools: you cannot modify files or run commands.',
      tools: () => this.deps.tools().filter((t) => t.kind === 'read'),
    });
    const childUi: AgentUi = {
      token: () => {}, info: () => {}, approve: async () => false,
      toolStart: (_i, _n, _k, _a, detail) => ui.subProgress?.(id, detail),
      toolEnd: () => {},
    };
    const onAbort = () => child.cancel();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const effort = run.effort === 'max' ? 'high' : run.effort;
      await raceAbort(child.send(prompt, { mode: 'auto', effort, model: run.model }, childUi), signal);
      const last = child.history[child.history.length - 1];
      const report = last?.role === 'assistant' && last.content ? last.content.trim() : '';
      return report ? finish(true, report) : finish(false, 'The sub-agent finished without a final report (it may have hit its step limit). Try a narrower task.');
    } catch (e: any) {
      if (e.message === 'Cancelled') { ui.toolEnd(id, false, 'Cancelled'); throw e; }
      return finish(false, `ERROR: sub-agent failed: ${e.message ?? e}`);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** skill: returns a skill's full instructions for the model to follow (Claude-style progressive loading). */
  private async execSkill(id: string, rawArgs: string, ui: AgentUi): Promise<string> {
    let args: { name?: string; args?: string } = {};
    try { args = JSON.parse(rawArgs || '{}'); } catch { /* reported below */ }
    const name = String(args.name ?? '').trim();
    ui.toolStart(id, SKILL_TOOL, 'meta', rawArgs, `Using skill: ${name || '?'}`);
    const finish = (ok: boolean, text: string): string => { ui.toolEnd(id, ok, ok ? `Loaded skill "${name}"` : text); return text; };
    const all = this.deps.skills?.() ?? [];
    const s = findSkill(all, name);
    if (!s) { return finish(false, `ERROR: no skill named "${name}". Available: ${all.filter((x) => x.modelInvocable).map((x) => x.name).join(', ') || 'none'}.`); }
    if (!s.modelInvocable) { return finish(false, `ERROR: the skill "${s.name}" can only be started by the user (/${s.name}). Tell the user they can run it.`); }
    // Loaded earlier (by this tool or a /name the user typed) and still in the history: point back instead of repeating it.
    if (skillLoaded(this.history, s.name)) { return finish(true, `Skill "${s.name}" is already loaded earlier in this conversation. Keep following those instructions.`); }
    let env = '';
    // A failed requirements check must never block the skill: it only loses the hints.
    if (s.requires?.length && this.deps.skillEnvironment) { try { env = await this.deps.skillEnvironment(s); } catch { /* no hints */ } }
    return finish(true, `Skill "${s.name}" loaded. Follow these instructions to complete the user's request:\n\n${expandSkill(s, String(args.args ?? ''))}${env}`);
  }

  /**
   * The latest valid task list in the conversation and how many tool rounds the model has done since writing it.
   * Read from the history, so it also holds for a restored session.
   */
  todoState(): { todos?: TodoInput[]; rounds: number } {
    let rounds = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const m = this.history[i];
      if (m.role !== 'assistant' || !m.tool_calls?.length) { continue; }
      const tc = [...m.tool_calls].reverse().find((c) => c.function.name === TODO_TOOL);
      if (tc) {
        let args: unknown = {};
        try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* invalid: keep looking further back */ }
        const v = validateTodos(args);
        if (v.todos) { return { todos: v.todos, rounds }; }
      }
      rounds++;
    }
    return { rounds };
  }

  /** A reminder to append to this round's last tool result when the task list has gone stale, else ''. */
  private todoNudge(): string {
    if (this.deps.subagent) { return ''; }
    const { todos, rounds } = this.todoState();
    if (!todos || !unfinishedTodos(todos).length || rounds === 0 || rounds % TODO_REMINDER_ROUNDS !== 0) { return ''; }
    return todoReminder(todos, rounds);
  }

  /**
   * Decides at the start of a turn whether diagnose-first applies (diagnosis.ts): a new bug report starts a fresh lock;
   * a lock whose bug is not proven fixed carries into the next few turns; otherwise there is none. `typed`: the user's text.
   */
  private startDiagnosis(typed: string): void {
    const setting = this.deps.subagent ? undefined : this.deps.diagnoseFirst?.();
    if (!setting || setting === 'off') { this.diag = undefined; return; }
    if (looksLikeBugReport(typed)) { this.diag = new DiagnosisState(); return; }
    if (this.diag && !this.diag.carryOver(typed)) { this.diag = undefined; }
  }

  /** Whether diagnose-first holds this call: a source-file change, or a sub-agent that can write, before the diagnosis. */
  private diagnosisBlocks(tc: ToolCall): boolean {
    const d = this.diag;
    if (!d || d.unlocked) { return false; }
    let args: any = {};
    try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* an edit with broken arguments is still held */ }
    if (tc.function.name === AGENT_TOOL) {
      const name = typeof args.subagent_type === 'string' && args.subagent_type.trim() ? args.subagent_type.trim() : DEFAULT_AGENT_TYPE;
      const type = (this.deps.agentTypes?.() ?? BUILTIN_AGENT_TYPES).find((t) => t.name === name);
      return d.blocks({ args, isAgentLaunch: true, readOnlyAgent: !!type?.readOnly });
    }
    return d.blocks({ name: tc.function.name, kind: this.toolFor(tc.function.name)?.kind, args });
  }

  /** A change held by diagnose-first: shown as not run, and the model is told what is missing. */
  private holdForDiagnosis(tc: ToolCall, ui: AgentUi): string {
    const tool = this.toolFor(tc.function.name);
    let detail = tc.function.name;
    try { detail = relativizePaths(tool?.describe(JSON.parse(tc.function.arguments || '{}')) ?? detail, this.deps.root); } catch { /* keep the name */ }
    ui.toolStart(tc.id, tc.function.name, tool?.kind ?? 'edit', tc.function.arguments, detail);
    ui.toolEnd(tc.id, false, 'Not run yet: diagnose first (prove the root cause, then change code)');
    return holdMessage(tc.function.name, (this.diag?.holds ?? 0) + 1, this.diag?.lastProblem);
  }

  /**
   * Records a finished run_command for the diagnosis (which reproductions really ran, and how they exited). Returns a
   * note for its result when the command changed source files while they are locked: commands must not get around it.
   */
  private noteDiagnosisRun(tc: ToolCall, result: string, external: string[]): string {
    const d = this.diag;
    if (!d || /^(ERROR|DENIED|BLOCKED)/.test(result)) { return ''; }
    if (tc.function.name === SNIPPET_TOOL) { return this.noteDiagnosisSnippet(d, tc, result); }
    if (tc.function.name !== 'run_command') { return ''; }
    let command = '', cwd: string | undefined;
    try {
      const a = JSON.parse(tc.function.arguments || '{}');
      command = String(a.command ?? '');
      cwd = typeof a.cwd === 'string' && a.cwd.trim() ? a.cwd.trim() : undefined;
    } catch { return ''; }
    if (!command.trim()) { return ''; }
    // The folder counts: `node t.js` run in "app" is the same run as `cd app; node t.js` (diagnosis.ts runKey).
    d.noteRun(command, exitCodeOf(result), cwd);
    const source = external.map((p) => this.displayPath(p)).filter((p) => !isReproductionPath(p));
    if (d.unlocked || !source.length) { return ''; }
    return `\n\nNOTE (diagnose first): this command changed ${source.slice(0, 5).join(', ')} while source files are locked. Do not change code through commands before ${DIAGNOSIS_TOOL} is accepted; if that was not intended, undo it.`;
  }

  /**
   * A run_snippet run during a bug fix: recorded as `snippet#N` so the model can cite it as its reproduction, and as
   * a run of that id for "ran after the last change". While the lock is on, the result tells the model the id.
   */
  private noteDiagnosisSnippet(d: DiagnosisState, tc: ToolCall, result: string): string {
    let args: any = {};
    try { args = JSON.parse(tc.function.arguments || '{}'); } catch { return ''; }
    if (typeof args.code !== 'string' || !args.code.trim()) { return ''; }
    const id = d.noteSnippet({ language: args.language === 'python' ? 'python' : 'node', code: args.code }, exitCodeOf(result));
    const label = commandKey(id, this.deps.root);
    this.track.verified = this.track.verified.filter((v) => v.label !== label);
    this.track.verified.push({ label, ok: exitCodeOf(result) === 0 });
    return d.unlocked ? '' : `\n\n(diagnose first) This run is recorded as \`${id}\`. If it shows the bug, pass "${id}" as reproduction.command to ${DIAGNOSIS_TOOL}.`;
  }

  /** record_diagnosis: checks the diagnosis against this session and unlocks source changes when it holds up. */
  private async execDiagnosis(id: string, rawArgs: string, ui: AgentUi): Promise<string> {
    ui.toolStart(id, DIAGNOSIS_TOOL, 'meta', rawArgs, 'Recorded the diagnosis');
    const finish = (ok: boolean, text: string): string => { ui.toolEnd(id, ok, text.slice(0, 4000)); return text; };
    const d = this.diag;
    if (!d || this.deps.subagent) { return finish(false, 'ERROR: no bug fix is in progress, so there is nothing to unlock. Continue the task.'); }
    let args: unknown = {};
    try { args = JSON.parse(rawArgs || '{}'); } catch { return finish(false, `ERROR: the arguments were not valid JSON. Call ${DIAGNOSIS_TOOL} again.`); }
    const verdict = await evaluateDiagnosis(args, {
      root: this.deps.root, roots: this.deps.roots?.(), wasRead: (abs) => this.reads.has(abs), runs: d.runs, userConsulted: d.userConsulted,
    });
    d.apply(verdict);
    if (verdict.status === 'accepted') { ui.info('Root cause recorded: source changes are unlocked.'); }
    return finish(verdict.status === 'accepted', verdictMessage(verdict));
  }

  /** record_requirements: checks the quotes against the request and records the checklist (requirements.ts). */
  private execRequirements(id: string, rawArgs: string, ui: AgentUi): string {
    const finish = (ok: boolean, text: string): string => { ui.toolEnd(id, ok, text.slice(0, 4000)); return text; };
    let args: unknown = {};
    let parsed = true;
    try { args = JSON.parse(rawArgs || '{}'); } catch { parsed = false; }
    const n = Array.isArray((args as any)?.items) ? (args as any).items.length : 0;
    ui.toolStart(id, REQUIREMENTS_TOOL, 'meta', rawArgs, `Recorded ${n} requirement${n === 1 ? '' : 's'}`);
    if (!this.reqs) { return finish(false, 'ERROR: no requirement checklist is needed now. Continue the task.'); }
    if (!parsed) { return finish(false, `ERROR: the arguments were not valid JSON. Call ${REQUIREMENTS_TOOL} again.`); }
    const v = validateRequirements(args, this.turnRequestText);
    if ('error' in v) { return finish(false, `ERROR: ${v.error}. Call ${REQUIREMENTS_TOOL} again with the full corrected list.`); }
    this.reqs.record(v.items);
    return finish(true, acceptedMessage(v.items, v.warnings));
  }

  /** The reproduction as a check, while it failed before the fix: it must pass now. */
  private reproToRun(): CheckCommand | undefined {
    const d = this.diag;
    if (!d?.unlocked || !d.repro?.failedBefore || this.deps.subagent) { return undefined; }
    // A snippet reproduction re-runs its script; one whose script is no longer known cannot be re-run as a check.
    if (SNIPPET_ID.test(d.repro.command)) {
      const script = d.snippets.get(d.repro.command);
      return script ? reproCheck(d.repro.command, script) : undefined;
    }
    return reproCheck(d.repro.command);
  }

  /** Whether this command ran (and, with mustPass, passed) after the latest change: every change resets the evidence. */
  private ranAfterLastChange(command: string, mustPass = false): boolean {
    return this.track.verified.some((v) => v.label === commandKey(command, this.deps.root) && (!mustPass || v.ok));
  }

  /** End of a turn: the bug is shown fixed when its reproduction ran (and, if it failed before, passed) after the last change. */
  private settleDiagnosis(): void {
    const d = this.diag;
    if (!d?.unlocked || !d.repro || !this.track.changed.size) { return; }
    if (this.ranAfterLastChange(d.repro.command, d.repro.failedBefore)) { d.verified = true; }
  }

  /** A file change held by plan-first: shown as not run, and the model is told to write its task list first. */
  private holdForPlan(tc: ToolCall, ui: AgentUi): string {
    const tool = this.toolFor(tc.function.name);
    let detail = tc.function.name;
    try { detail = relativizePaths(tool?.describe(JSON.parse(tc.function.arguments || '{}')) ?? detail, this.deps.root); } catch { /* keep the name */ }
    ui.toolStart(tc.id, tc.function.name, tool?.kind ?? 'edit', tc.function.arguments, detail);
    ui.toolEnd(tc.id, false, 'Not run yet: plan first (write the task list, then change files)');
    return planFirstMessage(tc.function.name);
  }

  /** load_tools: makes deferred tool groups available from the next request on. */
  private execLoadTools(id: string, rawArgs: string, ui: AgentUi): string {
    const tools = this.deps.tools();
    const available = new Set(tools.filter((t) => t.group).map((t) => t.group as string));
    if (!this.deps.subagent) { available.add(DELEGATION_GROUP); }
    const v = parseLoadArgs(rawArgs, available);
    ui.toolStart(id, LOAD_TOOLS, 'meta', rawArgs, `Loaded tools: ${v.groups?.join(', ') ?? '?'}`);
    const finish = (ok: boolean, text: string): string => { ui.toolEnd(id, ok, text); return text; };
    if (!v.groups) { return finish(false, `ERROR: ${v.error}.`); }
    for (const g of v.groups) { this.loadedGroups.add(g); }
    const lines = v.groups.map((g) => `${g}: ${g === DELEGATION_GROUP ? this.delegationToolNames().join(', ') : tools.filter((t) => t.group === g).map((t) => t.spec.function.name).join(', ')}`);
    return finish(true, `Loaded. These tools are available from your next step on:\n${lines.join('\n')}`);
  }

  /** todo_write: replaces the task list shown to the user. */
  private execTodo(id: string, rawArgs: string, ui: AgentUi): string {
    let args: unknown = {};
    try { args = JSON.parse(rawArgs || '{}'); } catch { /* reported below */ }
    const v = validateTodos(args);
    ui.toolStart(id, TODO_TOOL, 'meta', rawArgs, 'Updated the task list');
    const finish = (ok: boolean, text: string): string => { ui.toolEnd(id, ok, text); return text; };
    if (!v.todos) { return finish(false, `ERROR: ${v.error}. Send the full corrected list to ${TODO_TOOL}.`); }
    ui.todos?.(v.todos);
    return finish(true, formatTodos(v.todos));
  }

  /** ask_user_question: pauses the run until the user answers (or skips), then returns the answers. */
  private async execQuestion(id: string, rawArgs: string, ui: AgentUi, signal: AbortSignal): Promise<string> {
    let args: unknown = {};
    try { args = JSON.parse(rawArgs || '{}'); } catch { /* reported below */ }
    const v = validateQuestions(args);
    const n = v.questions?.length ?? 0;
    ui.toolStart(id, QUESTION_TOOL, 'meta', rawArgs, n ? `Asked you ${n} question${n === 1 ? '' : 's'}` : 'Question');
    const finish = (ok: boolean, text: string): string => { ui.toolEnd(id, ok, text.slice(0, 4000)); return text; };
    if (this.deps.subagent) { return finish(false, 'ERROR: sub-agents cannot ask the user. Make a reasonable assumption and state it in your report.'); }
    if (!v.questions) { return finish(false, `ERROR: ${v.error}. Fix the questions and call ${QUESTION_TOOL} again.`); }
    if (!ui.askUser) { return finish(false, 'ERROR: questions are not supported here; continue with your best judgement and state your assumptions.'); }
    let answers: Answers | null;
    try { answers = await raceAbort(ui.askUser(id, v.questions), signal); } catch (e: any) {
      if (e.message === 'Cancelled') { ui.toolEnd(id, false, 'Cancelled'); }
      throw e;
    }
    if (answers && this.diag) { this.diag.userConsulted = true; }
    return finish(!!answers, formatAnswers(v.questions, answers));
  }

  /** The send_message tool: continues an existing sub-agent with a follow-up instruction. */
  private async execSend(id: string, rawArgs: string, ui: AgentUi): Promise<string> {
    let args: { to?: string; message?: string } = {};
    try { args = JSON.parse(rawArgs || '{}'); } catch { /* reported below */ }
    const to = String(args.to ?? '').trim();
    ui.toolStart(id, SEND_TOOL, 'meta', rawArgs, `Message → ${to || '?'}`);
    const finish = (ok: boolean, text: string): string => { ui.toolEnd(id, ok, text.slice(0, 4000)); return text; };
    if (!this.deps.sendToAgent) { return finish(false, 'ERROR: send_message is not available here.'); }
    if (!to || !String(args.message ?? '').trim()) { return finish(false, 'ERROR: "to" and "message" are required.'); }
    try {
      const r = await this.deps.sendToAgent(to, String(args.message));
      return finish(r.ok, r.text);
    } catch (e: any) { return finish(false, `ERROR: ${e.message ?? e}`); }
  }

  /** list_agents, agent_report and stop_agent: look at and steer the sub-agents already launched. */
  private async execControl(id: string, name: string, rawArgs: string, ui: AgentUi, signal: AbortSignal): Promise<string> {
    let args: { agent_id?: string; agent_ids?: unknown; any?: boolean; timeout_seconds?: number; paths?: unknown; release?: boolean; action?: string; title?: string; text?: string; status?: string; percent?: number } = {};
    try { args = JSON.parse(rawArgs || '{}'); } catch { /* reported below */ }
    const target = String(args?.agent_id ?? '').trim();
    const ids = (Array.isArray(args?.agent_ids) ? args.agent_ids : typeof args?.agent_ids === 'string' ? [args.agent_ids] : []).map((x) => String(x).trim()).filter(Boolean);
    const label = name === CLAIM_TOOL ? (args.release ? 'Release files' : 'Claim files') : name === NOTES_TOOL ? `Team notes: ${args.action ?? '?'}` : name === PROGRESS_TOOL ? `Progress: ${String(args.status ?? '').slice(0, 60)}` : name === MERGE_TOOL ? `Merge agent ${target || '?'}` : name === LIST_AGENTS_TOOL ? 'List agents' : name === WAIT_TOOL ? `Wait for ${ids.join(', ') || '?'}` : `${name === STOP_AGENT_TOOL ? 'Stop' : 'Report of'} agent ${target || '?'}`;
    ui.toolStart(id, name, 'meta', rawArgs, label);
    const finish = (ok: boolean, text: string): string => { ui.toolEnd(id, ok, text.slice(0, 4000)); return text; };
    const control = this.deps.agentControl;
    // A sub-agent may look, wait and (through send_message) talk; stopping and launching stay with the agent above it.
    if (!control || (this.deps.subagent && !TEAM_TOOLS.includes(name)) || (name === MERGE_TOOL && this.deps.subagent)) { return finish(false, `ERROR: ${name} is not available here.`); }
    if ((name === REPORT_TOOL || name === STOP_AGENT_TOOL || name === MERGE_TOOL) && !target) { return finish(false, 'ERROR: "agent_id" is required.'); }
    if (name === WAIT_TOOL && !ids.length) { return finish(false, 'ERROR: "agent_ids" must name at least one agent.'); }
    try {
      if (name === LIST_AGENTS_TOOL) { return finish(true, control.list()); }
      if (name === CLAIM_TOOL) {
        const paths = (Array.isArray(args.paths) ? args.paths : []).map((x) => String(x).trim()).filter(Boolean);
        if (!paths.length && !args.release) { return finish(false, 'ERROR: "paths" must name at least one file or folder.'); }
        const abs = paths.map((p) => { try { return resolveIn({ root: this.deps.root, roots: this.deps.roots?.() }, p) + (/[\\/]$/.test(p) ? path.sep : ''); } catch { return p; } });
        return finish(true, control.claim(abs, args.release === true));
      }
      if (name === NOTES_TOOL) {
        if (args.action !== 'read' && args.action !== 'add') { return finish(false, 'ERROR: "action" must be "read" or "add".'); }
        const r = control.notes(args.action, String(args.title ?? ''), String(args.text ?? ''));
        return finish(!r.startsWith('ERROR'), r);
      }
      if (name === PROGRESS_TOOL) {
        const status = String(args.status ?? '').trim();
        if (!status) { return finish(false, 'ERROR: "status" is required.'); }
        return finish(true, control.progress(status, typeof args.percent === 'number' ? args.percent : undefined));
      }
      if (name === MERGE_TOOL) {
        const ask: ApprovalRequest = { id, kind: 'exec', name: MERGE_TOOL, detail: `Merge agent ${target}'s worktree branch into your current branch`, reason: 'merges an agent\'s work into your branch' };
        let ok = false;
        try { ok = await raceAbort(ui.approve(ask), signal); } catch (e: any) { if (e.message === 'Cancelled') { throw e; } }
        if (!ok) { return finish(false, 'DENIED by user.'); }
        const r = await control.merge(target);
        return finish(r.ok, r.text);
      }
      if (name === WAIT_TOOL) {
        const secs = Math.min(1800, Math.max(1, Number(args.timeout_seconds) || 300));
        const r = await control.wait(ids, { timeoutMs: secs * 1000, any: args.any === true }, signal);
        return finish(r.ok, r.text);
      }
      const r = name === REPORT_TOOL ? control.report(target) : control.stop(target);
      return finish(r.ok, r.text);
    } catch (e: any) {
      if (e.message === 'Cancelled') { ui.toolEnd(id, false, 'Cancelled'); throw e; }
      return finish(false, `ERROR: ${e.message ?? e}`);
    }
  }

  /** Handles exit_plan_mode. `run` is the per-turn options object, mutated on approval so the next LLM call uses the new mode. */
  private async execPlan(id: string, rawArgs: string, run: RunOptions, ui: AgentUi, signal: AbortSignal): Promise<string> {
    let plan = '';
    try { plan = String(JSON.parse(rawArgs || '{}').plan ?? '').trim(); } catch { /* reported below */ }
    ui.toolStart(id, PLAN_TOOL, 'meta', rawArgs, 'Present plan for approval');
    const finish = (ok: boolean, text: string): string => { ui.toolEnd(id, ok, text); return text; };
    if (run.mode !== 'plan') { return finish(false, `ERROR: ${PLAN_TOOL} is only available in plan mode.`); }
    if (!plan) { return finish(false, 'ERROR: plan must be a non-empty markdown string.'); }
    if (!ui.approvePlan) { return finish(false, 'DENIED: plan approval is not available in this client.'); }
    let decision: Mode | null;
    try { decision = await raceAbort(ui.approvePlan(id, plan), signal); } catch (e: any) {
      if (e.message === 'Cancelled') { ui.toolEnd(id, false, 'Cancelled'); }
      throw e;
    }
    if (!decision || decision === 'plan') {
      return finish(false, 'The user did not approve the plan yet. Stay in plan mode: ask what to change or revise the plan, then call exit_plan_mode again.');
    }
    run.mode = decision;
    ui.modeChanged?.(decision);
    return finish(true, `The user approved the plan. You are now in "${decision}" mode and may edit files and run commands. First turn the plan into a task list with todo_write (one step per plan step, the first one in_progress), then implement it step by step, updating the list as you go.`);
  }

  /** recall_result: hands back a tool result that compaction cleared (its text is kept in `original`). */
  private execRecall(id: string, rawArgs: string, ui: AgentUi): string {
    let a: any = {};
    try { a = JSON.parse(rawArgs || '{}'); } catch { /* reported below */ }
    ui.toolStart(id, RECALL_TOOL, 'meta', rawArgs, `Recalled an earlier tool result`);
    const text = typeof a?.id === 'string' ? recallResult(this.history, a.id) : 'ERROR: pass the id named in the cleared result.';
    ui.toolEnd(id, !text.startsWith('ERROR'), text.slice(0, 4000));
    return text;
  }

  protected async execTool(
    id: string, name: string, rawArgs: string, opts: RunOptions, ui: AgentUi, signal: AbortSignal, turn: number,
  ): Promise<string> {
    // Every call follows the mode the user has selected now, not the one the turn started with (sub-agents inherit it).
    this.syncMode(opts);
    if (name === PLAN_TOOL) { return this.execPlan(id, rawArgs, opts, ui, signal); }
    // Called by name without load_tools, the sub-agent tools still run, and are sent from now on.
    if (DELEGATION_TOOLS.includes(name) && name !== QUESTION_TOOL) { this.loadedGroups.add(DELEGATION_GROUP); }
    if (name === AGENT_TOOL) { return this.execTask(id, rawArgs, opts, ui, signal); }
    if (name === SEND_TOOL) { return this.execSend(id, rawArgs, ui); }
    if (CONTROL_TOOLS.includes(name) || [WAIT_TOOL, CLAIM_TOOL, NOTES_TOOL, PROGRESS_TOOL, MERGE_TOOL].includes(name)) { return this.execControl(id, name, rawArgs, ui, signal); }
    if (name === QUESTION_TOOL) { return this.execQuestion(id, rawArgs, ui, signal); }
    if (name === TODO_TOOL) { return this.execTodo(id, rawArgs, ui); }
    if (name === DIAGNOSIS_TOOL) { return this.execDiagnosis(id, rawArgs, ui); }
    if (name === REQUIREMENTS_TOOL) { return this.execRequirements(id, rawArgs, ui); }
    if (name === SKILL_TOOL && this.deps.skills) { return this.execSkill(id, rawArgs, ui); }
    if (name === LOAD_TOOLS) { return this.execLoadTools(id, rawArgs, ui); }
    if (name === RECALL_TOOL) { return this.execRecall(id, rawArgs, ui); }
    const tool = this.toolFor(name);
    // A deferred tool called by name without load_tools still runs; its group is sent from now on.
    if (tool?.group) { this.loadedGroups.add(tool.group); }
    if (!tool) { ui.toolStart(id, name, 'exec', rawArgs, name); ui.toolEnd(id, false, `unknown tool ${name}`); return `ERROR: unknown tool ${name}`; }
    let args: any;
    try { args = JSON.parse(rawArgs || '{}'); } catch {
      ui.toolStart(id, name, tool.kind, rawArgs, name);
      ui.toolEnd(id, false, 'invalid JSON arguments');
      return 'ERROR: tool arguments were not valid JSON.';
    }
    const guard = this.deps.guard;
    let restoreError: string | undefined;
    try { if (guard?.restoreArgs) { args = guard.restoreArgs(args, name); } } catch (e: any) { restoreError = e.message ?? String(e); }
    // Multi-root: "<folder name>/path" becomes an absolute path first, so permission rules see the real file.
    const roots = this.deps.roots?.();
    if (roots && roots.length > 1 && args && typeof args === 'object' && typeof args.path === 'string' && args.path && !path.isAbsolute(args.path)) {
      try {
        const abs = resolveIn({ root: this.deps.root, roots }, args.path);
        if (path.relative(this.deps.root, abs).startsWith('..')) { args = { ...args, path: abs }; }
      } catch { /* the tool reports the bad path */ }
    }
    const ctx = {
      root: this.deps.root, roots, signal, reads: this.reads, diagnostics: this.deps.diagnostics,
      snapshot: (abs: string) => this.deps.snapshot?.(turn, abs) ?? Promise.resolve(),
      readOnlyRoots: (this.deps.skills?.() ?? []).filter((s) => s.kind === 'skill').map((s) => s.dir),
    };
    const allowed = isAllowed(opts.mode, tool.kind);
    let preview: ApprovalPreview | undefined;
    let previewError: string | undefined;
    if (allowed && !restoreError && tool.preview) {
      try { preview = await tool.preview(args, ctx); } catch (e: any) { previewError = e.message ?? String(e); }
    }
    const detail = relativizePaths(tool.describe(args), this.deps.root);
    if (preview) { preview = { ...preview, path: relativizePaths(preview.path, this.deps.root) }; }
    ui.toolStart(id, name, tool.kind, rawArgs, detail, preview);
    // The chat shows a command's output in an IN/OUT box that opens in full in an editor tab, so exec tools keep more.
    const uiMax = tool.kind === 'exec' ? 20000 : 4000;
    const finish = (ok: boolean, text: string): string => { ui.toolEnd(id, ok, text.slice(0, uiMax)); return text; };

    if (!allowed) { return finish(false, `ERROR: ${name} is not allowed in ${opts.mode} mode.`); }
    // Files another running agent owns are not edited from here (teamState.ts).
    const owned = tool.kind === 'edit' && !restoreError ? this.refusedByOwner(args) : undefined;
    if (owned) { return finish(false, owned); }
    if (restoreError) { return finish(false, `ERROR: ${restoreError}`); }
    if (previewError) { this.recordEdit(name, opts.model, args, previewError); return finish(false, `ERROR: ${previewError}`); }
    const req: ToolRequest = { tool: name, kind: tool.kind, args, root: this.deps.root, mode: opts.mode };
    const started = Date.now();
    let running = false;
    try {
      // Deny rules are checked first and cannot be overridden by the mode, a hook or an approval.
      let verdict = await this.judge(req);
      if (verdict.effect === 'deny') { return finish(false, `DENIED by permission rule${verdict.reason ? `: ${verdict.reason}` : '.'}`); }
      const pre = await guard?.beforeTool?.(req, signal);
      if (pre?.blocked) { return finish(false, `BLOCKED by hook: ${pre.reason ?? 'no reason given'}`); }
      // The user may have switched modes while the rules and hooks ran: the call follows the new mode.
      if (this.syncMode(opts) !== req.mode) {
        req.mode = opts.mode;
        verdict = await this.judge(req);
        if (verdict.effect === 'deny') { return finish(false, `DENIED by permission rule${verdict.reason ? `: ${verdict.reason}` : '.'}`); }
      }
      if (verdict.effect === 'mode') { return finish(false, `ERROR: ${name} is not allowed in ${req.mode} mode.`); }
      if (verdict.effect === 'ask') {
        guard?.onApproval?.(req, 'asked');
        const ask: ApprovalRequest = { id, kind: tool.kind, name, detail, preview, reason: verdict.reason };
        const out = await raceAbort(this.approvals.run(() => this.awaitApproval(req, ask, opts, ui, signal)), signal);
        guard?.onApproval?.(req, out === true ? 'allowed' : 'denied');
        if (out !== true) { return finish(false, out); }
      }
      running = true;
      const result = await tool.run(args, ctx);
      this.recordEdit(name, opts.model, args);
      const post = await guard?.afterTool?.(req, true, result, Date.now() - started, signal);
      const notes = [...(post?.context ?? []), ...(post?.blocked ? [`A PostToolUse hook reported a problem: ${post.reason ?? 'no reason given'}`] : [])];
      return finish(true, notes.length ? `${result}\n\n${notes.join('\n')}` : result);
    } catch (e: any) {
      if (e.message === 'Cancelled') { ui.toolEnd(id, false, 'Cancelled'); throw e; }
      if (running) { this.recordEdit(name, opts.model, args, String(e.message ?? e)); }
      await guard?.afterTool?.(req, false, String(e.message ?? e), Date.now() - started, signal)?.catch(() => undefined);
      return finish(false, `ERROR: ${e.message ?? e}`);
    }
  }

  /** The refusal for an edit that touches a file another agent owns (the path and destination arguments), if any. */
  private refusedByOwner(args: any): string | undefined {
    const guard = this.deps.fileGuard;
    if (!guard || !args || typeof args !== 'object') { return undefined; }
    for (const key of ['path', 'destination']) {
      const p = args[key];
      if (typeof p !== 'string' || !p) { continue; }
      let abs: string;
      try { abs = resolveIn({ root: this.deps.root, roots: this.deps.roots?.() }, p); } catch { continue; }
      const refusal = guard(abs);
      if (refusal) { return refusal.replace(abs, relativizePaths(abs, this.deps.root)); }
    }
    return undefined;
  }

  /** Counts an edit tool's outcome for the local edit statistics (editStats.ts); a no-op for other tools. */
  private recordEdit(name: string, model: string, args: any, error?: string): void {
    if (!EDIT_STAT_TOOLS.has(name)) { return; }
    try { this.deps.editStats?.record({ tool: name, model, path: args?.path, error }); } catch { /* statistics never break a tool call */ }
  }
}

/** Shows paths under the workspace relative to it ("C:\\repo\\src\\a.ts" → "src\\a.ts"), whichever slash style the model used. */
export function relativizePaths(text: string, root: string): string {
  if (!root || !text) { return text; }
  const base = root.replace(/[\\/]+$/, '');
  const variants = new Set([base, base.replace(/\\/g, '/'), base.replace(/\//g, '\\')]);
  let out = text;
  for (const v of variants) {
    const re = new RegExp(`${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\\\/]`, process.platform === 'win32' ? 'gi' : 'g');
    out = out.replace(re, '');
  }
  return out;
}

export interface ContextOverhead { system: number; memory: number; tools: number; mcpTools: number; agentTools: number; toolCount: number; mcpCount: number }
export interface ContextBreakdown {
  limit: number; used: number; ratio: number; measured: boolean;
  categories: Array<{ key: string; label: string; tokens: number }>;
  messages: { userTokens: number; assistantTokens: number; toolResultTokens: number; userCount: number; assistantCount: number; toolResults: number; toolCalls: number; turns: number };
}

const tok = (s: string): number => Math.ceil(s.length / 3.5);

/** Token estimate of everything in a request apart from the conversation messages. */
export function measureContext(systemPrompt: string, memory: string, specs: ToolSpec[]): ContextOverhead {
  const isMcp = (sp: ToolSpec) => sp.function.name.startsWith('mcp__');
  const isAgent = (sp: ToolSpec) => DELEGATION_TOOLS.includes(sp.function.name) || sp.function.name === PLAN_TOOL;
  const size = (list: ToolSpec[]) => (list.length ? tok(JSON.stringify(list)) : 0);
  const builtin = specs.filter((sp) => !isMcp(sp) && !isAgent(sp));
  const mcp = specs.filter(isMcp);
  return {
    system: Math.max(0, tok(systemPrompt) - tok(memory)), memory: memory ? tok(memory) : 0,
    tools: size(builtin), mcpTools: size(mcp), agentTools: size(specs.filter(isAgent)),
    toolCount: builtin.length, mcpCount: mcp.length,
  };
}

/** Rejects with Error('Cancelled') as soon as the signal aborts, so a pending prompt can never hang a cancelled run. */
export function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { reject(new Error('Cancelled')); return; }
    signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
    p.then(resolve, reject);
  });
}
