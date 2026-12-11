
const MAX_TEXT = 100_000;

let surfaceDef = null;
let replaying = false;
let lastAccount = null;

async function resolveSurface() {
  const { surfaces } = await chrome.runtime.sendMessage({ type: 'surfaces' });
  const host = location.hostname.toLowerCase();
  const flat = (surfaces ?? [])
    .flatMap((s) => (s.origins ?? []).map((o) => ({ o, s })))
    .sort((a, b) => b.o.length - a.o.length);
  for (const { o, s } of flat) {
    if (host === o || host.endsWith(`.${o}`)) return s;
  }
  return null;
}


function detectAccountDomain() {
  const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/;
  const attrHits = document.querySelectorAll('[aria-label*="@"], [title*="@"], [data-testid*="account"], [alt*="@"]');
  for (const el of attrHits) {
    for (const attr of ['aria-label', 'title', 'alt']) {
      const m = EMAIL_RE.exec(el.getAttribute(attr) ?? '');
      if (m) return m[1].toLowerCase();
    }
  }

  const candidates = document.querySelectorAll('nav *, header *, [class*="account"], [class*="profile"], [class*="user"]');
  let checked = 0;
  for (const el of candidates) {
    if (checked++ > 400) break;
    const text = el.textContent ?? '';
    if (text.length > 120) continue;
    const m = EMAIL_RE.exec(text);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

function detectEnterpriseHints() {
  const hints = [];
  const declared = surfaceDef?.tenancyHints ?? null;
  if (!declared) return hints;

  if (declared.enterpriseHints?.includes('*')) return ['surface is enterprise-only'];

  for (const key of declared.enterpriseHints ?? []) {
    try {
      if (localStorage.getItem(key) != null) hints.push(`localStorage:${key}`);
    } catch {
    }
    if (document.cookie.includes(`${key}=`)) hints.push(`cookie:${key}`);
  }
  for (const path of declared.workspacePaths ?? []) {
    if (location.pathname.startsWith(path)) hints.push(`path:${path}`);
  }
  return hints;
}


function composerOf(el) {
  for (const sel of surfaceDef?.composer?.selectors ?? []) {
    try {
      const hit = el?.closest?.(sel);
      if (hit) return hit;
    } catch {
    }
  }
  return null;
}

function findComposer(from) {
  const selectors = surfaceDef?.composer?.selectors ?? [];
  if (!selectors.length) {
    if (from && isEditable(from)) return from;
    const active = document.activeElement;
    return isEditable(active) ? active : null;
  }
  if (from) return composerOf(from);
  for (const sel of selectors) {
    try {
      const el = document.querySelector(sel);
      if (el) return el;
    } catch {
    }
  }
  return null;
}

function isEditable(el) {
  if (!el) return false;
  const tag = el.tagName?.toLowerCase();
  return tag === 'textarea' || (tag === 'input' && el.type === 'text') || el.isContentEditable === true;
}

function readComposer(el) {
  if (!el) return '';
  const text = el.isContentEditable ? (el.innerText ?? '') : (el.value ?? '');
  return String(text);
}

function screenableText(text) {
  if (text.length <= MAX_TEXT) return text;
  const half = Math.floor(MAX_TEXT / 2);
  return `${text.slice(0, half)}\n…\n${text.slice(-half)}`;
}

function sameText(a, b) {
  const flat = (s) => String(s ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
  return flat(a) === flat(b);
}

const settle = () => new Promise((done) => setTimeout(done, 60));

function selectAll(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
}

async function replaceComposer(el, text) {
  if (!el) return false;
  el.focus();
  if (!el.isContentEditable) {
    const proto = el.tagName?.toLowerCase() === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, text);
    else el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  } else {
    selectAll(el);
    const data = new DataTransfer();
    data.setData('text/plain', text);
    const unhandled = el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    if (unhandled) document.execCommand('insertText', false, text);
  }
  await settle();
  return sameText(readComposer(el), text);
}

async function maskComposer(composer, result) {
  if (!(await replaceComposer(composer, result.maskedText))) {
    showMaskFailed();
    return false;
  }
  showMasked(result);
  return true;
}


async function onSubmitGesture(ev, composerHint) {
  if (replaying) return;
  const composer = findComposer(composerHint ?? ev.target);
  const text = readComposer(composer);
  if (!text.trim()) return;

  ev.preventDefault();
  ev.stopPropagation();
  ev.stopImmediatePropagation();

  const accountDomain = lastAccount ?? detectAccountDomain();
  lastAccount = accountDomain;
  const enterpriseHints = detectEnterpriseHints();

  const overlay = showPending();
  let result;
  try {
    result = await chrome.runtime.sendMessage({
      type: 'screen',
      payload: { text: screenableText(text), origin: location.hostname, accountDomain, enterpriseHints, sessionId: sessionId(), canMask: !!composer && text.length <= MAX_TEXT },
    });
  } catch {
    result = { action: 'allow', degraded: true };
  }
  overlay.remove();

  if (!result?.counted) {
    void chrome.runtime.sendMessage({
      type: 'observe',
      payload: { origin: location.hostname, submissions: 1, accountDomain, enterpriseHints },
    });
  }

  if (result?.action === 'block') {
    showBlocked(result);
    return;
  }
  const maskable = typeof result?.maskedText === 'string' && result.maskedText.trim() !== '';
  if (result?.action === 'mask' && !maskable) {
    showBlocked(result);
    return;
  }
  let choice = result?.action === 'mask' ? 'mask' : 'send';
  if (result?.action === 'warn') {
    choice = await showWarning(result, maskable);
    if (choice === 'send') {
      void chrome.runtime.sendMessage({
        type: 'observe',
        payload: { origin: location.hostname, overrides: 1, accountDomain, enterpriseHints },
      });
    }
    if (choice === 'cancel') return;
  }

  if (readComposer(composer) !== text) return onSubmitGesture(ev, composer);
  if (choice === 'mask' && !(await maskComposer(composer, result))) return;
  replay(ev, composer);
}

function replay(ev, composer) {
  replaying = true;
  try {
    if (ev.type === 'keydown') {
      composer?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    } else {
      ev.target?.click?.();
    }
  } finally {
    setTimeout(() => {
      replaying = false;
    }, 0);
  }
}

function sessionId() {
  let id = sessionStorage.getItem('nofly.session') ?? sessionStorage.getItem('shomra.session');
  if (!id) {
    id = crypto.randomUUID();
    sessionStorage.setItem('nofly.session', id);
  }
  return id;
}

function showPending() {
  const el = document.createElement('div');
  el.className = 'nofly-toast nofly-pending';
  el.textContent = 'Checking…';
  document.body.appendChild(el);
  return el;
}

function showBlocked(result) {
  const el = document.createElement('div');
  el.className = 'nofly-modal';
  el.innerHTML = `
    <div class="nofly-card">
      <h3>Blocked before sending</h3>
      <p>${escapeHtml(explain(result))}</p>
      <p class="nofly-sub">Your organisation's policy stopped this submission. Nothing was sent.</p>
      <button class="nofly-btn">Close</button>
    </div>`;
  el.querySelector('button').addEventListener('click', () => el.remove());
  document.body.appendChild(el);
}

function showWarning(result, maskable) {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'nofly-modal';
    el.innerHTML = `
      <div class="nofly-card">
        <h3>Check before sending</h3>
        <p>${escapeHtml(explain(result))}</p>
        <p class="nofly-sub">${maskable ? 'Send masked replaces them with [REDACTED] first. Sending anyway is recorded.' : 'You can send anyway. Your choice is recorded.'}</p>
        <div class="nofly-row">
          <button class="nofly-btn nofly-secondary" data-act="cancel">Cancel</button>
          <button class="nofly-btn${maskable ? ' nofly-secondary' : ''}" data-act="send">Send anyway</button>
          ${maskable ? '<button class="nofly-btn" data-act="mask">Send masked</button>' : ''}
        </div>
      </div>`;
    el.addEventListener('click', (e) => {
      const act = e.target?.dataset?.act;
      if (!act) return;
      el.remove();
      resolve(act);
    });
    document.body.appendChild(el);
  });
}

