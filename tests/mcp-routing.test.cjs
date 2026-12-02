const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { createContext, runInContext } = require("node:vm");

const root = join(__dirname, "..");
const servers = [
  { id: "local", label: "PC Rumah", url: "https://mcp.example/local" },
  { id: "vps", label: "VPS", url: "https://mcp.example/vps" },
];

test("chat mentions route tools and keep same-named approvals scoped to their server", async () => {
  const requests = [];
  const approvals = [];
  const chat = "gemini.google.com/app/test";
  const stored = { armedChats: {} };
  const context = createContext({
    URL,
    location: { hostname: "gemini.google.com", host: "gemini.google.com", pathname: "/app/test" },
    document: { readyState: "loading", addEventListener() {} },
    chrome: {
      storage: {
        onChanged: { addListener() {} },
        local: {
          get: async (key) => typeof key === "string" ? { [key]: stored[key] } : key,
          set: async (value) => Object.assign(stored, value),
        },
      },
      runtime: {
        sendMessage(message, reply) {
          requests.push(message);
          if (message.type === "toolsmith:servers") return reply({ ok: true, servers });
          if (message.type === "toolsmith:listTools") {
            return reply({ ok: true, tools: [{ name: "edit" }] });
          }
          if (message.type === "toolsmith:callTool") return reply({ ok: true, text: message.serverId });
          throw new Error(`Unexpected message ${message.type}`);
        },
      },
    },
    approve: (call) => {
      approvals.push(call.name);
      return "session";
    },
  });
  const run = (code) => runInContext(code, context);
  run(readFileSync(join(root, "chat-sites.js"), "utf8"));
  run(readFileSync(join(root, "server-aliases.js"), "utf8"));
  run(readFileSync(join(root, "content.js"), "utf8"));
  run(`
    let setupPrompt;
    let draft;
    let reminder;
    injectUserMessage = async (text) => { setupPrompt = text; return true; };
    lastModelResponseText = () => '';
    askApproval = async (call) => approve(call);
    isGenerating = () => false;
    findEditor = () => ({});
    editorText = () => draft;
    appendToEditor = (text) => { reminder = text; };
    function sendDraft(text) {
      draft = text;
      maybeAppendReminder();
      return reminder;
    }
    function respondWith(name) {
      const call = extractToolCall(JSON.stringify({ name, arguments: {} }));
      return executeToolCall(call);
    }
  `);

  await run("toggleToolsmith()");
  assert.match(run("setupPrompt"), /@pc-rumah\/edit/);
  assert.match(run("setupPrompt"), /@vps\/edit/);
  assert.deepEqual(requests.filter(({ type }) => type === "toolsmith:listTools").map(({ serverId }) => serverId), ["local", "vps"]);

  assert.match(run('sendDraft("Periksa @PC-RUMAH.")'), /Server untuk pesan ini: @pc-rumah\./);
  assert.equal((await run('respondWith("@vps/edit")')).isError, true);
  assert.equal((await run('respondWith("edit")')).isError, true);
  assert.equal((await run('respondWith("@pc-rumah/edit")')).text, "local");

  run('sendDraft("Bandingkan @pc-rumah dan @vps.")');
  assert.equal((await run('respondWith("@pc-rumah/edit")')).text, "local");
  assert.equal((await run('respondWith("@vps/edit")')).text, "vps");
  assert.deepEqual(approvals, ["@pc-rumah/edit", "@vps/edit"]);
  assert.deepEqual(Array.from(stored.armedChats[chat].approvedTools), ["local:edit", "vps:edit"]);

  assert.match(run('sendDraft("Kirim ke user@vps.example")'), /minta pengguna memilih server/);
  assert.equal((await run('respondWith("@vps/edit")')).isError, true);
  assert.equal(requests.filter(({ type }) => type === "toolsmith:callTool").length, 3);
  assert.equal(run('mentionedServers("cek disk", state.arm.servers.slice(0, 1)).has("pc-rumah")'), true);
  assert.equal(run('mentionedServers("@typo cek disk", state.arm.servers.slice(0, 1)).size'), 0);

  run("state.armed = false; state.arm = null;");
  await run("restoreArmedState()");
  assert.equal(run("state.armed"), true);
  assert.equal((await run('respondWith("@vps/edit")')).isError, true);
  run('sendDraft("@vps lanjutkan")');
  assert.equal((await run('respondWith("@vps/edit")')).text, "vps");
  assert.equal(approvals.length, 2);
});

test("MCP endpoints on one origin initialize and retain separate sessions", async () => {
  let handleMessage;
  const initialized = [];
  const context = createContext({
    URL,
    chrome: {
      runtime: { onMessage: { addListener: (listener) => { handleMessage = listener; } } },
      storage: { local: { get: async () => ({ servers }) } },
    },
    async fetch(url, { body, headers }) {
      const { method, id } = JSON.parse(body);
      const sessionId = new URL(url).pathname.slice(1);
      if (method === "initialize") {
        initialized.push(sessionId);
        assert.equal(headers["Mcp-Session-Id"], undefined);
        return Response.json({ id, result: {} }, { headers: { "Mcp-Session-Id": sessionId } });
      }
      assert.equal(headers["Mcp-Session-Id"], sessionId);
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      assert.equal(method, "tools/list");
      return Response.json({ id, result: { tools: [{ name: sessionId }] } });
    },
  });
  runInContext(readFileSync(join(root, "background.js"), "utf8"), context);
  const list = (serverId) => new Promise((resolve) => {
    handleMessage({ type: "toolsmith:listTools", serverId }, {}, resolve);
  });

  const results = await Promise.all([list("local"), list("vps"), list("local")]);
  assert.deepEqual(results.map((result) => {
    assert.equal(result.ok, true, result.error);
    return result.tools[0].name;
  }), ["local", "vps", "local"]);
  assert.deepEqual(initialized.sort(), ["local", "vps"]);
});
