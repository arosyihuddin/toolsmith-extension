// Toolsmith extension - background service worker.
//
// Multi-server MCP client: every configured server keeps its own
// MCP session and credentials (OAuth
// tokens or a manually pasted bearer token, stored on the server
// record itself in chrome.storage.local under "servers").

const rpcIdCounter = { n: 0 };
const sessions = new Map();

// ----------------------------------------------------------------
// Server storage

async function getServers() {
  const { servers } = await chrome.storage.local.get({ servers: [] });
  return servers;
}

async function setServers(list) {
  await chrome.storage.local.set({ servers: list });
}

async function getServer(id) {
  const servers = await getServers();
  return servers.find((s) => s.id === id) || null;
}

async function updateServer(id, fn) {
  const servers = await getServers();
  const index = servers.findIndex((s) => s.id === id);
  if (index < 0) return null;
  fn(servers[index]);
  await setServers(servers);
  return servers[index];
}

function genId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return "srv_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomString(length) {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Base64Url(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return base64Url(new Uint8Array(digest));
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// One-time migration from the pre-multi-server single-serverUrl
// settings into a servers[] entry.
async function migrateLegacy() {
  const stored = await chrome.storage.local.get({
    servers: [],
    serverUrl: "",
    authMethod: "",
    token: "",
    oauth: null,
  });
  if (stored.servers.length || !stored.serverUrl) return;
  await setServers([
    {
      id: genId(),
      url: stored.serverUrl,
      label: "",
      authMethod: stored.authMethod === "bearer" ? "bearer" : "oauth",
      token: stored.token || "",
      oauth: stored.oauth || null,
    },
  ]);
  await chrome.storage.local.remove(["serverUrl", "authMethod", "token", "oauth"]);
}

// ----------------------------------------------------------------
// Credentials

const LOGIN_EXPIRED =
  "Login OAuth kedaluwarsa. Buka Pengaturan lalu klik Hubungkan ulang.";
const LOGIN_MISSING = "Server belum login. Buka Pengaturan lalu klik Hubungkan.";

async function bearerFor(server) {
  if (!server) return "";
  // Callers may hold a record read before a refresh elsewhere;
  // always work from the stored one so a rotated token is used.
  const latest = (server.id && (await getServer(server.id))) || server;
  if (latest.authMethod === "bearer") return latest.token || "";
  const oauth = latest.oauth;
  if (!oauth || !oauth.accessToken) return "";
  // Refresh silently when the access token is (nearly) expired.
  if (oauth.refreshToken && oauth.expiresAt && Date.now() > oauth.expiresAt - 60_000) {
    try {
      return await refreshServerToken(latest.id);
    } catch {
      // A 401 on the call retries the refresh and reports clearly.
    }
  }
  return oauth.accessToken;
}

// The server's refresh tokens are single-use. Parallel callers
// (popup probes, tool calls, browser control) must share one
// refresh per server, or all but the first send an already-spent
// token and the login looks broken.
const refreshFlights = new Map();

function refreshServerToken(serverOrId) {
  const id = typeof serverOrId === "string" ? serverOrId : serverOrId && serverOrId.id;
  if (refreshFlights.has(id)) return refreshFlights.get(id);
  const flight = (async () => {
    const server = await getServer(id);
    if (!server) throw new Error("Server tidak ditemukan.");
    const used = server.oauth && server.oauth.refreshToken;
    if (!used) throw new Error(server.oauth && server.oauth.accessToken ? LOGIN_EXPIRED : LOGIN_MISSING);
    const discovery = await discoverServer(server);
    const response = await fetch(discovery.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: used,
        client_id: server.oauth.clientId || "",
      }),
    });
    if (!response.ok) {
      // Someone else may have rotated it in the meantime.
      const latest = await getServer(id);
      if (latest && latest.oauth && latest.oauth.refreshToken && latest.oauth.refreshToken !== used) {
        return latest.oauth.accessToken;
      }
      if (response.status >= 500) throw new Error(`Server gagal memperbarui token (HTTP ${response.status}).`);
      throw new Error(LOGIN_EXPIRED);
    }
    const data = await response.json();
    await updateServer(id, (s) => {
      s.oauth = {
        ...(s.oauth || {}),
        accessToken: data.access_token,
        expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : 0,
      };
      if (data.refresh_token) s.oauth.refreshToken = data.refresh_token;
    });
    return data.access_token;
  })().finally(() => refreshFlights.delete(id));
  refreshFlights.set(id, flight);
  return flight;
}

