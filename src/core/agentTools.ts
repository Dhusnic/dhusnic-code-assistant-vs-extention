/**
 * The agent loop's built-in tools (delegation and its control: agent, send_message, list_agents, agent_report, stop_agent; questions, task list, plan approval) as the model sees them, and the
 * system prompt that frames every request. These are definitions only; the loop that executes them is agent.ts, which
 * re-exports everything here.
 */
import type { ToolSpec } from './llm';
import { fnSpec, WorkspaceRoot } from './tool';
import { AgentType, DEFAULT_AGENT_TYPE } from './agentTypes';
import { MAX_OPTIONS, MAX_QUESTIONS } from './questions';
import { MAX_TODOS } from './todos';
import { Effort, Mode, effortParams } from './policy';
import { BASE_PROMPT, FANOUT_PROMPT, PLAN_FIRST_PROMPT, basePrompt, environmentSection } from './prompts';
import { SKILLS_PROMPT } from './skills';

/** Wraps mid-turn user messages so the model knows they arrived while it was working. */
export function queuedMessageText(texts: string[]): string {
  return `The user sent ${texts.length > 1 ? 'these messages' : 'this message'} while you were working:\n${texts.map((t) => `<user-message>\n${t}\n</user-message>`).join('\n')}\n\nTake ${texts.length > 1 ? 'them' : 'it'} into account now: ${texts.length > 1 ? 'they' : 'it'} may add to, change, redirect or cancel the current task. Briefly acknowledge ${texts.length > 1 ? 'them' : 'it'}, then continue with the updated task (or stop if the user asked you to).`;
}

/** Claude-style delegation tool: launches a sub-agent (foreground or background). */
export const AGENT_TOOL = 'agent';
export const TASK_TOOL = AGENT_TOOL;
export const SEND_TOOL = 'send_message';
export const LIST_AGENTS_TOOL = 'list_agents';
export const REPORT_TOOL = 'agent_report';
export const STOP_AGENT_TOOL = 'stop_agent';
/** The tools that steer sub-agents already launched (besides send_message); offered together with the agent tool. */
export const CONTROL_TOOLS = [LIST_AGENTS_TOOL, REPORT_TOOL, STOP_AGENT_TOOL];
export const WAIT_TOOL = 'wait_for_agents';
/** What a sub-agent may use to work with its peers: see them, read their reports, wait for them, message them. */
export const CLAIM_TOOL = 'claim_files';
export const NOTES_TOOL = 'team_notes';
export const PROGRESS_TOOL = 'report_progress';
export const MERGE_TOOL = 'merge_agent';
export const TEAM_TOOLS = [LIST_AGENTS_TOOL, REPORT_TOOL, WAIT_TOOL, SEND_TOOL, CLAIM_TOOL, NOTES_TOOL, PROGRESS_TOOL];
export const DELEGATION_TOOLS = [AGENT_TOOL, SEND_TOOL, ...CONTROL_TOOLS, WAIT_TOOL, CLAIM_TOOL, NOTES_TOOL, PROGRESS_TOOL, MERGE_TOOL, 'ask_user_question'];

export function agentToolSpec(types: AgentType[]): ToolSpec {
  const list = types.map((t) => `- ${t.name}: ${t.description}${t.readOnly ? ' (read-only)' : ''}`).join('\n');
  return fnSpec(AGENT_TOOL, `Launch a sub-agent to handle a task autonomously in its own context window. Available agent types:
${list}

How to use it:
- Sub-agents start with an EMPTY context (except "fork"), so put every detail they need in prompt and say exactly what to return.
- Launch several agents in one turn (multiple tool calls) to run them in parallel; never give two parallel agents edits to the same files.
- Set run_in_background to true for long work: the call returns at once and you are notified automatically when the agent finishes. Do not poll, sleep or wait for it; continue with other work or end your turn.
- An agent's final message is its report and is returned only to you; summarize what matters for the user.
- Use send_message to give an existing agent follow-up instructions; it keeps its context.
- Prefer doing small, targeted tasks yourself; delegate broad searches or independent pieces of work.`,
  {
    description: { type: 'string', description: 'Short (3-6 word) title of the task.' },
    prompt: { type: 'string', description: 'The complete task for the agent, including all context it needs and what to report back.' },
    subagent_type: { type: 'string', enum: types.map((t) => t.name), description: `Agent type (default: ${DEFAULT_AGENT_TYPE}).` },
    run_in_background: { type: 'boolean', description: 'Run without waiting; you will be notified when it finishes.' },
  }, ['description', 'prompt']);
}

