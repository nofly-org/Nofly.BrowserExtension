/**
 * Shomra Browser Guard — service worker.
 *
 * Owns the three things a content script must never own:
 *
 *   THE TOKEN     the `shm_brw_` profile credential. Content scripts run in the
 *                 page's tab and share its fate; a token there is one XSS on
 *                 chatgpt.com away from being a stranger's. It lives in
 *                 chrome.storage.local, reachable only from this worker.
 *   THE NETWORK   every backend call. A content script that could talk to the
 *                 backend directly could also be told by the page to do so.
 *   THE BATCH     telemetry accumulation and flush, which must survive tab close.
 *
 * ⚠ MV3 service workers are EVICTED after ~30s idle. Nothing may live only in
 * module scope: every counter here is written through to chrome.storage before
 * it is needed again. The pending-batch bug this avoids is the classic one —
 * counters accumulate in a module-level variable, the worker sleeps, and a day
 * of telemetry silently never existed.
 */

const STORAGE = {
  config: 'shomra.config', // { backendUrl, token, profileId, mode }
  batch: 'shomra.batch', // { [surfaceKey]: {origin, visits, submissions, accountDomain, enterpriseHints, firstSeen, lastSeen} }
  surfaces: 'shomra.surfaces', // cached catalog from GET /browser/surfaces
  health: 'shomra.health', // { lastFlushAt, lastFlushOk, lastError, screenFailures }
};

// ⚠ chrome.storage.local is readable by CONTENT SCRIPTS unless restricted - and
// content scripts run inside the AI sites' own page processes. The comment above
// promises the token is reachable only from this worker; this is what makes it so.
chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch?.(() => {});

const FLUSH_ALARM = 'shomra-flush';
const FLUSH_MINUTES = 15;

// How long a screening call may take before the extension gives up and lets the
// submission through. A person is mid-keystroke: a control that hangs here is
// indistinguishable from a broken website, and they will uninstall it.
const SCREEN_TIMEOUT_MS = 2500;

// ── storage helpers ─────────────────────────────────────────────────────────

async function get(key, fallback) {
  const r = await chrome.storage.local.get(key);
  return r?.[key] ?? fallback;
}
async function set(key, value) {
  await chrome.storage.local.set({ [key]: value });
}

async function config() {
  return get(STORAGE.config, null);
}

// ── host access ─────────────────────────────────────────────────────────────

/**
 * The backend host as a match pattern. Duplicated in options.js rather than
 * shared: the popup is a classic script and this worker is a module, and a
 * three-line helper is a smaller cost than a build step in an extension that
 * currently has none.
 *
 * ⚠ Ports are dropped. A match pattern may not contain one, and `permissions`
 * calls reject the whole pattern if it does.
 */
function hostPattern(backendUrl) {
  const u = new URL(backendUrl);
  return `${u.protocol}//${u.hostname}/*`;
}

/**
 * Fail with the REASON when this browser cannot reach the configured backend.
 *
 * A fetch to a host the extension holds no permission for is a plain
 * cross-origin request. Every call this worker makes carries `x-shomra-key` and
 * a JSON content-type, so all of them preflight, and a backend whose CORS
 * allowlist does not name `chrome-extension://…` rejects them. `fetch` then
 * throws a `TypeError` whose entire message is "Failed to fetch" — no status, no
 * body, and identical to the message for a backend that is simply not running.
 * An admin reading that has no way to tell a missing permission from a dead
 * server, so the distinction is drawn here instead.
 */
async function assertHostAccess(backendUrl) {
  let origins;
  try {
    origins = [hostPattern(backendUrl)];
  } catch {
    throw new Error(`"${backendUrl}" is not a valid URL.`);
  }
  const granted = await chrome.permissions.contains({ origins }).catch(() => false);
  if (!granted) {
    throw new Error(
      `This browser has not granted access to ${origins[0]}. Open the extension popup and enroll again, accepting the permission prompt.`,
    );
  }
}

/**
 * Every backend call goes through here, so a transport failure names itself.
 *
 * ⚠ This must NEVER request the permission it finds missing. A grant asked for
 * on a failed fetch is a prompt that appears during an outage, in the middle of
 * someone's work, with no context — which trains people to accept permission
 * prompts from this extension. The grant is made once, deliberately, at
 * enrollment.
 */
async function backendFetch(url, init) {
  try {
    return await fetch(url, init);
  } catch (e) {
    if (e?.name === 'AbortError') throw e; // The screening timeout — a real signal, not a transport fault.
    const reachable = await chrome.permissions.contains({ origins: [hostPattern(url)] }).catch(() => true);
    throw new Error(
      reachable
        ? `Could not reach ${new URL(url).host} — the backend may be down or unreachable from this network.`
        : `This browser has not granted access to ${new URL(url).host}. Re-enroll from the extension popup.`,
    );
  }
}

