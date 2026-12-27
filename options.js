const removeDialog = document.getElementById("removeDialog");

function confirmRemoval(title, message) {
  document.getElementById("removeTitle").textContent = title;
  document.getElementById("removeMessage").textContent = message;
  removeDialog.returnValue = "";
  return new Promise((resolve) => {
    removeDialog.showModal();
    removeDialog.addEventListener("close", () => resolve(removeDialog.returnValue === "remove"), { once: true });
  });
}

const listEl = document.getElementById("serverList");
const emptyEl = document.getElementById("serverEmpty");
const formEl = document.getElementById("serverForm");
const serverDialog = document.getElementById("serverDialog");
const urlEl = document.getElementById("serverUrl");
const labelEl = document.getElementById("serverLabel");
const tokenEl = document.getElementById("token");
const saveBtn = document.getElementById("saveServer");
const cancelBtn = document.getElementById("cancelEdit");
const addBtn = document.getElementById("addServer");
const formState = document.getElementById("formState");
let formTrigger = null;

const READ_ONLY_TOOLS = new Set([
  "system_info", "hardware_info", "capabilities",
  "window_list", "window_active", "app_list", "screenshot",
  "fs_find", "fs_grep", "read", "find", "grep", "glob",
  "ast_grep", "tunnel_list", "tunnel_status", "wait",
]);
// Tools that run without asking by default: the read-only ones plus
// harmless agent bookkeeping (same defaults as Toolsmith MCP).
const AUTO_DEFAULT_TOOLS = new Set([
  ...READ_ONLY_TOOLS, "todo", "context_notes",
]);
// Browser automation is allowed by default too (same as Toolsmith MCP):
// the user sees every action and can take over a tab with one click.
const isAutoDefaultTool = (name) => AUTO_DEFAULT_TOOLS.has(name) || String(name).startsWith("browser_");

const PERM_VALUES = [
  ["auto", "Otomatis"],
  ["ask", "Tanya"],
  ["deny", "Tolak"],
];

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      resolve(response || { ok: false, error: "Tidak ada respons" });
    });
  });
}

async function getServers() {
  const { servers } = await chrome.storage.local.get({ servers: [] });
  return servers || [];
}

async function setServers(servers) {
  await chrome.storage.local.set({ servers });
}

// Ask for access to a new server's origin (optional host
// permissions in the manifest).
async function ensureHostPermission(serverUrl) {
  try {
    const parsedUrl = new URL(serverUrl);
    const origin = parsedUrl.protocol + "//" + parsedUrl.hostname + "/*";
    const has = await chrome.permissions.contains({ origins: [origin] });
    if (!has) await chrome.permissions.request({ origins: [origin] });
  } catch {
    // Connection errors surface later with a clearer message.
  }
}

// One-time migration from the old single-server settings.
async function migrateLegacy() {
  const { serverUrl } = await chrome.storage.local.get({ serverUrl: "" });
  if (!serverUrl) return;
  const servers = await getServers();
  if (servers.some((s) => s.url === serverUrl)) {
    await chrome.storage.local.remove(["serverUrl", "authMethod", "token"]);
    return;
  }
  servers.push({
    id: "srv_" + crypto.getRandomValues(new Uint8Array(8)).map((b) => b.toString(16).padStart(2, "0")).join(""),
    url: serverUrl,
    label: "",
    authMethod: "oauth",
    token: "",
  });
  await setServers(servers);
  await chrome.storage.local.remove(["serverUrl", "authMethod", "token"]);
}

// Clicking the dimmed area around a dialog closes it. Track where
// the press started so a drag out of a text field does not count.
for (const dialog of document.querySelectorAll("dialog.ts-dialog")) {
  let pressedOnBackdrop = false;
  const onBackdrop = (event) => {
    if (event.target !== dialog) return false;
    const r = dialog.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
  };
  dialog.addEventListener("pointerdown", (event) => { pressedOnBackdrop = onBackdrop(event); });
  dialog.addEventListener("click", (event) => {
    if (pressedOnBackdrop && onBackdrop(event)) dialog.close("cancel");
    pressedOnBackdrop = false;
  });
}

// Every [data-close] button closes its own dialog.
for (const button of document.querySelectorAll("dialog [data-close]")) {
  button.addEventListener("click", () => button.closest("dialog").close());
}

