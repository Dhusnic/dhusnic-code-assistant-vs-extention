/**
 * Deferred tool groups: tools most turns never use are left out of the request until the model asks for them.
 *
 * Every tool definition is re-sent with every request, so a large, rarely used set (the browser/API/database testing
 * tools are about 4,400 tokens, the web research tools about 1,600) costs that much on every step of every turn. A
 * tool with a `group` is deferred: its spec is not sent, and a small `load_tools` tool lists each deferred group with
 * a one-line description and the names of its tools, so the model still knows what exists and loads a group in one
 * call when the task needs it. From the next request on the group's specs are sent as usual.
 *
 * A deferred tool the model calls by name without loading it still runs (Agent.toolFor sees every tool), and its group
 * is loaded from then on. Loaded groups are recovered from the conversation (groupsUsedIn), so a restored session
 * keeps them. Loading changes the tool list once, which costs one cold pass of the server's prefix cache; that is far
 * less than sending the group on every request. Pure: no vscode, unit-tested in plain Node.
 */
import { ChatMessage, ToolSpec } from './llm';
import { Tool, fnSpec } from './tool';

export const LOAD_TOOLS = 'load_tools';

/** One-line descriptions of the deferred groups, shown in the load_tools description. */
export const GROUP_INFO: Record<string, string> = {
  testing: 'drive a real browser (open pages, click/type, read the page, network, screenshots, accessibility/performance audits), test HTTP APIs, compare data sets, and query configured databases',
  research: 'web research beyond web_search/web_fetch: download files, diff pages, library docs, package and vulnerability info, GitHub lookups, papers, tech search',
};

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
