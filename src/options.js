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
    <div class="row"><span class="k">Pending observations</span><span class="v">${escapeHtml(String(s.pending ?? 0))}</span></div>
    <div class="row"><span class="k">Screening failures</span><span class="v">${escapeHtml(String(health.screenFailures ?? 0))}</span></div>
    <button id="flushNow">Send report now</button>`;

  $('flushNow').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'flush' });
    void render();
  });
}


function hostPatternFor(backendUrl) {
  const u = new URL(backendUrl);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Backend URL must be http or https.');
  return `${u.protocol}//${u.hostname}/*`;
}

$('go')?.addEventListener('click', async () => {
  $('error').textContent = '';
  const backendUrl = $('backend').value.trim();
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
