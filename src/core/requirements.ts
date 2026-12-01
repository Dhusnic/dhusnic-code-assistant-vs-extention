/**
 * The requirement checklist: before a turn that changed code ends, every rule the user stated must be written down,
 * quoted from the request, and proven by a command that ran and passed after the last change.
 *
 * Why: in the eval the agent often finished as soon as the project's existing tests passed, which rarely cover what
 * was just asked (cursor-pagination, cli-exit-code, env-flag-parsing), or "checked" by printing values and misreading
 * them (invoice-rounding printed the wrong total and called it correct), or reworded a rule into a different one
 * (cli-exit-code: "not JSON -> exit 1" became "invalid JSON should exit 2"). A prompt rule alone was skipped.
 *
 * How:
 *   - record_requirements (REQUIREMENTS_SPEC) takes items { quote, expect, check }. `quote` must be words from the
 *     request (quoteFound: case, whitespace and punctuation are ignored), so the item is anchored to what was asked,
 *     not to the model's paraphrase. `check` is the exact shell command that proves it.
 *   - A check that runs inline code (node -e, python -c) must assert: lacksAssertion flags one that only prints, so
 *     it cannot fail when the result is wrong. The agent is told at once, in the tool's result.
 *   - RequirementsState remembers the checklist and every command that ran after the latest file change (exit code
 *     included; a change clears them). nextNudge gives the end-of-turn reminders, each at most once per turn: record
 *     a checklist; then run the checks that have not passed since the last change. The gate never blocks for good:
 *     after its reminders the turn ends and summary() says which items were not proven.
 *
 * Applies only to a main agent's turn that changed code (not documentation) outside plan mode, and only when
 * infraonAssistant.requirementChecklist is on; agent.ts decides that and wires the tool. Off by default: on the 20
 * weakest eval tasks it raised the pass rate from 70.0% to 76.7% (within run-to-run noise) at about 2.7x the tokens
 * and 1.6x the time, so it waits for a cheaper version that clearly beats the noise (docs/plans, section 4a).
 * Pure logic: no file system, no network, no vscode.
 */
import type { ToolSpec } from './llm';
import { fnSpec } from './tool';

export const REQUIREMENTS_TOOL = 'record_requirements';
export const MAX_REQUIREMENTS = 20;

export interface Requirement {
  /** Words from the user's request that state this rule. */
  quote: string;
  /** The concrete behaviour: inputs and the expected result. */
  expect: string;
  /** The exact command that proves it (run with run_command after the last change). */
  check: string;
}

export const REQUIREMENTS_SPEC: ToolSpec = fnSpec(REQUIREMENTS_TOOL,
  `Record the checklist of requirements stated in the user's request, each with the command that proves it. Required before you finish a request that changed code; send the COMPLETE list each time (it replaces the previous one).
- One item per stated rule: each behaviour, edge case, special value (empty, null, zero, negative, missing), return value, error and exit code, and every "always", "never", "keep", "every", "without", "only" or "even when" condition. Do not pad the list with things nobody asked for.
- quote: the exact words from the request that state the rule (copy them; do not reword).
- expect: the concrete check, with inputs and expected output, e.g. "flag('F', {F: ''}, true) returns true".
- check: the exact shell command that proves it, e.g. a test command, or node -e / python -c that ASSERTS the expected value (assert.deepStrictEqual, assert ...) so it fails when the result is wrong. Never rely on printed output you read yourself.
- For "always/never/every" rules, check at least two inputs of the special kind (e.g. two contacts without an email).
- When the request changes a function's signature, also check a call with the optional arguments left out, and each updated caller.
- Then run every check with run_command after your last change; all must pass before you finish.`,
  {
    items: {
      type: 'array', minItems: 1, maxItems: MAX_REQUIREMENTS,
      items: {
        type: 'object',
        properties: {
          quote: { type: 'string', description: 'Exact words from the request.' },
          expect: { type: 'string', description: 'Inputs and the expected result.' },
          check: { type: 'string', description: 'The exact command that proves it.' },
        },
        required: ['quote', 'expect', 'check'],
      },
    },
  }, ['items']);

/** Lower case, letters and digits only, single spaces: what a quote and the request are compared on. */
export function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Whether `quote` appears in `request`, ignoring case, whitespace and punctuation. */
export function quoteFound(quote: string, request: string): boolean {
  const q = normalizeText(quote);
  return q.length >= 3 && ` ${normalizeText(request)} `.includes(` ${q} `);
}

/** A command the gate compares by: whitespace collapsed and a leading `cd <dir> &&` removed. */
export function normalizeCommand(command: string): string {
  return command.trim().replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/, '').replace(/\s+/g, ' ').trim();
}