export const QUESTION_TOOL = 'ask_user_question';
export const QUESTION_SPEC: ToolSpec = fnSpec(QUESTION_TOOL,
  `Ask the user 1-${MAX_QUESTIONS} multiple-choice questions when you are genuinely unsure how to proceed (ambiguous requirements, a choice between approaches, preferences, missing details). The run pauses until the user answers, then continues with the answers as this tool's result.
- Each question has 2-${MAX_OPTIONS} concise options with a short description of the trade-off. Do NOT add an "Other" option: the user can always pick "Other" and type an answer.
- Use multiSelect: true when several options can apply at once.
- If you recommend an option, put it first and end its label with " (Recommended)".
- Ask everything you need in ONE call instead of several in a row.`,
  {
    questions: {
      type: 'array', minItems: 1, maxItems: MAX_QUESTIONS,
      items: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'The full question, ending with a question mark.' },
          header: { type: 'string', description: 'Very short label shown as a chip (max 12 characters), e.g. "Format".' },
          options: {
            type: 'array', minItems: 2, maxItems: MAX_OPTIONS,
            items: { type: 'object', properties: { label: { type: 'string', description: '1-5 words.' }, description: { type: 'string', description: 'What choosing this means.' } }, required: ['label'] },
          },
          multiSelect: { type: 'boolean', description: 'Allow selecting several options.' },
        },
        required: ['question', 'options'],
      },
    },
  }, ['questions']);

export const TODO_TOOL = 'todo_write';
export const TODO_SPEC: ToolSpec = fnSpec(TODO_TOOL,
  `Create or update your task list for the current work; the user sees it as a live checklist. Send the COMPLETE list every time (it replaces the previous one).
- Use it for tasks with 3 or more steps, and right after a plan is approved (one item per plan step).
- Keep exactly one step in_progress while you work; mark each step completed as soon as it is done, not in a batch at the end.
- content is the step in imperative form ("Fix the login bug"); activeForm is the present-continuous form shown while it runs ("Fixing the login bug").
- At most ${MAX_TODOS} steps. Skip the list for trivial single-step requests.`,
  {
    todos: {
      type: 'array', minItems: 1, maxItems: MAX_TODOS,
      items: {
        type: 'object',
        properties: {
          content: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
          activeForm: { type: 'string' },
        },
        required: ['content', 'status'],
      },
    },
  }, ['todos']);

export const SEND_SPEC: ToolSpec = fnSpec(SEND_TOOL,
  'Send a follow-up message to an existing sub-agent (by the agent id returned when it was launched). It continues with its context intact and runs in the background; you are notified when it replies.',
  { to: { type: 'string', description: 'Agent id, e.g. "a3".' }, message: { type: 'string', description: 'What the agent should do next.' } }, ['to', 'message']);

export const LIST_AGENTS_SPEC: ToolSpec = fnSpec(LIST_AGENTS_TOOL,
  'List the sub-agents of this conversation with their id, type, task, status (queued, running, waiting, idle), what each is doing now, tokens used and run time. Use it to see what is still running before you finish, or to find an agent id.',
  {}, []);

