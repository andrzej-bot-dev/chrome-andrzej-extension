# 🦞 Andrzej — AI Automation for Chrome

A Chrome side-panel agent that works like **Claude in Chrome** — but with **any
LLM via API**: OpenRouter (one key, every model) or a direct provider key.

> **Note:** the OpenClaw gateway backend is parked for now — direct LLM API
> only. The gateway code stays in the tree (`lib/gateway.js`, dormant); it will
> return later.

- 🗂️ **session = tab group, like in Claude in Chrome**: clicking the icon on a tab creates
  an orange 🦞 group with a separate conversation; drag tabs into the group to
  expand the agent's scope; outside group tabs the panel doesn't show at all
- 💬 conversation in a side panel, streaming responses, chat history
- 🖱️ browser actions: clicking, typing text, forms, scrolling,
  navigation, opening tabs, reading pages, screenshots
- 🧠 model selection with fuzzy search (any provider you've added a key for)
- 🛡️ permission model like in Claude in Chrome: asks before each action by default,
  per-site autopilot can be enabled ("Always on this site"); sensitive actions
  (payments, passwords, sending, deleting) always require confirmation
- 🔧 server action preview: when OpenClaw uses its own tools (bash, etc.),
  chips with their status appear in the transcript
- 🌟 page edge glow when the agent is working + highlight on clicked elements
- 🎓 **learns from finished tasks**: after a task ends successfully it saves what it did on that
  site as reusable, parameterized *skills*; the next similar task (or just part of one) is
  replayed straight in the page — every step checked on screen — instead of asking the model
  for each click (see [Learning](#4b-learning-skills--playbooks))
- 🧩 zero dependencies and builds — pure JS, load the directory via "Load unpacked"

Your OpenClaw keeps its personality, memory and tools — the extension
talks to it via Gateway (WebSocket, protocol v4), and adds browser
actions as an extra "hand" in your Chrome.

Tested against OpenClaw `2026.6.11` (protocol v4).

### 🔀 Two modes (switchable in the panel) — like the Jan app

The extension also works **without OpenClaw** — directly with any LLM via API:

- **OpenClaw mode** — gateway on Raspberry Pi (Andrzej persona, memory, tools).
- **Direct mode** — sends directly to a provider's API in **OpenAI-compatible**
  or **Anthropic-compatible** format. Ready presets (you only enter an API key, no
  addresses needed): **Claude (Anthropic)**, **ChatGPT (OpenAI)**, **Gemini (Google)**,
  **DeepSeek**, **Z.ai (GLM)**, **Qwen (Alibaba)**, **Kimi (Moonshot)**.

You select mode and model from **one dropdown** in the panel — grouped by
source (an "OpenClaw 🦞" group + a separate group for each provider you've added
a key for). Selecting an item from a group switches mode and model at once. Browser
actions (click/type/navigate) work the same in both modes.

---

## 1. Installing the extension

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right corner)
3. Click **Load unpacked** and select this directory
4. Note the **Extension ID** visible on the card (or open ⚙︎ Extension Settings —
   the ID and a ready config snippet are displayed there)
5. Configure the gateway on your Raspberry Pi (section 2), then in ⚙︎ Settings enter
   the address and token, click **Test connection**

Panel keyboard shortcut: `Cmd+Shift+O` / `Ctrl+Shift+O`. Context menu
(right-click): "Ask Andrzej about selection", "Translate selection",
"Summarize this page".

If you want to use OpenClaw — section 2. If direct mode is enough
(any LLM via API key) — section 1b and you can skip the Pi configuration.

## 1b. Direct mode — add an API key (optional)

In ⚙︎ Settings open the **"🔑 Models & keys"** tab:

Two ways to connect models:

**OpenRouter (recommended)** — one key gives you every vendor's models
(Claude, GPT, Gemini, GLM, DeepSeek, Kimi, Qwen, …) with a single unified bill:
1. Click **"get a key ↗"** in the OpenRouter card, generate a key, paste it, **Save**.
2. The model list loads automatically (it's a public catalog — it works even
   without a key, so you can browse before committing). For each model you'll see
   context length, price per 1M tokens and a 👁 vision badge.

**Direct provider keys (optional)** — no middleman, one key per provider.
Supported presets: Claude (Anthropic), ChatGPT (OpenAI), Gemini (Google),
DeepSeek, Z.ai (GLM), Qwen (Alibaba), Kimi (Moonshot). Paste a key — the model
list auto-fetches, pick a model and **Save**.

Settings **save automatically** — no Save button; everything persists a moment
after you stop typing. Model pickers are **searchable comboboxes** — type a few
letters, pick with ↑↓ + Enter or click; each result shows live pricing
($/M in·out), context length and a 👁 vision badge. The side panel's model
selector gets a filter box when the catalog is large (40+ models).
Each provider shows a live key badge: `no key` / `✓ key saved`. Keys can be
revealed with the 👁 button.

The last fetched model list is cached locally, so the panel's model dropdown
shows all your providers' catalogs — not just the active one.

API addresses and format (OpenAI-/Anthropic-compatible) are in the presets — you don't need
to enter them. If a provider changes their endpoint, the address can be overridden in "Advanced".
Keys are stored locally (`chrome.storage.local`) in this browser; requests go directly
to the provider's API from the extension's service worker (no intermediary).

Default model identifiers are best current guesses — the extension fetches the live list
from the provider's `/models` endpoint anyway, so the dropdown will show what you actually
have access to under your key.

## 2. Configuring OpenClaw on Raspberry Pi (one-time)

The gateway by default listens only on `127.0.0.1` and rejects unknown browser origins.
Three steps:

**a) LAN listening + token + extension origin** — in `~/.openclaw/openclaw.json`
add/fill in (a copyable snippet is also shown in extension settings):

```json5
{
  gateway: {
    bind: "lan",                       // default is "loopback" — without this you can't connect from a laptop
    auth: { mode: "token", token: "YOUR_LONG_RANDOM_TOKEN" },
    controlUi: {
      allowedOrigins: ["chrome-extension://<EXTENSION_ID>"]
    }
  }
}
```

You can check/set the token via CLI: `openclaw config get gateway.auth.token`.
After changes, restart the gateway (e.g. `openclaw gateway restart` or restart the service).

> Safer alternative to `bind: "lan"`: Tailscale and `bind: "tailnet"`.

**b) First connection attempt = device pairing.** The extension has a persistent
Ed25519 identity; on first LAN connection the gateway will create a pending
pairing and refuse (`PAIRING_REQUIRED`) — the panel will show what to do. On the Raspberry Pi:

