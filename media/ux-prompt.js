/*
 * ux-prompt.js: decorates the user's prompt bubbles (.msg.user) in the session webview. Loaded after session.js.
 *
 * Design: session.js renders each prompt as `.msg.user` (raw text in data-raw, plus optional .thumbs, .att, .restore).
 * This module only decorates from outside, never editing session.js:
 *   1. Long prompts (> LONG_LINES lines or > LONG_CHARS chars) are clamped to ~4 lines with a fade and a Show more/less button.
 *   2. A prompt containing a list of 3+ numbered/bulleted items gets a compact outline (title line + first items) shown
 *      while collapsed; expanding shows the original text.
 *   3. While a turn's prompt is stuck at the top of the log (session.js makes it sticky), it is squeezed to one line
 *      (class ux-stuck, toggled from a rAF-throttled scroll handler); clicking it jumps back to the start of the turn.
 *   4. Hover actions Copy and Re-run. Re-run reuses the composer's own path: it puts the text in #in, clicks #send (which
 *      runs session.js send()), then restores the draft the user had. Images are not re-sent.
 *   5. Attachment chips and thumbnails are tidied by CSS; clicking a thumbnail toggles a larger view.
 * Idempotent (data-ux-p marks processed nodes), cheap (an observer only inspects nodes added directly under #log or
 * .turn, never the streaming .md subtree), and the only persisted state is none. Pure helpers are exported on
 * window.InfraonUx.prompt and via module.exports for node tests. No network, no telemetry, no inline handlers.
 */
