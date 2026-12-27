<p align="center">
  <img src="logo.svg" width="88" height="88" alt="Toolsmith logo">
</p>

<h1 align="center">Toolsmith Extension</h1>

<p align="center">
  A Chrome extension for <a href="https://github.com/arosyihuddin/toolsmith-mcp">Toolsmith</a>.<br>
  Lets your AI agents use your real browser, and gives web chats such as Gemini access to Toolsmith tools.
</p>

<p align="center">
  <a href="https://github.com/arosyihuddin/toolsmith-extension/releases/latest"><img src="https://img.shields.io/github/v/release/arosyihuddin/toolsmith-extension?label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/browser-Chrome%20%7C%20Edge%20%7C%20Brave-informational" alt="Chromium browsers">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#use-it-in-a-web-chat">Web chats</a> ·
  <a href="#browser-control">Browser control</a> ·
  <a href="#faq-and-troubleshooting">FAQ</a> ·
  <a href="https://github.com/arosyihuddin/toolsmith-mcp">Toolsmith MCP</a> ·
  <a href="https://github.com/arosyihuddin/toolsmith-console">Console</a>
</p>

---

## What does it do?

The extension does two separate jobs. You can use either or both.

1. **Browser control for agents.** Agents connected to Toolsmith (Claude, Codex, Cursor and others) can open tabs, read pages, click, type, upload files and take screenshots in *your* Chrome, through the `browser_*` tools. Tabs the agent uses get a glowing frame and a Toolsmith cursor, and you can take a tab back at any time. This is off until you turn it on.
2. **Tools for web chats.** Web chats such as **Google Gemini**, **Meta AI** and **Ptero** cannot call tools on their own. The extension adds a **Toolsmith** switch next to the chat box. Turn it on and the chat can read files, run commands and use every other Toolsmith tool, with the permissions you set.

It also fills in website logins saved in Toolsmith's **Browser accounts**, so agents can sign in without ever seeing the password.

<p align="center">
  <img src="docs/images/options-servers.png" alt="Extension settings: one connected Toolsmith server and the browser control switch" width="860">
</p>

## Quick start