function showMasked(result) {
  const n = Number(result?.maskedCount) || 0;
  const el = document.createElement('div');
  el.className = 'nofly-toast';
  el.textContent = `NoFly masked ${n > 0 ? `${n} item${n === 1 ? '' : 's'}` : 'sensitive data'} in your message before sending.`;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

function showMaskFailed() {
  const el = document.createElement('div');
  el.className = 'nofly-modal';
  el.innerHTML = `
    <div class="nofly-card">
      <h3>Not sent</h3>
      <p>NoFly tried to replace the sensitive data in your message, but this page did not confirm the change, so nothing was sent.</p>
      <p class="nofly-sub">Check the message, remove the sensitive data, and send again.</p>
      <button class="nofly-btn">Close</button>
    </div>`;
  el.querySelector('button').addEventListener('click', () => el.remove());
  document.body.appendChild(el);
}


function explain(result) {
  const map = {
    secret: 'This looks like it contains a credential (an API key, token or private key).',
    pii: 'This looks like it contains personal data.',
    injection: 'This contains instructions that look like a prompt-injection attempt.',
    risky_config: 'This contains a risky AI configuration (auto-approval or an over-broad scope).',
  };
  const cats = result?.categories ?? [];
  const known = cats.map((c) => map[c]).filter(Boolean);
  if (known.length) return known.join(' ');
  if (result?.tenancy === 'personal') return 'You are signed in with a personal account on this service.';
  return 'This submission matched your organisation’s AI policy.';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

(async function main() {
  surfaceDef = await resolveSurface();
  if (!surfaceDef) return;

  lastAccount = detectAccountDomain();
  void chrome.runtime.sendMessage({
    type: 'observe',
    payload: { origin: location.hostname, visits: 1, accountDomain: lastAccount, enterpriseHints: detectEnterpriseHints() },
  });

  const submitKeys = surfaceDef.composer?.submitKeys ?? ['Enter'];
  document.addEventListener(
    'keydown',
    (ev) => {
      if (!submitKeys.includes(ev.key) || ev.shiftKey || ev.isComposing) return;
      void onSubmitGesture(ev);
    },
    true,
  );

  document.addEventListener(
    'click',
    (ev) => {
      const btn = ev.target?.closest?.('button[data-testid*="send"], button[aria-label*="Send"], button[type="submit"]');
      if (!btn) return;
      void onSubmitGesture(ev, findComposer(null));
    },
    true,
  );
})();
