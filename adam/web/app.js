import { createCamera } from "./camera.js";
import { createPart } from "./part.js";
import { createPrint } from "./print.js";
import { $, ask, closeDialog, h, openDialog, segments, toast } from "./ui.js";

let motion = null;
let state = null;
let files = [];
let runs = [];
let selected = null;
let step = 1;
let feed = null;
let uploading = false;
let lastMessage = 0;
let version;
let update = null;
const axisViews = {};

// --- server ----------------------------------------------------------------
async function call(path, body = {}, method = "POST") {
  let response;
  try {
    response = await fetch("/api/" + path, {
      method,
      headers: { "X-Adam": "1", "Content-Type": "application/json" },
      body: method === "DELETE" ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error("Could not reach the Pi");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof data.detail === "string" ? data.detail : "The request was not accepted");
  }
  return data;
}

async function read(path) {
  const response = await fetch("/api/" + path);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail ?? "The Pi could not send this");
  return data;
}

const act = (path, body, method) => call(path, body, method).then(() => true, (e) => { toast(e.message); return false; });

let socket;
function connect() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  socket = ws;
  ws.onmessage = (event) => {
    if (ws !== socket) return;
    lastMessage = Date.now();
    const data = JSON.parse(event.data);
    if (data.type === "setup") {
      $("name").textContent = document.title = data.name;
      // After an update the server is new but this page is not.
      if (version !== undefined && version !== data.version) location.reload();
      version = data.version;
      setup(data.motion);
      loadUpdate();
      loadDuet();
    }
    if (data.type === "state") { state = data.state; render(); simulation?.live(state); print.update(); }
    if (data.type === "files") { files = data.files; runs = data.runs; renderFiles(); renderRuns(); simulation?.files(); print.update(); checkUploads(); }
    if (data.type === "log") renderLog(data.entries);
  };
  ws.onclose = (event) => {
    if (ws !== socket) return;
    lost(event.code === 4429
      ? "All viewer places are taken. This page will connect when one is free."
      : "Connection to the Pi lost. Reconnecting.");
    setTimeout(() => ws === socket && connect(), event.code === 4429 ? 5000 : 1500);
  };
}
function reconnect() {
  const old = socket;
  socket = null;
  old?.close();
  connect();
}
function lost(text) {
  state = null;
  simulation?.live(null);
  print.update();
  $("banner").replaceChildren(text);
  $("banner").className = "bad";
  $("banner").hidden = false;
  $("status").textContent = "Offline";
  $("status").className = "status bad";
  $("job").hidden = true;
  setEnabled();
}
// A dropped Wi-Fi link does not always close the socket, so watch for silence.
setInterval(() => {
  if (state && Date.now() - lastMessage > 6000) { lost("Connection to the Pi lost. Reconnecting."); reconnect(); }
}, 1000);

// --- control page ----------------------------------------------------------
function setup(m) {
  motion = m;
  feed ??= m.jog_feeds[0];
  segments($("steps"), m.jog_steps, step, (v) => (step = v));
  segments($("feeds"), m.jog_feeds, feed, (v) => (feed = v));
}

const jogButtons = [];
function jogButton(letter, sign) {
  const button = h("button", {
    textContent: `${letter}${sign > 0 ? "+" : "−"}`,
    "aria-label": `Jog ${letter} ${sign > 0 ? "plus" : "minus"}`,
    onclick: () => act("jog", { axis: letter, distance: sign * step, feed }),
  });
  jogButtons.push({ letter, button });
  return button;
}

