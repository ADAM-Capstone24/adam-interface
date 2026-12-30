/** The page before a print: the setup, everything that has to be right, and Start.
 *  The Pi applies the same checks again when Start is pressed. */
import { h } from "./ui.js";

const PHRASE = "PRINT ANYWAY";

export function createPrint(root, app) {
  const { toast } = app;
  let id = null;        // the file, while the page is open
  let basis = null;
  let ready = [];
  let tried = "";       // the setup and place the automatic collision check last ran for
  let failed = "";
  let seen = "";
  let busy = false;
  let again = false;
  let confirmed = "";   // what the setup was when the boxes were ticked

  const title = h("h1", {});
  const facts = h("p", { className: "muted" });
  const part = h("div", { className: "partbox" });
  const fields = h("div", { className: "form" });
  const list = h("ul", { className: "checks" });
  const hits = h("div", {});
  const ticks = h("div", { className: "ticks" });
  const typed = h("input", { type: "text", autocomplete: "off", spellcheck: false, oninput: () => enable() });
  const count = h("strong", {});
  const danger = h("div", { className: "danger-box", hidden: true, role: "alert" }, count,
    h("p", {}, "The tools or the machine may be damaged, and parts can break off. Look at each place in the simulator first, and keep a hand on the E-stop."),
    h("label", {}, `To print anyway, type ${PHRASE}`, typed));
  let accept = null;    // the collision check whose collisions would be accepted
  const note = h("p", { className: "note", role: "status" });
  const start = h("button", { className: "primary large", onclick: begin }, "Start print");
  root.replaceChildren(
    h("div", { className: "heading" }, h("a", { href: "#/files", className: "back" }, "‹ Files"), title, facts),
    h("div", { className: "columns" },
      h("div", { className: "stack" }, h("div", { className: "card" }, part),
        h("div", { className: "card" }, h("h2", {}, "Setup"), fields,
          h("p", { className: "note" }, "The Simulation page and the collision check use these values too. Measure how far a tool sticks out from the end face of its holder to the tip."))),
      h("div", { className: "stack" }, h("div", { className: "card" }, h("h2", {}, "Checks"), list, hits),
        h("div", { className: "card" }, h("h2", {}, "Confirm at the machine"), ticks, danger, start, note))));

  const file = () => app.files().find((f) => f.id === id);
  const visible = () => id !== null && !root.hidden;

  async function save(change) {
    const setup = { sheet: { ...basis.sheet }, tools: structuredClone(basis.tools) };
    change(setup);
    try { basis = await app.call("setup", setup); } catch (e) { toast(e.message); }
    drawFields();
    refresh();
  }

  function drawFields() {
    const locked = !app.state()?.you.name;
    const field = (label, value, low, high, step, unit, change) => {
      const input = h("input", { type: "number", min: low, max: high, step: "any", value, disabled: locked });
      input.onchange = () => {
        const v = Number(input.value);
        if (input.value === "" || !(v >= low && v <= high)) { toast(`${label}: use ${low} to ${high} mm`); input.value = value; return; }
        save((s) => change(s, v));
      };
      return h("label", {}, h("span", {}, label), h("span", { className: "unit" }, input, unit));
    };
    const tip = (side, label) => {
      const select = h("select", { disabled: locked }, basis.choices.radii.map((r) => h("option", { value: r, selected: r === basis.tools[side].tip_radius }, `${r} mm`)));
      select.onchange = () => save((s) => (s.tools[side].tip_radius = Number(select.value)));
      return h("label", {}, h("span", {}, label), select);
    };
    fields.replaceChildren(
      ...[["width", "Sheet width", ...basis.choices.sheet.width_mm, 1], ["depth", "Sheet depth", ...basis.choices.sheet.depth_mm, 1],
        ["thickness", "Sheet thickness", 0.5, 1.5, 0.1]].map(([key, label, low, high, step]) => field(label, basis.sheet[key], low, high, step, "mm", (s, v) => (s.sheet[key] = v))),
      ...[["top", "Top tool"], ["bottom", "Bottom tool"]].flatMap(([side, label]) => [
        tip(side, `${label} tip radius`),
        field(`${label} sticks out`, basis.tools[side].stickout, ...basis.choices.stickout, 0.1, "mm", (s, v) => (s.tools[side].stickout = v))]));
  }

  /** Ask the Pi again. Calls while one is running lead to one more afterwards. */
  async function refresh() {
    if (!visible()) return;
    if (busy) { again = true; return; }
    busy = true;
    const asked = id;
    try {
      const [b, r] = await Promise.all([app.get("basis"), app.get(`files/${asked}/ready`)]);
      if (asked === id) {
        const changed = !basis || b.key !== basis.key;
        basis = b;
        ready = r;
        if (changed && !fields.contains(document.activeElement)) drawFields();
        draw();
        autoCheck();
      }
    } catch (e) { if (visible()) note.textContent = e.message; }
    busy = false;
    if (again) { again = false; refresh(); }
  }

  const place = () => JSON.stringify([id, basis.key, Object.values(basis.positions).map((v) => Math.round(v * 2))]);
  /** Runs by itself once the machine stands still, and once for each setup and place. */
  function autoCheck() {
    const collisions = ready.find((c) => c.name === "Collisions");
    const machine = ready.find((c) => c.name === "Machine");
    if (!collisions || collisions.ok || collisions.accept || !machine?.ok || !app.state()?.you.name || app.checking() || tried === place()) return;
    check();
  }
  async function check() {
    tried = place();
    failed = "";
    try { await app.checkCollisions(file(), true); } catch (e) { failed = e.message; }
    refresh();
  }

  /** `ok`: true, false, "look" (worth a look, does not stop a print) or null while it is worked out. */
  function row(ok, name, text, ...extra) {
    const state = ok === true ? "ok" : ok === false ? "bad" : ok ?? "wait";
    return h("li", { className: state }, h("i", { "aria-hidden": "true" }, { ok: "✓", bad: "!", look: "!", wait: "" }[state]),
      h("div", {}, h("strong", {}, name), h("span", {}, text)), ...extra);
  }

  function draw() {
    const f = file();
    if (!f || !basis) return;
    const state = app.state();
    const report = f.report;
    title.textContent = f.name;
    facts.textContent = report ? `${report.moves.toLocaleString()} moves · at least ${app.time(report.seconds)}` : "";
    part.replaceChildren(app.part(f));
    const working = app.checking() === f.id;
    const gap = f.collision?.gap;
    list.replaceChildren(...[
      row(report ? report.result !== "blocked" : null, "File", !report ? "Being checked" : { pass: "Commands, limits and speeds are fine", warning: "Passed, with warnings", blocked: "Did not pass its check" }[report.result]),
      ...ready.map((c) => {
        if (c.name !== "Collisions") {
          return row(c.ok, c.name, c.text, c.text.startsWith("Home all") && state?.you.control && h("button", { onclick: app.home }, "Home all"));
        }
        if (working) return row(null, c.name, `Checking, ${Math.round(app.progress() * 100)}%`);
        return row(c.ok, c.name, failed || c.text, !c.ok && h("button", { disabled: !state?.you.name || Boolean(app.checking()), onclick: check }, "Check"));
      }),
      gap != null && !f.collision.hits.length && row(gap < basis.sheet.thickness / 2 ? "look" : true, "Space between the tips",
        `${gap < basis.sheet.thickness / 2 ? "Only" : "At least"} ${Math.max(0, gap).toFixed(1)} mm, for a ${basis.sheet.thickness} mm sheet`),
    ].filter(Boolean));
    hits.replaceChildren(working ? "" : app.hits(f));
    drawTicks(f);
    const found = working ? null : ready.find((c) => c.accept);
    if (accept !== (found?.accept ?? null)) { accept = found?.accept ?? null; typed.value = ""; }   // another check: decide again
    danger.hidden = !accept;
    count.textContent = found ? `The collision check found ${found.text.replace(" found", "")}.` : "";
    start.textContent = accept ? "Print despite collisions" : "Start print";
    start.className = `large ${accept ? "stop" : "primary"}`;
    enable();
  }

  function drawTicks(f) {
    const { sheet: s, tools: t } = basis;
    const warnings = f.report?.issues.filter((i) => i.level === "warning") ?? [];
    const now = JSON.stringify([id, s, t, warnings]);
    if (now === confirmed) return;
    confirmed = now;   // another sheet or tool has to be confirmed again
    const tick = (text) => h("label", { className: "check" }, h("input", { type: "checkbox", onchange: enable }), h("span", {}, text));
    ticks.replaceChildren(...[
      tick(`The sheet is ${s.width} × ${s.depth} mm, ${s.thickness} mm thick, with the rear clamp bar pushed against it, ${s.width > basis.choices.sheet.side_clamps_up_to_mm
        ? "centred left to right, the 8 left and 8 right clamps removed and every other clamp closed" : "and every clamp is closed"}`),
      tick(`The top tool has a ${t.top.tip_radius} mm tip and the bottom tool a ${t.bottom.tip_radius} mm tip`),
      tick("The machine is clear and the E-stop is within reach"),
      warnings.length && h("ul", { className: "issues" }, warnings.map((i) => h("li", {}, i.message))),
      warnings.length && tick(warnings.length > 1 ? `I have read the ${warnings.length} warnings above` : "I have read the warning above"),
    ].filter(Boolean));
  }

  function enable() {
    const state = app.state();
    const open = !ready.length || app.checking() === id || ready.some((c) => !c.ok && !c.accept);
    const left = [...ticks.querySelectorAll("input")].filter((i) => !i.checked).length;
    const why = !state ? "The Pi is not connected" : !state.you.name ? "Log in to print" : !state.you.control ? "Take control to print"
      : open || file()?.report?.result === "blocked" ? "Every check has to pass first" : left ? "Tick every box after looking at the machine"
        : accept && typed.value.trim().toUpperCase() !== PHRASE ? `Type ${PHRASE} to accept the collisions` : "";
    start.disabled = Boolean(why) || Boolean(state?.transfer);
    note.textContent = why;
  }

  async function begin() {
    const warnings = file().report.issues.some((i) => i.level === "warning");
    start.disabled = true;
    try { await app.call(`files/${id}/start`, { accept_warnings: warnings, accept_collisions: accept }); } catch (e) { toast(e.message); return refresh(); }
    confirmed = typed.value = "";   // the next print is confirmed again
    location.hash = "#/control";
  }

  // Waiting for a move to settle does not show in the machine's state.
  setInterval(() => { if (ready.some((c) => c.name === "Machine" && !c.ok)) refresh(); }, 1500);

  return {
    open(next) {
      if (next !== id) { basis = null; ready = []; tried = failed = seen = confirmed = ""; list.replaceChildren(); hits.replaceChildren(); ticks.replaceChildren(); title.textContent = facts.textContent = ""; }
      id = next;
      if (id) refresh();
    },
    /** Something changed on the Pi or the machine. */
    update() {
      if (!visible()) return;
      const s = app.state();
      const now = JSON.stringify([s && [s.status, s.you, s.transfer, s.axes.map((a) => [a.homed, a.position && Math.round(a.position * 5)])], file(), app.checking()]);
      if (now === seen) return;
      const before = seen && JSON.parse(seen)[0]?.[1]?.name;
      seen = now;
      if (basis && before !== s?.you.name) drawFields();
      refresh();
    },
    progress() { if (visible()) draw(); },
  };
}