function showForm(server, trigger) {
  formTrigger = trigger;
  document.getElementById("formTitle").textContent = server ? "Ubah server" : "Tambah server";
  formEl.dataset.id = server ? server.id : "";
  urlEl.value = server ? server.url : "";
  labelEl.value = server ? server.label || "" : "";
  tokenEl.value = server ? server.token || "" : "";
  document.querySelector(
    `input[name='authMethod'][value='${server && server.authMethod === "bearer" ? "bearer" : "oauth"}']`,
  ).checked = true;
  document.getElementById("bearerBox").hidden = !(server && server.authMethod === "bearer");
  formState.textContent = "";
  if (!serverDialog.open) serverDialog.showModal();
  (server ? labelEl : urlEl).focus();
}

function hideForm() {
  if (serverDialog.open) serverDialog.close();
}

// Escape, the close button, and saving all end here.
serverDialog.addEventListener("close", () => {
  formEl.dataset.id = "";
  (formTrigger?.isConnected ? formTrigger : addBtn).focus();
});

// ----------------------------------------------------------------
// Server list

const serverStates = new Map();

function updateServerSummary(servers) {
  const summary = document.getElementById("serverSummary");
  const count = document.getElementById("serverCount");
  const sidebar = document.getElementById("sidebarStatus");
  const sidebarText = document.getElementById("sidebarStatusText");
  count.hidden = !servers.length;
  count.textContent = String(servers.length);
  summary.hidden = !servers.length;
  const known = servers.filter((s) => serverStates.has(s.id));
  const connected = servers.filter((s) => serverStates.get(s.id) === true).length;
  summary.textContent = `${connected}/${servers.length} terhubung`;
  summary.className = "badge" + (connected && connected === servers.length ? " success" : connected ? " warning" : "");
  sidebar.dataset.state = !servers.length ? "none"
    : known.length < servers.length ? "pending"
      : connected === servers.length ? "ok"
        : connected ? "partial" : "bad";
  sidebarText.textContent = !servers.length ? "Belum ada server"
    : known.length < servers.length ? "Memeriksa server…"
      : `${connected} dari ${servers.length} server terhubung`;
}

