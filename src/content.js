/**
 * Shomra Browser Guard — content script.
 *
 * Runs on catalogued AI surfaces only (see the manifest's enumerated matches),
 * and does three things:
 *
 *   1. counts the visit,
 *   2. determines which ACCOUNT is signed in,
 *   3. intercepts a submission, screens it, and acts on the verdict.
 *
 * ── The interception contract ────────────────────────────────────────────────
 *
 * Holding a user's keystroke is the most intrusive thing this product does, so
 * the rules are narrow and fixed:
 *
 *   • Only a deliberate SUBMIT is intercepted (Enter without Shift, or a click
 *     on the send control). Typing is never read, never buffered, never sent.
 *   • The text is read once, at submit, and passed to the service worker. It is
 *     not stored in the page, not written to storage, and not logged.
 *   • On `allow` the original gesture is replayed immediately. The user sees a
 *     brief pause, not a different app.
 *   • On timeout or error the submission proceeds (fail-open). A DLP control that
 *     bricks the tool becomes a control that gets uninstalled.
 */

const MAX_TEXT = 100_000;

let surfaceDef = null;
let replaying = false;
let lastAccount = null;

// ── surface resolution ──────────────────────────────────────────────────────

async function resolveSurface() {
  const { surfaces } = await chrome.runtime.sendMessage({ type: 'surfaces' });
  const host = location.hostname.toLowerCase();
  // Longest origin first, so platform.openai.com beats openai.com — the same
  // ordering rule the backend classifier uses. Mismatched ordering between the
  // two would let a page be screened as one surface and counted as another.
  const flat = (surfaces ?? [])
    .flatMap((s) => (s.origins ?? []).map((o) => ({ o, s })))
    .sort((a, b) => b.o.length - a.o.length);
  for (const { o, s } of flat) {
    if (host === o || host.endsWith(`.${o}`)) return s;
  }
  return null;
}

// ── account tenancy ─────────────────────────────────────────────────────────

/**
 * Find the signed-in account's DOMAIN.
 *
 * ⚠ Only the domain is ever extracted, and the local part is discarded before
 * anything leaves this function. The product needs to know an employee used a
 * gmail.com account; it has no business knowing which gmail account, and a
 * design that "just sends the email and lets the backend strip it" has already
 * shipped the thing it promised not to collect.
 *
 * Best-effort by construction: these are third-party DOMs that change without
 * notice. A failure here yields `null`, which the backend reads as `unknown`
 * tenancy — never as corporate.
 */
function detectAccountDomain() {
  const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/;

  // Accessible-name sources first: account switchers put the address in aria
  // labels and title attributes far more reliably than in visible text.
  const attrHits = document.querySelectorAll('[aria-label*="@"], [title*="@"], [data-testid*="account"], [alt*="@"]');
  for (const el of attrHits) {
    for (const attr of ['aria-label', 'title', 'alt']) {
      const m = EMAIL_RE.exec(el.getAttribute(attr) ?? '');
      if (m) return m[1].toLowerCase();
    }
  }

  // Then a bounded sweep of short text nodes. Bounded because an unbounded
  // regex over a long AI conversation would match an email address inside the
  // user's own prompt and report it as the signed-in account.
  const candidates = document.querySelectorAll('nav *, header *, [class*="account"], [class*="profile"], [class*="user"]');
  let checked = 0;
  for (const el of candidates) {
    if (checked++ > 400) break;
    const text = el.textContent ?? '';
    if (text.length > 120) continue; // a chat message, not a label
    const m = EMAIL_RE.exec(text);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

/** Enterprise-workspace markers this surface declares, that the page actually has. */
function detectEnterpriseHints() {
  const hints = [];
  const declared = surfaceDef?.tenancyHints ?? null;
  if (!declared) return hints;

  // A surface sold only to companies (`enterpriseHints: ['*']`) is corporate by
  // construction — Glean has no consumer tier to be personal on.
  if (declared.enterpriseHints?.includes('*')) return ['surface is enterprise-only'];

  for (const key of declared.enterpriseHints ?? []) {
    try {
      if (localStorage.getItem(key) != null) hints.push(`localStorage:${key}`);
    } catch {
      /* storage can be blocked; absence is not evidence either way */
    }
    if (document.cookie.includes(`${key}=`)) hints.push(`cookie:${key}`);
  }
  for (const path of declared.workspacePaths ?? []) {
    if (location.pathname.startsWith(path)) hints.push(`path:${path}`);
  }
  return hints;
}

// ── composer ────────────────────────────────────────────────────────────────

function findComposer(from) {
  // Prefer the element the gesture actually came from — the catalog selectors
  // are a fallback for when the event target is a wrapper.
  if (from && isEditable(from)) return from;
  for (const sel of surfaceDef?.composer?.selectors ?? []) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  const active = document.activeElement;
  return isEditable(active) ? active : null;
}

function isEditable(el) {
  if (!el) return false;
  const tag = el.tagName?.toLowerCase();
  return tag === 'textarea' || (tag === 'input' && el.type === 'text') || el.isContentEditable === true;
}

function readComposer(el) {
  if (!el) return '';
  const text = el.isContentEditable ? (el.innerText ?? '') : (el.value ?? '');
  return String(text).slice(0, MAX_TEXT);
}

// ── interception ────────────────────────────────────────────────────────────

/**
 * Handle a submit gesture. Capture-phase so the page's own handler has not run
 * yet — by the time a bubble-phase listener fires, the request is already out.
 */
async function onSubmitGesture(ev, composerHint) {
  if (replaying) return; // our own replayed event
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
      payload: { text, origin: location.hostname, accountDomain, enterpriseHints, sessionId: sessionId() },
    });
  } catch {
    result = { action: 'allow', degraded: true };
  }
  overlay.remove();

  void chrome.runtime.sendMessage({
    type: 'observe',
    payload: { origin: location.hostname, submissions: 1, accountDomain, enterpriseHints },
  });

  if (result?.action === 'block') {
    showBlocked(result);
    return;
  }
  if (result?.action === 'warn') {
    const proceed = await showWarning(result);
    // ⚠ The override is reported, and only when the user actually proceeded. An
    // unrecorded "send anyway" makes WARN mode look identical to a clean run in
    // every report the org reads.
    if (proceed) {
      void chrome.runtime.sendMessage({
        type: 'observe',
        payload: { origin: location.hostname, overrides: 1, accountDomain, enterpriseHints },
      });
    }
    if (!proceed) return;
  }
  replay(ev, composer);
}

