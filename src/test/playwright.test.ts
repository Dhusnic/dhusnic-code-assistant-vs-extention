import { describe, it } from 'node:test';
import * as assert from 'assert/strict';
import type { PwLocator } from '../core/testing/locators';
import { formatFindings, lintPlaywright, maskSource, RecordedStep, renderPlaywright } from '../core/testing/playwright';
import { automatePrompt, COMMANDS, parseSlash, testCasesPrompt } from '../core/slash';

const at = (code: string, o: Partial<PwLocator> = {}): PwLocator => ({ code, unique: true, css: false, tag: 'input', type: 'text', secret: false, field: 'email', ...o });

describe('playwright draft', () => {
  it('turns recorded steps into a spec', () => {
    const d = renderPlaywright([
      { kind: 'goto', url: 'http://localhost:3000/login' },
      { kind: 'fill', target: at('getByLabel("Email", { exact: true })'), value: 'a@b.com' },
      { kind: 'click', target: at('getByRole("button", { name: "Sign in", exact: true })') },
      { kind: 'dialog' },
      { kind: 'url', part: '/home?x=1' },
    ], 'signs in');
    assert.equal(d.origin, 'http://localhost:3000');
    assert.equal(d.assertions, 1);
    assert.equal(d.review, 0);
    assert.match(d.code, /page\.goto\("\/login"\)/);
    assert.match(d.code, /page\.once\('dialog'[^\n]*\n {2}await page\.getByRole\("button"/);
    assert.ok(!/\.first\(\)/.test(renderPlaywright([{ kind: 'text', text: 'ok' }]).code));
    assert.match(d.code, /toHaveURL\(\/\\\/home\\\?x=1\/\)/);
  });
  it('keeps secrets out of the code', () => {
    const d = renderPlaywright([
      { kind: 'goto', url: 'http://u:hunter2@app.test/?token=abc123' },
      { kind: 'fill', target: at('getByLabel("Password")', { secret: true, field: 'password' }), value: 's3cret' },
    ]);
    assert.ok(!/hunter2|abc123|s3cret/.test(d.code), d.code);
    assert.deepEqual(d.env, ['TEST_TOKEN', 'TEST_PASSWORD']);
    assert.match(d.code, /goto\(`\/\?token=\$\{process\.env\.TEST_TOKEN!\}`\)/);
  });
  it('flags weak locators and a flow that asserts nothing', () => {
    const steps: RecordedStep[] = [{ kind: 'click', target: at('locator("div > span")', { css: true }) }, { kind: 'click', target: at('getByText("x").nth(1)', { unique: false }) }];
    const d = renderPlaywright(steps);
    assert.equal(d.review, 3);
  });
  it('keeps page text inside string literals', () => {
    const d = renderPlaywright([{ kind: 'text', text: '"); process.exit(1); //\n' }]);
    assert.ok(d.code.includes('toContainText("\\"); process.exit(1); //\\n",'));
  });
});

describe('playwright checks', () => {
  const bad = `test('a', async ({ page }) => {
  await page.waitForTimeout(1000);
  expect(page.getByText('ok')).toBeVisible();
  await page.getByLabel('Password').fill('hunter2');
  await page.locator('//div[1]').first().click({ force: true });
});
test.only('b', async ({ page }) => { await page.goto('/'); });`;
  it('finds flaky and empty tests', () => {
    const text = formatFindings('a.spec.ts', lintPlaywright(bad));
    for (const w of ['fixed sleep', 'missing "await"', 'secret written', 'brittle', 'by position', 'force: true', '.only', 'without an assertion']) { assert.ok(text.includes(w), `${w}\n${text}`); }
  });
  it('accepts a sound test and ignores words in strings and comments', () => {
    const good = `// never use waitForTimeout(
test('shows "waitForTimeout(" (help)', async ({ page }) => {
  await page.goto('https://app.test/x');
  await expect(page.getByRole('heading')).toHaveText(/a\\/b \\(c\\)/);
});
test('page object', async () => { await form.expectSaved(); });`;
    assert.deepEqual(lintPlaywright(good), []);
    assert.equal(maskSource(good).length, good.length);
  });
});

describe('/testcases', () => {
  it('writes a file and sends nothing', () => {
    assert.equal(parseSlash('/testcases specs/login.md')?.known, true);
    assert.match(testCasesPrompt('login', new Date('2026-01-02T00:00:00Z')), /test-cases\/2026-01-02-[\s\S]*Do not send anything/);
  });
});

describe('playwright routes, frames and tabs', () => {
  const rule = { match: '*/api/x*', method: 'get', action: 'delay' as const, delayMs: 50, times: 2 };
  it('emits page.route with the same matching, and the checker allows its delay', () => {
    const d = renderPlaywright([{ kind: 'route', rules: [rule], network: 'offline', block: ['cdn.test'] }, { kind: 'route', rules: [], network: 'none', block: [] }]);
    assert.match(d.code, /route\(new RegExp\("cdn\\\\\.test"\), \(route\) => route\.abort/);
    assert.match(d.code, /method\(\) !== "GET"[\s\S]*\{ times: 2 \}[\s\S]*setOffline\(true\)[\s\S]*unrouteAll[\s\S]*setOffline\(false\)/);
    assert.ok(!lintPlaywright(`test('a', async ({ page }) => {\n${d.code.split('\n').filter((l) => /^ {2}/.test(l)).join('\n')}\n  await expect(page).toHaveURL('/');\n});`).some((f) => f.text.startsWith('fixed sleep')));
  });
  it('declares a second tab even when the recording starts in it', () => {
    const d = renderPlaywright([{ kind: 'press', key: 'Enter', tab: 1 }]);
    assert.match(d.code, /REVIEW: this flow starts in a second tab/);
  });
});

describe('/automate', () => {
  it('is a command whose prompt requires running the tests', () => {
    assert.ok(COMMANDS.some((c) => c.name === 'automate'));
    assert.equal(parseSlash('/automate http://localhost:3000 login')?.known, true);
    assert.match(automatePrompt('login'), /--repeat-each=3/);
    assert.match(automatePrompt(''), /ask me with ask_user_question/);
  });
});
