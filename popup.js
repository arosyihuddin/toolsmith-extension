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
    stateEl.textContent = "Belum ada server.";
    hintEl.textContent = "Tambahkan endpoint MCP dari Pengaturan.";
    hintEl.hidden = false;
    return;
  }

  const probes = servers.map(async (server) => {
    const row = document.createElement("li");
    row.className = "srv-row";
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
    row.append(top, info);
    listEl.append(row);

    const status = await send({ type: "toolsmith:status", serverId: server.id });
    const connected = status.ok && status.state === "connected";
    row.classList.add(connected ? "ok" : "bad");
    info.textContent = connected ? `Terhubung · ${status.toolCount} tool` : "Belum terhubung";
    return connected;
  });
  const connected = (await Promise.all(probes)).filter(Boolean).length;
  stateEl.textContent = `${connected} dari ${servers.length} server terhubung`;
  hintEl.textContent = connected ? "Sebut @nama-server di chat untuk memilih koneksi." : "Periksa URL atau autentikasi server di Pengaturan.";
  hintEl.hidden = false;
}

document.getElementById("options").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

(async () => {
  await migrateLegacy();
  await render();
})();
