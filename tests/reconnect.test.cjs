// Recovery from the ways a working server "disconnects":
// dropped MCP sessions (idle timeout / server restart), expired
// access tokens, and parallel refreshes of a single-use token.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { createContext, runInContext } = require("node:vm");

const ORIGIN = "https://mcp.example";

function load({ server, mcp, token }) {
  let stored = { servers: [server] };
  let handleMessage;
  const calls = { refresh: [], mcp: [] };
  const context = createContext({
    URL,
    URLSearchParams,
    Response,
    TypeError,
    setTimeout: (fn) => fn(),
    chrome: {
      runtime: { onMessage: { addListener: (listener) => { handleMessage = listener; } } },
      storage: {
        local: {
          get: async () => structuredClone(stored),
          set: async (value) => { stored = { ...stored, ...structuredClone(value) }; },
        },
      },
    },
    async fetch(url, options) {
      const path = new URL(url).pathname;
      if (path === "/.well-known/oauth-authorization-server") {
        return Response.json({ token_endpoint: `${ORIGIN}/oauth/token` });
      }
      if (path === "/oauth/token") {
        const refresh = options.body.get("refresh_token");
        calls.refresh.push(refresh);
        // Let parallel callers pile up before answering.
        await new Promise((resolve) => setImmediate(resolve));
        return token(refresh, calls.refresh.length);
      }
      const body = JSON.parse(options.body);
      calls.mcp.push({ method: body.method, session: options.headers["Mcp-Session-Id"], auth: options.headers.Authorization });
      return mcp(body, options.headers, calls);
    },
  });
  runInContext(readFileSync(join(__dirname, "../background.js"), "utf8"), context);
  const send = (message) => new Promise((resolve) => handleMessage(message, {}, resolve));
  return { send, calls, stored: () => stored };
}

const oauthServer = (oauth) => ({ id: "srv", url: `${ORIGIN}/mcp`, authMethod: "oauth", oauth });

function okMcp(body, sessionId = "s1") {
  if (body.method === "initialize") {
    return Response.json({ jsonrpc: "2.0", id: body.id, result: {} }, { headers: { "Mcp-Session-Id": sessionId } });
  }
  if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
  if (body.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "read" }] } });
  return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } });
}

test("a session the server dropped (404) is replaced transparently", async () => {
  let sessionCounter = 0;
  let dropped = false;
  const env = load({
    server: oauthServer({ accessToken: "a1", refreshToken: "r1", expiresAt: Date.now() + 3_600_000 }),
    token: () => { throw new Error("no refresh expected"); },
    mcp(body, headers) {
      if (body.method === "initialize") return okMcp(body, `s${++sessionCounter}`);
      if (headers["Mcp-Session-Id"] === "s1" && dropped) {
        return Response.json({ jsonrpc: "2.0", error: { code: -32001, message: "Unknown MCP session" }, id: null }, { status: 404 });
      }
      return okMcp(body);
    },
  });
  assert.equal((await env.send({ type: "toolsmith:status", serverId: "srv" })).ok, true);
  dropped = true; // idle timeout or server restart
  const status = await env.send({ type: "toolsmith:status", serverId: "srv" });
  assert.equal(status.ok, true, status.error);
  const call = await env.send({ type: "toolsmith:callTool", serverId: "srv", name: "read", arguments: {} });
  assert.equal(call.ok, true, call.error);
  assert.equal(sessionCounter, 2);
});

test("a 401 refreshes the access token once and retries", async () => {
  const env = load({
    server: oauthServer({ accessToken: "old", refreshToken: "r1", clientId: "cid", expiresAt: Date.now() + 3_600_000 }),
    token: () => Response.json({ access_token: "new", refresh_token: "r2", expires_in: 3600 }),
    mcp(body, headers) {
      if (headers.Authorization !== "Bearer new") return Response.json({ error: "Unauthorized" }, { status: 401 });
      return okMcp(body);
    },
  });
  const call = await env.send({ type: "toolsmith:callTool", serverId: "srv", name: "read", arguments: {} });
  assert.equal(call.ok, true, call.error);
  assert.deepEqual(env.calls.refresh, ["r1"]);
  assert.equal(env.stored().servers[0].oauth.refreshToken, "r2");
});

test("parallel callers with an expired token share one refresh", async () => {
  const env = load({
    server: oauthServer({ accessToken: "old", refreshToken: "r1", clientId: "cid", expiresAt: Date.now() - 1 }),
    // Single-use refresh tokens: a second use of r1 would fail.
    token: (refresh, n) => (refresh === "r1" && n === 1
      ? Response.json({ access_token: "new", refresh_token: "r2", expires_in: 3600 })
      : Response.json({ error: "invalid_grant" }, { status: 400 })),
    mcp(body, headers) {
      if (headers.Authorization !== "Bearer new") return Response.json({ error: "Unauthorized" }, { status: 401 });
      return okMcp(body);
    },
  });
  const results = await Promise.all([
    env.send({ type: "toolsmith:status", serverId: "srv" }),
    env.send({ type: "toolsmith:listTools", serverId: "srv" }),
    env.send({ type: "toolsmith:callTool", serverId: "srv", name: "read", arguments: {} }),
  ]);
  for (const result of results) assert.equal(result.ok, true, result.error);
  assert.deepEqual(env.calls.refresh, ["r1"]);
});

test("a revoked login says to reconnect instead of a bare HTTP code", async () => {
  const env = load({
    server: oauthServer({ accessToken: "old", refreshToken: "r1", clientId: "cid", expiresAt: Date.now() + 3_600_000 }),
    token: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    mcp: () => Response.json({ error: "Unauthorized" }, { status: 401 }),
  });
  const status = await env.send({ type: "toolsmith:status", serverId: "srv" });
  assert.equal(status.ok, false);
  assert.match(status.error, /Hubungkan ulang/);
  // The stored login is kept: a later successful refresh can still recover.
  assert.equal(env.stored().servers[0].oauth.refreshToken, "r1");
});

test("tool calls are not re-sent after a network error", async () => {
  let attempts = 0;
  const env = load({
    server: oauthServer({ accessToken: "a1", refreshToken: "r1", expiresAt: Date.now() + 3_600_000 }),
    token: () => { throw new Error("no refresh expected"); },
    mcp(body) {
      if (body.method === "tools/call") {
        attempts += 1;
        throw new TypeError("Failed to fetch");
      }
      return okMcp(body);
    },
  });
  const call = await env.send({ type: "toolsmith:callTool", serverId: "srv", name: "bash", arguments: {} });
  assert.equal(call.ok, false);
  assert.equal(attempts, 1);
  assert.match(call.error, /tidak bisa dihubungi/);
});
