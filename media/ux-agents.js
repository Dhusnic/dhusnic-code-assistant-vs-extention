/*
 * ux-agents: agent lanes for parallel sub-agents (plan features 16-20).
 *
 * Design: loaded after session.js, decorates #log from outside. session.js renders a sub-agent call as
 * details.tool.agent-tool (summary .label "Agent (<type>): <title> [· background]", progress rows in .sublog, a
 * .view-agent button once the agent id is known, a pre.result when the call ends) and background completions as
 * .msg.notice rows (.nrow > .nicon.<outcome> + .view-agent[data-view]). We never touch session.js; we add:
 *   - .uxa-lane inside each agent-tool (after the summary): status dot, type badge, elapsed, current step (last
 *     .sublog row) and, when finished, a one-line result plus a "View log" button that forwards to .view-agent (16, 17).
 *   - .uxa-agg before each run of consecutive agent-tools: "3 agents running · 1 done" with a mini progress bar (18);
 *     once every agent in the run is finished it also holds a collapsible status table: agent, status, duration (19).
 *   - a stable colour per agent (hue hashed from its title) exposed as --uxa-c on the tool and on notice rows (20).
 * Background agents return from the agent tool immediately, so they count as running until their .notice arrives.
 * Cheap: a MutationObserver only queues touched .agent-tool/.notice nodes; work is batched in one rAF. Elapsed time ticks
 * from one 1s interval that runs only while an agent is running. Idempotent via data-uxa attributes; nodes that get
 * removed and re-created are simply processed again. Pure helpers are exported on window.InfraonUx.agents and module.exports.
 */
