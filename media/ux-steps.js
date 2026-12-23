/* ux-steps: the "steps" half of the session-tab UI enhancement (plan features 6-15).
 *
 * Loaded after session.js. It never changes the structure of session.js's nodes: it only decorates what session.js already
 * put in #log, found through a MutationObserver (so it survives replay, re-renders and the #todo-card being rebuilt):
 *   - every details.tool gets data-ux-kind / classes, a type icon (CSS ::before on span.ux-ic), the verb in bold, a duration
 *     chip (measured from when we first saw it running; replayed steps have none), a red failure banner inside the <summary>
 *     (visible while the step is closed), a coloured +N -M chip and a 4-line diff preview for edits, pretty-printed args and
 *     a clamp + Show full + Copy toolbar for long results.
 *   - each .turn gets a "Run" header (button) after the user message: "Working · step N · 00:42" live, "✓ N steps · 59s" when
 *     the agent stops (busy is read from #stop's inline display, which session.js toggles in setBusy). A finished turn's steps
 *     are hidden with a class (failed ones stay) until the header is clicked. Todo progress (#todo-card .th) is mirrored in it.
 *   - runs of 3+ finished same-kind read/search/web steps get a toggle row ("Read 10 files") placed before them; members are
 *     only hidden with the ux-gh class, never moved, so session.js's getElementById('t-<id>') lookups keep working.
 *   - #ux-strip, above #composer, shows the step running now (or "Thinking…" / "Waiting for your approval").
 * Everything is idempotent (data-ux-* markers), work is batched into one requestAnimationFrame, and streaming .md updates
 * are ignored up front. The pure helpers are exported on window.InfraonUx.steps and via module.exports for node tests.
 */