function buildSides() {
  const sides = [["top", "Top tool"], ["bottom", "Bottom tool"]];
  $("sides").replaceChildren(...sides.map(([side, title]) => {
    const axes = state.axes.filter((a) => a.side === side);
    const [across, along, vertical] = axes.map((a) => a.letter);
    return h("div", { className: `card side ${side}` },
      h("h2", {}, title),
      axes.map((a) => {
        const value = h("span", { className: "value" });
        const mark = h("i");
        const home = h("button", { textContent: "Home", "aria-label": `Home ${a.letter}`,
          onclick: () => act("home", { axes: [a.letter] }) });
        const row = h("div", { className: "axis" }, h("b", {}, a.letter),
          h("span", { className: "muted" }, a.label), value, home,
          h("div", { className: "range" }, mark));
        axisViews[a.letter] = { row, value, mark, home };
        return row;
      }),
      h("div", { className: "pads" },
        h("div", { className: "pad" },
          h("span"), jogButton(along, 1), h("span"),
          jogButton(across, -1), h("span", { className: "mid" }, across + along), jogButton(across, 1),
          h("span"), jogButton(along, -1), h("span")),
        h("div", { className: "pad vertical" },
          jogButton(vertical, 1), h("span", { className: "mid" }, vertical), jogButton(vertical, -1))));
  }));
}

const STATUS = {
  idle: ["Ready", "ok"], processing: ["Running", "ok"], busy: ["Busy", "warn"], paused: ["Paused", "warn"],
  pausing: ["Pausing", "warn"], resuming: ["Resuming", "warn"], cancelling: ["Cancelling", "warn"],
  halted: ["Stopped", "bad"], disconnected: ["Duet offline", "bad"],
};