(function () {
  'use strict';

  // ---------- pure helpers (no DOM) ----------
  function parseAgentLabel(label) {
    const s = String(label || '').replace(/\s+/g, ' ').trim();
    const m = /^(?:Agent|Sub-agent)\s*(?:\(([^)]*)\))?\s*:?\s*(.*)$/i.exec(s);
    let type = m && m[1] ? m[1].trim() : 'agent';
    let title = m ? m[2] : s;
    const background = /\s·\sbackground\s*$/.test(title);
    title = title.replace(/\s·\sbackground\s*$/, '').replace(/\s[+−-]\d+\s[+−-]\d+$/, '').trim();
    return { type: type || 'agent', title: title || 'agent', background };
  }
  function hueFor(key) {
    let h = 0; const s = String(key || '');
    for (let i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) >>> 0; }
    return h % 360;
  }
  function fmtDuration(ms) {
    const t = Math.max(0, Math.round(ms / 1000));
    if (t < 60) { return t + 's'; }
    const m = Math.floor(t / 60), sec = t % 60;
    if (m < 60) { return m + 'm ' + (sec < 10 ? '0' : '') + sec + 's'; }
    return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  }
  function firstLine(text, max) {
    const lim = max || 140;
    const lines = String(text || '').split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').trim()).filter(Boolean);
    const l = lines[0] || '';
    return l.length > lim ? l.slice(0, lim - 1) + '…' : l;
  }
  /** agents: [{status: 'running'|'done'|'failed'|'cancelled'}] -> counts, header text and progress fraction. */
  function summarize(agents) {
    const c = { running: 0, done: 0, failed: 0, cancelled: 0 };
    for (const a of agents) { if (c[a.status] !== undefined) { c[a.status]++; } }
    const total = agents.length, finished = total - c.running;
    const parts = [];
    if (c.running) { parts.push(c.running + (c.running === 1 ? ' agent' : ' agents') + ' running'); }
    if (c.done) { parts.push(c.done + ' done'); }
    if (c.failed) { parts.push(c.failed + ' failed'); }
    if (c.cancelled) { parts.push(c.cancelled + ' cancelled'); }
    if (!c.running) { parts.unshift(total + (total === 1 ? ' agent' : ' agents') + ' finished'); if (c.done === total) { parts.pop(); } }
    return { counts: c, total, finished, fraction: total ? finished / total : 0, text: parts.join(' · '), allDone: c.running === 0 && total > 0 };
  }
  function outcomeStatus(outcome) {
    return outcome === 'completed' ? 'done' : outcome === 'cancelled' ? 'cancelled' : outcome ? 'failed' : 'done';
  }
  const STATUS_LABEL = { running: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' };

  const api = { parseAgentLabel, hueFor, fmtDuration, firstLine, summarize, outcomeStatus };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; }
  if (typeof window !== 'undefined') { (window.InfraonUx = window.InfraonUx || {}).agents = api; }
  if (typeof document === 'undefined') { return; }

  // ---------- DOM ----------
  const log = document.getElementById('log');
  if (!log) { return; }
  const reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const info = new Map();   // tool id -> {t0, t1, status, outcome}
  const dirty = new Set();
  let queued = false, timer = 0;

  const el = (tag, cls, text) => { const e = document.createElement(tag); e.className = cls; if (text !== undefined) { e.textContent = text; } return e; };
  const hsl = (h) => 'hsl(' + h + ' 60% 58%)';

  function statusOf(tool, rec) {
    if (tool.classList.contains('running')) { return 'running'; }
    if (tool.classList.contains('fail')) { return 'failed'; }
    if (rec.background && !rec.outcome) { return 'running'; }   // launched, report not delivered yet
    return rec.outcome ? outcomeStatus(rec.outcome) : 'done';
  }

  function recOf(tool) {
    let rec = info.get(tool.id);
    if (!rec) {
      const p = parseAgentLabel((tool.querySelector('summary .label') || {}).textContent);
      rec = { t0: Date.now(), t1: 0, type: p.type, title: p.title, background: p.background, outcome: '', status: 'running' };
      info.set(tool.id, rec);
    }
    return rec;
  }

  function ensureLane(tool) {
    let lane = tool.querySelector(':scope > .uxa-lane');
    if (lane) { return lane; }
    lane = el('div', 'uxa-lane');
    lane.setAttribute('role', 'group');
    const dot = el('span', 'uxa-dot'); dot.setAttribute('aria-hidden', 'true');
    const badge = el('span', 'uxa-badge');
    const name = el('span', 'uxa-name');
    const state = el('span', 'uxa-state');
    const time = el('span', 'uxa-time');
    const step = el('div', 'uxa-step');
    const res = el('div', 'uxa-result');
    const btn = el('button', 'uxa-view', 'View log'); btn.type = 'button';
    btn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const v = tool.querySelector('.view-agent'); if (v) { v.click(); }
    });
    const head = el('div', 'uxa-head');
    head.append(dot, badge, name, state, time, btn);
    lane.append(head, step, res);
    const sum = tool.querySelector(':scope > summary');
    if (sum) { sum.after(lane); } else { tool.prepend(lane); }
    return lane;
  }

  function paintTool(tool) {
    if (!tool.isConnected) { return; }
    const rec = recOf(tool);
    const st = statusOf(tool, rec);
    if (st !== 'running' && !rec.t1) { rec.t1 = Date.now(); }
    if (st === 'running') { rec.t1 = 0; }
    rec.status = st;
    tool.dataset.uxa = st;
    tool.style.setProperty('--uxa-c', hsl(hueFor(rec.title)));
    const lane = ensureLane(tool);
    lane.dataset.status = st;
    lane.querySelector('.uxa-badge').textContent = rec.type;
    lane.querySelector('.uxa-name').textContent = rec.title;
    lane.querySelector('.uxa-state').textContent = STATUS_LABEL[st] + (rec.background && st === 'running' ? ' · background' : '');
    lane.querySelector('.uxa-time').textContent = fmtDuration((rec.t1 || Date.now()) - rec.t0);
    const rows = tool.querySelectorAll(':scope > .sublog > div');
    const last = rows.length ? rows[rows.length - 1].textContent.replace(/^↳\s*/, '') : '';
    const stepEl = lane.querySelector('.uxa-step');
    stepEl.textContent = st === 'running' ? (last || 'Starting…') : '';
    stepEl.hidden = st !== 'running';
    const pre = tool.querySelector(':scope > pre.result');
    const resEl = lane.querySelector('.uxa-result');
    const line = st === 'running' ? '' : firstLine(pre ? pre.textContent : last);
    resEl.textContent = line; resEl.hidden = !line;
    lane.querySelector('.uxa-view').hidden = !tool.querySelector('.view-agent');
  }

  function groupOf(tool) {
    const g = [tool];
    for (let p = tool.previousElementSibling; p; p = p.previousElementSibling) {
      if (p.classList.contains('uxa-agg')) { continue; }
      if (p.matches('details.agent-tool')) { g.unshift(p); } else { break; }
    }
    for (let n = tool.nextElementSibling; n; n = n.nextElementSibling) {
      if (n.classList.contains('uxa-agg')) { continue; }
      if (n.matches('details.agent-tool')) { g.push(n); } else { break; }
    }
    return g;
  }

  function paintGroup(tools) {
    const first = tools[0];
    let agg = first.previousElementSibling;
    if (!agg || !agg.classList.contains('uxa-agg')) {
      // Drop stale headers that ended up inside the group (rows were re-created) before adding a fresh one.
      agg = el('div', 'uxa-agg');
      agg.setAttribute('role', 'status');
      agg.innerHTML = '<div class="uxa-agg-top"><span class="uxa-agg-text"></span><span class="uxa-agg-time"></span></div>' +
        '<div class="uxa-bar" aria-hidden="true"><span></span></div><details class="uxa-table-wrap" hidden><summary>Final status</summary>' +
        '<table class="uxa-table"><thead><tr><th>Agent</th><th>Status</th><th>Duration</th></tr></thead><tbody></tbody></table></details>';
      first.before(agg);
    }
    tools.forEach((t, i) => { if (i > 0 && t.previousElementSibling && t.previousElementSibling.classList.contains('uxa-agg')) { t.previousElementSibling.remove(); } });
    const recs = tools.map((t) => info.get(t.id)).filter(Boolean);
    if (recs.length < 2) { agg.hidden = true; return; }
    agg.hidden = false;
    const s = summarize(recs);
    agg.dataset.state = s.allDone ? (s.counts.failed ? 'failed' : 'done') : 'running';
    agg.querySelector('.uxa-agg-text').textContent = s.text;
    const t0 = Math.min.apply(null, recs.map((r) => r.t0));
    const t1 = s.allDone ? Math.max.apply(null, recs.map((r) => r.t1 || r.t0)) : Date.now();
    agg.querySelector('.uxa-agg-time').textContent = fmtDuration(t1 - t0);
    agg.querySelector('.uxa-bar > span').style.width = Math.round(s.fraction * 100) + '%';
    const wrap = agg.querySelector('.uxa-table-wrap');
    wrap.hidden = !s.allDone;
    if (s.allDone) {
      const body = agg.querySelector('tbody'); body.textContent = '';
      for (const r of recs) {
        const tr = document.createElement('tr');
        const a = el('td', 'uxa-td-name'); a.style.setProperty('--uxa-c', hsl(hueFor(r.title))); a.textContent = r.type + ' · ' + r.title;
        const b = el('td', 'uxa-td-st uxa-st-' + r.status, STATUS_LABEL[r.status]);
        tr.append(a, b, el('td', 'uxa-td-t', fmtDuration((r.t1 || r.t0) - r.t0)));
        body.appendChild(tr);
      }
    }
  }

  function paintNotice(n) {
    if (!n.isConnected) { return; }
    n.querySelectorAll('.nrow').forEach((row) => {
      const btn = row.querySelector('.view-agent'); if (!btn) { return; }
      const id = btn.dataset.view || '';
      const ic = row.querySelector('.nicon');
      const outcome = ic ? (ic.classList.contains('completed') ? 'completed' : ic.classList.contains('cancelled') ? 'cancelled' : 'failed') : '';
      const b = row.querySelector('b'); const title = b ? b.textContent : id;
      row.style.setProperty('--uxa-c', hsl(hueFor(title)));
      row.dataset.uxa = outcomeStatus(outcome);
      btn.textContent = 'View log';
      // Mark the matching background agent finished so its lane and the aggregate header update.
      const tb = log.querySelector('.agent-tool .view-agent[data-view="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
      const tool = tb && tb.closest('.agent-tool');
      if (tool) { const rec = recOf(tool); if (rec.outcome !== outcome) { rec.outcome = outcome; dirty.add(tool); } }
    });
    n.dataset.uxaDone = '1';
  }

  function flush() {
    queued = false;
    const items = Array.from(dirty); dirty.clear();
    const groups = new Set();
    for (const n of items) {
      if (n.classList.contains('notice')) { paintNotice(n); continue; }
      paintTool(n);
    }
    // Notices may have queued tools; paint those too.
    for (const n of Array.from(dirty)) { paintTool(n); } dirty.clear();
    for (const n of items) { if (n.matches('details.agent-tool') && n.isConnected) { groups.add(groupOf(n)[0]); } }
    groups.forEach((f) => paintGroup(groupOf(f)));
    schedule();
  }
  function enqueue(n) {
    dirty.add(n);
    if (!queued) { queued = true; (window.requestAnimationFrame || setTimeout)(flush); }
  }
  function schedule() {
    const running = log.querySelector('details.agent-tool[data-uxa="running"]');
    if (running && !timer) { timer = setInterval(tick, 1000); }
    else if (!running && timer) { clearInterval(timer); timer = 0; }
  }
  function tick() {
    const seen = new Set();
    log.querySelectorAll('details.agent-tool[data-uxa="running"]').forEach((t) => {
      paintTool(t); seen.add(groupOf(t)[0]);
    });
    seen.forEach((f) => paintGroup(groupOf(f)));
    schedule();
  }

  function consider(node) {
    const e = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!e || !e.closest) { return; }
    if (e.closest('.uxa-lane, .uxa-agg')) { return; }   // our own output
    const t = e.closest('details.agent-tool');
    if (t) { enqueue(t); return; }
    const n = e.closest('.msg.notice');
    if (n) { enqueue(n); return; }
    // A subtree was added: look inside it for agent rows and notices (replay).
    if (e.querySelector) {
      e.querySelectorAll('details.agent-tool, .msg.notice').forEach(enqueue);
    }
  }
  function scan(rec) {
    if (rec.type === 'childList') {
      rec.addedNodes.forEach(consider);
      if (rec.removedNodes.length) { consider(rec.target); }
    } else { consider(rec.target); }
  }

  new MutationObserver((recs) => { for (const r of recs) { scan(r); } })
    .observe(log, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  log.querySelectorAll('details.agent-tool, .msg.notice').forEach(enqueue);
  void reduced;
})();
