/**
 * Notes run_command adds to its output when a Windows PowerShell 5.1 command hit a trap that makes its result lie.
 *
 * Why in the tool output and not in the system prompt: the eval showed the model probing its change with shell
 * one-liners and trusting what came back. A prompt rule against them was ignored (and cost accuracy), while the model
 * does react to what a tool returns. Two traps did the damage:
 * - `echo '...' > file` (and `>>`, Out-File, Tee-Object) in PowerShell 5.1 writes UTF-16 LE with a BOM, so a program
 *   that reads the file as UTF-8 sees garbage. This is checked on disk after the command, not guessed: each redirect
 *   target inside the working directory that now starts with the UTF-16 BOM is named.
 * - `node -e "..."` / `python -c "..."`: PowerShell 5.1 drops or mangles double quotes inside an argument it passes
 *   to a native program, so the code that ran is not the code that was written.
 * Both notes point to write_file and run_snippet, which never go through a shell. On other platforms (bash) neither
 * trap exists and nothing is added.
 *
 * Also a once-only nudge against probe loops: MANY_PROBES commands in a row without a file change usually means the
 * agent is re-running the same probes instead of deciding (the eval saw 17-33 in a row, ending wrong anyway).
 */
import * as fs from 'fs/promises';
import * as path from 'path';

/** Redirect targets of `>`/`>>` (not stream merges like 2>&1 or discards like >$null), Out-File and Tee-Object. */
export function redirectTargets(command: string): string[] {
  const out: string[] = [];
  const re = /(?:^|[^\w&>-])(?:[1-6*])?>>?\s*(?!&|\$null\b|\s*$)("([^"]+)"|'([^']+)'|([^\s;|&)]+))/gi;
  for (let m = re.exec(command); m; m = re.exec(command)) { out.push(m[2] ?? m[3] ?? m[4]); }
  const cmdlet = /\b(?:Out-File|Tee-Object)\b[^;|]*?(?:-(?:FilePath|Path)\s+)?("([^"]+)"|'([^']+)'|(?<![-\w])([^\s;|-][^\s;|]*))/gi;
  for (let m = cmdlet.exec(command); m; m = cmdlet.exec(command)) { out.push(m[2] ?? m[3] ?? m[4]); }
  return [...new Set(out.filter((t) => t && !/^\$/.test(t)))];
}

/** Whether a node -e/-p or python -c argument contains double quotes, which PowerShell 5.1 passes on mangled. */
export function inlineCodeWithQuotes(command: string): string | undefined {
  const m = /\b(node(?:\.exe)?\s+(?:-e|-p|--eval|--print)|python[0-9.]*(?:\.exe)?\s+-c|py\s+-c)\s+("(?:[^"\\]|\\.|"")*"|'[^']*')/i.exec(command);
  if (!m) { return undefined; }
  const code = m[2].slice(1, -1);
  return code.includes('"') ? m[1].split(/\s+/)[0].replace(/\.exe$/i, '') : undefined;
}

const UTF16_NOTE = (files: string[]) => `Note: Windows PowerShell 5.1 wrote ${files.join(', ')} as UTF-16 (the > redirect and Out-File do that), `
  + 'so a program that reads it as UTF-8 sees garbage and the result above is not what that program does with your content. '
  + 'Create input files with write_file, or inside a run_snippet script, and run again.';
const QUOTES_NOTE = (tool: string) => `Note: Windows PowerShell 5.1 drops or mangles double quotes inside an argument passed to ${tool}, `
  + `so the ${tool} code that ran may not be the code you wrote. Use run_snippet for scripts: it runs the code with no shell.`;

/**
 * The notes for one finished command (empty when there is nothing to say). `cwd` is where it ran; only redirect
 * targets that resolve inside it are read, and only their first two bytes.
 */
export async function shellTrapNotes(command: string, cwd: string, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  if (platform !== 'win32') { return []; }
  const notes: string[] = [];
  const utf16: string[] = [];
  for (const t of redirectTargets(command)) {
    const abs = path.resolve(cwd, t);
    const rel = path.relative(cwd, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) { continue; }
    try {
      const fh = await fs.open(abs, 'r');
      try {
        const b = Buffer.alloc(2);
        const { bytesRead } = await fh.read(b, 0, 2, 0);
        if (bytesRead === 2 && b[0] === 0xff && b[1] === 0xfe) { utf16.push(t); }
      } finally { await fh.close(); }
    } catch { /* not created, or not readable: nothing to report */ }
  }
  if (utf16.length) { notes.push(UTF16_NOTE(utf16)); }
  const tool = inlineCodeWithQuotes(command);
  if (tool) { notes.push(QUOTES_NOTE(tool)); }
  return notes;
}

/** Commands (run_command and run_snippet) in a row without a file change before the probe-loop note. */
export const MANY_PROBES = 10;

export const PROBE_LOOP_NOTE = `Note: that is ${MANY_PROBES} commands in a row without changing a file. Stop probing and decide from what you have: `
  + 'if the results show the code does what the request asks, finish; if they show a problem, change the code. '
  + 'Re-running the same checks will not give new information.';

/** Appends notes to a tool result, keeping its "[exit N]" ending readable. */
export function withNotes(result: string, notes: string[]): string {
  return notes.length ? `${result}\n\n${notes.join('\n\n')}` : result;
}