function time(seconds) {
  if (seconds === null || seconds === undefined) return "–";
  const m = Math.round(seconds / 60);
  return seconds < 60 ? `${Math.round(seconds)} s` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

function setEnabled() {
  const ready = Boolean(state?.you.control && state.status === "idle" && !state.transfer);
  for (const { letter, button } of jogButtons) {
    button.disabled = !ready || !state.axes.find((a) => a.letter === letter)?.homed;
  }
  for (const view of Object.values(axisViews)) view.home.disabled = !ready;
  $("home-all").disabled = !ready;
  const start = $("start");
  if (start) start.disabled = start.dataset.ok !== "1";
}

function render() {
  if (!axisViews[state.axes[0].letter]) buildSides();
  const [label, tone] = STATUS[state.status] ?? [state.status, "warn"];
  $("status").textContent = label;
  $("status").className = `status ${tone}`;
  $("viewers").textContent = `${state.viewers[0]} of ${state.viewers[1]} watching`;

  for (const a of state.axes) {
    const view = axisViews[a.letter];
    const known = a.homed && a.position !== null && state.status !== "disconnected";
    view.row.classList.toggle("unhomed", !known);
    view.value.textContent = known ? a.position.toFixed(3) : a.present ? "Not homed" : "No data";
    view.mark.hidden = !known;
    const share = known ? (a.position - a.min) / (a.max - a.min) : 0;
    view.mark.style.left = `${Math.min(1, Math.max(0, share)) * 100}%`;
  }

  $("sensors").replaceChildren(...(state.sensors.length
    ? state.sensors.map((s) => h("div", {}, h("span", { className: "muted" }, s.name),
        h("strong", {}, typeof s.value === "number" ? s.value.toFixed(2) : "–")))
    : [h("span", { className: "muted" }, "The Duet reports no sensors")]));

  renderBanner();
  renderSession();
  renderJob();
  renderUpdate();
  renderDuet();
  setEnabled();
}

/** Replace contents only when `key` changes, so buttons survive between updates. */
function keyed(box, key, build) {
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.replaceChildren(...build());
}

function renderBanner() {
  const box = $("banner");
  const { status, message, you, demo } = state;
  const key = JSON.stringify([status === "halted", status === "disconnected" && state.error, message, you.control, demo]);
  let parts = null;
  let bad = false;
  if (status === "disconnected") {
    bad = true;
    parts = () => [`${state.error || "The Duet is not connected"}. Retrying.`];
  } else if (status === "halted") {
    bad = true;
    parts = () => ["The machine was stopped. Make sure it is safe, then reset. All axes will need homing.",
      you.control && h("button", { onclick: () => act("reset") }, "Reset machine")].filter(Boolean);
  } else if (message) {
    parts = () => [h("strong", {}, message.title || "Message from the machine"), message.message || "",
      ...(you.control && message.mode <= 3 ? [
        message.mode >= 1 && h("button", { onclick: () => act("answer", { ok: true }) }, "OK"),
        message.mode === 3 && h("button", { onclick: () => act("answer", { ok: false }) }, "Cancel"),
      ].filter(Boolean) : []),
      ...(message.mode > 3 ? ["This question has to be answered on the Duet's own page."] : [])];
  } else if (demo) {
    parts = () => ["Simulated Duet: no real machine is connected."];
  }
  box.hidden = !parts;
  box.className = bad ? "bad" : "";
  if (parts) keyed(box, key, parts); else box.dataset.key = "";
}

function renderSession() {
  const { you, holder } = state;
  keyed($("session"), JSON.stringify([you, holder]), () => {
    if (!you.name) {
      return [h("span", { className: "muted" }, holder ? `${holder} is in control` : "View only"),
        h("button", { onclick: loginDialog }, "Log in")];
    }
    return [
      !you.control && h("span", { className: "muted" }, holder ? `${holder} is in control` : "Nobody in control"),
      you.control
        ? h("button", { onclick: () => act("control/release") }, "Release control")
        : h("button", { className: "primary", onclick: takeControl }, "Take control"),
      h("button", { onclick: async () => { if (await act("logout")) reconnect(); } }, "Log out"),
    ].filter(Boolean);
  });
}

async function takeControl() {
  if (!state.holder) return act("control/take");
  const ok = await ask(`Take control from ${state.holder}?`, ["They may be in the middle of something. Check with them first."], "Take control");
  if (ok) act("control/take", { force: true });
}

function renderJob() {
  const { job, transfer, you, status } = state;
  $("job").hidden = !job && !transfer;
  if (transfer) {
    keyed($("job"), "transfer", () => [h("strong", {}, `Sending ${transfer.name}`), h("progress", { max: 1 }), h("span")]);
    $("job").children[1].value = transfer.progress;
    $("job").children[2].textContent = `${Math.round(transfer.progress * 100)}%`;
  } else if (job) {
    keyed($("job"), JSON.stringify([job.name, status, you.control]), () => [
      h("strong", {}, job.name), h("progress", { max: 1 }), h("span"),
      ...(you.control ? [
        status === "processing" && h("button", { onclick: () => act("job/pause") }, "Pause"),
        status === "paused" && h("button", { className: "primary", onclick: () => act("job/resume") }, "Resume"),
        status === "paused" && h("button", { className: "danger", onclick: cancelJob }, "Cancel job"),
      ].filter(Boolean) : []),
    ]);
    $("job").children[1].value = job.progress;
    $("job").children[2].textContent =
      `${Math.round(job.progress * 100)}% · ${time(job.duration)} elapsed${job.left ? ` · about ${time(job.left)} left` : ""}`;
  }
}

async function cancelJob() {
  if (await ask("Cancel this job?", ["It cannot be resumed afterwards."], "Cancel job", "Keep it")) act("job/cancel");
}

// --- files page --------------------------------------------------------------
/** What to say about a file in a few words, and how it looks. */
function verdict(file) {
  const { report, collision } = file;
  if (!report) return ["Checking", ""];
  if (report.result === "blocked") return ["Cannot run", "blocked"];
  if (checking === file.id) return [`Checking collisions, ${Math.round(checked * 100)}%`, ""];
  if (collision?.hits.length) return [collision.hits.length > 1 ? `${collision.hits.length} collisions` : "1 collision", "blocked"];
  if (!collision) return ["Collisions not checked", "warning"];
  return report.result === "warning" ? ["No collisions, has warnings", "warning"] : ["No problems found", "pass"];
}
const size = (n) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(1)} MB`);

const RESULT = { completed: ["Completed", "pass"], cancelled: ["Cancelled", "warning"], stopped: ["Stopped", "blocked"], unknown: ["Result unknown", ""] };
const when = (seconds) => new Date(seconds * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

function picture(file) {
  return h("div", { className: "picture" }, file.preview
    ? h("img", { src: `/api/files/${file.id}/preview.png?v=${file.preview}`, alt: "", loading: "lazy" })
    : file.report ? "No picture" : "Checking");
}

function renderFiles() {
  if (!files.some((f) => f.id === selected) && !uploads.has(selected)) selected = files[0]?.id ?? null;
  const words = $("search").value.toLowerCase();
  const shown = files.filter((f) => f.name.toLowerCase().includes(words));
  $("file-list").replaceChildren(...(shown.length ? shown.map((f) => h("button", {
    className: `item${f.id === selected ? " selected" : ""}`,
    "aria-pressed": String(f.id === selected),
    onclick: () => {
      selected = f.id;
      renderFiles();
      if (innerWidth <= 860) $("detail").scrollIntoView({ behavior: "smooth" });
    },
  }, picture(f), h("div", { className: "name" }, f.name),
    h("div", { className: "muted" }, f.runs ? `Printed ${f.runs} time${f.runs > 1 ? "s" : ""}` : "Not printed yet"),
    h("span", { className: `badge ${verdict(f)[1]}` }, verdict(f)[0])))
    : [h("div", { className: "empty" }, files.length ? "No file matches" : "No files yet")]));
  renderDetail();
}

function openFile(id) {
  selected = id;
  $("search").value = "";
  renderFiles();
  location.hash = "#/files";
}

function runRow(run, withFile) {
  const [label, tone] = RESULT[run.result] ?? ["Running", ""];
  return h("tr", {}, h("td", {}, when(run.started)),
    withFile && h("td", {}, run.name), h("td", {}, run.who),
    h("td", {}, run.ended ? time(run.ended - run.started) : "–"),
    h("td", {}, h("span", { className: `badge ${tone}` }, label),
      run.accepted > 0 && h("div", { className: "muted" }, `${run.accepted} collision${run.accepted > 1 ? "s" : ""} accepted`)),
    h("td", {}, h("div", { className: "photos" }, ["start", "end"].filter((m) => run.photos.includes(m)).map((m) => {
      const url = `/api/runs/${run.id}/${m}.jpg`;
      return h("a", { href: url, target: "_blank", title: m === "start" ? "At the start" : "At the end" }, h("img", { src: url, alt: `Photo at the ${m} of the print`, loading: "lazy" }));
    }))),
    withFile && h("td", {}, files.some((f) => f.id === run.file_id)
      ? h("button", { onclick: () => openFile(run.file_id) }, "Open file")
      : h("span", { className: "muted" }, "File deleted")));
}

function renderRuns() {
  $("run-list").replaceChildren(runs.length
    ? h("div", { className: "scroll" }, h("table", {},
        h("tr", {}, ["Started", "File", "By", "Time taken", "Result", "Photos", ""].map((t) => h("th", {}, t))),
        runs.map((run) => runRow(run, true))))
    : h("div", { className: "empty" }, "Prints will be listed here"));
}
$("search").oninput = renderFiles;

/** The collisions of a file, each leading to its place in the simulator. */
function hitList(file) {
  const hits = file.collision?.hits ?? [];
  if (!hits.length) return "";
  return h("ul", { className: "issues" }, hits.map((hit) => h("li", { className: "hit" },
    h("div", {}, h("strong", {}, hit.text[0].toUpperCase() + hit.text.slice(1)), h("div", { className: "muted" }, `Line ${hit.line.toLocaleString()}`)),
    h("button", { onclick: () => showInSimulator(file, hit) }, "Show"))));
}

const part = createPart();
const onPage = (page) => location.hash.startsWith(`#/${page}`);
let detail = "";
function renderDetail() {
  if (!onPage("files")) return;   // the 3D view may be on another page now
  const file = files.find((f) => f.id === selected);
  if (!file) { detail = ""; return $("detail").replaceChildren(h("div", { className: "empty" }, "Upload a file to see its check results")); }
  const history = runs.filter((run) => run.file_id === file.id).slice(0, 10);
  const key = JSON.stringify([file, history, checking, checking === file.id && checked, Boolean(state?.you.name), motion]);
  if (key === detail && $("detail").contains(part.element)) return;
  detail = key;
  const report = file.report;
  const start = h("button", { id: "start", className: "primary", onclick: () => (location.hash = `#/print/${file.id}`) }, file.runs ? "Print again" : "Print");
  start.dataset.ok = report && report.result !== "blocked" ? "1" : "0";
  part.show(file);
  const [text, tone] = verdict(file);
  $("detail").replaceChildren(...[
    h("div", { className: "title" }, h("h2", {}, file.name), h("span", { className: `badge ${tone}` }, text)),
    part.element,
    h("p", { className: "note" }, file.part ? "The sheet as this file forms it, worked out from where the tools go."
      : file.preview ? "Seen from above. Colour shows tool height: blue is lowest, orange is highest." : ""),
    h("div", { className: "row" }, start,
      report && report.result !== "blocked" && h("button", { disabled: !state?.you.name || Boolean(checking), onclick: () => checkCollisions(file).catch((e) => toast(e.message)) }, "Check collisions"),
      report && h("button", { onclick: () => showInSimulator(file) }, "Simulate"),
      h("div", { className: "spacer" }),
      h("button", { className: "danger", disabled: !state?.you.name, onclick: () => deleteFile(file) }, "Delete")),
    hitList(file),
    ...(!report ? [h("p", { className: "muted" }, "Checking the file. Large files can take a minute or more.")] : [
      report.issues.length > 0 && h("ul", { className: "issues" }, report.issues.map((i) => h("li", {},
        h("div", { className: `badge ${i.level}` }, i.level === "blocked" ? "Blocked" : "Warning"),
        i.message,
        h("div", { className: "muted" }, i.count > 1 ? `First at line ${i.line}, ${i.count} times` : i.line ? `Line ${i.line}` : "")))),
      h("table", { className: "numbers" },
        h("tr", {}, h("th", {}, "Axis"), h("th", {}, "From (mm)"), h("th", {}, "To (mm)")),
        Object.entries(report.bounds).map(([a, [low, high]]) => h("tr", {}, h("td", {}, a), h("td", {}, low.toFixed(2)), h("td", {}, high.toFixed(2))))),
      h("p", { className: "muted" }, `${report.moves.toLocaleString()} moves · at least ${time(report.seconds)} · ${size(file.size)}`),
    ].filter(Boolean)),
    h("p", { className: "muted" }, `Uploaded by ${file.uploader}, ${when(file.uploaded)}`),
    ...(history.length ? [h("h2", { className: "later" }, "Print history"),
      h("div", { className: "scroll" }, h("table", {}, history.map((run) => runRow(run, false))))] : [])].filter(Boolean));
  setEnabled();
}

