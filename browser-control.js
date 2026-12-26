// Toolsmith extension - browser control (opt-in, default off).
//
// Loaded from background.js via importScripts, so it shares that
// scope's helpers: getServers, getServer, bearerFor, originOf.
//
// When enabled from the popup/options page, the extension keeps a
// WebSocket to <server origin>/browser/ws and executes browser
// commands (tabs, navigate, snapshot, click, type, press_key,
// screenshot, wait) sent by the Toolsmith MCP server. The toggle,
// chosen server and client id live in chrome.storage.local under
// "browserControl"; the live connection state is published under
// "browserControlStatus" for the popup/options UI. Nothing here
// runs until the user turns it on.

const BROWSER_CONTROL_KEY = "browserControl";
const BROWSER_STATUS_KEY = "browserControlStatus";
const BROWSER_PING_MS = 20_000;
const BROWSER_PONG_TIMEOUT_MS = 55_000;
const BROWSER_AUTH_TIMEOUT_MS = 15_000;
const BROWSER_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const BROWSER_NAV_TIMEOUT_MS = 30_000;
const BROWSER_WAIT_CAP_MS = 30_000;

let bcSocket = null;
let bcSocketSignature = "";
let bcState = "off"; // off | connecting | connected | auth_error | error
let bcBackoffIndex = 0;
let bcPingTimer = null;
let bcAuthTimer = null;
let bcReconnectTimer = null;
let bcLastPongAt = 0;
let bcAuthFailedSignature = "";
let bcAuthRefreshTried = ""; // signature that already got one token refresh
let bcEvaluating = false;
let bcEvaluateAgain = false;

// ----------------------------------------------------------------
// Config + status

async function bcLoadConfig() {
  const stored = await chrome.storage.local.get({ [BROWSER_CONTROL_KEY]: null });
  const raw = stored[BROWSER_CONTROL_KEY] || {};
  return {
    enabled: Boolean(raw.enabled),
    serverId: raw.serverId || null,
    clientId: raw.clientId || null,
    groupTabs: raw.groupTabs !== false, // default on
  };
}

async function bcSaveConfig(patch) {
  // Merge into the raw record so settings this file does not know
  // about survive (the options page writes some of its own).
  const stored = await chrome.storage.local.get({ [BROWSER_CONTROL_KEY]: null });
  const next = { ...(stored[BROWSER_CONTROL_KEY] || {}), ...patch };
  await chrome.storage.local.set({ [BROWSER_CONTROL_KEY]: next });
  return next;
}

async function bcEnsureClientId(config) {
  if (config.clientId) return config;
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const clientId =
    "browser_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return bcSaveConfig({ clientId });
}

// The server picked in options, falling back to the first
// configured server (same fallback as the tool-permissions picker).
async function bcResolveServer(config) {
  if (config.serverId) {
    const picked = await getServer(config.serverId);
    if (picked) return picked;
  }
  const servers = await getServers();
  return servers[0] || null;
}

function bcSetStatus(state, detail, serverId) {
  bcState = state;
  const status = {
    state,
    detail: detail || "",
    serverId: serverId || null,
    updatedAt: Date.now(),
  };
  // Fire and forget: the UI reads this from storage.
  chrome.storage.local.set({ [BROWSER_STATUS_KEY]: status }).catch(() => {});
}

function bcWsUrl(server) {
  const origin = originOf(server && server.url);
  if (!origin) return null;
  return origin.replace(/^http/, "ws") + "/browser/ws";
}

function bcSignature(config, server) {
  return [config.enabled ? "1" : "0", server ? server.id : "", server ? server.url : ""].join("|");
}

function bcClientLabel() {
  const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua)
          ? "Chrome"
          : "Browser";
  const os = /Windows/.test(ua)
    ? "Windows"
    : /Android/.test(ua)
      ? "Android"
      : /CrOS/.test(ua)
        ? "ChromeOS"
        : /Mac OS|Macintosh/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  return os ? `${browser} di ${os}` : browser;
}

function bcVersion() {
  try {
    return chrome.runtime.getManifest().version || "0.4.1";
  } catch {
    return "0.4.1";
  }
}

// ----------------------------------------------------------------
// WebSocket client

function bcClearTimers() {
  if (bcPingTimer) clearInterval(bcPingTimer);
  if (bcAuthTimer) clearTimeout(bcAuthTimer);
  bcPingTimer = null;
  bcAuthTimer = null;
}

function bcCloseSocket() {
  bcClearTimers();
  const socket = bcSocket;
  bcSocket = null;
  bcSocketSignature = "";
  if (socket) {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }
}

function bcScheduleReconnect() {
  if (bcReconnectTimer) return;
  const delay = BROWSER_BACKOFF_MS[Math.min(bcBackoffIndex, BROWSER_BACKOFF_MS.length - 1)];
  bcBackoffIndex += 1;
  bcReconnectTimer = setTimeout(() => {
    bcReconnectTimer = null;
    bcEvaluate();
  }, delay);
}

function bcSend(socket, message) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
    return true;
  }
  return false;
}

function bcStartKeepalive(socket, server) {
  bcClearTimers();
  bcLastPongAt = Date.now();
  bcPingTimer = setInterval(() => {
    if (bcSocket !== socket) return;
    if (Date.now() - bcLastPongAt > BROWSER_PONG_TIMEOUT_MS) {
      // Half-open connection: force a reconnect through onclose.
      try {
        socket.close();
      } catch {
        bcHandleDrop(socket, server);
      }
      return;
    }
    bcSend(socket, { type: "ping" });
  }, BROWSER_PING_MS);
}

function bcHandleDrop(socket, server) {
  if (bcSocket !== socket) return;
  bcClearTimers();
  bcSocket = null;
  bcSocketSignature = "";
  if (bcState === "auth_error") return; // Never reconnect after auth_error.
  bcSetStatus("connecting", "Koneksi terputus, mencoba lagi…", server && server.id);
  bcScheduleReconnect();
}

async function bcConnect(config, server) {
  const url = bcWsUrl(server);
  if (!url) {
    bcSetStatus("error", "URL server tidak valid.", server.id);
    return;
  }
  const signature = bcSignature(config, server);
  if (bcSocket && bcSocketSignature === signature &&
      (bcSocket.readyState === WebSocket.OPEN || bcSocket.readyState === WebSocket.CONNECTING)) {
    return;
  }
  bcCloseSocket();
  if (bcReconnectTimer) {
    clearTimeout(bcReconnectTimer);
    bcReconnectTimer = null;
  }
  bcSetStatus("connecting", "", server.id);

  const socket = new WebSocket(url);
  bcSocket = socket;
  bcSocketSignature = signature;

  bcAuthTimer = setTimeout(() => {
    if (bcSocket === socket && bcState !== "connected") {
      try {
        socket.close();
      } catch {
        bcHandleDrop(socket, server);
      }
    }
  }, BROWSER_AUTH_TIMEOUT_MS);

  socket.onopen = async () => {
    try {
      // bearerFor refreshes an expiring OAuth token silently; read
      // the record back afterwards so a refreshed token is used.
      let token = await bearerFor(server);
      const fresh = await getServer(server.id);
      if (fresh) {
        token = fresh.authMethod === "bearer"
          ? fresh.token || token
          : (fresh.oauth && fresh.oauth.accessToken) || token;
      }
      if (bcSocket !== socket) return;
      bcSend(socket, {
        type: "auth",
        token: token || "",
        clientId: config.clientId,
        label: bcClientLabel(),
        version: bcVersion(),
      });
    } catch (err) {
      bcSetStatus("error", `Gagal autentikasi: ${String((err && err.message) || err)}`, server.id);
      try {
        socket.close();
      } catch {
        bcHandleDrop(socket, server);
      }
    }
  };

  socket.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.type === "auth_ok") {
      bcBackoffIndex = 0;
      bcAuthRefreshTried = "";
      if (bcAuthTimer) clearTimeout(bcAuthTimer);
      bcAuthTimer = null;
      bcSetStatus("connected", "", server.id);
      bcStartKeepalive(socket, server);
    } else if (message.type === "auth_error") {
      // An expired OAuth access token is the usual cause: refresh
      // once and reconnect before giving up.
      if (server.authMethod !== "bearer" && bcAuthRefreshTried !== signature &&
          typeof refreshServerToken === "function") {
        bcAuthRefreshTried = signature;
        bcCloseSocket();
        bcSetStatus("connecting", "Memperbarui login…", server.id);
        refreshServerToken(server.id).then(
          () => bcScheduleReconnect(),
          (err) => {
            bcAuthFailedSignature = signature;
            const reason = message.error || message.message || "Server menolak autentikasi kontrol browser.";
            bcSetStatus("auth_error", `${reason}. ${String((err && err.message) || err)}`, server.id);
          },
        );
        return;
      }
      // Stop for good (until the user toggles or changes server):
      // retrying with the same credentials cannot succeed.
      bcAuthFailedSignature = signature;
      bcSetStatus(
        "auth_error",
        message.error || message.message || "Server menolak autentikasi kontrol browser.",
        server.id,
      );
      bcCloseSocket();
    } else if (message.type === "pong") {
      bcLastPongAt = Date.now();
    } else if (message.type === "ping") {
      bcSend(socket, { type: "pong" });
    } else if (message.type === "command") {
      bcRunCommand(socket, message);
    }
  };

  socket.onclose = () => bcHandleDrop(socket, server);
  socket.onerror = () => {
    // onclose follows and drives the reconnect.
  };
}

async function bcEvaluate() {
  if (bcEvaluating) {
    bcEvaluateAgain = true;
    return;
  }
  bcEvaluating = true;
  try {
    let config = await bcLoadConfig();
    if (!config.enabled) {
      bcAuthFailedSignature = "";
      bcBackoffIndex = 0;
      if (bcReconnectTimer) {
        clearTimeout(bcReconnectTimer);
        bcReconnectTimer = null;
      }
      bcCloseSocket();
      bcSetStatus("off", "", config.serverId);
      return;
    }
    config = await bcEnsureClientId(config);
    const server = await bcResolveServer(config);
    if (!server) {
      bcCloseSocket();
      bcSetStatus("error", "Belum ada server MCP. Tambahkan server di Pengaturan.", null);
      return;
    }
    const signature = bcSignature(config, server);
    if (signature === bcAuthFailedSignature) {
      bcSetStatus("auth_error", "Server menolak autentikasi kontrol browser.", server.id);
      return;
    }
    await bcConnect(config, server);
  } catch (err) {
    bcSetStatus("error", String((err && err.message) || err), null);
    bcScheduleReconnect();
  } finally {
    bcEvaluating = false;
    if (bcEvaluateAgain) {
      bcEvaluateAgain = false;
      bcEvaluate();
    }
  }
}

async function bcRunCommand(socket, message) {
  const { id, method } = message;
  const params = message.params || {};
  const caller = bcSanitizeCaller(message.caller);
  if (caller) bcCaller = caller;
  bcBeginWork();
  try {
    const result = await bcExecute(method, params);
    bcSend(socket, { type: "result", id, ok: true, result });
    bcRecord(method, params, result, null);
  } catch (err) {
    const error = String((err && err.message) || err);
    bcSend(socket, { type: "result", id, ok: false, error });
    bcRecord(method, params, null, error);
  } finally {
    bcEndWork();
  }
}

async function bcRecord(method, params, result, error) {
  if (!BC_METHOD_LABELS[method]) return; // tabs.list, wait, unknown
  const tabId = (result && result.tabId) ?? params.tabId ?? null;
  let title = (result && result.title) || "";
  let url = (result && result.url) || "";
  if (tabId !== null && (!title || !url)) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    title = title || (tab && tab.title) || "";
    url = url || (tab && tab.url) || "";
  }
  const record = tabId !== null ? await bcTabRecord(tabId).catch(() => null) : null;
  await bcLogActivity({
    method,
    label: BC_METHOD_LABELS[method],
    detail: bcActivityDetail(method, params),
    tabId,
    title,
    url,
    created: Boolean(record && record.created),
    client: (record && record.client && record.client.name) || bcCallerLabel(bcCaller),
    server: (record && record.server) || (await bcServerLabel()),
    ok: !error,
    error: error || "",
  });
}

// Re-establish on service-worker wake and whenever the toggle,
// chosen server or server list changes in storage.
if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.servers && bcAuthFailedSignature) {
      // Credentials may have been fixed (e.g. OAuth re-login).
      bcAuthFailedSignature = "";
    }
    if (changes[BROWSER_CONTROL_KEY] || changes.servers) bcEvaluate();
  });
}
if (chrome.runtime && chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => bcEvaluate());
}
if (chrome.runtime && chrome.runtime.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => bcEvaluate());
}

// ----------------------------------------------------------------
// Command executor (chrome.tabs + chrome.scripting)

function bcSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bcAssertNavigable(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`URL tidak valid: ${url}`);
  }
  if (!["http:", "https:", "about:"].includes(parsed.protocol)) {
    throw new Error(
      `Skema URL tidak diizinkan: ${parsed.protocol} Hanya http, https, dan about yang boleh dibuka.`,
    );
  }
  return parsed.href;
}