async function renderServers() {
  const servers = addServerAliases(await getServers());
  listEl.innerHTML = "";
  listEl.hidden = servers.length === 0;
  emptyEl.hidden = servers.length > 0;
  for (const id of [...serverStates.keys()]) {
    if (!servers.some((s) => s.id === id)) serverStates.delete(id);
  }
  updateServerSummary(servers);
  renderBrowserControl();
  for (const server of servers) {
    const li = document.createElement("li");
    li.className = "server-item";
    li.dataset.id = server.id;

    const main = document.createElement("div");
    main.className = "server-main";

    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.textContent = (server.label || hostOf(server.url) || "?").trim().charAt(0).toUpperCase();
    const titleRow = document.createElement("div");
    titleRow.className = "server-title";
    const name = document.createElement("span");
    name.className = "server-name";
    name.textContent = server.label || hostOf(server.url);
    const alias = document.createElement("code");
    alias.className = "server-alias";
    alias.textContent = "@" + server.alias;
    const method = document.createElement("span");
    method.className = "badge";
    method.textContent = server.authMethod === "bearer" ? "Token" : "OAuth";
    titleRow.append(name, alias, method);
    const sub = document.createElement("div");
    sub.className = "server-sub mono";
    sub.textContent = server.url;
    const state = document.createElement("div");
    state.className = "server-state";
    state.setAttribute("role", "status");
    state.textContent = "Memeriksa…";

    main.append(titleRow, sub, state);
    li.append(avatar, main);

    const actions = document.createElement("div");
    actions.className = "server-actions";
    const connectBtn = document.createElement("button");
    connectBtn.className = "secondary small";
    connectBtn.type = "button";
    const connectLabel = document.createElement("span");
    connectBtn.append(icon(server.authMethod === "bearer" ? "refresh" : "plug", 14), connectLabel);
    connectLabel.textContent = server.authMethod === "bearer" ? "Periksa" : "Hubungkan";
    connectBtn.addEventListener("click", async () => {
      connectBtn.disabled = true;
      state.classList.remove("ok", "bad");
      await ensureHostPermission(server.url);
      if (server.authMethod === "bearer") {
        state.textContent = "Memeriksa…";
        await checkStatus(true);
        connectBtn.disabled = false;
        return;
      }
      state.textContent = "Membuka halaman login…";
      const result = await send({ type: "toolsmith:connect", serverId: server.id });
      connectBtn.disabled = false;
      if (!result.ok) {
        state.textContent = "Login gagal: " + (result.error || "tidak dikenal");
        state.classList.add("bad");
        return;
      }
      await checkStatus();
    });
    const editBtn = iconButton("pencil", `Ubah ${server.label || hostOf(server.url)}`);
    editBtn.addEventListener("click", () => showForm(server, editBtn));
    const delBtn = iconButton("trash", `Hapus ${server.label || hostOf(server.url)}`, { className: "danger" });
    delBtn.addEventListener("click", async () => {
      if (!await confirmRemoval(
        "Hapus server MCP?",
        `${server.label || hostOf(server.url)} akan dihapus dari daftar server Toolsmith.`,
      )) return;
      const fresh = await getServers();
      await setServers(fresh.filter((s) => s.id !== server.id));
      if (formEl.dataset.id === server.id && serverDialog.open) hideForm();
      await renderServers();
      addBtn.focus();
    });
    actions.append(connectBtn, editBtn, delBtn);
    li.appendChild(actions);

    listEl.appendChild(li);

    async function checkStatus(showError = false) {
      const status = await send({ type: "toolsmith:status", serverId: server.id });
      const connected = status.ok && status.state === "connected";
      state.classList.toggle("ok", connected);
      state.classList.toggle("bad", !connected);
      serverStates.set(server.id, connected);
      updateServerSummary(servers);
      if (connected) {
        state.textContent = `Terhubung · ${status.toolCount} tool`;
        if (server.authMethod !== "bearer") connectLabel.textContent = "Hubungkan ulang";
      } else {
        state.textContent = showError && status.error ? `Gagal terhubung. ${status.error}` : "Belum terhubung";
      }
    }
    checkStatus();
  }
}

// ----------------------------------------------------------------
// Add / edit form

addBtn.addEventListener("click", () => showForm(null, addBtn));
const addBtnEmpty = document.getElementById("addServerEmpty");
addBtnEmpty.addEventListener("click", () => showForm(null, addBtnEmpty));

cancelBtn.addEventListener("click", hideForm);

// Show the token field only for the bearer method.
document.querySelectorAll("input[name='authMethod']").forEach((radio) =>
  radio.addEventListener("change", () => {
    document.getElementById("bearerBox").hidden = radio.value !== "bearer" || !radio.checked;
  }),
);

formEl.addEventListener("submit", async (event) => {
  event.preventDefault();
  const url = urlEl.value.trim();
  if (!/^https?:\/\//i.test(url)) {
    formState.textContent = "Gunakan URL yang diawali https:// atau http://.";
    urlEl.focus();
    return;
  }
  const authMethod = document.querySelector("input[name='authMethod']:checked").value;
  const token = tokenEl.value.trim();
  if (authMethod === "bearer" && !token) {
    formState.textContent = "Masukkan token API server.";
    tokenEl.focus();
    return;
  }
  if (saveBtn.disabled) return;
  saveBtn.disabled = true;
  formState.textContent = "";
  try {
    const servers = await getServers();
    const id = formEl.dataset.id;
    const record = {
      id: id || "srv_" + crypto.getRandomValues(new Uint8Array(8)).map((b) => b.toString(16).padStart(2, "0")).join(""),
      url,
      label: labelEl.value.trim(),
      authMethod,
      token,
    };
    if (id) {
      const existing = servers.find((s) => s.id === id);
      if (existing?.url === url && existing.authMethod === authMethod) {
        record.oauth = existing.oauth || null;
      }
    }
    await setServers(servers.some((s) => s.id === record.id)
      ? servers.map((s) => (s.id === record.id ? record : s))
      : [...servers, record]);
    await ensureHostPermission(record.url);
    const isNew = !id;
    await renderServers();
    hideForm();
    // A new OAuth server still needs a login: put focus on its button.
    if (isNew && authMethod === "oauth") {
      const row = [...listEl.children].find((li) => li.dataset.id === record.id);
      row?.querySelector("button")?.focus();
    }
  } catch (error) {
    formState.textContent = `Gagal menyimpan server. ${error.message}`;
  } finally {
    saveBtn.disabled = false;
  }
});