// --- collision check -----------------------------------------------------------
let checking = null;    // id of the file being checked
let checked = 0;        // how much of it, 0 to 1
const uploads = new Set();   // files from this page that still need their first check

/** Runs in this browser, on the shapes of the Simulation page. The Pi keeps the
 *  result. `here`: from where the machine is now, as a print needs it. */
async function checkCollisions(file, here = false) {
  if (checking) throw new Error("Another file is being checked for collisions. Try again when it is done");
  checking = file.id;
  checked = 0;
  const show = () => { renderFiles(); print.progress(); };
  show();
  try {
    const basis = await read("basis");
    const place = [..."XYZUVW"].map((a) => basis.positions[a]);
    if (here && place.some((v) => typeof v !== "number")) throw new Error("Home all axes first");
    if (!await loadSimulation()) throw new Error("This device cannot show the 3D model, so it cannot check for collisions. Use another computer");
    let last = 0;
    const result = await simulation.checkFile(file, basis, here ? place : null, (value) => {
      checked = value;
      if (Date.now() - last > 300) { last = Date.now(); show(); }
    });
    await call(`files/${file.id}/collisions`, { key: basis.key, start: result.start, gap: result.gap?.mm ?? null,
      hits: result.hits.slice(0, 40).map((x) => ({ text: x.text.slice(0, 300), line: x.line, pose: x.pose ? [...x.pose] : null })) });
  } finally {
    checking = null;
    show();
    checkUploads();
  }
}