(function () {
  'use strict';

  /* ------------------------------------------------------------------ pure helpers */
  const KIND_WORDS = {
    read: ['read', 'view', 'open', 'cat', 'show', 'head', 'tail'],
    search: ['search', 'grep', 'find', 'glob', 'list', 'ls', 'lookup', 'locate', 'scan', 'explore'],
    edit: ['edit', 'write', 'create', 'patch', 'replace', 'update', 'delete', 'rename', 'move', 'apply', 'insert', 'append'],
    run: ['run', 'exec', 'execute', 'bash', 'shell', 'command', 'remote', 'test', 'build', 'install', 'start'],
    web: ['fetch', 'web', 'http', 'download', 'browse', 'url', 'curl'],
    agent: ['agent', 'delegate', 'spawn', 'task', 'subagent'],
  };

  function fmtClock(ms) {
    const s = Math.max(0, Math.floor((ms || 0) / 1000));
    const m = Math.floor(s / 60), r = s % 60;
    return `${m < 10 ? '0' : ''}${m}:${r < 10 ? '0' : ''}${r}`;
  }
  function fmtDur(ms) {
    if (ms === undefined || ms === null || !isFinite(ms) || ms < 0) { return ''; }
    if (ms < 1000) { return `${Math.round(ms)}ms`; }
    if (ms < 60000) { return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`; }
    return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
  }
  /** "Read src/a.ts" -> {verb:'Read', target:'src/a.ts'}; "read_file x" -> {verb:'Read file', target:'x'}. */
  function splitVerb(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    const m = /^([A-Za-z][\w-]*)\s*(.*)$/.exec(t);
    if (!m) { return { verb: '', target: t }; }
    const verb = m[1].replace(/[_-]+/g, ' ');
    return { verb: verb.charAt(0).toUpperCase() + verb.slice(1), target: m[2] };
  }
  /** Step type from the row's own classes first (cmd/edit/agent-tool), then from the verb. */
  function kindOf(verb, classes) {
    const c = classes || [];
    if (c.indexOf('agent-tool') >= 0) { return 'agent'; }
    if (c.indexOf('cmd') >= 0) { return 'run'; }
    if (c.indexOf('edit') >= 0) { return 'edit'; }
    const first = String(verb || '').toLowerCase().split(' ')[0];
    for (const k of Object.keys(KIND_WORDS)) { if (KIND_WORDS[k].indexOf(first) >= 0) { return k; } }
    return 'other';
  }
  function gerund(verb) {
    const w = String(verb || '').split(' ')[0];
    if (!w) { return 'Working'; }
    const l = w.toLowerCase();
    if (/ing$/.test(l)) { return w; }
    if (/[^aeiou]e$/.test(l)) { return `${w.slice(0, -1)}ing`; }
    if (/^[^aeiou]*[aeiou][^aeiouwxy]$/.test(l) && l.length <= 4) { return `${w}${w.slice(-1)}ing`; }
    return `${w}ing`;
  }
  /** Which steps may be folded together: finished, successful, read-ish. Returns a key or null. */
  function groupKey(item) {
    if (!item || item.running || item.fail || !item.ok) { return null; }
    if (item.kind === 'read' || item.kind === 'search' || item.kind === 'web') { return item.kind; }
    if (item.kind === 'other' && item.verb) { return `other:${item.verb.toLowerCase()}`; }
    return null;
  }
  /** Runs of >= min consecutive items with the same non-null key: [{start, end(excl), key}]. */
  function groupRuns(items, min) {
    const need = min || 3, runs = [];
    let i = 0;
    while (i < items.length) {
      const k = groupKey(items[i]);
      let j = i + 1;
      if (k) {
        while (j < items.length && groupKey(items[j]) === k) { j++; }
        if (j - i >= need) { runs.push({ start: i, end: j, key: k }); }
      }
      i = j;
    }
    return runs;
  }
  function groupLabel(key, n) {
    const k = String(key).split(':')[0];
    if (k === 'read') { return `Read ${n} files`; }
    if (k === 'search') { return `Searched ${n} times`; }
    if (k === 'web') { return `${n} web requests`; }
    const verb = String(key).split(':')[1] || 'step';
    return `${verb.charAt(0).toUpperCase() + verb.slice(1)} x ${n}`;
  }
  /** "2 of 5 done" (session.js's todo header text) -> {done:2,total:5} or null. */
  function parseTodoProgress(text) {
    const m = /(\d+)\s+of\s+(\d+)\s+done/i.exec(String(text || ''));
    return m ? { done: Number(m[1]), total: Number(m[2]) } : null;
  }
  /** First meaningful line of an error output, trimmed to max chars. */
  function summarizeError(text, max) {
    const lim = max || 160;
    const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) { return 'This step failed.'; }
    const hit = lines.find((l) => /error|fail|exception|denied|not found|cannot|unable|invalid|timeout|timed out|exit code/i.test(l)) || lines[0];
    return hit.length > lim ? `${hit.slice(0, lim - 1)}…` : hit;
  }
  /** Tool args JSON -> "key: value" lines; anything that is not a JSON object is returned unchanged. */
  function prettyArgs(raw) {
    const s = String(raw || '');
    let o;
    try { o = JSON.parse(s); } catch { return s; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) { return s; }
    const keys = Object.keys(o);
    if (!keys.length) { return s; }
    return keys.map((k) => {
      const v = o[k];
      const str = typeof v === 'string' ? v : JSON.stringify(v);
      return str.indexOf('\n') >= 0 ? `${k}:\n${str.replace(/^/gm, '  ')}` : `${k}: ${str}`;
    }).join('\n');
  }
  function isLong(text) { const t = String(text || ''); return t.length > 900 || t.split('\n').length > 14; }
  /** Header title for a run. state: working | done | failed. */
  function runTitle(state, steps, ms, failed, current) {
    const n = `${steps} step${steps === 1 ? '' : 's'}`;
    if (state === 'working') { return `Working · step ${steps}${ms !== undefined ? ` · ${fmtClock(ms)}` : ''}${current ? ` · ${current}` : ''}`; }
    const t = ms !== undefined ? ` · ${fmtDur(ms)}` : '';
    return state === 'failed' ? `✕ ${n} · ${failed} failed${t}` : `✓ ${n}${t}`;
  }

  const api = { fmtClock, fmtDur, splitVerb, kindOf, gerund, groupKey, groupRuns, groupLabel, parseTodoProgress, summarizeError, prettyArgs, isLong, runTitle };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; }
  if (typeof window !== 'undefined') { window.InfraonUx = window.InfraonUx || {}; window.InfraonUx.steps = api; }
  if (typeof document === 'undefined') { return; }

  /* ------------------------------------------------------------------ DOM side */
  const log = document.getElementById('log');
  if (!log) { return; }
  const stopBtn = document.getElementById('stop');
  const composer = document.getElementById('composer');
  const SLOW_MS = 10000, VERY_SLOW_MS = 30000;

  const isBusy = () => !!(stopBtn && stopBtn.style.display && stopBtn.style.display !== 'none');
  const lastTurn = () => { const t = log.querySelectorAll(':scope > .turn'); return t.length ? t[t.length - 1] : null; };
  const stateOf = (d) => (d.classList.contains('running') ? 'running' : d.classList.contains('fail') ? 'fail' : d.classList.contains('ok') ? 'ok' : '');
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) { e.className = cls; } if (text !== undefined) { e.textContent = text; } return e; };

  const dirtyTools = new Set(), dirtyTurns = new Set();
  let scheduled = false;
  function schedule() { if (!scheduled) { scheduled = true; requestAnimationFrame(flush); } }

  /* ---- per-step decoration (static part, once) ---- */
  function decorate(d) {
    if (d.dataset.uxInit) { return; }
    d.dataset.uxInit = '1';
    const sum = d.querySelector(':scope > summary'), label = sum && sum.querySelector('.label');
    if (!sum || !label) { return; }
    const first = label.firstChild;
    let verb = '', target = '';
    if (first && first.nodeType === 3) {
      const sv = splitVerb(first.nodeValue);
      verb = sv.verb; target = sv.target;
      const m = /^(\s*)([A-Za-z][\w-]*)/.exec(first.nodeValue);
      if (m) {
        const rest = first.splitText(m[0].length);
        first.nodeValue = m[1];
        label.insertBefore(el('b', 'ux-verb', m[2]), rest);
      }
    }
    d.dataset.uxVerb = verb;
    d.dataset.uxTarget = target;
    d.dataset.uxKind = kindOf(verb, Array.from(d.classList));
    d.classList.add('ux-step');
    const ic = el('span', 'ux-ic'); ic.setAttribute('aria-hidden', 'true');
    sum.querySelector('.status').after(ic);
    label.after(el('span', 'ux-dur'));
    // +N -M chip (the muted span session.js writes for edits) coloured; preview of the first changed lines.
    const stat = label.querySelector('.muted');
    const mm = stat && /^\s*\+(\d+)\s+[−-](\d+)/.exec(stat.textContent);
    if (mm) {
      stat.className = 'ux-stat';
      stat.textContent = '';
      stat.append(el('span', 'ux-add', `+${mm[1]}`), el('span', 'ux-del', `−${mm[2]}`));
    }
    if (d.querySelector(':scope > .diff')) {
      const lines = Array.from(d.querySelectorAll(':scope > .diff .dl.add, :scope > .diff .dl.del')).slice(0, 4);
      if (lines.length) {
        const pv = el('div', 'ux-diffprev');
        for (const l of lines) {
          const row = el('div', l.classList.contains('add') ? 'pl add' : 'pl del');
          row.textContent = (l.lastElementChild ? l.lastElementChild.textContent : l.textContent).slice(0, 140);
          pv.appendChild(row);
        }
        sum.appendChild(pv);
      }
    }
    // Pretty-printed arguments (only the plain <pre> session.js writes for non-command, non-diff tools).
    const args = d.querySelector(':scope > pre:not(.result)');
    if (args && !args.dataset.uxRaw) { args.dataset.uxRaw = args.textContent; args.textContent = prettyArgs(args.textContent); }
    sum.setAttribute('aria-label', `${verb || 'Step'} ${target}`.trim());
  }

  /* ---- per-step dynamic part (state changes, results) ---- */
  function refresh(d) {
    decorate(d);
    const st = stateOf(d);
    if (d.dataset.uxState !== st) {
      d.dataset.uxState = st;
      if (st === 'running' && !d.dataset.uxT0 && !d.dataset.uxReplayed) { d.dataset.uxT0 = String(Date.now()); }
      if (st && st !== 'running' && d.dataset.uxT0 && !d.dataset.uxMs) { d.dataset.uxMs = String(Date.now() - Number(d.dataset.uxT0)); }
      const ms = d.dataset.uxMs ? Number(d.dataset.uxMs) : undefined;
      const du = d.querySelector(':scope > summary .ux-dur');
      if (du && ms !== undefined) {
        du.textContent = fmtDur(ms);
        du.classList.toggle('slow', ms >= SLOW_MS); du.classList.toggle('vslow', ms >= VERY_SLOW_MS);
        du.title = ms >= SLOW_MS ? 'This step took a while' : 'Duration';
      }
    }
    const sum = d.querySelector(':scope > summary');
    if (!sum) { return; }
    // Failure banner: keep it in step with the (possibly later-arriving) result text.
    let banner = sum.querySelector(':scope > .ux-fail');
    const res = d.querySelector(':scope > pre.result');
    if (st === 'fail') {
      const src = res || d.querySelector('.io-out');
      const msg = summarizeError(src ? src.textContent : '');
      if (!banner) { banner = el('div', 'ux-fail'); banner.setAttribute('role', 'alert'); sum.appendChild(banner); }
      if (banner.textContent !== msg) { banner.textContent = msg; }
    } else if (banner) { banner.remove(); }
    // Long result: clamp with Show full / Copy.
    if (res && !res.dataset.uxTool && isLong(res.textContent)) {
      res.dataset.uxTool = '1'; res.classList.add('ux-clamp');
      const bar = el('div', 'ux-restools');
      const full = el('button', 'ux-btn', 'Show full'); full.type = 'button'; full.dataset.uxAct = 'full'; full.setAttribute('aria-expanded', 'false');
      const cp = el('button', 'ux-btn', 'Copy'); cp.type = 'button'; cp.dataset.uxAct = 'copy';
      bar.append(full, cp); res.after(bar);
    }
  }

  /* ---- grouping repeated steps (hide with a class; never move nodes) ---- */
  const openGroups = new Set();
  function regroup(turn) {
    const kids = Array.from(turn.children);
    // Consecutive means adjacent among turn children, ignoring our own rows and the todo card.
    let seq = [];
    const seqs = [seq];
    for (const k of kids) {
      if (k.classList.contains('ux-group-toggle') || k.classList.contains('ux-run')) { continue; }
      if (k.classList.contains('ux-step')) { seq.push(k); } else if (!k.classList.contains('todo-card')) { seq = []; seqs.push(seq); }
    }
    const want = new Set();
    for (const s of seqs) {
      const items = s.map((d) => {
        const st = stateOf(d);
        return { kind: d.dataset.uxKind, verb: d.dataset.uxVerb, running: st === 'running', fail: st === 'fail', ok: st === 'ok' };
      });
      const inRun = new Set();
      for (const r of groupRuns(items, 3)) {
        const members = s.slice(r.start, r.end), id = members[0].id || '';
        want.add(id);
        let tg = members[0].previousElementSibling;
        if (!tg || !tg.classList.contains('ux-group-toggle') || tg.dataset.uxFirst !== id) {
          tg = el('button', 'ux-group-toggle'); tg.type = 'button'; tg.dataset.uxFirst = id;
          members[0].before(tg);
        }
        const open = openGroups.has(id);
        const txt = groupLabel(r.key, members.length);
        if (tg.dataset.uxLabel !== txt || tg.dataset.uxOpen !== String(open)) {
          tg.dataset.uxLabel = txt; tg.dataset.uxOpen = String(open);
          tg.textContent = ''; tg.append(el('span', 'ux-gcaret'), el('span', 'ux-gtxt', txt));
          tg.setAttribute('aria-expanded', String(open));
        }
        for (const m of members) { m.classList.toggle('ux-gh', !open); m.dataset.uxGroup = id; inRun.add(m); }
      }
      for (const m of s) { if (!inRun.has(m) && m.dataset.uxGroup) { m.classList.remove('ux-gh'); delete m.dataset.uxGroup; } }
    }
    for (const g of Array.from(turn.querySelectorAll(':scope > .ux-group-toggle'))) { if (!want.has(g.dataset.uxFirst)) { g.remove(); } }
  }

  /* ---- run card header ---- */
  function ensureHeader(turn) {
    let h = turn.querySelector(':scope > .ux-run');
    if (h) { return h; }
    const first = turn.firstElementChild;
    h = el('div', 'ux-run');
    const b = el('button', 'ux-run-btn'); b.type = 'button';
    const todo = el('span', 'ux-run-todo'); todo.hidden = true;
    const bar = el('span', 'ux-run-bar'); bar.appendChild(el('i'));
    todo.append(el('span', 'ux-run-tt'), bar);
    b.append(el('span', 'ux-run-dot'), el('span', 'ux-run-title'), todo, el('span', 'ux-run-caret'));
    h.appendChild(b);
    if (first && first.classList.contains('user')) { first.after(h); } else { turn.insertBefore(h, turn.firstChild); }
    return h;
  }
  function updateHeader(turn, live) {
    const steps = turn.querySelectorAll(':scope > .ux-step');
    if (!steps.length) {
      const h0 = turn.querySelector(':scope > .ux-run'); if (h0) { h0.remove(); }
      turn.classList.remove('ux-collapsed', 'ux-live'); return;
    }
    const h = ensureHeader(turn), btn = h.firstChild;
    const failed = turn.querySelectorAll(':scope > .ux-step.fail').length;
    const running = Array.from(turn.querySelectorAll(':scope > .ux-step.running')).pop();
    const state = live ? 'working' : failed ? 'failed' : 'done';
    let ms;
    if (turn.dataset.uxT0) { ms = (live ? Date.now() : Number(turn.dataset.uxT1 || Date.now())) - Number(turn.dataset.uxT0); }
    let cur = '';
    if (live && running) {
      const l = running.querySelector('.label');
      cur = running.dataset.uxTarget || (l ? l.textContent : '');
      if (cur.length > 40) { cur = `…${cur.slice(-39)}`; }
    }
    const title = runTitle(state, steps.length, ms, failed, cur);
    const tt = btn.querySelector('.ux-run-title');
    if (tt.textContent !== title) { tt.textContent = title; }
    h.dataset.state = state;
    const override = turn.dataset.uxOpen;
    const collapsed = (!live && override !== '1') || override === '0';
    turn.classList.toggle('ux-collapsed', collapsed);
    turn.classList.toggle('ux-live', live);
    btn.setAttribute('aria-expanded', String(!collapsed));
    btn.setAttribute('aria-label', `${title}. ${collapsed ? 'Show' : 'Hide'} steps`);
    const prog = parseTodoProgress((turn.querySelector(':scope > .todo-card .th .muted') || {}).textContent);
    const todo = btn.querySelector('.ux-run-todo');
    if (prog && prog.total) {
      todo.hidden = false;
      todo.querySelector('.ux-run-tt').textContent = `Tasks ${prog.done}/${prog.total}`;
      todo.querySelector('i').style.width = `${Math.round((prog.done / prog.total) * 100)}%`;
    } else { todo.hidden = true; }
  }

  /* ---- status strip above the composer ---- */
  let strip = null;
  function ensureStrip() {
    if (strip || !composer || !composer.parentNode) { return strip; }
    strip = el('div'); strip.id = 'ux-strip'; strip.hidden = true;
    strip.setAttribute('role', 'status'); strip.setAttribute('aria-live', 'off');
    const b = el('button', 'ux-strip-btn'); b.type = 'button'; b.title = 'Jump to the step running now';
    b.append(el('span', 'ux-strip-dot'), el('span', 'ux-strip-verb'), el('span', 'ux-strip-target'), el('span', 'ux-strip-meta'));
    strip.appendChild(b);
    composer.parentNode.insertBefore(strip, composer);
    return strip;
  }
  function updateStrip() {
    const s = ensureStrip(); if (!s) { return; }
    if (!isBusy()) { s.hidden = true; return; }
    const run = Array.from(log.querySelectorAll('details.tool.running')).pop();
    const wait = log.querySelector('.approve:not(.done)');
    let verb, target = '', mode = 'run';
    if (wait) { verb = 'Waiting for your approval'; mode = 'wait'; } else if (run) {
      verb = gerund(run.dataset.uxVerb || 'Working'); target = run.dataset.uxTarget || '';
    } else { verb = 'Thinking…'; mode = 'think'; }
    const turn = lastTurn();
    const steps = turn ? turn.querySelectorAll(':scope > .ux-step').length : 0;
    const meta = [steps ? `step ${steps}` : '', turn && turn.dataset.uxT0 ? fmtClock(Date.now() - Number(turn.dataset.uxT0)) : ''].filter(Boolean).join(' · ');
    s.hidden = false; s.dataset.mode = mode;
    const q = (c) => s.querySelector(c);
    if (q('.ux-strip-verb').textContent !== verb) { q('.ux-strip-verb').textContent = verb; }
    if (q('.ux-strip-target').textContent !== target) { q('.ux-strip-target').textContent = target; q('.ux-strip-target').title = target; }
    q('.ux-strip-meta').textContent = meta;
    s._run = run || wait || null;
  }

  /* ---- batch processing ---- */
  function flush() {
    scheduled = false;
    const live = isBusy(), lt = lastTurn();
    for (const d of dirtyTools) {
      if (!d.isConnected) { continue; }
      refresh(d);
      const turn = d.parentElement;
      if (turn && turn.classList.contains('turn')) {
        dirtyTurns.add(turn);
        if (live && turn === lt && !turn.dataset.uxT0 && d.classList.contains('running')) { turn.dataset.uxT0 = String(Date.now()); }
      }
    }
    dirtyTools.clear();
    for (const turn of dirtyTurns) {
      if (!turn.isConnected) { continue; }
      regroup(turn);
      updateHeader(turn, live && turn === lt);
    }
    dirtyTurns.clear();
    updateStrip();
  }
  function markTool(d) { dirtyTools.add(d); schedule(); }
  function scanAdded(n) {
    if (n.nodeType !== 1) { return; }
    if (n.matches('details.tool')) { if (!isBusy()) { n.dataset.uxReplayed = '1'; } markTool(n); return; }
    if (n.classList.contains('turn')) {
      n.querySelectorAll(':scope > details.tool').forEach((d) => { if (!isBusy()) { d.dataset.uxReplayed = '1'; } markTool(d); });
      dirtyTurns.add(n); schedule(); return;
    }
    if (n.classList.contains('todo-card') || n.classList.contains('approve')) {
      if (n.parentElement && n.parentElement.classList.contains('turn')) { dirtyTurns.add(n.parentElement); }
      schedule();
    }
  }
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      const t = r.target;
      if (!t.classList) { continue; }
      if (r.type === 'attributes') {
        if (t.classList.contains('tool')) { markTool(t); } else if (t.classList.contains('approve')) { schedule(); }
        continue;
      }
      if (t.classList.contains('md') || t.classList.contains('msg')) { continue; }   // streaming reply
      for (const n of r.addedNodes) { scanAdded(n); }
      if (t.classList.contains('io-out') || t.classList.contains('sublog')) { const d = t.closest('details.tool'); if (d) { markTool(d); } }
      else if (t.matches('details.tool')) { markTool(t); }
      else if (t.classList.contains('todo-card') && t.parentElement) { dirtyTurns.add(t.parentElement); schedule(); }
    }
  });
  mo.observe(log, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });

  /* ---- busy transitions ---- */
  let wasBusy = false, ticker = 0;
  function onBusy() {
    const b = isBusy();
    if (b === wasBusy) { return; }
    wasBusy = b;
    const lt = lastTurn();
    if (b) {
      if (!ticker) { ticker = setInterval(() => { const t = lastTurn(); if (t) { dirtyTurns.add(t); } schedule(); }, 1000); }
    } else {
      if (ticker) { clearInterval(ticker); ticker = 0; }
      if (lt && lt.dataset.uxT0 && !lt.dataset.uxT1) { lt.dataset.uxT1 = String(Date.now()); }
      if (lt) { dirtyTurns.add(lt); }
    }
    schedule();
  }
  if (stopBtn) { new MutationObserver(onBusy).observe(stopBtn, { attributes: true, attributeFilter: ['style'] }); }
  onBusy();

  /* ---- interaction (delegated) ---- */
  function copy(text, btn) {
    const done = () => { const o = btn.textContent; btn.textContent = 'Copied'; setTimeout(() => { btn.textContent = o; }, 1200); };
    try { navigator.clipboard.writeText(text).then(done, () => {}); } catch { /* clipboard unavailable */ }
  }
  log.addEventListener('click', (e) => {
    const tgt = e.target;
    if (!tgt || !tgt.closest) { return; }
    const rb = tgt.closest('.ux-run-btn');
    if (rb) {
      const turn = rb.closest('.turn');
      turn.dataset.uxOpen = turn.classList.contains('ux-collapsed') ? '1' : '0';
      dirtyTurns.add(turn); schedule();
      return;
    }
    const g = tgt.closest('.ux-group-toggle');
    if (g) {
      const id = g.dataset.uxFirst;
      if (openGroups.has(id)) { openGroups.delete(id); } else { openGroups.add(id); }
      if (g.parentElement) { dirtyTurns.add(g.parentElement); schedule(); }
      return;
    }
    const ab = tgt.closest('.ux-btn');
    if (ab) {
      e.preventDefault(); e.stopPropagation();
      const pre = ab.parentElement.previousElementSibling;
      if (ab.dataset.uxAct === 'full' && pre) {
        const open = pre.classList.toggle('ux-full');
        ab.textContent = open ? 'Collapse' : 'Show full'; ab.setAttribute('aria-expanded', String(open));
      } else if (ab.dataset.uxAct === 'copy' && pre) { copy(pre.textContent, ab); }
    }
  });
  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest && e.target.closest('#ux-strip .ux-strip-btn');
    if (!b || !strip || !strip._run || !strip._run.isConnected) { return; }
    const r = strip._run, g = r.dataset && r.dataset.uxGroup;
    if (g) { openGroups.add(g); if (r.parentElement) { dirtyTurns.add(r.parentElement); schedule(); } }
    const calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    r.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
  });

  // Initial pass for anything already rendered before this script ran.
  log.querySelectorAll('details.tool').forEach((d) => { d.dataset.uxReplayed = '1'; markTool(d); });
  schedule();
})();
