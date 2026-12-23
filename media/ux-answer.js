/*
 * ux-answer: readability add-ons for the assistant's reply (features 21-27 of the UI plan).
 *
 * Design. session.js owns #log and re-renders a streaming reply's `.md` innerHTML on EVERY token, so anything we add inside `.md`
 * is wiped on each token. We therefore never touch a reply while it streams: a MutationObserver on #log collects the replies
 * (`.msg.assistant`) that changed and decorates each one only after it has been quiet for SETTLE_MS (a debounce per reply). A
 * decoration pass is idempotent: it ends by inserting an empty `span.uxd-mark` as the first child of `.md`, and a reply whose `.md` still contains the
 * mark is skipped. If session.js re-renders the reply later the mark disappears with the old nodes and the next quiet period redoes it.
 * Our own DOM writes are drained with observer.takeRecords() so they never retrigger us.
 *
 *  21 softer inline code: CSS only (ux-answer.css).
 *  22 file refs (`src/host/hub.ts:211-220`) in text and inline code become `.uxd-file` buttons: shortened to basename:lines with the
 *     full path in a tooltip. There is no host "open file" message, so activating one copies the path (and line) to the clipboard.
 *  23 long replies with several headings fold their long sections (heading toggles; Expand/Collapse all bar).
 *  24 TL;DR: a long reply's short opening paragraph is styled as a callout (no duplicated text).
 *  25 lists / tables: CSS only (numbered badges, zebra, horizontal scroll).
 *  26 "Files read (n) · edited (n)" footer derived read-only from the turn's `details.tool` labels (Read/Write/Edit/... + path).
 *  27 the newest reply keeps its action row visible (class uxd-last) and every reply gets a "Copy as Markdown" button (prompt as a
 *     quote + the raw reply).
 *
 * Pure helpers are exported on window.InfraonUx.answer and via module.exports so node tests can use them without a DOM.
 * Prefs (fold on/off) live in localStorage "infraon.ux.answer". No network, no telemetry, no host messages.
 */
