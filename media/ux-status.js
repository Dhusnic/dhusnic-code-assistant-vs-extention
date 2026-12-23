/* ux-status: header status pill, token/time meter, approval-card polish, hidden-tab notification, density and
 * font-size preferences, and the "Thinking..." / empty-state placeholder (plan items 32-41).
 *
 * Design: this module is loaded after session.js and never touches its closure. It derives everything from the DOM:
 *  - busy      = the #stop button is displayed (session.js toggles it in setBusy);
 *  - approval  = a direct child of #log matching .approve without .done (session.js marks answered cards .done);
 *  - error     = a direct child .info.error added since the last run started;
 *  - tokens    = parsed from the #ctxRing title ("Context: 12.3k / 128k tokens ..."), which setUsage() rewrites.
 * A single MutationObserver on #log looks only at the nodes it needs (added direct children, class changes on
 * .approve), so per-token .md re-renders cost one timestamp write. All DOM we add uses the .uxs- prefix, body
 * classes uxs-density-* / uxs-font / uxs-reduced-motion and variables --uxs-* so other modules can opt in.
 * Prefs persist in localStorage "infraon.ux.status". Pure helpers are exported on window.InfraonUx.status and via
 * module.exports for node tests; every DOM touch is guarded by `typeof document`.
 */