const INLINE = /\b(?:node|nodejs|deno|bun)\s+(?:-e|--eval|-p|--print)\b|\bpython[23]?(?:\.\d+)?\s+-c\b|\bruby\s+-e\b/;
/** Something that makes inline code fail: an assert, a throw/raise, or an exit with a code other than a literal 0. */
const ASSERTS = /\bassert|\bthrow\b|\braise\b|\bexpect\(|process\.exit(?:Code)?\s*(?:\(\s*(?!0?\s*\))|=\s*(?!0\b))|\b(?:sys\.)?exit\(\s*(?!0?\s*\))/;

/** True for inline code (node -e, python -c, …) that never asserts: it prints, so a wrong result still exits 0. */
export function lacksAssertion(command: string): boolean {
  return INLINE.test(command) && !ASSERTS.test(command);
}

export type Validation = { items: Requirement[]; warnings: string[] } | { error: string };

/** Checks a record_requirements call against the turn's request. */
export function validateRequirements(args: unknown, request: string): Validation {
  const raw = (args as any)?.items;
  if (!Array.isArray(raw) || !raw.length) { return { error: 'items must be a non-empty array of { quote, expect, check }' }; }
  if (raw.length > MAX_REQUIREMENTS) { return { error: `at most ${MAX_REQUIREMENTS} items; merge related ones` }; }
  const items: Requirement[] = [];
  const problems: string[] = [];
  raw.forEach((it: any, i: number) => {
    const n = i + 1;
    const field = (k: keyof Requirement) => (typeof it?.[k] === 'string' ? it[k].trim() : '');
    const item = { quote: field('quote'), expect: field('expect'), check: field('check') };
    const missing = (Object.keys(item) as (keyof Requirement)[]).filter((k) => !item[k]);
    if (missing.length) { problems.push(`item ${n}: ${missing.join(', ')} must be non-empty`); return; }
    if (!quoteFound(item.quote, request)) { problems.push(`item ${n}: quote "${item.quote.slice(0, 80)}" is not in the request. Copy the request's own words instead of rewording them`); return; }
    items.push(item);
  });
  if (problems.length) { return { error: problems.join('; ') }; }
  const warnings = items.map((it, i) => (lacksAssertion(it.check)
    ? `item ${i + 1}: the check only prints, so it passes even when the result is wrong. Assert the expected value (e.g. node -e "const assert=require('assert'); assert.deepStrictEqual(f(x), y)").`
    : '')).filter(Boolean);
  return { items, warnings };
}

/** The tool's reply after a valid checklist. */
export function acceptedMessage(items: Requirement[], warnings: string[]): string {
  return [
    `Recorded ${items.length} requirement${items.length === 1 ? '' : 's'}. Run each check with run_command after your last change; every one must pass before you finish.`,
    ...items.map((it, i) => `${i + 1}. "${it.quote}" -> ${it.expect}\n   check: ${it.check}`),
    ...(warnings.length ? ['', 'Fix these checks and record the list again:', ...warnings.map((w) => `- ${w}`)] : []),
  ].join('\n');
}

/** Per turn: the checklist, the commands that ran since the last change, and which reminders were sent. */
export class RequirementsState {
  items: Requirement[] = [];
  /** Commands (normalized) that ran after the latest change, with whether they passed. */
  private runs = new Map<string, boolean>();
  askedForList = false;
  askedToRun = false;

  record(items: Requirement[]): void { this.items = items; }

  noteRun(command: string, exitCode: number | undefined): void {
    this.runs.set(normalizeCommand(command), exitCode === 0);
  }

  /** A file changed: earlier runs no longer prove anything. */
  changed(): void { this.runs.clear(); }

  /** Whether this item's check ran and passed after the last change. */
  proven(item: Requirement): boolean { return this.runs.get(normalizeCommand(item.check)) === true; }

  unproven(): Requirement[] { return this.items.filter((it) => !this.proven(it)); }

  /** The reminder to send before the turn may end, or undefined (nothing missing, or already reminded). */
  nextNudge(): { content: string; display: string } | undefined {
    if (!this.items.length) {
      if (this.askedForList) { return undefined; }
      this.askedForList = true;
      return {
        content: `Before you finish: call ${REQUIREMENTS_TOOL} with every requirement stated in the request (quoted word for word, each with the command that proves it), then run those checks with run_command. Passing the existing tests is not enough: they rarely cover what was just asked.`,
        display: 'Asked for the requirement checklist',
      };
    }
    const open = this.unproven();
    if (!open.length || this.askedToRun) { return undefined; }
    this.askedToRun = true;
    return {
      content: `Before you finish: these requirement checks have not passed since your last change. Run each one with run_command exactly as recorded; if one fails, fix the code (not the check) and run it again:\n${open.map((it) => `- "${it.quote}": ${it.check}`).join('\n')}`,
      display: `Asked to run ${open.length} requirement check${open.length === 1 ? '' : 's'}`,
    };
  }

  /** One line for the turn's summary, or '' without a checklist. */
  summary(): string {
    if (!this.items.length) { return ''; }
    const open = this.unproven();
    const proven = this.items.length - open.length;
    return `Requirements: ${proven}/${this.items.length} proven after the last change${open.length ? `; not proven: ${open.map((it) => `"${it.quote.slice(0, 60)}"`).join(', ')}` : ''}.`;
  }
}
