const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { createContext, runInContext } = require("node:vm");

const root = join(__dirname, "..");
const read = (name) => readFileSync(join(root, name), "utf8");

// ----------------------------------------------------------------
// Fake DOM (just enough for the page agent)

class FakeText {
  constructor(text) {
    this.nodeType = 3;
    this.textContent = text;
    this.parentNode = null;
  }
}

class FakeElement {
  constructor(tag, attrs = {}, children = []) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attributes = { ...attrs };
    this.childNodes = [];
    this.parentNode = null;
    this.ownerDocument = null;
    this.style = attrs.style || {};
    this.hidden = Boolean(attrs.hidden);
    this.disabled = Boolean(attrs.disabled);
    this.checked = Boolean(attrs.checked);
    this.selected = Boolean(attrs.selected);
    this.readOnly = Boolean(attrs.readonly);
    this.isContentEditable = Boolean(attrs.contenteditable);
    this.events = [];
    this.listeners = {};
    this.scrolled = false;
    this.submitted = false;
    this._value = attrs.value === undefined ? "" : String(attrs.value);
    this.selectionStart = this._value.length;
    this.selectionEnd = this._value.length;
    this.eventDetails = [];
    for (const child of children) this.append(child);
  }
  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }
  get textContent() {
    return this.childNodes.map((node) => node.textContent).join("");
  }
  set textContent(value) {
    this.childNodes = [new FakeText(String(value))];
    this.childNodes[0].parentNode = this;
  }
  get value() {
    return this._value;
  }
  set value(next) {
    this.valueSetViaSetter = true;
    this._value = String(next);
    this.selectionStart = this.selectionEnd = this._value.length;
    if (this.tagName === "SELECT") {
      for (const option of this.children) {
        if (option.tagName === "OPTION") option.selected = option.value === this._value;
      }
    }
  }
  setSelectionRange(start, end) {
    this.selectionStart = Math.max(0, Math.min(this._value.length, start));
    this.selectionEnd = Math.max(this.selectionStart, Math.min(this._value.length, end));
  }
  get href() {
    return this.attributes.href || "";
  }
  get options() {
    return this.tagName === "SELECT" ? this.children : undefined;
  }
  get form() {
    return this.closest("form");
  }
  append(child) {
    const node = typeof child === "string" ? new FakeText(child) : child;
    node.parentNode = this;
    node.ownerDocument = this.ownerDocument;
    this.childNodes.push(node);
    return node;
  }
  getAttribute(name) {
    return name in this.attributes ? String(this.attributes[name]) : null;
  }
  hasAttribute(name) {
    return name in this.attributes;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  closest(selector) {
    let node = this;
    while (node) {
      if (node.tagName === selector.toUpperCase()) return node;
      node = node.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    // Supports "tag", "[attr=value]", "tag[attr=value]" and comma lists.
    const parts = selector.split(",").map((part) => {
      const m = /^\s*([a-z]*)(?:\[([\w-]+)=([\w-]+)\])?\s*$/i.exec(part);
      return m ? { tag: m[1].toUpperCase(), attr: m[2], value: m[3] } : { tag: part.trim().toUpperCase() };
    });
    const matches = (el) => parts.some((p) =>
      (!p.tag || el.tagName === p.tag) && (!p.attr || String(el.attributes[p.attr]) === p.value));
    const out = [];
    const walk = (el) => {
      for (const child of el.children) {
        if (matches(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  get parentElement() {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
  contains(target) {
    if (target === this) return true;
    return this.children.some((child) => child.contains(target));
  }
  addEventListener(type, listener) {
    (this.listeners[type] ||= []).push(listener);
  }
  dispatchEvent(event) {
    this.events.push(event.type);
    this.eventDetails.push(event);
    for (const listener of this.listeners[event.type] || []) listener(event);
    return !event.defaultPrevented;
  }
  click() {
    this.events.push("click");
    const type = (this.attributes.type || "").toLowerCase();
    if (this.tagName === "INPUT" && type === "checkbox") this.checked = !this.checked;
    if (this.tagName === "INPUT" && type === "radio") this.checked = true;
    if (this.onClick) this.onClick();
    for (const listener of this.listeners.click || []) listener({ type: "click" });
    // Like a browser: clicking a submit button submits its form.
    const submits = (this.tagName === "BUTTON" && (type === "submit" || !type)) || (this.tagName === "INPUT" && type === "submit");
    if (submits && this.form) this.form.requestSubmit();
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  scrollIntoView() {
    this.scrolled = true;
  }
  requestSubmit() {
    this.submitted = true;
  }
}

const el = (tag, attrs, children) => new FakeElement(tag, attrs, children);

class FakeRange {
  constructor() {
    this.container = null;
    this.startOffset = 0;
    this.endOffset = 0;
  }
  selectNodeContents(node) {
    this.container = node;
    this.startOffset = 0;
    this.endOffset = String(node.textContent || "").length;
  }
  deleteContents() {
    if (!this.container) return;
    const value = String(this.container.textContent || "");
    this.container.textContent = value.slice(0, this.startOffset) + value.slice(this.endOffset);
    this.endOffset = this.startOffset;
  }
  insertNode(node) {
    if (!this.container) return;
    const value = String(this.container.textContent || "");
    const inserted = String(node.textContent || "");
    this.container.textContent = value.slice(0, this.startOffset) + inserted + value.slice(this.endOffset);
    this.startOffset += inserted.length;
    this.endOffset = this.startOffset;
  }
  setStartAfter() {}
  collapse(toStart) {
    if (toStart) this.endOffset = this.startOffset;
    else this.startOffset = this.endOffset;
  }
}

class FakeSelection {
  constructor() {
    this.range = null;
  }
  get rangeCount() {
    return this.range ? 1 : 0;
  }
  get anchorNode() {
    return this.range?.container || null;
  }
  get anchorOffset() {
    return this.range?.startOffset || 0;
  }
  getRangeAt() {
    return this.range;
  }
  removeAllRanges() {
    this.range = null;
  }
  addRange(range) {
    this.range = range;
  }
  collapse(node, offset) {
    const range = new FakeRange();
    range.container = node;
    range.startOffset = range.endOffset = offset;
    this.range = range;
  }
}

class FakeDocument {
  constructor(children, title = "Judul Halaman") {
    this.title = title;
    this.selection = new FakeSelection();
    this.body = el("body", {}, children);
    this.documentElement = el("html", {}, [this.body]);
    this.activeElement = this.body;
    const adopt = (node) => {
      node.ownerDocument = this;
      for (const child of node.children || []) adopt(child);
    };
    adopt(this.documentElement);
  }
  createRange() {
    return new FakeRange();
  }
  createTextNode(text) {
    return new FakeText(String(text));
  }
  getSelection() {
    return this.selection;
  }
  getElementById(id) {
    let found = null;
    const walk = (node) => {
      if (found) return;
      if (node.getAttribute && node.getAttribute("id") === id) found = node;
      for (const child of node.children || []) walk(child);
    };
    walk(this.body);
    return found;
  }
  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector);
  }
  contains(target) {
    return this.body.contains(target);
  }
}

class FakeEvent {
  constructor(type, opts = {}) {
    this.type = type;
    this.defaultPrevented = false;
    this.isTrusted = false;
    Object.assign(this, opts);
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
}
class FakeMouseEvent extends FakeEvent {}
class FakePointerEvent extends FakeEvent {}
class FakeKeyboardEvent extends FakeEvent {}
class FakeInputEvent extends FakeEvent {}

// A page context the agent is serialized into, like executeScript.
function makePage(children, url = "https://example.com/") {
  const document = new FakeDocument(children);
  const window = {
    document,
    location: { href: url },
    getComputedStyle: (node) => ({
      display: node.style.display || "",
      visibility: node.style.visibility || "",
    }),
    HTMLInputElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    getSelection: () => document.getSelection(),
  };
  const context = createContext({
    document,
    window,
    Event: FakeEvent,
    MouseEvent: FakeMouseEvent,
    PointerEvent: FakePointerEvent,
    KeyboardEvent: FakeKeyboardEvent,
    InputEvent: FakeInputEvent,
    console,
  });
  return { document, window, context };
}

// ----------------------------------------------------------------
// Fake timers, storage, chrome, WebSocket

class FakeTimers {
  constructor() {
    this.now = 0;
    this.nextId = 1;
    this.timers = new Map();
  }
  setTimeout = (cb, ms) => this.add(cb, ms, 0);
  setInterval = (cb, ms) => this.add(cb, ms, ms);
  clear = (id) => this.timers.delete(id);
  add(cb, ms, interval) {
    const id = this.nextId++;
    this.timers.set(id, { cb, due: this.now + ms, interval });
    return id;
  }
  advance(ms) {
    const target = this.now + ms;
    for (;;) {
      let earliest = null;
      for (const [id, timer] of this.timers) {
        if (timer.due <= target && (!earliest || timer.due < earliest.timer.due)) {
          earliest = { id, timer };
        }
      }
      if (!earliest) break;
      this.now = earliest.timer.due;
      if (earliest.timer.interval) earliest.timer.due += earliest.timer.interval;
      else this.timers.delete(earliest.id);
      earliest.timer.cb();
    }
    this.now = target;
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

function setup({ servers, config, tabs, pages, fetch: fetchImpl } = {}) {
  const timers = new FakeTimers();
  const stored = {
    servers: servers || [{
      id: "srv1",
      label: "PC Kantor",
      url: "https://mcp.example/mcp",
      authMethod: "oauth",
      oauth: { accessToken: "tok-123" },
    }],
  };
  if (config) stored.browserControl = config;
  const storageListeners = [];
  const tabList = tabs || [
    { id: 1, url: "https://example.com/", title: "Contoh", active: true, windowId: 10, status: "complete" },
    { id: 2, url: "https://example.com/lain", title: "Lain", active: false, windowId: 10, status: "complete" },
  ];
  const pageMap = pages || { 1: makePage([el("h1", {}, ["Halo"])]), 2: makePage([el("p", {}, ["Lain"])]) };
  const windowUpdates = [];
  const scriptCalls = [];
  const groups = new Map();
  let nextGroupId = 1;
  let nextTabId = 100;
  let focusedWindowId = tabList.find((tab) => tab.active)?.windowId ?? 10;

  const chrome = {
    runtime: {
      onMessage: { addListener() {} },
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
      getManifest: () => ({ version: "0.4.2" }),
    },
    storage: {
      onChanged: { addListener: (fn) => storageListeners.push(fn) },
      local: {
        async get(defaults) {
          if (typeof defaults === "string") return { [defaults]: structuredClone(stored[defaults]) };
          const out = {};
          for (const [key, fallback] of Object.entries(defaults || {})) {
            out[key] = key in stored ? structuredClone(stored[key]) : fallback;
          }
          return out;
        },
        async set(values) {
          const changes = {};
          for (const [key, value] of Object.entries(values)) {
            changes[key] = { oldValue: stored[key], newValue: structuredClone(value) };
            stored[key] = structuredClone(value);
          }
          for (const fn of storageListeners) fn(changes, "local");
        },
        async remove(keys) {
          for (const key of [].concat(keys)) delete stored[key];
        },
      },
    },
    tabs: {
      async query(query) {
        return tabList.filter((tab) =>
          (!query.active || tab.active) &&
          (!query.currentWindow || tab.windowId === focusedWindowId) &&
          (query.groupId === undefined || tab.groupId === query.groupId)
        ).map((tab) => ({ ...tab }));
      },
      async get(id) {
        const tab = tabList.find((t) => t.id === id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        return { ...tab };
      },
      async create({ url, active }) {
        if (active) for (const tab of tabList) tab.active = false;
        const tab = { id: nextTabId++, url, title: "", active: Boolean(active), windowId: focusedWindowId, status: "complete" };
        tabList.push(tab);
        return { ...tab };
      },
      async update(id, props) {
        const tab = tabList.find((t) => t.id === id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        if (props.active) for (const other of tabList) other.active = other.id === id;
        if (props.url) {
          tab.url = props.url;
          tab.status = "complete";
        }
        return { ...tab };
      },
      async remove(id) {
        const index = tabList.findIndex((t) => t.id === id);
        if (index < 0) throw new Error(`No tab with id: ${id}`);
        tabList.splice(index, 1);
      },
      async captureVisibleTab() {
        return "data:image/png;base64,iVBORw0KGgo=";
      },
      onUpdated: { addListener() {}, removeListener() {} },
      async goBack(id) {
        const tab = tabList.find((t) => t.id === id);
        if (!tab.back || !tab.back.length) throw new Error("Cannot find a next page in history.");
        tab.forward = [tab.url, ...(tab.forward || [])];
        tab.url = tab.back.pop();
      },
      async goForward(id) {
        const tab = tabList.find((t) => t.id === id);
        if (!tab.forward || !tab.forward.length) throw new Error("Cannot find a next page in history.");
        tab.back = [...(tab.back || []), tab.url];
        tab.url = tab.forward.shift();
      },
      async reload(id) {
        tabList.find((t) => t.id === id).reloaded = true;
      },
      async group({ groupId, tabIds, createProperties }) {
        const id = groupId ?? nextGroupId++;
        if (groupId === undefined) groups.set(id, { id, windowId: createProperties.windowId, title: "", color: "" });
        for (const tabId of tabIds) tabList.find((t) => t.id === tabId).groupId = id;
        return id;
      },
    },
    tabGroups: {
      async get(id) {
        if (!groups.has(id)) throw new Error(`No group with id: ${id}`);
        return { ...groups.get(id) };
      },
      async query({ windowId, title }) {
        return [...groups.values()].filter((g) => g.windowId === windowId && g.title === title);
      },
      async update(id, props) {
        Object.assign(groups.get(id), props);
        return { ...groups.get(id) };
      },
    },
    windows: {
      async update(id, props) {
        windowUpdates.push([id, props]);
        if (props.focused) focusedWindowId = id;
      },
    },
    scripting: {
      async executeScript({ target, func, args }) {
        scriptCalls.push({ tabId: target.tabId, func: func.name, args });
        const page = pageMap[target.tabId];
        if (!page) throw new Error("Cannot access contents of the page");
        // Serialize like the real API: the agent must be self-contained.
        const agent = runInContext(`(${func.toString()})`, page.context);
        return [{ result: await agent(...args) }];
      },
    },
    identity: { getRedirectURL: () => "https://extension.chromiumapp.org/oauth" },
    permissions: { request: async () => true, contains: async () => true },
  };

  const sockets = [];
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      if (this.onclose) this.onclose();
    }
    open() {
      this.readyState = 1;
      if (this.onopen) this.onopen();
    }
    message(obj) {
      if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) });
    }
    serverClose() {
      this.readyState = 3;
      if (this.onclose) this.onclose();
    }
  }

  const context = createContext({
    URL,
    URLSearchParams,
    TextEncoder,
    btoa,
    crypto: webcrypto,
    console,
    chrome,
    WebSocket: FakeWebSocket,
    navigator: {
      userAgent:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
    },
    fetch: fetchImpl || async function () {
      throw new Error("fetch tidak diharapkan dalam test ini");
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clear,
    setInterval: timers.setInterval,
    clearInterval: timers.clear,
  });
  runInContext(read("background.js"), context);
  runInContext(read("browser-control.js"), context);

  let commandSeq = 0;
  async function command(socket, method, params = {}, advanceMs = 0) {
    const id = `cmd-${++commandSeq}`;
    socket.message({ type: "command", id, method, params });
    let reply = null;
    const attempts = advanceMs ? 1_000 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await flush();
      if (advanceMs) timers.advance(advanceMs);
      await flush();
      reply = socket.sent.find((msg) => msg.type === "result" && msg.id === id);
      if (reply) break;
    }
    assert.ok(reply, `tidak ada balasan untuk ${method}`);
    return reply;
  }

  async function enable() {
    await chrome.storage.local.set({
      browserControl: { enabled: true, serverId: "srv1", clientId: stored.browserControl?.clientId || null },
    });
    await flush();
    const socket = sockets[sockets.length - 1];
    assert.ok(socket, "WebSocket tidak dibuat setelah diaktifkan");
    socket.open();
    await flush();
    return socket;
  }

  async function enableAndAuth() {
    const socket = await enable();
    socket.message({ type: "auth_ok" });
    await flush();
    return socket;
  }

  return { timers, stored, chrome, sockets, tabList, pageMap, windowUpdates, scriptCalls, groups, context, command, enable, enableAndAuth, setFocusedWindow: (id) => { focusedWindowId = id; } };
}

function refOf(snapshot, label) {
  const line = snapshot.split("\n").find((entry) => entry.includes(`"${label}"`));
  assert.ok(line, `baris snapshot untuk ${label} tidak ditemukan:\n${snapshot}`);
  const match = line.match(/\[ref=(e\d+)\]/);
  assert.ok(match, `ref untuk ${label} tidak ditemukan: ${line}`);
  return match[1];
}

// ----------------------------------------------------------------

test("manifest meminta izin tabs dan punya versi yang valid", () => {
  const manifest = JSON.parse(read("manifest.json"));
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.permissions.includes("tabs"));
  // captureVisibleTab needs <all_urls>; http/https patterns are not enough.
  assert.deepEqual(manifest.optional_host_permissions, ["<all_urls>", "https://*/*", "http://*/*"]);
  assert.match(read("background.js"), /version: "0\.4\.1"/);
  assert.match(read("background.js"), /importScripts\("browser-control\.js"\)/);
});

test("popup dan options punya panel Kontrol browser", () => {
  for (const file of ["popup.html", "options.html"]) {
    assert.match(read(file), /Kontrol browser/, file);
    assert.match(read(file), /id="browserToggle"/, file);
    assert.match(read(file), /id="browserStatus"/, file);
  }
  assert.match(read("options.html"), /id="browserServer"/);
  for (const file of ["popup.js", "options.js"]) {
    assert.match(read(file), /origins: \["<all_urls>"\]/, file);
    assert.match(read(file), /Gagal autentikasi/, file);
  }
});

test("nonaktif secara bawaan: tidak ada koneksi WebSocket", async () => {
  const env = setup();
  await flush();
  assert.equal(env.sockets.length, 0);
  assert.equal(env.stored.browserControlStatus.state, "off");
});

test("mengaktifkan menghubungkan ke wss://…/browser/ws dan mengirim auth", async () => {
  const env = setup();
  await flush();
  const socket = await env.enable();
  assert.equal(socket.url, "wss://mcp.example/browser/ws");
  const auth = socket.sent.find((msg) => msg.type === "auth");
  assert.ok(auth, "pesan auth tidak terkirim");
  assert.equal(auth.token, "tok-123");
  assert.match(auth.clientId, /^browser_[0-9a-f]{16}$/);
  assert.equal(auth.label, "Chrome di Linux");
  assert.equal(auth.version, "0.4.2");
  // clientId persisted and reused on the next enable.
  assert.equal(env.stored.browserControl.clientId, auth.clientId);
  socket.message({ type: "auth_ok" });
  await flush();
  assert.equal(env.stored.browserControlStatus.state, "connected");

  await env.chrome.storage.local.set({
    browserControl: { ...env.stored.browserControl, enabled: false },
  });
  await flush();
  assert.equal(env.stored.browserControlStatus.state, "off");
  assert.equal(socket.readyState, 3);

  const again = await env.enable();
  const authAgain = again.sent.find((msg) => msg.type === "auth");
  assert.equal(authAgain.clientId, auth.clientId);
});

test("ping keepalive terkirim tiap 20 detik", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  env.timers.advance(20_000);
  assert.equal(socket.sent.filter((msg) => msg.type === "ping").length, 1);
  socket.message({ type: "pong" });
  env.timers.advance(20_000);
  assert.equal(socket.sent.filter((msg) => msg.type === "ping").length, 2);
  assert.equal(env.stored.browserControlStatus.state, "connected");
});

test("tabs.list membalas array polos, wait dibatasi 30 detik, metode asing gagal", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();

  const list = await env.command(socket, "tabs.list");
  assert.equal(list.ok, true);
  assert.ok(Array.isArray(list.result));
  assert.deepEqual(list.result[0], {
    tabId: 1,
    url: "https://example.com/",
    title: "Contoh",
    active: true,
  });

  const unknown = await env.command(socket, "tidak.ada");
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /tidak dikenal/);

  const waitId = "wait-cap";
  socket.message({ type: "command", id: waitId, method: "wait", params: { ms: 999_999 } });
  await flush();
  for (let i = 0; i < 3; i++) {
    env.timers.advance(10_000);
    socket.message({ type: "pong" });
    await flush();
  }
  const waited = socket.sent.find((msg) => msg.type === "result" && msg.id === waitId);
  assert.equal(waited.ok, true);
  assert.equal(waited.result.ms, 30_000);
});

test("auth_error berhenti tanpa reconnect", async () => {
  const env = setup();
  await flush();
  const socket = await env.enable();
  socket.message({ type: "auth_error", error: "token ditolak" });
  await flush();
  assert.equal(env.stored.browserControlStatus.state, "auth_error");
  assert.match(env.stored.browserControlStatus.detail, /token ditolak/);
  env.timers.advance(120_000);
  await flush();
  assert.equal(env.sockets.length, 1);
});

test("auth_error dengan token OAuth kedaluwarsa: refresh sekali lalu tersambung lagi", async () => {
  let refreshCalls = 0;
  const env = setup({
    servers: [{
      id: "srv1",
      label: "PC Kantor",
      url: "https://mcp.example/mcp",
      authMethod: "oauth",
      oauth: { accessToken: "tok-lama", refreshToken: "ref-1", clientId: "cid" },
    }],
    async fetch(url, options) {
      const path = new URL(url).pathname;
      if (path === "/.well-known/oauth-authorization-server") {
        return Response.json({ token_endpoint: "https://mcp.example/oauth/token" });
      }
      if (path === "/oauth/token") {
        refreshCalls += 1;
        assert.equal(options.body.get("refresh_token"), "ref-1");
        return Response.json({ access_token: "tok-baru", refresh_token: "ref-2", expires_in: 3600 });
      }
      throw new Error(`fetch tak terduga: ${url}`);
    },
  });
  await flush();
  const socket = await env.enable();
  socket.message({ type: "auth_error", error: "token ditolak" });
  await flush();
  assert.equal(refreshCalls, 1);
  assert.equal(env.stored.servers[0].oauth.refreshToken, "ref-2");
  env.timers.advance(30_000);
  await flush();
  const retry = env.sockets[env.sockets.length - 1];
  assert.notEqual(retry, socket);
  retry.open();
  await flush();
  assert.equal(retry.sent.find((msg) => msg.type === "auth").token, "tok-baru");
  retry.message({ type: "auth_error", error: "masih ditolak" });
  await flush();
  assert.equal(refreshCalls, 1, "hanya satu kali refresh per kegagalan");
  assert.equal(env.stored.browserControlStatus.state, "auth_error");
});

test("koneksi putus reconnect dengan backoff", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  socket.serverClose();
  await flush();
  assert.equal(env.stored.browserControlStatus.state, "connecting");
  env.timers.advance(999);
  await flush();
  assert.equal(env.sockets.length, 1);
  env.timers.advance(1);
  await flush();
  assert.equal(env.sockets.length, 2);
  const retry = env.sockets[1];
  assert.equal(retry.url, "wss://mcp.example/browser/ws");
  retry.open();
  await flush();
  assert.ok(retry.sent.some((msg) => msg.type === "auth"));
  retry.message({ type: "auth_ok" });
  await flush();
  assert.equal(env.stored.browserControlStatus.state, "connected");
});

test("navigate menolak file:// dan screenshot membalas {data, mimeType}", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();

  const rejected = await env.command(socket, "navigate", { url: "file:///etc/passwd" });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /tidak diizinkan/);

  const navigated = await env.command(socket, "navigate", { url: "https://example.com/baru" });
  assert.equal(navigated.ok, true);
  assert.equal(navigated.result.url, "https://example.com/baru");
  assert.equal(navigated.result.timedOut, undefined);

  // Screenshot of an inactive tab activates it first.
  const shot = await env.command(socket, "screenshot", { tabId: 2 }, 200);
  assert.equal(shot.ok, true);
  assert.deepEqual(shot.result, { data: "iVBORw0KGgo=", mimeType: "image/png" });
  assert.equal(env.tabList.find((tab) => tab.id === 2).active, true);
});