// OAuth discovery + dynamic client registration for one server.
async function discoverServer(server) {
  const origin = originOf(server.url);
  const response = await fetch(`${origin}/.well-known/oauth-authorization-server`);
  if (!response.ok) {
    throw new Error(
      `Server tidak menyediakan OAuth (discovery HTTP ${response.status}). Gunakan token manual di Pengaturan.`,
    );
  }
  return response.json();
}

async function connectOAuth(serverId) {
  const server = await getServer(serverId);
  if (!server) throw new Error("Server tidak ditemukan.");
  const discovery = await discoverServer(server);

  const redirectUri = chrome.identity.getRedirectURL("oauth");
  const verifier = randomString(64);
  const challenge = await sha256Base64Url(verifier);
  const state = randomString(24);

  // Reuse the dynamically registered client across reconnects,
  // but only when its redirect URI still matches: the extension
  // id can change across loads, which silently invalidates an
  // old registration on exact-match servers.
  let clientId = server.oauth && server.oauth.clientId;
  if (clientId && server.oauth.redirectUri !== redirectUri) {
    clientId = null;
  }
  if (!clientId) {
    const reg = await fetch(discovery.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Toolsmith Extension",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: "mcp:tools",
      }),
    });
    if (!reg.ok) throw new Error(`Registrasi klien OAuth gagal (HTTP ${reg.status})`);
    const data = await reg.json();
    clientId = data.client_id;
    await updateServer(serverId, (s) => {
      s.oauth = { ...(s.oauth || {}), clientId, redirectUri };
    });
  }

  const authorizeUrl = new URL(discovery.authorization_endpoint);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "mcp:tools");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", server.url);

  const redirect = await chrome.identity.launchWebAuthFlow({
    url: authorizeUrl.toString(),
    interactive: true,
  });
  if (!redirect) throw new Error("Alur login dibatalkan.");
  const callback = new URL(redirect);
  if (callback.searchParams.get("state") !== state) {
    throw new Error("State OAuth tidak cocok; login ditolak.");
  }
  const error = callback.searchParams.get("error");
  if (error) throw new Error(`Server menolak otorisasi: ${error}`);
  const code = callback.searchParams.get("code");
  if (!code) throw new Error("Server tidak mengembalikan kode otorisasi.");

  const tokenRes = await fetch(discovery.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: server.url,
    }),
  });
  if (!tokenRes.ok) throw new Error(`Pertukaran token gagal (HTTP ${tokenRes.status})`);
  const tokens = await tokenRes.json();
  await updateServer(serverId, (s) => {
    s.oauth = {
      ...(s.oauth || {}),
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || (s.oauth && s.oauth.refreshToken) || null,
      expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : 0,
    };
  });
  sessions.delete(serverId);
  return { mode: "oauth" };
}

async function disconnectServer(serverId) {
  const server = await getServer(serverId);
  if (!server) return;
  // Best-effort revocation of the OAuth tokens.
  if (server.oauth && (server.oauth.accessToken || server.oauth.refreshToken)) {
    try {
      const discovery = await discoverServer(server);
      if (discovery.revocation_endpoint) {
        await fetch(discovery.revocation_endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            token: server.oauth.refreshToken || server.oauth.accessToken,
            client_id: server.oauth.clientId || "",
          }),
        });
      }
    } catch {
      // Revocation is best-effort; local cleanup proceeds regardless.
    }
  }
  await updateServer(serverId, (s) => {
    s.oauth = null;
  });
  sessions.delete(server.id);
}

