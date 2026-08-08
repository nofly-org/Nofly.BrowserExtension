/**
 * Options / popup. Shows enrollment state and, once enrolled, the health numbers
 * an employee is entitled to see about a control running in their browser.
 *
 * `mode` is displayed plainly, including OBSERVE. A control that quietly reports
 * without enforcing is a legitimate configuration; a control that lets a person
 * believe they are protected when they are not is a different thing.
 */

const $ = (id) => document.getElementById(id);

async function render() {
  const s = await chrome.runtime.sendMessage({ type: 'status' });
  if (!s?.enrolled) {
    $('enroll').hidden = false;
    $('status').hidden = true;
    return;
  }
  $('enroll').hidden = true;
  $('status').hidden = false;

  const modeText =
    s.mode === 'ENFORCE'
      ? '<span class="ok">Enforcing</span>'
      : s.mode === 'WARN'
        ? '<span class="warn">Warn only</span>'
        : '<span class="warn">Observing (nothing is blocked)</span>';

  const health = s.health ?? {};
  const flushText = health.lastFlushAt
    ? `${new Date(health.lastFlushAt).toLocaleString()} ${health.lastFlushOk ? '<span class="ok">ok</span>' : '<span class="err">failed</span>'}`
    : 'never';

  $('status').innerHTML = `
    <div class="row"><span class="k">Mode</span><span class="v">${modeText}</span></div>
    <div class="row"><span class="k">Backend</span><span class="v">${escapeHtml(s.backendUrl ?? '—')}</span></div>
    <div class="row"><span class="k">Profile</span><span class="v">${escapeHtml((s.profileId ?? '').slice(0, 12))}…</span></div>
    <div class="row"><span class="k">Last report</span><span class="v">${flushText}</span></div>
    <div class="row"><span class="k">Pending observations</span><span class="v">${s.pending ?? 0}</span></div>
    <div class="row"><span class="k">Screening failures</span><span class="v">${health.screenFailures ?? 0}</span></div>
    <button id="flushNow">Send report now</button>`;

  $('flushNow').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'flush' });
    void render();
  });
}

/**
 * The backend host as a MATCH PATTERN.
 *
 * ⚠ Match patterns cannot carry a port. `http://localhost:3010/*` is not a
 * narrower permission than `http://localhost/*` — it is an INVALID pattern that
 * `permissions.request()` rejects outright, and the rejection is indistinguishable
 * from a user declining the prompt. Ports are dropped deliberately, so a grant for
 * a host covers every port on it.
 */
function hostPatternFor(backendUrl) {
  const u = new URL(backendUrl);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Backend URL must be http or https.');
  return `${u.protocol}//${u.hostname}/*`;
}

$('go')?.addEventListener('click', async () => {
  $('error').textContent = '';
  const backendUrl = $('backend').value.trim();

  /* Host permission for the typed backend must be obtained BEFORE the first
     request, and it must be obtained HERE.

     `chrome.permissions.request()` requires a user gesture, and a gesture does
     not survive `sendMessage` — asking from the service worker fails with "This
     function must be called during a user gesture" however the click reached it.
     So the popup asks, and the worker only ever verifies.

     Without the grant, the enrollment POST is an ordinary cross-origin request:
     it carries `x-shomra-key` and a JSON content-type, so it preflights, the
     backend's CORS allowlist does not name `chrome-extension://…`, and fetch
     rejects with the bare string "Failed to fetch" — no status, no body, nothing
     that points at permissions. That opaque failure is what this call prevents. */
  let origins;
  try {
    origins = [hostPatternFor(backendUrl)];
  } catch (e) {
    $('error').textContent = String(e?.message ?? e);
    return;
  }

  const granted = await chrome.permissions.request({ origins }).catch(() => false);
  if (!granted) {
    $('error').textContent =
      `This extension needs permission to talk to ${origins[0]} before it can enroll. ` +
      'Click "Enroll this browser" again and accept the prompt.';
    return;
  }

  const res = await chrome.runtime.sendMessage({
    type: 'enroll',
    payload: { backendUrl, enrollmentToken: $('token').value.trim() },
  });
  if (!res?.ok) {
    $('error').textContent = res?.error ?? 'Enrollment failed.';
    return;
  }
  void render();
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

void render();
