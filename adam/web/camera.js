import { h } from "./ui.js";

const HIDDEN = "adam-camera-hidden";
const STALE = 2500;   // ms without a new picture before the view says so

/** The camera view. It connects only while it can be seen, so the camera on the
 *  Pi stays off otherwise. Each picture is asked for once the last one is shown. */
export function createCamera(box, showButton) {
  const image = h("img", { alt: "Live view of the machine", hidden: true });
  const note = h("div", { className: "note", role: "status" });
  const hide = h("button", { onclick: () => choose(true) }, "Hide");
  box.replaceChildren(image, note, hide);
  showButton.onclick = () => choose(false);
  let socket = null;
  let wanted = false;   // the page with the camera is open
  let last = 0;
  let retry = 0;
  let url = "";

  const hidden = () => localStorage.getItem(HIDDEN) === "1";
  function choose(value) {
    localStorage.setItem(HIDDEN, value ? "1" : "0");
    update();
  }
  function say(text) {
    note.textContent = text;
    note.hidden = !text;
    box.classList.toggle("old", Boolean(text));
    box.classList.toggle("off", text.startsWith("No camera found"));   // no need for a large empty box
  }
  function forget() {   // an old picture must not look like the machine as it is now
    image.hidden = true;
    URL.revokeObjectURL(url);
    url = "";
  }

  function open() {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/camera`);
    socket = ws;
    ws.binaryType = "blob";
    let reason = "";
    if (!box.classList.contains("off")) say("Starting the camera");
    ws.onopen = () => ws.send("next");
    ws.onmessage = async ({ data }) => {
      if (ws !== socket) return;
      if (typeof data === "string") { reason = data; return; }
      const next = URL.createObjectURL(data);
      image.src = next;
      try { await image.decode(); } catch { /* one damaged picture; the next replaces it */ }
      URL.revokeObjectURL(url);
      url = next;
      if (ws !== socket) return;
      image.hidden = false;
      last = Date.now();
      say("");
      if (ws.readyState === 1) ws.send("next");
    };
    ws.onclose = (event) => {
      if (ws !== socket) return;
      socket = null;
      forget();
      say(event.code === 4429 ? "All camera places are taken. Log in to watch anyway." : reason || "The camera is not reachable. Trying again.");
      retry = setTimeout(update, 5000);
    };
  }
  function close() {
    clearTimeout(retry);
    const ws = socket;
    socket = null;
    ws?.close();
    forget();
  }

  function update() {
    box.hidden = hidden();
    showButton.hidden = !hidden();
    const on = wanted && !hidden() && document.visibilityState === "visible";
    if (on && !socket) { clearTimeout(retry); open(); }
    if (!on) close();
  }
  document.addEventListener("visibilitychange", update);
  setInterval(() => {
    if (!socket || image.hidden || Date.now() - last < STALE) return;
    say("The picture has stopped");
    if (Date.now() - last > 3 * STALE) { close(); update(); }
  }, 500);
  return { show(on) { wanted = on; update(); }, restart() { if (socket || !box.hidden) { close(); update(); } } };
}
