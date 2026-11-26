/**
 * run_snippet: runs a short Node.js or Python script that the model writes, to try the code it just changed.
 *
 * Why a tool of its own: the eval showed the agent finishing once the existing tests passed, without calling the
 * behavior the request names, where Cline writes a small script and checks the result. A system-prompt rule asking
 * for such probes made it worse on Windows: the model wrote them as shell one-liners, `echo ... > file` in PowerShell
 * 5.1 produced UTF-16 files and `node -e "..."` lost its inner quotes, and it trusted the garbage. So the script never
 * goes through a shell: the interpreter is spawned directly and reads the code from stdin (`node -`, `python -`).
 * No quoting, no redirection, no temp file in the workspace. Relative require/import resolve from the working
 * directory (the workspace root by default) as they do for stdin code. Node code with static import/export runs as an
 * ES module (--input-type=module); anything else as CommonJS inside an async wrapper (wrapCommonJs), so require and a
 * top-level await can be mixed, and again as a module when Node rejects it for import/export syntax (ESM_ONLY_ERROR).
 *
 * Safety: kind 'exec', so it is approved like a command, refused in plan mode and recorded like any tool call.
 * Permission rules judge it as the command `node -` / `python -` (permissions.ts), so a deny or ask on run_command,
 * or on node or python, holds here too. It can do nothing that run_command with `node -e` cannot already do.
 * Output is clipped like run_command's and always ends with the exit code; the time limit kills the process tree.
 */
import type { Tool } from './tool';
import { fnSpec } from './tool';
import { commandTimeoutMs, resolveIn, runProcess } from './fstools';
import * as fs from 'fs/promises';

export type SnippetLanguage = 'node' | 'python';
export const SNIPPET_LANGUAGES: SnippetLanguage[] = ['node', 'python'];
/** Upper bound on the script itself; a probe is short, a whole program belongs in a file. */
export const MAX_SNIPPET_CHARS = 20_000;