// ----------------------------------------------------------------
// Tool permissions (per server; keys are "serverId:toolName" so
// same-named tools on different servers never share a setting)

let currentServerId = null;

function permKey(serverId, name) {
  return serverId + ":" + name;
}

let toolRenderVersion = 0;
let permissionWrites = Promise.resolve();

async function renderTools(restorePickerFocus = false) {
  const version = ++toolRenderVersion;
  const toolListEl = document.getElementById("toolList");
  const toolServer = document.getElementById("toolServer");
  const servers = addServerAliases(await getServers());
  if (version !== toolRenderVersion) return;
  toolServer.replaceChildren();
  toolListEl.replaceChildren();
  if (!servers.length) {
    showToolMessage("Tambahkan server di tab Server untuk mengatur izin tool.");
    return;
  }
  if (!servers.some((server) => server.id === currentServerId)) {
    currentServerId = servers[0].id;
  }
  const selectedId = currentServerId;

  const label = document.createElement("label");
  label.className = "field tool-picker inline";
  label.textContent = "Server";
  const picker = document.createElement("select");
  for (const server of servers) {
    const option = document.createElement("option");
    option.value = server.id;
    option.textContent = server.label || hostOf(server.url);
    option.dataset.description = server.url;
    picker.append(option);
  }
  picker.value = selectedId;
  picker.addEventListener("change", () => {
    currentServerId = picker.value;
    renderTools(true);
  });
  label.append(picker);
  toolServer.append(label);
  const pickerTrigger = enhanceSelect(picker);
  if (restorePickerFocus) pickerTrigger.focus();

  showToolMessage("Memuat tool…");
  const [listed, { toolPermissions }] = await Promise.all([
    send({ type: "toolsmith:listTools", serverId: selectedId }),
    chrome.storage.local.get({ toolPermissions: { tools: {} } }),
  ]);
  if (version !== toolRenderVersion) return;
  if (!listed.ok) {
    showToolMessage(`Gagal memuat tool. ${listed.error}`);
    return;
  }
  if (!listed.tools.length) {
    showToolMessage("Server ini belum menyediakan tool.");
    return;
  }

  toolListEl.replaceChildren();
  const groups = [
    { title: "Tool baca", tools: listed.tools.filter(({ name }) => READ_ONLY_TOOLS.has(name)) },
    { title: "Tool lainnya", tools: listed.tools.filter(({ name }) => !READ_ONLY_TOOLS.has(name)) },
  ];
  for (const group of groups) {
    if (!group.tools.length) continue;
    const section = document.createElement("section");
    section.className = "panel tool-group";
    const heading = document.createElement("h2");
    heading.textContent = group.title;
    const count = document.createElement("span");
    count.className = "tool-count";
    count.textContent = `${group.tools.length} tool`;
    heading.append(count);
    section.append(heading);
    for (const tool of group.tools) {
      section.append(renderTool(tool, selectedId, toolPermissions?.tools || {}));
    }
    toolListEl.append(section);
  }

  function showToolMessage(message) {
    const feedback = document.createElement("p");
    feedback.className = "panel empty meta";
    feedback.textContent = message;
    toolListEl.replaceChildren(feedback);
  }
}

