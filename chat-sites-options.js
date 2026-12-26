const chatSiteForm = document.getElementById("chatSiteForm");
const chatSiteDialog = document.getElementById("chatSiteDialog");
const chatSiteFormState = document.getElementById("chatSiteFormState");
const chatSiteList = document.getElementById("chatSiteList");
const chatSiteFeedback = document.getElementById("chatSiteFeedback");
const addChatSite = document.getElementById("addChatSite");
const addDeepSeek = document.getElementById("addDeepSeek");
const addArena = document.getElementById("addArena");
const resetArenaSelectors = document.getElementById("resetArenaSelectors");
const resetDeepSeekSelectors = document.getElementById("resetDeepSeekSelectors");
const siteSelectors = chatSiteForm.querySelector("details");
let editingChatSite = null;

async function getCustomChatSites() {
  const { customChatSites } = await chrome.storage.local.get({ customChatSites: [] });
  return customChatSites.map(updateChatSitePreset);
}

// Errors while the modal is open show inside it; everything else
// lands in the page notice.
function chatSiteMessage(text, error = false) {
  if (error && chatSiteDialog.open) {
    chatSiteFormState.textContent = text;
    return;
  }
  chatSiteFormState.textContent = "";
  chatSiteFeedback.textContent = text;
  chatSiteFeedback.toggleAttribute("data-error", error);
}

function showChatSiteForm(site, trigger) {
  editingChatSite = trigger;
  chatSiteForm.dataset.id = site?.id || "";
  chatSiteForm.elements.origin.value = site?.origin || "";
  chatSiteForm.elements.origin.readOnly = Boolean(site?.id);
  chatSiteForm.elements.siteName.value = site?.name || "";
  for (const field of CHAT_SITE_FIELDS) {
    chatSiteForm.elements[field].value = site?.[field] || "";
  }
  resetDeepSeekSelectors.hidden = site?.origin !== DEEPSEEK_CHAT_SITE.origin;
  resetArenaSelectors.hidden = site?.origin !== ARENA_CHAT_SITE.origin;
  siteSelectors.open = true;
  document.getElementById("chatSiteFormTitle").textContent = site?.id ? "Ubah situs" : "Tambah situs";
  chatSiteMessage("");
  if (!chatSiteDialog.open) chatSiteDialog.showModal();
  (site?.id ? chatSiteForm.elements.siteName : chatSiteForm.elements.origin).focus();
}

function hideChatSiteForm() {
  if (chatSiteDialog.open) chatSiteDialog.close();
}

chatSiteDialog.addEventListener("close", () => {
  chatSiteForm.dataset.id = "";
  chatSiteFormState.textContent = "";
  (editingChatSite?.isConnected ? editingChatSite : addChatSite).focus();
});

addChatSite.addEventListener("click", () => showChatSiteForm(null, addChatSite));
addDeepSeek.addEventListener("click", async () => {
  const site = { ...DEEPSEEK_CHAT_SITE, id: "chat-" + crypto.randomUUID() };
  const saved = await saveChatSite(site, addDeepSeek);
  if (saved) document.getElementById(`open-${site.id}`)?.focus();
});
addArena.addEventListener("click", async () => {
  const sites = await getCustomChatSites();
  const existing = sites.find(({ origin }) =>
    ["arena.ai", "lmarena.ai", "www.lmarena.ai"].includes(new URL(origin).hostname),
  );
  const site = {
    ...ARENA_CHAT_SITE,
    id: existing?.origin === ARENA_CHAT_SITE.origin
      ? existing.id
      : "chat-" + crypto.randomUUID(),
    editor: existing?.editor || ARENA_CHAT_SITE.editor,
    send: existing?.send || ARENA_CHAT_SITE.send,
    toolbar: existing?.toolbar || "",
  };
  const saved = await saveChatSite(site, addArena);
  if (saved) document.getElementById(`open-${site.id}`)?.focus();
});
document.getElementById("cancelChatSite").addEventListener("click", hideChatSiteForm);
resetDeepSeekSelectors.addEventListener("click", () => {
  for (const field of CHAT_SITE_FIELDS) {
    chatSiteForm.elements[field].value = DEEPSEEK_CHAT_SITE[field] || "";
  }
  chatSiteMessage("Preset DeepSeek dimuat. Klik Simpan situs untuk menerapkannya.");
});
resetArenaSelectors.addEventListener("click", () => {
  for (const field of CHAT_SITE_FIELDS) {
    chatSiteForm.elements[field].value = ARENA_CHAT_SITE[field] || "";
  }
  chatSiteMessage("Preset Arena dimuat. Klik Simpan situs untuk menerapkannya.");
});
chatSiteForm.addEventListener("invalid", (event) => {
  if (siteSelectors.contains(event.target)) siteSelectors.open = true;
}, true);

function registerChatSite(site) {
  return chrome.scripting.registerContentScripts([{
    id: site.id,
    matches: [chatSiteMatch(site.origin)],
    js: ["chat-sites.js", "server-aliases.js", "content.js"],
    css: ["theme.css", "content.css"],
    runAt: "document_idle",
    persistAcrossSessions: true,
  }]);
}

async function ensureChatSiteRegistered(site) {
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [site.id] });
  const match = chatSiteMatch(site.origin);
  if (existing.some((script) => script.matches?.includes(match))) {
    return { changed: false, previous: null };
  }

  if (existing.length) {
    await chrome.scripting.unregisterContentScripts({ ids: [site.id] });
  }
  try {
    await registerChatSite(site);
  } catch (error) {
    if (existing.length) await chrome.scripting.registerContentScripts(existing);
    throw error;
  }
  return { changed: true, previous: existing[0] || null };
}

chatSiteForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = event.submitter || chatSiteForm.querySelector('[type="submit"]');
  if (submit.disabled) return;

  let site;
  try {
    const data = new FormData(chatSiteForm);
    const origin = chatSiteOrigin(data.get("origin").trim());
    site = {
      id: chatSiteForm.dataset.id || "chat-" + crypto.randomUUID(),
      origin,
      name: data.get("siteName").trim() || new URL(origin).hostname,
    };
    for (const field of CHAT_SITE_FIELDS) {
      const input = chatSiteForm.elements[field];
      site[field] = input.value.trim();
      try {
        if (!site[field] && input.required) throw new Error();
        if (site[field]) document.querySelector(site[field]);
      } catch {
        siteSelectors.open = true;
        input.focus();
        throw new Error("Periksa selector CSS di kolom yang disorot.");
      }
    }
  } catch (error) {
    chatSiteMessage(error.message, true);
    return;
  }

  if (await saveChatSite(site, submit)) hideChatSiteForm();
});

async function saveChatSite(site, button) {
  button.disabled = true;
  const match = chatSiteMatch(site.origin);
  try {
    const allowed = await chrome.permissions.request({ origins: [match] });
    if (!allowed) throw new Error("Izin situs belum diberikan.");

    const sites = await getCustomChatSites();
    const previous = sites.find(({ id }) => id === site.id);
    if (sites.some((entry) => entry.id !== site.id && chatSiteMatch(entry.origin) === match)) {
      throw new Error("Domain ini sudah ada. Gunakan tombol Ubah pada daftar situs.");
    }
    const registration = await ensureChatSiteRegistered(site);
    try {
      const customChatSites = previous
        ? sites.map((entry) => entry.id === site.id ? site : entry)
        : [...sites, site];
      await chrome.storage.local.set({ customChatSites });
    } catch (error) {
      if (registration.changed) {
        await chrome.scripting.unregisterContentScripts({ ids: [site.id] });
        if (registration.previous) {
          await chrome.scripting.registerContentScripts([registration.previous]);
        }
      }
      throw error;
    }

    await renderChatSites();
    chatSiteMessage(`Buka atau muat ulang ${site.name}, lalu nyalakan Toolsmith di chat.`);
    return true;
  } catch (error) {
    chatSiteMessage(error.message, true);
    return false;
  } finally {
    button.disabled = false;
  }
}

async function renderChatSites() {
  const sites = await getCustomChatSites();
  addDeepSeek.hidden = sites.some(({ origin }) => origin === DEEPSEEK_CHAT_SITE.origin);
  chatSiteList.replaceChildren();
  chatSiteList.hidden = !sites.length;
  document.getElementById("chatSiteEmpty").hidden = Boolean(sites.length);

  for (const site of sites) {
    const row = document.createElement("li");
    row.className = "server-item";
    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.textContent = (site.name || "?").trim().charAt(0).toUpperCase();
    const main = document.createElement("div");
    main.className = "server-main";
    const titleRow = document.createElement("div");
    titleRow.className = "server-title";
    const name = document.createElement("span");
    name.className = "server-name";
    name.textContent = site.name;
    titleRow.append(name);
    const address = document.createElement("div");
    address.className = "server-sub mono";
    address.textContent = site.origin;
    main.append(titleRow, address);

    const actions = document.createElement("div");
    actions.className = "server-actions";
    const open = iconButton("external", `Buka ${site.name}`, { text: "Buka", className: "secondary small" });
    open.id = `open-${site.id}`;
    open.addEventListener("click", async () => {
      open.disabled = true;
      try {
        const allowed = await chrome.permissions.request({ origins: [chatSiteMatch(site.origin)] });
        if (!allowed) throw new Error("Izin situs belum diberikan.");
        await ensureChatSiteRegistered(site);
        await chrome.tabs.create({ url: site.origin });
      } catch (error) {
        chatSiteMessage(error.message, true);
      } finally {
        open.disabled = false;
      }
    });
    const edit = iconButton("pencil", `Ubah ${site.name}`);
    edit.addEventListener("click", () => showChatSiteForm(site, edit));
    const remove = iconButton("trash", `Hapus ${site.name}`, { className: "danger" });
    remove.addEventListener("click", async () => {
      if (!await confirmRemoval(
        "Hapus situs chat?",
        `Toolsmith akan dinonaktifkan di ${site.name} dan chat aktif dari situs ini akan dihapus dari daftar.`,
      )) return;
      remove.disabled = true;
      let unregistered = false;
      try {
        const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [site.id] });
        if (registered.length) {
          await chrome.scripting.unregisterContentScripts({ ids: [site.id] });
          unregistered = true;
        }
        const { customChatSites, armedChats } = await chrome.storage.local.get({ customChatSites: [], armedChats: {} });
        await chrome.storage.local.set({
          customChatSites: customChatSites.filter(({ id }) => id !== site.id),
          armedChats: Object.fromEntries(Object.entries(armedChats).filter(([, record]) => record.siteId !== site.id)),
        });
        if (chatSiteForm.dataset.id === site.id) hideChatSiteForm();
        unregistered = false;
        await renderChatSites();
        addChatSite.focus();
        chatSiteMessage(`${site.name} dihapus dari situs chat.`);
      } catch (error) {
        if (unregistered) await registerChatSite(site).catch(() => {});
        chatSiteMessage(error.message, true);
      } finally {
        remove.disabled = false;
      }
    });
    actions.append(open, edit, remove);
    row.append(avatar, main, actions);
    chatSiteList.append(row);
  }
}