async function checkUploads() {
  if (checking) return;
  for (const id of uploads) {
    const file = files.find((f) => f.id === id);
    if (!file?.report) continue;
    uploads.delete(id);
    if (file.report.result === "blocked" || file.collision) continue;
    return checkCollisions(file).catch((e) => toast(`${file.name} was not checked for collisions: ${e.message}`));
  }
}

async function showInSimulator(file, hit) {
  location.hash = "#/simulation";
  if (!await loadSimulation()) return;
  try { await simulation.showFile(file, await read("basis"), hit); } catch (e) { toast(e.message); }
}

async function deleteFile(file) {
  if (await ask(`Delete ${file.name}?`, ["It is removed from the Pi and cannot be recovered."], "Delete file")) {
    act(`files/${file.id}`, null, "DELETE");
  }
}

function upload(file) {
  if (!file || uploading) return;
  if (!state?.you.name) return toast("Log in to upload files");
  uploading = true;
  const request = new XMLHttpRequest();
  request.open("POST", `/api/files?name=${encodeURIComponent(file.name)}`);
  request.setRequestHeader("X-Adam", "1");
  $("drop-title").textContent = `Uploading ${file.name}`;
  request.upload.onprogress = (e) => ($("drop-note").textContent = `${Math.round((e.loaded / e.total) * 100)}%`);
  request.onloadend = () => {
    uploading = false;
    $("file").value = "";
    $("drop-title").textContent = "Choose or drop a G-code file";
    $("drop-note").textContent = "Limits and collisions are checked after upload";
    let data = {};
    try { data = JSON.parse(request.responseText); } catch { /* handled below */ }
    if (request.status === 200) { uploads.add(data.id); selected = data.id; renderFiles(); checkUploads(); if (location.hash === "#/simulation") toast(`Saved to Files as ${data.name}`); }
    else toast(typeof data.detail === "string" ? data.detail : "The upload failed");
  };
  request.send(file);
}
$("file").onchange = (e) => upload(e.target.files[0]);
$("drop").ondragover = (e) => { e.preventDefault(); $("drop").classList.add("over"); };
$("drop").ondragleave = () => $("drop").classList.remove("over");
$("drop").ondrop = (e) => { e.preventDefault(); $("drop").classList.remove("over"); upload(e.dataTransfer.files[0]); };

