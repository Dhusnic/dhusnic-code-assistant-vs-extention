/**
 * Playwright locators for elements the test browser acted on, worked out in the page at the moment of the action
 * (afterwards the element may be gone). Candidates are tried in the order Playwright recommends (test id, role and
 * accessible name, label, placeholder, text) before CSS, and the first that matches exactly one element wins.
 *
 * Roles and names are a deliberately small approximation of the accessibility tree. A wrong guess fails loudly when
 * the generated test runs, which is why /automate requires running it. Open shadow roots are searched (Playwright
 * pierces them too); closed ones cannot be. Iframes are handled by the caller, which sets `frames`.
 */
export interface PwLocator {
  /** Playwright expression without the leading "page.", e.g. getByRole("button", { name: "Save", exact: true }). */
  code: string;
  /** False when nothing matched exactly one element and the position had to be used. */
  unique: boolean;
  /** True when only a CSS selector was possible. */
  css: boolean;
  tag: string;
  type: string;
  /** Password, token and similar fields: their typed value must not be written into a test. */
  secret: boolean;
  checked?: boolean;
  /** iframe selectors from the top document, when the element is inside iframes. */
  frames?: string[];
  /** Name for the environment variable that replaces a secret value. */
  field: string;
}

/** Runs in the page, after FIND_JS: __locate(element, noText) → PwLocator. noText: for an element that is asserted on, not acted on. */
export const LOCATOR_JS = String.raw`function __locate(found, noText) {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const q = (s) => JSON.stringify(s);
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  // textContent, not innerText: CSS text-transform must not change the name Playwright will look for.
  const textOf = (node) => {
    if (node.nodeType === 3) return node.nodeValue;
    if (node.nodeType !== 1 || /^(SELECT|TEXTAREA|SCRIPT|STYLE)$/.test(node.tagName) || node.getAttribute('aria-hidden') === 'true' || getComputedStyle(node).display === 'none') return '';
    if (node.tagName === 'IMG') return node.alt || '';
    return [...node.childNodes].map(textOf).join('');
  };
  const el_root = (e) => { const r = e.getRootNode(); return r.getElementById ? r : document; };
  const roleOf = (e) => {
    const explicit = e.getAttribute('role'); if (explicit) return explicit.split(' ')[0];
    const tag = e.tagName, type = (e.getAttribute('type') || '').toLowerCase();
    if (tag === 'BUTTON' || (tag === 'INPUT' && ['button', 'submit', 'reset', 'image'].includes(type))) return 'button';
    if (tag === 'A') return e.hasAttribute('href') ? 'link' : '';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return e.multiple || e.size > 1 ? 'listbox' : 'combobox';
    if (/^H[1-6]$/.test(tag)) return 'heading';
    if (tag === 'INPUT') return { '': 'textbox', text: 'textbox', email: 'textbox', tel: 'textbox', url: 'textbox', search: 'searchbox', number: 'spinbutton', checkbox: 'checkbox', radio: 'radio' }[type] || '';
    return '';
  };
  const labelOf = (e) => {
    const by = norm((e.getAttribute('aria-labelledby') || '').split(/\s+/).map((id) => { const l = id && el_root(e).getElementById(id); return l ? textOf(l) : ''; }).join(' '));
    return by || norm(e.getAttribute('aria-label')) || (e.labels && e.labels[0] ? norm(textOf(e.labels[0])) : '');
  };
  const nameOf = (e) => {
    const label = labelOf(e); if (label) return label;
    if (e.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(e.type)) return norm(e.value);
    const own = ['BUTTON', 'A', 'SUMMARY', 'OPTION'].includes(e.tagName) || /^H[1-6]$/.test(e.tagName) || e.hasAttribute('role') ? norm(textOf(e)) : '';
    return own || norm(e.getAttribute('title')) || norm(e.getAttribute('placeholder')) || norm(e.alt);
  };

  // text= selectors can land on a <span> inside a button, or on the <label> of a field: act on the control itself.
  let el = found.closest('button,a[href],summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option]') || found;
  if (el.tagName === 'LABEL' && el.control) el = el.control;

  const all = __all('*');
  const tag = el.tagName.toLowerCase(), type = (el.getAttribute('type') || '').toLowerCase();
  const field = el.getAttribute('name') || el.id || labelOf(el) || el.getAttribute('placeholder') || 'value';
  const info = {
    tag, type, field,
    secret: type === 'password' || /pass(word|wd)?|secret|token|otp|cvv|api.?key|\bpin\b/i.test([field, labelOf(el), el.getAttribute('autocomplete')].join(' ')),
    checked: type === 'checkbox' || type === 'radio' ? el.checked : undefined,
  };
  const candidates = [];
  const add = (code, matches, css) => { if (matches.includes(el)) candidates.push({ code, matches, css: !!css }); };
  const testId = el.getAttribute('data-testid');
  if (testId) add('getByTestId(' + q(testId) + ')', all.filter((e) => e.getAttribute('data-testid') === testId));
  const role = roleOf(el), name = noText && !labelOf(el) && !/^(button|link|tab|menuitem)$/.test(role) ? '' : nameOf(el);
  if (role && name && name.length <= 80) add('getByRole(' + q(role) + ', { name: ' + q(name) + ', exact: true })', all.filter((e) => roleOf(e) === role && visible(e) && nameOf(e) === name));
  const label = labelOf(el);
  if (label && /^(input|select|textarea)$/.test(tag)) add('getByLabel(' + q(label) + ', { exact: true })', all.filter((e) => labelOf(e) === label));
  const placeholder = el.getAttribute('placeholder');
  if (placeholder) add('getByPlaceholder(' + q(placeholder) + ', { exact: true })', all.filter((e) => e.getAttribute('placeholder') === placeholder));
  const text = norm(textOf(el));
  if (!noText && text && text.length <= 60 && !/^(input|select|textarea)$/.test(tag)) {
    add('getByText(' + q(text) + ', { exact: true })', all.filter((e) => visible(e) && norm(textOf(e)) === text && ![...e.children].some((c) => norm(textOf(c)) === text)));
  }
  const css = (s) => { try { add('locator(' + q(s) + ')', __all(s), true); } catch {} };
  if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) css('#' + el.id);
  if (el.getAttribute('name')) css(tag + '[name=' + q(el.getAttribute('name')) + ']');

  const one = candidates.find((c) => c.matches.length === 1);
  if (one) return { ...info, code: one.code, unique: true, css: one.css };
  if (candidates.length) { const c = candidates[0]; return { ...info, code: c.code + '.nth(' + c.matches.indexOf(el) + ')', unique: false, css: c.css }; }
  const path = [];
  for (let e = el; e && e.nodeType === 1 && e.tagName !== 'HTML'; e = e.parentElement) {
    if (e.id && /^[A-Za-z][\w-]*$/.test(e.id)) { path.unshift('#' + e.id); break; }
    const same = e.parentElement ? [...e.parentElement.children].filter((c) => c.tagName === e.tagName) : [];
    path.unshift(e.tagName.toLowerCase() + (same.length > 1 ? ':nth-of-type(' + (same.indexOf(e) + 1) + ')' : ''));
  }
  return { ...info, code: 'locator(' + q(path.join(' > ')) + ')', unique: true, css: true };
}`;
