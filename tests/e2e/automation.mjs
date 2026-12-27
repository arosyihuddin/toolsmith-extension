// End-to-end check of browser automation in a real Chromium.
//
// Loads a copy of the extension (with <all_urls> granted, which a user
// grants at runtime), serves tests/fixtures/automation.html from
// 127.0.0.1, and drives it through bcExecute in the extension's service
// worker: the same path MCP commands take (background -> executeScript ->
// page agent -> DOM).
//
// Run: PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core \
//      CHROME=/path/to/chrome bun tests/e2e/automation.mjs
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE || "playwright-core");
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

// Extension copy with the host permission a user grants at runtime.
const work = mkdtempSync(join(tmpdir(), "toolsmith-e2e-"));
const ext = join(work, "extension");
cpSync(root, ext, { recursive: true, filter: (src) => !src.includes(`${join(root, "tests")}`) && !src.includes(".git") });
const manifest = JSON.parse(readFileSync(join(ext, "manifest.json"), "utf8"));
manifest.host_permissions = ["<all_urls>"];
manifest.permissions = [...manifest.permissions, ...(manifest.optional_permissions || [])];
writeFileSync(join(ext, "manifest.json"), JSON.stringify(manifest, null, 2));

const fixture = readFileSync(join(here, "..", "fixtures", "automation.html"), "utf8");
// The cross-origin frame is served from "localhost" while the page is on
// 127.0.0.1: same server, different origin.
const pages = {
  "/child": `<!doctype html><title>Child</title><label>Cross frame input <input id="cross" aria-label="Cross frame input"></label>
    <iframe title="nested" srcdoc="<button onclick=&quot;this.textContent='Deep clicked'&quot;>Deep button</button>"></iframe>`,
  "/popup": "<!doctype html><title>Popup page</title><p>Popup content</p>",
};
const html = (body) => new Response(body, { headers: { "content-type": "text/html" } });
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    const path = new URL(request.url).pathname;
    if (pages[path]) return html(pages[path]);
    if (path === "/download/report.csv") {
      return new Response("a,b\n1,2\n", { headers: { "content-type": "text/csv", "content-disposition": 'attachment; filename="report.csv"' } });
    }
    return html(fixture.replace("CROSS_ORIGIN_URL", `http://localhost:${server.port}/child`));
  },
});

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? `\n     ${detail}` : ""}`);
};

const context = await chromium.launchPersistentContext(join(work, "profile"), {
  executablePath: process.env.CHROME,
  headless: true,
  viewport: { width: 1200, height: 900 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--headless=new"],
});
try {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent("serviceworker");
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForLoadState("load");
  const tabId = await worker.evaluate(async (url) => (await chrome.tabs.query({ url: url + "*" }))[0].id, `http://127.0.0.1:${server.port}/`);

  // bcHandleCommand is what a server command goes through.
  const run = (method, params = {}) => worker.evaluate(([m, p]) => bcHandleCommand(m, p), [method, { tabId, ...params }]);
  await worker.evaluate(() => bcSetDialogHook(true));
  await page.reload();
  await page.waitForLoadState("load");
  await page.waitForTimeout(300);
  const log = () => page.textContent("#log");
  let snap = "";
  const refresh = async () => { snap = (await run("snapshot")).snapshot; return snap; };
  const ref = (name) => {
    const line = snap.split("\n").find((l) => l.includes(`"${name}"`) && /\[ref=e\d+\]/.test(l));
    if (!line) throw new Error(`No ref for "${name}" in snapshot:\n${snap}`);
    return line.match(/\[ref=(e\d+)\]/)[1];
  };
  const attempt = async (name, fn) => {
    try { await fn(); } catch (err) { check(name, false, String(err && err.message || err).slice(0, 400)); }
  };

  await refresh();
  // Shadow DOM
  for (const name of ["Shadow button", "Slotted button", "Nested shadow button", "Closed shadow button"]) {
    check(`snapshot shows "${name}"`, snap.includes(`"${name}"`));
  }
  check("snapshot shows text inside a shadow root", snap.includes("Shadow card text"));
  await attempt("click inside open shadow root", async () => { await run("click", { ref: ref("Shadow button") }); check("click inside open shadow root", (await log()).includes("shadow-click")); });
  await refresh();
  await attempt("click on slotted light-DOM child", async () => { await run("click", { ref: ref("Slotted button") }); check("click on slotted light-DOM child", (await log()).includes("slotted-click")); });
  await refresh();
  await attempt("click inside nested shadow root", async () => { await run("click", { ref: ref("Nested shadow button") }); check("click inside nested shadow root", (await log()).includes("nested-shadow-click")); });
  await refresh();
  await attempt("click inside closed shadow root", async () => { await run("click", { ref: ref("Closed shadow button") }); check("click inside closed shadow root", (await log()).includes("closed-shadow-click")); });
  await attempt("wait_for selector inside shadow root", async () => { const r = await run("wait_for", { selector: "#inShadow", timeoutMs: 1000 }); check("wait_for selector inside shadow root", r && r.met !== false, JSON.stringify(r)); });
  await attempt("wait_for text inside shadow root", async () => { const r = await run("wait_for", { text: "Shadow card text", timeoutMs: 1000 }); check("wait_for text inside shadow root", r && r.met !== false, JSON.stringify(r)); });
  await attempt("get_text reads shadow content", async () => { const r = await run("get_text", {}); check("get_text reads shadow content", r.text.includes("Shadow card text"), r.text.slice(0, 300)); });

  // Hover
  await refresh();
  await attempt("hover opens a mouseenter menu", async () => {
    const after = await run("hover", { ref: ref("Products menu") });
    check("hover opens a mouseenter menu", after.snapshot.includes("Hover item"), after.snapshot.slice(0, 300));
  });
  await refresh();
  await attempt("hover elsewhere closes the menu", async () => {
    const after = await run("hover", { ref: ref("Somewhere else") });
    check("hover elsewhere closes the menu", (await log()).includes("hover-leave") && !after.snapshot.includes("Hover item"));
  });

  // Mouse buttons
  await refresh();
  await attempt("right click fires contextmenu with button 2", async () => { await run("click", { ref: ref("Right click me"), button: "right" }); check("right click fires contextmenu with button 2", (await log()).includes("contextmenu button=2")); });
  await refresh();
  await attempt("double click fires dblclick after two clicks", async () => { await run("click", { ref: ref("Double click me"), clickCount: 2 }); check("double click fires dblclick after two clicks", (await log()).includes("dblclick detail=2 clicks=2"), await log()); });
  await refresh();
  await attempt("shift click carries shiftKey", async () => { await run("click", { ref: ref("Shift click me"), modifiers: ["Shift"] }); check("shift click carries shiftKey", (await log()).includes("shift-click shiftKey=true")); });
  await attempt("unknown button is refused", async () => {
    let refused = false;
    try { await run("click", { ref: ref("Shift click me"), button: "back" }); } catch { refused = true; }
    check("unknown button is refused", refused);
  });

  // Drag and drop
  await refresh();
  await attempt("HTML5 drag moves a draggable card", async () => {
    const after = await run("drag", { from: ref("HTML5 card"), to: ref("HTML5 drop target") });
    check("HTML5 drag moves a draggable card", (await log()).includes("html5-drop html5Card") && after.dragMode === "html5", JSON.stringify({ mode: after.dragMode }));
  });
  await refresh();
  await attempt("pointer drag moves a card past the start threshold", async () => {
    const after = await run("drag", { from: ref("Pointer card"), to: ref("Pointer drop target") });
    check("pointer drag moves a card past the start threshold", (await log()).includes("pointer-drop") && after.dragMode === "pointer", JSON.stringify({ mode: after.dragMode }));
  });

  // Frames
  const frameRef = (name) => {
    const line = snap.split("\n").find((l) => l.includes(`"${name}"`) && /\[ref=f\d+:e\d+\]/.test(l));
    if (!line) throw new Error(`No frame ref for "${name}" in snapshot:\n${snap.slice(-1500)}`);
    return line.match(/\[ref=(f\d+:e\d+)\]/)[1];
  };
  await refresh();
  await attempt("snapshot reaches a same-origin iframe", async () => check("snapshot reaches a same-origin iframe", Boolean(frameRef("Frame button"))));
  await attempt("snapshot reaches a cross-origin iframe", async () => check("snapshot reaches a cross-origin iframe", Boolean(frameRef("Cross frame input"))));
  await attempt("nested iframe sits under its parent frame", async () => {
    const lines = snap.split("\n");
    const parent = lines.findIndex((l) => l.includes("Cross frame input"));
    const deep = lines.findIndex((l) => l.includes('"Deep button"'));
    const indent = (l) => l.match(/^\s*/)[0].length;
    check("nested iframe sits under its parent frame", parent >= 0 && deep > parent && indent(lines[deep]) > indent(lines[parent]), lines.slice(Math.max(0, parent - 2), deep + 1).join("\n"));
  });
  check("hidden iframe stays out of the snapshot", !snap.includes("Hidden frame button"));
  await attempt("click inside a same-origin iframe", async () => {
    const after = await run("click", { ref: frameRef("Frame button") });
    check("click inside a same-origin iframe", after.snapshot.includes("Frame clicked"));
  });
  await refresh();
  await attempt("type inside a cross-origin iframe", async () => {
    await run("type", { ref: frameRef("Cross frame input"), text: "hello frame" });
    const child = page.frames().find((f) => f.url().includes("/child"));
    check("type inside a cross-origin iframe", (await child.inputValue("#cross")) === "hello frame");
  });
  await refresh();
  await attempt("click inside a nested iframe", async () => {
    const after = await run("click", { ref: frameRef("Deep button") });
    check("click inside a nested iframe", after.snapshot.includes("Deep clicked"));
  });
  await refresh();
  await attempt("drag across frames is refused", async () => {
    let refused = "";
    try { await run("drag", { from: ref("Pointer drop target"), to: frameRef("Frame clicked") }); } catch (err) { refused = String(err.message); }
    check("drag across frames is refused", refused.includes("frame yang sama"), refused);
  });

  // Dialogs
  await refresh();
  await attempt("alert is closed and reported", async () => {
    const after = await run("click", { ref: ref("Show alert") });
    check("alert is closed and reported", (await log()).includes("alert-returned") && (after.dialogs || []).some((d) => d.type === "alert" && d.message === "Saved"), JSON.stringify(after.dialogs));
  });
  await refresh();
  await attempt("confirm is dismissed by default", async () => {
    const after = await run("click", { ref: ref("Ask confirm") });
    check("confirm is dismissed by default", (await log()).includes("confirm=false") && (after.dialogs || []).some((d) => d.type === "confirm" && d.response === "dismissed"), JSON.stringify(after.dialogs));
  });
  await refresh();
  await attempt("confirm is accepted after handle_dialog", async () => {
    await run("dialog", { action: "accept" });
    await run("click", { ref: ref("Ask confirm") });
    check("confirm is accepted after handle_dialog", (await log()).includes("confirm=true"));
  });
  await refresh();
  await attempt("prompt gets the given text", async () => {
    await run("dialog", { action: "accept", promptText: "Era" });
    await run("click", { ref: ref("Ask prompt") });
    check("prompt gets the given text", (await log()).includes('prompt="Era"'));
  });
  await refresh();
  await attempt("prompt is cancelled by default", async () => {
    await run("click", { ref: ref("Ask prompt") });
    check("prompt is cancelled by default", (await log()).includes("prompt=null"));
  });
  await attempt("a tab Toolsmith does not drive keeps native dialogs", async () => {
    const own = await context.newPage();
    await own.goto(`http://127.0.0.1:${server.port}/`);
    await own.waitForLoadState("load");
    const dialog = own.waitForEvent("dialog", { timeout: 5000 });
    await own.evaluate(() => setTimeout(() => document.getElementById("confirmBtn").click(), 0));
    const seen = await dialog.then(async (d) => { const type = d.type(); await d.dismiss(); return type; }, (err) => "none: " + err.message.slice(0, 60));
    await own.waitForTimeout(200);
    check("a tab Toolsmith does not drive keeps native dialogs", seen === "confirm" && (await own.textContent("#log")).includes("confirm=false"),
      `seen=${seen} log=${JSON.stringify(await own.textContent("#log"))}`);
    await own.close();
  });

  // Popup
  await refresh();
  await attempt("popup opened by a click is reported and attached", async () => {
    const after = await run("click", { ref: ref("Open popup") });
    const opened = (after.opened || [])[0];
    const tabs = await run("tabs.list");
    const listed = tabs.find((t) => opened && t.tabId === opened.tabId);
    check("popup opened by a click is reported and attached", Boolean(opened) && listed && listed.openerTabId === tabId && listed.controlledBy === "toolsmith",
      JSON.stringify({ opened: after.opened, listed }));
  });
  await attempt("wait_for newTab sees the popup", async () => {
    const waited = await run("wait_for", { newTab: true, timeoutMs: 3000 });
    check("wait_for newTab sees the popup", waited.met === true && waited.newTab && /\/popup/.test(waited.newTab.url), JSON.stringify(waited));
  });

  // Upload
  const b64 = (text) => Buffer.from(text).toString("base64");
  const host = "127.0.0.1";
  await refresh();
  await attempt("upload fills a file input", async () => {
    const after = await run("upload", { ref: ref("Upload one"), expectedHost: host, files: [{ name: "a.txt", mimeType: "text/plain", data: b64("alpha") }] });
    await page.waitForTimeout(200);
    check("upload fills a file input", after.uploadMode === "input" && (await log()).includes("single-change a.txt:text/plain:alpha"), await log());
  });
  await refresh();
  await attempt("upload fills a multiple file input", async () => {
    await run("upload", { ref: ref("Upload many"), expectedHost: host, files: [{ name: "a.txt", mimeType: "text/plain", data: b64("1") }, { name: "b.txt", mimeType: "text/plain", data: b64("2") }] });
    await page.waitForTimeout(200);
    check("upload fills a multiple file input", (await log()).includes("many-change a.txt:text/plain:1,b.txt:text/plain:2"));
  });
  await refresh();
  await attempt("upload drops files on a drop zone", async () => {
    const after = await run("upload", { ref: ref("Drop files here"), expectedHost: host, files: [{ name: "c.txt", mimeType: "text/plain", data: b64("3") }] });
    check("upload drops files on a drop zone", after.uploadMode === "drop" && (await log()).includes("drop-files c.txt"));
  });
  await refresh();
  await attempt("upload into a drop zone fills its file input", async () => {
    const after = await run("upload", { ref: ref("Zone with input"), expectedHost: host, files: [{ name: "d.txt", mimeType: "text/plain", data: b64("4") }] });
    await page.waitForTimeout(200);
    check("upload into a drop zone fills its file input", after.uploadMode === "input" && (await log()).includes("zoneInput-change d.txt:text/plain:4"), await log());
  });
  await refresh();
  await attempt("upload refuses a different host", async () => {
    let refused = "";
    try { await run("upload", { ref: ref("Upload one"), expectedHost: "example.com", files: [{ name: "a.txt", mimeType: "text/plain", data: b64("x") }] }); } catch (err) { refused = String(err.message); }
    check("upload refuses a different host", refused.includes("bukan example.com"), refused);
  });
  await attempt("upload refuses several files for a single input", async () => {
    let refused = "";
    try { await run("upload", { ref: ref("Upload one"), expectedHost: host, files: [{ name: "a", data: b64("1") }, { name: "b", data: b64("2") }] }); } catch (err) { refused = String(err.message); }
    check("upload refuses several files for a single input", refused.includes("satu file"), refused);
  });

  // Downloads
  await refresh();
  await attempt("download from a Toolsmith tab is reported", async () => {
    await run("click", { ref: ref("Download report") });
    const waited = await worker.evaluate(() => bcHandleCommand("downloads", { action: "wait", timeoutMs: 8000 }));
    // Playwright saves downloads under random names; in a normal Chrome
    // profile the name is report.csv.
    const name = waited.download && waited.download.filename;
    check("download from a Toolsmith tab is reported", waited.met === true && (name === "report.csv" || /^[0-9a-f-]{36}$/.test(name)) &&
      waited.download.host === "127.0.0.1" && waited.download.tabId === tabId && waited.download.mime === "text/csv",
      JSON.stringify(waited));
    const listed = await worker.evaluate(() => bcHandleCommand("downloads", { action: "list" }));
    check("downloads list keeps names and status only", listed.downloads.length >= 1 && !("url" in listed.downloads[0]) && listed.downloads[0].state === "complete", JSON.stringify(listed));
  });
} finally {
  await context.close();
  server.stop(true);
  rmSync(work, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} pass, ${failed} fail`);
process.exit(failed ? 1 : 0);