test("tabs.new, tabs.select, tabs.close, dan press_key", async () => {
  const first = el("button", {}, ["Satu"]);
  const second = el("button", {}, ["Dua"]);
  const page = makePage([first, second]);
  const env = setup({ pages: { 1: page } });
  await flush();
  const socket = await env.enableAndAuth();

  const created = await env.command(socket, "tabs.new", { url: "https://example.com/baru" });
  assert.equal(created.ok, true);
  assert.equal(created.result.url, "https://example.com/baru");
  assert.equal(created.result.active, false, "tab baru dibuka di latar belakang");

  const selected = await env.command(socket, "tabs.select", { tabId: 1 });
  assert.equal(selected.ok, true);
  assert.equal(selected.result.active, true);
  assert.equal(env.windowUpdates.at(-1)[0], 10);
  assert.equal(env.windowUpdates.at(-1)[1].focused, true);

  const closed = await env.command(socket, "tabs.close", { tabId: created.result.tabId });
  assert.equal(closed.ok, true);
  assert.equal(env.tabList.some((tab) => tab.id === created.result.tabId), false);

  page.document.activeElement = first;
  const pressed = await env.command(socket, "press_key", { key: "Tab" }, 150);
  assert.equal(pressed.ok, true);
  assert.equal(pressed.result.key, "Tab");
  assert.equal(pressed.result.snapshot, undefined);
  assert.equal(page.document.activeElement, second);
});