// --- log page ------------------------------------------------------------------
let lastLog = 0;
function renderLog(entries) {
  for (const e of entries) {
    if (e.id <= lastLog) continue;
    lastLog = e.id;
    $("log-list").prepend(h("div", { className: "entry" },
      h("span", { className: "muted" }, new Date(e.time * 1000).toLocaleTimeString()), h("span", {}, e.who), h("span", {}, e.action)));
  }
  while ($("log-list").children.length > 200) $("log-list").lastChild.remove();
}

// --- system page ---------------------------------------------------------------
async function loadUpdate() {
  try { update = await (await fetch("/api/update")).json(); } catch { return; }
  renderUpdate();
}
setInterval(() => update?.running && state && loadUpdate(), 2000);

async function checkUpdate() {
  try { update = await call("update/check"); } catch (e) { return toast(e.message); }
  if (!update.available) toast("This is the latest version");
  renderUpdate();
}

async function startUpdate() {
  const ok = await ask("Update the interface?", [
    "It takes a few minutes, and the page is unavailable for part of that. Everyone has to log in again afterwards.",
    "Settings and files are kept. If the new version does not start, the current one is put back.",
  ], "Update");
  if (!ok) return;
  try { update = await call("update/start"); } catch (e) { return toast(e.message); }
  renderUpdate();
}

