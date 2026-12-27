// Runs in the page's own JavaScript world (MAIN) at document_start.
//
// Wraps alert, confirm and prompt. By default the wrappers call the
// browser's own dialogs, so pages the user browses behave as always.
// Only after Toolsmith's page agent marks this document as a Toolsmith
// tab do they answer for the page instead of blocking it:
//   alert   -> closed
//   confirm -> false (dismissed), unless the next dialog was set to accept
//   prompt  -> null (cancelled), unless the next dialog was set to accept
// Every answered dialog is kept until the page agent collects it.
//
// The agent lives in an isolated world, so the two talk through
// synchronous CustomEvents on the document with JSON string details.
(function () {
  if (window.__toolsmithDialogHook) return;
  Object.defineProperty(window, "__toolsmithDialogHook", { value: true });

  var original = {
    alert: window.alert,
    confirm: window.confirm,
    prompt: window.prompt,
  };
  var active = false;
  var next = null; // { action: "accept" | "dismiss", promptText?: string }
  var answered = [];
  var MAX_KEPT = 20;
  var MAX_TEXT = 300;

  function record(type, message, response, value) {
    var entry = { type: type, message: String(message === undefined ? "" : message).slice(0, MAX_TEXT), response: response, at: Date.now() };
    if (value !== undefined) entry.value = String(value).slice(0, MAX_TEXT);
    answered.push(entry);
    if (answered.length > MAX_KEPT) answered.shift();
  }

  function takeNext() {
    var plan = next;
    next = null;
    return plan;
  }

  window.alert = function alert(message) {
    if (!active) return original.alert.apply(this, arguments);
    record("alert", message, "accepted");
  };
  window.confirm = function confirm(message) {
    if (!active) return original.confirm.apply(this, arguments);
    var plan = takeNext();
    var accept = Boolean(plan && plan.action === "accept");
    record("confirm", message, accept ? "accepted" : "dismissed");
    return accept;
  };
  window.prompt = function prompt(message, defaultValue) {
    if (!active) return original.prompt.apply(this, arguments);
    var plan = takeNext();
    if (plan && plan.action === "accept") {
      var value = plan.promptText !== undefined && plan.promptText !== null
        ? String(plan.promptText)
        : (defaultValue === undefined ? "" : String(defaultValue));
      record("prompt", message, "accepted", value);
      return value;
    }
    record("prompt", message, "dismissed");
    return null;
  };

  document.addEventListener("toolsmith:dialog-command", function (event) {
    var command;
    try {
      command = JSON.parse(String(event.detail || "{}"));
    } catch (e) {
      return;
    }
    var reply = { ok: true };
    if (command.op === "activate") {
      active = true;
    } else if (command.op === "deactivate") {
      active = false;
      next = null;
    } else if (command.op === "next") {
      active = true;
      next = { action: command.action === "accept" ? "accept" : "dismiss" };
      if (command.promptText !== undefined) next.promptText = command.promptText;
    } else if (command.op === "drain") {
      reply.dialogs = answered;
      answered = [];
    }
    document.dispatchEvent(new CustomEvent("toolsmith:dialog-reply", { detail: JSON.stringify(reply) }));
  });
})();
