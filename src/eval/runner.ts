/**
 * Runs eval tasks against an LLM with the extension's real agent and grades each run.
 *
 * Every run works in a fresh temp copy of the task's repo/ (prepareRepo), so runs never see each other's changes.
 * Grading (gradeRepo) copies the hidden tests in only after the agent has finished, then runs the task's check;
 * a run also fails when it touched a mustNotChange file. applySolution exists for the offline validator test,
 * which proves every task fails untouched and passes with its reference solution. historyEntry/appendHistory
 * write the one-line-per-suite-run history used to compare pass rates across releases.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Agent, AgentUi } from '../core/agent';
import { createFsTools, runShell } from '../core/fstools';
import { matchesGlob } from '../core/glob';
import { LlmConfig, LlmFn } from '../core/llm';
import { Effort } from '../core/policy';
import { detectVerifyCommands } from '../core/verify';
import { DEFAULT_TASK_TIMEOUT_S, EvalTask, solutionDir } from './tasks';

export interface EvalOptions {
  tasks: EvalTask[];
  llmConfig: LlmConfig;
  effort: Effort;
  /** Runs per task (pass rate is reported over all runs). */
  repeat?: number;
  /** Keep each run's temp repository for inspection. */
  keep?: boolean;
  /** Folder for per-run logs (default: inside each temp repo's parent). */
  logDir?: string;
  /** Progress lines (default: none). */
  print?: (line: string) => void;
  /** Override the per-task time limit (tests use short ones). */
  timeoutSeconds?: number;
}

export interface EvalDeps { llm: LlmFn }

export interface RunResult {
  task: string;
  run: number;
  passed: boolean;
  /** Why it failed (or "passed"). */
  reason: string;
  durationMs: number;
  llmCalls: number;
  promptTokens: number;
  completionTokens: number;
  /** Prompt tokens the gateway served from its prefix cache (0 when it does not report them). */
  cachedTokens: number;
  toolCalls: Record<string, number>;
  filesChanged: string[];
  checkOutput: string;
  logFile: string;
  workDir?: string;
  agentError?: string;
  timedOut: boolean;
}

export interface EvalReport {
  startedAt: string;
  model: string;
  effort: Effort;
  repeat: number;
  runs: RunResult[];
  summary: {
    tasks: number; runs: number; passed: number; passRate: number; perTask: Record<string, { passed: number; runs: number }>;
    /** Token totals over all runs, to compare the cost of two versions on the same tasks (absent in older reports). */
    tokens?: { prompt: number; completion: number; cached: number };
  };
}

const CHECK_TIMEOUT_MS = 300_000;
const SKIP = new Set(['node_modules', '.git']);

function walk(root: string, dir = root, out: string[] = []): string[] {
  let ents: fs.Dirent[] = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (SKIP.has(e.name)) { continue; }
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) { walk(root, abs, out); } else if (e.isFile()) { out.push(path.relative(root, abs).split(path.sep).join('/')); }
  }
  return out;
}

const readOr = (file: string): Buffer | undefined => { try { return fs.readFileSync(file); } catch { return undefined; } };

/** Files that differ between the original fixture and the worked-on copy (added, changed or deleted). */
export function diffTrees(original: string, worked: string): string[] {
  const all = new Set([...walk(original), ...walk(worked)]);
  const changed: string[] = [];
  for (const rel of [...all].sort()) {
    const a = readOr(path.join(original, rel));
    const b = readOr(path.join(worked, rel));
    if (!a || !b || !a.equals(b)) { changed.push(rel); }
  }
  return changed;
}

/** The task's starting state, as the agent sees it: the fixture, with CRLF applied where the task asks for it. */
export function prepareRepo(task: EvalTask, dest: string): void {
  fs.cpSync(path.join(task.dir, 'repo'), dest, { recursive: true });
  for (const rel of task.crlf ?? []) {
    const f = path.join(dest, rel);
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'));
  }
}

/** In a solution folder: the files the solution deletes, one repository-relative path per line ("#" starts a comment). */
export const SOLUTION_DELETE_FILE = '__delete__.txt';

/**
 * Applies the task's reference solution to a prepared repository: every file in solution/ is copied over the
 * repository (same relative path), then the paths listed in solution/__delete__.txt are removed, then the task's
 * crlf files are converted to CRLF again so a solution keeps the line endings the agent was given.
 * Used by the task validator test to prove that each task can pass; the agent never sees solution/.
 */