async function bcResolveTab(tabId) {
  if (tabId !== undefined && tabId !== null) {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} tidak ditemukan.`);
    return tab;
  }
  const active = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active && active[0]) return active[0];
  const anyActive = await chrome.tabs.query({ active: true });
  if (anyActive && anyActive[0]) return anyActive[0];
  throw new Error("Tidak ada tab aktif. Buka tab dulu dengan tabs.new.");
}

function bcTabInfo(tab) {
  return {
    tabId: tab.id,
    url: tab.url || "",
    title: tab.title || "",
    active: Boolean(tab.active),
  };
}

// tabs.list extras so the server knows which tabs are its own and
// which ones the user has taken over.
async function bcTabInfoWithOwner(tab) {
  const info = bcTabInfo(tab);
  const record = await bcTabRecord(tab.id).catch(() => null);
  if (record) {
    info.controlledBy = record.state === "user" ? "user" : "toolsmith";
    if (record.created) info.openedByToolsmith = true;
  }
  return info;
}

// Resolves true when the tab finished loading, false on timeout
// (or when the tab went away).
function bcWaitForLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (chrome.tabs.onUpdated) chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(value);
    };
    const onUpdated = (updatedId, changeInfo) => {
      if (updatedId === tabId && changeInfo.status === "complete") finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (chrome.tabs.onUpdated) chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then(
      (tab) => {
        if (!tab) finish(false);
        else if (tab.status === "complete") finish(true);
      },
      () => finish(false),
    );
  });
}

async function bcRunAgent(tabId, action, payload) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId },
      func: toolsmithPageAgent,
      args: [action, payload || {}],
    });
  } catch (err) {
    throw new Error(
      `Tidak bisa mengakses halaman di tab ${tabId} (${String((err && err.message) || err)}). ` +
        "Halaman internal browser (chrome:// dan sejenisnya) tidak bisa dikendalikan.",
    );
  }
  const result = results && results[0] && results[0].result;
  if (!result) throw new Error("Halaman tidak mengembalikan hasil. Coba snapshot lagi.");
  if (result.ok === false) throw new Error(result.error || "Aksi di halaman gagal.");
  return result;
}

// One step back/forward in the tab's history.
//
// chrome.tabs.goBack/goForward follow Chrome's back-button rules, which
// skip entries the user never interacted with - every page the agent
// opened or clicked to - so in an agent tab they jump far back or fail.
// history.back()/forward() inside the page moves exactly one entry, so
// that comes first; the tabs API is the fallback for pages scripts cannot
// run in (chrome:// and similar).
async function bcHistoryStep(tab, method) {
  const before = await chrome.tabs.get(tab.id).catch(() => tab);
  const beforeUrl = (before && before.url) || "";
  let ranInPage = false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (direction) => {
        if (direction === "back") history.back();
        else history.forward();
      },
      args: [method],
    });
    ranInPage = true;
  } catch {
    ranInPage = false;
  }
  if (ranInPage) {
    // history.back() is asynchronous and silent when there is nowhere to
    // go, so watch the tab: a new URL or a load means it moved.
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      await bcSleep(100);
      const now = await chrome.tabs.get(tab.id).catch(() => null);
      if (!now) break;
      if ((now.url || "") !== beforeUrl || now.status === "loading") return;
    }
    throw new Error(method === "back"
      ? "Tidak ada halaman sebelumnya di riwayat tab ini."
      : "Tidak ada halaman berikutnya di riwayat tab ini.");
  }
  try {
    if (method === "back") await chrome.tabs.goBack(tab.id);
    else await chrome.tabs.goForward(tab.id);
  } catch (err) {
    const reason = String((err && err.message) || err);
    throw new Error(/history|next page|previous page/i.test(reason)
      ? (method === "back" ? "Tidak ada halaman sebelumnya di riwayat tab ini." : "Tidak ada halaman berikutnya di riwayat tab ini.")
      : `Gagal ${method === "back" ? "kembali" : "maju"}: ${reason}`);
  }
}

async function bcSnapshotOf(tab) {
  const result = await bcRunAgent(tab.id, "snapshot", {});
  const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
  return {
    tabId: tab.id,
    url: (fresh && fresh.url) || result.url || "",
    title: (fresh && fresh.title) || result.title || "",
    snapshot: result.snapshot || "",
  };
}

// After click/type the page may navigate; wait briefly, then hand
// back a fresh snapshot. An inaccessible landing page yields an
// empty snapshot plus snapshotError instead of failing the action.
async function bcSnapshotAfterAction(tab) {
  await bcSleep(250);
  await bcWaitForLoad(tab.id, 10_000);
  try {
    return await bcSnapshotOf(tab);
  } catch (err) {
    const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
    return {
      tabId: tab.id,
      url: (fresh && fresh.url) || "",
      title: (fresh && fresh.title) || "",
      snapshot: "",
      snapshotError: String((err && err.message) || err),
    };
  }
}

async function bcExecute(method, params) {
  switch (method) {
    case "tabs.list": {
      const tabs = await chrome.tabs.query({});
      return Promise.all((tabs || []).map(bcTabInfoWithOwner));
    }
    case "tabs.new": {
      const url = params.url ? bcAssertNavigable(params.url) : "about:blank";
      const tab = await chrome.tabs.create({ url, active: true });
      const groupId = await bcGroupTab(tab);
      if (params.url) await bcWaitForLoad(tab.id, BROWSER_NAV_TIMEOUT_MS);
      const fresh = (await chrome.tabs.get(tab.id).catch(() => tab)) || tab;
      await bcAttachTab(fresh, { created: true, groupId });
      return bcTabInfo(fresh);
    }
    case "tabs.close": {
      const tab = await bcResolveTab(params.tabId);
      await bcAssertToolsmithMayAct(method, tab);
      await chrome.tabs.remove(tab.id);
      const tabs = await bcLoadTabs();
      if (tabs.delete(tab.id)) await bcSaveTabs();
      return { tabId: tab.id, closed: true };
    }
    case "tabs.select": {
      const tab = await bcResolveTab(params.tabId);
      await bcAttachTab(tab);
      await chrome.tabs.update(tab.id, { active: true });
      if (tab.windowId !== undefined && chrome.windows) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
      return { ...bcTabInfo(fresh || tab), active: true };
    }
    case "navigate": {
      if (!params.url) throw new Error("navigate membutuhkan url.");
      const url = bcAssertNavigable(params.url);
      const tab = await bcResolveTab(params.tabId);
      await bcAssertToolsmithMayAct(method, tab);
      await bcAttachTab(tab);
      await chrome.tabs.update(tab.id, { url });
      const loaded = await bcWaitForLoad(tab.id, BROWSER_NAV_TIMEOUT_MS);
      const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
      const result = {
        tabId: tab.id,
        url: (fresh && fresh.url) || url,
        title: (fresh && fresh.title) || "",
      };
      if (!loaded) result.timedOut = true;
      return result;
    }
    case "snapshot": {
      const tab = await bcResolveTab(params.tabId);
      await bcAttachTab(tab);
      return bcSnapshotOf(tab);
    }
    case "click": {
      if (!params.ref) throw new Error("click membutuhkan ref dari snapshot.");
      const tab = await bcResolveTab(params.tabId);
      await bcAssertToolsmithMayAct(method, tab);
      await bcAttachTab(tab);
      await bcOverlay(tab.id, "point", { ref: params.ref });
      await bcOverlay(tab.id, "click-fx");
      const clicked = await bcRunAgent(tab.id, "click", { ref: params.ref });
      const after = await bcSnapshotAfterAction(tab);
      return clicked.hint ? { ...after, hint: clicked.hint } : after;
    }
    case "type": {
      if (!params.ref) throw new Error("type membutuhkan ref dari snapshot.");
      const tab = await bcResolveTab(params.tabId);
      await bcAssertToolsmithMayAct(method, tab);
      await bcAttachTab(tab);
      await bcOverlay(tab.id, "point", { ref: params.ref });
      await bcOverlay(tab.id, "click-fx");
      const typed = await bcRunAgent(tab.id, "type", {
        ref: params.ref,
        text: params.text === undefined || params.text === null ? "" : String(params.text),
        submit: Boolean(params.submit),
      });
      const after = await bcSnapshotAfterAction(tab);
      return params.submit
        ? { ...after, submitted: Boolean(typed.submitted), submitVia: typed.submitVia || "none", submitButton: typed.submitButton || "" }
        : after;
    }
    case "press_key": {
      if (!params.key) throw new Error("press_key membutuhkan key.");
      const tab = await bcResolveTab(params.tabId);
      await bcAssertToolsmithMayAct(method, tab);
      await bcAttachTab(tab);
      await bcRunAgent(tab.id, "press", { key: String(params.key) });
      await bcSleep(100);
      const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
      return {
        key: String(params.key),
        tabId: tab.id,
        url: (fresh && fresh.url) || "",
        title: (fresh && fresh.title) || "",
      };
    }
    case "screenshot": {
      const tab = await bcResolveTab(params.tabId);
      if (!tab.active) {
        await chrome.tabs.update(tab.id, { active: true });
        if (tab.windowId !== undefined && chrome.windows) {
          await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        }
        await bcSleep(150);
      }
      // The frame and cursor are for the user, not for the model.
      await bcAttachTab(tab);
      await bcOverlay(tab.id, "hide-temp");
      let dataUrl;
      try {
        dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" }).catch((err) => {
          if (/all_urls|activeTab|permission/i.test(String(err && err.message))) {
            throw new Error(
              "Izin screenshot belum diberikan ke Toolsmith extension. Buka Pengaturan Toolsmith → " +
                "Kontrol browser lalu klik \"Berikan izin\".",
            );
          }
          throw err;
        });
      } finally {
        await bcOverlay(tab.id, "restore");
      }
      const data = String(dataUrl || "").replace(/^data:image\/png;base64,/, "");
      if (!data) throw new Error("Screenshot gagal: tidak ada data gambar.");
      return { data, mimeType: "image/png" };
    }
    case "back":
    case "forward":
    case "reload": {
      const tab = await bcResolveTab(params.tabId);
      await bcAssertToolsmithMayAct(method, tab);
      await bcAttachTab(tab);
      if (method === "reload") await chrome.tabs.reload(tab.id);
      else await bcHistoryStep(tab, method);
      await bcSleep(150);
      const loaded = await bcWaitForLoad(tab.id, BROWSER_NAV_TIMEOUT_MS);
      const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
      const out = { tabId: tab.id, url: (fresh && fresh.url) || "", title: (fresh && fresh.title) || "" };
      if (!loaded) out.timedOut = true;
      return out;
    }
    case "scroll": {
      const tab = await bcResolveTab(params.tabId);
      await bcAssertToolsmithMayAct(method, tab);
      await bcAttachTab(tab);
      if (params.ref) await bcOverlay(tab.id, "point", { ref: params.ref });
      const result = await bcRunAgent(tab.id, "scroll", {
        ref: params.ref, direction: params.direction, amount: params.amount, to: params.to,
      });
      const after = await bcSnapshotAfterAction(tab);
      return { ...after, scroll: result.scroll };
    }
    case "select_option": {
      if (!params.ref) throw new Error("select_option membutuhkan ref dari snapshot.");
      const values = Array.isArray(params.values) ? params.values.map(String) : [];
      if (!values.length) throw new Error("select_option membutuhkan values.");
      const tab = await bcResolveTab(params.tabId);
      await bcAssertToolsmithMayAct(method, tab);
      await bcAttachTab(tab);
      await bcOverlay(tab.id, "point", { ref: params.ref });
      await bcOverlay(tab.id, "click-fx");
      const result = await bcRunAgent(tab.id, "select", { ref: params.ref, values });
      const after = await bcSnapshotAfterAction(tab);
      return { ...after, selected: result.selected };
    }
    case "wait_for": {
      if (!params.text && !params.textGone && !params.selector) {
        throw new Error("wait_for membutuhkan text, textGone, atau selector.");
      }
      const tab = await bcResolveTab(params.tabId);
      await bcAttachTab(tab);
      const timeoutMs = Math.max(100, Math.min(Number(params.timeoutMs) || 10_000, BROWSER_WAIT_CAP_MS));
      const condition = { text: params.text, textGone: params.textGone, selector: params.selector };
      const started = Date.now();
      for (;;) {
        let met = false;
        try {
          met = (await bcRunAgent(tab.id, "wait-check", condition)).met;
        } catch (err) {
          // Mid-navigation the page is briefly unreachable; a bad
          // selector is a real error.
          if (/Selector CSS tidak valid/.test(String(err && err.message))) throw err;
        }
        const waitedMs = Date.now() - started;
        if (met) return { tabId: tab.id, met: true, waitedMs };
        if (waitedMs >= timeoutMs) return { tabId: tab.id, met: false, timedOut: true, waitedMs };
        await bcSleep(250);
      }
    }
    case "fill_credential": {
      const secret = params.secret || {};
      const domains = Array.isArray(params.domains) ? params.domains.map((d) => String(d).toLowerCase()) : [];
      if (!params.ref || typeof secret.password !== "string" || !domains.length) {
        throw new Error("fill_credential membutuhkan ref, akun, dan domain yang diizinkan.");
      }
      if (params.usernameRef && typeof secret.username !== "string") {
        throw new Error("Akun ini tidak punya username tersimpan.");
      }
      const tab = await bcResolveTab(params.tabId);
      await bcAssertToolsmithMayAct(method, tab);
      const current = (await chrome.tabs.get(tab.id).catch(() => tab)) || tab;
      let url;
      try {
        url = new URL(current.url || "");
      } catch {
        throw new Error("Alamat tab tidak bisa dibaca, jadi akun tidak diisi.");
      }
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      const local = host === "localhost" || /^127\./.test(host);
      if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
        throw new Error(`Akun hanya diisi di halaman HTTPS. Tab ini memakai ${url.protocol.replace(":", "")}.`);
      }
      if (!domains.some((d) => host === d || host.endsWith("." + d))) {
        throw new Error(
          `Akun "${params.credential}" hanya boleh dipakai di ${domains.join(", ")}. Tab ini ada di ${url.hostname}, jadi tidak diisi.`,
        );
      }
      await bcAttachTab(tab);
      if (params.usernameRef) await bcOverlay(tab.id, "point", { ref: params.usernameRef });
      await bcOverlay(tab.id, "point", { ref: params.ref });
      await bcOverlay(tab.id, "click-fx");
      const result = await bcRunAgent(tab.id, "fill-credential", {
        ref: params.ref,
        usernameRef: params.usernameRef,
        username: secret.username,
        password: secret.password,
        submit: Boolean(params.submit),
        mask: Boolean(params.maskUsername),
        domains,
      });
      const after = await bcSnapshotAfterAction(tab);
      return {
        ...after,
        credential: params.credential,
        filled: result.filled,
        submitted: Boolean(result.submitted),
        ...(params.submit ? { submitVia: result.submitVia || "none", submitButton: result.submitButton || "" } : {}),
      };
    }
    case "get_text": {
      const tab = await bcResolveTab(params.tabId);
      await bcAttachTab(tab);
      const result = await bcRunAgent(tab.id, "get-text", { ref: params.ref, maxChars: params.maxChars });
      return { tabId: tab.id, url: result.url, title: result.title, text: result.text, truncated: result.truncated };
    }
    case "wait": {
      const ms = Math.max(0, Math.min(Number(params.ms) || 0, BROWSER_WAIT_CAP_MS));
      await bcSleep(ms);
      return { ms };
    }
    default:
      throw new Error(`Metode tidak dikenal: ${method}`);
  }
}

// ----------------------------------------------------------------
// Page agent. Serialized by chrome.scripting.executeScript into
// the tab, so it must be fully self-contained: no references to
// anything outside this function. Actions: snapshot | click |
// type | press. Always returns { ok: true, ... } or
// { ok: false, error } so error messages survive serialization.

function toolsmithPageAgent(action, payload) {
  var MAX_LINES = 700;
  var MAX_CHARS = 24000;

  function collapse(text) {
    return String(text === null || text === undefined ? "" : text)
      .replace(/\s+/g, " ")
      .trim();
  }
  function cap(text, max) {
    text = collapse(text);
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
  }
  function tagOf(el) {
    return (el.tagName || "").toLowerCase();
  }
  function attr(el, name) {
    return el.getAttribute ? el.getAttribute(name) : null;
  }
  function hasAttr(el, name) {
    return el.hasAttribute ? el.hasAttribute(name) : attr(el, name) !== null;
  }

  function isHidden(el) {
    if (el.hidden) return true;
    if (attr(el, "aria-hidden") === "true") return true;
    if (tagOf(el) === "input" && (attr(el, "type") || "").toLowerCase() === "hidden") return true;
    var style = null;
    try {
      style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    } catch (e) {
      style = null;
    }
    if (style && (style.display === "none" || style.visibility === "hidden")) return true;
    return false;
  }

  function inputType(el) {
    return (attr(el, "type") || "text").toLowerCase();
  }

  function roleOf(el) {
    var explicit = attr(el, "role");
    if (explicit) return explicit.split(/\s+/)[0].toLowerCase();
    var tag = tagOf(el);
    if (tag === "a") return hasAttr(el, "href") ? "link" : null;
    if (tag === "button") return "button";
    if (tag === "select") return (el.multiple || Number(attr(el, "size") || 0) > 1) ? "listbox" : "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      var type = inputType(el);
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "submit" || type === "button" || type === "reset" || type === "image") return "button";
      if (type === "search") return "searchbox";
      if (type === "number") return "spinbutton";
      if (type === "range") return "slider";
      if (type === "hidden") return null;
      return "textbox";
    }
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "nav") return "navigation";
    if (tag === "main") return "main";
    if (tag === "header") return "banner";
    if (tag === "footer") return "contentinfo";
    if (tag === "aside") return "complementary";
    if (tag === "form") return "form";
    if (tag === "img") return "img";
    if (tag === "ul" || tag === "ol") return "list";
    if (tag === "li") return "listitem";
    if (tag === "table") return "table";
    if (tag === "summary") return "button";
    if (el.isContentEditable) return "textbox";
    return null;
  }

  var INTERACTIVE_ROLES = {
    button: 1, link: 1, checkbox: 1, radio: 1, textbox: 1,
    searchbox: 1, combobox: 1, listbox: 1, spinbutton: 1, slider: 1,
    switch: 1, tab: 1, menuitem: 1, option: 1,
  };

  function isInteractive(el, role) {
    if (role && INTERACTIVE_ROLES[role]) return true;
    if (el.isContentEditable) return true;
    var tabindex = attr(el, "tabindex");
    if (tabindex !== null && Number(tabindex) >= 0 && role) return true;
    return false;
  }

  // Label lookup built once per snapshot: id -> label text.
  var labelsByFor = {};
  // Label text without the text of form controls inside it, so
  // <label>Kota <select>…</select></label> is named "Kota", not
  // "Kota JakartaBandung".
  function labelText(label) {
    if (!label.childNodes) return collapse(label.textContent);
    var parts = [];
    (function walk(node) {
      for (var i = 0; i < node.childNodes.length; i++) {
        var child = node.childNodes[i];
        if (child.nodeType === 3) parts.push(child.nodeValue);
        else if (child.nodeType === 1) {
          var tag = tagOf(child);
          if (tag === "select" || tag === "textarea" || tag === "input" || tag === "option" ||
              tag === "datalist" || tag === "button") continue;
          if (child.childNodes) walk(child);
          else parts.push(child.textContent || "");
        }
      }
    })(label);
    return collapse(parts.join(" ")) || collapse(label.textContent);
  }

  function collectLabels() {
    labelsByFor = {};
    var labels = document.querySelectorAll ? document.querySelectorAll("label") : [];
    for (var i = 0; i < labels.length; i++) {
      var forId = attr(labels[i], "for");
      if (forId) labelsByFor[forId] = labelText(labels[i]);
    }
  }

  function nameOf(el, role) {
    var ariaLabel = attr(el, "aria-label");
    if (ariaLabel) return cap(ariaLabel, 120);
    var labelledBy = attr(el, "aria-labelledby");
    if (labelledBy) {
      var parts = [];
      labelledBy.split(/\s+/).forEach(function (id) {
        var target = document.getElementById ? document.getElementById(id) : null;
        if (target) parts.push(collapse(target.textContent));
      });
      if (parts.join(" ").trim()) return cap(parts.join(" "), 120);
    }
    var id = attr(el, "id");
    if (id && labelsByFor[id]) return cap(labelsByFor[id], 120);
    if (el.closest) {
      var wrapping = el.closest("label");
      if (wrapping) {
        var wrapText = labelText(wrapping);
        if (wrapText) return cap(wrapText, 120);
      }
    }
    var tag = tagOf(el);
    if (tag === "img") return cap(attr(el, "alt") || "", 120);
    if (tag === "input" && role === "button") return cap(el.value || attr(el, "value") || "", 120);
    if (role === "button" || role === "link" || role === "heading" || role === "tab" ||
        role === "menuitem" || role === "option") {
      var text = cap(el.textContent, 120);
      if (text) return text;
    }
    var placeholder = attr(el, "placeholder");
    if (placeholder) return cap(placeholder, 120);
    var title = attr(el, "title");
    if (title) return cap(title, 120);
    if (tag === "input" || tag === "select" || tag === "textarea") {
      // Unlinked labels: "Dropdown:<br><select>" - use the text right
      // before the control, else its name attribute.
      // Checkboxes and radios are labelled after the box ("[x] Item"),
      // other fields before it ("Name: [____]").
      var choice = tag === "input" && (inputType(el) === "checkbox" || inputType(el) === "radio");
      var near = choice ? siblingLabel(el, "nextSibling") : siblingLabel(el, "previousSibling");
      if (near) return cap(near, 80);
      var fieldName = String(attr(el, "name") || "").replace(/\[\]$/, "");
      if (fieldName) return cap(fieldName, 80);
    }
    return "";
  }

  function siblingLabel(el, direction) {
    var node = el[direction];
    for (var steps = 0; node && steps < 4; steps++, node = node[direction]) {
      if (node.nodeType === 3) {
        var text = collapse(node.textContent);
        if (text) return text.length <= 80 ? text.replace(/:$/, "") : "";
        continue;
      }
      var t = tagOf(node);
      if (t === "br") continue;
      if ((t === "label" || t === "span" || t === "b" || t === "strong") &&
          !(node.querySelector && node.querySelector("input,select,textarea,button"))) {
        var inner = collapse(node.textContent);
        return inner && inner.length <= 80 ? inner.replace(/:$/, "") : "";
      }
      return "";
    }
    return "";
  }

  function statesOf(el, role) {
    var states = [];
    if ((role === "checkbox" || role === "radio" || role === "switch") &&
        (el.checked || attr(el, "aria-checked") === "true")) {
      states.push("[checked]");
    }
    if (el.disabled || attr(el, "aria-disabled") === "true") states.push("[disabled]");
    if (el.readOnly || attr(el, "aria-readonly") === "true") states.push("[readonly]");
    var expanded = attr(el, "aria-expanded");
    if (expanded !== null) states.push("[expanded=" + expanded + "]");
    var pressed = attr(el, "aria-pressed");
    if (pressed !== null) states.push("[pressed=" + pressed + "]");
    if (attr(el, "aria-selected") === "true") states.push("[selected]");
    return states;
  }

  // ----------------------------------------------------------------
  // Snapshot: compact aria-style tree with [ref=eN] on interactive
  // elements. Refs live on the page (window.__toolsmithRefs) and
  // are replaced by every snapshot.

  function snapshot() {
    collectLabels();
    var refs = {};
    var nextRef = 1;
    var lines = [];
    var truncated = false;

    function push(line) {
      if (lines.length >= MAX_LINES) {
        truncated = true;
        return false;
      }
      lines.push(line);
      return true;
    }
    function refFor(el) {
      var ref = "e" + nextRef++;
      refs[ref] = el;
      return ref;
    }
    function indent(depth) {
      var out = "";
      for (var i = 0; i < Math.min(depth, 10); i++) out += "  ";
      return out;
    }
    function quoted(name) {
      return name ? ' "' + name.replace(/"/g, "'") + '"' : "";
    }

    function directText(el) {
      var parts = [];
      var nodes = el.childNodes || [];
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].nodeType === 3) parts.push(nodes[i].textContent || "");
      }
      return collapse(parts.join(" "));
    }

    function hasInteractiveDescendant(el) {
      var children = el.children || [];
      for (var i = 0; i < children.length; i++) {
        var child = children[i];
        if (isHidden(child)) continue;
        if (isInteractive(child, roleOf(child))) return true;
        if (hasInteractiveDescendant(child)) return true;
      }
      return false;
    }

    var TEXT_TAGS = {
      p: "paragraph", li: "listitem", td: "cell", th: "columnheader",
      dt: "term", dd: "definition", blockquote: "blockquote",
      figcaption: "figure", caption: "caption", legend: "group",
    };
    var SKIP_TAGS = {
      script: 1, style: 1, noscript: 1, template: 1, svg: 1,
      head: 1, title: 1, meta: 1, link: 1, br: 1, hr: 1,
    };

    function visit(el, depth) {
      if (truncated || !el || el.nodeType !== 1) return;
      var tag = tagOf(el);
      if (SKIP_TAGS[tag] || isHidden(el)) return;
      var role = roleOf(el);
      var pad = indent(depth);

      if (tag === "iframe") {
        push(pad + "- iframe" + (attr(el, "src") ? ": " + cap(attr(el, "src"), 160) : ""));
        return;
      }

      if (role === "heading") {
        var level = tag.charAt(1) || attr(el, "aria-level") || "";
        push(pad + "- heading" + quoted(nameOf(el, role)) + (level ? " [level=" + level + "]" : ""));
        return;
      }

      if (isInteractive(el, role)) {
        var name = nameOf(el, role);
        var line = pad + "- " + (role || "button") + quoted(name);
        var states = statesOf(el, role);
        if (states.length) line += " " + states.join(" ");
        line += " [ref=" + refFor(el) + "]";
        // Values: shown for text-like fields, NEVER for passwords.
        if (tag === "input" && inputType(el) === "password") {
          line += " [password]";
        } else if (window.__toolsmithMasked && window.__toolsmithMasked.has(el)) {
          // Filled from a saved account whose username the user hid.
          if (el.value) line += ": •••• [akun tersimpan]";
        } else if (tag === "textarea" || (tag === "input" &&
            ["text", "search", "email", "url", "tel", "number", "date", "time"].indexOf(inputType(el)) >= 0)) {
          if (el.value) line += ": " + cap(el.value, 200);
        } else if (el.isContentEditable && collapse(el.textContent)) {
          line += ": " + cap(el.textContent, 200);
        }
        if (!push(line)) return;
        if (role === "link") {
          var href = el.href || attr(el, "href") || "";
          if (href) push(pad + "  - /url: " + cap(href, 200));
        }
        if (tag === "select") {
          var options = el.options || el.children || [];
          for (var i = 0; i < options.length; i++) {
            var option = options[i];
            if (tagOf(option) !== "option") continue;
            var optLine = pad + "  - option" + quoted(cap(option.textContent, 120));
            if (option.selected) optLine += " [selected]";
            if (option.disabled) optLine += " [disabled]";
            if (!push(optLine)) return;
          }
        }
        return;
      }

      if (role === "img") {
        var alt = nameOf(el, role);
        if (alt) push(pad + "- img" + quoted(alt));
        return;
      }

      // Landmarks and grouping roles keep their place in the tree.
      var isLandmark = role && ["navigation", "main", "banner", "contentinfo",
        "complementary", "form", "list", "table", "region", "dialog"].indexOf(role) >= 0;
      var childDepth = depth;
      if (isLandmark) {
        if (!push(pad + "- " + role + quoted(nameOf(el, role)) + ":")) return;
        childDepth = depth + 1;
      } else if (TEXT_TAGS[tag] && !hasInteractiveDescendant(el)) {
        var text = collapse(el.textContent);
        if (text) push(pad + "- " + TEXT_TAGS[tag] + ": " + cap(text, 300));
        return;
      } else {
        var own = directText(el);
        if (own) {
          if (!push(pad + "- text: " + cap(own, 300))) return;
        }
      }

      var children = el.children || [];
      for (var j = 0; j < children.length; j++) {
        visit(children[j], childDepth);
        if (truncated) return;
      }
    }

    var root = document.body || document.documentElement;
    if (root) {
      var top = root.children || [];
      for (var k = 0; k < top.length; k++) {
        visit(top[k], 0);
        if (truncated) break;
      }
    }
    if (truncated) lines.push("- … (snapshot dipotong, halaman terlalu besar)");

    window.__toolsmithRefs = refs;
    var text = lines.join("\n");
    if (text.length > MAX_CHARS) {
      text = text.slice(0, MAX_CHARS) + "\n- … (snapshot dipotong, halaman terlalu besar)";
    }
    return {
      ok: true,
      url: (window.location && window.location.href) || "",
      title: document.title || "",
      snapshot: text,
    };
  }

  // ----------------------------------------------------------------
  // Actions on snapshot refs

  function elementForRef(ref) {
    var refs = window.__toolsmithRefs || {};
    var el = refs[ref];
    if (!el || (document.contains && !document.contains(el))) {
      throw new Error(
        "Ref " + ref + " sudah tidak valid (halaman mungkin berubah). " +
          "Ambil snapshot lagi lalu pakai ref yang baru.",
      );
    }
    return el;
  }

  function dispatch(el, event) {
    if (el.dispatchEvent) el.dispatchEvent(event);
  }
  function mouseEvent(type) {
    var Ctor = typeof PointerEvent !== "undefined" && type.indexOf("pointer") === 0
      ? PointerEvent
      : MouseEvent;
    return new Ctor(type, { bubbles: true, cancelable: true, view: window, button: 0 });
  }
  function keyEvent(type, key, code, keyCode) {
    return new KeyboardEvent(type, {
      bubbles: true, cancelable: true, key: key, code: code, keyCode: keyCode, which: keyCode,
    });
  }

  function clickRef(ref) {
    var el = elementForRef(ref);
    pressElement(el);
    if (tagOf(el) === "select") {
      var names = [];
      for (var i = 0; i < (el.options || []).length && i < 50; i++) names.push(collapse(el.options[i].textContent));
      return {
        ok: true,
        hint: "Ini dropdown bawaan browser (<select>): daftarnya tidak bisa dibuka lewat klik dan tidak terlihat di screenshot. " +
          "Pakai browser_select_option dengan ref " + ref + " dan values berisi teks atau value opsi. Opsi: " + names.join(", "),
      };
    }
    return { ok: true };
  }

  function pressElement(el) {
    if (el.scrollIntoView) {
      try {
        el.scrollIntoView({ block: "center", inline: "center" });
      } catch (e) {
        el.scrollIntoView();
      }
    }
    if (el.focus) {
      try {
        el.focus();
      } catch (e) { /* not focusable */ }
    }
    dispatch(el, mouseEvent("pointerdown"));
    dispatch(el, mouseEvent("mousedown"));
    dispatch(el, mouseEvent("pointerup"));
    dispatch(el, mouseEvent("mouseup"));
    if (el.click) el.click();
    else dispatch(el, mouseEvent("click"));
  }

  // Native value setter so frameworks (React) see the change.
  function setNativeValue(el, value) {
    var proto = Object.getPrototypeOf(el);
    var descriptor = proto && Object.getOwnPropertyDescriptor(proto, "value");
    if (!descriptor || !descriptor.set) {
      var ctors = [window.HTMLTextAreaElement, window.HTMLInputElement];
      for (var i = 0; i < ctors.length; i++) {
        if (ctors[i] && el instanceof ctors[i]) {
          descriptor = Object.getOwnPropertyDescriptor(ctors[i].prototype, "value");
          if (descriptor && descriptor.set) break;
        }
      }
    }
    if (descriptor && descriptor.set) descriptor.set.call(el, value);
    else el.value = value;
  }

  function fireInput(el) {
    var event;
    try {
      event = new InputEvent("input", { bubbles: true, cancelable: true });
    } catch (e) {
      event = new Event("input", { bubbles: true, cancelable: true });
    }
    dispatch(el, event);
    dispatch(el, new Event("change", { bubbles: true, cancelable: true }));
  }

  // ---- typing ------------------------------------------------------
  // Text is entered one character at a time with the same events a
  // keyboard produces (keydown, beforeinput, input, keyup), so the user
  // sees it being typed and sites that react per keystroke work. The pace
  // is fixed per text (no random jitter): ~35 ms per character, faster
  // for long text so a call stays within a few seconds.
  function wait(ms) {
    var timer = (window && window.setTimeout) || (typeof setTimeout === "function" ? setTimeout : null);
    return new Promise(function (resolve) {
      if (!timer || ms <= 0) return resolve();
      timer.call(window, resolve, ms);
    });
  }

  function charDelay(length) {
    if (!length) return 0;
    return Math.max(6, Math.min(35, Math.floor(3000 / length)));
  }

  function inputEvent(type, inputType, data) {
    try {
      return new InputEvent(type, { bubbles: true, cancelable: type === "beforeinput", inputType: inputType, data: data });
    } catch (e) {
      return new Event(type, { bubbles: true, cancelable: type === "beforeinput" });
    }
  }

  function codeForChar(ch) {
    if (/^[a-z]$/i.test(ch)) return "Key" + ch.toUpperCase();
    if (/^[0-9]$/.test(ch)) return "Digit" + ch;
    if (ch === " ") return "Space";
    return "";
  }

  function clearField(el) {
    if (el.isContentEditable) {
      if (!collapse(el.textContent)) return;
      var cleared = false;
      try {
        var range = document.createRange();
        range.selectNodeContents(el);
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        cleared = document.execCommand && document.execCommand("delete", false);
      } catch (e) { /* fall back below */ }
      if (!cleared) {
        el.textContent = "";
        dispatch(el, inputEvent("input", "deleteContentBackward", null));
      }
      return;
    }
    if (!String(el.value || "")) return;
    setNativeValue(el, "");
    dispatch(el, inputEvent("input", "deleteContentBackward", null));
  }

  function insertChar(el, ch) {
    var multiline = el.isContentEditable || tagOf(el) === "textarea";
    if (ch === "\r") return;
    if (ch === "\n" && !multiline) return;
    var inputType = ch === "\n" ? "insertLineBreak" : "insertText";
    var key = ch === "\n" ? "Enter" : ch;
    var code = ch === "\n" ? "Enter" : codeForChar(ch);
    var keyCode = ch === "\n" ? 13 : ch.toUpperCase().charCodeAt(0);
    dispatch(el, keyEvent("keydown", key, code, keyCode));
    dispatch(el, keyEvent("keypress", key, code, ch === "\n" ? 13 : ch.charCodeAt(0)));
    var before = el.isContentEditable ? el.textContent : String(el.value || "");
    dispatch(el, inputEvent("beforeinput", inputType, ch === "\n" ? null : ch));
    var after = el.isContentEditable ? el.textContent : String(el.value || "");
    if (after === before) {
      if (el.isContentEditable) {
        var done = false;
        try {
          done = document.execCommand && document.execCommand(ch === "\n" ? "insertLineBreak" : "insertText", false, ch);
        } catch (e) { done = false; }
        if (!done) {
          el.textContent = String(el.textContent || "") + ch;
          dispatch(el, inputEvent("input", inputType, ch));
        }
      } else {
        setNativeValue(el, String(el.value || "") + ch);
        dispatch(el, inputEvent("input", inputType, ch === "\n" ? null : ch));
      }
    }
    dispatch(el, keyEvent("keyup", key, code, keyCode));
  }

  function typeInto(el, text) {
    if (el.focus) {
      try { el.focus(); } catch (e) { /* not focusable */ }
    }
    clearField(el);
    var chars = Array.from(String(text));
    var delay = charDelay(chars.length);
    var index = 0;
    function next() {
      if (index >= chars.length) {
        if (!el.isContentEditable) dispatch(el, new Event("change", { bubbles: true, cancelable: true }));
        return Promise.resolve();
      }
      insertChar(el, chars[index++]);
      return wait(delay).then(next);
    }
    return next();
  }

  // ---- submit ------------------------------------------------------
  // A synthetic Enter does not submit anything (browsers ignore untrusted
  // key events), so submitting means: click the form's submit button, or
  // requestSubmit() the form, or - for pages without a <form>, common in
  // JS apps - click the submit-looking button next to the field.
  var SUBMIT_WORDS = /submit|log ?in|sign ?in|masuk|kirim|lanjut|continue|next|berikutnya|verif|konfirmasi|confirm|^go$|^ok$/i;
  var NOT_SUBMIT_WORDS = /sign ?up|daftar|register|forgot|lupa|reset|cancel|batal|show|tampil|hide|sembunyi|google|facebook|apple|github|microsoft|twitter|clear|hapus/i;

  function controlName(el) {
    var role = roleOf(el) || "button";
    var name = "";
    try { name = nameOf(el, role) || ""; } catch (e) { name = ""; }
    if (!name) name = collapse(el.value || el.textContent || attr(el, "aria-label") || attr(el, "title") || "");
    return collapse(name);
  }

  function isSubmitType(el) {
    var type = String(attr(el, "type") || "").toLowerCase();
    return (tagOf(el) === "input" && (type === "submit" || type === "image")) ||
      (tagOf(el) === "button" && (type === "submit" || (!type && !!el.form)));
  }

  function usableControl(el) {
    return el && !isHidden(el) && !el.disabled && String(attr(el, "aria-disabled")) !== "true";
  }

  function findSubmitButton(field) {
    var selector = "button, input[type=submit], input[type=image], input[type=button], [role=button]";
    var node = field.parentElement;
    for (var level = 0; node && level < 7; level++, node = node.parentElement) {
      var list = node.querySelectorAll ? node.querySelectorAll(selector) : [];
      var best = null, bestScore = 0;
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (!usableControl(c)) continue;
        var label = controlName(c);
        var submitType = isSubmitType(c);
        if (NOT_SUBMIT_WORDS.test(label) && !submitType) continue;
        var score = (submitType ? 3 : 0) + (SUBMIT_WORDS.test(label) ? 2 : 0);
        // Prefer controls after the field in document order.
        if (score && field.compareDocumentPosition && (field.compareDocumentPosition(c) & 4)) score += 1;
        if (score > bestScore) { best = c; bestScore = score; }
      }
      if (best && bestScore >= 2) return best;
      if (node === document.body) break;
    }
    return null;
  }

  function submitFrom(el) {
    var form = el.form || (el.closest ? el.closest("form") : null);
    if (form) {
      var inForm = null;
      var controls = form.querySelectorAll ? form.querySelectorAll("button, input[type=submit], input[type=image]") : [];
      for (var i = 0; i < controls.length; i++) {
        if (isSubmitType(controls[i]) && usableControl(controls[i])) { inForm = controls[i]; break; }
      }
      if (inForm) {
        pressElement(inForm);
        return { submitted: true, via: "button", button: controlName(inForm) };
      }
      if (form.requestSubmit) form.requestSubmit();
      else if (form.submit) form.submit();
      return { submitted: true, via: "form" };
    }
    var button = findSubmitButton(el);
    if (button) {
      pressElement(button);
      return { submitted: true, via: "button", button: controlName(button) };
    }
    return { submitted: false, via: "none" };
  }

  function typeRef(ref, text, submit) {
    var el = elementForRef(ref);
    var tag = tagOf(el);
    if (el.focus) {
      try {
        el.focus();
      } catch (e) { /* not focusable */ }
    }

    if (tag === "select") {
      var options = el.options || el.children || [];
      var wanted = collapse(text).toLowerCase();
      var match = null;
      var available = [];
      for (var i = 0; i < options.length; i++) {
        var option = options[i];
        if (tagOf(option) !== "option") continue;
        available.push(collapse(option.textContent));
        if (!match && (String(option.value) === text ||
            collapse(option.textContent).toLowerCase() === wanted)) {
          match = option;
        }
      }
      if (!match) {
        for (var j = 0; j < options.length; j++) {
          var opt = options[j];
          if (tagOf(opt) === "option" &&
              collapse(opt.textContent).toLowerCase().indexOf(wanted) >= 0 && wanted) {
            match = opt;
            break;
          }
        }
      }
      if (!match) {
        throw new Error(
          'Opsi "' + text + '" tidak ditemukan. Opsi yang ada: ' + available.join(", "),
        );
      }
      setNativeValue(el, match.value);
      match.selected = true;
      fireInput(el);
    } else if (tag === "input" && (inputType(el) === "checkbox" || inputType(el) === "radio")) {
      var desired = /^(true|1|yes|ya|checked|centang)$/i.test(collapse(text));
      if (Boolean(el.checked) !== desired) {
        if (el.click) el.click();
        else {
          el.checked = desired;
          fireInput(el);
        }
      }
    } else if (el.isContentEditable || tag === "input" || tag === "textarea") {
      return typeInto(el, text).then(function () {
        if (!submit) return { ok: true };
        var sent = submitFrom(el);
        return { ok: true, submitted: sent.submitted, submitVia: sent.via, submitButton: sent.button || "" };
      });
    } else {
      throw new Error(
        "Elemen " + ref + " (" + (roleOf(el) || tag) + ") tidak bisa diisi teks. " +
          "Pakai click untuk tombol/tautan.",
      );
    }

    if (submit) {
      var sent = submitFrom(el);
      return { ok: true, submitted: sent.submitted, submitVia: sent.via, submitButton: sent.button || "" };
    }
    return { ok: true };
  }

  var KEY_MAP = {
    Enter: ["Enter", 13], Tab: ["Tab", 9], Escape: ["Escape", 27],
    Esc: ["Escape", 27], Space: ["Space", 32], " ": ["Space", 32],
    Backspace: ["Backspace", 8], Delete: ["Delete", 46],
    ArrowDown: ["ArrowDown", 40], ArrowUp: ["ArrowUp", 38],
    ArrowLeft: ["ArrowLeft", 37], ArrowRight: ["ArrowRight", 39],
    Home: ["Home", 36], End: ["End", 35],
    PageDown: ["PageDown", 34], PageUp: ["PageUp", 33],
  };

  function focusableElements() {
    var out = [];
    function walk(el) {
      if (!el || el.nodeType !== 1 || isHidden(el)) return;
      var role = roleOf(el);
      var tabindex = attr(el, "tabindex");
      if ((isInteractive(el, role) || (tabindex !== null && Number(tabindex) >= 0)) && !el.disabled) {
        out.push(el);
      }
      var children = el.children || [];
      for (var i = 0; i < children.length; i++) walk(children[i]);
    }
    if (document.body) walk(document.body);
    return out;
  }

  function pressKey(key) {
    var target = document.activeElement || document.body;
    if (!target) throw new Error("Tidak ada elemen yang bisa menerima tombol.");
    var mapped = KEY_MAP[key];
    var code = mapped ? mapped[0] : key.length === 1 ? "Key" + key.toUpperCase() : key;
    var keyCode = mapped ? mapped[1] : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0;

    dispatch(target, keyEvent("keydown", key, code, keyCode));
    if (key === "Enter" || key.length === 1) {
      dispatch(target, keyEvent("keypress", key, code, keyCode));
    }
    dispatch(target, keyEvent("keyup", key, code, keyCode));

    var tag = tagOf(target);
    var role = roleOf(target);
    if (key === "Tab") {
      var focusables = focusableElements();
      if (focusables.length) {
        var index = focusables.indexOf(target);
        var next = focusables[(index + 1) % focusables.length];
        if (next.focus) next.focus();
      }
    } else if ((key === "Enter" || key === " " || key === "Space") &&
        (role === "button" || role === "link" || role === "checkbox" ||
         role === "radio" || role === "switch" || role === "tab" || role === "menuitem")) {
      if (target.click) target.click();
    } else if (key === "Enter" && tag === "input") {
      var form = target.form || (target.closest ? target.closest("form") : null);
      if (form && form.requestSubmit) form.requestSubmit();
    } else if (key.length === 1 && (tag === "input" || tag === "textarea")) {
      setNativeValue(target, String(target.value || "") + key);
      fireInput(target);
    } else if (key === "Backspace" && (tag === "input" || tag === "textarea")) {
      setNativeValue(target, String(target.value || "").slice(0, -1));
      fireInput(target);
    }
    return { ok: true };
  }


  // ---- fill a saved account (values never returned) --------------------
  function hostAllowed(domains) {
    var loc = window.location || {};
    var host = String(loc.hostname || (String(loc.href || "").match(/^[a-z][a-z0-9+.-]*:\/\/([^/:?#]+)/i) || [])[1] || "")
      .toLowerCase().replace(/^www\./, "");
    return (domains || []).some(function (d) { return host === d || host.slice(-(d.length + 1)) === "." + d; });
  }

  function fillCredential(p) {
    // Re-check here too: the page may have navigated since the tab check.
    if (!hostAllowed(p.domains)) throw new Error("Halaman sudah berpindah ke domain yang tidak diizinkan untuk akun ini.");
    var passwordEl = elementForRef(p.ref);
    if (tagOf(passwordEl) !== "input" || inputType(passwordEl) !== "password") {
      throw new Error("Ref " + p.ref + " bukan kolom password. Pakai ref kolom bertanda [password] dari snapshot.");
    }
    var userEl = null;
    if (p.usernameRef) {
      userEl = elementForRef(p.usernameRef);
      var userType = inputType(userEl);
      if (tagOf(userEl) !== "input" || ["text", "email", "tel", ""].indexOf(userType) < 0) {
        throw new Error("Ref " + p.usernameRef + " bukan kolom username/email.");
      }
    }
    var filled = [];
    if (userEl && p.mask) {
      window.__toolsmithMasked = window.__toolsmithMasked || new WeakSet();
      window.__toolsmithMasked.add(userEl);
    }
    var typing = userEl
      ? typeInto(userEl, String(p.username || "")).then(function () { filled.push("username"); })
      : Promise.resolve();
    return typing
      .then(function () { return typeInto(passwordEl, String(p.password || "")); })
      .then(function () {
        filled.push("password");
        var sent = p.submit ? submitFrom(passwordEl) : { submitted: false, via: "" };
        return { ok: true, filled: filled, submitted: sent.submitted, submitVia: sent.via, submitButton: sent.button || "" };
      });
  }

  // ---- scroll -------------------------------------------------------
  function scrollState(box, isPage) {
    var x = isPage ? (window.scrollX || 0) : box.scrollLeft;
    var y = isPage ? (window.scrollY || 0) : box.scrollTop;
    var maxX = Math.max(0, (isPage ? box.scrollWidth - window.innerWidth : box.scrollWidth - box.clientWidth));
    var maxY = Math.max(0, (isPage ? box.scrollHeight - window.innerHeight : box.scrollHeight - box.clientHeight));
    return {
      x: Math.round(x), y: Math.round(y), maxX: Math.round(maxX), maxY: Math.round(maxY),
      atTop: y <= 1, atBottom: y >= maxY - 1, atLeft: x <= 1, atRight: x >= maxX - 1,
    };
  }

  // Smooth, eased scroll so the user can follow it. Duration grows with
  // distance (about 0.35-1.2 s). Timer based rather than
  // requestAnimationFrame so it still finishes in a background tab.
  function scrollPosition(box, isPage) {
    return isPage
      ? { x: window.scrollX || 0, y: window.scrollY || 0 }
      : { x: box.scrollLeft || 0, y: box.scrollTop || 0 };
  }

  function jumpTo(box, isPage, left, top) {
    if (isPage) window.scrollTo({ left: left, top: top, behavior: "instant" });
    else box.scrollTo({ left: left, top: top, behavior: "instant" });
  }

  function animateScroll(box, isPage, left, top) {
    var start = scrollPosition(box, isPage);
    var dx = left - start.x, dy = top - start.y;
    var distance = Math.sqrt(dx * dx + dy * dy);
    var timer = (window && window.setTimeout) || (typeof setTimeout === "function" ? setTimeout : null);
    var reduce = false;
    try { reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) { reduce = false; }
    if (!timer || distance < 2 || reduce) {
      jumpTo(box, isPage, left, top);
      return Promise.resolve();
    }
    var duration = Math.max(350, Math.min(1200, 250 + distance * 0.45));
    var now = function () { return (window.performance && window.performance.now) ? window.performance.now() : Date.now(); };
    var began = now();
    var ease = function (t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; };
    return new Promise(function (resolve) {
      function step() {
        var t = Math.min(1, (now() - began) / duration);
        var k = ease(t);
        jumpTo(box, isPage, Math.round(start.x + dx * k), Math.round(start.y + dy * k));
        if (t >= 1) return resolve();
        timer.call(window, step, 16);
      }
      step();
    });
  }

  function scrollParent(el) {
    var node = el && el.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      var style = window.getComputedStyle ? window.getComputedStyle(node) : null;
      var overflow = style ? String(style.overflowY || "") + String(style.overflow || "") : "";
      if (/(auto|scroll|overlay)/.test(overflow) && node.scrollHeight > node.clientHeight + 1) return node;
      node = node.parentElement;
    }
    return null;
  }

  function scrollAction(p) {
    var page = document.scrollingElement || document.documentElement || document.body;
    // Only a ref: bring it into view (centered), smoothly.
    if (p.ref && !p.direction && !p.to) {
      var target = elementForRef(p.ref);
      var holder = scrollParent(target);
      var inPage = !holder;
      var rect = target.getBoundingClientRect ? target.getBoundingClientRect() : null;
      if (!rect) {
        if (target.scrollIntoView) target.scrollIntoView();
        var flat = scrollState(page, true);
        flat.target = "element";
        return { ok: true, scroll: flat };
      }
      var box0 = inPage ? page : holder;
      var at = scrollPosition(box0, inPage);
      var frame = inPage
        ? { top: 0, left: 0, height: window.innerHeight, width: window.innerWidth }
        : holder.getBoundingClientRect();
      var goTop = at.y + (rect.top - frame.top) - (frame.height / 2 - rect.height / 2);
      var lim = scrollState(box0, inPage);
      goTop = Math.max(0, Math.min(lim.maxY, goTop));
      return animateScroll(box0, inPage, at.x, goTop)
        .then(function () {
          // Inside a scrolling box: also bring the box's target on screen.
          if (inPage || !target.getBoundingClientRect) return null;
          var r = target.getBoundingClientRect();
          if (r.top >= 0 && r.bottom <= window.innerHeight) return null;
          var y = (window.scrollY || 0) + r.top - (window.innerHeight / 2 - r.height / 2);
          var pageLim = scrollState(page, true);
          return animateScroll(page, true, window.scrollX || 0, Math.max(0, Math.min(pageLim.maxY, y)));
        })
        .then(function () {
          var state = scrollState(page, true);
          state.target = "element";
          return { ok: true, scroll: state };
        });
    }
    var box = page;
    var isPage = true;
    if (p.ref) {
      box = elementForRef(p.ref);
      isPage = box === page || box === document.body || box === document.documentElement;
      if (!isPage && box.scrollHeight <= box.clientHeight && box.scrollWidth <= box.clientWidth) {
        throw new Error("Elemen " + p.ref + " tidak bisa digulir sendiri. Kosongkan ref untuk menggulir halaman.");
      }
    }
    var viewH = isPage ? window.innerHeight : box.clientHeight;
    var viewW = isPage ? window.innerWidth : box.clientWidth;
    var before = scrollState(box, isPage);
    var left = before.x;
    var top = before.y;
    if (p.to === "top") top = 0;
    else if (p.to === "bottom") top = before.maxY;
    else if (p.to === "left") left = 0;
    else if (p.to === "right") left = before.maxX;
    else {
      var step = p.amount || Math.round((p.direction === "left" || p.direction === "right" ? viewW : viewH) * 0.85);
      if (p.direction === "down") top += step;
      else if (p.direction === "up") top -= step;
      else if (p.direction === "right") left += step;
      else if (p.direction === "left") left -= step;
    }
    left = Math.max(0, Math.min(before.maxX, left));
    top = Math.max(0, Math.min(before.maxY, top));
    return animateScroll(box, isPage, left, top).then(function () {
      var after = scrollState(box, isPage);
      after.moved = after.x !== before.x || after.y !== before.y;
      after.target = isPage ? "page" : "element";
      return { ok: true, scroll: after };
    });
  }

  // ---- select -------------------------------------------------------
  function selectAction(ref, values) {
    var el = elementForRef(ref);
    if (tagOf(el) !== "select") {
      throw new Error(
        "Elemen " + ref + " (" + (roleOf(el) || tagOf(el)) + ") bukan <select>. " +
          "Untuk dropdown buatan (combobox), klik dulu lalu klik opsinya.",
      );
    }
    var options = [];
    for (var i = 0; i < (el.options || []).length; i++) options.push(el.options[i]);
    var wanted = (values || []).map(function (v) { return collapse(v).toLowerCase(); });
    if (!el.multiple && wanted.length > 1) throw new Error("Dropdown ini hanya menerima satu pilihan.");
    var picked = [];
    wanted.forEach(function (want, index) {
      var raw = values[index];
      var match = options.find(function (o) { return String(o.value) === raw; }) ||
        options.find(function (o) { return collapse(o.textContent).toLowerCase() === want; }) ||
        options.find(function (o) { return want && collapse(o.textContent).toLowerCase().indexOf(want) >= 0; });
      if (!match) {
        throw new Error('Opsi "' + raw + '" tidak ditemukan. Opsi yang ada: ' +
          options.map(function (o) { return collapse(o.textContent); }).join(", "));
      }
      if (match.disabled) throw new Error('Opsi "' + collapse(match.textContent) + '" sedang nonaktif.');
      picked.push(match);
    });
    if (el.focus) {
      try { el.focus(); } catch (e) { /* not focusable */ }
    }
    if (el.multiple) {
      options.forEach(function (o) { o.selected = picked.indexOf(o) >= 0; });
    } else {
      setNativeValue(el, picked[0].value);
      picked[0].selected = true;
    }
    fireInput(el);
    return { ok: true, selected: picked.map(function (o) { return collapse(o.textContent); }) };
  }

  // ---- wait_for (one check; the caller polls) --------------------------
  function waitCheck(p) {
    var text = document.body ? collapse(document.body.innerText || document.body.textContent || "").toLowerCase() : "";
    if (p.text && text.indexOf(collapse(p.text).toLowerCase()) < 0) return { ok: true, met: false };
    if (p.textGone && text.indexOf(collapse(p.textGone).toLowerCase()) >= 0) return { ok: true, met: false };
    if (p.selector) {
      var found;
      try {
        found = document.querySelectorAll(p.selector);
      } catch (e) {
        throw new Error("Selector CSS tidak valid: " + p.selector);
      }
      var visible = false;
      for (var i = 0; i < found.length && !visible; i++) visible = !isHidden(found[i]);
      if (!visible) return { ok: true, met: false };
    }
    return { ok: true, met: true };
  }

  // ---- get_text: readable content as compact Markdown ------------------
  function getText(p) {
    var max = Math.max(500, Math.min(Number(p.maxChars) || 20000, 100000));
    var root = p.ref ? elementForRef(p.ref)
      : document.querySelector("main, [role=main], article") || document.body;
    var SKIP = { script: 1, style: 1, noscript: 1, template: 1, svg: 1, canvas: 1, iframe: 1 };
    var BLOCK = { p: 1, div: 1, section: 1, article: 1, main: 1, header: 1, footer: 1, aside: 1,
      blockquote: 1, pre: 1, figure: 1, figcaption: 1, form: 1, fieldset: 1, details: 1, summary: 1, dd: 1, dt: 1 };
    var out = [];
    var line = "";
    var lineIndent = ""; // only list items are indented
    function flush() {
      var clean = line.replace(/[ \t]+/g, " ").trim();
      if (clean) out.push(lineIndent + clean);
      line = "";
      lineIndent = "";
    }
    function inline(text) {
      line += text;
    }
    function walk(node, listDepth) {
      if (node.nodeType === 3) {
        inline(node.nodeValue.replace(/\s+/g, " "));
        return;
      }
      if (node.nodeType !== 1) return;
      var tag = tagOf(node);
      if (SKIP[tag] || isHidden(node)) return;
      if (tag === "input" && (inputType(node) === "password" || inputType(node) === "hidden")) return;
      if (/^h[1-6]$/.test(tag)) {
        flush();
        inline(new Array(Number(tag[1]) + 1).join("#") + " " + collapse(node.textContent));
        flush();
        return;
      }
      if (tag === "br") { flush(); return; }
      if (tag === "select") {
        var chosen = [];
        for (var o = 0; o < (node.options || []).length; o++) {
          if (node.options[o].selected) chosen.push(collapse(node.options[o].textContent));
        }
        inline(" [" + (chosen.join(", ") || "kosong") + "] ");
        return;
      }
      if (tag === "textarea" || tag === "option" || tag === "datalist") return;
      if (tag === "img") {
        var alt = collapse(attr(node, "alt") || "");
        if (alt) inline("[gambar: " + alt + "]");
        return;
      }
      if (tag === "a") {
        var label = collapse(node.textContent);
        var href = node.href || attr(node, "href") || "";
        if (label && href && !/^javascript:/i.test(href)) inline("[" + label + "](" + href + ")");
        else if (label) inline(label);
        return;
      }
      if (tag === "table") {
        flush();
        var rows = node.querySelectorAll ? node.querySelectorAll("tr") : [];
        for (var r = 0; r < rows.length; r++) {
          var cells = rows[r].querySelectorAll("th, td");
          var values = [];
          for (var c = 0; c < cells.length; c++) values.push(collapse(cells[c].textContent).replace(/\|/g, "\\|"));
          if (values.length) out.push("| " + values.join(" | ") + " |");
          if (r === 0 && values.length) out.push("|" + new Array(values.length + 1).join(" --- |"));
        }
        return;
      }
      if (tag === "ul" || tag === "ol") {
        flush();
        var children = node.children || [];
        var n = 0;
        for (var k = 0; k < children.length; k++) {
          if (tagOf(children[k]) !== "li" || isHidden(children[k])) continue;
          n += 1;
          lineIndent = new Array(listDepth + 1).join("  ");
          line = tag === "ol" ? n + ". " : "- ";
          var liChildren = children[k].childNodes || [];
          for (var m = 0; m < liChildren.length; m++) walk(liChildren[m], listDepth + 1);
          flush();
        }
        return;
      }
      var block = BLOCK[tag] || tag === "li";
      if (block) flush();
      var kids = node.childNodes || [];
      for (var i = 0; i < kids.length; i++) {
        walk(kids[i], listDepth);
        if (out.join("\n").length > max * 1.2) break;
      }
      if (block) flush();
    }
    walk(root, 0);
    flush();
    var textOut = out.join("\n").replace(/\n{3,}/g, "\n\n");
    var truncated = textOut.length > max;
    if (truncated) textOut = textOut.slice(0, max - 1) + "…";
    return {
      ok: true,
      url: (window.location && window.location.href) || "",
      title: document.title || "",
      text: textOut,
      truncated: truncated,
    };
  }

  function settle(value) {
    if (value && typeof value.then === "function") {
      return value.then(null, function (err) {
        return { ok: false, error: String((err && err.message) || err) };
      });
    }
    return value;
  }

  try {
    if (action === "fill-credential") return settle(fillCredential(payload));
    if (action === "type") return settle(typeRef(payload.ref, payload.text, payload.submit));
    if (action === "snapshot") return snapshot();
    if (action === "scroll") return settle(scrollAction(payload));
    if (action === "select") return selectAction(payload.ref, payload.values);
    if (action === "wait-check") return waitCheck(payload);
    if (action === "get-text") return getText(payload);
    if (action === "click") return clickRef(payload.ref);
    if (action === "press") return pressKey(payload.key);
    return { ok: false, error: "Aksi halaman tidak dikenal: " + action };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

// Service-worker wake: connect right away when already enabled.
bcEvaluate();

// ================================================================
// Tab ownership, Toolsmith tab group, activity log, and the
// in-page overlay (frame, animated cursor, take-over control).
//
// - Tabs the server opens join a "Toolsmith" tab group (setting
//   browserControl.groupTabs, default on). The server can still
//   act on any other tab.
// - Every tab the server touches is "attached" and shows the
//   overlay. Clicking the page takes control back ("user" state);
//   while the user holds a tab, actions that change it are refused.
// - Every command lands in the activity log (browserActivity).

const BROWSER_ACTIVITY_KEY = "browserActivity";
const BROWSER_TABS_KEY = "browserTabs";
const BROWSER_ACTIVITY_MAX = 200;
const BROWSER_GROUP_TITLE = "Toolsmith";

// Page-changing methods a user hold blocks; reads stay allowed.
const BC_USER_BLOCKED = new Set([
  "navigate", "click", "type", "press_key", "tabs.close",
  "back", "forward", "reload", "scroll", "select_option", "fill_credential",
]);

const BC_METHOD_LABELS = {
  "tabs.new": "Membuka tab baru",
  "tabs.close": "Menutup tab",
  "tabs.select": "Berpindah tab",
  navigate: "Membuka alamat",
  snapshot: "Membaca halaman",
  click: "Mengklik",
  type: "Mengetik",
  press_key: "Menekan tombol",
  screenshot: "Mengambil screenshot",
  back: "Kembali ke halaman sebelumnya",
  forward: "Maju ke halaman berikutnya",
  reload: "Memuat ulang halaman",
  scroll: "Menggulir",
  select_option: "Memilih opsi",
  wait_for: "Menunggu halaman",
  get_text: "Membaca teks halaman",
  fill_credential: "Mengisi akun tersimpan",
};

const bcGroups = new Map(); // windowId -> groupId
let bcTabs = null; // tabId -> { state, created, server, title, url, since }
let bcLogChain = Promise.resolve();
let bcCaller = null; // { name, title, icon } of the MCP client issuing commands
let bcBusy = 0;
let bcIdleTimer = null;
const BC_IDLE_MS = 2_500; // quiet time before a tab shows "Selesai"
const bcIconCache = new Map(); // icon src -> data URL ("" when unusable)

// Untrusted server input: plain strings, capped, icons https/data only.
function bcSanitizeCaller(raw) {
  if (!raw || typeof raw !== "object") return null;
  const text = (value) => (typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80)
    : "");
  const name = text(raw.name);
  if (!name) return null;
  const caller = { name };
  const title = text(raw.title);
  if (title) caller.title = title;
  if (typeof raw.icon === "string" &&
      (/^https:\/\//i.test(raw.icon) || /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(raw.icon)) &&
      raw.icon.length <= 100_000) {
    caller.icon = raw.icon;
  }
  return caller;
}

function bcCallerLabel(caller) {
  return (caller && (caller.title || caller.name)) || "";
}

// Page CSPs often block remote images; hand the overlay a data URL.
async function bcIconData(src, maxBytes = 150_000) {
  if (!src) return "";
  if (src.startsWith("data:")) return src;
  if (bcIconCache.has(src)) return bcIconCache.get(src);
  let data = "";
  try {
    const response = await fetch(src, { credentials: "omit", referrerPolicy: "no-referrer" });
    const type = (response.headers.get("content-type") || "").split(";")[0].trim();
    if (response.ok && /^image\/(png|jpeg|webp|gif|svg\+xml|x-icon|vnd\.microsoft\.icon)$/.test(type)) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > 0 && bytes.length <= maxBytes) {
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        data = `data:${type};base64,${btoa(binary)}`;
      }
    }
  } catch {
    data = "";
  }
  bcIconCache.set(src, data);
  return data;
}

// Known MCP clients -> their official site. When a client sends no icon
// in clientInfo, the overlay shows that site's own favicon (like a browser
// tab does). Order matters: "cursor-vscode" must match Cursor first.
const BC_CLIENT_SITES = [
  [/cursor/i, "cursor.com"],
  [/windsurf|codeium/i, "windsurf.com"],
  [/claude|anthropic/i, "claude.ai"],
  [/chatgpt/i, "chatgpt.com"],
  [/openai|codex/i, "openai.com"],
  [/gemini/i, "gemini.google.com"],
  [/copilot|github/i, "github.com"],
  [/visual studio code|vs ?code/i, "code.visualstudio.com"],
  [/\bzed\b/i, "zed.dev"],
  [/\bcline\b/i, "cline.bot"],
  [/\broo\b|roo-?code/i, "roocode.com"],
  [/\bcontinue\b/i, "continue.dev"],
  [/kiro/i, "kiro.dev"],
  [/lm ?studio/i, "lmstudio.ai"],
  [/raycast/i, "raycast.com"],
  [/\bwarp\b/i, "warp.dev"],
  [/jetbrains|intellij|pycharm|webstorm|goland|phpstorm|rider/i, "jetbrains.com"],
  [/perplexity/i, "perplexity.ai"],
  [/mistral|le ?chat/i, "mistral.ai"],
];
const BC_BRAND_KEY = "browserClientIcons";
const BC_BRAND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const bcBrandFlights = new Map();

function bcClientSite(name) {
  const text = String(name || "");
  for (const [pattern, site] of BC_CLIENT_SITES) if (pattern.test(text)) return site;
  return "";
}

// The site's own /favicon.ico first; Google's favicon service as a
// fallback for sites without one (or with a very large .ico).
async function bcBrandIcon(site) {
  if (!site) return "";
  if (bcBrandFlights.has(site)) return bcBrandFlights.get(site);
  const flight = (async () => {
    const stored = (await chrome.storage.local.get(BC_BRAND_KEY).catch(() => ({})))[BC_BRAND_KEY] || {};
    const hit = stored[site];
    if (hit && hit.data && Date.now() - hit.at < BC_BRAND_TTL_MS) return hit.data;
    const data =
      (await bcIconData(`https://${site}/favicon.ico`, 40_000)) ||
      (await bcIconData(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(site)}&sz=64`, 40_000));
    if (data) {
      const next = (await chrome.storage.local.get(BC_BRAND_KEY).catch(() => ({})))[BC_BRAND_KEY] || {};
      next[site] = { data, at: Date.now() };
      await chrome.storage.local.set({ [BC_BRAND_KEY]: next }).catch(() => {});
    }
    return data;
  })().finally(() => bcBrandFlights.delete(site));
  bcBrandFlights.set(site, flight);
  return flight;
}

async function bcClientForOverlay(record) {
  const name = (record.client && record.client.name) || record.server || "Toolsmith";
  const icon =
    (await bcIconData(record.client && record.client.icon)) ||
    (await bcBrandIcon(bcClientSite(name)));
  return { name, icon };
}

function bcBeginWork() {
  bcBusy += 1;
  const wasIdle = bcBusy === 1 && !bcIdleTimer;
  if (bcIdleTimer) clearTimeout(bcIdleTimer);
  bcIdleTimer = null;
  if (wasIdle) bcUpdateGroupTitles("working");
}

function bcEndWork() {
  bcBusy = Math.max(0, bcBusy - 1);
  if (bcBusy) return;
  if (bcIdleTimer) clearTimeout(bcIdleTimer);
  bcIdleTimer = setTimeout(() => {
    bcIdleTimer = null;
    bcSetWork("done");
  }, BC_IDLE_MS);
}

// Status of every tab the client holds, in the overlay and as an
// icon in front of the tab group title (⏳ working, ✅ done).
async function bcSetWork(status) {
  const tabs = await bcLoadTabs();
  const touched = [];
  for (const [tabId, record] of tabs) {
    if (record.state !== "toolsmith" || record.status === status) continue;
    record.status = status;
    touched.push(tabId);
  }
  if (touched.length) await bcSaveTabs();
  await Promise.all(touched.map((tabId) => bcOverlay(tabId, "status", { status })));
  await bcUpdateGroupTitles(status);
}

function bcGroupTitle(status, label) {
  return `${status === "done" ? "✅" : "⏳"} ${label || BROWSER_GROUP_TITLE}`;
}

async function bcUpdateGroupTitles(status) {
  if (!chrome.tabGroups || !chrome.tabGroups.update) return;
  const label = bcCallerLabel(bcCaller);
  await Promise.all([...bcGroups.values()].map((groupId) =>
    chrome.tabGroups.update(groupId, { title: bcGroupTitle(status, label) }).catch(() => {})));
}

function bcSessionArea() {
  return (chrome.storage && chrome.storage.session) || chrome.storage.local;
}

async function bcLoadTabs() {
  if (bcTabs) return bcTabs;
  const stored = await bcSessionArea().get({ [BROWSER_TABS_KEY]: {} }).catch(() => ({}));
  bcTabs = new Map(Object.entries((stored && stored[BROWSER_TABS_KEY]) || {}).map(([id, rec]) => [Number(id), rec]));
  return bcTabs;
}

async function bcSaveTabs() {
  const tabs = await bcLoadTabs();
  await bcSessionArea().set({ [BROWSER_TABS_KEY]: Object.fromEntries(tabs) }).catch(() => {});
}

async function bcServerLabel() {
  try {
    const config = await bcLoadConfig();
    const server = await bcResolveServer(config);
    if (!server) return "";
    if (server.label) return server.label;
    try {
      return new URL(server.url).host;
    } catch {
      return server.url || "";
    }
  } catch {
    return "";
  }
}

function bcLogActivity(entry) {
  bcLogChain = bcLogChain.then(async () => {
    const stored = await chrome.storage.local.get({ [BROWSER_ACTIVITY_KEY]: [] });
    const list = Array.isArray(stored[BROWSER_ACTIVITY_KEY]) ? stored[BROWSER_ACTIVITY_KEY] : [];
    list.unshift({
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      at: Date.now(),
      ...entry,
    });
    await chrome.storage.local.set({ [BROWSER_ACTIVITY_KEY]: list.slice(0, BROWSER_ACTIVITY_MAX) });
  }).catch(() => {});
  return bcLogChain;
}

function bcActivityDetail(method, params) {
  if (method === "navigate" || (method === "tabs.new" && params.url)) return params.url || "";
  if (method === "type") {
    const length = params.text === undefined || params.text === null ? 0 : String(params.text).length;
    return `${length} karakter${params.submit ? " + kirim" : ""}`;
  }
  if (method === "press_key") return String(params.key || "");
  if (method === "click") return params.ref ? `elemen ${params.ref}` : "";
  if (method === "scroll") {
    return [params.to ? `ke ${params.to}` : params.direction || "", params.ref ? `elemen ${params.ref}` : ""]
      .filter(Boolean).join(" · ");
  }
  if (method === "select_option") return `${(params.values || []).length} opsi`;
  // Name only: the secret in params never reaches the activity log.
  if (method === "fill_credential") return `akun ${String(params.credential || "").slice(0, 64)}`;
  if (method === "wait_for") {
    if (params.text) return `sampai muncul "${String(params.text).slice(0, 40)}"`;
    if (params.textGone) return `sampai hilang "${String(params.textGone).slice(0, 40)}"`;
    return params.selector ? `selector ${String(params.selector).slice(0, 40)}` : "";
  }
  return "";
}

// --- tab group --------------------------------------------------

async function bcGroupTab(tab) {
  if (!chrome.tabs.group || !chrome.tabGroups) return null;
  const config = await bcLoadConfig().catch(() => ({}));
  if (config && config.groupTabs === false) return null;
  const windowId = tab.windowId;
  let groupId = bcGroups.get(windowId);
  if (groupId !== undefined) {
    const alive = await chrome.tabGroups.get(groupId).catch(() => null);
    if (!alive) groupId = undefined;
  }
  if (groupId === undefined) {
    // After a service-worker restart, find the group through a tab we
    // opened earlier in this window.
    const tabs = await bcLoadTabs();
    for (const record of tabs.values()) {
      if (record.windowId !== windowId || record.groupId === undefined) continue;
      const alive = await chrome.tabGroups.get(record.groupId).catch(() => null);
      if (alive) {
        groupId = record.groupId;
        break;
      }
    }
  }
  try {
    if (groupId !== undefined) {
      await chrome.tabs.group({ groupId, tabIds: [tab.id] });
    } else {
      groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId } });
      await chrome.tabGroups.update(groupId, { color: "blue" }).catch(() => {});
    }
    bcGroups.set(windowId, groupId);
    await chrome.tabGroups.update(groupId, { title: bcGroupTitle("working", bcCallerLabel(bcCaller)) }).catch(() => {});
    return groupId;
  } catch {
    return null;
  }
}

// --- overlay ----------------------------------------------------

async function bcOverlay(tabId, action, payload, { immediately = false } = {}) {
  if (!chrome.scripting || !chrome.scripting.executeScript) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: toolsmithOverlay,
      args: [action, payload || {}],
      ...(immediately ? { injectImmediately: true } : {}),
    });
    return (results && results[0] && results[0].result) || null;
  } catch {
    return null; // Internal pages, closed tabs: the overlay is best-effort.
  }
}

async function bcAttachTab(tab, { created = false, groupId } = {}) {
  const tabs = await bcLoadTabs();
  const existing = tabs.get(tab.id);
  const record = existing || {
    state: "toolsmith",
    created,
    server: await bcServerLabel(),
    since: Date.now(),
  };
  if (created) record.created = true;
  if (groupId !== undefined && groupId !== null) record.groupId = groupId;
  if (tab.windowId !== undefined) record.windowId = tab.windowId;
  // The client currently issuing commands now drives this tab.
  if (bcCaller) record.client = { name: bcCallerLabel(bcCaller), icon: bcCaller.icon || "" };
  record.status = "working";
  record.title = tab.title || record.title || "";
  record.url = tab.url || record.url || "";
  tabs.set(tab.id, record);
  await bcSaveTabs();
  await bcOverlay(tab.id, "show", {
    state: record.state,
    status: record.status,
    client: await bcClientForOverlay(record),
  });
  return record;
}

async function bcTabRecord(tabId) {
  const tabs = await bcLoadTabs();
  return tabs.get(tabId) || null;
}

async function bcAssertToolsmithMayAct(method, tab) {
  if (!BC_USER_BLOCKED.has(method)) return;
  const record = await bcTabRecord(tab.id);
  if (record && record.state === "user") {
    throw new Error(
      `Pengguna sedang mengendalikan tab ${tab.id} sendiri. Tunggu sampai pengguna menekan ` +
        "\"Kembalikan ke Toolsmith\" di tab itu, atau pakai tab lain.",
    );
  }
}

async function bcReleaseAllTabs() {
  const tabs = await bcLoadTabs();
  const ids = [...tabs.keys()];
  tabs.clear();
  await bcSaveTabs();
  await Promise.all(ids.map((id) => bcOverlay(id, "hide")));
}

// Messages from the overlay (via background.js router).
async function bcHandleMessage(message, sender) {
  const tabId = sender && sender.tab && sender.tab.id;
  if (message.type === "toolsmith:browserTakeover" && tabId !== undefined) {
    const tabs = await bcLoadTabs();
    const record = tabs.get(tabId);
    if (!record) return { ok: false, error: "Tab ini tidak sedang dikendalikan." };
    record.state = message.taken ? "user" : "toolsmith";
    await bcSaveTabs();
    await bcLogActivity({
      method: message.taken ? "user.takeover" : "user.release",
      label: message.taken
        ? "Kamu mengambil alih tab"
        : `Kontrol dikembalikan ke ${(record.client && record.client.name) || "Toolsmith"}`,
      tabId,
      title: (sender.tab && sender.tab.title) || record.title || "",
      url: (sender.tab && sender.tab.url) || record.url || "",
      server: record.server,
      ok: true,
    });
    return { ok: true, state: record.state, server: record.server };
  }
  if (message.type === "toolsmith:browserTabState" && tabId !== undefined) {
    const record = await bcTabRecord(tabId);
    return { ok: true, state: record ? record.state : null, server: record ? record.server : "" };
  }
  if (message.type === "toolsmith:browserFocusTab" && message.tabId !== undefined) {
    const tab = await chrome.tabs.update(message.tabId, { active: true });
    if (tab && tab.windowId !== undefined && chrome.windows) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    return { ok: true };
  }
  return { ok: false, error: "Unknown message type" };
}

// Keep the overlay across navigations and reloads, and forget closed tabs.
//
// A reload or navigation replaces the page, frame included. Waiting for
// "complete" leaves the tab without a frame until every image and script
// has loaded, so the frame is put back as soon as the new document exists:
// while the tab is loading it is re-injected right away (injectImmediately)
// every ~120 ms; "show" is idempotent, so extra tries do nothing.
const bcRestoreLoops = new Map(); // tabId -> loop token

async function bcOverlayPayload(record) {
  return { state: record.state, status: record.status || "done", client: await bcClientForOverlay(record) };
}

async function bcRestoreWhileLoading(tabId) {
  const token = {};
  bcRestoreLoops.set(tabId, token);
  const deadline = Date.now() + 15_000;
  while (bcRestoreLoops.get(tabId) === token && Date.now() < deadline) {
    const record = (await bcLoadTabs()).get(tabId);
    if (!record) break;
    await bcOverlay(tabId, "show", await bcOverlayPayload(record), { immediately: true });
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || tab.status === "complete") break;
    await bcSleep(120);
  }
  if (bcRestoreLoops.get(tabId) === token) bcRestoreLoops.delete(tabId);
}

if (chrome.tabs && chrome.tabs.onUpdated && chrome.tabs.onUpdated.addListener) {
  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (changeInfo.status !== "loading" && changeInfo.status !== "complete") return;
    const tabs = await bcLoadTabs();
    const record = tabs.get(tabId);
    if (!record) return;
    if (changeInfo.status === "loading") {
      bcRestoreWhileLoading(tabId);
      return;
    }
    bcRestoreLoops.delete(tabId);
    record.title = (tab && tab.title) || record.title;
    record.url = (tab && tab.url) || record.url;
    await bcSaveTabs();
    await bcOverlay(tabId, "show", await bcOverlayPayload(record));
  });
}
if (chrome.tabs && chrome.tabs.onRemoved && chrome.tabs.onRemoved.addListener) {
  chrome.tabs.onRemoved.addListener(async (tabId) => {
    const tabs = await bcLoadTabs();
    if (tabs.delete(tabId)) await bcSaveTabs();
  });
}
// Turning browser control off hands every tab back.
if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[BROWSER_CONTROL_KEY]) return;
    const next = changes[BROWSER_CONTROL_KEY].newValue;
    if (!next || !next.enabled) bcReleaseAllTabs();
  });
}

// ----------------------------------------------------------------
// Overlay. Serialized into the tab like toolsmithPageAgent, so it
// must be self-contained. Actions: show | status | hide | point |
// click-fx | hide-temp | restore. It shares the isolated world with
// the agent, so it can resolve snapshot refs from window.__toolsmithRefs.
//
// Look: a glowing frame around the viewport with a tab hanging from
// the top edge that names the MCP client driving the page (its icon,
// name, Working…/Selesai, and × to take over).

function toolsmithOverlay(action, payload) {
  var BLUE = "#4A9EFF";
  var HOST_ID = "__toolsmith_overlay__";
  if (typeof document === "undefined" || !document.documentElement ||
      typeof document.documentElement.attachShadow !== "function") {
    return { ok: false, unsupported: true };
  }
  var state = window.__toolsmithOverlay;
  var SVG_NS = "http://www.w3.org/2000/svg";

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function build() {
    var host = document.createElement("div");
    host.id = HOST_ID;
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
    var root = host.attachShadow({ mode: "closed" });
    var style = document.createElement("style");
    style.textContent =
      ":host{all:initial}" +
      "*{box-sizing:border-box;font-family:Inter,ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif}" +
      // Fixed + inset:0 is the layout viewport, which excludes the page's
      // scrollbars (100vw/100vh would run underneath them).
      ".frame{position:fixed;inset:0;width:100%;height:100%;overflow:visible}" +
      ".frame .fill{fill:#0e0f11}" +
      ".frame .line{fill:none;stroke:" + BLUE + ";stroke-width:3;filter:drop-shadow(0 0 2px rgba(74,158,255,1)) drop-shadow(0 0 6px rgba(74,158,255,.95)) drop-shadow(0 0 14px rgba(74,158,255,.6))}" +
      ".frame .halo{fill:none;stroke:rgba(74,158,255,.34);stroke-width:26;filter:blur(14px);will-change:opacity}" +
      "[data-status=working] .frame .line,[data-status=working] .frame .halo{animation:glow 2.6s ease-in-out infinite}" +
      "@keyframes glow{50%{opacity:.8}}" +
      "[data-status=done] .frame .halo{opacity:.55}" +
      // While working the blue light "breathes": a wide, soft layer fades
      // in and out over the base glow, so the light seems to spread inward
      // and recede. Only opacity animates (cheap on a full-screen layer).
      ".frame .spread{fill:none;stroke:rgba(52,140,255,.5);stroke-width:40;filter:blur(14px);opacity:0;will-change:opacity;transition:opacity .6s ease}" +
      "[data-status=working] .frame .spread{animation:spread 2.6s ease-in-out infinite}" +
      "@keyframes spread{0%,100%{opacity:0}50%{opacity:1}}" +
      ".tab{position:fixed;top:0;left:50%;transform:translateX(-50%);height:38px;padding:5px 8px 0 8px;display:flex;align-items:center;gap:8px;" +
      "color:#f5f5f5;font-size:13px;line-height:18px;white-space:nowrap;pointer-events:auto;max-width:min(560px,calc(100vw - 120px))}" +
      ".avatar{width:22px;height:22px;flex:none;border-radius:50%;overflow:hidden;display:grid;place-items:center;font-size:11px;font-weight:700;color:#fff;" +
      "box-shadow:0 0 0 1px rgba(255,255,255,.12)}" +
      ".avatar img{width:100%;height:100%;object-fit:cover;display:block}" +
      ".name{font-weight:600;overflow:hidden;text-overflow:ellipsis;min-width:0}" +
      ".status{color:#a1a1aa;display:inline-flex;align-items:center;gap:5px;flex:none}" +
      ".status .spin{width:9px;height:9px;border-radius:50%;border:1.6px solid rgba(161,161,170,.35);border-top-color:#d4d4d8;animation:spin .8s linear infinite}" +
      ".status .ok{width:9px;height:9px;border-radius:50%;background:#34d399;box-shadow:0 0 0 3px rgba(52,211,153,.18)}" +
      "@keyframes spin{to{transform:rotate(360deg)}}" +
      ".close{all:unset;cursor:pointer;width:22px;height:22px;margin-left:10px;display:grid;place-items:center;border-radius:6px;color:#a1a1aa;font-size:15px;line-height:1}" +
      ".close:hover{background:rgba(255,255,255,.1);color:#fff}" +
      ".hint{position:fixed;left:0;top:0;padding:6px 11px;border-radius:999px;background:rgba(20,20,22,.94);color:#f5f5f5;font-size:12px;font-weight:500;" +
      "border:1px solid rgba(255,255,255,.14);box-shadow:0 6px 18px rgba(0,0,0,.35);opacity:0;transition:opacity .15s;white-space:nowrap}" +
      ".hint.on{opacity:1}" +
      ".cursor{position:fixed;left:0;top:0;width:0;height:0;transition:transform .55s cubic-bezier(.22,.9,.24,1),opacity .2s;opacity:0}" +
      ".cursor.on{opacity:1}" +
      ".cursor svg{position:absolute;left:-2px;top:-2px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.35))}" +
      ".cursor .tag{position:absolute;left:18px;top:18px;padding:2px 7px;border-radius:6px;background:" + BLUE + ";color:#fff;font-size:11px;font-weight:600;white-space:nowrap}" +
      ".ripple{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2px solid " + BLUE + ";animation:ripple .5s ease-out forwards}" +
      "@keyframes ripple{from{transform:scale(.3);opacity:1}to{transform:scale(1.6);opacity:0}}" +
      ".userbar{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);display:flex;align-items:center;gap:10px;padding:6px 6px 6px 12px;border-radius:999px;" +
      "background:rgba(20,20,22,.94);color:#f5f5f5;font-size:12.5px;border:1px solid rgba(255,255,255,.14);box-shadow:0 10px 24px rgba(0,0,0,.35);pointer-events:auto;white-space:nowrap}" +
      ".userbar button{all:unset;cursor:pointer;padding:4px 10px;border-radius:999px;background:#fafafa;color:#171717;font-weight:600;font-size:12px}" +
      ".userbar button:hover{background:#e5e5e5}" +
      "[data-mode=user] .frame,[data-mode=user] .tab,[data-mode=user] .cursor{display:none}" +
      "[data-mode=toolsmith] .userbar{display:none}" +
      "@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}.frame .spread{display:none}}";

    var wrap = el("div", "wrap");
    var frame = document.createElementNS(SVG_NS, "svg");
    frame.setAttribute("class", "frame");
    var halo = document.createElementNS(SVG_NS, "path");
    halo.setAttribute("class", "halo");
    var fill = document.createElementNS(SVG_NS, "path");
    fill.setAttribute("class", "fill");
    var line = document.createElementNS(SVG_NS, "path");
    line.setAttribute("class", "line");
    var spread = document.createElementNS(SVG_NS, "path");
    spread.setAttribute("class", "spread");
    frame.append(spread, halo, fill, line);

    var tab = el("div", "tab");
    var avatar = el("span", "avatar");
    var name = el("span", "name");
    var status = el("span", "status");
    var close = el("button", "close", "×");
    close.type = "button";
    close.title = "Ambil alih tab ini";
    tab.append(avatar, name, status, close);

    var cursor = el("div", "cursor");
    cursor.innerHTML = "<svg width='24' height='24' viewBox='0 0 24 24'><path d='M4 3l15 7.5-6.4 1.9L9.8 19z' fill='" + BLUE +
      "' stroke='#fff' stroke-width='1.6' stroke-linejoin='round'/></svg>";
    var tag = el("span", "tag");
    cursor.appendChild(tag);
    var hint = el("div", "hint", "Klik untuk mengendalikan");
    var userbar = el("div", "userbar");
    var userText = el("span", "", "Kamu mengendalikan tab ini");
    var giveBack = el("button", "");
    giveBack.type = "button";
    userbar.append(userText, giveBack);

    wrap.append(frame, tab, cursor, hint, userbar);
    root.append(style, wrap);
    (document.body || document.documentElement).appendChild(host);

    // Visible area without the page's own scrollbars.
    function viewSize() {
      var de = document.documentElement;
      var w = window.innerWidth, h = window.innerHeight;
      if (de && de.clientWidth) w = Math.min(w, de.clientWidth);
      if (de && de.clientHeight) h = Math.min(h, de.clientHeight);
      return { w: w, h: h };
    }

    var s = {
      view: viewSize,
      host: host, wrap: wrap, tab: tab, avatar: avatar, name: name, status: status,
      cursor: cursor, tag: tag, hint: hint, giveBack: giveBack,
      paths: { spread: spread, halo: halo, fill: fill, line: line },
      mode: "toolsmith", work: "working", client: { name: "Toolsmith", icon: "" },
      x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight * 0.75), hintTimer: 0,
    };

    // Frame outline with a notch hanging from the top edge that holds
    // the client tab: straight edges, rounded corners, concave "ears".
    s.draw = function () {
      var view = s.view();
      var W = view.w, H = view.h;
      var m = 5, r = 12, er = 12, nr = 13;
      var w = Math.min(s.tab.offsetWidth + 16, W - 2 * (m + r + er) - 8);
      var h = 38;
      var x1 = W / 2 - w / 2, x2 = W / 2 + w / 2;
      var d = "M " + m + " " + (m + r) + " A " + r + " " + r + " 0 0 1 " + (m + r) + " " + m +
        " L " + (x1 - er) + " " + m + " A " + er + " " + er + " 0 0 1 " + x1 + " " + (m + er) +
        " L " + x1 + " " + (h - nr) + " A " + nr + " " + nr + " 0 0 0 " + (x1 + nr) + " " + h +
        " L " + (x2 - nr) + " " + h + " A " + nr + " " + nr + " 0 0 0 " + x2 + " " + (h - nr) +
        " L " + x2 + " " + (m + er) + " A " + er + " " + er + " 0 0 1 " + (x2 + er) + " " + m +
        " L " + (W - m - r) + " " + m + " A " + r + " " + r + " 0 0 1 " + (W - m) + " " + (m + r) +
        " L " + (W - m) + " " + (H - m - r) + " A " + r + " " + r + " 0 0 1 " + (W - m - r) + " " + (H - m) +
        " L " + (m + r) + " " + (H - m) + " A " + r + " " + r + " 0 0 1 " + m + " " + (H - m - r) + " Z";
      var notch = "M " + (x1 - er) + " 0 L " + (x1 - er) + " " + m + " A " + er + " " + er + " 0 0 1 " + x1 + " " + (m + er) +
        " L " + x1 + " " + (h - nr) + " A " + nr + " " + nr + " 0 0 0 " + (x1 + nr) + " " + h +
        " L " + (x2 - nr) + " " + h + " A " + nr + " " + nr + " 0 0 0 " + x2 + " " + (h - nr) +
        " L " + x2 + " " + (m + er) + " A " + er + " " + er + " 0 0 1 " + (x2 + er) + " " + m +
        " L " + (x2 + er) + " 0 Z";
      s.paths.line.setAttribute("d", d);
      s.paths.halo.setAttribute("d", d);
      s.paths.spread.setAttribute("d", d);
      s.paths.fill.setAttribute("d", notch);
    };
    window.addEventListener("resize", s.draw);
    if (typeof ResizeObserver === "function") {
      var observer = new ResizeObserver(s.draw);
      observer.observe(tab);
      // A scrollbar appearing or disappearing changes the root's client
      // width without a window resize.
      if (document.documentElement) observer.observe(document.documentElement);
    }

    function insideOverlay(event) {
      var path = event.composedPath ? event.composedPath() : [];
      return path.indexOf(host) >= 0;
    }
    function send(taken) {
      try {
        chrome.runtime.sendMessage({ type: "toolsmith:browserTakeover", taken: taken });
      } catch (e) {
        // Extension reloaded: nothing to tell.
      }
    }
    function takeOver() {
      s.setMode("user");
      send(true);
      s.hint.classList.remove("on");
    }
    close.addEventListener("click", function (event) {
      event.stopPropagation();
      takeOver();
    });
    giveBack.addEventListener("click", function (event) {
      event.stopPropagation();
      s.setMode("toolsmith");
      send(false);
    });

    // While the client holds the tab, a real click anywhere takes it
    // over instead of reaching the page. Synthetic agent events are
    // not trusted and pass through untouched.
    var swallow = function (event) {
      if (!event.isTrusted || s.mode !== "toolsmith" || insideOverlay(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === "click") takeOver();
    };
    ["pointerdown", "mousedown", "mouseup", "click", "dblclick", "contextmenu"].forEach(function (type) {
      window.addEventListener(type, swallow, true);
    });
    window.addEventListener("mousemove", function (event) {
      if (!event.isTrusted || s.mode !== "toolsmith" || insideOverlay(event)) {
        s.hint.classList.remove("on");
        return;
      }
      var view = s.view();
      var x = Math.min(event.clientX + 14, view.w - 180);
      var y = Math.min(event.clientY + 16, view.h - 36);
      s.hint.style.transform = "translate(" + x + "px," + y + "px)";
      s.hint.classList.add("on");
      clearTimeout(s.hintTimer);
      s.hintTimer = setTimeout(function () { s.hint.classList.remove("on"); }, 1400);
    }, true);
    document.addEventListener("mouseleave", function () { s.hint.classList.remove("on"); });

    s.setMode = function (mode) {
      s.mode = mode === "user" ? "user" : "toolsmith";
      s.wrap.setAttribute("data-mode", s.mode);
    };
    s.setWork = function (work) {
      s.work = work === "done" ? "done" : "working";
      s.wrap.setAttribute("data-status", s.work);
      s.status.textContent = "";
      s.status.appendChild(el("span", s.work === "done" ? "ok" : "spin"));
      s.status.appendChild(document.createTextNode(s.work === "done" ? "Selesai" : "Working…"));
    };
    s.setClient = function (client) {
      var label = (client && client.name) || "Toolsmith";
      s.client = { name: label, icon: (client && client.icon) || "" };
      s.name.textContent = label;
      s.tag.textContent = label;
      s.giveBack.textContent = "Kembalikan ke " + label;
      s.avatar.textContent = "";
      s.avatar.style.background = "";
      var initials = function () {
        var hue = 0;
        for (var i = 0; i < label.length; i++) hue = (hue * 31 + label.charCodeAt(i)) % 360;
        s.avatar.textContent = label.trim().charAt(0).toUpperCase() || "T";
        s.avatar.style.background = "hsl(" + hue + " 55% 42%)";
      };
      if (s.client.icon) {
        var img = document.createElement("img");
        img.alt = "";
        img.referrerPolicy = "no-referrer";
        img.onerror = function () { img.remove(); initials(); };
        img.src = s.client.icon;
        s.avatar.appendChild(img);
      } else {
        initials();
      }
      s.draw();
    };
    window.__toolsmithOverlay = s;
    return s;
  }

  function ensure() {
    if (state && state.host.isConnected) return state;
    if (state && !state.host.isConnected) {
      (document.body || document.documentElement).appendChild(state.host);
      return state;
    }
    state = build();
    return state;
  }

  function moveCursor(s, x, y) {
    s.x = x;
    s.y = y;
    s.cursor.classList.add("on");
    s.cursor.style.transform = "translate(" + Math.round(x) + "px," + Math.round(y) + "px)";
  }

  if (action === "hide") {
    if (state) {
      state.host.remove();
      window.__toolsmithOverlay = null;
    }
    return { ok: true };
  }
  if (action === "hide-temp") {
    if (!state) return { ok: true };
    state.host.style.visibility = "hidden";
    // Resolve once the hidden overlay has actually been painted.
    if (typeof requestAnimationFrame !== "function") return { ok: true };
    return new Promise(function (resolve) {
      requestAnimationFrame(function () {
        requestAnimationFrame(function () { resolve({ ok: true }); });
      });
    });
  }
  if (action === "restore") {
    if (state) state.host.style.visibility = "";
    return { ok: true };
  }

  var s = ensure();
  if (action === "show") {
    s.setClient(payload.client || { name: payload.server || "" });
    s.setMode(payload.state);
    s.setWork(payload.status || "working");
    s.draw();
    return { ok: true, mode: s.mode };
  }
  if (action === "status") {
    s.setWork(payload.status);
    return { ok: true };
  }
  if (action === "point") {
    // Glide the virtual cursor to a snapshot ref, then resolve.
    var refs = window.__toolsmithRefs || {};
    var target = refs[payload.ref];
    if (!target || !target.isConnected || s.mode === "user") return { ok: true, skipped: true };
    try {
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch (e) {
      // Older pages: keep current scroll.
    }
    var rect = target.getBoundingClientRect();
    var x = rect.left + Math.min(rect.width / 2, Math.max(8, rect.width - 8));
    var y = rect.top + Math.min(rect.height / 2, Math.max(8, rect.height - 8));
    if (!s.cursor.classList.contains("on")) {
      // First appearance: start from the previous spot, no glide.
      s.cursor.style.transition = "none";
      moveCursor(s, s.x, s.y);
      void s.cursor.offsetWidth;
      s.cursor.style.transition = "";
    }
    moveCursor(s, x, y);
    return new Promise(function (resolve) {
      setTimeout(function () { resolve({ ok: true, x: x, y: y }); }, 580);
    });
  }
  if (action === "click-fx") {
    var ripple = el("div", "ripple");
    ripple.style.left = s.x + "px";
    ripple.style.top = s.y + "px";
    s.wrap.appendChild(ripple);
    setTimeout(function () { ripple.remove(); }, 600);
    return { ok: true };
  }
  return { ok: false, error: "Aksi overlay tidak dikenal: " + action };
}