async function ensureSession(server) {
  const current = sessions.get(server.id);
  if (current?.url === server.url && current.authMethod === server.authMethod &&
      current.token === server.token && current.clientId === server.oauth?.clientId) {
    return current.ready;
  }
  const session = { url: server.url, authMethod: server.authMethod, token: server.token, clientId: server.oauth?.clientId };
  session.ready = (async () => {
    await rpc(server, session, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "toolsmith-extension", version: "0.4.1" },
    });
    await rpc(server, session, "notifications/initialized", {}, { notification: true });
    return session;
  })();
  sessions.set(server.id, session);
  try {
    return await session.ready;
  } catch (error) {
    if (sessions.get(server.id) === session) sessions.delete(server.id);
    throw error;
  }
}

async function rpc(server, session, method, params, opts = {}) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const bearer = await bearerFor(server);
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (session.id) headers["Mcp-Session-Id"] = session.id;

  const body = { jsonrpc: "2.0", method };
  if (!opts.notification) {
    body.params = params;
    body.id = ++rpcIdCounter.n;
  }

  const response = await fetch(server.url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    let detail = "";
    try {
      const data = await response.json();
      detail = (data && (data.error?.message || data.error_description || data.error)) || "";
    } catch {
      // Body is optional.
    }
    const error = new Error(`MCP HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
    error.status = response.status;
    throw error;
  }

  const sid = response.headers.get("Mcp-Session-Id");
  if (sid) session.id = sid;

  // Notifications have no id: any result means success.
  if (opts.notification) return null;

  const contentType = response.headers.get("content-type") || "";
  let message;
  if (contentType.includes("text/event-stream")) {
    const text = await response.text();
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      try {
        const msg = JSON.parse(line.slice(5).trim());
        if (msg.id === body.id) message = msg;
      } catch {
        // Keep scanning; SSE streams carry notifications too.
      }
    }
  } else {
    message = await response.json();
  }
  if (!message) throw new Error("Empty MCP response");
  if (message.error) {
    throw new Error(`MCP error ${message.error.code}: ${message.error.message}`);
  }
  return message.result;
}

// Initialize + list tools for one server (used by options/popup).
async function listToolsFor(server) {
  const result = await withSession(server, (session) => rpc(server, session, "tools/list", {}));
  return result.tools || [];
}

function toolResultToText(result) {
  if (!result) return "";
  const parts = [];
  for (const item of result.content || []) {
    if (item.type === "text") parts.push(item.text);
    else parts.push(`[${item.type} content]`);
  }
  return parts.join("\n");
}

// ----------------------------------------------------------------
// Message router

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (message.type === "toolsmith:servers") {
        // Plain list for the pickers: id, url and label only.
        const servers = await getServers();
        sendResponse({
          ok: true,
          servers: servers.map((s) => ({ id: s.id, url: s.url, label: s.label || "" })),
        });
      } else if (message.type === "toolsmith:saveServer") {
        const { server } = message;
        const servers = await getServers();
        const clean = {
          id: server.id || genId(),
          url: (server.url || "").trim(),
          label: server.label || "",
          authMethod: server.authMethod === "bearer" ? "bearer" : "oauth",
          token: server.token || "",
          oauth: null,
        };
        const index = servers.findIndex((s) => s.id === clean.id);
        if (index >= 0) {
          // Keep existing OAuth registration when the URL is unchanged.
          const sameUrl = servers[index].url === clean.url;
          clean.oauth = sameUrl ? servers[index].oauth || null : null;
          servers[index] = clean;
        } else {
          servers.push(clean);
        }
        await setServers(servers);
        sendResponse({ ok: true, id: clean.id });
      } else if (message.type === "toolsmith:removeServer") {
        const servers = await getServers();
        await setServers(servers.filter((s) => s.id !== message.id));
        sendResponse({ ok: true });
      } else if (message.type === "toolsmith:status") {
        const server = await getServer(message.serverId);
        if (!server) {
          sendResponse({ ok: false, error: "Server tidak ditemukan." });
          return;
        }
        try {
          const tools = await listToolsFor(server);
          sendResponse({ ok: true, state: "connected", serverInfo: server, toolCount: tools.length });
        } catch (err) {
          sendResponse({ ok: false, error: String((err && err.message) || err) });
        }
      } else if (message.type === "toolsmith:listTools") {
        const server = await getServer(message.serverId);
        if (!server) {
          sendResponse({ ok: false, error: "Server tidak ditemukan." });
          return;
        }
        const tools = await listToolsFor(server);
        sendResponse({ ok: true, tools });
      } else if (message.type === "toolsmith:callTool") {
        const server = await getServer(message.serverId);
        if (!server) {
          sendResponse({ ok: false, error: "Server tidak ditemukan." });
          return;
        }
        if (message.serverUrl && message.serverUrl !== server.url) {
          sendResponse({ ok: false, error: "Alamat server berubah. Matikan lalu nyalakan Toolsmith di chat ini." });
          return;
        }
        const result = await withSession(server, (session) =>
          rpc(server, session, "tools/call", {
            name: message.name,
            arguments: message.arguments || {},
          }),
        { idempotent: false });
        sendResponse({
          ok: true,
          isError: Boolean(result && result.isError),
          text: toolResultToText(result),
        });
      } else if (message.type === "toolsmith:connect") {
        const result = await connectOAuth(message.serverId);
        sendResponse({ ok: true, mode: result.mode });
      } else if (message.type === "toolsmith:disconnect") {
        await disconnectServer(message.serverId);
        sendResponse({ ok: true });
      } else if (String(message.type).startsWith("toolsmith:browser") &&
          typeof bcHandleMessage === "function") {
        // Browser-control messages (take over / hand back a tab).
        sendResponse(await bcHandleMessage(message, _sender));
      } else {
        sendResponse({ ok: false, error: "Unknown message type" });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String((err && err.message) || err) });
    }
  })();
  return true; // Async response.
});

// Recover from the usual reasons a working server "disconnects":
// - 404 Unknown MCP session: the server dropped the session (idle
//   for an hour, or the server restarted). Start a new one.
// - 401: the access token expired or was rotated. Refresh it once.
// - Network error on a read-only call: the server is restarting.
// Each cause is retried at most once; nothing here re-sends a
// tools/call the server may already have run.
async function withSession(server, fn, { idempotent = true } = {}) {
  let refreshed = false;
  let renewed = false;
  let waited = false;
  for (;;) {
    let session;
    try {
      session = await ensureSession(server);
      return await fn(session);
    } catch (err) {
      if (session && sessions.get(server.id) === session) sessions.delete(server.id);
      const status = err && err.status;
      const message = String((err && err.message) || err);
      if (status === 401 && server.authMethod !== "bearer" && !refreshed) {
        refreshed = true;
        await refreshServerToken(server.id);
        continue;
      }
      if (status === 401) {
        throw new Error(server.authMethod === "bearer"
          ? "Token API ditolak server. Periksa token di Pengaturan."
          : LOGIN_EXPIRED);
      }
      if ((status === 404 || /session/i.test(message)) && !renewed) {
        renewed = true;
        continue;
      }
      if (err instanceof TypeError && idempotent && !waited) {
        waited = true;
        await new Promise((resolve) => (typeof setTimeout === "function" ? setTimeout(resolve, 1_000) : resolve()));
        continue;
      }
      if (err instanceof TypeError) {
        throw new Error("Server tidak bisa dihubungi. Pastikan server menyala dan URL-nya benar.");
      }
      throw err;
    }
  }
}

// Browser control (opt-in, default off): shares this scope's
// server helpers (getServers, getServer, bearerFor, originOf).
// Guarded so non-service-worker contexts (tests) can load this file.
if (typeof importScripts === "function") importScripts("browser-control.js");
