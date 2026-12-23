/*
 * ux-suggest.js: shows the next-prompt suggestion greyed out in the empty input box of the session tab. Loaded after
 * session.js. The host sends {type: 'suggestion', text} ('' to clear); see core/promptSuggestion.ts.
 *
 * Design: like the other ux-* modules it only decorates from outside, never editing session.js. A one-line overlay sits
 * on the textarea (its placeholder is made transparent meanwhile). It is visible only while the box is empty, has no
 * attachments, the agent is idle and the composer is shown; typing hides it and clearing the box brings it back.
 *   Tab or → (in the empty box), or a click, puts it in the box to edit or send. It never sends by itself, so Enter on
 *   an empty box stays harmless.  Esc (or ✕) dismisses it.  Shift+Tab is left to session.js (permission mode).
 * The textarea's value is also set by session.js without an input event (history recall, prefill, send), so visibility
 * is re-checked after keys, clicks and host messages. Text is set with textContent only. No network, no inline handlers.
 */
(function () {
  'use strict';

  /** True when the suggestion may be drawn. */
  function visible(s) {
    return !!s.text && !s.value && !s.busy && !s.attached && !s.hidden;
  }

  /** What a key does while the suggestion is visible: 'accept', 'dismiss' or '' (not ours). */
  function keyAction(e) {
    if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) { return ''; }
    if (e.key === 'Tab' || e.key === 'ArrowRight') { return 'accept'; }
    return e.key === 'Escape' ? 'dismiss' : '';
  }

  const api = { visible, keyAction };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; }
  if (typeof document === 'undefined') { return; }

  const input = document.getElementById('in');
  const composer = document.getElementById('composer');
  if (!input || !composer) { return; }

  const el = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls; if (text) { n.textContent = text; } return n; };
  const box = el('div', 'ux-sg');
  box.hidden = true;
  const line = el('button', 'ux-sg-text'); line.type = 'button'; line.tabIndex = -1;
  const key = el('kbd', 'ux-sg-key', 'Tab');
  const close = el('button', 'ux-sg-x', '✕'); close.type = 'button'; close.title = 'Dismiss suggestion (Esc)'; close.setAttribute('aria-label', 'Dismiss suggestion');
  box.append(line, key, close);
  // Screen readers hear the suggestion once, without moving the focus.
  const live = el('div', 'ux-sg-sr');
  live.setAttribute('aria-live', 'polite');
  input.before(box);
  composer.append(live);

  let text = '';
  const shown = () => !box.hidden;

  function sync() {
    const attach = document.getElementById('attach');
    const stop = document.getElementById('stop');
    const on = visible({ text, value: input.value, busy: !!stop && stop.style.display === 'grid', attached: !!attach && attach.childElementCount > 0, hidden: composer.style.display === 'none' });
    if (on) { box.style.top = `${input.offsetTop}px`; box.style.height = `${input.offsetHeight}px`; }
    box.hidden = !on;
    composer.classList.toggle('ux-sg-on', on);
  }
  const later = () => queueMicrotask(sync);

  function set(next) {
    text = String(next || '');
    line.textContent = text;
    line.title = `${text}\nTab to use, Esc to dismiss`;
    live.textContent = text ? `Suggested next message: ${text}. Press Tab to use it.` : '';
    sync();
  }

  function accept() {
    if (!shown()) { return; }
    input.value = text;
    set('');
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));   // session.js resizes the box
  }

  // Capture phase: runs before session.js's handlers on the same textarea, so ours can stop them.
  input.addEventListener('keydown', (e) => {
    if (!shown() || input.value) { return; }
    const action = keyAction(e);
    if (!action) { return; }
    e.preventDefault();
    e.stopImmediatePropagation();
    if (action === 'accept') { accept(); } else { set(''); }
  }, true);

  // The overlay covers the textarea: a press must not steal its focus.
  box.addEventListener('mousedown', (e) => e.preventDefault());
  line.addEventListener('click', accept);
  close.addEventListener('click', () => { set(''); input.focus(); });

  input.addEventListener('input', sync);
  input.addEventListener('keyup', sync);
  input.addEventListener('keydown', () => requestAnimationFrame(sync));   // before the paint, so a held ↑ never overlaps
  document.addEventListener('click', later);
  window.addEventListener('resize', sync);
  // Registered after session.js, so by now it has applied the message (busy state, prefill, replay).
  window.addEventListener('message', ({ data: m }) => {
    if (m && m.type === 'suggestion') { set(m.text); } else { sync(); }
  });
  // Attachments are added and removed without a message or a key.
  const attach = document.getElementById('attach');
  if (attach && typeof MutationObserver === 'function') { new MutationObserver(sync).observe(attach, { childList: true }); }
})();
