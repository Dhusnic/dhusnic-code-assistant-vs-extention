/**
 * The request as a numbered checklist, and the end-of-turn messages that use it.
 *
 * Why: the eval's largest group of failures was a turn that finished with the visible tests green but one part of a
 * several-part request missed (callers left on the old signature, arrays merged instead of replaced, the last
 * sentence's "while you are there" ignored). A general "check every requirement" rule in the system prompt did not
 * change that. A checklist built in code from the user's own sentences, sent at the moment the agent wants to finish,
 * gives it something concrete to tick off. The split is plain text work (sentences and ";"), no model call.
 *
 * Questions: a turn that only answers a question ("which variable...", "which files call...") failed when the agent
 * answered from a quick read and missed a helper on the path (a setting() wrapper that adds a prefix, an aliased
 * import). confirmAnswerMessage asks once, before it finishes, to confirm the answer by running the code or by
 * following each helper and alias, the way the eval's passing runs did.
 */

/** At most this many checklist items; longer requests keep their first sentences, where the asks usually are. */
export const MAX_REQUIREMENTS = 10;
const MAX_ITEM_CHARS = 240;

/**
 * The request split into sentences (and ";" clauses), with code spans and decimals kept intact. Returns an empty list
 * for a one-sentence request: there is nothing to tick off that the request itself does not already say.
 */
export function requirementList(request: string): string[] {
  // Protect `code spans` and dotted names/decimals (src/a.js, 0.5, e.g.) from the sentence split.
  const spans: string[] = [];
  const masked = request.replace(/`[^`]*`/g, (s) => { spans.push(s); return `\u0000${spans.length - 1}\u0000`; })
    .replace(/\b(e\.g|i\.e|etc|vs)\./gi, (s) => s.replace(/\./g, '\u0001'))
    .replace(/(\S)\.(?=\S)/g, '$1\u0001');
  const parts = masked.split(/(?<=[.!?])\s+|;\s+|\n\s*[-*\d.)]*\s*/)
    .map((s) => s.replace(/\u0000(\d+)\u0000/g, (_, i) => spans[Number(i)]).replace(/\u0001/g, '.').trim())
    .filter((s) => /[a-z]{3}/i.test(s));
  if (parts.length < 2) { return []; }
  return parts.slice(0, MAX_REQUIREMENTS).map((s) => (s.length > MAX_ITEM_CHARS ? `${s.slice(0, MAX_ITEM_CHARS)}…` : s));
}

/** The numbered checklist as text, or '' when the request is a single sentence. */
export function checklistText(request: string): string {
  const items = requirementList(request);
  return items.length ? `\n\nThe request, point by point:\n${items.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : '';
}

/** The reminder for a turn that already tried its change: tick off every part of the request before finishing. */
export const CHECKLIST_MESSAGE = 'Before you finish: go through the request point by point (below). For each point, check that the code '
  + 'does it, including every caller of a changed function and every case it names; where a point was not tried yet, call the '
  + 'code with run_snippet for it. Fix what is missing, then finish. Do not change code for a point that is already done.';

/**
 * Whether a request asks a question about what the code does (a variable, a default, the callers of a function, a
 * return or status code) rather than for a change. Deliberately narrow: an everyday question ("what does a.txt say?",
 * "hello") must not cost an extra model call, so a plain question needs one of those code-fact words.
 */
export function looksLikeQuestion(request: string): boolean {
  const t = request.toLowerCase();
  const changes = /\b(fix|implement|refactor|rename|add|update|remove|delete|write a test|make it)\b/.test(t.replace(/no code change( needed)?/g, ''));
  if (/\b(no code change|without changing (any|the) code|just answer)\b/.test(t)) { return true; }
  const asks = /(^|[.:!]\s+)(which|what|where|who|how|does|is|are|do)\b/.test(t) || /\?/.test(t);
  const codeFact = /\b(variable|env|environment|default|setting|config|callers?|call(s|ed)?|invokes?|function|method|returns?|status code|exit code|which (files?|modules?))\b/.test(t);
  return asks && codeFact && !changes;
}

/** The once-per-turn reminder for a question turn that is about to finish without having run anything. */
export const CONFIRM_ANSWER_MESSAGE = 'Before you give the answer: confirm it from the code, not from a first read. Follow the path all the way: '
  + 'helper functions that wrap the value (a setting() or env() helper may add a prefix or a default), re-exports and imports under '
  + 'another name, and callers that reach it through a variable. Where the code can run, check with run_snippet (for example '
  + 'require the module and print the value, with the relevant environment variables unset). If the answer changes, correct it. Then finish.';
