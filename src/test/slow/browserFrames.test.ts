import { describe, it, before, after } from 'node:test';
import * as assert from 'assert/strict';
import * as fs from 'fs/promises';
import * as http from 'http';
import { AddressInfo } from 'net';
import { tmpDir } from '../helpers';
import { BrowserSession } from '../../core/testing/browser';
import { findBrowser, launchBrowser } from '../../core/testing/cdp';
import { createTestingTools } from '../../core/testing/tools';
import type { Tool } from '../../core/tool';

/**
 * Iframes (same-origin, and cross-origin which runs in its own process: "localhost" against "127.0.0.1"), open shadow
 * roots, new tabs and simulated failures, driven through the agent tools in a real browser.
 */
const page = (body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body>${body}</body></html>`;

const PAY = page(`<label>Card <input id="card"></label><button onclick="document.getElementById('out').textContent='Paid with '+document.getElementById('card').value; fetch('/api/pay')">Pay now</button><p id="out"></p>`);
const INNER = page(`<button onclick="this.textContent='Agreed'">Agree</button>`);
const MAIN = (other: string) => page(`<h1>Checkout</h1>
<iframe id="pay" src="${other}/pay.html" width="500" height="200" style="margin-left:80px;border:7px solid"></iframe>
<iframe name="terms" src="/inner.html" width="300" height="100"></iframe>
<div id="host"></div>
<a href="/popup.html" target="_blank">Open receipt</a>
<button onclick="fetch('/api/items').then(r => { if (!r.ok) throw 0; return r.json() }).then(d => msg.textContent = d.length + ' items').catch(() => msg.textContent = 'Could not load items')">Load items</button>
<p id="msg"></p>
<script>
const root = document.getElementById('host').attachShadow({ mode: 'open' });
root.innerHTML = '<label>Coupon <input></label><button>Apply coupon</button><p></p>';
root.querySelector('button').onclick = () => root.querySelector('p').textContent = 'Applied ' + root.querySelector('input').value;
</script>`);
const POPUP = page(`<h1>Receipt</h1><button onclick="this.textContent='Downloaded'">Download</button><script>console.error('receipt boom')</script>`);

describe('testing: iframes, shadow DOM and tabs in a real browser', { skip: findBrowser() ? false : 'no Chrome/Edge/Chromium installed' }, () => {
  let server: http.Server;
  let base = '';
  let root = '';
  let session: BrowserSession | undefined;
  let tools: Record<string, Tool>;
  const run = (name: string, args: object = {}) => tools[name].run(args, { root, signal: new AbortController().signal, snapshot: async () => undefined });
  const act = (...steps: object[]) => run('browser_act', { steps });

  before(async () => {
    root = await tmpDir('ica-frames-');
    server = http.createServer((req, res) => {
      const port = (server.address() as AddressInfo).port;
      const html = (body: string) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(body); };
      switch (req.url) {
        case '/': return html(MAIN(`http://localhost:${port}`));
        case '/pay.html': return html(PAY);
        case '/inner.html': return html(INNER);
        case '/popup.html': return html(POPUP);
        case '/api/items': res.writeHead(200, { 'content-type': 'application/json' }); return res.end('[1,2,3]');
        case '/api/pay': res.writeHead(502); return res.end('gateway');
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => server.listen(0, r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    tools = Object.fromEntries(createTestingTools({
      browser: async (create) => {
        if (!session && create) { session = await BrowserSession.start(await launchBrowser({ executable: findBrowser()!, headless: true, width: 1366, height: 800 })); }
        return session;
      },
      closeBrowser: async () => { await session?.close(); session = undefined; return true; },
      artifactsDir: (r) => r, databases: () => [], dbPassword: async () => undefined,
      defaults: () => ({ timeoutSec: 20, ignoreHttpsErrors: false }),
    }).map((t) => [t.spec.function.name, t]));
  });

  after(async () => {
    await session?.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await fs.rm(root, { recursive: true, force: true });
  });

  it('lists what is inside iframes and shadow roots', async () => {
    const out = await run('browser_open', { url: base, wait_for: 'text=Pay now' });
    assert.match(out, /button "Pay now" {2}→ {2}frame=#pay >> text=Pay now/);
    assert.match(out, /frame=iframe\[name="terms"\] >> text=Agree/);
    assert.match(out, /button "Apply coupon"/);
  });

  it('acts inside cross-origin and same-origin iframes and shadow roots, and reports their failures', async () => {
    const out = await act(
      { type: 'frame=#pay >> #card', text: '4111' }, { click: 'text=Pay now' }, { wait_for_text: 'Paid with 4111' },
      { click: 'text=Agree' }, { wait_for_text: 'Agreed' },
      { type: 'label=Coupon', text: 'SAVE' }, { click: 'text=Apply coupon' }, { wait_for_text: 'Applied SAVE' });
    assert.match(out, /all 8 done/);
    assert.match(out, /✘ (API|Fetch) GET .*\/api\/pay → HTTP 502/);
    assert.ok(session!.openUrls().some((u) => u.startsWith('http://localhost')), 'the guard sees the iframe address');
  });

  it('follows a new tab, reports its errors, and returns when it is closed', async () => {
    const opened = await act({ click: 'text=Open receipt' });
    assert.match(opened, /opened a new tab \(tab 1\)/);
    assert.match(opened, /Tabs: 0 .* · 1 \(current\) .*popup\.html/);
    assert.match(opened, /✘ Console error: receipt boom/);
    const out = await act({ click: 'text=Download' }, { wait_for_text: 'Downloaded' }, { close_tab: true }, { wait_for_text: 'Checkout' });
    assert.match(out, /all 4 done/);
    assert.equal(session!.tabs.length, 1);
  });

  it('writes a Playwright draft with frameLocator and popup handling', async () => {
    const out = await run('browser_script', { action: 'generate' });
    assert.match(out, /page\.frameLocator\("#pay"\)\.getByRole\("textbox", \{ name: "Card", exact: true \}\)\.fill\("4111"\)/);
    assert.match(out, /frameLocator\("#pay"\)\.locator\('body'\)\)?\.toContainText\("Paid with 4111"/);
    assert.match(out, /toContainText\("Applied SAVE", \{ ignoreCase: true \}\)/, 'innerText would not reach into the shadow root');
    assert.match(out, /const page1Opened = page\.waitForEvent\('popup'\);\n {2}await page\.getByRole\("link"[^\n]*\n {2}const page1 = await page1Opened;/);
    assert.match(out, /await page1\.getByRole\("button", \{ name: "Download"/);
    assert.match(out, /await page1\.close\(\);/);
  });

  it('copies simulated failures into the draft', async () => {
    await run('browser_script', { action: 'clear' });
    await run('browser_simulate', { rules: [{ match: '/api/items', action: 'respond', status: 500, body: '{}' }] });
    await run('browser_open', { url: base });
    await act({ click: 'text=Load items' }, { wait_for_text: 'Could not load items' });
    const out = await run('browser_script', { action: 'generate' });
    assert.match(out, /await page\.context\(\)\.route\(new RegExp\("\\\\\/api\\\\\/items"\)[\s\S]*status: 500[\s\S]*await page\.goto/);
    await run('browser_simulate', { clear: true });
  });
});