function richPage() {
  const nameInput = el("input", { id: "nama", type: "text", value: "Budi" });
  const passwordInput = el("input", { id: "sandi", type: "password", value: "rahasia123" });
  const agree = el("input", { id: "setuju", type: "checkbox", checked: true });
  const city = el("select", { id: "kota" }, [
    el("option", { value: "jkt", selected: true }, ["Jakarta"]),
    el("option", { value: "bdg" }, ["Bandung"]),
  ]);
  const submit = el("button", { type: "submit" }, ["Kirim"]);
  const form = el("form", {}, [
    el("label", { for: "nama" }, ["Nama"]),
    nameInput,
    el("label", { for: "sandi" }, ["Kata sandi"]),
    passwordInput,
    el("label", { for: "setuju" }, ["Setuju"]),
    agree,
    el("label", { for: "kota" }, ["Kota"]),
    city,
    submit,
  ]);
  const page = makePage([
    el("header", {}, [
      el("nav", {}, [
        el("a", { href: "https://example.com/" }, ["Beranda"]),
        el("a", { href: "https://example.com/tentang" }, ["Tentang"]),
      ]),
    ]),
    el("main", {}, [
      el("h1", {}, ["Selamat Datang"]),
      el("p", {}, ["Halo dunia"]),
      form,
      el("div", { hidden: true }, [el("button", {}, ["Tersembunyi"])]),
      el("div", { style: { display: "none" } }, [el("p", {}, ["Tidak terlihat"])]),
    ]),
  ]);
  return { page, nameInput, passwordInput, agree, city, submit, form };
}