// ── enrollment ──────────────────────────────────────────────────────────────

/**
 * Generate the stable profile id. Random, not derived from anything about the
 * machine or the person: the mapping to a human is made server-side from the
 * enrolling user's session, so a profile id leaking tells an observer nothing.
 */
function newProfileId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Enroll against a backend using a one-time enrollment token pasted by the user
 * (or pushed by enterprise policy via managed storage).
 *
 * The response's `token` is the only credential this extension ever holds, and
 * it is stored immediately — the backend does not keep the plaintext, so a
 * failure to persist here means re-enrolling, not recovering.
 */
function assertBackendScheme(base) {
  let u;
  try {
    u = new URL(base);
  } catch {
    throw new Error(`"${base}" is not a valid URL.`);
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new Error(
      `Refusing to enroll against ${u.protocol}//${u.host}. The enrollment token and every screened prompt travel over this connection, so it must be https:// (plain http is allowed only for localhost).`,
    );
  }
}

async function enroll({ backendUrl, enrollmentToken }) {
  const base = String(backendUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('Backend URL is required.');
  assertBackendScheme(base);

  // Verify only — the popup asks (see options.js: a user gesture cannot cross
  // sendMessage). This is the difference between a message naming the missing
  // permission and the bare "Failed to fetch" the platform otherwise reports.
  await assertHostAccess(base);

  const existing = await config();
  const profileId = existing?.profileId || newProfileId();

  const info = await chrome.management.getSelf().catch(() => null);
  const res = await backendFetch(`${base}/browser/enroll/machine`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-shomra-key': enrollmentToken },
    body: JSON.stringify({
      profileId,
      browser: detectBrowser(),
      version: chrome.runtime.getManifest().version,
      userAgent: navigator.userAgent.slice(0, 400),
      // installType 'admin' means enterprise policy put it here — a real control.
      // Anything else means the user installed it and the user can remove it,
      // which the backend records rather than assumes.
      managed: info?.installType === 'admin',
    }),
  });
  if (!res.ok) throw new Error(`Enrollment failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();

  await set(STORAGE.config, { backendUrl: base, token: body.token, profileId, mode: body.mode });
  if (Array.isArray(body.surfaces)) await set(STORAGE.surfaces, body.surfaces);
  await refreshSurfaces();
  return { profileId, mode: body.mode };
}

function detectBrowser() {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return 'edge';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/Chrome\//.test(ua)) return 'chrome';
  if (/Safari\//.test(ua)) return 'safari';
  return 'unknown';
}

/** Pull the surface catalog. Unauthenticated by design — see the backend route. */
async function refreshSurfaces() {
  const cfg = await config();
  if (!cfg?.backendUrl) return;
  try {
    const res = await backendFetch(`${cfg.backendUrl}/browser/surfaces`);
    if (!res.ok) return;
    const body = await res.json();
    if (Array.isArray(body?.surfaces)) await set(STORAGE.surfaces, body.surfaces);
  } catch {
    // A stale catalog still works. Failing here must not break screening.
  }
}

// ── screening ───────────────────────────────────────────────────────────────

/**
 * Screen one submission.
 *
 * ⚠ FAILS OPEN, and says so. Every failure path returns `{action:'allow',
 * degraded:true}` and increments a counter that the dashboard reads as a hole in
 * coverage. The alternative — failing closed — means a backend blip stops every
 * employee from using AI at all, which gets the extension uninstalled by lunch
 * and produces less security than a control that admits its gaps.
 */
async function screen(payload) {
  const cfg = await config();
  if (!cfg?.token) return { action: 'allow', degraded: true, reason: 'not enrolled' };

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), SCREEN_TIMEOUT_MS);
  try {
    const res = await backendFetch(`${cfg.backendUrl}/browser/screen`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shomra-key': cfg.token },
      body: JSON.stringify(payload),
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    // The backend may have changed this profile's mode since enrollment. Cache
    // it for the popup's display only — enforcement is decided server-side, so a
    // stale local copy cannot weaken anything.
    if (body?.mode && body.mode !== cfg.mode) await set(STORAGE.config, { ...cfg, mode: body.mode });
    return body;
  } catch (e) {
    const health = await get(STORAGE.health, {});
    await set(STORAGE.health, { ...health, screenFailures: (health.screenFailures ?? 0) + 1, lastError: String(e?.message ?? e) });
    return { action: 'allow', degraded: true, reason: 'screening unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

// ── telemetry ───────────────────────────────────────────────────────────────

/**
 * Accumulate one observation. Written straight through to storage rather than
 * held in memory — see the eviction note at the top of this file.
 *
 * The key includes accountDomain so a person who signs into ChatGPT with both
 * their work and personal account produces two rows. Merging them would average
 * away the entire signal this feature exists to surface.
 */
async function observe({ origin, visits = 0, submissions = 0, overrides = 0, accountDomain = null, enterpriseHints = [] }) {
  const batch = await get(STORAGE.batch, {});
  const key = `${origin}|${accountDomain ?? ''}`;
  const now = new Date().toISOString();
  const row = batch[key] ?? { origin, visits: 0, submissions: 0, overrides: 0, accountDomain, enterpriseHints, firstSeen: now };
  row.visits += visits;
  row.submissions += submissions;
  row.overrides = (row.overrides ?? 0) + overrides;
  row.enterpriseHints = enterpriseHints?.length ? enterpriseHints : row.enterpriseHints;
  row.lastSeen = now;
  batch[key] = row;
  await set(STORAGE.batch, batch);
}

/**
 * Ship the accumulated batch plus the current extension inventory.
 *
 * ⚠ The batch is cleared only on a 2xx. A flush that fails must leave the
 * counters in place, or a backend restart quietly deletes a window of telemetry
 * and the dashboard shows a dip that looks like reduced AI usage.
 */
async function flush() {
  const cfg = await config();
  if (!cfg?.token) return;

  const batch = await get(STORAGE.batch, {});
  const visits = Object.values(batch);
  const extensions = await inventory();
  if (!visits.length && !extensions.length) return;

  try {
    const res = await backendFetch(`${cfg.backendUrl}/browser/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shomra-key': cfg.token },
      body: JSON.stringify({ visits, extensions }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await set(STORAGE.batch, {});
    await set(STORAGE.health, { lastFlushAt: new Date().toISOString(), lastFlushOk: true, screenFailures: 0 });
  } catch (e) {
    const health = await get(STORAGE.health, {});
    await set(STORAGE.health, { ...health, lastFlushAt: new Date().toISOString(), lastFlushOk: false, lastError: String(e?.message ?? e) });
  }
}

/**
 * The installed-extension inventory.
 *
 * Reports what the browser says, and grades nothing locally: the assessment
 * lives server-side in `assessExtension` so one definition of "risky" applies to
 * every profile and can be corrected without shipping a new extension version to
 * every laptop.
 */
async function inventory() {
  try {
    const all = await chrome.management.getAll();
    return all
      .filter((e) => e.type === 'extension' && e.id !== chrome.runtime.id)
      .map((e) => ({
        extensionId: e.id,
        name: e.name,
        version: e.version,
        permissions: e.permissions ?? [],
        hostPermissions: e.hostPermissions ?? [],
        installType: e.installType,
        enabled: e.enabled,
      }));
  } catch {
    return [];
  }
}

// ── wiring ──────────────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(FLUSH_ALARM, { periodInMinutes: FLUSH_MINUTES });
  void refreshSurfaces();
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(FLUSH_ALARM, { periodInMinutes: FLUSH_MINUTES });
  void refreshSurfaces();
});
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === FLUSH_ALARM) void flush();
});