You need [Toolsmith](https://github.com/arosyihuddin/toolsmith-mcp#quick-start) running on your computer (or anywhere your browser can reach), and a Chromium-based browser: Chrome, Edge, Brave and similar.

### 1. Install the extension

1. Download `toolsmith-extension-<version>.zip` from the [latest release](https://github.com/arosyihuddin/toolsmith-extension/releases/latest).
2. Unzip it into a folder you will keep. The browser loads the extension from that folder every time it starts, so do not delete it.
3. Open `chrome://extensions` and switch on **Developer mode** (top right).
4. Click **Load unpacked** and choose the unzipped `toolsmith-extension-<version>` folder.
5. Click the puzzle icon in the toolbar and pin **Toolsmith**.

### 2. Connect it to Toolsmith

1. Click the Toolsmith icon, then **Buka pengaturan** (Open settings).
2. Choose **Tambah server** (Add server) and enter your MCP endpoint, for example `http://localhost:48765/mcp` when Toolsmith runs on the same computer, or `https://your-host.example/mcp`.
3. Pick how to sign in:
   - **OAuth** (recommended): click **Connect dengan OAuth**. Toolsmith's login page opens; sign in with your Toolsmith administrator account and approve. Done.
   - **Token**: paste the API token from the Toolsmith dashboard (API token → Show) and save.
4. When the server shows **Terhubung** (Connected) with the number of tools, you are ready.

<p align="center">
  <img src="docs/images/popup.png" alt="Extension popup showing a connected server" width="320">
</p>

### 3. Choose what the chat may do

Open **Izin tool** (Tool permissions) in the settings. For each tool choose:

- **Otomatis** (Automatic): runs as soon as the model asks for it;
- **Tanya** (Ask): an approval card appears in the chat page first;
- **Tolak** (Deny): the tool is not offered to the model at all.

<p align="center">
  <img src="docs/images/options-tools.png" alt="Per-tool permissions in the extension settings" width="860">
</p>

These permissions apply to web chats. Agents that use Toolsmith directly follow the permissions set in Toolsmith itself.

## Use it in a web chat

1. Open [Gemini](https://gemini.google.com), [Meta AI](https://meta.ai) or [Ptero](https://ptero.pro).
2. Click the **Toolsmith** switch next to the message box. A setup message appears in the chat: it lists your servers and their tools.
3. Ask for something, for example: `@pc-rumah how much free disk space do I have?` With only one server you can leave out the `@name`.
4. Watch the model call a tool, get the result and answer with real data.
5. Click the switch again to turn Toolsmith off for that chat.

## How it works in web chats

These web chats have no tool calling of their own. The extension bridges
the gap with the pattern chat UIs leave open - the DOM:

1. It injects a **Toolsmith** toggle next to the chat's composer
   (in Gemini's input menu after the **+** button; on Meta AI, in the
   composer's toolbar row next to the **+** button).
2. Switching it on fetches the live tool lists from your MCP servers and
   sends a setup message (a visible "system prompt") that teaches the
   model the usual LLM tool-calling shape: reply with a fenced
   `tool_call` block containing `{"name": "@server/tool", "arguments": {...}}`.
3. The extension watches the model's answers. When a tool call appears,
   it runs the tool through the MCP server and types the result back as
   the next user message (`[TOOL RESULT ...]`), so the model continues
   with real data from your machine.

While a chat is on, every message you send gets a short
`[TOOLSMITH MODE]` reminder appended, so the model does not drift out
of tool mode in long conversations. The on/off state is remembered per
chat: refreshing the page keeps it on, no new setup message needed.

You can add other chat sites from **Pengaturan → Situs chat** (see [Add a chat site](#add-a-chat-site)).

## Browser control

Turn this on when you want agents connected to Toolsmith to use your browser:

1. Click the Toolsmith icon and switch on **Kontrol browser** (Browser control), or use **Pengaturan → Server → Izinkan kendali browser**.
2. Chrome asks for access to all sites. Allow it: reading pages and taking screenshots needs it.
3. With several servers, pick the one that may drive the browser under **Server pengendali** (Controlling server).
4. Ask your agent, for example: *"open example.com in my browser and tell me the page title"*.

Switch it off at any time to disconnect immediately.

### Details


Browser control is **off by default**. When you turn it on (popup
toggle, or **Pengaturan → Server → Kontrol browser**), the extension
keeps a WebSocket to your chosen MCP server (`/browser/ws`) so the
server's browser tools can drive this browser: list/open/close/select
tabs, navigate, read a compact aria-style snapshot of the page (with
`[ref=eN]` markers on interactive elements), click (left, right,
middle, double, with modifier keys), hover, drag and drop, and type by
ref, press keys, take screenshots, answer `alert`/`confirm`/`prompt`,
follow popups, upload workspace files and list downloads. Snapshots
and refs reach into shadow DOM (open and closed roots) and iframes,
including cross-origin and nested ones (refs like `f7:e12`).

Dialogs: while browser control is on, a small script wraps `alert`,
`confirm` and `prompt` in every page. It only answers for the page in
tabs Toolsmith drives (alerts closed, confirms dismissed, prompts
cancelled, unless the server chose otherwise for the next one); in
every other tab, and in tabs you take over, the browser's own dialogs
appear as usual. Turning browser control on also asks for the
`webNavigation` permission (to place iframes in the snapshot) and
`downloads` (to report file names and status of downloads Toolsmith
tabs start; contents are never read). Enabling it asks Chrome for access
to all sites (`https://*/*` + `http://*/*`), which page snapshots and
screenshots need. Password values are never included in snapshots.
Turn the toggle off at any time to disconnect immediately.

While the server works in the browser:

- Tabs it opens join a **Toolsmith** tab group (turn off with
  **Kelompokkan tab baru**). It can still use any other tab.
- Every tab it touches gets a glowing frame, a status pill, and an
  animated **Toolsmith** cursor that glides to each click or field.
- Move your own mouse over such a tab to see **Klik untuk
  mengendalikan**. Clicking takes the tab over: your click does not
  reach the page, and the server can no longer navigate, click,
  type, press keys, or close that tab (it may still read it) until
  you press **Kembalikan ke Toolsmith** in the pill.
- Every action is logged in **Pengaturan → Aktivitas browser**,
  including which server opened which tab. Typed text is never
  logged, only its length. The frame and cursor are hidden while a
  screenshot is taken.

Hover and drag use DOM events sent to the element, not real mouse
input: menus opened only by CSS `:hover` and the browser's own
right-click menu do not appear.

## FAQ and troubleshooting

**The Toolsmith switch does not appear in the chat.** Reload the chat tab after installing or updating the extension. Chat sites change their layout from time to time; if the switch is still missing, check for a newer release.

**"Belum terhubung" (Not connected).** Check that Toolsmith is running (`toolsmith status`), that the MCP address ends with `/mcp`, and that the token is the current one. Click **Periksa** (Check) to try again.

**Can the model see my passwords?** No. Saved accounts are filled in by the extension itself; page snapshots never include password values, and the activity log only records the length of typed text.

**Can I stop the agent in the middle of something?** Move your mouse over the tab and click **Klik untuk mengendalikan** (Click to take control). The agent can no longer click or type there until you press **Kembalikan ke Toolsmith** (Give back to Toolsmith). Or switch browser control off.

**Does it work in Firefox or Safari?** No, only in Chromium-based browsers (Chrome, Edge, Brave, Opera, Vivaldi).

## Reference

### Requirements

- A running **Toolsmith MCP server**
  ([toolsmith-mcp](https://github.com/arosyihuddin/toolsmith-mcp)) -
  on your PC, a server, or anywhere reachable by your browser.
- A Chromium-based browser (Chrome, Brave, Edge, ...).

### Install

#### From a release (recommended)

1. Open the
   [releases page](https://github.com/arosyihuddin/toolsmith-extension/releases)
   and download `toolsmith-extension-<version>.zip` from the latest
   release.
2. Extract the zip somewhere permanent (the browser loads the files
   from there every start, so do not delete the folder afterwards).
3. Open `chrome://extensions` and enable **Developer mode**
   (top-right corner).
4. Click **Load unpacked** and select the extracted
   `toolsmith-extension-<version>` folder.
5. The Toolsmith icon appears in the toolbar. Pin it for easy access.

#### From source

```sh
git clone https://github.com/arosyihuddin/toolsmith-extension.git
```

Then follow steps 3-5 above, selecting the cloned folder.

#### Update

Download the newer zip, extract it over the old folder (or clone/pull),
then click the **reload** icon on the extension's card in
`chrome://extensions`. Your settings and per-chat state are kept.

### Connect

1. Click the extension icon, then **Pengaturan** (options), or open the
   options page from `chrome://extensions`.
2. Fill in your MCP server URL, for example
   `https://your-host.example/mcp` or `http://localhost:48765/mcp`
   for a server running on the same machine. There is no default URL.
3. Choose an auth method:
   - **OAuth** (recommended): click **Connect dengan OAuth**. The
     extension registers itself as an OAuth client on your server
     (dynamic client registration) and opens the server's own login
     page; approve it there and you are connected. Tokens are stored
     only in the extension's local storage and refreshed silently.
   - **Bearer token**: paste a token into the token field and save.
     A fallback for servers without OAuth.
4. When the status shows **Terhubung**, select the server in the tool
   permissions list to see its tools. Repeat **+ Tambah server** for each
   additional MCP endpoint.

### Use

1. Open a supported chat and click **Toolsmith** next to the composer.
   The setup message lists the server aliases and their tools.
2. Mention a server in your message, for example `@pc-rumah cek sisa disk`.
   A label like `PC Rumah` becomes `@pc-rumah`. With several servers,
   each message that needs tools must mention the servers it can use.
   You can mention multiple servers, for example `bandingkan sisa disk
   @pc-rumah dan @vps`. With one configured server, the mention is optional.
3. Click the toggle again to turn Toolsmith off for that chat.

Turn Toolsmith off and on after adding or renaming a server so the chat
gets the updated list. Do the same in chats activated before multi-server
mentions were added.

### Add a chat site

In **Pengaturan → Situs chat**, choose **Tambah Arena** or **Tambah DeepSeek**
to install a preset, or **Tambah situs** to add another domain. The Arena
preset targets the current `arena.ai` domain and detects assistant rows in
the transcript, including rendered `tool_call` code blocks. A custom site
needs CSS selectors for its message box, send button, and assistant responses.
If the site has a stop button while generating, add its selector so Toolsmith
can wait for the response to finish. Save, grant Chrome access to that site,
and reload the chat tab. If a site changes its page layout, use **Ubah** to
update its selectors. **Posisi tombol Toolsmith** can point to a container
for the toggle. Leave this field blank for automatic placement. Use
**Pakai preset Arena** or **Pakai preset DeepSeek** to restore those selectors.

### Tool permissions

Every tool has its own permission in the options page tool list
(**Read tools** / **Write tools** sections):

- **Otomatis** - runs immediately when the model calls it.
- **Tanya** - an approval card pops up in the Gemini page first.
  The card offers **Tolak** (deny once), **Jalankan** (run once), and
  **Setujui sesi ini** (run this tool automatically for the rest of
  this chat only).
- **Tolak** - the tool is not offered to the model at all, and a call
  is refused if one arrives anyway.

Defaults: read tools are **Otomatis**, write tools are **Tanya**.
Session approvals can be reviewed and revoked per chat in the
**Chat Aktif** tab of the options page.

Auto-loops are capped at 5 consecutive tool rounds; any message you
type yourself resets the budget.

## Tests

- `bun test` runs the unit tests against a simulated DOM.
- `tests/e2e/automation.mjs` drives `tests/fixtures/automation.html`
  in a real Chromium with the extension loaded, through the same path
  MCP commands take:

  ```sh
  PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core/index.js \
  CHROME=/path/to/chrome bun tests/e2e/automation.mjs
  ```

## Layout

- `background.js` - minimal MCP client (Streamable HTTP, session
  handling, JSON or SSE responses) plus the OAuth connect mechanism.
  All network traffic and credentials live here, never in the page.
- `content.js` - per-site adapters (Gemini, Meta AI, Ptero) over shared
  machinery: toggle injection, setup prompt,
  response watching, tool-call parsing, permissions, approval card,
  result injection, per-message mode reminder.
- `browser-control.js` - opt-in browser control: WebSocket client
  plus the in-page snapshot/click/type agent, loaded by
  `background.js`.
- `popup.*` / `options.*` - connection status, server settings, tool
  permissions, and the armed-chat list.
- `theme.css` / `ui.css` / `icons.js` / `dropdown.js` - shared look
  matching Toolsmith Console: design tokens, options/popup layout,
  the icon set, and the console-style dropdown.

## Known limits

- Gemini's DOM changes from time to time; the selectors in
  `content.js` have fallbacks but may need adjusting after a redesign.
- Meta AI's composer is a single-line `<input>`, so injected text
  (the setup prompt, tool results) arrives flattened to one line
  there; the model still reads it fine.
- Ptero is a single-page app whose URL never changes, so armed
  chats there are keyed by the conversation's generated title;
  two chats with the same title would share one arm record.
- One tool call per model reply.
- The setup message and the per-message reminders are visible in the
  chat (there is no hidden system-prompt channel in a consumer chat
  UI).
- Chrome throttles hidden tabs, so an ongoing tool loop slows down
  while the Gemini tab is in the background. It continues, just
  slower.

## License

Toolsmith Extension is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE).