(function () {
  'use strict';
  const LONG_LINES = 4;
  const LONG_CHARS = 280;
  const OUTLINE_SHOW = 3;
  const LIST_RE = /^\s*(?:\d+[.)]|[-*•])\s+(.*\S)\s*$/;

  /** True when a prompt should be clamped. */
  function isLong(text) {
    const t = String(text || '').replace(/\s+$/, '');
    return t.split('\n').length > LONG_LINES || t.length > LONG_CHARS;
  }

  /** Parses a prompt with a list into { title, items, ordered } or null when it has fewer than 3 list items. */
  function parseOutline(text) {
    const lines = String(text || '').split('\n');
    const items = [];
    const head = [];
    let ordered = false;
    for (const line of lines) {
      const m = LIST_RE.exec(line);
      if (m) { if (!items.length) { ordered = /^\s*\d/.test(line); } items.push(m[1]); }
      else if (!items.length && line.trim()) { head.push(line.trim()); }
    }
    if (items.length < 3) { return null; }
    const title = (head.join(' ') || items[0]).slice(0, 200);
    return { title, items, ordered };
  }

  /** One-line preview of a prompt (whitespace collapsed, ellipsis at max). */
  function oneLine(text, max) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  const api = { isLong, parseOutline, oneLine, LONG_LINES, LONG_CHARS };
  if (typeof window !== 'undefined') { window.InfraonUx = window.InfraonUx || {}; window.InfraonUx.prompt = api; }
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; }
  if (typeof document === 'undefined') { return; }

  const log = document.getElementById('log');
  if (!log) { return; }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) { e.className = cls; }
    if (text !== undefined) { e.textContent = text; }
    return e;
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) { return navigator.clipboard.writeText(text).catch(() => {}); }
    const ta = el('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch { /* clipboard unavailable */ }
    ta.remove();
    return Promise.resolve();
  }

  function setExpanded(msg, on) {
    msg.classList.toggle('ux-collapsed', !on);
    const b = msg.querySelector('.ux-more');
    if (b) { b.textContent = on ? 'Show less' : 'Show more'; b.setAttribute('aria-expanded', String(on)); }
  }

  function decorate(msg) {
    if (msg.dataset.uxP) { return; }
    msg.dataset.uxP = '1';
    const raw = msg.dataset.raw || '';
    // Wrap the prompt's own text node so clamping never cuts thumbnails, attachments or buttons.
    let tn = null;
    for (const n of msg.childNodes) { if (n.nodeType === 3 && n.nodeValue.trim()) { tn = n; break; } }
    if (tn) {
      const span = el('span', 'ux-ptext'); msg.replaceChild(span, tn); span.appendChild(tn);
      if (isLong(raw)) {
        msg.classList.add('ux-long');
        const outline = parseOutline(raw);
        if (outline) {
          const box = el('div', 'ux-outline');
          box.appendChild(el('div', 'ux-otitle', outline.title));
          const list = el(outline.ordered ? 'ol' : 'ul', 'ux-olist');
          outline.items.slice(0, OUTLINE_SHOW).forEach((it) => list.appendChild(el('li', '', oneLine(it, 110))));
          box.appendChild(list);
          if (outline.items.length > OUTLINE_SHOW) { box.appendChild(el('div', 'ux-omore', `+ ${outline.items.length - OUTLINE_SHOW} more`)); }
          msg.insertBefore(box, span);
          msg.classList.add('ux-has-outline');
        }
        const more = el('button', 'link ux-more', 'Show more');
        more.type = 'button'; more.setAttribute('aria-expanded', 'false');
        const after = msg.querySelector('.thumbs, .att');
        msg.insertBefore(more, after);
        setExpanded(msg, false);
      }
    }
    // Hover actions.
    const act = el('div', 'ux-pact');
    act.setAttribute('role', 'group'); act.setAttribute('aria-label', 'Prompt actions');
    const copy = el('button', 'icon-btn ux-copy', 'Copy'); copy.type = 'button'; copy.title = 'Copy this prompt';
    act.appendChild(copy);
    if (!msg.classList.contains('mid')) {
      const rerun = el('button', 'icon-btn ux-rerun', 'Re-run'); rerun.type = 'button';
      rerun.title = 'Send this prompt again (images are not re-sent)';
      act.appendChild(rerun);
    }
    msg.appendChild(act);
  }

  function scan(root) {
    const list = root.matches && root.matches('.msg.user') ? [root] : (root.querySelectorAll ? root.querySelectorAll(':scope > .msg.user') : []);
    list.forEach(decorate);
  }

  new MutationObserver((records) => {
    for (const r of records) {
      r.addedNodes.forEach((n) => {
        if (n.nodeType !== 1) { return; }
        const p = n.parentNode;
        if (n.classList.contains('turn')) { scan(n); }
        else if (p === log || (p && p.classList && p.classList.contains('turn'))) { if (n.classList.contains('msg') && n.classList.contains('user')) { decorate(n); } }
      });
    }
  }).observe(log, { childList: true, subtree: true });
  log.querySelectorAll('.msg.user').forEach(decorate);

  log.addEventListener('click', (e) => {
    const t = e.target;
    if (!(t && t.closest)) { return; }
    const msg = t.closest('.msg.user');
    if (!msg) { return; }
    if (t.closest('.ux-more')) { setExpanded(msg, msg.classList.contains('ux-collapsed')); return; }
    if (t.closest('.ux-copy')) {
      const b = t.closest('.ux-copy');
      copyText(msg.dataset.raw || msg.textContent || '').then(() => { b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1200); });
      return;
    }
    if (t.closest('.ux-rerun')) {
      const input = document.getElementById('in'); const send = document.getElementById('send');
      if (!input || !send) { return; }
      const draft = input.value;
      input.value = msg.dataset.raw || '';
      send.click();   // session.js send(): posts the message, clears #in, jumps to the latest
      input.value = draft;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    const img = t.closest('.thumbs img');
    if (img) { img.classList.toggle('ux-zoom'); return; }
    if (msg.classList.contains('ux-stuck') && !t.closest('button, a')) {
      const turn = msg.parentElement;
      if (turn && turn.classList.contains('turn')) { msg.classList.remove('ux-stuck'); turn.scrollIntoView({ block: 'start' }); }
    }
  });

  // Stuck detection: a turn whose top has scrolled above the log's top while its bottom is still in view is "stuck".
  let raf = 0;
  function updateStuck() {
    raf = 0;
    const top = log.getBoundingClientRect().top;
    log.querySelectorAll(':scope > .turn').forEach((turn) => {
      const msg = turn.firstElementChild;
      if (!msg || !msg.classList.contains('user')) { return; }
      const r = turn.getBoundingClientRect();
      const stuck = r.top < top - 1 && r.bottom > top + 40;
      if (msg.classList.contains('ux-stuck') !== stuck) { msg.classList.toggle('ux-stuck', stuck); }
    });
  }
  log.addEventListener('scroll', () => { if (!raf) { raf = requestAnimationFrame(updateStuck); } }, { passive: true });
})();