function renderUpdate() {
  if (!update || !state) return;
  const { you } = state;
  keyed($("update"), JSON.stringify([update, you]), () => {
    if (!update.installed) return [h("p", { className: "muted" }, "This copy runs from a development folder. Updates work on an installed Pi.")];
    const result = update.result;
    return [
      h("p", {}, `Version ${update.commit}, from ${new Date(update.date).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`,
        update.branch !== "main" && ` (test branch ${update.branch})`),
      update.running
        ? h("p", { role: "status" }, h("strong", {}, "Updating. "), "Leave the Pi switched on. This page reloads by itself.")
        : result?.state === "failed" && h("p", { className: "error" }, `Last update failed: ${result.message}`),
      !update.running && update.available && h("p", {}, h("strong", {}, `A new version is available (${update.latest}).`)),
      h("div", { className: "row" },
        h("button", { disabled: !you.name || update.running, onclick: checkUpdate }, "Check for updates"),
        update.available && h("button", { className: "primary", disabled: !you.control || update.running, onclick: startUpdate }, "Update now")),
      !you.name ? h("p", { className: "note" }, "Log in to check for updates.")
        : update.available && !you.control && h("p", { className: "note" }, "Take control to update."),
    ].filter(Boolean);
  });
}

let duet = null;        // which Duet the Pi uses
let found = null;       // the last search: null, "searching" or a list
async function loadDuet() {
  try { duet = await read("duet"); } catch { return; }
  renderDuet();
}

async function findDuet() {
  found = "searching";
  renderDuet();
  try { found = await call("duet/find"); } catch (e) { found = null; toast(e.message); }
  renderDuet();
}

const plain = (url) => url.replace("http://", "");

/** `board` is one from the list, or nothing to type an address. */
function duetDialog(board) {
  closeDialog();
  const address = h("input", { required: true, value: board ? plain(board.url) : "", readOnly: Boolean(board), placeholder: "192.168.8.50", autocomplete: "off" });
  const password = h("input", { type: "password", autocomplete: "off" });
  const error = h("p", { className: "error", role: "alert" });
  $("dialog").replaceChildren(h("form", {
    onsubmit: async (e) => {
      e.preventDefault();
      error.textContent = "";
      try {
        await call("duet", { url: address.value, password: password.value });
        found = null;
        closeDialog();
        toast("Connecting to the Duet");
      } catch (err) { error.textContent = err.message; }
    },
  }, h("h2", {}, board?.name ? `Use ${board.name}?` : "Use this Duet?"),
    h("label", {}, "Address", address),
    h("label", {}, "Duet password (leave empty if it has none)", password),
    h("p", { className: "note" }, "This page will then move that machine. Check its positions and limits before you home or jog."), error,
    h("div", { className: "row" },
      h("button", { type: "button", onclick: () => closeDialog() }, "Back"),
      h("button", { className: "primary" }, "Connect"))));
  openDialog();
}

async function simulatedDuet() {
  if (await ask("Use the simulated Duet?", ["This page will no longer show or control the real machine."], "Use simulated")) act("duet", { url: "simulated" });
}

function renderDuet() {
  if (!duet || !state) return;
  const { you, demo, status } = state;
  const offline = status === "disconnected";
  keyed($("duet"), JSON.stringify([duet, found, you, demo, offline, offline && state.error]), () => [
    h("p", {}, demo ? "Using the simulated Duet." : `Using the Duet at ${plain(duet.url)}. `, !demo && h("span", { className: offline ? "error" : "muted" }, offline ? state.error : "Connected")),
    ...(duet.fixed ? [h("p", { className: "note" }, "The demo always uses its simulated Duet.")] : [
      Array.isArray(found) && (found.length ? h("ul", { className: "found" }, found.map((b) => h("li", {},
        h("div", {}, h("strong", {}, b.name || b.type || "Duet"), h("div", { className: "muted" }, [plain(b.url), b.name && b.type, b.state === "password" && "needs a password", b.state === "full" && "no free connections"].filter(Boolean).join(" · "))),
        !demo && b.url === duet.url ? h("span", { className: "muted" }, "In use") : h("button", { disabled: !you.control, onclick: () => duetDialog(b) }, "Use"))))
        : h("p", {}, "No Duet found. Check that it is on, and connected to the same router as the Pi.")),
      h("div", { className: "row" },
        h("button", { disabled: !you.name || found === "searching", onclick: findDuet }, found === "searching" ? "Searching" : "Find Duet"),
        h("button", { disabled: !you.control, onclick: () => duetDialog() }, "Enter address"),
        !demo && h("button", { disabled: !you.control, onclick: simulatedDuet }, "Use simulated")),
      !you.name ? h("p", { className: "note" }, "Log in to search.") : !you.control && h("p", { className: "note" }, "Take control to choose a Duet."),
    ])].filter(Boolean));
}

