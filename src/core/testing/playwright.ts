/**
 * Playwright support for /automate, in two pure halves:
 *  - renderPlaywright turns the steps the test browser recorded into a draft spec. It is a draft on purpose: it
 *    knows what was done, not what should be true, so missing assertions are marked and left to the author.
 *  - lintPlaywright finds the patterns that make a test flaky or unable to fail. It reads the source with comments
 *    and string contents blanked out (no parser dependency), so words inside strings do not count.
 *
 * Secret values never enter the draft: they become environment variables. Text taken from the page only reaches the
 * code through JSON.stringify, so a hostile label cannot break out of its string.
 */
import type { MockRule } from './browser';
import type { PwLocator } from './locators';

export type RecordedStep = { /** Which tab the step happened in (0 is the first). */ tab?: number } & (
  | { kind: 'goto'; url: string; viewport?: { width: number; height: number } }
  | { kind: 'click' | 'dblclick' | 'rightclick' | 'hover' | 'check' | 'uncheck' | 'visible' | 'hidden'; target: PwLocator }
  | { kind: 'fill' | 'append' | 'select'; target: PwLocator; value: string }
  | { kind: 'upload'; target: PwLocator; files: string[] }
  | { kind: 'press'; key: string }
  | { kind: 'history'; action: 'back' | 'forward' | 'reload' }
  | { kind: 'text'; text: string; frames?: string[]; shadow?: boolean }
  | { kind: 'popup' }
  | { kind: 'closeTab' }
  | { kind: 'route'; rules: Array<Omit<MockRule, 'hits'>>; network: string; block: string[] }
  | { kind: 'url'; part: string }
  | { kind: 'dialog' }
  | { kind: 'note'; text: string });

