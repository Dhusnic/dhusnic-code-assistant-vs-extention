/**
 * The interfaces between the agent loop and everything around it: the UI that shows a run, the safety layer that
 * guards each tool call, the dependencies the host injects, and sub-agent spawning. Kept apart from agent.ts so the
 * host and the tests can depend on the contracts without reading the loop. agent.ts re-exports all of it.
 */
import type { ChatMessage, LlmConfig, LlmFn, ToolCallProgress } from './llm';
import type { ApprovalPreview, Tool, ToolKind, WorkspaceRoot } from './tool';
import type { AgentType } from './agentTypes';
import type { Answers, UserQuestion } from './questions';
import type { TodoInput } from './todos';
import type { Skill } from './skills';
import type { Effort, Mode } from './policy';
import type { FileChangeFeed } from './changeJournal';
import type { CheckCommand } from './checks';
import type { EditDiagnostics } from './editDiagnostics';
import type { SelfReviewSetting } from './selfReview';
import type { EditOutcome } from './editStats';
import type { PlanFirstSetting } from './planFirst';
import type { DiagnoseFirstSetting } from './diagnosis';

export interface ApprovalRequest {
  id: string;
  kind: ToolKind;
  name: string;
  detail: string;
  preview?: ApprovalPreview;
  /** Why approval is needed when it is not just the mode (a rule, a server setting, a dangerous command). */
  reason?: string;
}

export interface AgentUi {
  token(t: string): void;
  /** The model is still writing a tool call (e.g. a large write_file): its name, size so far and target path. */
  toolWriting?(p: ToolCallProgress): void;
  /**
   * A main-loop model call before its reply: 'waiting' when the request is sent (again after a retry), 'receiving'
   * at the first byte of the reply, 'done' when the call has ended either way. Lets the UI tell a silent gateway
   * from a model that is thinking.
   */
  modelCall?(phase: 'waiting' | 'receiving' | 'done'): void;
  toolStart(id: string, name: string, kind: ToolKind, args: string, detail: string, preview?: ApprovalPreview): void;
  toolEnd(id: string, ok: boolean, result: string): void;
  approve(req: ApprovalRequest): Promise<boolean>;
  info(t: string): void;
  usage?(used: number, limit: number): void;
  /** Shows the proposed plan; resolves to the mode to continue in, or null if the user wants more planning. */
  approvePlan?(id: string, plan: string): Promise<Mode | null>;
  modeChanged?(mode: Mode): void;
  /** The agent settled a waiting approval itself (the mode changed so it no longer needs the user): remove the prompt. */
  approvalSettled?(id: string, label: string): void;
  /** Shows clarifying questions; resolves with the answers, or null if the user skipped them. */
  askUser?(id: string, questions: UserQuestion[]): Promise<Answers | null>;
  /** The agent's task list changed (todo_write). */
  todos?(items: TodoInput[]): void;
  /** Messages the user queued while the agent was working were just handed to the model. */
  userInjected?(items: QueuedInput[]): void;
  /** Live progress lines from a running sub-agent, shown inside its task card. */
  subProgress?(parentId: string, text: string): void;
  /** Tokens one model call consumed (prompt + completion), for per-agent monitoring. */
  spent?(tokens: number): void;
  /** End of a turn that changed files: which files, and which checks ran after the last change. */
  verification?(v: { changed: string[]; checks: Array<{ label: string; ok: boolean }> }): void;
}

export interface RunOptions { mode: Mode; effort: Effort; model: string }

/** A message the user sent while the agent was busy; delivered with the agent's next model call. */
export interface QueuedInput { text: string; display: string; files?: string[]; thumbs?: string[]; /** From another agent, not the user. */ agent?: boolean }

export interface ToolRequest { tool: string; kind: ToolKind; args: any; root: string; mode: Mode }
export interface GuardDecision { effect?: 'allow' | 'ask' | 'deny'; reason?: string }
export interface HookOutcome { blocked: boolean; reason?: string; context?: string[] }

/** Optional safety layer around the agent loop: permission rules, hooks, secret masking and auditing. */
export interface AgentGuard {
  /** Turns masked secrets in tool arguments back into real values; throws if the arguments cannot be restored safely. */
  restoreArgs?(args: any, tool?: string): any;
  decide?(req: ToolRequest): Promise<GuardDecision> | GuardDecision;
  beforeTool?(req: ToolRequest, signal: AbortSignal): Promise<HookOutcome>;
  afterTool?(req: ToolRequest, ok: boolean, result: string, ms: number, signal: AbortSignal): Promise<HookOutcome | void>;
  onApproval?(req: ToolRequest, outcome: 'asked' | 'allowed' | 'denied'): void;
  onPrompt?(text: string, signal: AbortSignal): Promise<HookOutcome>;
  onStop?(signal: AbortSignal): Promise<HookOutcome>;
}