```bash
openclaw devices list
openclaw devices approve --latest
```

The extension will reconnect automatically after approval (retries every few seconds).
You do pairing **once** — the gateway remembers the device afterwards.

**c) In extension settings** enter `ws://<pi-address>:18789`
(e.g. `ws://raspberrypi.local:18789` or `ws://192.168.1.50:18789`) and the token.

## 2b. Remote access (outside home)

The extension supports **two addresses**: local and remote. At home it connects over
LAN; when the local address doesn't respond (different Wi-Fi, traveling), it automatically
tries the remote one. Enter the remote address in settings in the "Remote address" field, e.g.
`wss://openclaw.codingwithdawid.com`.

Device pairing is **independent of the route** — the extension's Ed25519 identity
is the same over LAN and over the internet, so if you've already approved the device,
it works through the tunnel without extra steps. Token and `allowedOrigins` also stay the same.

### Recommended: Cloudflare Tunnel (you have a domain — perfect fit)

Zero open ports on the router, free TLS, hidden home IP, doesn't mind dynamic IP.
Requires the domain DNS `codingwithdawid.com` to be on Cloudflare (free plan).

On the Raspberry Pi:

```bash
# install cloudflared (Raspberry Pi OS 64-bit)
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64.deb -o cloudflared.deb
sudo dpkg -i cloudflared.deb

cloudflared tunnel login                 # will open browser authorization
cloudflared tunnel create openclaw
cloudflared tunnel route dns openclaw openclaw.codingwithdawid.com
```

Config `~/.cloudflared/config.yml`:

```yaml
tunnel: openclaw
credentials-file: /home/pi/.cloudflared/<TUNNEL_ID>.json   # path was printed by `tunnel create`
ingress:
  - hostname: openclaw.codingwithdawid.com
    service: http://localhost:18789
  - service: http_status:404
```

Run as a service:

```bash
sudo cloudflared service install
sudo systemctl enable --now cloudflared
```

In the extension: remote address `wss://openclaw.codingwithdawid.com`. WebSockets
pass through Cloudflare without extra configuration, and the gateway ticks every 30s,
so the connection isn't killed as idle. You can keep `gateway.bind: "lan"` (the tunnel
enters via localhost anyway, and LAN is useful at home).

