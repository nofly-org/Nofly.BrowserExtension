# NoFly Browser Guard

The browser plane - **Firewall mode 5**. It screens a prompt *before it leaves the
machine*, which is the only point at which it can still be stopped, and reports
which AI surfaces are used **from which account**.

Browser Guard works with a [NoFly org](https://www.nofly.ai/?utm_source=github&utm_medium=readme&utm_campaign=nofly.browserextension&utm_content=intro): the org's backend screens
each prompt, and its dashboard sets whether the guard observes, warns or blocks.

![NoFly Browser Guard stops a prompt with an API key and two customer emails, then sends it with them masked](.github/assets/demo.gif)

## Why this exists

The egress/proxy plane (`discovery/ai-destinations.ts`) answers "what is our
infrastructure calling?". It is structurally blind to the largest real leak path:
a person pasting a customer list into `chatgpt.com` from a **personal account** on
an unmanaged laptop. The proxy either never sees that traffic, or sees one TLS
session to a host the org already sanctioned for its API usage - so the
destination looks approved while the account behind it is nobody's.

Three things only a browser can observe:

| Signal | Why the proxy can't have it |
|---|---|
| **Account tenancy** | The same origin is a governed tool or an exfil path depending only on which account is signed in. TLS hides it. |
| **The prompt** | Available before it leaves, which is the only moment a control matters. |
| **Installed extensions** | The browser's own supply chain. In no repo scan, no egress log, no MCP inventory. |

## What it does *not* ask for

The permission list is the credibility of this extension, so it is deliberately
short. **No `<all_urls>`, no `cookies`, no `webRequest`, no `debugger`, no
`nativeMessaging`.** Host access is enumerated surface by surface in
`manifest.json`, so this extension cannot read a page that isn't a catalogued AI
surface *even if its own code were compromised*.

`management` **is** requested - it's what makes the installed-extension inventory
possible, and that inventory is the point. It's the one permission that would
appear in this extension's own risk report, which is why it's called out here
rather than buried.

## Architecture

```
content.js          background.js (service worker)      backend
 ├ counts visit  ──► observe() ──► chrome.storage ──┐
 ├ detects account                                  ├─► POST /browser/telemetry
 ├ reads extensions ◄── chrome.management ──────────┘
 └ intercepts submit ─► screen() ──────────────────────► POST /browser/screen
                                                            └─► GatewayService.inspect()
```

The token (`shm_brw_…`) lives **only** in the service worker. A content script
shares the page's fate - a token there is one XSS on `chatgpt.com` away from
being a stranger's.

Screening delegates to `GatewayService.inspect()`, the same engine behind the CI
gate, the tool-call hook and the LLM proxy. One rule written once governs all
four, and an approved exception is honoured in all four. A local detector would
have been quicker and would have produced a second, drifting definition of "PII".

## Behaviour contract

- **Only a deliberate submit is intercepted** (Enter without Shift, or a click on
  the send control). Typing is never read, buffered, or sent.
- **Fails open, loudly.** Screening errors or times out (2.5 s) → the submission
  proceeds, `degraded: true` is returned, and the coverage rate drops. A control
  that hangs on a keystroke is indistinguishable from a broken website.
- **Enforcement is server-side.** The extension asks; the backend decides from the
  profile's stored `mode`. An extension that chose its own enforcement level could
  be told to stop enforcing by anyone who can edit its local storage.
- **Overrides are counted.** "Send anyway" in WARN mode increments `overrides`. An
  uncounted override makes WARN mode read as a clean run.

## Reaching the backend

The backend URL is **chosen by the customer**, and a static `manifest.json` can
never enumerate it. Without host permission for that origin, every call this
extension makes is an ordinary cross-origin request - each one carries
`x-nofly-key` and a JSON content-type, so each one preflights - and a backend
whose CORS allowlist does not name `chrome-extension://<id>` rejects it. `fetch`
reports that as the string **"Failed to fetch"**: no status, no body, and exactly
the same message a backend that isn't running produces.

So host access is granted, not configured:

| Deployment | How the origin is reached |
|---|---|
| **Hosted** (`*.Nofly.ai`) | Declared in `host_permissions`. A force-installed extension is granted its declared permissions **silently** - no prompt, no per-tenant build. |
| **Self-hosted / on-prem** | `optional_host_permissions`, requested at enrollment against the URL the admin typed. One prompt, naming that one origin. |
| **Development** (`localhost`) | Same optional path. |

Three things about that request are deliberate:

- **It is made from the popup, never the service worker.** `permissions.request()`
  needs a user gesture and a gesture does not survive `sendMessage`.
- **It is made once, at enrollment - never on a failed fetch.** A permission
  prompt that appears during an outage, mid-task, with no context is how people
  are trained to accept permission prompts from a security extension.
- **Match patterns carry no port.** `http://localhost:3010/*` is not a narrower
  grant than `http://localhost/*`; it is invalid, and `request()` rejects it in a
  way indistinguishable from the user clicking Deny.

⚠ For an unattended fleet rollout, prefer the hosted row. Chrome grants a
force-installed extension its **declared** permissions with no prompt, but does
**not** auto-grant optional ones - so a self-hosted backend still needs either
someone to click through the prompt once per machine, or a per-tenant build with
that hostname in `host_permissions`.

## Install (development)

```bash
# 1. Backend must be running with the browser module registered.
# 2. chrome://extensions → Developer mode → Load unpacked → this directory.
# 3. Click the extension icon, enter the backend URL and an org API key,
#    and ACCEPT the permission prompt for that host.
```

For fleet rollout, push via enterprise policy and pre-seed the enrollment key
through managed storage; `installType === 'admin'` is then reported and the
profile is recorded as `managed` (a control the user cannot remove, rather than a
courtesy they can).

## Enrollment modes

| Mode | Blocks? | Use |
|---|---|---|
| `OBSERVE` | no | **Default.** See your own rate before interrupting anyone. |
| `WARN` | dismissible | Trains behaviour; overrides counted. |
| `ENFORCE` | yes | Explicit org decision, set in the dashboard only. |
