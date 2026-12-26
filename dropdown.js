// Console-style dropdown (like Toolsmith Console's <OptionDropdown>)
// layered over a native <select>. The select stays the source of
// truth: picking an item sets select.value and fires "change", so
// existing listeners keep working. Options may carry
// data-description for a second line in the menu.
//
// Usage: enhanceSelect(selectElement) → returns the trigger button.

function enhanceSelect(select) {
  if (select._dropdownTrigger) return select._dropdownTrigger;

  const wrap = document.createElement("div");
  wrap.className = "dropdown";
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "dropdown-trigger";
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  const label = document.createElement("span");
  label.className = "dropdown-label";
  const chevron = icon("chevron", 14);
  chevron.classList.add("dropdown-chevron");
  trigger.append(label, chevron);

  const menu = document.createElement("div");
  menu.className = "dropdown-menu";
  menu.setAttribute("role", "listbox");
  menu.hidden = true;
  const menuId = `dd-${Math.random().toString(36).slice(2, 9)}`;
  menu.id = menuId;
  trigger.setAttribute("aria-controls", menuId);

  select.classList.add("dropdown-native");
  select.tabIndex = -1;
  select.setAttribute("aria-hidden", "true");
  select.after(wrap);
  wrap.append(trigger, menu);
  select._dropdownTrigger = trigger;

  // Name the trigger after the select's label, and let clicks on
  // that label open the menu instead of focusing the hidden select.
  const labelEl = select.labels && select.labels[0];
  if (labelEl) {
    const text = [...labelEl.childNodes]
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent.trim())
      .join(" ")
      .trim() || labelEl.textContent.trim();
    if (text) trigger.setAttribute("aria-label", `${text}: `);
    labelEl.addEventListener("click", (event) => {
      if (event.target === labelEl || !wrap.contains(event.target)) {
        event.preventDefault();
        trigger.focus();
      }
    });
  }

  function current() {
    return select.options[select.selectedIndex] || null;
  }

  function sync() {
    const option = current();
    label.textContent = option ? option.textContent : "Pilih…";
    label.classList.toggle("placeholder", !option);
    trigger.disabled = select.disabled || !select.options.length;
    const name = trigger.getAttribute("aria-label");
    if (name) trigger.setAttribute("aria-label", name.replace(/: .*$/, ": ") + (option ? option.textContent : ""));
    if (!menu.hidden) build();
  }

  function build() {
    menu.replaceChildren();
    for (const option of select.options) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "dropdown-item";
      item.setAttribute("role", "option");
      item.dataset.value = option.value;
      item.disabled = option.disabled;
      const selected = option.selected;
      item.setAttribute("aria-selected", String(selected));
      const check = document.createElement("span");
      check.className = "dropdown-check";
      if (selected) check.append(icon("check", 14));
      const text = document.createElement("span");
      text.className = "dropdown-text";
      const title = document.createElement("span");
      title.className = "dropdown-title";
      title.textContent = option.textContent;
      text.append(title);
      if (option.dataset.description) {
        const desc = document.createElement("span");
        desc.className = "dropdown-desc";
        desc.textContent = option.dataset.description;
        text.append(desc);
      }
      item.append(check, text);
      item.addEventListener("click", () => choose(option.value));
      menu.append(item);
    }
  }

  function choose(value) {
    const changed = select.value !== value;
    select.value = value;
    close(true);
    if (changed) select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function items() {
    return [...menu.querySelectorAll(".dropdown-item:not(:disabled)")];
  }

  function open() {
    if (trigger.disabled || !menu.hidden) return;
    build();
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    wrap.classList.add("open");
    // Open upwards when there is no room below.
    const rect = trigger.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom;
    wrap.classList.toggle("drop-up", below < Math.min(menu.scrollHeight + 12, 280) && rect.top > below);
    const target = menu.querySelector('[aria-selected="true"]') || items()[0];
    target?.focus();
    document.addEventListener("pointerdown", onOutside, true);
  }

  function close(focusTrigger = false) {
    if (menu.hidden) return;
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    wrap.classList.remove("open", "drop-up");
    document.removeEventListener("pointerdown", onOutside, true);
    if (focusTrigger) trigger.focus();
  }

  function onOutside(event) {
    if (!wrap.contains(event.target)) close();
  }

  trigger.addEventListener("click", () => (menu.hidden ? open() : close(true)));
  trigger.addEventListener("keydown", (event) => {
    if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
      event.preventDefault();
      open();
    }
  });
  menu.addEventListener("keydown", (event) => {
    const list = items();
    const index = list.indexOf(document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      list[Math.min(index + 1, list.length - 1)]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      list[Math.max(index - 1, 0)]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      list[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      list[list.length - 1]?.focus();
    } else if (event.key === "Escape") {
      // Keep Escape from also closing a surrounding <dialog>.
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Tab") {
      close();
    }
  });

  // Stay in sync with code that rebuilds options, sets .value or
  // toggles .disabled on the select directly.
  new MutationObserver(sync).observe(select, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["disabled"],
  });
  const valueProp = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  Object.defineProperty(select, "value", {
    configurable: true,
    get() { return valueProp.get.call(this); },
    set(next) { valueProp.set.call(this, next); sync(); },
  });
  select.addEventListener("change", sync);

  sync();
  return trigger;
}
