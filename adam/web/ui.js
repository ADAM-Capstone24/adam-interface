/** Small helpers shared by the interface on the Pi and the online simulator. */
export const $ = (id) => document.getElementById(id);

/** Build an element. Text is always set as text, never as HTML. */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("aria-") || key === "role") el.setAttribute(key, value);
    else el[key] = value;
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

let toastTimer;
export function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 4000);
}

export function segments(box, values, current, choose) {
  box.replaceChildren(...values.map((v) => h("button", {
    textContent: v, "aria-pressed": String(v === current),
    onclick: () => { choose(v); segments(box, values, v, choose); },
  })));
}

// Dialogs are not modal in the browser's sense: that would disable the Stop
// button. The page below the header is made inert instead.
let dialogDone = null;
function setInert(on) {
  for (const el of [document.querySelector("main"), $("banner"), $("job")]) if (el) el.inert = on;
  $("shade").hidden = !on;
}
export function openDialog() {
  setInert(true);
  $("dialog").show();
}
export function closeDialog(confirmed = false) {
  if (!$("dialog").open) return;
  setInert(false);
  $("dialog").close();
  const done = dialogDone;
  dialogDone = null;
  done?.(confirmed);
}
addEventListener("keydown", (e) => { if (e.key === "Escape") closeDialog(); });

/** Resolves true when confirmed. Required checkboxes must be ticked first. */
export function ask(title, body, confirm, cancel = "Back") {
  closeDialog();
  return new Promise((resolve) => {
    const dialog = $("dialog");
    dialog.replaceChildren(h("form", {
      onsubmit: (e) => { e.preventDefault(); closeDialog(true); },
    }, h("h2", {}, title),
      body.map((b) => (typeof b === "string" ? h("p", {}, b) : b)),
      h("div", { className: "row" },
        h("button", { type: "button", onclick: () => closeDialog() }, cancel),
        h("button", { className: "primary" }, confirm))));
    dialogDone = resolve;
    openDialog();
  });
}

// Light or dark. Until someone chooses, the page follows the device's setting.
const dark = matchMedia("(prefers-color-scheme: dark)");
function showTheme() {
  const isDark = (document.documentElement.style.colorScheme || (dark.matches ? "dark" : "light")) === "dark";
  $("theme").textContent = isDark ? "☀" : "☾";
  $("theme").title = isDark ? "Switch to light mode" : "Switch to dark mode";
  $("theme").setAttribute("aria-label", $("theme").title);
  return isDark;
}
$("theme").onclick = () => {
  const next = showTheme() ? "light" : "dark";
  document.documentElement.style.colorScheme = next;
  try { localStorage.setItem("adam-theme", next); } catch { /* not kept, still works now */ }
  showTheme();
};
dark.addEventListener("change", showTheme);
showTheme();