function renderTool(tool, serverId, permissions) {
  const row = document.createElement("div");
  row.className = "tool";
  const main = document.createElement("div");
  main.className = "tmain";
  const name = document.createElement("div");
  name.className = "tname";
  name.textContent = tool.name;
  main.append(name);
  if (tool.description) {
    const description = document.createElement("div");
    description.className = "tdesc";
    description.textContent = tool.description.split("\n")[0];
    main.append(description);
  }

  const group = document.createElement("div");
  group.className = "seg";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", `Izin ${tool.name}`);
  const key = permKey(serverId, tool.name);
  const fallback = isAutoDefaultTool(tool.name) ? "auto" : "ask";
  const inherited = permissions[tool.name] === "deny" ? "deny" : fallback;
  const feedback = document.createElement("p");
  feedback.className = "permission-error meta";
  feedback.setAttribute("role", "status");
  const buttons = PERM_VALUES.map(([value, label]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.value = value;
    button.textContent = label;
    group.append(button);
    button.addEventListener("click", () => {
      permissionWrites = permissionWrites.then(async () => {
        const { toolPermissions } = await chrome.storage.local.get({ toolPermissions: { tools: {} } });
        const tools = { ...toolPermissions?.tools, [key]: value };
        await chrome.storage.local.set({ toolPermissions: { ...toolPermissions, tools } });
        feedback.textContent = "";
        selectPermission(value);
      }).catch(() => {
        feedback.textContent = "Gagal menyimpan izin. Coba lagi.";
      });
    });
    return button;
  });
  selectPermission(permissions[key] || inherited);
  main.append(feedback);
  row.append(main, group);
  return row;

  function selectPermission(value) {
    for (const button of buttons) {
      const selected = button.value === value;
      button.classList.toggle("active", selected);
      button.setAttribute("aria-pressed", String(selected));
    }
  }
}

// ----------------------------------------------------------------
// Tabs

const TABS = {
  tools: ["tabBtnTools", "tabTools"],
  perms: ["tabBtnPerms", "tabPerms"],
  sites: ["tabBtnSites", "tabSites"],
  chats: ["tabBtnChats", "tabChats"],
  activity: ["tabBtnActivity", "tabActivity"],
};
const tabBtnChats = document.getElementById("tabBtnChats");
let currentTab = "tools";

function showTab(which) {
  currentTab = which;
  for (const [name, [buttonId, pageId]] of Object.entries(TABS)) {
    const button = document.getElementById(buttonId);
    const active = name === which;
    document.getElementById(pageId).hidden = !active;
    button.classList.toggle("active", active);
    if (active) {
      button.setAttribute("aria-current", "page");
      const title = document.getElementById(pageId).getAttribute("aria-labelledby");
      document.getElementById("topbarTitle").textContent = document.getElementById(title).textContent;
    } else button.removeAttribute("aria-current");
  }
  const hash = which === "tools" ? "" : "#" + which;
  if (location.hash !== hash) history.replaceState(null, "", location.pathname + hash);
  if (which === "perms") renderTools();
  if (which === "sites") renderChatSites();
  if (which === "chats") renderArmedChats();
  if (which === "activity") renderActivity();
}

for (const [name, [buttonId]] of Object.entries(TABS)) {
  document.getElementById(buttonId).addEventListener("click", () => showTab(name));
}

(async () => {
  await migrateLegacy();
  await Promise.all([renderServers(), renderArmedChats()]);
  const version = chrome.runtime.getManifest?.().version;
  if (version) document.getElementById("version").textContent = "v" + version;
  // Deep links: #perms, #sites, #chats, and #add-server (from the popup).
  const hash = location.hash.slice(1);
  if (["perms", "sites", "chats", "activity"].includes(hash)) showTab(hash);
  renderActivity();
  if (hash === "add-server") {
    history.replaceState(null, "", location.pathname);
    showForm(null, addBtn);
  }
})();

// ----------------------------------------------------------------
// Armed conversations (stored by the content script): list and
// forget them. Forgetting disarms a chat that is currently open,
// via the storage change listener there.

const armedListEl = document.getElementById("armedList");
const armedEmptyEl = document.getElementById("armedEmpty");