(function () {
  'use strict';

  const SETTLE_MS = 250;
  const KEY = 'infraon.ux.answer';
  const EXTS = 'ts|tsx|js|jsx|mjs|cjs|json|md|css|scss|html|py|java|kt|go|rs|c|h|cpp|hpp|cs|rb|php|sh|yml|yaml|toml|xml|sql|vue|svelte|txt|cfg|ini|lock|gradle|swift|mdx';

  /* ------------------------------------------------------------------ pure helpers */

  /** Source for a file-reference regex: a path with a folder and an extension, or a bare name with a well-known extension; optional :line[-line]. */
  const REF_SRC = '(?:\\.{1,2}/)?(?:[\\w@.~-]+/)+[\\w.-]*\\w\\.[A-Za-z][A-Za-z0-9]{0,7}(?::\\d+(?:[-–]\\d+)?)?'
    + '|\\b[\\w-]+(?:\\.[\\w-]+)*\\.(?:' + EXTS + ')(?::\\d+(?:[-–]\\d+)?)?\\b';

  /** Split "src/a/b.ts:12-20" into {path, start, end, label, dir}. Returns null when the text is not exactly a file reference. */
  function parseRef(text) {
    const t = String(text || '').trim();
    if (!t || t.length > 300 || /\s/.test(t)) { return null; }
    const re = new RegExp('^(?:' + REF_SRC + ')$');
    if (!re.test(t)) { return null; }
    const m = /^(.*?)(?::(\d+)(?:[-–](\d+))?)?$/.exec(t);
    const path = m[1];
    if (!/\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(path)) { return null; }
    if (/^\d+(\.\d+)+$/.test(path)) { return null; }
    const start = m[2] ? Number(m[2]) : undefined, end = m[3] ? Number(m[3]) : undefined;
    const base = path.slice(path.lastIndexOf('/') + 1);
    const lines = start === undefined ? '' : ':' + start + (end !== undefined ? '-' + end : '');
    return { path, start, end, label: base + lines, dir: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '', full: path + lines };
  }

  /** Find file references inside running text. Returns [{index, length, ref}] without overlaps; ignores URLs and mid-word hits. */
  function findRefs(text) {
    const out = [], s = String(text || '');
    const re = new RegExp(REF_SRC, 'g');
    let m;
    while ((m = re.exec(s))) {
      const before = m.index ? s[m.index - 1] : '';
      let hit = m[0];
      const after = s[m.index + hit.length] || '';
      if (/[\w/@-]/.test(before) || before === ':' || before === '.' && /[\w]/.test(s[m.index - 2] || '')) { continue; }
      if (/^[\w-]/.test(after) && !/[.:]/.test(hit.slice(-1))) { continue; }
      hit = hit.replace(/[.,;:]+$/, '');
      const ref = parseRef(hit);
      if (ref) { out.push({ index: m.index, length: hit.length, ref }); }
    }
    return out;
  }

  /** Parse a step label ("Read src/a.ts", "Edit src/a.ts (2 changes)", "Write x") into {verb, path} or null. */
  function parseStepLabel(label) {
    const m = /^\s*(Read|Write|Edit|Create|Delete|Move|Copy|Patch|Update)\b\s*:?\s*(.+?)\s*$/i.exec(String(label || '').replace(/\s+/g, ' '));
    if (!m) { return null; }
    let p = m[2].replace(/\s+\([^)]*\)\s*$/, '').replace(/\s+[+−-]\d+.*$/, '').replace(/\s*→.*$/, '').replace(/^["'`]|["'`]$/g, '').trim();
    if (!p || p.length > 260 || /^(folder|dir|directory)\b/i.test(p)) { return null; }
    const verb = m[1].toLowerCase();
    return { verb, path: p.replace(/:\d+(?:[-–]\d+)?$/, '') };
  }

  /** From step rows [{label, edit}] derive unique read and edited files. A file that was edited is listed under edited only when never just read. */
  function summarizeFiles(rows) {
    const read = [], edited = [];
    const seenR = new Set(), seenE = new Set();
    for (const r of rows || []) {
      const p = parseStepLabel(r.label);
      if (!p) { continue; }
      const isEdit = /^(write|edit|create|delete|move|patch|update)$/.test(p.verb) || (!!r.edit && p.verb !== 'read');
      if (isEdit) { if (!seenE.has(p.path)) { seenE.add(p.path); edited.push(p.path); } }
      else if (!seenR.has(p.path)) { seenR.add(p.path); read.push(p.path); }
    }
    return { read, edited };
  }

  /** Should the reply's opening paragraph be shown as a TL;DR callout? */
  function wantsTldr(raw, firstParaLen, hasHeadingBefore) {
    const s = String(raw || '');
    if (s.length < 1800 || hasHeadingBefore) { return false; }
    if (/^\s{0,3}#{1,6}\s*(tl;?dr|summary|overview)\b/im.test(s)) { return false; }
    return firstParaLen >= 30 && firstParaLen <= 420;
  }

  /** Decide which sections start collapsed. lens = text length of each section body. Returns booleans, or all false when not worth folding. */
  function foldPlan(lens, total) {
    const n = (lens || []).length;
    if (n < 3 || total < 3000) { return (lens || []).map(() => false); }
    return lens.map((l, i) => i > 0 && l > 1200);
  }

  /** The "Copy as Markdown" payload: the prompt as a quote followed by the raw reply. */
  function toMarkdown(prompt, raw) {
    const q = String(prompt || '').trim();
    const body = String(raw || '').trim();
    if (!q) { return body; }
    return q.split('\n').map((l) => '> ' + l).join('\n') + '\n\n' + body + '\n';
  }

  function formatCount(n) { return String(n); }

  const api = { parseRef, findRefs, parseStepLabel, summarizeFiles, wantsTldr, foldPlan, toMarkdown, formatCount, SETTLE_MS };
  if (typeof window !== 'undefined') { window.InfraonUx = window.InfraonUx || {}; window.InfraonUx.answer = api; }
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; }
  if (typeof document === 'undefined') { return; }

  /* ------------------------------------------------------------------ DOM side */

  const log = document.getElementById('log');
  if (!log) { return; }
  let prefs = { fold: true };
  try { prefs = Object.assign(prefs, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch (_e) { /* storage unavailable */ }
  const savePrefs = () => { try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch (_e) { /* ignore */ } };

  const SKIP = 'pre, a, button, .codeblock, .mermaid-block, .uxd-file, .uxd-tools, .uxd-files, script, style, textarea';
  const timers = new Map();
  const turnTimers = new Map();
  let lastTimer = 0;
  let observer = null;
  const drain = () => { if (observer) { observer.takeRecords(); } };

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) { e.className = cls; }
    if (text !== undefined) { e.textContent = text; }
    return e;
  }

  async function copy(text, btn) {
    try { await navigator.clipboard.writeText(text); } catch (_e) {
      const t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select();
      try { document.execCommand('copy'); } catch (_e2) { /* ignore */ }
      t.remove();
    }
    if (btn) {
      const old = btn.getAttribute('data-uxd-old') || btn.textContent;
      btn.setAttribute('data-uxd-old', old);
      btn.classList.add('uxd-done'); btn.textContent = btn.classList.contains('uxd-mdcopy') ? '✓' : 'Copied ✓';
      setTimeout(() => { btn.classList.remove('uxd-done'); btn.textContent = old; }, 1200);
    }
  }

  function makeFileEl(ref, tag) {
    const s = el(tag || 'span', 'uxd-file', ref.label);
    s.setAttribute('role', 'button'); s.tabIndex = 0;
    s.dataset.uxdPath = ref.full;
    s.title = (ref.dir ? ref.dir + '/' : '') + ref.label + '\nClick to copy the path';
    s.setAttribute('aria-label', 'File ' + ref.full + ', activate to copy the path');
    return s;
  }

  function linkRefs(md) {
    // Inline code that is exactly a file reference.
    md.querySelectorAll('code').forEach((c) => {
      if (c.closest('pre, .codeblock, .mermaid-block, a, .uxd-file')) { return; }
      const ref = parseRef(c.textContent);
      if (!ref) { return; }
      c.classList.add('uxd-file'); c.textContent = ref.label;
      c.setAttribute('role', 'button'); c.tabIndex = 0; c.dataset.uxdPath = ref.full;
      c.title = (ref.dir ? ref.dir + '/' : '') + ref.label + '\nClick to copy the path';
      c.setAttribute('aria-label', 'File ' + ref.full + ', activate to copy the path');
    });
    // Plain text nodes.
    const walker = document.createTreeWalker(md, 4, {
      acceptNode: (n) => (n.nodeValue.length > 3 && n.parentElement && !n.parentElement.closest(SKIP) && !n.parentElement.closest('code') ? 1 : 2),
    });
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) { nodes.push(n); }
    for (const node of nodes) {
      const hits = findRefs(node.nodeValue);
      if (!hits.length) { continue; }
      const frag = document.createDocumentFragment();
      let pos = 0;
      for (const h of hits) {
        if (h.index > pos) { frag.appendChild(document.createTextNode(node.nodeValue.slice(pos, h.index))); }
        frag.appendChild(makeFileEl(h.ref));
        pos = h.index + h.length;
      }
      if (pos < node.nodeValue.length) { frag.appendChild(document.createTextNode(node.nodeValue.slice(pos))); }
      node.parentNode.replaceChild(frag, node);
    }
  }

  function tldr(md, raw) {
    const first = md.firstElementChild;
    if (!first || first.tagName !== 'P') { return; }
    const len = first.textContent.trim().length;
    if (wantsTldr(raw, len, false)) { first.classList.add('uxd-tldr'); first.setAttribute('data-uxd-label', 'TL;DR'); }
  }

  function setFold(head, body, closed) {
    head.setAttribute('aria-expanded', closed ? 'false' : 'true');
    body.hidden = closed; head.classList.toggle('uxd-closed', closed);
  }

  function foldSections(md, raw) {
    const kids = [...md.children];
    const levels = {};
    kids.forEach((k) => { const m = /^H([1-3])$/.exec(k.tagName); if (m) { levels[m[1]] = (levels[m[1]] || 0) + 1; } });
    const lv = ['1', '2', '3'].find((l) => levels[l] >= 2);
    if (!lv || (raw || '').length < 3000) { return; }
    const tag = 'H' + lv;
    const secs = [];
    let curSec = null;
    for (const k of kids) {
      if (k.tagName === tag) { curSec = { head: k, nodes: [] }; secs.push(curSec); }
      else if (/^H[1-6]$/.test(k.tagName) && Number(k.tagName[1]) < Number(lv)) { curSec = null; }
      else if (curSec) { curSec.nodes.push(k); }
    }
    const usable = secs.filter((s) => s.nodes.length);
    if (usable.length < 3) { return; }
    const plan = foldPlan(usable.map((s) => s.nodes.reduce((a, x) => a + x.textContent.length, 0)), raw.length);
    const bodies = [];
    usable.forEach((s, i) => {
      const body = el('div', 'uxd-sec');
      s.head.parentNode.insertBefore(body, s.nodes[0]);
      s.nodes.forEach((x) => body.appendChild(x));
      s.head.classList.add('uxd-fold'); s.head.setAttribute('role', 'button'); s.head.tabIndex = 0;
      const id = 'uxd-s' + Math.random().toString(36).slice(2, 8);
      body.id = id; s.head.setAttribute('aria-controls', id);
      setFold(s.head, body, prefs.fold && plan[i]);
      bodies.push({ head: s.head, body });
    });
    const bar = el('div', 'uxd-tools');
    const ex = el('button', 'uxd-btn', 'Expand all'), co = el('button', 'uxd-btn', 'Collapse all');
    ex.type = co.type = 'button'; ex.dataset.uxdAll = 'open'; co.dataset.uxdAll = 'close';
    ex.title = 'Expand every section'; co.title = 'Collapse every section';
    bar.append(el('span', 'uxd-tools-l', usable.length + ' sections'), ex, co);
    md.insertBefore(bar, md.firstChild);
  }

  function stepRows(turn) {
    const rows = [];
    turn.querySelectorAll('details.tool').forEach((d) => {
      if (d.closest('.sublog')) { return; }
      const l = d.querySelector('summary .label') || d.querySelector('summary');
      if (l) { rows.push({ label: l.textContent, edit: d.classList.contains('edit') }); }
    });
    return rows;
  }

  function chipList(title, paths) {
    const box = el('div', 'uxd-fgrp');
    box.append(el('div', 'uxd-fh', title + ' (' + formatCount(paths.length) + ')'));
    const list = el('div', 'uxd-flist');
    paths.slice(0, 60).forEach((p) => { const r = parseRef(p) || { path: p, label: p.slice(p.lastIndexOf('/') + 1), dir: p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '', full: p }; list.appendChild(makeFileEl(r, 'span')); });
    if (paths.length > 60) { list.appendChild(el('span', 'uxd-more', '+' + (paths.length - 60) + ' more')); }
    box.appendChild(list);
    return box;
  }

  function refreshFooter(turn) {
    const replies = turn.querySelectorAll(':scope > .msg.assistant');
    turn.querySelectorAll(':scope > .msg.assistant > .uxd-files').forEach((f) => f.remove());
    const last = replies[replies.length - 1];
    if (!last) { return; }
    const { read, edited } = summarizeFiles(stepRows(turn));
    if (!read.length && !edited.length) { return; }
    const d = el('details', 'uxd-files');
    const s = el('summary');
    s.textContent = 'Files read (' + read.length + ') · edited (' + edited.length + ')';
    d.appendChild(s);
    if (edited.length) { d.appendChild(chipList('Edited', edited)); }
    if (read.length) { d.appendChild(chipList('Read', read)); }
    const acts = last.querySelector('.msg-actions');
    last.insertBefore(d, acts || null);
  }

  function ensureActions(reply) {
    const acts = reply.querySelector('.msg-actions');
    if (!acts || acts.querySelector('.uxd-mdcopy')) { return; }
    const b = el('button', 'ma uxd-mdcopy', 'MD');
    b.type = 'button'; b.title = 'Copy as Markdown (your prompt as a quote, then this reply)'; b.setAttribute('aria-label', 'Copy as Markdown');
    acts.appendChild(b);
  }

  function promptOf(reply) {
    let p = reply.previousElementSibling;
    while (p && !p.matches('.msg.user')) { p = p.previousElementSibling; }
    if (!p && reply.parentElement && reply.parentElement.classList.contains('turn')) {
      const t = reply.parentElement.previousElementSibling;
      if (t && t.matches('.msg.user')) { p = t; }
    }
    return p ? p.dataset.raw || '' : '';
  }

  function markLast() {
    clearTimeout(lastTimer);
    lastTimer = setTimeout(() => {
      const all = log.querySelectorAll('.msg.assistant');
      log.querySelectorAll('.msg.assistant.uxd-last').forEach((r) => r.classList.remove('uxd-last'));
      if (all.length) { all[all.length - 1].classList.add('uxd-last'); }
      drain();
    }, 60);
  }

  function decorate(reply) {
    const md = reply.querySelector(':scope > .md');
    if (!md || !md.firstElementChild || md.querySelector('.uxd-mark')) { return; }
    const raw = reply.dataset.raw || md.textContent || '';
    try { linkRefs(md); } catch (_e) { /* a bad node must not break the others */ }
    try { tldr(md, raw); } catch (_e) { /* ignore */ }
    try { foldSections(md, raw); } catch (_e) { /* ignore */ }
    md.insertBefore(el('span', 'uxd-mark'), md.firstChild);   // first, not last: a trailing child would stop the final <p> being :last-child
    ensureActions(reply);
  }

  function pass(reply) {
    timers.delete(reply);
    if (!reply.isConnected) { return; }
    decorate(reply);
    const turn = reply.closest('.turn') || log;
    try { refreshFooter(turn); } catch (_e) { /* ignore */ }
    markLast();
    drain();
  }

  function schedule(reply) {
    clearTimeout(timers.get(reply));
    timers.set(reply, setTimeout(() => pass(reply), SETTLE_MS));
  }

  function scheduleTurn(turn) {
    clearTimeout(turnTimers.get(turn));
    turnTimers.set(turn, setTimeout(() => { turnTimers.delete(turn); if (turn.isConnected) { refreshFooter(turn); drain(); } }, SETTLE_MS));
  }

  function onNode(n) {
    if (!n || n.nodeType !== 1) { n = n && n.parentElement; }
    if (!n || !n.closest) { return; }
    if (n.closest('.uxd-files, .uxd-tools, .uxd-mark')) { return; }
    const reply = n.closest('.msg.assistant');
    if (reply) { schedule(reply); return; }
    if (n.matches('.msg.assistant')) { schedule(n); return; }
    if (n.matches('details.tool, .turn') || n.closest('details.tool')) { scheduleTurn(n.closest('.turn') || log); }
    n.querySelectorAll('.msg.assistant').forEach(schedule);
  }

  observer = new MutationObserver((recs) => {
    const seen = new Set();
    for (const r of recs) {
      const t = r.target;
      if (r.type === 'childList') {
        if (r.addedNodes.length) { r.addedNodes.forEach((a) => { if (!seen.has(a)) { seen.add(a); onNode(a); } }); }
        else if (!seen.has(t)) { seen.add(t); onNode(t); }
      }
    }
  });
  observer.observe(log, { childList: true, subtree: true });

  /* ---- interaction (delegated) */
  function activateFile(t) { copy(t.dataset.uxdPath, null); const old = t.title; t.title = 'Copied ✓'; t.classList.add('uxd-done'); setTimeout(() => { t.classList.remove('uxd-done'); t.title = old; }, 1200); }
  function toggleHead(h) {
    const body = h.nextElementSibling;
    if (body && body.classList.contains('uxd-sec')) { setFold(h, body, !body.hidden); }
  }
  log.addEventListener('click', (e) => {
    const t = e.target.closest ? e.target.closest('.uxd-file, .uxd-fold, .uxd-btn, .uxd-mdcopy') : null;
    if (!t) { return; }
    if (t.classList.contains('uxd-file')) { e.preventDefault(); activateFile(t); return; }
    if (t.classList.contains('uxd-fold')) { toggleHead(t); return; }
    if (t.classList.contains('uxd-btn')) {
      const md = t.closest('.md'); if (!md) { return; }
      const close = t.dataset.uxdAll === 'close';
      md.querySelectorAll('.uxd-fold').forEach((h) => { const b = h.nextElementSibling; if (b && b.classList.contains('uxd-sec')) { setFold(h, b, close); } });
      prefs.fold = close || prefs.fold; savePrefs();
      return;
    }
    if (t.classList.contains('uxd-mdcopy')) {
      const reply = t.closest('.msg.assistant');
      if (reply) { copy(toMarkdown(promptOf(reply), reply.dataset.raw || ''), t); }
    }
  });
  log.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') { return; }
    const t = e.target.closest ? e.target.closest('.uxd-file, .uxd-fold') : null;
    if (!t) { return; }
    e.preventDefault();
    if (t.classList.contains('uxd-file')) { activateFile(t); } else { toggleHead(t); }
  });

  // Replay / already-rendered content.
  log.querySelectorAll('.msg.assistant').forEach(schedule);
})();
