/**
 * Next-prompt suggestion: after a turn ends, one small side call guesses the single line the user is likely to type
 * next, which the session tab shows greyed out in the empty input box (media/ux-suggest.js).
 *
 * Design:
 *  - Cheap: only the last few things the user typed and the agent's replies are sent, each clipped, plus the names of
 *    the tools used. No system prompt of the agent, no file contents, no tool output. Not part of the history.
 *  - Quiet: no suggestion beats a bad one. cleanSuggestion drops anything that is not one short line written in the
 *    user's voice (the model's own questions, offers, explanations, refusals, "NONE").
 *  - Harmless: it never blocks or fails a turn. PromptSuggester cancels the request as soon as anything else happens
 *    and drops a late answer; errors are only logged.
 * Secrets are masked by the LLM client the host passes in, like every other call.
 */
import { ChatMessage, LlmConfig, LlmFn } from './llm';
import { SUMMARY_PREFIX } from './sessions';

export const SUGGESTION_MAX_CHARS = 100;
/** Room for a model that thinks before answering; a plain model stops after a few tokens. */
export const SUGGESTION_MAX_TOKENS = 512;
/** Lets the turn finish settling (queued messages and agent notifications start the next turn right away). */
export const SUGGESTION_DELAY_MS = 350;
export const SUGGESTION_TIMEOUT_MS = 20_000;

const MAX_EXCHANGES = 3;
const USER_CHARS = 600;
const REPLY_CHARS = 1500;

export const SUGGESTION_SYSTEM = `You predict the next message a developer will type to their coding assistant.
You get the end of their conversation. Reply with that one message only, as the developer would type it: imperative or a short question, at most 12 words, on one line, in the language the developer writes in.
Pick the most useful concrete next step that follows from the last reply: accept what it offered, run or test what was just built, fix what it reported, or commit finished work. Name the actual thing ("run the tests for the parser"), not a generality ("continue").
Do not repeat a request that is already done. Do not suggest pushing, deploying, deleting or other actions that are hard to undo unless the developer asked for that.
Never answer the conversation, never explain, no quotes. If no next step is clear, reply NONE.`;

/** Head and tail of a long text: the end of a reply is where it says what it offers to do next. */
function clip(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) { return t; }
  const head = Math.floor(max * 0.3);
  return `${t.slice(0, head)}\n[…]\n${t.slice(t.length - (max - head))}`;
}

interface Exchange { user: string; reply: string; tools: string[] }

/** The last things the user typed (automatic messages carry no `at`), each with what the agent said and did after. */
function exchanges(history: ChatMessage[]): Exchange[] {
  const out: Exchange[] = [];
  for (const m of history) {
    if (m.role === 'user') {
      if (m.content?.startsWith(SUMMARY_PREFIX)) { out.push({ user: '', reply: m.content, tools: [] }); }
      else if (m.at) { out.push({ user: m.display ?? m.content ?? '', reply: '', tools: [] }); }
    } else if (m.role === 'assistant') {
      const last = out[out.length - 1];
      if (!last) { continue; }
      if (m.content?.trim()) { last.reply += `${last.reply ? '\n' : ''}${m.content.trim()}`; }
      for (const c of m.tool_calls ?? []) { if (!last.tools.includes(c.function.name)) { last.tools.push(c.function.name); } }
    }
  }
  return out.slice(-MAX_EXCHANGES);
}

/** The request for a suggestion, or undefined when there is nothing to go on (no typed message with a reply). */
export function buildSuggestionMessages(history: ChatMessage[]): ChatMessage[] | undefined {
  const list = exchanges(history);
  const last = list[list.length - 1];
  if (!last || !last.reply) { return undefined; }
  const text = list.map((e) => [
    e.user ? `Developer: ${clip(e.user, USER_CHARS)}` : '',
    e.tools.length ? `(assistant used: ${e.tools.join(', ')})` : '',
    e.reply ? `Assistant: ${clip(e.reply, REPLY_CHARS)}` : '',
  ].filter(Boolean).join('\n')).join('\n\n');
  return [{ role: 'system', content: SUGGESTION_SYSTEM }, { role: 'user', content: `<conversation>\n${text}\n</conversation>\n\nThe developer's next message:` }];
}