export function applySolution(task: EvalTask, dest: string): void {
  const dir = solutionDir(task);
  if (!dir) { throw new Error(`task ${task.name} has no reference solution`); }
  fs.cpSync(dir, dest, { recursive: true, force: true, filter: (src) => path.basename(src) !== SOLUTION_DELETE_FILE });
  const del = readOr(path.join(dir, SOLUTION_DELETE_FILE));
  for (const line of del ? del.toString('utf8').split(/\r?\n/) : []) {
    const rel = line.trim();
    if (rel && !rel.startsWith('#')) { fs.rmSync(path.join(dest, rel), { recursive: true, force: true }); }
  }
  for (const rel of task.crlf ?? []) {
    const f = path.join(dest, rel);
    if (fs.existsSync(f)) { fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')); }
  }
}

/** Runs the task's check in `dir` after copying its hidden tests in. Returns pass/fail and the check's output. */
export async function gradeRepo(task: EvalTask, dir: string, signal = new AbortController().signal): Promise<{ passed: boolean; output: string }> {
  if (task.hiddenTests) { fs.cpSync(path.join(task.dir, task.hiddenTests), dir, { recursive: true, force: true }); }
  const output = await runShell(task.check, { root: dir, signal, snapshot: async () => undefined }, CHECK_TIMEOUT_MS);
  return { passed: /\[exit 0\]\s*$/.test(output), output };
}

/** Files matching mustNotChange that the agent changed. */
export function protectedChanges(task: EvalTask, changed: string[]): string[] {
  const globs = task.mustNotChange ?? [];
  return changed.filter((f) => globs.some((g) => matchesGlob(f, g)));
}

async function runOne(task: EvalTask, run: number, opts: EvalOptions, deps: EvalDeps): Promise<RunResult> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `ica-eval-${task.name.replace(/[^\w-]/g, '_')}-`));
  const work = path.join(base, 'repo');
  const pristine = path.join(base, 'original');
  prepareRepo(task, work);
  prepareRepo(task, pristine);
  const logDir = opts.logDir ?? base;
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, `${task.name}-run${run}.log`);
  const log: string[] = [];
  const note = (l: string) => log.push(`[${new Date().toISOString().slice(11, 19)}] ${l}`);

  let llmCalls = 0, promptTokens = 0, completionTokens = 0, cachedTokens = 0;
  const counted: LlmFn = async (cfg, messages, tools, onToken, signal, onToolProgress, onEvent) => {
    llmCalls++;
    const r = await deps.llm(cfg, messages, tools, onToken, signal, onToolProgress, onEvent);
    promptTokens += r.usage?.prompt ?? 0;
    completionTokens += r.usage?.completion ?? 0;
    cachedTokens += r.usage?.cached ?? 0;
    if (r.content) { note(`assistant: ${r.content.slice(0, 2000)}`); }
    return r;
  };
  const toolCalls: Record<string, number> = {};
  const ui: AgentUi = {
    token: () => undefined,
    toolStart: (_id, name, _kind, _args, detail) => { toolCalls[name] = (toolCalls[name] ?? 0) + 1; note(`tool ${name}: ${detail}`); },
    toolEnd: (_id, ok, result) => note(`  -> ${ok ? 'ok' : 'FAILED'}: ${result.slice(0, 600).replace(/\n/g, '\n     ')}`),
    info: (t) => note(`info: ${t}`),
    approve: async () => true,
  };
  const agent = new Agent({
    root: work, llm: counted, getConfig: () => opts.llmConfig, tools: () => createFsTools(),
    checks: () => detectVerifyCommands(work),
  });

  const started = Date.now();
  const limitMs = (opts.timeoutSeconds ?? task.timeoutSeconds ?? DEFAULT_TASK_TIMEOUT_S) * 1000;
  let timedOut = false;
  let agentError: string | undefined;
  const timer = setTimeout(() => { timedOut = true; note('time limit reached: cancelling the agent'); agent.cancel(); }, limitMs);
  try {
    note(`prompt: ${task.prompt}`);
    await agent.send(task.prompt, { mode: 'auto', effort: opts.effort, model: opts.llmConfig.model }, ui);
  } catch (e: any) {
    agentError = e?.message ?? String(e);
    note(`agent error: ${agentError}`);
  } finally { clearTimeout(timer); }
  const durationMs = Date.now() - started;

  const filesChanged = diffTrees(pristine, work);
  const touched = protectedChanges(task, filesChanged);
  const grade = await gradeRepo(task, work);
  note(`check ${task.check}:\n${grade.output}`);
  let reason = 'passed';
  if (touched.length) { reason = `changed protected files: ${touched.join(', ')}`; }
  else if (!grade.passed) { reason = timedOut ? 'timed out and the check fails' : agentError ? `agent error: ${agentError.slice(0, 200)}` : 'check failed'; }
  const passed = reason === 'passed';
  fs.writeFileSync(logFile, `${log.join('\n')}\n\nRESULT: ${passed ? 'PASS' : `FAIL (${reason})`}\n`);
  if (!opts.keep) { try { fs.rmSync(path.join(base, 'original'), { recursive: true, force: true }); fs.rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ } }

  return {
    task: task.name, run, passed, reason, durationMs, llmCalls, promptTokens, completionTokens, cachedTokens, toolCalls, filesChanged,
    checkOutput: grade.output.slice(-4000), logFile, ...(opts.keep ? { workDir: work } : {}), ...(agentError ? { agentError } : {}), timedOut,
  };
}

