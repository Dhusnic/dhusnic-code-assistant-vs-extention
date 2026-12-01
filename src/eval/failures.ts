/**
 * Reads eval results for their meaning: what failed in a run, and how noisy a pass rate is.
 *
 * firstFailure reads a task check's output and names the first failing test and its message, so a report can say
 * WHY a run failed without anyone opening the log. It understands the outputs our graders produce:
 *   - node:test TAP ("not ok N - name" followed by a YAML block with `error:`), preferring a named test over a
 *     file-level failure (a test file that crashed is reported under its path);
 *   - node:test's spec reporter (the default without a terminal since Node 23): each "✖ name (N ms)" under
 *     "failing tests:", with the error on the next line;
 *   - Python unittest ("FAIL: test_x (module.Class)" / "ERROR: …", with the exception as the traceback's last line);
 *   - anything else (question tasks' graders print e.g. "Wrong answer: …"): the last non-empty line before the
 *     runner's "[exit N]" marker.
 *
 * repeatSpread gives the pass rate of each repeat (all tasks' run 1, all tasks' run 2, …) for one agent. The range
 * between them shows how much the total moves with no change to the agent; with N tasks one task more or less is
 * 100/N points. A change smaller than that range is not a measured gain.
 *
 * Pure functions over strings and results: no file system, no network.
 */

/** The first failing test of a check, and the message it failed with (both trimmed to one short line). */
export interface CheckFailure { test?: string; message: string }

const MESSAGE_CHARS = 240;

const oneLine = (s: string, max = MESSAGE_CHARS): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const unquote = (s: string): string => {
  const t = s.trim();
  return (t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"')) ? t.slice(1, -1) : t;
};

/** The `error:` value of the TAP YAML block that starts after line `from` (a block scalar is joined into one line). */
function tapError(lines: string[], from: number): string | undefined {
  for (let i = from + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*(not )?ok \d+ /.test(l) || /^\s*\.\.\.\s*$/.test(l)) { return undefined; }
    const m = /^(\s*)error:\s?(.*)$/.exec(l);
    if (!m) { continue; }
    const value = m[2].trim();
    if (value && !/^[|>][-+]?$/.test(value)) { return unquote(value); }
    const indent = m[1].length;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const b = lines[j];
      if (b.trim() && b.length - b.trimStart().length <= indent) { break; }
      body.push(b.trim());
    }
    return body.filter(Boolean).join(' ');
  }
  return undefined;
}

function fromTap(lines: string[]): CheckFailure | undefined {
  let fileLevel: CheckFailure | undefined;
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*not ok \d+ - (.+?)\s*(?:#.*)?$/.exec(lines[i]);
    if (!m) { continue; }
    const name = m[1];
    const message = oneLine(tapError(lines, i) ?? 'failed');
    // A test file that crashed or had failing tests is reported under its path; a named test says more.
    if (/[\\/]/.test(name) && /\.[cm]?[jt]s$/.test(name)) {
      fileLevel ??= { test: name.split(/[\\/]/).pop(), message };
      continue;
    }
    return { test: name, message };
  }
  return fileLevel;
}

function fromSpec(lines: string[]): CheckFailure | undefined {
  const start = lines.findIndex((l) => /^✖ failing tests:/.test(l));
  if (start < 0) { return undefined; }
  let fileLevel: CheckFailure | undefined;
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^✖ (.+?)(?: \([\d.]+ms\))?(?: # .*)?$/.exec(lines[i]);
    if (!m) { continue; }
    const name = m[1];
    // The error's first line, without its "SomeError [CODE]: " prefix, so it reads like the TAP message.
    const next = (lines[i + 1] ?? '').trim().replace(/^\w*Error(?: \[\w+\])?: /, '');
    const message = oneLine(next.replace(/^'(.*)'$/, '$1') || 'failed');
    if (/[\\/]/.test(name) && /\.[cm]?[jt]s$/.test(name)) {
      fileLevel ??= { test: name.split(/[\\/]/).pop(), message };
      continue;
    }
    return { test: name, message };
  }
  return fileLevel;
}

function fromUnittest(lines: string[]): CheckFailure | undefined {
  const i = lines.findIndex((l) => /^(FAIL|ERROR): \S+/.test(l));
  if (i < 0) { return undefined; }
  const test = /^(?:FAIL|ERROR): (\S+)/.exec(lines[i])![1];
  // The traceback ends with the exception line, just before a blank line or the next separator.
  let message = '';
  for (let j = i + 1; j < lines.length; j++) {
    if (/^(-{20,}|={20,})$/.test(lines[j].trim()) && message) { break; }
    if (/^(FAIL|ERROR): /.test(lines[j])) { break; }
    if (/^\S/.test(lines[j]) && !/^Traceback /.test(lines[j]) && !/^(-{20,}|={20,})$/.test(lines[j].trim())) { message = lines[j]; }
  }
  return { test, message: oneLine(message || 'failed') };
}

/** The first failing test in a check's output and its message, or undefined when the output shows no failure. */
export function firstFailure(output: string): CheckFailure | undefined {
  if (!output || /\[exit 0\]\s*$/.test(output)) { return undefined; }
  const lines = output.split(/\r?\n/);
  const found = fromTap(lines) ?? fromSpec(lines) ?? fromUnittest(lines);
  if (found) { return found; }
  const body = output.replace(/\[exit -?\d+\]\s*$/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return body.length ? { message: oneLine(body[body.length - 1]) } : undefined;
}

/** One line for a failure: `test: message`, or the message alone. */
export function describeFailure(f: CheckFailure): string {
  return f.test ? `${f.test}: ${f.message}` : f.message;
}

/** The pass rate of each repeat for one agent, and the points one task is worth. */
export interface RepeatSpread {
  /** Pass rate (0..1) of repeat 1, 2, … over the tasks that have that repeat. */
  rates: number[];
  /** Highest minus lowest rate, in percentage points. */
  rangePts: number;
  /** Percentage points that one task more or less passing moves a single repeat's rate. */
  taskPts: number;
}

export function repeatSpread(runs: { run: number; passed: boolean }[]): RepeatSpread {
  const byRun = new Map<number, { passed: number; runs: number }>();
  for (const r of runs) {
    const b = byRun.get(r.run) ?? { passed: 0, runs: 0 };
    b.runs++;
    if (r.passed) { b.passed++; }
    byRun.set(r.run, b);
  }
  const ordered = [...byRun.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
  const rates = ordered.map((b) => b.passed / b.runs);
  const rangePts = rates.length ? (Math.max(...rates) - Math.min(...rates)) * 100 : 0;
  const tasks = ordered.length ? Math.max(...ordered.map((b) => b.runs)) : 0;
  return { rates, rangePts, taskPts: tasks ? 100 / tasks : 0 };
}

/** "82.5%, 85.0%, 80.0% (range 5.0 pts; one task = 2.5 pts)", or '' with a single repeat. */
export function formatSpread(s: RepeatSpread): string {
  if (s.rates.length < 2) { return ''; }
  return `${s.rates.map((r) => `${(r * 100).toFixed(1)}%`).join(', ')} (range ${s.rangePts.toFixed(1)} pts; one task = ${s.taskPts.toFixed(1)} pts)`;
}
