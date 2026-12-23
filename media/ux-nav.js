/* ux-nav: conversation navigation add-on for the session webview (features 28-31). Loaded after session.js; it decorates the
 * DOM from outside and never edits session.js. Pieces:
 *  - Outline rail (28): a thin fixed strip over the right edge of #log with one tick per .turn, positioned in proportion to the
 *    turn's place in the scroll height, coloured by what happened in it (failed / edited / running), the turn in view highlighted.
 *    Click or Enter on a tick scrolls to that turn.
 *  - New-output counter (29): while #jumpLatest is visible, counts new steps / messages and shows "N new" inside the button;
 *    resets when the button hides. Older turns get .uxn-old (slightly dimmed, full opacity on hover/focus).
 *  - Search (30): Ctrl/Cmd+F opens a small bar; the query matches whole blocks (.msg, details.tool, .notice) by text, with
 *    All / Errors / Edits / Agents filters. Enter / Shift+Enter or the arrows step through hits, Esc closes. Hit blocks get .uxn-hit,
 *    the current one .uxn-cur, and collapsed <details> ancestors are opened to show it.
 *  - Keyboard (31): J/K step between steps (details.tool outside .sublog), Enter toggles the current step, E expands all, C collapses
 *    all, ? shows a help overlay. Never fires from a typing target (#in, any input/textarea/select/contenteditable), with a
 *    modifier key, or when focus is on a button/link/summary, so it cannot clash with session.js handlers (which act on Escape, Enter
 *    inside their own fields, and PageUp/ArrowUp/Home pinning).
 * Work is cheap: mutations are filtered to turn/step nodes and rebuilt on a debounce, never per streamed token. Pure helpers are exposed
 * on window.InfraonUx.nav and via module.exports for node tests. Every DOM touch is guarded. Pref (outline on/off, read only) read from
 * localStorage "infraon.ux.nav". Classes are all prefixed .uxn-. */
