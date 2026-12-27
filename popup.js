const stateEl = document.getElementById("state");
const listEl = document.getElementById("meta");
const hintEl = document.getElementById("popupHint");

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

// One-time migration from the old single-server settings.
async function migrateLegacy() {
  const { serverUrl } = await chrome.storage.local.get({ serverUrl: "" });
  if (!serverUrl) return;
  const servers = await getServers();
  if (!servers.some((s) => s.url === serverUrl)) {
    servers.push({
      id: "srv_" + crypto.getRandomValues(new Uint8Array(8)).map((b) => b.toString(16).padStart(2, "0")).join(""),
      url: serverUrl,
      label: "",
      authMethod: "oauth",
      token: "",
    });
    await chrome.storage.local.set({ servers });
  }
  await chrome.storage.local.remove(["serverUrl", "authMethod", "token"]);
}

async function render() {
  const servers = addServerAliases(await getServers());
  if (!servers.length) {
    stateEl.textContent = "Kosong";
    listEl.hidden = true;
    document.getElementById("popupEmpty").hidden = false;
    return;
  }

  const probes = servers.map(async (server) => {
    const row = document.createElement("li");
    row.className = "srv-row";
    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.textContent = (server.label || hostOf(server.url) || "?").trim().charAt(0).toUpperCase();
    const top = document.createElement("div");
    top.className = "srv-top";
    const title = document.createElement("span");
    title.className = "srv-title";
    title.textContent = server.label || hostOf(server.url);
    const alias = document.createElement("code");
    alias.className = "srv-alias";
    alias.textContent = "@" + server.alias;
    const info = document.createElement("div");
    info.className = "srv-info";
    info.textContent = "Memeriksa…";
    top.append(title, alias);
    row.append(avatar, top, info);
    listEl.append(row);

    const status = await send({ type: "toolsmith:status", serverId: server.id });
    const connected = status.ok && status.state === "connected";
    row.classList.add(connected ? "ok" : "bad");
    info.textContent = connected ? `Terhubung · ${status.toolCount} tool` : "Belum terhubung";
    return connected;
  });
  const connected = (await Promise.all(probes)).filter(Boolean).length;
  stateEl.textContent = `${connected}/${servers.length} terhubung`;
  stateEl.className = "badge" + (connected === servers.length ? " success" : connected ? " warning" : " danger");
  hintEl.textContent = connected ? "Sebut @nama-server di chat untuk memilih koneksi." : "Periksa URL atau autentikasi server di Pengaturan.";
  hintEl.hidden = false;
}

for (const id of ["options", "optionsHeader"]) {
  document.getElementById(id).addEventListener("click", () => chrome.runtime.openOptionsPage());
}
document.getElementById("addFirst").addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("options.html#add-server") });
  window.close();
});

(async () => {
  await migrateLegacy();
  await render();
})();

// ----------------------------------------------------------------
// Browser control toggle. State lives in chrome.storage.local
// ("browserControl" config, "browserControlStatus" from background).

const browserToggleEl = document.getElementById("browserToggle");
const browserStatusEl = document.getElementById("browserStatus");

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
  const stored = await chrome.storage.local.get({
    browserControl: { enabled: false },
    browserControlStatus: null,
  });
  const config = stored.browserControl || { enabled: false };
  browserToggleEl.checked = Boolean(config.enabled);
  const [label, cls] = browserStatusLabel(stored.browserControlStatus, config);
  browserStatusEl.textContent = label;
  browserStatusEl.className = "browser-status" + (cls ? " " + cls : "");
  browserStatusEl.title = (stored.browserControlStatus && stored.browserControlStatus.detail) || "";
}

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
      browserStatusEl.textContent = "Izin akses situs ditolak";
      browserStatusEl.className = "browser-status bad";
      return;
    }
  }
  const { browserControl } = await chrome.storage.local.get({ browserControl: {} });
  await chrome.storage.local.set({
    browserControl: { ...(browserControl || {}), enabled },
  });
  await renderBrowserControl();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.browserControl || changes.browserControlStatus)) {
    renderBrowserControl();
  }
});

renderBrowserControl();

// Last browser-control action, so the user sees at a glance what
// the server did most recently.
async function renderLastActivity() {
  const el = document.getElementById("lastActivity");
  const { browserActivity } = await chrome.storage.local.get({ browserActivity: [] });
  const last = Array.isArray(browserActivity) ? browserActivity[0] : null;
  el.hidden = !last;
  if (!last) return;
  const seconds = Math.round((Date.now() - last.at) / 1000);
  const when = seconds < 45 ? "baru saja" : seconds < 3600 ? `${Math.round(seconds / 60)} mnt lalu` : `${Math.round(seconds / 3600)} jam lalu`;
  const strong = document.createElement("strong");
  strong.textContent = last.label || last.method;
  el.replaceChildren("Terakhir: ", strong, ` · ${last.title || last.url || ""} · ${when}`.replace(" ·  · ", " · "));
  el.title = last.url || "";
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.browserActivity) renderLastActivity();
});
renderLastActivity();