const str = (s: string) => JSON.stringify(s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').slice(0, 160);
const envName = (field: string) => `TEST_${field.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'VALUE'}`;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const SECRET_PARAM = /token|key|secret|pass|auth|session|sig|code/i;
const inFrames = (page: string, frames: string[] = []) => frames.reduce((at, f) => `${at}.frameLocator(${str(f)})`, page);
/** The same matching as the test browser's simulation rules: "*" is a wildcard, anything else matches anywhere. */
const urlPattern = (match: string): string => {
  if (!match.includes('*')) { return `new RegExp(${str(escapeRegex(match))})`; }
  const body = match.split('*').map(escapeRegex).join('.*');
  return `new RegExp(${str(match.startsWith('/') ? `^[a-z]+://[^/]+${body}$` : `^${body}$`)})`;
};

/** page.route calls that behave like the rules that were active while recording. */
function routeLines(s: { rules: Array<Omit<MockRule, 'hits'>>; block: string[] }, page: string): string[] {
  const out: string[] = [];
  for (const p of s.block) { out.push(`await ${page}.context().route(${urlPattern(p)}, (route) => route.abort('blockedbyclient'));`); }
  // Playwright tries the newest route first; the test browser used the first matching rule.
  for (const r of [...s.rules].reverse()) {
    out.push(`await ${page}.context().route(${urlPattern(r.match)}, async (route) => {`);
    if (r.method) { out.push(`  if (route.request().method() !== ${str(r.method.toUpperCase())}) { return route.fallback(); }`); }
    if (r.action === 'fail') { out.push(`  await route.abort(${str((r.error ?? 'Failed').toLowerCase())});`); }
    else if (r.action === 'respond') {
      const type = r.contentType ?? (/^\s*[[{]/.test(r.body ?? '') ? 'application/json' : 'text/plain');
      const headers = r.headers && Object.keys(r.headers).length ? `, headers: ${JSON.stringify(r.headers)}` : '';
      out.push(`  await route.fulfill({ status: ${r.status ?? 200}, contentType: ${str(type)}, body: ${str(r.body ?? '')}${headers} });`);
    } else { out.push(`  await new Promise((resolve) => setTimeout(resolve, ${r.delayMs ?? 3000}));`, '  await route.continue();'); }
    out.push(r.times ? `}, { times: ${r.times} });` : '});');
  }
  return out;
}

export interface Draft { code: string; origin?: string; env: string[]; review: number; assertions: number }

export function renderPlaywright(steps: RecordedStep[], title = 'recorded flow'): Draft {
  const env = new Set<string>();
  let origin: string | undefined;
  let viewport: { width: number; height: number } | undefined;
  let review = 0;
  let assertions = 0;
  const body: string[] = [];
  const line = (s: string) => body.push(`  ${s}`);
  const flag = (why: string) => { review++; line(`// REVIEW: ${oneLine(why)}`); };
  const fromEnv = (name: string) => { env.add(name); return `process.env.${name}!`; };
  const address = (raw: string): string => {
    let u: URL;
    try { u = new URL(raw); } catch { return str(raw); }
    if (u.protocol === 'file:') { flag('a local file was opened: serve the app and use its URL'); return str(raw); }
    u.username = ''; u.password = '';
    const secrets = [...u.searchParams.keys()].filter((k) => SECRET_PARAM.test(k));
    for (const k of secrets) { u.searchParams.set(k, `__${envName(k)}__`); }
    origin ??= u.origin;
    let out = str(u.origin === origin ? `${u.pathname}${u.search}${u.hash}` : u.toString());
    if (secrets.length) {
      out = `\`${out.slice(1, -1).replace(/`|\$\{/g, '\\$&')}\``;
      for (const k of secrets) { out = out.replace(`__${envName(k)}__`, `\${${fromEnv(envName(k))}}`); }
    }
    return out;
  };

  const pages = new Map<number, string>([[0, 'page']]);
  let actionAt = 0;
  let routed = false;
  let offline = false;

  for (const s of steps) {
    let page = pages.get(s.tab ?? 0);
    if (s.kind === 'popup') {
      const name = `page${s.tab}`;
      const opener = [...pages.values()].pop()!;
      body.splice(actionAt, 0, `  const ${name}Opened = ${opener}.waitForEvent('popup');`);
      line(`const ${name} = await ${name}Opened;`);
      pages.set(s.tab ?? 0, name);
      continue;
    }
    if (!page) { flag('this flow starts in a second tab: add the step that opens it'); pages.set(s.tab!, 'page'); page = 'page'; }
    actionAt = body.length;
    if ('target' in s) {
      if (!s.target.unique) { flag('no locator matched only this element; add a data-testid or scope it'); }
      else if (s.target.css) { flag('CSS locator, likely to break when the layout changes; prefer a role, label or test id'); }
    }
    const at = 'target' in s ? `${inFrames(page, s.target.frames)}.${s.target.code}` : '';
    switch (s.kind) {
      case 'goto': viewport ??= s.viewport; line(`await ${page}.goto(${address(s.url)});`); break;
      case 'click': line(`await ${at}.click();`); break;
      case 'dblclick': line(`await ${at}.dblclick();`); break;
      case 'rightclick': line(`await ${at}.click({ button: 'right' });`); break;
      case 'hover': line(`await ${at}.hover();`); break;
      case 'check': line(`await ${at}.check();`); break;
      case 'uncheck': line(`await ${at}.uncheck();`); break;
      case 'fill': line(`await ${at}.fill(${s.target.secret ? fromEnv(envName(s.target.field)) : str(s.value)});`); break;
      case 'append': line(`await ${at}.pressSequentially(${s.target.secret ? fromEnv(envName(s.target.field)) : str(s.value)});`); break;
      case 'select': line(`await ${at}.selectOption({ label: ${str(s.value)} });`); break;
      case 'upload': line(`await ${at}.setInputFiles(${JSON.stringify(s.files)});`); break;
      case 'press': line(`await ${page}.keyboard.press(${str(s.key.replace(/\bCtrl\b/, 'Control').replace(/\bCmd\b/, 'Meta'))});`); break;
      case 'history': line(`await ${page}.${s.action === 'back' ? 'goBack' : s.action === 'forward' ? 'goForward' : 'reload'}();`); break;
      case 'visible': assertions++; line(`await expect(${at}).toBeVisible();`); break;
      case 'hidden': assertions++; line(`await expect(${at}).toBeHidden();`); break;
      case 'text': assertions++; line(`await expect(${inFrames(page, s.frames)}.locator('body')).toContainText(${str(s.text)}, { ignoreCase: true${s.shadow ? '' : ', useInnerText: true'} });`); break;
      case 'url': assertions++; line(`await expect(${page}).toHaveURL(/${escapeRegex(s.part)}/);`); break;
      case 'dialog': {
        // Playwright dismisses dialogs unless told otherwise, and the handler must exist before the action.
        const i = body.length - 1;
        body.splice(Math.max(0, i), 0, `  ${page}.once('dialog', (dialog) => dialog.accept());`);
        break;
      }
      case 'note': flag(s.text); break;
      case 'closeTab': line(`await ${page}.close();`); break;
      case 'route':
        if (routed) { line(`await ${page}.context().unrouteAll({ behavior: 'ignoreErrors' });`); }
        for (const l of routeLines(s, page)) { line(l); }
        routed = s.rules.length > 0 || s.block.length > 0;
        if ((s.network === 'offline') !== offline) { offline = !offline; line(`await ${page}.context().setOffline(${offline});`); }
        if (s.network !== 'none' && s.network !== 'offline') { flag(`the ${s.network} network preset has no Playwright equivalent: delay the requests with page.route`); }
        break;
    }
  }
  if (!assertions) { flag('no assertion was recorded: assert the outcome the user cares about'); }

  const code = [
    `import { test, expect } from '@playwright/test';`,
    '',
    ...(viewport ? [`test.use({ viewport: { width: ${viewport.width}, height: ${viewport.height} } });`, ''] : []),
    `test(${str(title)}, async ({ page }) => {`,
    ...body,
    '});',
    '',
  ].join('\n');
  return { code, origin, env: [...env], review, assertions };
}

/* ------------------------------------------------------------------ checks */

export interface Finding { line: number; level: 'error' | 'warning'; text: string }

/** Blanks comments and the inside of string, template and regex literals, keeping length and line breaks. */
export function maskSource(src: string): string {
  const out = src.split('');
  const blank = (from: number, to: number) => { for (let i = from; i < to && i < out.length; i++) { if (out[i] !== '\n') { out[i] = ' '; } } };
  let last = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? src.length : e; blank(i, end); i = end - 1; continue; }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? src.length : e + 2; blank(i, end); i = end - 1; continue; }
    const regex = c === '/' && (!last || '(,=:[!&|?{};'.includes(last));
    if (c === '"' || c === "'" || c === '`' || regex) {
      let j = i + 1;
      while (j < src.length && src[j] !== c && (c === '`' || src[j] !== '\n')) { if (src[j] === '\\') { j++; } j++; }
      blank(i + 1, j);
      i = j; last = c;
      continue;
    }
    if (!/\s/.test(c)) { last = c; }
  }
  return out.join('');
}