const PRIVILEGED_MESSAGES = new Set(['enroll', 'flush', 'status']);

function fromExtensionPage(sender) {
  return typeof sender?.url === 'string' && sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender?.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: 'unknown sender' });
    return false;
  }
  if (PRIVILEGED_MESSAGES.has(msg?.type) && !fromExtensionPage(sender)) {
    sendResponse({ ok: false, error: 'this action is only available from the extension popup' });
    return false;
  }
  (async () => {
    switch (msg?.type) {
      case 'screen':
        sendResponse(await screen(msg.payload));
        break;
      case 'observe':
        await observe(msg.payload);
        sendResponse({ ok: true });
        break;
      case 'surfaces':
        sendResponse({ surfaces: await get(STORAGE.surfaces, []) });
        break;
      case 'status': {
        const cfg = await config();
        sendResponse({
          enrolled: !!cfg?.token,
          profileId: cfg?.profileId ?? null,
          mode: cfg?.mode ?? null,
          backendUrl: cfg?.backendUrl ?? null,
          health: await get(STORAGE.health, {}),
          pending: Object.keys(await get(STORAGE.batch, {})).length,
        });
        break;
      }
      case 'enroll':
        try {
          sendResponse({ ok: true, ...(await enroll(msg.payload)) });
        } catch (e) {
          sendResponse({ ok: false, error: String(e?.message ?? e) });
        }
        break;
      case 'flush':
        await flush();
        sendResponse({ ok: true });
        break;
      default:
        sendResponse({ ok: false, error: 'unknown message' });
    }
  })();
  // Keeps the message channel open for the async work above.
  return true;
});
