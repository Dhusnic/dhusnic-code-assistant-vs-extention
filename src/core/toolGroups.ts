/**
 * Deferred tool groups: tools most turns never use are left out of the request until the model asks for them.
 *
 * Every tool definition is re-sent with every request, so a large, rarely used set (eight browser tools were about
 * 2,600 tokens before browser_script was added) costs that much on every step of every turn. A
 * tool with a `group` is deferred: its spec is not sent, and a small `load_tools` tool lists each deferred group with
 * a one-line description and the names of its tools, so the model still knows what exists and loads a group in one
 * call when the task needs it. From the next request on the group's specs are sent as usual.
 *
 * A deferred tool the model calls by name without loading it still runs (Agent.toolFor sees every tool), and its group
 * is loaded from then on. Loaded groups are recovered from the conversation (groupsUsedIn), so a restored session
 * keeps them. Loading changes the tool list once, which costs one cold pass of the server's prefix cache; that is far
 * less than sending the group on every request. Pure: no vscode, unit-tested in plain Node.
 *
 * The browser tools were the first group, a choice checked against the real gateway model (qwen3-coder-next, 3 tries
 * per request kind): the model loads a deferred group only when no loaded tool can stand in for it. Browser requests
 * loaded the group and then opened the page every time. With api_test deferred, API-test requests went to curl through
 * run_command; with the research tools deferred, package and paper questions went to web_search. Every other testing
 * and web tool is therefore always sent: deferring a tool that has a stand-in changes what the agent does.
 *
 * Two more groups exist to cut the fixed size of every request (eval, 9 Dec 2026: the system prompt and tool list were
 * 65% of all input tokens). "files" holds create_dir, copy_path and file_info: used in under 4% of coding runs, and a
 * stand-in doing the same job is harmless (write_file creates folders, read_file and list_dir show files). The
 * system prompt still names them, and a call by name runs them. "delegation" holds the sub-agent tools (agent,
 * send_message), never used in 120 eval runs but 2,000+ characters plus the fan-out section of the system prompt.
 * They are not Tool objects but specs the agent builds itself, so Agent.specsFor adds the group to the load_tools
 * listing (DELEGATION_GROUP) and sends the fan-out section only once the group is loaded.
 */
import { ChatMessage, ToolSpec } from './llm';
import { Tool, fnSpec } from './tool';

export const LOAD_TOOLS = 'load_tools';

/** One-line descriptions of the deferred groups, shown in the load_tools description. */
export const GROUP_INFO: Record<string, string> = {
  browser: 'needed for any check of a web page or UI at a URL (forms, validation messages, layout, console errors, network calls): open pages, click and type, read the page, network traffic, failure simulation, screenshots, accessibility/performance audits',
  files: 'create an empty folder, copy a file or folder, file size and dates',
  delegation: 'sub-agents (launch, message, list, read the report of, stop): when the user gives several independent tasks in one message, load this and run one sub-agent per task in parallel; also to hand a broad investigation to a sub-agent',
};

/** The sub-agent tools' group; Agent.specsFor offers it (they are specs, not Tool objects). */
export const DELEGATION_GROUP = 'delegation';
const FILE_GROUP_TOOLS = new Set(['create_dir', 'copy_path', 'file_info']);

/**
 * Whether the user's message asks for delegation: names sub-agents or parallel work, or lists several numbered tasks.
 * The model rarely loads the delegation group on its own (it has a stand-in: doing the tasks itself, one by one), so
 * the loop loads it before the first model call when this holds. A false positive only costs the group's tokens.
 */
export function asksForDelegation(text: string): boolean {
  if (/\bsub[- ]?agents?\b|\b(?:in|at the same time|run|work)\s+parallel(?:ly)?\b|\bparallel(?:ly)?\s+(?:tasks?|work|agents?)\b|\bconcurrently\b|\bsimultaneously\b|\bfan[- ]?out\b|\bspawn\b.{0,30}\bagents?\b/i.test(text)) { return true; }
  return (text.match(/^\s*\d+[.)]\s+\S/gm) ?? []).length >= 3;
}

/** The group a tool is deferred in, or undefined when it is always sent (see the design comment). */
export function groupFor(name: string): string | undefined {
  if (name.startsWith('browser_')) { return 'browser'; }
  return FILE_GROUP_TOOLS.has(name) ? 'files' : undefined;
}

/** Tags the deferred tools with their group (new objects; the others are returned as they are). */
export function deferRare(tools: Tool[]): Tool[] {
  return tools.map((t) => { const g = groupFor(t.spec.function.name); return g ? { ...t, group: g } : t; });
}

/** Tags tools with a group (returns new objects, so cached tool lists are not changed). */
export function inGroup(group: string, tools: Tool[]): Tool[] {
  return tools.map((t) => ({ ...t, group }));
}

/** Deferred groups (those not loaded yet) with the names of their tools, in first-seen order. */
export function deferredGroups(tools: Tool[], loaded: ReadonlySet<string>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const t of tools) {
    if (!t.group || loaded.has(t.group)) { continue; }
    const names = out.get(t.group) ?? [];
    names.push(t.spec.function.name);
    out.set(t.group, names);
  }
  return out;
}

export function loadToolsSpec(groups: Map<string, string[]>): ToolSpec {
  const lines = [...groups].map(([g, names]) => `- ${g}: ${GROUP_INFO[g] ?? 'more tools'} (${names.join(', ')})`);
  return fnSpec(LOAD_TOOLS,
    `Load extra tool groups that are not available yet. Call this as soon as the task needs one of these tools; they can be used from your next step on.\n${lines.join('\n')}`,
    { groups: { type: 'array', items: { type: 'string', enum: [...groups.keys()] }, description: 'groups to load' } },
    ['groups']);
}

/** Validates a load_tools call against the deferred groups; returns the groups to load or an error. */
export function parseLoadArgs(rawArgs: string, known: Iterable<string>): { groups?: string[]; error?: string } {
  let args: any;
  try { args = JSON.parse(rawArgs || '{}'); } catch { return { error: 'arguments were not valid JSON' }; }
  const raw = Array.isArray(args?.groups) ? args.groups : typeof args?.groups === 'string' ? [args.groups] : [];
  const all = new Set(known);
  const groups = [...new Set(raw.map((g: unknown) => String(g).trim()))].filter((g) => g) as string[];
  if (!groups.length) { return { error: `name at least one group: ${[...all].join(', ') || 'none'}` }; }
  const unknown = groups.filter((g) => !all.has(g));
  if (unknown.length) { return { error: `unknown group ${unknown.join(', ')}; available: ${[...all].join(', ') || 'none'}` }; }
  return { groups };
}

/** Groups loaded in a conversation: named in a load_tools call, or used through one of their tools. */
export function groupsUsedIn(history: ChatMessage[], tools: Tool[]): Set<string> {
  const groupOf = new Map(tools.filter((t) => t.group).map((t) => [t.spec.function.name, t.group as string]));
  const known = new Set(groupOf.values());
  const out = new Set<string>();
  for (const m of history) {
    for (const tc of m.tool_calls ?? []) {
      if (tc.function.name === LOAD_TOOLS) {
        for (const g of parseLoadArgs(tc.function.arguments, known).groups ?? []) { out.add(g); }
      } else {
        const g = groupOf.get(tc.function.name);
        if (g) { out.add(g); }
      }
    }
  }
  return out;
}