test("snapshot aria: heading/nav/link+url/teks/form, hidden dilewati, password tidak bocor", async () => {
  const { page } = richPage();
  const env = setup({ pages: { 1: page } });
  await flush();
  const socket = await env.enableAndAuth();

  const reply = await env.command(socket, "snapshot");
  assert.equal(reply.ok, true);
  const { snapshot, url, title } = reply.result;
  assert.equal(url, "https://example.com/");
  assert.equal(title, "Contoh");
  assert.match(snapshot, /- heading "Selamat Datang" \[level=1\]/);
  assert.match(snapshot, /- navigation:/);
  assert.match(snapshot, /- link "Beranda" \[ref=e\d+\]/);
  assert.match(snapshot, /- \/url: https:\/\/example\.com\//);
  assert.match(snapshot, /- paragraph: Halo dunia/);
  assert.match(snapshot, /- textbox "Nama" \[ref=e\d+\]: Budi/);
  assert.match(snapshot, /- textbox "Kata sandi" \[ref=e\d+\] \[password\]/);
  assert.ok(!snapshot.includes("rahasia123"), "nilai password bocor ke snapshot");
  assert.match(snapshot, /- checkbox "Setuju" \[checked\] \[ref=e\d+\]/);
  assert.match(snapshot, /- combobox "Kota" \[ref=e\d+\]/);
  assert.match(snapshot, /- option "Jakarta" \[selected\]/);
  assert.match(snapshot, /- option "Bandung"/);
  assert.match(snapshot, /- button "Kirim" \[ref=e\d+\]/);
  assert.ok(!snapshot.includes("Tersembunyi"), "elemen hidden ikut snapshot");
  assert.ok(!snapshot.includes("Tidak terlihat"), "elemen display:none ikut snapshot");
});

test("snapshot heading tetap mengekspos link interaktif di dalamnya", async () => {
  const anchor = el("a", { href: "https://www.youtube.com/watch?v=video123" }, ["Video rekomendasi"]);
  const heading = el("h3", {}, [anchor]);
  const page = makePage([el("main", {}, [heading])], "https://www.youtube.com/");
  const env = setup({ pages: { 1: page } });
  await flush();
  const socket = await env.enableAndAuth();

  const snap = await env.command(socket, "snapshot");
  assert.ok(snap.result.snapshot.includes('- heading "Video rekomendasi" [level=3]'));
  const ref = snap.result.snapshot.match(/ref=(e[0-9]+)/)?.[1];
  assert.ok(ref, snap.result.snapshot);
  assert.ok(snap.result.snapshot.includes("- /url: https://www.youtube.com/watch?v=video123"));

  assert.equal(page.window.__toolsmithRefs[ref], anchor, "ref harus menunjuk langsung ke anchor, bukan heading");
});

test("snapshot mengekspos anchor href aria-hidden sebagai target klik", async () => {
  const anchor = el("a", {
    href: "https://www.youtube.com/watch?v=thumbnail123",
    "aria-hidden": "true",
    tabindex: "-1",
    class: "ytLockupViewModelContentImage",
  }, ["Thumbnail"]);
  const card = el("div", {}, [anchor]);
  const page = makePage([el("main", {}, [card])], "https://www.youtube.com/");
  const env = setup({ pages: { 1: page } });
  await flush();
  const socket = await env.enableAndAuth();

  const snap = await env.command(socket, "snapshot");
  const ref = snap.result.snapshot.match(/ref=(e[0-9]+)/)?.[1];
  assert.ok(ref, snap.result.snapshot);
  assert.ok(snap.result.snapshot.includes("- /url: https://www.youtube.com/watch?v=thumbnail123"));
  assert.equal(page.window.__toolsmithRefs[ref], anchor, "ref harus menunjuk ke anchor thumbnail");
});

test("snapshot region tabindex tetap mengekspos composer contenteditable di dalamnya", async () => {
  const composer = el("div", {
    contenteditable: "true",
    role: "textbox",
    "aria-label": "Tanya ChatGPT",
    tabindex: "0",
  }, [""]);
  const region = el("div", { role: "region", "aria-label": "Percakapan", tabindex: "0" }, [
    el("button", {}, ["Salin"]),
    el("form", {}, [composer]),
  ]);
  const page = makePage([el("main", {}, [region])], "https://chatgpt.com/c/contoh");
  const env = setup({ pages: { 1: page } });
  await flush();
  const socket = await env.enableAndAuth();

  const snap = await env.command(socket, "snapshot");
  assert.match(snap.result.snapshot, /- region "Percakapan" \[ref=e\d+\]/);
  assert.match(snap.result.snapshot, /- button "Salin" \[ref=e\d+\]/);
  const ref = refOf(snap.result.snapshot, "Tanya ChatGPT");
  assert.equal(page.window.__toolsmithRefs[ref], composer, "ref harus menunjuk ke composer contenteditable");
});

test("inspect DOM mengembalikan atribut elemen dan rantai ancestor tanpa mengubah halaman", async () => {
  const anchor = el("a", { href: "https://www.youtube.com/watch?v=video123", id: "thumbnail", tabindex: "-1" }, ["Thumbnail"]);
  const thumbnail = el("ytd-thumbnail", { class: "style-scope ytd-rich-grid-media" }, [anchor]);
  const card = el("ytd-rich-item-renderer", { id: "video-card" }, [thumbnail]);
  const page = makePage([el("main", {}, [card])], "https://www.youtube.com/");
  const env = setup({ pages: { 1: page } });
  await flush();
  const socket = await env.enableAndAuth();

  const inspected = await env.command(socket, "inspect", { selector: "a", maxResults: 1, ancestorDepth: 4 });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.result.selector, "a");
  assert.equal(inspected.result.matchCount, 1);
  assert.equal(inspected.result.items[0].element.tag, "a");
  assert.equal(inspected.result.items[0].element.href, "https://www.youtube.com/watch?v=video123");
  assert.equal(inspected.result.items[0].element.attributes.tabindex, "-1");
  assert.deepEqual(inspected.result.items[0].ancestors.map((item) => item.tag), ["ytd-thumbnail", "ytd-rich-item-renderer", "main", "body"]);
  assert.equal(anchor.parentNode, thumbnail, "inspection tidak mengubah struktur DOM");
});

test("click mengirim urutan event pointer/mouse lalu snapshot segar", async () => {
  const { page, submit } = richPage();
  let clicked = false;
  submit.onClick = () => {
    clicked = true;
  };
  const env = setup({ pages: { 1: page } });
  await flush();
  const socket = await env.enableAndAuth();

  const snap = await env.command(socket, "snapshot");
  const ref = refOf(snap.result.snapshot, "Kirim");
  const reply = await env.command(socket, "click", { ref }, 300);
  assert.equal(reply.ok, true);
  assert.equal(clicked, true);
  assert.equal(submit.scrolled, true);
  assert.deepEqual(submit.events, ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]);
  assert.match(reply.result.snapshot, /- button "Kirim"/);
});

test("type mengganti nilai, submit mengirim form, select bisa dipilih lewat teks", async () => {
  const { page, nameInput, city, form } = richPage();
  const env = setup({ pages: { 1: page } });
  await flush();
  const socket = await env.enableAndAuth();

  const snap = await env.command(socket, "snapshot");
  const nameRef = refOf(snap.result.snapshot, "Nama");
  const typed = await env.command(
    socket,
    "type",
    { ref: nameRef, text: "Ani", submit: true },
    300,
  );
  assert.equal(typed.ok, true);
  assert.equal(nameInput.value, "Ani");
  assert.equal(nameInput.valueSetViaSetter, true);
  assert.ok(nameInput.events.includes("input"));
  assert.ok(nameInput.events.includes("change"));
  assert.ok(nameInput.events.includes("keydown"));
  assert.equal(form.submitted, true);
  assert.match(typed.result.snapshot, /- textbox "Nama" \[ref=e\d+\]: Ani/);

  const cityRef = refOf(typed.result.snapshot, "Kota");
  const chosen = await env.command(socket, "type", { ref: cityRef, text: "Bandung" }, 300);
  assert.equal(chosen.ok, true);
  assert.equal(city.value, "bdg");
  assert.match(chosen.result.snapshot, /- option "Bandung" \[selected\]/);
});