export interface AgentDeps {
  guard?: AgentGuard;
  root: string;
  llm: LlmFn;
  getConfig: (opts: RunOptions) => Promise<LlmConfig> | LlmConfig;
  /** What the Auto model chooses from: listed models, the user's usual one, pinned tiers, learned stats (autoModel.ts). */
  autoModel?: () => import('./autoModel').AutoContext;
  /** An Auto turn ended: how the model did, so later choices learn from it. */
  autoOutcome?: (model: string, ok: boolean, ms: number) => void;
  /** A model errored during an Auto turn: skip it for a while. */
  autoFailed?: (model: string) => void;
  tools: () => Tool[];
  /** Defer rarely used tool groups until the model loads them (toolGroups.ts). Missing: on. */
  deferTools?: () => boolean;
  memory?: () => Promise<string> | string;
  activeFile?: () => string | undefined;
  snapshot?: (turn: number, absPath: string) => Promise<void>;
  /** Roll workspace files back to before `turn`; returns the restored absolute paths. */
  restore?: (turn: number) => Promise<string[]>;
  contextLimit?: () => number;
  compactRatio?: () => number;
  /** infraonAssistant.clearOldToolResults: clear old tool results in long chats (compaction.ts). Default off. */
  clearOldResults?: () => boolean;
  /** infraonAssistant.clearFinishedRequests: shrink earlier requests' tool results when a new request starts. Default off. */
  clearFinishedRequests?: () => boolean;
  /** Internal: marks a sub-agent (no further delegation). */
  subagent?: boolean;
  /** Runs a sub-agent through the session runtime (tracked, visible, saved). Without it, sub-agents run inline, read-only. */
  spawn?: (req: SpawnRequest) => Promise<SpawnResult>;
  /** Sends a follow-up message to an existing sub-agent (send_message tool). */
  sendToAgent?: (to: string, message: string) => Promise<SpawnResult>;
  /** Sub-agent types offered to the model (built-ins + .claude/agents definitions). */
  agentTypes?: () => AgentType[];
  /** Extra system instructions, e.g. a sub-agent type's prompt. */
  extraSystem?: string;
  /** Skills (SKILL.md) the agent may load with the skill tool. */
  skills?: () => Skill[];
  /** Appended to a skill's instructions when it loads: how to run its scripts here and what is missing (skillDoctor). */
  skillEnvironment?: (skill: Skill) => Promise<string>;
  /**
   * The project's own checks (typecheck, lint, tests). When the agent changed files and is about to finish, these run
   * through run_command (same approvals and rules); failures go back to the model to fix before it may finish.
   */
  checks?: () => Promise<CheckCommand[]> | CheckCommand[];
  /** User overrides of the effort level's limits (0 or missing = use the effort level's value). */
  limits?: () => { maxIterations?: number; maxTokens?: number };
  /** Every file change in the workspace, so changes made by shell commands and sub-agents count as changes too. */
  fileChanges?: FileChangeFeed;
  /** All workspace folders (multi-root); the first that equals root is the primary one. */
  roots?: () => WorkspaceRoot[];
  /** The editor's diagnostics, so edit tools can report the errors an edit introduced (see editDiagnostics.ts). */
  diagnostics?: EditDiagnostics;
  /** infraonAssistant.selfReview: review the turn's diff with a fresh model call before finishing (selfReview.ts). Missing = off. */
  selfReview?: () => SelfReviewSetting;
  /** infraonAssistant.requirementChecklist: before a turn that changed code ends, the request's rules must be recorded and proven (requirements.ts); off by default. Missing = off. */
  requirements?: () => boolean;
  /** infraonAssistant.planFirst: hold the turn's first file change until a task list exists (planFirst.ts). Missing = off. */
  planFirst?: () => PlanFirstSetting;
  /** infraonAssistant.diagnoseFirst: on a bug fix, lock source edits until the root cause is proven (diagnosis.ts). Missing = off. */
  diagnoseFirst?: () => DiagnoseFirstSetting;
  /** Called before an edit tool changes `absPath`: a refusal when another agent owns it (teamState.ts), else undefined. */
  fileGuard?: (absPath: string) => string | undefined;
  /** Looks at and stops the sub-agents of this conversation (list_agents, agent_report, stop_agent tools). */
  agentControl?: AgentControl;
  /** A file's content before `turn` changed it (its checkpoint backup); undefined when the turn did not capture it. */
  original?: (turn: number, absPath: string) => Promise<{ existed: boolean; data?: Buffer } | undefined>;
  /** Repo map section for the system prompt (repoMap.ts), fetched once per turn; '' when off or not built yet. */
  repoMap?: () => Promise<string> | string;
  /** Local counters of edit tool outcomes (editStats.ts): tool, model, extension and reason code only. */
  editStats?: { record(o: EditOutcome): void };
}

export interface SpawnRequest {
  parentToolId: string; description: string; prompt: string; type: string; background: boolean;
  settings: RunOptions; signal: AbortSignal;
  /** The parent's conversation so far (used by the "fork" type). */
  history: ChatMessage[];
}
export interface AgentControl {
  /** A readable table of the conversation's sub-agents. */
  list(): string;
  /** One agent's state, or its final report once it has finished. */
  report(id: string): SpawnResult;
  /** Stops one agent; its context is kept. */
  stop(id: string): SpawnResult;
  /**
   * Waits until the named agents have finished (all of them, or the first with `any`), the timeout passes or the
   * caller is cancelled; resolves to their reports. Refuses a wait that could never end (itself, an ancestor, a cycle).
   */
  wait(ids: string[], opts: { timeoutMs: number; any: boolean }, signal: AbortSignal): Promise<SpawnResult>;
  /** Reserves files or folders (a trailing "/" = a folder) for the caller, or gives them back (`release`; none named = all). */
  claim(paths: string[], release: boolean): string;
  /** The shared notebook: read it, or add a note. */
  notes(action: 'read' | 'add', title?: string, text?: string): string;
  /** The caller's own one-line status (and percentage) shown in list_agents and the panel. */
  progress(status: string, percent?: number): string;
  /** Merges a finished worktree agent's branch into the user's branch (the host runs git; the caller has asked the user). */
  merge(id: string): Promise<SpawnResult>;
}
export interface SpawnResult {
  ok: boolean; text: string; agentId?: string;
  /** Absolute paths the sub-agent changed in the parent's workspace (not in a worktree of its own). */
  changed?: string[];
}