### Option 2: Tailscale (simplest safely, no domain)

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
openclaw config set gateway.bind tailnet   # or keep "lan" if you want both
```

Install the Tailscale app on your laptop and use
`ws://<pi-name-in-tailnet>:18789` as the remote address. Downside: every computer
you use must have the Tailscale client.

### Option 3: port forwarding + reverse proxy (classic)

Requires a public IP (or DDNS) and opening port 443 on the router → Pi.

```bash
sudo apt install caddy
# /etc/caddy/Caddyfile:
#   openclaw.codingwithdawid.com {
#       reverse_proxy localhost:18789
#   }
sudo systemctl reload caddy
```

Caddy will automatically get a Let's Encrypt certificate and proxy WebSocket. Remote
address: `wss://openclaw.codingwithdawid.com`.

### Security notes for public exposure

- Publicly **only `wss://`** (tunnel/proxy provides TLS) — never bare `ws://`.
- Two OpenClaw layers protect access: **token** (keep it long and random) and
  **Ed25519 device pairing** — an unknown device still waits for your
  `openclaw devices approve`. The gateway also has a built-in auth attempt rate limiter.
- Through a tunnel/proxy connections have forwarded headers, so OpenClaw treats them
  as remote — loopback auto-pairing doesn't work (and that's good); you approve
  manually once per device.
- The subdomain doesn't need to be "hidden" — but don't link it publicly anywhere,
  fewer bots will come knocking.

## 3. Tab groups = sessions (like in Claude)

- **Click 🦞 on any tab** → the tab joins a new orange tab group, and the group
  gets its own conversation with Andrzej. The side panel works **only on tabs in
  this group** — switch to a tab outside the group and the panel disappears;
  come back and it's there again, with the same conversation.
- **Drag a tab into the group** to add it to the session scope (the panel will
  enable on it automatically). Drag a tab out — the panel turns off on it.
- **Multiple groups at once = multiple independent conversations** (each with its
  own OpenClaw session, they can work in parallel).
- The agent operates on the active tab of the group; new tabs it opens go **into
  the same group**. When you browse something outside the group, **it keeps working
  in the background** on the group's last active tab (the connection and agent loop
  live in the service worker, not in the panel). When it's waiting for your approval,
  a "!" badge appears on the 🦞 icon.
- Closing the last tab of a group ends the session in Chrome; the conversation stays
  in history (🕘) and can be attached to a new group. After a Chrome restart groups
  get new identifiers — you restore a conversation from history with one click.
- Clicking the icon on a tab that's already in **your own group** doesn't create a
  new one — it adopts the existing group (without changing its color/name).

## 4. How it works

```
┌────────────── Chrome ──────────────┐          ┌───── Raspberry Pi ─────┐
│  side panel (chat, model select)    │ WS (v4)  │   OpenClaw Gateway     │
│  action loop (lib/agent.js)         │ ───────► │   agent + models       │
│  content script (click/type/read)   │ ◄─────── │   memory, tools        │
└────────────────────────────────────┘          └────────────────────────┘
```

1. The panel sends your message via `chat.send` to a dedicated session
   (`chrome-ext:<id>`, on the server `agent:main:chrome-ext:<id>`) along
   with the active tab context (URL, title; optionally page content 📄
   and screenshot 📸 as an image attachment).
2. On the first message in a session, the extension appends a **preamble** teaching
   the agent the action protocol: the agent can end its reply with one block
   ```` ```browser {"tool":"click","ref":"e12","why":"..."} ```` 
3. The extension executes the action on the page (content script highlights the element),
   shows it as a chip and sends back the result (`[BROWSER_RESULT]`).
4. The loop continues until the agent replies without an action block or the step limit is hit.
   Responses stream live (events `chat` delta/final, correlated by
   `runId`); the ■ stop button sends `chat.abort`.

Messages starting with `/` go to OpenClaw without processing — so
`/status`, `/model`, `/new`, `/think`, `/compact` etc. work. Selecting a model in the panel
header is simply `/model <id>` for the current session.

### Tools available to the agent

`snapshot` (page element map with refs e1, e2…), `get_text`,
`screenshot`, `click`, `fill`, `press`, `select_option`, `scroll`, `find`,
`navigate`, `back`, `new_tab`, `wait_for`, `wait`, `tab_info`,
`spawn_workers` (parallel sub-workers — see below; aliases: `fan_out`, `parallel`,
`map_tasks`), and — once something has been learned on the current site —
`skill` / `skill_chain` (replay learned skills, see [Learning](#4b-learning-skills--playbooks)).

### Parallel fan-out (orchestration of multiple LLM sessions)

The agent can delegate independent tasks to **parallel sub-workers**, each in its
own tab with its own LLM session. This turns sequential O(N) work into parallel O(1):

```
User: "for every product in my cart, find a cheaper alternative"