test("type tidak membagi label panjang saat memilih opsi select", async () => {
  const select = el("select", { "aria-label": "Destination" }, [
    el("option", { value: "old", selected: true }, ["Old"]),
    el("option", { value: "intl" }, ["International Hub"]),
  ]);
  const env = setup({ pages: { 1: makePage([select]) } });
  await flush();
  const socket = await env.enableAndAuth();
  const snap = await env.command(socket, "snapshot", { tabId: 1 });
  const ref = refOf(snap.result.snapshot, "Destination");
  const reply = await env.command(socket, "type", { tabId: 1, ref, text: "International Hub" }, 11_000);
  assert.equal(reply.ok, true, reply.error);
  assert.equal(select.value, "intl");
  assert.equal(select.children[1].selected, true);
  assert.equal(env.scriptCalls.filter((call) => call.args[0] === "type").length, 1);
});

test("ref basi memberi error jelas untuk snapshot lagi", async () => {
  const { page } = richPage();
  const env = setup({ pages: { 1: page } });
  await flush();
  const socket = await env.enableAndAuth();
  await env.command(socket, "snapshot");
  const reply = await env.command(socket, "click", { ref: "e999" }, 300);
  assert.equal(reply.ok, false);
  assert.match(reply.error, /sudah tidak valid/);
  assert.match(reply.error, /snapshot lagi/);
});

test("tab baru masuk grup Toolsmith, grupnya dipakai ulang, dan tercatat di aktivitas", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  const first = await env.command(socket, "tabs.new", {});
  const second = await env.command(socket, "tabs.new", {});
  assert.equal(first.ok, true, first.error);
  const tabA = env.tabList.find((t) => t.id === first.result.tabId);
  const tabB = env.tabList.find((t) => t.id === second.result.tabId);
  assert.ok(tabA.groupId !== undefined, "tab pertama tidak masuk grup");
  assert.equal(tabB.groupId, tabA.groupId, "grup Toolsmith tidak dipakai ulang");
  assert.equal(env.groups.get(tabA.groupId).title, "⏳ Toolsmith");
  // Tabs the user opened stay out of the group.
  assert.equal(env.tabList.find((t) => t.id === 1).groupId, undefined);
  await flush();
  const log = env.stored.browserActivity;
  assert.equal(log.length, 2);
  assert.equal(log[0].label, "Membuka tab baru");
  assert.equal(log[0].created, true);
  assert.equal(log[0].server, "PC Kantor");
  assert.equal(env.stored.browserTabs[String(tabA.id)].created, true);
});

test("grup bisa dimatikan lewat pengaturan groupTabs", async () => {
  const env = setup({ config: { enabled: false, serverId: "srv1", groupTabs: false } });
  await flush();
  await env.chrome.storage.local.set({ browserControl: { enabled: true, serverId: "srv1", groupTabs: false } });
  await flush();
  const socket = env.sockets[env.sockets.length - 1];
  socket.open();
  await flush();
  socket.message({ type: "auth_ok" });
  await flush();
  const reply = await env.command(socket, "tabs.new", {});
  assert.equal(env.tabList.find((t) => t.id === reply.result.tabId).groupId, undefined);
});

test("tabs.group memasukkan tab yang dibuka di luar extension ke grup Toolsmith", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  // Tab 1 was opened by the user (for example via the Brave CLI container
  // switch), so it starts outside the group.
  assert.equal(env.tabList.find((t) => t.id === 1).groupId, undefined);
  const reply = await env.command(socket, "tabs.group", { tabId: 1 });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.result.grouped, true);
  assert.ok(reply.result.groupId !== undefined);
  assert.equal(env.tabList.find((t) => t.id === 1).groupId, reply.result.groupId);
  assert.equal(env.stored.browserTabs["1"].groupId, reply.result.groupId);
  assert.equal(env.stored.browserTabs["1"].created, true);
  const listed = await env.command(socket, "tabs.list");
  assert.equal(listed.result.find((tab) => tab.tabId === 1).groupId, reply.result.groupId);
});

test("tabs.group menghormati pengaturan groupTabs mati", async () => {
  const env = setup({ config: { enabled: false, serverId: "srv1", groupTabs: false } });
  await flush();
  await env.chrome.storage.local.set({ browserControl: { enabled: true, serverId: "srv1", groupTabs: false } });
  await flush();
  const socket = env.sockets[env.sockets.length - 1];
  socket.open();
  await flush();
  socket.message({ type: "auth_ok" });
  await flush();
  const reply = await env.command(socket, "tabs.group", { tabId: 1 });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.result.grouped, false);
  assert.match(reply.result.reason, /groupTabs/);
  assert.equal(env.tabList.find((t) => t.id === 1).groupId, undefined);
});

test("pengguna mengambil alih tab: aksi yang mengubah halaman ditolak, membaca tetap boleh", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  assert.equal((await env.command(socket, "snapshot", { tabId: 1 })).ok, true);
  const sender = { tab: { id: 1, title: "Contoh", url: "https://example.com/" } };
  const taken = await env.context.bcHandleMessage({ type: "toolsmith:browserTakeover", taken: true }, sender);
  assert.equal(taken.state, "user");

  const list = await env.command(socket, "tabs.list");
  assert.equal(list.result.find((t) => t.tabId === 1).controlledBy, "user");
  const snap = await env.command(socket, "snapshot", { tabId: 1 });
  assert.equal(snap.ok, true, "snapshot harus tetap boleh");
  const nav = await env.command(socket, "navigate", { tabId: 1, url: "https://example.com/x" });
  assert.equal(nav.ok, false);
  assert.match(nav.error, /Pengguna sedang mengendalikan tab 1/);
  assert.equal((await env.command(socket, "tabs.close", { tabId: 1 })).ok, false);

  await env.context.bcHandleMessage({ type: "toolsmith:browserTakeover", taken: false }, sender);
  assert.equal(env.stored.browserTabs["1"].state, "toolsmith");
  await flush();
  const labels = env.stored.browserActivity.map((entry) => entry.label);
  assert.ok(labels.includes("Kamu mengambil alih tab"));
  assert.ok(labels.includes("Kontrol dikembalikan ke Toolsmith"));
  const failed = env.stored.browserActivity.find((entry) => entry.method === "navigate");
  assert.equal(failed.ok, false);
});

test("aktivitas mengetik tidak menyimpan teks yang diketik", async () => {
  const env = setup({ pages: { 1: makePage([el("input", { type: "text", "aria-label": "Cari" })]) } });
  await flush();
  const socket = await env.enableAndAuth();
  const snap = await env.command(socket, "snapshot", { tabId: 1 });
  const ref = refOf(snap.result.snapshot, "Cari");
  await env.command(socket, "type", { tabId: 1, ref, text: "rahasia123" }, 11_000);
  await flush();
  const entry = env.stored.browserActivity.find((e) => e.method === "type");
  assert.ok(entry, "aktivitas type tidak tercatat");
  assert.equal(entry.detail, "10 karakter");
  assert.doesNotMatch(JSON.stringify(env.stored.browserActivity), /rahasia123/);
});

test("mematikan kontrol browser melepas semua tab", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  await env.command(socket, "snapshot", { tabId: 1 });
  assert.ok(env.stored.browserTabs["1"]);
  await env.chrome.storage.local.set({ browserControl: { enabled: false, serverId: "srv1" } });
  await flush();
  assert.deepEqual(env.stored.browserTabs, {});
});

test("judul grup selalu Toolsmith (bukan nama client), overlay tetap memakai nama client MCP, ⏳ saat bekerja lalu ✅ setelah jeda", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  socket.message({
    type: "command", id: "c1", method: "tabs.new", params: {},
    caller: { name: "claude-ai", title: "Claude", icon: "javascript:alert(1)" },
  });
  await flush();
  const reply = socket.sent.find((msg) => msg.type === "result" && msg.id === "c1");
  assert.equal(reply.ok, true, reply.error);
  const tab = env.tabList.find((t) => t.id === reply.result.tabId);
  assert.equal(env.groups.get(tab.groupId).title, "⏳ Toolsmith");
  const record = env.stored.browserTabs[String(tab.id)];
  assert.equal(record.client.name, "Claude");
  assert.equal(record.client.icon, "", "ikon yang tidak aman harus dibuang");
  assert.equal(record.status, "working");

  env.timers.advance(59_999);
  await flush();
  assert.equal(env.groups.get(tab.groupId).title, "⏳ Toolsmith");
  env.timers.advance(1);
  await flush();
  assert.equal(env.groups.get(tab.groupId).title, "✅ Toolsmith");
  assert.equal(env.stored.browserTabs[String(tab.id)].status, "done");

  // A new command flips it back to working.
  await env.command(socket, "snapshot", { tabId: tab.id });
  assert.equal(env.stored.browserTabs[String(tab.id)].status, "working");
  assert.equal(env.groups.get(tab.groupId).title, "⏳ Toolsmith");
  await flush();
  assert.equal(env.stored.browserActivity[0].client, "Claude");
});