async function renderArmedChats() {
  const data = await chrome.storage.local.get("armedChats");
  const entries = Object.entries(data.armedChats || {})
    .filter(([path]) => {
      const p = path.startsWith("/") ? path : path.slice(path.indexOf("/"));
      return p.split("/").filter(Boolean).length >= 2;
    })
    .sort((a, b) => (b[1].armedAt || 0) - (a[1].armedAt || 0));
  armedListEl.innerHTML = "";
  armedListEl.hidden = entries.length === 0;
  armedEmptyEl.hidden = entries.length > 0;
  const badge = document.getElementById("armedCount");
  badge.hidden = entries.length === 0;
  badge.textContent = String(entries.length);
  for (const [path, rec] of entries) {
    const li = document.createElement("li");
    li.className = "armed-item";
    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.append(icon("message", 14));
    const main = document.createElement("div");
    main.className = "armed-main";
    const title = document.createElement("div");
    title.className = "armed-title";
    title.textContent = path.split("/").filter(Boolean).pop() || path;
    title.title = path;
    const sub = document.createElement("div");
    sub.className = "armed-sub";
    const host = path.startsWith("/") ? "gemini.google.com" : path.split("/")[0];
    const site = host.includes("gemini") ? "Gemini" : host.includes("meta.ai") ? "Meta AI" : host.includes("ptero.pro") ? "Ptero" : host;
    const when = rec.armedAt
      ? new Date(rec.armedAt).toLocaleDateString("id-ID", { day: "numeric", month: "short" })
      : "";
    sub.textContent = [site, when].filter(Boolean).join(" · ");
    main.append(title, sub);
    const actions = document.createElement("div");
    actions.className = "armed-actions";
    const openBtn = iconButton("external", "Buka chat", { text: "Buka", className: "secondary small" });
    openBtn.addEventListener("click", () =>
      chrome.tabs.create({
        url: rec.chatUrl || (path.startsWith("/")
          ? "https://gemini.google.com" + path
          : "https://" + path),
      }),
    );
    const delBtn = iconButton("power", "Matikan Toolsmith di chat ini", { text: "Matikan", className: "danger small" });
    delBtn.addEventListener("click", async () => {
      const fresh = await chrome.storage.local.get("armedChats");
      const map = fresh.armedChats || {};
      delete map[path];
      await chrome.storage.local.set({ armedChats: map });
      await renderArmedChats();
      tabBtnChats.focus();
    });
    actions.append(openBtn, delBtn);
    li.append(avatar, main, actions);
    armedListEl.appendChild(li);
  }
}

// ----------------------------------------------------------------
// Browser control panel (Server tab). Config and live status live
// in chrome.storage.local; background.js owns the connection.

const browserServerEl = document.getElementById("browserServer");
const browserToggleEl = document.getElementById("browserToggle");
const browserStatusEl = document.getElementById("browserStatus");
const browserHintEl = document.getElementById("browserHint");
const browserGroupEl = document.getElementById("browserGroupToggle");
enhanceSelect(browserServerEl);
let browserPickerSignature = "";

function browserStatusLabel(status, config) {
  if (!config || !config.enabled) return ["Nonaktif", ""];
  switch (status && status.state) {
    case "connected":
      return ["Terhubung", "ok"];
    case "auth_error":
      return ["Gagal autentikasi", "bad"];
    case "error":
      return ["Gagal terhubung", "bad"];
    default:
      return ["Menghubungkan…", "warn"];
  }
}

async function renderBrowserControl() {
  const [servers, stored] = await Promise.all([
    getServers(),
    chrome.storage.local.get({
      browserControl: { enabled: false, serverId: null },
      browserControlStatus: null,
    }),
  ]);
  const config = stored.browserControl || { enabled: false, serverId: null };

  // Keep the picker in sync when servers are added/renamed/removed,
  // without rebuilding it under the user's cursor otherwise.
  const signature = servers.map((s) => s.id + ":" + (s.label || s.url)).join("|");
  if (signature !== browserPickerSignature) {
    browserPickerSignature = signature;
    browserServerEl.replaceChildren();
    for (const server of servers) {
      const option = document.createElement("option");
      option.value = server.id;
      option.textContent = server.label || hostOf(server.url);
      option.dataset.description = server.url;
      browserServerEl.append(option);
    }
  }
  const selected = servers.some((s) => s.id === config.serverId)
    ? config.serverId
    : servers[0] && servers[0].id;
  if (selected) browserServerEl.value = selected;
  browserServerEl.disabled = !servers.length;
  browserToggleEl.disabled = !servers.length;
  browserToggleEl.checked = Boolean(config.enabled) && servers.length > 0;
  browserGroupEl.checked = config.groupTabs !== false;

  const hasAllUrls = await chrome.permissions.contains({ origins: ["<all_urls>"], permissions: ["webNavigation", "downloads"] }).catch(() => true);
  document.getElementById("browserGrant").hidden = !(config.enabled && servers.length && !hasAllUrls);
  const [label, cls] = browserStatusLabel(stored.browserControlStatus, config);
  browserStatusEl.textContent = servers.length ? label : "Nonaktif";
  browserStatusEl.className = "browser-status" + (cls && servers.length ? " " + cls : "");
  const detail = stored.browserControlStatus && stored.browserControlStatus.detail;
  browserHintEl.textContent = !servers.length
    ? "Tambahkan server dulu untuk mengaktifkan kontrol browser."
    : config.enabled && detail
      ? detail
      : "";
}