/** Openings of a model talking instead of predicting. */
const ASSISTANT_VOICE = /^(i\b|i['’](m|ll|ve|d)\b|let me\b|sure\b|here\b|here['’]s\b|certainly\b|sorry\b|as an ai\b|would you\b|do you\b|should i\b|shall i\b|you (can|could|should|might|may)\b|the (developer|user)\b|based on\b|next(,| step| message))/i;

/** One clean line to show, or '' when the reply is not usable. */
export function cleanSuggestion(raw: string): string {
  let t = raw.replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, '').replace(/^[\s\S]*<\/think(ing)?>/i, '');
  if (/<think(ing)?>/i.test(t)) { return ''; }   // cut off while thinking
  t = t.trim();
  const lines = t.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('```'));
  if (lines.length !== 1) { return ''; }
  t = lines[0]
    .replace(/^(developer|user|suggestion|next message)\s*:\s*/i, '')
    .replace(/^[-*•>]\s+/, '')
    .replace(/^(["'`“‘*]+)(.*?)(["'`”’*]+)$/, '$2')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t || t.length > SUGGESTION_MAX_CHARS || /^none\b[.!]?$/i.test(t) || ASSISTANT_VOICE.test(t)) { return ''; }
  return t;
}

export async function suggestNextPrompt(llm: LlmFn, cfg: LlmConfig, history: ChatMessage[], signal: AbortSignal): Promise<string> {
  const messages = buildSuggestionMessages(history);
  if (!messages) { return ''; }
  const res = await llm({ ...cfg, temperature: 0.2, maxTokens: SUGGESTION_MAX_TOKENS, idleTimeoutMs: SUGGESTION_TIMEOUT_MS }, messages, [], () => undefined, signal);
  return cleanSuggestion(res.content);
}

export interface SuggesterDeps {
  /** The suggestion for the conversation as it is now; '' for none. */
  generate(signal: AbortSignal): Promise<string>;
  show(text: string): void;
  clear(): void;
  onError?(e: unknown): void;
  delayMs?: number;
}

/** When to ask, and when the answer is out of date: one per session tab. */
export class PromptSuggester {
  private text = '';
  private timer?: NodeJS.Timeout;
  private abort?: AbortController;
  /** A turn ended and its suggestion has not been requested yet (the tab was hidden). */
  private due = false;

  constructor(private deps: SuggesterDeps) {}

  /** The suggestion on offer, to send again when the view reloads. */
  get current(): string { return this.text; }

  /** A turn ended. A hidden tab waits until it is looked at, so no request is spent on a tab nobody returns to. */
  turnEnded(visible: boolean): void {
    this.reset();
    this.due = true;
    if (visible) { this.schedule(); }
  }

  becameVisible(): void { if (this.due && !this.timer) { this.schedule(); } }

  /** Something else happened (a new message, a rewind, the setting was turned off): forget everything. */
  reset(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.abort?.abort();
    this.abort = undefined;
    this.due = false;
    if (this.text) { this.text = ''; this.deps.clear(); }
  }

  private schedule(): void {
    this.timer = setTimeout(() => { void this.run(); }, this.deps.delayMs ?? SUGGESTION_DELAY_MS);
  }

  private async run(): Promise<void> {
    this.timer = undefined;
    this.due = false;
    const abort = this.abort = new AbortController();
    try {
      const text = await this.deps.generate(abort.signal);
      if (abort.signal.aborted || !text) { return; }
      this.text = text;
      this.deps.show(text);
    } catch (e) {
      if (!abort.signal.aborted) { this.deps.onError?.(e); }
    }
  }
}