test("tabs.new membuka tab di latar belakang, tab aktif pengguna tidak berpindah", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  const before = env.tabList.find((t) => t.active);
  const reply = await env.command(socket, "tabs.new", { url: "https://example.com/baru" });
  assert.equal(reply.ok, true, reply.error);
  const created = env.tabList.find((t) => t.id === reply.result.tabId);
  assert.equal(created.active, false);
  assert.equal(env.tabList.find((t) => t.active).id, before.id);

  // Without tabId, commands go to the agent's tab, not the user's active tab.
  const nav = await env.command(socket, "navigate", { url: "https://example.com/lanjut" });
  assert.equal(nav.ok, true, nav.error);
  assert.equal(nav.result.tabId, created.id);
  assert.equal(env.tabList.find((t) => t.id === before.id).url, before.url);
});

test("jeda antar langkah tidak membuat status selesai; done langsung menandai ✅", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  const created = await env.command(socket, "tabs.new", { url: "https://example.com/a" });
  const tab = env.tabList.find((t) => t.id === created.result.tabId);
  env.timers.advance(20_000); // agent sedang berpikir / memakai tool lain
  await flush();
  assert.equal(env.groups.get(tab.groupId).title, "⏳ Toolsmith");

  const done = await env.command(socket, "done", { groupId: tab.groupId });
  assert.equal(done.ok, true, done.error);
  assert.deepEqual(done.result.closed, []);
  await flush();
  assert.equal(env.groups.get(tab.groupId).title, "✅ Toolsmith");
  assert.equal(env.stored.browserTabs[String(tab.id)].status, "done");
  assert.ok(env.tabList.some((t) => t.id === tab.id), "tanpa closeTabs tab tetap terbuka");
  await flush();
  assert.equal(env.stored.browserActivity[0].label, "Selesai");
});

test("done dengan closeTabs menutup semua tab yang dibuka Toolsmith saja", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  // Tab 1 milik pengguna, hanya dipakai agent; tab 2 milik pengguna, tidak disentuh.
  assert.equal((await env.command(socket, "snapshot", { tabId: 1 })).ok, true);
  const a = await env.command(socket, "tabs.new", { url: "https://example.com/a" });
  const b = await env.command(socket, "tabs.new", { url: "https://example.com/b" });
  const c = await env.command(socket, "tabs.new", { url: "https://example.com/c" });
  // Pengguna mengambil alih tab c: tab itu tidak boleh ditutup.
  const sender = { tab: { id: c.result.tabId, title: "", url: "https://example.com/c" } };
  await env.context.bcHandleMessage({ type: "toolsmith:browserTakeover", taken: true }, sender);

  const done = await env.command(socket, "done", { groupId: env.stored.browserTabs[String(a.result.tabId)].groupId, closeTabs: true });
  assert.equal(done.ok, true, done.error);
  assert.deepEqual([...done.result.closed].sort(), [a.result.tabId, b.result.tabId].sort());
  const open = env.tabList.map((t) => t.id);
  assert.ok(open.includes(1) && open.includes(2), "tab pengguna tetap terbuka");
  assert.ok(open.includes(c.result.tabId), "tab yang dipegang pengguna tetap terbuka");
  assert.ok(!open.includes(a.result.tabId) && !open.includes(b.result.tabId));
  assert.equal(env.stored.browserTabs[String(a.result.tabId)], undefined);
});

test("lifecycle browser_done terisolasi per group dan closeTabs tidak menyentuh tab existing", async () => {
  const env = setup({
    tabs: [
      { id: 1, url: "https://example.com/user-a", title: "User A", active: true, windowId: 10, status: "complete" },
      { id: 2, url: "https://example.com/user-b", title: "User B", active: false, windowId: 11, status: "complete" },
    ],
    pages: {
      1: makePage([el("h1", {}, ["User A"])]),
      2: makePage([el("h1", {}, ["User B"])]),
    },
  });
  await flush();
  const socket = await env.enableAndAuth();

  // Tab existing pengguna tetap dapat digunakan dan tidak masuk Toolsmith group.
  const existing = await env.command(socket, "snapshot", { tabId: 1 });
  assert.equal(existing.ok, true, existing.error);
  assert.equal(env.stored.browserTabs["1"].groupId, undefined);

  const first = await env.command(socket, "tabs.new", { url: "https://example.com/group-a" });
  assert.equal(first.ok, true, first.error);
  const groupA = first.result.groupId;
  assert.ok(groupA);

  // Berpindah ke window kedua menghasilkan group Toolsmith terpisah.
  await env.command(socket, "tabs.select", { tabId: 2 });
  const second = await env.command(socket, "tabs.new", { url: "https://example.com/group-b" });
  assert.equal(second.ok, true, second.error);
  const groupB = second.result.groupId;
  assert.ok(groupB);
  assert.notEqual(groupA, groupB);

  const listed = await env.command(socket, "tabs.list");
  assert.equal(listed.ok, true, listed.error);
  assert.equal(listed.result.find((tab) => tab.tabId === first.result.tabId).groupId, groupA);
  assert.equal(listed.result.find((tab) => tab.tabId === second.result.tabId).groupId, groupB);
  assert.equal(listed.result.find((tab) => tab.tabId === 1).groupId, undefined);

  // Menyelesaikan group A tidak mengubah pony/title di group B.
  const doneA = await env.command(socket, "done", { groupId: groupA });
  assert.equal(doneA.ok, true, doneA.error);
  assert.equal(env.groups.get(groupA).title, "✅ Toolsmith");
  assert.equal(env.groups.get(groupB).title, "⏳ Toolsmith");
  assert.equal(env.stored.browserTabs[String(first.result.tabId)].status, "done");
  assert.equal(env.stored.browserTabs[String(second.result.tabId)].status, "working");

  // closeTabs hanya menutup tab yang dibuat Toolsmith di group B.
  const doneB = await env.command(socket, "done", { groupId: groupB, closeTabs: true });
  assert.equal(doneB.ok, true, doneB.error);
  assert.deepEqual(doneB.result.closed, [second.result.tabId]);
  assert.ok(env.tabList.some((tab) => tab.id === 1), "tab existing pertama tetap terbuka");
  assert.ok(env.tabList.some((tab) => tab.id === 2), "tab existing kedua tetap terbuka");
  assert.ok(env.tabList.some((tab) => tab.id === first.result.tabId), "tab group A tetap terbuka");
  assert.ok(!env.tabList.some((tab) => tab.id === second.result.tabId), "hanya tab group B yang ditutup");
});

test("browser_done menolak groupId yang hilang atau bukan group Toolsmith", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  const missing = await env.command(socket, "done", {});
  assert.equal(missing.ok, false);
  assert.match(missing.error, /groupId/);
  const unknown = await env.command(socket, "done", { groupId: 999 });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /tidak ditemukan/);
});

test("bar pengambilalihan: dikecilkan per tab, posisi geser disimpan, ambil alih lagi mulai penuh", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  assert.equal((await env.command(socket, "snapshot", { tabId: 1 })).ok, true);
  const sender = { tab: { id: 1, title: "Contoh", url: "https://example.com/" } };
  await env.context.bcHandleMessage({ type: "toolsmith:browserTakeover", taken: true }, sender);

  const mini = await env.context.bcHandleMessage({ type: "toolsmith:browserBar", mini: true }, sender);
  assert.equal(mini.ok, true);
  assert.equal(env.stored.browserTabs["1"].barMini, true);
  await env.context.bcHandleMessage({ type: "toolsmith:browserBar", pos: { x: 1.4, y: 0.25 } }, sender);
  assert.deepEqual(env.stored.browserUserbarPos, { x: 1, y: 0.25 }, "posisi dibatasi 0..1");
  await env.context.bcHandleMessage({ type: "toolsmith:browserBar", pos: { x: "a", y: 2 } }, sender);
  assert.deepEqual(env.stored.browserUserbarPos, { x: 1, y: 0.25 }, "nilai rusak diabaikan");

  const payload = await env.context.bcOverlayPayload(env.stored.browserTabs["1"]);
  assert.deepEqual(JSON.parse(JSON.stringify(payload.bar)), { mini: true, pos: { x: 1, y: 0.25 } });

  await env.context.bcHandleMessage({ type: "toolsmith:browserTakeover", taken: false }, sender);
  await env.context.bcHandleMessage({ type: "toolsmith:browserTakeover", taken: true }, sender);
  assert.equal(env.stored.browserTabs["1"].barMini, false);

  const other = await env.context.bcHandleMessage({ type: "toolsmith:browserBar", mini: true }, { tab: { id: 2 } });
  assert.equal(other.ok, false, "tab yang tidak dikendalikan ditolak");
});