Planner (main session, strong model):
  1. snapshot cart → extract N products
  2. {"tool":"spawn_workers","subtasks":[
       {"goal":"find cheaper alternative for: Red Shirt M (249kr)","url":"…"},
       {"goal":"find cheaper alternative for: Blue Jeans L (499kr)","url":"…"},
       …
     ],"concurrency":4,"result_schema":{"found":"bool","title":"string","price":"number","currency":"string","url":"string"}}
  3. each task → background tab + BrowserWorker (cheaper model, stateless),
     concurrency-capped (default 4, max 6; up to 20 sub-tasks)
  4. planner receives ONE aggregated report with an entry per sub-task
  5. synthesizes: "Here are alternatives for 3 of your 5 items…"
```

- **Thinking vs navigation split**: the planner (strong model) holds the high-level
  plan and synthesizes results; workers (cheaper model) handle DOM navigation and
  return compressed or JSON-structured reports — the planner's context stays clean (no DOM noise).
- **Tab + chip = progress view**: each worker gets its own background tab in the
  group (plus a per-task chip in the panel). Worker tabs are closed automatically
  after the fan-out completes.
- **Workers are read-only researchers**: navigation and reads run autonomously;
  sensitive actions (purchase, checkout, pay, credentials, delete) are denied —
  the planner performs those itself, sequentially, after aggregating.
- **Structured results**: pass `result_schema` (or per-subtask `schema`) and each
  worker returns strict JSON, making aggregation reliable.
- Requires a **selected direct provider with an API key** for workers (they use
  DirectBackend, not the OpenClaw gateway). Configure in ⚙ Settings → Models & keys.

## 4b. Learning: skills & playbooks

The first time a task is done on a site, the model works it out click by click. When
that task **finishes successfully**, the extension learns from it, so the next similar
task runs mostly *without* the model:

```
task 1  "find flights Stockholm → Warsaw on 12 Dec"      17 model calls   (learning afterwards: +1 call)
task 2  "find flights Gothenburg → Kraków on 5 Jan"       1 planning call + 1 call to read the result
task 2 again, word for word                               0 planning calls + 1 call to read the result
```

**What is recorded.** For every state-changing action of the model-driven run, real
page state — never the model's own claims: *before* the action the target's descriptor
(role, label, containers, stable attributes, position), a screenshot crop of how it
looks, and the control list of the page; *after* it, what the page actually did (value
in the field, controls that appeared/vanished, URL, and how much of the screen changed).

**What is learned** (one model call after the task, `lib/learn/learner.js`). The model
only does the semantic part — cut the session into small sub-goals (*skills*: "open the
search", "set the origin", "run the search", "dismiss the notice"…), name them, mark
which typed values / clicked labels are **parameters**, drop dead ends — by pointing at
recorded step numbers. Everything concrete comes from the recording, and every template
the model proposes is accepted only if it reproduces what was really typed or clicked.
The whole task is also kept as a *playbook* (the chain of skills with task-level
parameters).

**How a later task uses it.**

1. *Before the first model call* the goal is matched to the site's skills: an identical
   goal replays its remembered chain with no model call at all; otherwise one small
   planning call (goal + skill catalog, no page content) returns the chain and converts
   values into each parameter's format. (Only a self-contained task description is
   remembered word for word — not a short reply like "yes, go on", and not a goal that
   says "tomorrow": the same words would mean something else next time.)
2. The chain is replayed in the page. Each step: **look** for the control again (scored
   match on role + label + context + stable attributes — not one brittle selector),
   **check** that a person could act on it (rendered, in view, not covered — hit-tested —
   enabled, and still *looking* like the learned control), **act** with real input
   events, **watch** the screen until it reacts and settles, **confirm** the learned
   postcondition — judged as a *change* against the page right before the action:
   something that was on screen all along proves nothing, a URL that already matched has
   to actually move, and when nothing can be judged from the page the screen itself must
   have reacted the way it did when recorded. Something covering the target (cookie
   banner, newsletter modal) is closed, but only through a close / decline control — a
   dialog that asks for a decision ("Delete this trip?") or for a sign-in is never
   answered: the step stops there and the model takes over.
3. The model then gets a report of what is already done plus the current page, and
   only does what is left — typically reading the result.
4. If only *part* of a task is familiar, the model sees a `[LEARNED SKILLS]` catalog for
   the site and can call skills itself mid-task:
   `{"tool":"skill","name":"set_origin","args":{"origin":"Oslo"}}` or several at once with
   `skill_chain`.

**When a skill no longer fits** (the site changed), the step fails with a precise reason
("cannot find combobox "Where to?" — closest on screen: combobox "Destination airport""),
nothing is clicked blindly, the model finishes by hand, and that run is learned from
again — the skill is repaired under the same name. Small changes (new ids, moved
elements, restyled controls) don't need that: a confirmed step refreshes the stored
descriptor on its own. A skill that keeps failing is switched off until re-learned.

**Safety.** Password / card / one-time-code fields, typed card numbers, and pay / buy /
order / delete / send controls (English, Polish, Swedish, German labels) never become
part of a skill. A replay additionally

- reads the label of the control it is about to click *at that moment* — a button that
  now says "Delete" or "Zapłać" is refused, whatever it said when it was learned;
- never repeats a click (a second one could submit twice) — only plain typing into a
  cleared field is retried once — and leaves a control alone that already is in the
  wanted state (a ticked box is not clicked again);
- never navigates off the skill's own site: a task argument can fill a query string,
  never the host;
- stays in the tab it started in, and stops in the middle of a step when you press stop.

Only a **verified** success is learned from. Replayed actions go through the same tool
layer as the model's own, so the zero-checkout block and captcha handling apply; running
a macro needs the same approval a single action would (asked once for the whole chain;
always asked when it contains a submit-type button). Imported skills are re-validated
and start unproven. Skills live in this browser's local storage only; the
learning call sends the recorded step list (labels, URLs and the non-secret values that
were typed) to the same model provider that just ran the task — nothing beyond what that
task already showed it.

Manage everything in ⚙︎ Settings → **🎓 Skills**: switch learning / replay on or off,
inspect each skill (steps, the remembered look of each control, success stats), disable
or delete skills, export / import.

Limits of this version: one site per skill; no multi-tab or drag-and-drop steps; a
target whose label depends on a value in a way that isn't the value itself (e.g. a
calendar cell for a date written differently) falls back to the model for that step;
needs a direct-mode model. When the browser renders no frames (display asleep / locked,
window minimised) nothing can be *looked at*: skills are then learned without the
controls' pictures and replayed on page-state evidence alone, and a step that could only
be confirmed by seeing the screen react is handed to the model.

## 5. Security

- **Default mode: ask for everything** — every state-changing action
  (click, typing, navigation) requires clicking "Execute". Read-only actions (snapshot,
  text, screenshot) and scroll execute without asking.
- **Per-site autopilot** — "Always on this site" when approving, or
  the "auto-actions" toggle above the chat.
- **Sensitive actions always require confirmation** — heuristics detect password fields /
  payment card fields and buttons like "buy / pay / send / delete / transfer".
- **Passwords** — the agent is forbidden from typing them; it will ask you to type them yourself.
- **Prompt injection** — page content is marked as untrusted data, but
  this is only mitigation: don't enable autopilot on sites you don't trust.
  Remember also that "reading the page" = sending its content to your OpenClaw
  server (and further to the model provider you use).
- The gateway token is stored in `chrome.storage.local` on this computer.

## 6. Troubleshooting

| Symptom | Cause / what to do |
|---|---|
| "Connection lost (1006)…" | Gateway not listening on LAN (`gateway.bind: "lan"`), wrong address/port, firewall |
| "No address responds…" | Check local and remote address; outside home a tunnel/proxy must work (section 2b) |
| "Gateway rejected Origin…" | Add `chrome-extension://<ID>` to `gateway.controlUi.allowedOrigins`, restart gateway |
| "Device waiting for approval…" | `openclaw devices approve --latest` on the Raspberry Pi |
| "Wrong gateway token" | `openclaw config get gateway.auth.token` and paste into settings |
| "Protocol version mismatch" | Update OpenClaw (`openclaw update`) — the extension speaks protocol v4 |
| No model list (OpenClaw) | The extension then shows "(default)"; you can also set the model with `/model <id>` in chat |
| Click doesn't work on some page | Events are synthetic; some sites require trusted events — tell the agent to try differently (e.g. navigation) |
| Panel doesn't work on `chrome://…` | Chrome limitation — actions only on regular web pages |
| "No API key for…" | Direct mode without a key — add a provider key in ⚙︎ Settings (section 1b) |
| "Bad API key for…" (401) | Key invalid/expired — generate a new one from the provider and paste again |
| Provider model not in list | Click "Fetch models" in the "Models & keys" tab; if still missing — check address in "Advanced" |
| Tasks get slow, screenshots fail with "the tab is not rendering frames" | The browser produces no frames: the machine's display is asleep or locked, or the window is minimised. The agent keeps working "blind" (mouse moves are no longer waited on, screenshots fail fast instead of hanging; learned skills are then confirmed from page state only). To get pixels back keep the display awake (macOS: `caffeinate -d`); a headless Chrome can be started with `--disable-gpu-vsync --disable-frame-rate-limit` |