/** Runs every task (repeat times each) against the given LLM and returns the report. */
export async function runEval(opts: EvalOptions, deps: EvalDeps): Promise<EvalReport> {
  const repeat = Math.max(1, Math.floor(opts.repeat ?? 1));
  const startedAt = new Date().toISOString();
  const runs: RunResult[] = [];
  for (const task of opts.tasks) {
    for (let r = 1; r <= repeat; r++) {
      opts.print?.(`▶ ${task.name}${repeat > 1 ? ` (run ${r}/${repeat})` : ''}`);
      const res = await runOne(task, r, opts, deps);
      runs.push(res);
      opts.print?.(`  ${res.passed ? 'PASS' : 'FAIL'}  ${(res.durationMs / 1000).toFixed(1)} s, ${res.llmCalls} LLM calls${res.passed ? '' : ` — ${res.reason}`}  (log: ${res.logFile})`);
    }
  }
  const perTask: Record<string, { passed: number; runs: number }> = {};
  for (const r of runs) {
    const t = (perTask[r.task] ??= { passed: 0, runs: 0 });
    t.runs++;
    if (r.passed) { t.passed++; }
  }
  const passed = runs.filter((r) => r.passed).length;
  const sum = (f: (r: RunResult) => number) => runs.reduce((n, r) => n + f(r), 0);
  const tokens = { prompt: sum((r) => r.promptTokens), completion: sum((r) => r.completionTokens), cached: sum((r) => r.cachedTokens) };
  return {
    startedAt, model: opts.llmConfig.model, effort: opts.effort, repeat, runs,
    summary: { tasks: opts.tasks.length, runs: runs.length, passed, passRate: runs.length ? passed / runs.length : 0, perTask, tokens },
  };
}

/** Plain-text table of a report. */
export function formatReport(rep: EvalReport): string {
  const rows = [['task', 'passed', 'avg time', 'avg LLM calls', 'avg tokens (in/out)']];
  for (const [name, t] of Object.entries(rep.summary.perTask)) {
    const rs = rep.runs.filter((r) => r.task === name);
    const avg = (f: (r: RunResult) => number) => rs.reduce((n, r) => n + f(r), 0) / rs.length;
    rows.push([name, `${t.passed}/${t.runs}`, `${(avg((r) => r.durationMs) / 1000).toFixed(1)} s`, avg((r) => r.llmCalls).toFixed(1),
      `${Math.round(avg((r) => r.promptTokens))}/${Math.round(avg((r) => r.completionTokens))}`]);
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((c, i) => c.padEnd(widths[i])).join('  ');
  const s = rep.summary;
  return [line(rows[0]), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.slice(1).map(line), '',
    `Overall: ${s.passed}/${s.runs} runs passed (${(s.passRate * 100).toFixed(0)}%) — model ${rep.model}, effort ${rep.effort}`,
    ...(s.tokens ? [`Tokens: ${s.tokens.prompt} prompt (${s.tokens.cached} cached) / ${s.tokens.completion} completion`] : [])].join('\n');
}

/** One line of the results history (eval/results/history.jsonl): enough to compare pass rates across releases. */
export interface HistoryEntry {
  date: string;
  version: string;
  model: string;
  effort: Effort;
  repeat: number;
  tasks: number;
  runs: number;
  passed: number;
  passRate: number;
  /** Pass counts per difficulty ("unrated" for tasks without one). */
  byDifficulty: Record<string, { passed: number; runs: number }>;
  perTask: Record<string, { passed: number; runs: number }>;
  /** Tasks left out because a toolchain they need is missing on this machine. */
  skipped: string[];
  /** Token totals over all runs (absent in lines written before it was recorded). */
  tokens?: { prompt: number; completion: number; cached: number };
}

export function historyEntry(rep: EvalReport, tasks: EvalTask[], version: string, skipped: string[] = []): HistoryEntry {
  const difficulty = new Map(tasks.map((t) => [t.name, t.difficulty ?? 'unrated']));
  const byDifficulty: Record<string, { passed: number; runs: number }> = {};
  for (const [name, t] of Object.entries(rep.summary.perTask)) {
    const d = (byDifficulty[difficulty.get(name) ?? 'unrated'] ??= { passed: 0, runs: 0 });
    d.passed += t.passed;
    d.runs += t.runs;
  }
  const s = rep.summary;
  return {
    date: rep.startedAt, version, model: rep.model, effort: rep.effort, repeat: rep.repeat,
    tasks: s.tasks, runs: s.runs, passed: s.passed, passRate: Math.round(s.passRate * 10000) / 10000,
    byDifficulty, perTask: s.perTask, skipped, ...(s.tokens ? { tokens: s.tokens } : {}),
  };
}

/** Appends one JSON line to the history file, creating its folder with a .gitignore so results stay local. */
export function appendHistory(file: string, entry: HistoryEntry): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, '.gitignore'))) { fs.writeFileSync(path.join(dir, '.gitignore'), '*\n'); }
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}