/** Whether Node code has static import/export statements, so it can only run as an ES module. */
export function isEsm(code: string): boolean {
  const noComments = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return /^\s*(import\s+[\w*{]|import\s*['"]|export\s)/m.test(noComments);
}

/**
 * Node's parse errors for module-only syntax that isEsm missed. A parse error happens before any of the script runs,
 * so running it again as a module has no side effects to repeat.
 */
export const ESM_ONLY_ERROR = /SyntaxError: (Cannot use import statement outside a module|Unexpected token 'export')/;

/**
 * CommonJS code wrapped in an async function, so `require` and `await` both work at the top level. Models write
 * exactly that mix, and Node refuses it as written ("Cannot determine intended module format"). The wrapper starts
 * on the code's first line, so line numbers in errors stay right; a rejection prints its error and exits 1.
 */
export function wrapCommonJs(code: string): string {
  return `(async () => { ${code}\n})().catch((e) => { console.error(e); process.exitCode = 1; });\n`;
}

/** The interpreter and arguments for a language, in the order to try them (the first one that exists wins). */
export function interpreters(language: SnippetLanguage, code: string, platform: NodeJS.Platform = process.platform): Array<{ file: string; args: string[] }> {
  if (language === 'python') {
    const names = platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
    return names.map((file) => ({ file, args: ['-'] }));
  }
  return [{ file: 'node', args: [isEsm(code) ? '--input-type=module' : '--input-type=commonjs', '-'] }];
}


/** Source files a snippet can exercise: changing only these (not docs, config or tests) makes a turn worth trying out. */
export const SNIPPET_SOURCE = /\.(js|mjs|cjs|jsx|ts|mts|cts|tsx|py)$/i;
const TEST_FILE = /(^|[\\/])(tests?|__tests__|spec)[\\/]|[._-](test|spec)\.[^.\\/]+$|(^|[\\/])test_[^\\/]+\.py$/i;

/** Whether a turn that changed these files (workspace-relative) changed source code a snippet could call. */
export function changedSource(files: string[]): boolean {
  return files.some((f) => SNIPPET_SOURCE.test(f) && !TEST_FILE.test(f));
}

/**
 * The once-per-turn reminder before a turn that changed source code ends without a snippet run after the last change.
 * It names the gap the eval found (existing tests passing is not evidence for the new behavior) and the tool to close it.
 */
export const TRY_IT_MESSAGE = 'Before you finish: the existing tests passing does not show that the behavior this request asks for works, because '
  + 'they rarely cover what you just changed. Call the changed code with run_snippet: use each input, option, return value and edge '
  + 'case the request names, and print the results. If a result is wrong, fix the code and try again. If the code cannot be '
  + 'called from a script (for example a UI or a server you would have to start), say so briefly and finish.';

export function createSnippetTool(): Tool {
  return {
    kind: 'exec',
    spec: fnSpec('run_snippet',
      'Run a short Node.js or Python script and return its output and exit code. Use it to check that the code you changed '
      + 'does what the request asks: import or require the changed module, call it with the inputs the request names (including '
      + 'each edge case it mentions) and print or assert the results; also to confirm an answer about what code does when it runs. '
      + 'The script runs from the workspace root, so relative paths like require("./src/x") or import "./src/x.js" work; it is '
      + 'passed to the interpreter directly, with no shell, so quotes and file encodings are not an issue. If it needs input '
      + 'files, create them inside the script in the system temp folder (os.tmpdir(), tempfile), not in the workspace. Default time limit 30s.',
      {
        language: { type: 'string', enum: SNIPPET_LANGUAGES, description: 'node (JavaScript, CommonJS or ES modules) or python' },
        code: { type: 'string', description: 'the script' },
        timeout_seconds: { type: 'number', description: 'time limit, 1-600 (default 30)' },
        cwd: { type: 'string', description: 'directory to run in (default: the workspace root)' },
      }, ['language', 'code']),
    describe: (a) => `Run ${a.language === 'python' ? 'Python' : 'Node.js'} snippet (${String(a.code ?? '').split('\n').length} lines)`,
    async run(a, ctx) {
      if (a.language !== undefined && !SNIPPET_LANGUAGES.includes(a.language)) { throw new Error(`language must be node or python (got ${a.language})`); }
      const language: SnippetLanguage = a.language === 'python' ? 'python' : 'node';
      const code = String(a.code ?? '');
      if (!code.trim()) { throw new Error('code is empty'); }
      if (code.length > MAX_SNIPPET_CHARS) { throw new Error(`the script is ${code.length} characters; keep a snippet under ${MAX_SNIPPET_CHARS}, or write a file and run it with run_command`); }
      let cwd = ctx.root;
      if (a.cwd) {
        cwd = resolveIn(ctx, String(a.cwd));
        const st = await fs.stat(cwd).catch(() => undefined);
        if (!st?.isDirectory()) { throw new Error(`cwd is not a directory: ${a.cwd}`); }
      }
      const timeoutMs = a.timeout_seconds === undefined ? 30_000 : commandTimeoutMs(a.timeout_seconds);
      // Python on Windows writes in the console code page by default, which cannot encode most non-ASCII text.
      const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' };
      const candidates = interpreters(language, code);
      let missing = '';
      for (const c of candidates) {
        const commonJs = language === 'node' && c.args[0] === '--input-type=commonjs';
        const out = await runProcess(c.file, c.args, ctx, timeoutMs, cwd, { input: commonJs ? wrapCommonJs(code) : code, env });
        if (out.startsWith('ERROR: spawn') && /ENOENT/.test(out)) { missing = out; continue; }
        if (commonJs && ESM_ONLY_ERROR.test(out)) {
          return runProcess(c.file, ['--input-type=module', '-'], ctx, timeoutMs, cwd, { input: code, env });
        }
        return out;
      }
      throw new Error(`${language === 'python' ? 'Python' : 'Node.js'} was not found on PATH (${candidates.map((c) => c.file).join(', ')}): ${missing.replace(/^ERROR: /, '')}`);
    },
  };
}