const WEB_FIRST = 'toBeVisible|toBeHidden|toHaveText|toContainText|toHaveValue|toHaveURL|toHaveTitle|toHaveCount|toBeEnabled|toBeDisabled|toBeChecked|toHaveAttribute|toHaveClass';

/** The index of the parenthesis closing the one at `open`. */
function closing(code: string, open: number): number {
  let depth = 0, i = open;
  for (; i < code.length; i++) { if (code[i] === '(') { depth++; } else if (code[i] === ')' && !--depth) { break; } }
  return i;
}

export function lintPlaywright(source: string): Finding[] {
  const code = maskSource(source);
  const found: Finding[] = [];
  const lineOf = (i: number) => source.slice(0, i).split('\n').length;
  const each = (re: RegExp, level: Finding['level'], text: string, on = code) => {
    for (const m of on.matchAll(re)) { found.push({ line: lineOf(m.index!), level, text }); }
  };
  // A delay inside a route handler simulates a slow server; it is not the test sleeping.
  const handlers: Array<[number, number]> = [...code.matchAll(/\.route\s*\(/g)].map((m) => [m.index!, closing(code, code.indexOf('(', m.index!))]);
  for (const m of code.matchAll(/\bwaitForTimeout\s*\(|\bsetTimeout\s*\(/g)) {
    if (!handlers.some(([from, to]) => m.index! > from && m.index! < to)) { found.push({ line: lineOf(m.index!), level: 'error', text: 'fixed sleep: wait for something on screen with a web-first assertion instead' }); }
  }
  each(/\b(?:test|it|describe)(?:\.describe)?\.only\s*\(/g, 'error', '.only silently skips every other test');
  each(new RegExp(`(?<=^[ \\t]*)expect(?:\\.soft)?\\s*\\([^;]*?\\.(?:${WEB_FIRST})\\s*\\(`, 'gm'), 'error', 'missing "await": the assertion is not waited for and can pass wrongly');
  each(/expect\s*\(\s*(true|false|1)\s*\)\s*\.\s*(toBe|toEqual|toBeTruthy|toBeFalsy)/g, 'error', 'assertion on a constant: it can never fail');
  each(/expect\s*\(\s*await\s[^;]*?\.(isVisible|isHidden|isEnabled|isChecked|textContent|innerText|inputValue|count)\s*\(/g, 'warning', 'one-shot check that does not retry: use expect(locator).toBeVisible()/toHaveText()/toHaveCount()');
  each(/\.(nth\s*\(|first\s*\(\s*\)|last\s*\(\s*\))/g, 'warning', 'picks by position: scope the locator so only one element matches');
  each(/force\s*:\s*true/g, 'warning', 'force: true skips the checks a real user is subject to');
  each(/\b(?:test|it|describe)\.(skip|fixme)\s*\(/g, 'warning', 'skipped test: say why in the report');
  each(/\bcatch\s*(\([^)]*\))?\s*\{\s*\}|\.catch\s*\(\s*\(\s*\w*\s*\)\s*=>\s*(\{\s*\}|undefined|null)\s*\)/g, 'warning', 'swallowed error can hide a failure');
  each(/locator\s*\(\s*['"`](xpath=|\/\/|[^'"`]*(nth-of-type|nth-child| > ))/g, 'warning', 'brittle CSS/XPath locator: prefer getByRole, getByLabel or getByTestId', source);
  each(/networkidle/g, 'warning', 'networkidle is unreliable: assert on what appears instead', source);
  each(/(password|passwd|secret|token|api.?key)[^\n;]{0,60}?\.(fill|pressSequentially)\s*\(\s*['"`][^'"`$\n]+['"`]/gi, 'error', 'secret written into the test: read it from process.env', source);
  each(/\/\/ REVIEW:/g, 'warning', 'unresolved REVIEW note from the recorded draft', source);

  for (const m of code.matchAll(/(?<![.\w])(?:test|it)(?:\.only)?\s*\(\s*['"`]/g)) {
    const i = closing(code, code.indexOf('(', m.index!));
    // Page objects often assert inside expectSaved() / verifyTotal() helpers.
    if (!/\b(expect|assert|verify)\w*\s*[.(]/.test(code.slice(m.index!, i))) { found.push({ line: lineOf(m.index!), level: 'error', text: 'test without an assertion: it passes even when the feature is broken' }); }
  }
  return found.sort((a, b) => a.line - b.line);
}

export function formatFindings(file: string, findings: Finding[]): string {
  if (!findings.length) { return `✔ ${file}: no flaky or empty-test patterns found (this does not show the tests pass: run them).`; }
  const errors = findings.filter((f) => f.level === 'error').length;
  return [`${errors ? '✘' : '⚠'} ${file}: ${errors} error(s), ${findings.length - errors} warning(s)`, ...findings.map((f) => `  ${f.level === 'error' ? '✘' : '⚠'} line ${f.line}: ${f.text}`)].join('\n');
}