test("back/forward/reload memakai riwayat tab dan memberi pesan jelas di ujung riwayat", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  env.tabList[0].back = ["https://example.com/awal"];
  const back = await env.command(socket, "back", { tabId: 1 }, 200);
  assert.equal(back.ok, true, back.error);
  assert.equal(back.result.url, "https://example.com/awal");
  const again = await env.command(socket, "back", { tabId: 1 }, 200);
  assert.equal(again.ok, false);
  assert.match(again.error, /Tidak ada halaman sebelumnya/);
  const forward = await env.command(socket, "forward", { tabId: 1 }, 200);
  assert.equal(forward.result.url, "https://example.com/");
  const reload = await env.command(socket, "reload", { tabId: 1 }, 200);
  assert.equal(reload.ok, true);
  assert.equal(env.tabList[0].reloaded, true);
  await flush();
  assert.ok(env.stored.browserActivity.some((entry) => entry.label === "Kembali ke halaman sebelumnya"));
});

test("scroll, select_option, dan history ditolak saat pengguna memegang tab; get_text tetap boleh", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  await env.command(socket, "snapshot", { tabId: 1 });
  await env.context.bcHandleMessage({ type: "toolsmith:browserTakeover", taken: true }, { tab: { id: 1 } });
  for (const [method, params] of [
    ["scroll", { tabId: 1, direction: "down" }],
    ["select_option", { tabId: 1, ref: "e1", values: ["a"] }],
    ["back", { tabId: 1 }],
    ["reload", { tabId: 1 }],
  ]) {
    const reply = await env.command(socket, method, params);
    assert.equal(reply.ok, false, method);
    assert.match(reply.error, /Pengguna sedang mengendalikan/, method);
  }
});

test("wait_for berhenti saat teks muncul dan melapor timedOut bila tidak", async () => {
  const env = setup();
  await flush();
  const socket = await env.enableAndAuth();
  const id = "w1";
  socket.message({ type: "command", id, method: "wait_for", params: { tabId: 1, text: "selesai", timeoutMs: 1000 } });
  await flush();
  assert.equal(socket.sent.find((m) => m.id === id), undefined, "belum boleh selesai");
  const missing = await env.command(socket, "wait_for", { tabId: 1 });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /membutuhkan text/);
});

test("fill_credential: hanya di domain yang diizinkan, hanya kolom password, rahasia tidak pernah keluar", async () => {
  const PASSWORD = "S3cret-xyz!";
  const USER = "budi@example.com";
  const page = () => makePage([
    el("form", {}, [
      el("input", { type: "email", "aria-label": "Email" }),
      el("input", { type: "password", "aria-label": "Sandi" }),
    ]),
  ], "https://login.example.com/");
  const env = setup({
    tabs: [{ id: 1, url: "https://login.example.com/", title: "Login", active: true, windowId: 10, status: "complete" }],
    pages: { 1: page() },
  });
  await flush();
  const socket = await env.enableAndAuth();
  const snap = await env.command(socket, "snapshot", { tabId: 1 });
  const emailRef = refOf(snap.result.snapshot, "Email");
  const passRef = refOf(snap.result.snapshot, "Sandi");
  const fill = (extra) => env.command(socket, "fill_credential", {
    tabId: 1, credential: "akun-budi", ref: passRef, usernameRef: emailRef,
    domains: ["example.com"], maskUsername: true, secret: { username: USER, password: PASSWORD }, ...extra,
  }, 11_000);

  const wrongDomain = await fill({ domains: ["tokopedia.com"] });
  assert.equal(wrongDomain.ok, false);
  assert.match(wrongDomain.error, /hanya boleh dipakai di tokopedia\.com/);

  const wrongField = await fill({ ref: emailRef, usernameRef: undefined });
  assert.equal(wrongField.ok, false);
  assert.match(wrongField.error, /bukan kolom password/);

  const ok = await fill({});
  assert.equal(ok.ok, true, ok.error);
  assert.deepEqual(ok.result.filled, ["username", "password"]);
  const inputs = env.pageMap[1].document.querySelectorAll("input");
  assert.equal(inputs[0].value, USER);
  assert.equal(inputs[1].value, PASSWORD);
  // Neither the reply to the server nor the activity log carry a secret,
  // and the hidden username is masked in the fresh snapshot.
  const reply = JSON.stringify(ok);
  assert.doesNotMatch(reply, /S3cret-xyz/);
  assert.doesNotMatch(reply, /budi@example\.com/);
  assert.match(ok.result.snapshot, /textbox "Email" \[ref=e\d+\]: •••• \[akun tersimpan\]/);
  await flush();
  const log = JSON.stringify(env.stored.browserActivity);
  assert.doesNotMatch(log, /S3cret-xyz/);
  assert.doesNotMatch(log, /budi@example\.com/);
  assert.ok(env.stored.browserActivity.some((e) => e.label === "Mengisi akun tersimpan" && e.detail === "akun akun-budi"));
});

test("fill_credential menolak halaman non-HTTPS", async () => {
  const env = setup({
    tabs: [{ id: 1, url: "http://example.com/login", title: "Login", active: true, windowId: 10, status: "complete" }],
    pages: { 1: makePage([el("input", { type: "password", "aria-label": "Sandi" })], "http://example.com/login") },
  });
  await flush();
  const socket = await env.enableAndAuth();
  const reply = await env.command(socket, "fill_credential", {
    tabId: 1, credential: "x", ref: "e1", domains: ["example.com"], secret: { password: "p" },
  });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /hanya diisi di halaman HTTPS/);
});

test("type mengetik per karakter dengan event keyboard, menghapus isi lama dulu", async () => {
  const input = el("input", { type: "text", "aria-label": "Cari", value: "lama" });
  const seen = [];
  const origDispatch = input.dispatchEvent.bind(input);
  input.dispatchEvent = (event) => {
    if (event.type === "input") seen.push(input.value);
    return origDispatch(event);
  };
  const env = setup({ pages: { 1: makePage([input]) } });
  await flush();
  const socket = await env.enableAndAuth();
  const snap = await env.command(socket, "snapshot", { tabId: 1 });
  const ref = refOf(snap.result.snapshot, "Cari");
  const reply = await env.command(socket, "type", { tabId: 1, ref, text: "kopi" }, 11_000);
  assert.equal(reply.ok, true);
  assert.equal(input.value, "kopi");
  // Cleared first, then one input event per character as the text grows.
  assert.deepEqual(seen, ["", "k", "ko", "kop", "kopi"]);
  const count = (type) => input.events.filter((name) => name === type).length;
  assert.equal(count("keydown"), 4);
  assert.equal(count("keyup"), 4);
  assert.equal(count("beforeinput"), 5); // clear + one per character
  assert.equal(count("change"), 1);

  // Background-tab timer throttling must not slow or break longer input.
  env.pageMap[1].window.setTimeout = () => {
    throw new Error("browser_type must not depend on page timers");
  };
  const longText = "L".repeat(500);
  const longReply = await env.command(socket, "type", { tabId: 1, ref, text: longText }, 40);
  assert.equal(longReply.ok, true, longReply.error);
  assert.equal(input.value, longText);
  assert.equal(input.events.filter((name) => name === "keydown").length, 4 + longText.length);
  assert.equal(input.events.filter((name) => name === "keyup").length, 4 + longText.length);
  assert.equal(
    env.scriptCalls.filter((call) => call.args[0] === "type").length,
    2 + Math.ceil(longText.length / 2),
    "type-info + input panjang harus diproses dalam beberapa batch terpisah",
  );
});

test("browser_type memakai timeout lima menit untuk menunggu page agent", async () => {
  const env = setup();
  let scriptCount = 0;
  env.chrome.scripting.executeScript = async () => {
    scriptCount += 1;
    if (scriptCount === 1) return [{ result: { textEntry: true } }];
    return new Promise(() => {});
  };
  assert.equal(runInContext("BC_TYPE_TIMEOUT_MS", env.context), 300_000);
  const pending = runInContext('bcTypeText(1, "e1", "prompt panjang", false)', env.context);
  pending.catch(() => {});
  await flush();
  const timeout = [...env.timers.timers.values()].find((timer) => timer.due === 300_000);
  assert.ok(timeout, "type-info/type batch must schedule the five-minute timeout");
});