(function () {
  'use strict';

  /* ---------------- pure helpers ---------------- */
  const DENSITIES = ['compact', 'comfortable', 'spacious'];
  const FONT_MIN = 11, FONT_MAX = 20, FONT_STEP = 1;

  /** 59s -> "59s", 125s -> "2m 05s", 3700s -> "1h 01m". */
  function fmtDuration(ms) {
    const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (s < 60) { return `${s}s`; }
    const m = Math.floor(s / 60);
    if (m < 60) { return `${m}m ${String(s % 60).padStart(2, '0')}s`; }
    return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  }
  /** Clock style for a live timer: 00:42. */
  function fmtClock(ms) {
    const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const mm = Math.floor(s / 60), ss = s % 60;
    return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  }
  /** "Context: 12.3k / 128k tokens (9.6%)" -> { used: '12.3k', limit: '128k' } or null. */
  function parseCtxTitle(t) {
    const m = /Context:\s*([\d.,]+\s*[kKmM]?)\s*\/\s*([\d.,]+\s*[kKmM]?)\s*tokens/.exec(String(t || ''));
    return m ? { used: m[1].replace(/\s/g, ''), limit: m[2].replace(/\s/g, '') } : null;
  }
  /** Priority: approval > error (only while idle) > working > idle. */
  function statusOf(sig) {
    if (sig.approval) { return 'approval'; }
    if (sig.busy) { return 'working'; }
    if (sig.error) { return 'error'; }
    return 'idle';
  }
  const STATUS_LABEL = { idle: 'Idle', working: 'Working', approval: 'Needs approval', error: 'Error' };
  /** Classify an approval card from its heading text. */
  function riskOf(title) {
    const t = String(title || '').toLowerCase();
    if (/proposed plan/.test(t)) { return { level: 'plan', text: 'Plan only: nothing changes until you approve' }; }
    if (/file change|edit|write|patch|delete|remove|rename|move/.test(t)) { return { level: 'write', text: 'Changes files in your workspace' }; }
    if (/command|shell|terminal|exec|run/.test(t)) { return { level: 'exec', text: 'Runs a command on your machine' }; }
    if (/read|search|list|find|grep|glob|fetch|get|view|open|status|diff|log/.test(t)) { return { level: 'read', text: 'Read-only: does not change anything' }; }
    return { level: 'tool', text: 'Uses a tool: review the details below' };
  }
  function buttonRole(label) {
    const l = String(label || '').trim().toLowerCase();
    if (/^(deny|reject|no|skip|keep planning|cancel)/.test(l)) { return 'deny'; }
    if (/^(allow all|approve|allow|yes|submit)/.test(l)) { return /\ball\b|auto|without/.test(l) ? 'allow-all' : 'allow'; }
    return 'other';
  }
  function nextDensity(cur) { const i = DENSITIES.indexOf(cur); return DENSITIES[(i + 1) % DENSITIES.length]; }
  function clampFont(n) { const v = Math.round(Number(n)); return Number.isFinite(v) ? Math.min(FONT_MAX, Math.max(FONT_MIN, v)) : 0; }
  /** Tab title for the hidden-tab badge. kind: 'done' | 'approval' | 'error' | null. */
  function titleFor(base, kind) {
    const b = String(base || '').replace(/^(?:[✓⚠✗] )+/, '');
    return kind === 'done' ? `✓ ${b}` : kind === 'approval' ? `⚠ ${b}` : kind === 'error' ? `✗ ${b}` : b;
  }
  /** Notify only when a run that took a while finishes in a hidden tab. */
  function shouldNotify(hidden, runMs, minMs) { return !!hidden && runMs >= (minMs === undefined ? 10000 : minMs); }
  function sanitizePrefs(p) {
    const o = p && typeof p === 'object' ? p : {};
    const f = clampFont(o.font);
    return { density: DENSITIES.includes(o.density) ? o.density : 'comfortable', font: f || 0 };
  }

  const api = { fmtDuration, fmtClock, parseCtxTitle, statusOf, riskOf, buttonRole, nextDensity, clampFont, titleFor, shouldNotify, sanitizePrefs, STATUS_LABEL, DENSITIES };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; }
  if (typeof window !== 'undefined') { window.InfraonUx = window.InfraonUx || {}; window.InfraonUx.status = api; }
  if (typeof document === 'undefined') { return; }

  /* ---------------- DOM wiring ---------------- */
  const $ = (id) => document.getElementById(id);
  const log = $('log'), hdr = $('hdr'), stopBtn = $('stop');
  if (!log || !hdr) { return; }
  const KEY = 'infraon.ux.status';
  let prefs = sanitizePrefs(null);
  try { prefs = sanitizePrefs(JSON.parse(localStorage.getItem(KEY) || 'null')); } catch (e) { /* storage unavailable */ }
  const savePrefs = () => { try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch (e) { /* ignore */ } };

  /* --- preferences: density + font size --- */
  function applyPrefs() {
    for (const d of DENSITIES) { document.body.classList.toggle(`uxs-density-${d}`, d === prefs.density); }
    document.body.classList.toggle('uxs-font', !!prefs.font);
    if (prefs.font) { document.body.style.setProperty('--uxs-font-size', `${prefs.font}px`); } else { document.body.style.removeProperty('--uxs-font-size'); }
  }
  const reduceMq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const syncMotion = () => document.body.classList.toggle('uxs-reduced-motion', !!(reduceMq && reduceMq.matches));
  if (reduceMq && reduceMq.addEventListener) { reduceMq.addEventListener('change', syncMotion); }
  syncMotion();
  applyPrefs();

  /* --- header: pill, meter, settings menu button --- */
  const pill = document.createElement('span');
  pill.id = 'uxsPill'; pill.className = 'uxs-pill uxs-st-idle'; pill.setAttribute('role', 'status'); pill.setAttribute('aria-live', 'polite');
  pill.innerHTML = '<span class="uxs-dot" aria-hidden="true"></span><span class="uxs-pill-text">Idle</span>';
  const meter = document.createElement('span');
  meter.id = 'uxsMeter'; meter.className = 'uxs-meter'; meter.hidden = true;
  const menuBtn = document.createElement('button');
  menuBtn.id = 'uxsMenuBtn'; menuBtn.className = 'icon-btn hdr-icon uxs-menu-btn'; menuBtn.type = 'button';
  menuBtn.title = 'Display: density and text size'; menuBtn.setAttribute('aria-label', 'Display settings'); menuBtn.setAttribute('aria-haspopup', 'menu'); menuBtn.setAttribute('aria-expanded', 'false');
  menuBtn.innerHTML = '<span aria-hidden="true">Aa</span>';
  const ring = $('ctxRing');
  if (ring) { ring.insertAdjacentElement('beforebegin', pill); ring.insertAdjacentElement('afterend', meter); } else { hdr.appendChild(pill); hdr.appendChild(meter); }
  const anchor = $('sidebarBtn') || $('newBtn');
  if (anchor) { anchor.insertAdjacentElement('beforebegin', menuBtn); } else { hdr.appendChild(menuBtn); }
  const alertBox = document.createElement('div');
  alertBox.className = 'uxs-sr'; alertBox.setAttribute('role', 'alert'); document.body.appendChild(alertBox);
  const announce = (t) => { alertBox.textContent = ''; setTimeout(() => { alertBox.textContent = t; }, 30); };

  /* --- run state --- */
  let busy = false, pending = 0, hadError = false, runStart = 0, lastRunMs = 0, lastActivity = Date.now(), status = 'idle';
  let tick = 0, baseTitle = document.title || 'Infraon Assistant', badge = null;
  const isBusy = () => { if (!stopBtn) { return false; } const d = stopBtn.style.display || getComputedStyle(stopBtn).display; return d !== 'none'; };
  const pendingCount = () => log.querySelectorAll(':scope > .approve:not(.done):not(.question)').length + log.querySelectorAll(':scope > .approve.question:not(.done)').length;

  function setBadge(kind) {
    if (kind) { if (!badge) { baseTitle = document.title || baseTitle; } badge = kind; document.title = titleFor(baseTitle, kind); }
    else if (badge) { badge = null; document.title = baseTitle; }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && badge === 'done') { setBadge(null); } });
  window.addEventListener('focus', () => { if (badge === 'done') { setBadge(null); } });

  function renderMeter() {
    const t = parseCtxTitle(ring && ring.title);
    const time = busy ? fmtClock(Date.now() - runStart) : lastRunMs ? fmtDuration(lastRunMs) : '';
    const parts = [];
    if (t) { parts.push(`<span class="uxs-tok" title="Context tokens used / limit">${t.used}<span class="uxs-of"> / ${t.limit}</span></span>`); }
    if (time) { parts.push(`<span class="uxs-time" title="${busy ? 'This run so far' : 'Last run took'}">${time}</span>`); }
    meter.hidden = !parts.length;
    const html = parts.join('<span class="uxs-sep" aria-hidden="true">·</span>');
    if (meter.dataset.h !== html) { meter.dataset.h = html; meter.innerHTML = html; }
  }
  function render() {
    const next = statusOf({ busy, approval: pending > 0, error: hadError });
    if (next !== status) {
      const prev = status; status = next;
      pill.className = `uxs-pill uxs-st-${next}`;
      pill.querySelector('.uxs-pill-text').textContent = STATUS_LABEL[next];
      document.body.dataset.uxsStatus = next;
      if (next === 'approval') { announce('Approval needed'); if (document.hidden) { setBadge('approval'); } }
      else if (next === 'error') { announce('The run ended with an error'); }
      if (prev === 'approval' && badge === 'approval') { setBadge(null); }
    }
    renderMeter();
    updatePlaceholder();
  }
  function onBusyChange(b) {
    if (b === busy) { return; }
    busy = b;
    if (b) { runStart = Date.now(); hadError = false; lastActivity = Date.now(); tick = tick || setInterval(onTick, 500); }
    else {
      lastRunMs = Date.now() - runStart;
      if (tick) { clearInterval(tick); tick = 0; }
      if (shouldNotify(document.hidden, lastRunMs)) { setBadge(hadError ? 'error' : 'done'); }
    }
    render();
  }
  function onTick() { renderMeter(); updatePlaceholder(); }

  /* --- placeholder: "Thinking..." skeleton while busy and quiet, empty state when the log is empty --- */
  const ph = document.createElement('div');
  ph.id = 'uxsPlaceholder'; ph.className = 'uxs-ph'; ph.hidden = true; ph.setAttribute('aria-hidden', 'true');
  log.insertAdjacentElement('afterend', ph);
  function updatePlaceholder() {
    let mode = '';
    if (busy && pending === 0 && Date.now() - lastActivity > 1200) { mode = 'thinking'; }
    else if (!busy && log.childElementCount === 0) { mode = 'empty'; }
    if (ph.dataset.mode === mode) { return; }
    ph.dataset.mode = mode; ph.hidden = !mode;
    ph.innerHTML = mode === 'thinking'
      ? '<span class="uxs-skel"><i></i><i></i><i></i></span><span class="uxs-ph-text">Thinking…</span>'
      : mode === 'empty'
        ? '<span class="uxs-ph-title">Ask anything about your workspace</span><span class="uxs-ph-sub">Type @ to mention a file, / for commands, or paste a screenshot.</span>'
        : '';
  }

  /* --- approval card polish (idempotent via data-uxs) --- */
  function decorateApproval(card) {
    if (card.dataset.uxs) { return; }
    card.dataset.uxs = '1';
    card.setAttribute('role', 'group');
    const q = card.querySelector('.q');
    const title = q ? q.textContent : '';
    card.setAttribute('aria-label', title || 'Approval needed');
    if (card.classList.contains('question')) { card.classList.add('uxs-ask'); return; }
    const r = riskOf(title);
    card.classList.add('uxs-approve', `uxs-risk-${r.level}`);
    if (q) { q.insertAdjacentHTML('afterend', `<div class="uxs-risk"><span class="uxs-risk-ico" aria-hidden="true"></span>${r.text}</div>`); }
    card.querySelectorAll('.actions .btn').forEach((b) => { b.classList.add(`uxs-btn-${buttonRole(b.textContent)}`); });
  }

  /* --- observers --- */
  const noteLogMutations = (records) => {
    let recount = false, errored = false;
    lastActivity = Date.now();
    for (const r of records) {
      if (r.type === 'attributes') { if (r.target.classList && r.target.classList.contains('approve')) { recount = true; } continue; }
      if (r.target !== log) { continue; }
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) { continue; }
        if (n.classList.contains('approve')) { decorateApproval(n); recount = true; }
        else if (n.classList.contains('info') && n.classList.contains('error')) { errored = true; }
      }
      if (r.removedNodes.length) { recount = true; }
    }
    if (errored) { hadError = true; }
    if (recount) { pending = pendingCount(); }
    if (recount || errored || !log.childElementCount || ph.dataset.mode) { render(); }
  };
  new MutationObserver(noteLogMutations).observe(log, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  if (stopBtn) { new MutationObserver(() => onBusyChange(isBusy())).observe(stopBtn, { attributes: true, attributeFilter: ['style', 'class'] }); }
  if (ring) { new MutationObserver(renderMeter).observe(ring, { attributes: true, attributeFilter: ['title'] }); }
  log.querySelectorAll(':scope > .approve').forEach(decorateApproval);

  /* --- settings menu (Aa) --- */
  let menu = null;
  function closeMenu() { if (menu) { menu.remove(); menu = null; menuBtn.setAttribute('aria-expanded', 'false'); } }
  function openMenu() {
    closeMenu();
    menu = document.createElement('div');
    menu.className = 'menu uxs-menu'; menu.setAttribute('role', 'menu'); menu.setAttribute('aria-label', 'Display settings');
    const dRows = DENSITIES.map((d) => `<button type="button" role="menuitemradio" aria-checked="${d === prefs.density}" class="uxs-mi${d === prefs.density ? ' on' : ''}" data-uxs-density="${d}"><span class="uxs-chk" aria-hidden="true">${d === prefs.density ? '●' : ''}</span>${d[0].toUpperCase() + d.slice(1)}</button>`).join('');
    const size = prefs.font || 0;
    menu.innerHTML = `<div class="uxs-mh">Density</div>${dRows}<div class="sep"></div><div class="uxs-mh">Text size</div>
      <div class="uxs-font-row"><button type="button" class="uxs-mi" role="menuitem" data-uxs-font="-1" aria-label="Smaller text">A−</button><span class="uxs-font-val" aria-live="polite">${size ? `${size}px` : 'Default'}</span><button type="button" class="uxs-mi" role="menuitem" data-uxs-font="1" aria-label="Larger text">A+</button><button type="button" class="uxs-mi" role="menuitem" data-uxs-font="0">Reset</button></div>`;
    document.body.appendChild(menu);
    const r = menuBtn.getBoundingClientRect();
    menu.style.top = `${r.bottom + 4}px`;
    menu.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - menu.offsetWidth - 4))}px`;
    menuBtn.setAttribute('aria-expanded', 'true');
    const first = menu.querySelector('.uxs-mi.on') || menu.querySelector('.uxs-mi'); if (first) { first.focus(); }
  }
  menuBtn.addEventListener('click', () => { if (menu) { closeMenu(); } else { openMenu(); } });
  document.addEventListener('mousedown', (e) => { if (menu && !menu.contains(e.target) && !menuBtn.contains(e.target)) { closeMenu(); } });
  document.addEventListener('keydown', (e) => {
    if (!menu) { return; }
    if (e.key === 'Escape') { closeMenu(); menuBtn.focus(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const items = [...menu.querySelectorAll('.uxs-mi')]; const i = items.indexOf(document.activeElement);
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus(); e.preventDefault();
    }
  });
  document.addEventListener('click', (e) => {
    const t = e.target.closest && e.target.closest('[data-uxs-density],[data-uxs-font]');
    if (!t || !menu || !menu.contains(t)) { return; }
    if (t.dataset.uxsDensity) { prefs.density = t.dataset.uxsDensity; }
    else {
      const d = Number(t.dataset.uxsFont);
      const cur = prefs.font || parseFloat(getComputedStyle(log).fontSize) || 13;
      prefs.font = d === 0 ? 0 : clampFont(cur + d * FONT_STEP);
    }
    savePrefs(); applyPrefs(); openMenu();
  });

  onBusyChange(isBusy());
  pending = pendingCount();
  render();
})();