async function updateBrowserControl(patch) {
  const { browserControl } = await chrome.storage.local.get({ browserControl: {} });
  await chrome.storage.local.set({
    browserControl: { ...(browserControl || {}), ...patch },
  });
  await renderBrowserControl();
}

browserGroupEl.addEventListener("change", () => {
  updateBrowserControl({ groupTabs: browserGroupEl.checked });
});

browserServerEl.addEventListener("change", () => {
  updateBrowserControl({ serverId: browserServerEl.value });
});

browserToggleEl.addEventListener("change", async () => {
  const enabled = browserToggleEl.checked;
  if (enabled) {
    // Snapshots need host access on every site, and Chrome only lets
    // captureVisibleTab run with <all_urls> (http/https patterns are not
    // enough). webNavigation places iframes in the page snapshot and
    // downloads lets the server see files its tabs download.
    // Request both here so they come from the click gesture.
    const granted = await chrome.permissions
      .request({ origins: ["<all_urls>"], permissions: ["webNavigation", "downloads"] })
      .catch(() => false);
    if (!granted) {
      browserToggleEl.checked = false;
      browserHintEl.textContent =
        "Izin akses situs ditolak, jadi kontrol browser tetap nonaktif.";
      return;
    }
    await updateBrowserControl({ enabled: true, serverId: browserServerEl.value || null });
    return;
  }
  await updateBrowserControl({ enabled: false });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.browserControl || changes.browserControlStatus || changes.servers) {
    renderBrowserControl();
  }
});

renderBrowserControl();

// ----------------------------------------------------------------
// Browser activity: tabs under control (session storage, written
// by browser-control.js) and the activity log (local storage).

const ACTIVITY_ICONS = {
  "tabs.new": "plus",
  "tabs.close": "x",
  "tabs.select": "tabs",
  navigate: "globe",
  snapshot: "eye",
  click: "pointer",
  type: "keyboard",
  press_key: "keyboard",
  screenshot: "camera",
  back: "back",
  forward: "forward",
  reload: "refresh",
  scroll: "scroll",
  select_option: "list",
  wait_for: "clock",
  get_text: "text",
  fill_credential: "key",
  "user.takeover": "hand",
  "user.release": "refresh",
};
const sessionArea = chrome.storage.session || chrome.storage.local;

