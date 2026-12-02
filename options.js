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

function showForm(server, trigger) {
  formTrigger = trigger;
  formEl.hidden = false;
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
  urlEl.focus();
}

function hideForm() {
  formEl.hidden = true;
  (formTrigger?.isConnected ? formTrigger : addBtn).focus();
}

// ----------------------------------------------------------------
// Server list

async function renderServers() {
  const servers = addServerAliases(await getServers());
  listEl.innerHTML = "";
  listEl.hidden = servers.length === 0;
  emptyEl.hidden = servers.length > 0;
  for (const server of servers) {
    const li = document.createElement("li");
    li.className = "server-item";

    const main = document.createElement("div");
    main.className = "server-main";

    const name = document.createElement("div");
    name.className = "server-name";
    name.textContent = server.label || hostOf(server.url);
    const alias = document.createElement("code");
    alias.className = "server-alias";
    alias.textContent = "@" + server.alias;
    const sub = document.createElement("div");
    sub.className = "server-sub mono";
    sub.textContent = server.url;
    const state = document.createElement("div");
    state.className = "server-state";
    state.setAttribute("role", "status");
    state.textContent = "Memeriksa…";

    main.append(name, alias, sub, state);
    li.append(main);

    const actions = document.createElement("div");
    actions.className = "server-actions";
    const connectBtn = document.createElement("button");
    connectBtn.className = "secondary";
    connectBtn.type = "button";
    connectBtn.textContent = server.authMethod === "bearer" ? "Periksa" : "Hubungkan";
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
    const editBtn = document.createElement("button");
    editBtn.textContent = "Ubah";
    editBtn.addEventListener("click", () => showForm(server, editBtn));
    const delBtn = document.createElement("button");
    delBtn.className = "danger";
    delBtn.textContent = "Hapus";
    delBtn.addEventListener("click", async () => {
      if (!await confirmRemoval(
        "Hapus server MCP?",
        `${server.label || hostOf(server.url)} akan dihapus dari daftar server Toolsmith.`,
      )) return;
      const fresh = await getServers();
      await setServers(fresh.filter((s) => s.id !== server.id));
      if (formEl.dataset.id === server.id && !formEl.hidden) hideForm();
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
      if (connected) {
        state.textContent = `Terhubung · ${status.toolCount} tool`;
        if (server.authMethod !== "bearer") connectBtn.textContent = "Hubungkan ulang";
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
    await renderServers();
    hideForm();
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
  label.className = "field tool-picker";
  label.textContent = "Server";
  const picker = document.createElement("select");
  for (const server of servers) {
    const option = document.createElement("option");
    option.value = server.id;
    option.textContent = server.label || hostOf(server.url);
    picker.append(option);
  }
  picker.value = selectedId;
  picker.addEventListener("change", () => {
    currentServerId = picker.value;
    renderTools(true);
  });
  label.append(picker);
  toolServer.append(label);
  if (restorePickerFocus) picker.focus();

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
  const fallback = READ_ONLY_TOOLS.has(tool.name) ? "auto" : "ask";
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

const tabBtnTools = document.getElementById("tabBtnTools");
const tabBtnPerms = document.getElementById("tabBtnPerms");
const tabBtnSites = document.getElementById("tabBtnSites");
const tabBtnChats = document.getElementById("tabBtnChats");
const tabTools = document.getElementById("tabTools");
const tabPerms = document.getElementById("tabPerms");
const tabSites = document.getElementById("tabSites");
const tabChats = document.getElementById("tabChats");

function showTab(which) {
  tabTools.hidden = which !== "tools";
  tabPerms.hidden = which !== "perms";
  tabSites.hidden = which !== "sites";
  tabChats.hidden = which !== "chats";
  tabBtnTools.classList.toggle("active", which === "tools");
  tabBtnPerms.classList.toggle("active", which === "perms");
  tabBtnSites.classList.toggle("active", which === "sites");
  tabBtnChats.classList.toggle("active", which === "chats");
  for (const button of [tabBtnTools, tabBtnPerms, tabBtnSites, tabBtnChats]) {
    if (button.classList.contains("active")) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  if (which === "perms") renderTools();
  if (which === "sites") renderChatSites();
  if (which === "chats") renderArmedChats();
}

tabBtnTools.addEventListener("click", () => showTab("tools"));
tabBtnPerms.addEventListener("click", () => showTab("perms"));
tabBtnSites.addEventListener("click", () => showTab("sites"));
tabBtnChats.addEventListener("click", () => showTab("chats"));

(async () => {
  await migrateLegacy();
  await Promise.all([renderServers(), renderArmedChats()]);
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
    const openBtn = document.createElement("button");
    openBtn.className = "secondary";
    openBtn.textContent = "Buka chat";
    openBtn.addEventListener("click", () =>
      chrome.tabs.create({
        url: rec.chatUrl || (path.startsWith("/")
          ? "https://gemini.google.com" + path
          : "https://" + path),
      }),
    );
    const delBtn = document.createElement("button");
    delBtn.className = "danger";
    delBtn.textContent = "Matikan";
    delBtn.addEventListener("click", async () => {
      const fresh = await chrome.storage.local.get("armedChats");
      const map = fresh.armedChats || {};
      delete map[path];
      await chrome.storage.local.set({ armedChats: map });
      await renderArmedChats();
      tabBtnChats.focus();
    });
    actions.append(openBtn, delBtn);
    li.append(main, actions);
    armedListEl.appendChild(li);
  }
}