test("type mempertahankan event per karakter untuk autocomplete", async () => {
  const input = el("input", { type: "text", "aria-label": "Autocomplete" });
  const observed = [];
  input.addEventListener("input", () => {
    if (input.value) observed.push(input.value);
  });
  const env = setup({ pages: { 1: makePage([input]) } });
  await flush();
  const socket = await env.enableAndAuth();
  const snap = await env.command(socket, "snapshot", { tabId: 1 });
  const ref = refOf(snap.result.snapshot, "Autocomplete");
  const reply = await env.command(socket, "type", { tabId: 1, ref, text: "tea" }, 11_000);
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(observed, ["t", "te", "tea"]);
});

test("type menghormati pembatalan beforeinput dan tetap melepas keyup", async () => {
  const input = el("input", { type: "text", "aria-label": "Cancelable", value: "old" });
  input.addEventListener("beforeinput", (event) => {
    if (event.inputType === "insertText" && event.data === "x") event.preventDefault();
  });
  const env = setup({ pages: { 1: makePage([input]) } });
  await flush();
  const socket = await env.enableAndAuth();
  const snap = await env.command(socket, "snapshot", { tabId: 1 });
  const ref = refOf(snap.result.snapshot, "Cancelable");
  const reply = await env.command(socket, "type", { tabId: 1, ref, text: "xY" }, 11_000);
  assert.equal(reply.ok, true, reply.error);
  assert.equal(input.value, "Y");
  assert.equal(input.events.filter((name) => name === "keyup").length, 2);
  assert.equal(input.events.filter((name) => name === "input").length, 2); // clear + accepted Y
});

test("type mengirim metadata keyboard yang benar untuk shift dan punctuation", async () => {
  const input = el("input", { type: "text", "aria-label": "Keyboard" });
  const env = setup({ pages: { 1: makePage([input]) } });
  await flush();
  const socket = await env.enableAndAuth();
  const snap = await env.command(socket, "snapshot", { tabId: 1 });
  const ref = refOf(snap.result.snapshot, "Keyboard");
  const reply = await env.command(socket, "type", { tabId: 1, ref, text: "A?" }, 11_000);
  assert.equal(reply.ok, true, reply.error);
  const keys = input.eventDetails.filter((event) => event.type === "keydown");
  assert.equal(keys[0].key, "A");
  assert.equal(keys[0].code, "KeyA");
  assert.equal(keys[0].shiftKey, true);
  assert.equal(keys[1].key, "?");
  assert.equal(keys[1].code, "Slash");
  assert.equal(keys[1].shiftKey, true);
  assert.equal(keys[0].isTrusted, false);
});

test("type mempertahankan selection input di antara batch", async () => {
  const input = el("input", { type: "text", "aria-label": "Caret", value: "stale" });
  input.addEventListener("input", () => {
    if (input.value === "abcdefgh") input.setSelectionRange(2, 4);
  });
  const env = setup({ pages: { 1: makePage([input]) } });
  await flush();
  const socket = await env.enableAndAuth();
  const snap = await env.command(socket, "snapshot", { tabId: 1 });
  const ref = refOf(snap.result.snapshot, "Caret");
  const reply = await env.command(socket, "type", { tabId: 1, ref, text: "abcdefghijkl" }, 11_000);
  assert.equal(reply.ok, true, reply.error);
  assert.equal(input.value, "abijklefgh");
  assert.equal(input.selectionStart, 6);
  assert.equal(input.selectionEnd, 6);
});

test("type contenteditable menghormati caret di antara batch", async () => {
  const editor = el("div", { contenteditable: "true", "aria-label": "Editor" }, ["stale"]);
  editor.addEventListener("input", () => {
    if (editor.textContent === "abcdefgh") env.pageMap[1].window.getSelection().collapse(editor, 2);
  });
  const env = setup({ pages: { 1: makePage([editor]) } });
  await flush();
  const socket = await env.enableAndAuth();
  const snap = await env.command(socket, "snapshot", { tabId: 1 });
  const ref = refOf(snap.result.snapshot, "Editor");
  const reply = await env.command(socket, "type", { tabId: 1, ref, text: "abcdefghijkl" }, 11_000);
  assert.equal(reply.ok, true, reply.error);
  assert.equal(editor.textContent, "abijklcdefgh");
  assert.equal(env.pageMap[1].window.getSelection().anchorNode, editor);
  assert.equal(env.pageMap[1].window.getSelection().anchorOffset, 6);
});

test("logo client tanpa ikon diambil dari favicon situs resminya dan di-cache", async () => {
  const fetched = [];
  const env = setup({
    async fetch(url) {
      fetched.push(url);
      if (url === "https://claude.ai/favicon.ico") {
        return new Response(new Uint8Array([0, 0, 1, 0, 1, 0]), { headers: { "content-type": "image/vnd.microsoft.icon" } });
      }
      if (url === "https://openai.com/favicon.ico") return new Response("<html>", { status: 404, headers: { "content-type": "text/html" } });
      if (url.startsWith("https://www.google.com/s2/favicons?domain=openai.com")) {
        return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
      }
      throw new Error("fetch tak terduga: " + url);
    },
  });
  await flush();
  const socket = await env.enableAndAuth();
  const send = (id, caller) => socket.message({ type: "command", id, method: "tabs.new", params: {}, caller });
  const overlayIcon = () => {
    const call = env.scriptCalls.filter((c) => c.func === "toolsmithOverlay" && c.args[0] === "show").at(-1);
    return call && call.args[1] && call.args[1].client && call.args[1].client.icon;
  };

  send("c1", { name: "claude-code", title: "Claude Code" });
  await flush();
  assert.match(overlayIcon() || "", /^data:image\/vnd\.microsoft\.icon;base64,/);

  send("c2", { name: "codex-mcp-client" });
  await flush();
  assert.match(overlayIcon() || "", /^data:image\/png;base64,/, "fallback ke layanan favicon");

  // Cached in storage: a second Claude tab does not fetch again.
  const before = fetched.length;
  send("c3", { name: "claude-ai", title: "Claude" });
  await flush();
  assert.equal(fetched.length, before);
  assert.ok(env.stored.browserClientIcons["claude.ai"].data);
});

test("submit tanpa <form> mengklik tombol Submit/Login di dekat kolom, bukan Sign up", async () => {
  const clicks = [];
  const user = el("input", { type: "text", "aria-label": "Username" });
  const pass = el("input", { type: "password", "aria-label": "Password" });
  const signup = el("button", {}, ["Sign up"]);
  const login = el("button", {}, ["Log in"]);
  signup.addEventListener("click", () => clicks.push("signup"));
  login.addEventListener("click", () => clicks.push("login"));
  const box = el("div", {}, [user, pass, signup, login]);
  const env = setup({ pages: { 1: makePage([box], "https://login.example.com/") } });
  await flush();
  const socket = await env.enableAndAuth();
  const snap = await env.command(socket, "snapshot", { tabId: 1 });
  const reply = await env.command(socket, "fill_credential", {
    tabId: 1, ref: refOf(snap.result.snapshot, "Password"), usernameRef: refOf(snap.result.snapshot, "Username"),
    credential: "demo", domains: ["example.com"], submit: true,
    secret: { username: "student", password: "Password123" },
  }, 11_000);
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.result.submitted, true);
  assert.equal(reply.result.submitVia, "button");
  assert.equal(reply.result.submitButton, "Log in");
  assert.deepEqual(clicks, ["login"]);
  assert.doesNotMatch(JSON.stringify(reply), /Password123/);
});

test("klik <select> memberi petunjuk select_option; select ganda tampil sebagai listbox", async () => {
  const single = el("select", { name: "dropdown" }, [el("option", { value: "dd1" }, ["Item 1"]), el("option", { value: "dd2" }, ["Item 2"])]);
  const multi = el("select", { name: "multipleselect[]", size: "3", multiple: "multiple" }, [el("option", { value: "m1" }, ["Satu"]), el("option", { value: "m2" }, ["Dua"])]);
  const env = setup({ pages: { 1: makePage([single, multi]) } });
  await flush();
  const socket = await env.enableAndAuth();
  const snap = await env.command(socket, "snapshot", { tabId: 1 });
  assert.match(snap.result.snapshot, /- combobox "dropdown" \[ref=e\d+\]/);
  assert.match(snap.result.snapshot, /- listbox "multipleselect" \[ref=e\d+\]/);
  const ref = refOf(snap.result.snapshot, "dropdown");
  const clicked = await env.command(socket, "click", { tabId: 1, ref }, 11_000);
  assert.equal(clicked.ok, true, clicked.error);
  assert.match(clicked.result.hint, /browser_select_option/);
  assert.match(clicked.result.hint, /Item 1, Item 2/);
});
