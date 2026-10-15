const STORAGE = {
  config: 'nofly.config', // { backendUrl, token, profileId, mode }
  batch: 'nofly.batch', // { [surfaceKey]: {origin, visits, submissions, accountDomain, enterpriseHints, firstSeen, lastSeen} }
  surfaces: 'nofly.surfaces', // cached catalog from GET /browser/surfaces
  health: 'nofly.health', // { lastFlushAt, lastFlushOk, lastError, screenFailures }
};

// ⚠ chrome.storage.local is readable by CONTENT SCRIPTS unless restricted - and
// content scripts run inside the AI sites' own page processes. The comment above
// promises the token is reachable only from this worker; this is what makes it so.
chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch?.(() => {});

const FLUSH_ALARM = 'nofly-flush';
const FLUSH_MINUTES = 15;
const SCREEN_TIMEOUT_MS = 2500;

// ── storage helpers ─────────────────────────────────────────────────────────

async function get(key, fallback) {
  const legacy = key.replace(/^nofly\./, 'shomra.');
  const r = await chrome.storage.local.get([key, legacy]);
  if (r?.[key] != null) return r[key];
  if (r?.[legacy] == null) return fallback;
  await chrome.storage.local.set({ [key]: r[legacy] });
  await chrome.storage.local.remove(legacy);
  return r[legacy];
}
async function set(key, value) {
  await chrome.storage.local.set({ [key]: value });
}

async function config() {
  return get(STORAGE.config, null);
}

// ── host access ─────────────────────────────────────────────────────────────
function hostPattern(backendUrl) {
  const u = new URL(backendUrl);
  return `${u.protocol}//${u.hostname}/*`;
}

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

async function backendFetch(url, init) {
  try {
    return await fetch(url, init);
  } catch (e) {
    if (e?.name === 'AbortError') throw e; // The screening timeout - a real signal, not a transport fault.
    const reachable = await chrome.permissions.contains({ origins: [hostPattern(url)] }).catch(() => true);
    throw new Error(
      reachable
        ? `Could not reach ${new URL(url).host} - the backend may be down or unreachable from this network.`
        : `This browser has not granted access to ${new URL(url).host}. Re-enroll from the extension popup.`,
    );
  }
}

// ── enrollment ──────────────────────────────────────────────────────────────
function newProfileId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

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
  await assertHostAccess(base);

  const existing = await config();
  const profileId = existing?.profileId || newProfileId();

  const info = await chrome.management.getSelf().catch(() => null);
  const res = await backendFetch(`${base}/browser/enroll/machine`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nofly-key': enrollmentToken, 'x-shomra-key': enrollmentToken },
    body: JSON.stringify({
      profileId,
      browser: detectBrowser(),
      version: chrome.runtime.getManifest().version,
      userAgent: navigator.userAgent.slice(0, 400),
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

/** Pull the surface catalog. Unauthenticated by design - see the backend route. */
async function refreshSurfaces() {
  const cfg = await config();
  if (!cfg?.backendUrl) return;
  try {
    const res = await backendFetch(`${cfg.backendUrl}/browser/surfaces`);
    if (!res.ok) return;
    const body = await res.json();
    if (Array.isArray(body?.surfaces)) await set(STORAGE.surfaces, body.surfaces);
  } catch {
  }
}

// ── screening ───────────────────────────────────────────────────────────────
async function screen(payload) {
  const cfg = await config();
  if (!cfg?.token) return { action: 'allow', degraded: true, reason: 'not enrolled' };

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), SCREEN_TIMEOUT_MS);
  try {
    const res = await backendFetch(`${cfg.backendUrl}/browser/screen`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nofly-key': cfg.token, 'x-shomra-key': cfg.token },
      body: JSON.stringify(payload),
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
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
      headers: { 'content-type': 'application/json', 'x-nofly-key': cfg.token, 'x-shomra-key': cfg.token },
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
  void chrome.alarms.clear('shomra-flush');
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
  return true;
});