// --- dialogs ---------------------------------------------------------------------
function loginDialog() {
  closeDialog();
  const dialog = $("dialog");
  const name = h("input", { required: true, maxLength: 30, autocomplete: "name" });
  const password = h("input", { type: "password", required: true, autocomplete: "current-password" });
  const error = h("p", { className: "error", role: "alert" });
  dialog.replaceChildren(h("form", {
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        await call("login", { name: name.value, password: password.value });
        closeDialog();
        reconnect();
        camera.restart();   // a full camera has room for people who log in
      } catch (err) { error.textContent = err.message; }
    },
  }, h("h2", {}, "Log in to operate the machine"),
    h("label", {}, "Your name (shown in the log)", name),
    h("label", {}, "Operator password", password), error,
    h("div", { className: "row" },
      h("button", { type: "button", onclick: () => closeDialog() }, "Back"),
      h("button", { className: "primary" }, "Log in"))));
  openDialog();
}

// --- page ---------------------------------------------------------------------------
$("stop").onclick = async () => {
  closeDialog();
  if (await act("stop")) toast("Stop sent"); };
const homeAll = async () => {
  if (await ask("Home all axes?", ["All axes will move. Make sure the machine is clear."], "Home all")) act("home", { axes: [] });
};
$("home-all").onclick = homeAll;

const print = createPrint($("print"), {
  toast, call, get: read, time, home: homeAll, checkCollisions, hits: hitList,
  state: () => state, files: () => files, checking: () => checking, progress: () => checked,
  part: (file) => { part.show(file); return part.element; },
});

// The 3D page is large, so it loads the first time it is needed.
let simulation = null;
let simulationLoading = null;
function loadSimulation() {
  return (simulationLoading ??= (async () => {
    $("simulation").replaceChildren(h("div", { className: "empty", role: "status" }, "Loading the 3D model"));
    try {
      const { createSimulation } = await import("./sim/sim.js");
      simulation = await createSimulation($("simulation"), {
        h, call, toast, segments, ask, get: read,
        content: async (file) => {
          const response = await fetch(`/api/files/${file.id}/content`);
          if (!response.ok) throw new Error(`${file.name} could not be read from the Pi`);
          return response.text();
        },
        files: () => files, maxFeed: () => motion?.max_feed ?? 3000, loggedIn: () => Boolean(state?.you.name),
        save: (name, text) => upload(new File([text], name, { type: "text/plain" })),
      });
      simulation.live(state);
    } catch (e) {
      console.error(e);
      $("simulation").replaceChildren(h("div", { className: "empty" }, `The 3D view could not start: ${e.message}`));
      simulationLoading = null;   // opening the page again tries again
    }
    return simulation;
  })());
}
async function showSimulation(visible) {
  if (visible) await loadSimulation();
  simulation?.show(!$("simulation").hidden);
}

const camera = createCamera($("camera"), $("show-camera"));
const PAGES = ["control", "files", "history", "simulation", "log", "system"];
function route() {
  const page = PAGES.find((p) => location.hash === `#/${p}`) ?? "control";
  const printing = location.hash.match(/^#\/print\/(\w+)$/)?.[1] ?? null;
  $("print").hidden = !printing;
  for (const id of PAGES) $(id).hidden = printing || id !== page;
  document.querySelectorAll("nav a").forEach((a) => a.classList.toggle("active", a.hash === `#/${printing ? "files" : page}`));
  document.querySelector("nav a.active").scrollIntoView({ block: "nearest", inline: "nearest" });
  $("more").classList.remove("open");
  print.open(printing);
  renderDetail();
  showSimulation(!printing && page === "simulation");
  camera.show(!printing && page === "control");
}
$("menu").onclick = () => $("menu").setAttribute("aria-expanded", $("more").classList.toggle("open"));
addEventListener("hashchange", () => { route(); scrollTo(0, 0); });
route();
connect();