For diagnostics, enable "debug panel" in options — it shows raw WS frames
(with token and signature masked).

## 7. Limitations

- Actions work in the active tab of regular web pages (not `chrome://`, Web Store).
- Cross-origin frames (iframes) are not supported in v1.
- A screenshot is sent to the agent only if the model in OpenClaw accepts images
  (otherwise the extension falls back to a text snapshot).
- One action per agent step (intentionally — like in Claude in Chrome, you see
  each step and can abort). Fan-out is the exception: it spawns parallel workers
  that each act autonomously in their own tabs.
- Fan-out requires a selected direct provider with an API key (workers use
  DirectBackend, not the OpenClaw gateway). If you're in OpenClaw mode, pick a
  provider in ⚙ Settings → Models & keys for fan-out to work.

## 8. Code structure

```
manifest.json          — MV3, side panel per tab, permissions (tabGroups…)
background.js          — service worker (module): brain — connections, sessions, groups
lib/groups.js          — tab groups ↔ sessions; panel enabled per group tab
lib/controller.js      — conversation controller (per group): transcript, panel ports
lib/gateway.js         — OpenClaw backend: WS client (protocol v4, multi-session)
lib/direct.js          — direct backend: LLM via API (OpenAI/Anthropic-compatible)
lib/providers.js       — provider presets (addresses, format, models, key link)
lib/brandicons.js      — provider logos as inline SVG (options page)
lib/device.js          — Ed25519 device identity (OpenClaw pairing)
lib/agent.js           — agent loop + ```browser block protocol
lib/agent/context.js   — context economy: marked sections, snapshot diffs, safe JSON, compaction helpers
lib/worker.js          — stateless sub-agent (browser DOM heavy lifting, structured reports)
lib/learn/session.js   — learning glue per conversation/task: record → replay → learn
lib/learn/recorder.js  — trace recorder (ground truth of every action: before/after page state)
lib/learn/learner.js   — learning pass: trace → parameterized skills (model segments, recording decides)
lib/learn/planner.js   — goal → chain of skills (exact repeat, else one small model call)
lib/learn/runner.js    — skill replay: look → check → act → watch → confirm
lib/learn/pagelib.js   — in-page library: describe / locate / probe elements, postconditions
lib/learn/visual.js    — screenshot evidence: screen-change grid, control "look" signature
lib/learn/store.js     — skills / playbooks storage, trust rules, export/import
lib/tools.js           — tool executor within a tab group
lib/settings.js        — settings (chrome.storage)
sidepanel/panel.*      — thin chat view (Port to service worker)
sidepanel/md.js        — Markdown renderer
content/content.js     — DOM actions: snapshot, click, typing, scroll…
options/options.*      — settings page (tabs: models/keys, assistant, skills, browser-agent)
options/skills-tab.js  — the 🎓 Skills tab (learned skills manager)
scripts/*.test.mjs     — unit tests, plain Node: `for f in scripts/*.test.mjs; do node "$f"; done`
scripts/e2e/           — end-to-end test of learning in a real Chrome (fixture site + stand-in
                         model + stand-in daemon): `node scripts/e2e/learn-e2e.mjs`
                         (`E2E_NO_FRAMES=1` runs it with a browser that renders no frames —
                         the "can't see the screen" path);
                         `node scripts/e2e/locator-roundtrip.mjs <url…>` checks the element
                         locator against real sites (describe every control → find it again)
```

Architecture: the panel is just a view — the WebSocket to OpenClaw and agent loops
run in the service worker (kept alive by WS traffic + alarms), so the agent
continues working when the panel is hidden or closed.

Implemented based on the OpenClaw protocol documentation
(`docs.openclaw.ai/gateway/protocol`) and `openclaw` package sources;
handshake, pairing and chat tested against a real gateway.