function timeAgo(at) {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 45) return "baru saja";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} mnt lalu`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} jam lalu`;
  return new Date(at).toLocaleString("id-ID", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function pageName(entry) {
  if (entry.title) return entry.title;
  try {
    return new URL(entry.url).host || entry.url;
  } catch {
    return entry.url || (entry.tabId !== null && entry.tabId !== undefined ? `Tab ${entry.tabId}` : "");
  }
}

async function renderActivity() {
  const [{ browserActivity }, { browserTabs }] = await Promise.all([
    chrome.storage.local.get({ browserActivity: [] }),
    sessionArea.get({ browserTabs: {} }),
  ]);
  const activity = Array.isArray(browserActivity) ? browserActivity : [];
  const controlled = Object.entries(browserTabs || {});

  const count = document.getElementById("controlledCount");
  count.hidden = !controlled.length;
  count.textContent = String(controlled.length);
  document.getElementById("controlledSummary").textContent = `${controlled.length} tab`;
  document.getElementById("activitySummary").textContent = String(activity.length);
  document.getElementById("clearActivity").disabled = !activity.length;

  const controlledList = document.getElementById("controlledList");
  controlledList.replaceChildren();
  controlledList.hidden = !controlled.length;
  document.getElementById("controlledEmpty").hidden = Boolean(controlled.length);
  for (const [tabId, record] of controlled) {
    const li = document.createElement("li");
    li.className = "server-item";
    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.append(icon(record.state === "user" ? "hand" : "pointer", 14));
    const main = document.createElement("div");
    main.className = "server-main";
    const titleRow = document.createElement("div");
    titleRow.className = "server-title";
    const name = document.createElement("span");
    name.className = "server-name";
    name.textContent = pageName({ ...record, tabId });
    const state = document.createElement("span");
    state.className = "badge " + (record.state === "user" ? "" : "accent");
    state.textContent = record.state === "user" ? "Kamu mengendalikan" : "Dikendalikan Toolsmith";
    titleRow.append(name, state);
    if (record.created) {
      const created = document.createElement("span");
      created.className = "badge";
      created.textContent = `Dibuka oleh ${record.server || "server"}`;
      titleRow.append(created);
    }
    const sub = document.createElement("div");
    sub.className = "server-sub mono";
    sub.textContent = record.url || "";
    main.append(titleRow, sub);
    const actions = document.createElement("div");
    actions.className = "server-actions";
    const open = iconButton("external", "Buka tab", { text: "Buka tab", className: "secondary small" });
    open.addEventListener("click", () => send({ type: "toolsmith:browserFocusTab", tabId: Number(tabId) }));
    actions.append(open);
    li.append(avatar, main, actions);
    controlledList.append(li);
  }

  const list = document.getElementById("activityList");
  list.replaceChildren();
  list.hidden = !activity.length;
  document.getElementById("activityEmpty").hidden = Boolean(activity.length);
  for (const entry of activity) {
    const li = document.createElement("li");
    li.className = "activity-item" + (entry.ok === false ? " failed" : "") +
      (String(entry.method).startsWith("user.") ? " by-user" : "");
    const mark = document.createElement("span");
    mark.className = "activity-icon";
    mark.append(icon(ACTIVITY_ICONS[entry.method] || "activity", 14));
    const main = document.createElement("div");
    main.className = "activity-main";
    const line = document.createElement("div");
    line.className = "activity-line";
    const label = document.createElement("span");
    label.className = "activity-label";
    label.textContent = entry.label || entry.method;
    line.append(label);
    if (entry.detail) {
      const detail = document.createElement("span");
      detail.className = "activity-detail";
      detail.textContent = entry.detail;
      line.append(detail);
    }
    if (entry.method === "tabs.new" && entry.ok !== false) {
      const created = document.createElement("span");
      created.className = "badge accent";
      created.textContent = `Tab baru · ${entry.server || "server"}`;
      line.append(created);
    }
    const meta = document.createElement("div");
    meta.className = "activity-meta";
    const parts = [pageName(entry), String(entry.method).startsWith("user.") ? "kamu" : entry.server]
      .filter(Boolean);
    meta.textContent = parts.join(" · ");
    meta.title = entry.url || "";
    main.append(line, meta);
    if (entry.ok === false && entry.error) {
      const error = document.createElement("div");
      error.className = "activity-error";
      error.textContent = entry.error;
      main.append(error);
    }
    const time = document.createElement("time");
    time.className = "activity-time";
    time.dateTime = new Date(entry.at).toISOString();
    time.dataset.at = String(entry.at);
    time.textContent = timeAgo(entry.at);
    time.title = new Date(entry.at).toLocaleString("id-ID");
    li.append(mark, main, time);
    list.append(li);
  }
}

document.getElementById("clearActivity").addEventListener("click", async () => {
  if (!await confirmRemoval("Hapus riwayat aktivitas?", "Semua catatan aktivitas browser akan dihapus. Tab yang sedang dikendalikan tidak terpengaruh.")) return;
  await chrome.storage.local.set({ browserActivity: [] });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === "local" && changes.browserActivity) || changes.browserTabs) renderActivity();
});

// Keep "x mnt lalu" fresh.
setInterval(() => {
  for (const time of document.querySelectorAll(".activity-time[data-at]")) {
    time.textContent = timeAgo(Number(time.dataset.at));
  }
}, 30_000);

// Existing installs enabled browser control before <all_urls> was
// requested; let the user grant it without toggling off and on.
document.getElementById("browserGrantButton").addEventListener("click", async () => {
  await chrome.permissions.request({ origins: ["<all_urls>"], permissions: ["webNavigation", "downloads"] }).catch(() => false);
  renderBrowserControl();
});