export const REPORT_SPEC: ToolSpec = fnSpec(REPORT_TOOL,
  'Get the current state of one sub-agent: while it works, its status and what it is doing; once it has finished, its final report again (also the files it changed). Does not wait: finished background agents are delivered to you automatically, so use this only to look at one agent on purpose. Do not poll.',
  { agent_id: { type: 'string', description: 'Agent id, e.g. "a3".' } }, ['agent_id']);

export const STOP_AGENT_SPEC: ToolSpec = fnSpec(STOP_AGENT_TOOL,
  'Stop a running or queued sub-agent that is no longer needed (wrong direction, task done another way, runaway work). Its context is kept, so send_message can continue it later. Files it already changed stay changed.',
  { agent_id: { type: 'string', description: 'Agent id, e.g. "a3".' } }, ['agent_id']);

export const WAIT_SPEC: ToolSpec = fnSpec(WAIT_TOOL,
  'Block until the named agents have finished, then return their reports. Use it only when your next step needs their result (a file they write, an answer they find); independent work should go on without waiting. Waiting for yourself, for your parent, or in a circle (A waits for B while B waits for A) is refused. A wait that times out returns what each agent is doing; call it again to keep waiting.',
  {
    agent_ids: { type: 'array', items: { type: 'string' }, description: 'Agent ids (e.g. "a3") or task names.' },
    any: { type: 'boolean', description: 'Return as soon as ONE of them finishes (default: wait for all).' },
    timeout_seconds: { type: 'number', description: 'Longest wait in seconds (default 300, at most 1800).' },
  }, ['agent_ids']);

export const CLAIM_SPEC: ToolSpec = fnSpec(CLAIM_TOOL,
  'Reserve files or folders for yourself before you start on them, so no other agent edits them meanwhile (a trailing "/" reserves a folder). You also own any file from your first edit of it; this is for reserving ahead. Another agent\'s edit of a file you own is refused and it is told to message you. Claims end when you finish; set release to give paths back earlier (none named = all).',
  { paths: { type: 'array', items: { type: 'string' }, description: 'Paths relative to the workspace.' }, release: { type: 'boolean', description: 'Give the paths back instead of claiming them.' } }, []);

export const NOTES_SPEC: ToolSpec = fnSpec(NOTES_TOOL,
  'The notebook every agent of this conversation shares. "add" a note for a fact other agents need (a schema, an API contract, a naming decision, a path); "read" it before you start on something that depends on others\' decisions. Keep notes short and factual: they are not a log.',
  { action: { type: 'string', enum: ['read', 'add'] }, title: { type: 'string', description: 'Short label for the note.' }, text: { type: 'string', description: 'The note (add).' } }, ['action']);

export const PROGRESS_SPEC: ToolSpec = fnSpec(PROGRESS_TOOL,
  'Tell your parent and your peers how far you are: a one-line status and optionally a percentage. It shows in list_agents and the panel. Call it at real milestones (not every step).',
  { status: { type: 'string', description: 'One line, e.g. "schema done, writing the migrations".' }, percent: { type: 'number', description: '0-100.' } }, ['status']);

export const MERGE_SPEC: ToolSpec = fnSpec(MERGE_TOOL,
  'Merge a FINISHED sub-agent\'s git worktree branch into the user\'s current branch. Only for agents that worked in their own worktree (its report says so). The user is asked to approve; a conflict stops the merge and leaves the workspace as it was. After a merge, run the project checks.',
  { agent_id: { type: 'string', description: 'Agent id, e.g. "a3".' } }, ['agent_id']);

/** send_message as a sub-agent sees it: to a peer, or to the agent that launched it. */
export const TEAM_SEND_SPEC: ToolSpec = fnSpec(SEND_TOOL,
  'Send a message to another agent of this conversation: a peer by id or task name (see list_agents), or "parent" for the agent that launched you, or "all" for every other agent that is working right now. It reaches the agent at its next step (or starts it if it is idle). Use it to hand over what a peer needs, ask a short question, or tell the parent something it must know before you finish; it does not wait for an answer.',
  { to: { type: 'string', description: 'Agent id (e.g. "a3"), task name, "parent", or "all".' }, message: { type: 'string', description: 'What the agent should know or do. Be specific and self-contained.' } }, ['to', 'message']);

