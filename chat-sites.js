const BUILT_IN_CHAT_SITES = {
  "gemini.google.com": "gemini",
  "meta.ai": "metaai",
  "www.meta.ai": "metaai",
  "ptero.pro": "ptero",
  "www.ptero.pro": "ptero",
};

const CHAT_SITE_FIELDS = ["editor", "send", "response", "stop", "toolbar"];
const ARENA_CHAT_SITE = {
  name: "Arena",
  origin: "https://arena.ai",
  editor: 'textarea:not([disabled]):not([readonly]), [contenteditable="true"]',
  send: 'button[type="submit"], button[aria-label*="Send" i], button[data-testid*="send" i]',
  response: 'ol[data-perf-target="transcript"] > div[class~="max-w-[800px]"]:not([class~="justify-end"])',
  stop: 'button[aria-label*="Stop" i], button[data-testid*="stop" i], [role="button"][aria-label*="Stop" i]',
  toolbar: "",
};


const OLD_DEEPSEEK_INPUT = "#chat-input";
const OLD_DEEPSEEK_SEND = 'button[aria-label="Send message"], [data-testid="send-button"], [role="button"]:has(> .ds-icon > svg[viewBox="0 0 14 16"])';

const DEEPSEEK_CHAT_SITE = {
  name: "DeepSeek",
  origin: "https://chat.deepseek.com",
  editor: `${OLD_DEEPSEEK_INPUT}, textarea[placeholder="Message DeepSeek"], textarea[name="search"].ds-scroll-area`,
  send: `${OLD_DEEPSEEK_SEND}, [role="button"].ds-button--primary.ds-button--circle:has(> .ds-button__icon svg path[d^="M8.3125"])`,
  response: '[data-message-author-role="assistant"], .ds-markdown.ds-assistant-message-main-content',
  stop: 'button[aria-label^="Stop"], [role="button"][aria-label^="Stop"], [data-testid="stop-button"]',
};

function updateChatSitePreset(site) {
  if (site.origin !== DEEPSEEK_CHAT_SITE.origin) return site;
  return {
    ...site,
    editor: site.editor === OLD_DEEPSEEK_INPUT ? DEEPSEEK_CHAT_SITE.editor : site.editor,
    send: site.send === OLD_DEEPSEEK_SEND ? DEEPSEEK_CHAT_SITE.send : site.send,
  };
}

function chatSiteOrigin(value) {
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Gunakan URL situs HTTP atau HTTPS.");
  }
  if (Object.hasOwn(BUILT_IN_CHAT_SITES, url.hostname)) {
    throw new Error("Situs ini sudah didukung oleh Toolsmith.");
  }
  return url.origin;
}

function chatSiteMatch(origin) {
  const { protocol, hostname } = new URL(origin);
  return `${protocol}//${hostname}/*`;
}