(function () {
  'use strict';

  // ---- pure helpers (testable without a DOM) ----
  /** True when keyboard shortcuts must not fire for this event target (duck-typed so tests need no DOM). */
  function isTypingTarget(t) {
    if (!t) { return false; }
    const tag = String(t.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!t.isContentEditable;
  }
  /** True when focus sits on something that handles Enter/letters itself. */
  function isInteractiveTarget(t) {
    if (!t) { return false; }
    return /^(BUTTON|A|SUMMARY)$/.test(String(t.tagName || '').toUpperCase());
  }
  /** Decide what a keydown means: returns an action name or null. */
  function keyAction(e) {
    if (!e || e.ctrlKey || e.metaKey || e.altKey) { return null; }
    if (isTypingTarget(e.target)) { return null; }
    const k = e.key;
    if (k === '?') { return 'help'; }
    if (k === 'j' || k === 'J') { return 'next'; }
    if (k === 'k' || k === 'K') { return 'prev'; }
    if (k === 'e' || k === 'E') { return 'expandAll'; }
    if (k === 'c' || k === 'C') { return 'collapseAll'; }
    if (k === 'Enter' && !isInteractiveTarget(e.target)) { return 'toggle'; }
    return null;
  }
  /** Next index in a list of length len, from cur (-1 = none), clamped (no wrap). */
  function stepIndex(cur, len, dir) {
    if (len <= 0) { return -1; }
    if (cur < 0) { return dir > 0 ? 0 : len - 1; }
    return Math.max(0, Math.min(len - 1, cur + dir));
  }
  /** Wrapping variant for search hits. */
  function wrapIndex(cur, len, dir) {
    if (len <= 0) { return -1; }
    if (cur < 0) { return dir > 0 ? 0 : len - 1; }
    return (cur + dir + len) % len;
  }
  /** Indexes of items whose text contains every whitespace-separated term of query (case-insensitive). Empty query matches all. */
  function matchIndexes(query, texts) {
    const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    for (let i = 0; i < texts.length; i++) {
      const t = String(texts[i] || '').toLowerCase();
      if (terms.every((w) => t.includes(w))) { out.push(i); }
    }
    return out;
  }
  /** Which filter kinds an item (described by plain flags) belongs to. */
  function itemKinds(f) {
    const k = ['all'];
    if (f.error) { k.push('errors'); }
    if (f.edit) { k.push('edits'); }
    if (f.agent) { k.push('agents'); }
    return k;
  }
  /** "3 new" / "99+ new" label; empty for 0. */
  function countLabel(n) { return n > 0 ? `${n > 99 ? '99+' : n} new` : ''; }
  /** Status class for one outline tick from flags: failed beats running beats edited. */
  function tickState(f) { return f.fail ? 'fail' : f.running ? 'run' : f.edit ? 'edit' : ''; }
  /** Percent position (0-100) of an offset inside a scroll height. */
  function pct(offset, total) { return total > 0 ? Math.max(0, Math.min(100, (offset / total) * 100)) : 0; }
  /** First line of a prompt, shortened for a tooltip. */
  function shortTitle(text, n) {
    const line = String(text || '').split('\n').find((l) => l.trim()) || '';
    const s = line.trim().replace(/\s+/g, ' ');
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  const helpers = { isTypingTarget, isInteractiveTarget, keyAction, stepIndex, wrapIndex, matchIndexes, itemKinds, countLabel, tickState, pct, shortTitle };
  if (typeof module !== 'undefined' && module.exports) { module.exports = helpers; }
  if (typeof window !== 'undefined') { window.InfraonUx = window.InfraonUx || {}; window.InfraonUx.nav = helpers; }
  if (typeof document === 'undefined') { return; }

  // ---- DOM wiring ----
  const log = document.getElementById('log');
  if (!log) { return; }
  const jumpBtn = document.getElementById('jumpLatest');
  const KEY = 'infraon.ux.nav';
  let prefs = { outline: true };
  try { prefs = Object.assign(prefs, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch (_) { /* storage unavailable */ }
  const reduceMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const smooth = () => (reduceMotion() ? 'auto' : 'smooth');
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) { n.className = cls; } if (text) { n.textContent = text; } return n; };

  // Outline rail (28)
  const rail = el('nav', 'uxn-rail');
  rail.setAttribute('aria-label', 'Conversation outline');
  document.body.appendChild(rail);
  let ticks = [];
  const turns = () => [...log.querySelectorAll(':scope > .turn')];
  function placeRail() {
    const r = log.getBoundingClientRect();
    rail.style.top = `${r.top}px`; rail.style.height = `${r.height}px`;
    rail.hidden = !prefs.outline || turns().length < 2 || r.height < 120;
  }
  function rebuildRail() {
    placeRail();
    const ts = turns();
    if (rail.hidden) { return; }
    const lr = log.getBoundingClientRect();
    const total = log.scrollHeight;
    while (ticks.length > ts.length) { ticks.pop().remove(); }
    while (ticks.length < ts.length) {
      const b = el('button', 'uxn-tick'); b.type = 'button';
      b.addEventListener('click', () => { const t = turns()[ticks.indexOf(b)]; if (t) { log.scrollTo({ top: Math.max(0, t.getBoundingClientRect().top - log.getBoundingClientRect().top + log.scrollTop - 4), behavior: smooth() }); } });
      rail.appendChild(b); ticks.push(b);
    }
    ts.forEach((t, i) => {
      const b = ticks[i];
      const off = t.getBoundingClientRect().top - lr.top + log.scrollTop;
      b.style.top = `calc(${pct(off, total)}% )`;
      b.style.height = `${Math.max(4, Math.min(40, (t.offsetHeight / Math.max(1, total)) * lr.height))}px`;
      const st = tickState({ fail: !!t.querySelector('details.tool.fail'), running: !!t.querySelector('details.tool.running'), edit: !!t.querySelector('details.tool.edit') });
      b.dataset.state = st;
      const u = t.querySelector(':scope > .msg.user');
      const label = `Turn ${i + 1}: ${shortTitle(u ? (u.dataset.raw || u.textContent) : '', 60)}${st ? ` (${st === 'fail' ? 'has errors' : st === 'run' ? 'running' : 'edited files'})` : ''}`;
      b.title = label; b.setAttribute('aria-label', label);
    });
    markActive();
    ts.forEach((t, i) => t.classList.toggle('uxn-old', i < ts.length - 1));
  }
  let activeRaf = 0;
  function markActive() {
    activeRaf = 0;
    if (rail.hidden) { return; }
    const lt = log.getBoundingClientRect().top + 40;
    const ts = turns();
    let idx = 0;
    for (let i = 0; i < ts.length; i++) { if (ts[i].getBoundingClientRect().top <= lt) { idx = i; } else { break; } }
    ticks.forEach((b, i) => { b.classList.toggle('uxn-active', i === idx); if (i === idx) { b.setAttribute('aria-current', 'true'); } else { b.removeAttribute('aria-current'); } });
  }
  log.addEventListener('scroll', () => { if (!activeRaf) { activeRaf = requestAnimationFrame(markActive); } }, { passive: true });

  // New-output counter (29)
  let fresh = 0;
  let badge = null;
  function showCount() {
    if (!jumpBtn) { return; }
    if (!badge || !badge.isConnected) { badge = el('span', 'uxn-count'); badge.setAttribute('aria-live', 'polite'); jumpBtn.appendChild(badge); }
    badge.textContent = countLabel(fresh); badge.hidden = fresh === 0;
  }
  function countAdded(nodes) {
    if (!jumpBtn || jumpBtn.hidden) { return; }
    for (const n of nodes) { if (n.nodeType === 1 && (n.matches('details.tool, .msg, .notice, .approve') || n.querySelector('details.tool'))) { fresh += n.matches('details.tool') ? 1 : Math.max(1, n.querySelectorAll('details.tool').length); } }
    showCount();
  }

  let rebuildTimer = 0;
  const scheduleRebuild = () => { if (!rebuildTimer) { rebuildTimer = setTimeout(() => { rebuildTimer = 0; rebuildRail(); if (search.open) { runSearch(true); } }, 200); } };
  const relevant = (n) => n.nodeType === 1 && (n.classList.contains('turn') || n.matches('details.tool, .msg, .notice') || !!n.querySelector('details.tool'));
  const mo = new MutationObserver((recs) => {
    let touched = false;
    for (const r of recs) {
      if (r.type === 'attributes') { if (r.target.matches && r.target.matches('details.tool')) { touched = true; } continue; }
      for (const n of r.addedNodes) { if (relevant(n)) { touched = true; countAdded([n]); } }
      for (const n of r.removedNodes) { if (n.nodeType === 1 && n.classList.contains('turn')) { touched = true; } }
    }
    if (touched) { scheduleRebuild(); }
  });
  mo.observe(log, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  if (jumpBtn) {
    new MutationObserver(() => { if (jumpBtn.hidden) { fresh = 0; showCount(); } }).observe(jumpBtn, { attributes: true, attributeFilter: ['hidden'] });
  }
  if (typeof ResizeObserver === 'function') { new ResizeObserver(() => scheduleRebuild()).observe(log); }
  window.addEventListener('resize', scheduleRebuild);

  // Search (30)
  const search = { open: false, filter: 'all', hits: [], cur: -1 };
  const bar = el('div', 'uxn-search'); bar.hidden = true; bar.setAttribute('role', 'search'); bar.setAttribute('aria-label', 'Search conversation');
  const qIn = el('input', 'uxn-q'); qIn.type = 'search'; qIn.placeholder = 'Search conversation'; qIn.setAttribute('aria-label', 'Search conversation');
  const info = el('span', 'uxn-info'); info.setAttribute('aria-live', 'polite');
  const mkBtn = (txt, title, fn) => { const b = el('button', 'uxn-btn', txt); b.type = 'button'; b.title = title; b.setAttribute('aria-label', title); b.addEventListener('click', fn); return b; };
  const chips = {};
  const chipBox = el('span', 'uxn-chips'); chipBox.setAttribute('role', 'group'); chipBox.setAttribute('aria-label', 'Filter');
  [['all', 'All'], ['errors', 'Errors'], ['edits', 'Edits'], ['agents', 'Agents']].forEach(([k, label]) => {
    const b = el('button', 'uxn-chip', label); b.type = 'button'; b.setAttribute('aria-pressed', k === 'all' ? 'true' : 'false');
    b.addEventListener('click', () => { search.filter = k; for (const c in chips) { chips[c].setAttribute('aria-pressed', String(c === k)); } runSearch(false); qIn.focus(); });
    chips[k] = b; chipBox.appendChild(b);
  });
  bar.append(qIn, info, mkBtn('↑', 'Previous match (Shift+Enter)', () => go(-1)), mkBtn('↓', 'Next match (Enter)', () => go(1)), chipBox, mkBtn('×', 'Close search (Esc)', () => closeSearch()));
  document.body.appendChild(bar);

  const CAND = '.msg, details.tool, .notice';
  const flagsOf = (n) => ({
    error: n.matches('details.tool.fail, .notice, .msg.info.error') || !!n.querySelector('details.tool.fail, .fail'),
    edit: n.matches('details.tool.edit') || !!n.querySelector('details.tool.edit'),
    agent: n.matches('details.tool.agent-tool') || !!n.querySelector('details.tool.agent-tool, .agent-chip'),
  });
  function clearMarks() { for (const n of log.querySelectorAll('.uxn-hit, .uxn-cur')) { n.classList.remove('uxn-hit', 'uxn-cur'); } }
  function runSearch(keepPos) {
    const prev = keepPos && search.hits[search.cur];
    clearMarks();
    const q = qIn.value.trim();
    document.body.classList.toggle('uxn-searching', search.open && (q !== '' || search.filter !== 'all'));
    if (!q && search.filter === 'all') { search.hits = []; search.cur = -1; info.textContent = ''; return; }
    const cands = [...log.querySelectorAll(CAND)].filter((n) => itemKinds(flagsOf(n)).includes(search.filter));
    let idx = matchIndexes(q, cands.map((n) => n.textContent));
    const set = new Set(idx.map((i) => cands[i]));
    idx = idx.filter((i) => ![...cands[i].querySelectorAll(CAND)].some((d) => set.has(d)));   // keep the innermost block only
    search.hits = idx.map((i) => cands[i]);
    search.hits.forEach((n) => n.classList.add('uxn-hit'));
    search.cur = prev && search.hits.includes(prev) ? search.hits.indexOf(prev) : (search.hits.length ? 0 : -1);
    if (!keepPos && search.cur >= 0) { focusHit(); } else { paintCur(); }
  }
  function paintCur() {
    info.textContent = search.hits.length ? `${search.cur + 1} of ${search.hits.length}` : (qIn.value.trim() || search.filter !== 'all' ? 'No matches' : '');
    search.hits.forEach((n, i) => n.classList.toggle('uxn-cur', i === search.cur));
  }
  function focusHit() {
    paintCur();
    const n = search.hits[search.cur];
    if (!n) { return; }
    for (let p = n; p && p !== log; p = p.parentElement) { if (p.tagName === 'DETAILS' && !p.open) { p.open = true; } }
    n.scrollIntoView({ block: 'center', behavior: smooth() });
  }
  function go(dir) { if (!search.hits.length) { return; } search.cur = wrapIndex(search.cur, search.hits.length, dir); focusHit(); }
  function openSearch() {
    search.open = true; bar.hidden = false;
    const sel = window.getSelection && String(window.getSelection() || '').trim();
    if (sel && sel.length < 80 && !sel.includes('\n')) { qIn.value = sel; }
    qIn.focus(); qIn.select(); runSearch(false);
  }
  function closeSearch() { search.open = false; bar.hidden = true; clearMarks(); document.body.classList.remove('uxn-searching'); search.hits = []; search.cur = -1; }
  let qTimer = 0;
  qIn.addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(() => runSearch(false), 120); });
  qIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); clearTimeout(qTimer); if (search.hits.length === 0) { runSearch(false); } else { go(e.shiftKey ? -1 : 1); } }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSearch(); const c = document.getElementById('in'); if (c) { c.focus(); } }
  });

  // Keyboard navigation (31)
  let curStep = null;
  const steps = () => [...log.querySelectorAll('details.tool')].filter((d) => !d.closest('.sublog') && d.getClientRects().length > 0);
  function setStep(d) {
    if (curStep) { curStep.classList.remove('uxn-step'); }
    curStep = d;
    if (d) { d.classList.add('uxn-step'); d.scrollIntoView({ block: 'nearest', behavior: smooth() }); }
  }
  const help = el('div', 'uxn-help'); help.hidden = true; help.setAttribute('role', 'dialog'); help.setAttribute('aria-label', 'Keyboard shortcuts'); help.tabIndex = -1;
  help.innerHTML = '<div class="uxn-help-box"><b>Keyboard shortcuts</b><dl>' +
    '<dt>J / K</dt><dd>Next / previous step</dd><dt>Enter</dt><dd>Expand or collapse the current step</dd>' +
    '<dt>E / C</dt><dd>Expand / collapse all steps</dd><dt>Ctrl/Cmd + F</dt><dd>Search the conversation</dd>' +
    '<dt>?</dt><dd>Show or hide this help</dd><dt>Esc</dt><dd>Close search or help</dd></dl>' +
    '<p>Shortcuts are off while you type in the message box.</p></div>';
  document.body.appendChild(help);
  help.addEventListener('click', () => { help.hidden = true; });
  help.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); help.hidden = true; } });

  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) { return; }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); openSearch(); return; }
    if (e.key === 'Escape' && !help.hidden) { help.hidden = true; return; }
    const t = e.target;
    if (t !== document.body && t !== document.documentElement && !log.contains(t) && !rail.contains(t) && !help.contains(t)) { return; }
    const act = keyAction(e);
    if (!act) { return; }
    const list = steps();
    if (act === 'help') { e.preventDefault(); help.hidden = !help.hidden; if (!help.hidden) { help.focus(); } }
    else if (act === 'next' || act === 'prev') { e.preventDefault(); const i = stepIndex(list.indexOf(curStep), list.length, act === 'next' ? 1 : -1); if (i >= 0) { setStep(list[i]); } }
    else if (act === 'toggle') { if (curStep && curStep.isConnected) { e.preventDefault(); curStep.open = !curStep.open; } }
    else if (act === 'expandAll') { e.preventDefault(); for (const d of list) { d.open = true; } }
    else if (act === 'collapseAll') { e.preventDefault(); for (const d of log.querySelectorAll('details.tool[open]')) { d.open = false; } }
  });

  rebuildRail();
  showCount();
})();