/** Re-issue the original gesture so the page behaves exactly as the user expected. */
function replay(ev, composer) {
  replaying = true;
  try {
    if (ev.type === 'keydown') {
      composer?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    } else {
      ev.target?.click?.();
    }
  } finally {
    // Cleared on the next task so the replayed event has passed our listener.
    setTimeout(() => {
      replaying = false;
    }, 0);
  }
}

function sessionId() {
  let id = sessionStorage.getItem('shomra.session');
  if (!id) {
    id = crypto.randomUUID();
    sessionStorage.setItem('shomra.session', id);
  }
  return id;
}

// ── UI ──────────────────────────────────────────────────────────────────────

function showPending() {
  const el = document.createElement('div');
  el.className = 'shomra-toast shomra-pending';
  el.textContent = 'Checking…';
  document.body.appendChild(el);
  return el;
}

function showBlocked(result) {
  const el = document.createElement('div');
  el.className = 'shomra-modal';
  el.innerHTML = `
    <div class="shomra-card">
      <h3>Blocked before sending</h3>
      <p>${escapeHtml(explain(result))}</p>
      <p class="shomra-sub">Your organisation's policy stopped this submission. Nothing was sent.</p>
      <button class="shomra-btn">Close</button>
    </div>`;
  el.querySelector('button').addEventListener('click', () => el.remove());
  document.body.appendChild(el);
}

function showWarning(result) {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'shomra-modal';
    el.innerHTML = `
      <div class="shomra-card">
        <h3>Check before sending</h3>
        <p>${escapeHtml(explain(result))}</p>
        <p class="shomra-sub">You can send anyway. Your choice is recorded.</p>
        <div class="shomra-row">
          <button class="shomra-btn shomra-secondary" data-act="cancel">Cancel</button>
          <button class="shomra-btn" data-act="send">Send anyway</button>
        </div>
      </div>`;
    el.addEventListener('click', (e) => {
      const act = e.target?.dataset?.act;
      if (!act) return;
      el.remove();
      resolve(act === 'send');
    });
    document.body.appendChild(el);
  });
}

/**
 * The user-facing reason.
 *
 * Specific on purpose: "this looks like an API key" is actionable, and
 * "policy violation" trains people to click through without reading. The
 * categories come from the same inspector every other Shomra channel uses, so
 * the wording an employee sees matches the finding their security team sees.
 */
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

// ── bootstrap ───────────────────────────────────────────────────────────────

(async function main() {
  surfaceDef = await resolveSurface();
  if (!surfaceDef) return; // not a catalogued surface — do nothing at all

  lastAccount = detectAccountDomain();
  void chrome.runtime.sendMessage({
    type: 'observe',
    payload: { origin: location.hostname, visits: 1, accountDomain: lastAccount, enterpriseHints: detectEnterpriseHints() },
  });

  const submitKeys = surfaceDef.composer?.submitKeys ?? ['Enter'];
  document.addEventListener(
    'keydown',
    (ev) => {
      // Shift+Enter is a newline on every one of these surfaces, and treating it
      // as a submit would interrupt someone mid-paragraph on every line break.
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