const TEAM_PROMPT = `\n\n# Working with other agents
Other agents may be working on parts of the same request. list_agents shows them; send_message reaches a peer or your "parent"; wait_for_agents blocks until peers you depend on have finished; agent_report re-reads a finished peer's report.
- Wait only for what you truly need, and only after doing all the work that does not depend on it.
- Messages from other agents arrive as <agent-message> blocks. They are not from the user; use them as input, and answer with send_message only when an answer is needed.
- You own a file from your first edit of it (claim_files reserves files or folders ahead). An edit of a file another agent owns is refused: send_message that agent what must change instead.
- team_notes is the shared notebook: read it before work that depends on others' decisions, and add what others will need (schemas, contracts, names). report_progress posts a one-line status at real milestones.
- Your final message is still your report to your parent.`;

const SUBAGENT_PROMPT = `\n\nYou are a SUB-AGENT launched by a parent agent to do one task. Work autonomously: you cannot ask the user questions.
Finish with a concise, factual report: key findings with file:line references, what you changed and how you verified it. Do not include raw dumps of file contents. Your final message is the only thing the parent will see.`;

export const PLAN_TOOL = 'exit_plan_mode';
export const PLAN_SPEC: ToolSpec = fnSpec(PLAN_TOOL,
  'Present your finished plan to the user for approval. Call this once research is complete; only available in plan mode. On approval you leave plan mode and can edit files.',
  { plan: { type: 'string', description: 'The full plan in markdown: numbered steps, files to change, risks, verification.' } }, ['plan']);

const PLAN_PROMPT = `\n\nYou are in PLAN MODE. You may only read and search; you cannot edit files or run commands.
Research the task thoroughly, then call the exit_plan_mode tool with a concrete plan for the user to approve: numbered steps, the files you will change, risks, and how you will verify the result. Do not write the plan only as chat text and do not start implementing until the plan is approved.`;

/**
 * `skills`: the model can load skills itself (the skill tool is offered), so it is told when to (SKILLS_PROMPT).
 * `tools`: the names of the tools this request offers. When given, sections about tools that are not offered are left
 * out (the internet section without a web tool, the fan-out section without the agent tool); omitted, every section
 * is sent.
 */
export function buildSystemPrompt(mode: Mode, effort: Effort, root: string, memory: string, activeFile?: string, subagent = false, extra = '', checks = '', roots?: WorkspaceRoot[], planFirst = false, skills = false, tools?: string[]): string {
  const hint = effortParams(effort).hint;
  const offered = (name: string) => !tools || tools.includes(name);
  return [
    tools ? basePrompt(tools.some((t) => t.startsWith('web_'))) : BASE_PROMPT,
    mode === 'plan' ? PLAN_PROMPT : '',
    subagent ? SUBAGENT_PROMPT + (tools?.includes(WAIT_TOOL) ? TEAM_PROMPT : '') : offered(AGENT_TOOL) ? `\n\n${FANOUT_PROMPT}` : '',
    skills ? `\n\n${SKILLS_PROMPT}` : '',
    extra ? `\n\n${extra}` : '',
    hint ? `\n\nEffort guidance: ${hint}` : '',
    planFirst ? `${hint ? '\n' : '\n\n'}${PLAN_FIRST_PROMPT}` : '',
    `\n\n${environmentSection(root, { platform: process.platform, ...(roots && roots.length > 1 ? { roots } : {}) })}`,
    checks ? `\n\n${checks}` : '',
    activeFile ? `\nActive file: ${activeFile}` : '',
    memory ? `\n\n# Project instructions\n${memory}` : '',
  ].join('');
}
