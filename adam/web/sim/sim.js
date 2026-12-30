/** The Simulation page: the machine model, a G-code sandbox, a live view and
 *  the calibration. It only draws. Nothing here can move the machine. */
import * as THREE from "../vendor/three.js";
import { LETTERS, simulate, indexAt, poseAt } from "./gcode.js";
import { hit, pairs, sweep } from "./collide.js";

const MODEL = new URL("./model/", import.meta.url);
const EXAMPLE = `; Both tools follow a square, 1 mm of sheet between them
G21
G90
G1 X100 Y100 Z5 U100 V100 W-20 F3000
G1 Z0 W-1 F600
G1 Z-5 W-6
G1 X200 U200 F1500
G1 Y200 V200
G1 X100 U100
G1 Y100 V100
G1 Z5 W-20 F600
G28
`;
const DRAFT = "adam-sandbox";
const HIT = new THREE.MeshStandardMaterial({ color: 0xe0281a, emissive: 0x7a0d05 });

const readable = (name) => name.replace(/^frame_cal_/, "calibration station ").replace(/^toggle_(\d+)_.*/, "clamp $1")
  .replace(/^(top|bottom)_tool$/, "$1 tool").replace(/^sheet_.*/, "sheet edge").replaceAll("_", " ");
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

async function json(url) {
  const response = await fetch(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail ?? `${url} could not be loaded`);
  return data;
}

export async function createSimulation(root, app) {
  const { h, toast } = app;
  const kin = await json(new URL("kinematics.json", MODEL));
  const loader = new THREE.GLTFLoader();
  const load = async (file) => (await loader.loadAsync(new URL(file, MODEL).href)).scene;
  const [machine, ...toolScenes] = await Promise.all([load(kin.glb.file), ...kin.tools.files.map((t) => load(t.file))]);
  let calibration = { axes: {}, station: {} };
  try { calibration = await json("/api/calibration"); } catch (e) { toast(`${e.message}. Using the CAD values.`); }

  // --- scene: millimetres with Z up, as in the CAD ---------------------------
  const scene = new THREE.Scene();
  const inner = (gltf) => {
    const node = gltf.children[0];
    node.position.set(0, 0, 0); node.quaternion.identity(); node.scale.setScalar(1);
    return node;
  };
  const model = inner(machine);
  scene.add(model, new THREE.HemisphereLight(0xffffff, 0x8a8f94, 2.2));
  const sun = new THREE.DirectionalLight(0xffffff, 1.8);
  sun.position.set(-600, -900, 1400);
  scene.add(sun);
  const node = (name) => {
    const found = model.getObjectByName(name);
    if (!found) throw new Error(`machine.glb has no part called ${name}`);
    return found;
  };
  const axes = LETTERS.map((letter) => {
    const a = kin.axes.find((x) => x.gcode_letter === letter);
    return { ...a, letter, object: node(a.node), base: node(a.node).position.clone() };
  });
  const bar = { ...kin.clamp_width, object: node(kin.clamp_width.node) };
  bar.base = bar.object.position.clone();
  const door = { ...kin.box_door, object: node(kin.box_door.node) };
  const clamps = kin.toggle_clamps.clamps.map((c) => ({
    name: c.name, open: false, axis: new THREE.Vector3(...c.axis), root: node(c.node),
    arm: node(c.arm_node), handle: node(c.handle_node),
    tips: c.tip_nodes.map(node).map((object) => ({ object, base: object.position.clone() })),
  }));
  const station = [];
  model.traverse((o) => {
    if (o.name.startsWith(kin.calibration_station.node_prefix)) station.push({ object: o, base: o.position.clone() });
  });

  // Each part belongs to the nearest group above it.
  const groups = new Set(Object.keys(kin.groups));
  const parts = [];
  model.traverse((mesh) => {
    if (!mesh.isMesh) return;
    let named = mesh;
    while (named.parent !== model && !named.name) named = named.parent;
    let group = mesh;
    while (group && !groups.has(group.name) && !group.name.match(/^toggle_\d+$/)) group = group.parent;
    mesh.material = mesh.material.clone();
    mesh.userData.normal = mesh.material;
    parts.push({ mesh, name: named.name, group: group?.name ?? "frame" });
  });

  const tools = ["top", "bottom"].map((side) => {
    const holder = new THREE.Group();
    if (side === "bottom") holder.rotation.x = Math.PI;
    node(kin.tools.mount[side].node).add(holder);
    const variants = kin.tools.files.map((file, i) => {
      const object = inner(toolScenes[i]).clone(true);
      const profile = new Map();
      object.updateMatrixWorld(true);
      object.traverse((mesh) => {
        if (!mesh.isMesh) return;
        mesh.material = mesh.material.clone();
        mesh.userData.normal = mesh.material;
        const p = mesh.geometry.attributes.position;
        const v = new THREE.Vector3();
        for (let k = 0; k < p.count; k++) {
          v.fromBufferAttribute(p, k).applyMatrix4(mesh.matrixWorld);
          const z = Math.round(v.z * 100) / 100;
          profile.set(z, Math.max(profile.get(z) ?? 0, Math.hypot(v.x, v.y)));
        }
      });
      holder.add(object);
      return { ...file, object, rings: [...profile].sort((a, b) => a[0] - b[0]) };
    });
    return { side, holder, variants, chosen: 0, out: 0, mount: kin.tools.mount[side].point_cad_mm };
  });

  const sheet = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0xc9d3da, metalness: 0.3, roughness: 0.5, transparent: true, opacity: 0.55, depthWrite: false }));
  scene.add(sheet);
  const paths = [0x2b8fd0, 0xd98324].map((color) => {
    const line = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color, depthTest: false }));
    line.renderOrder = 2;
    line.frustumCulled = false;
    scene.add(line);
    return line;
  });

  // --- state -----------------------------------------------------------------
  const setup = { sheet: true, size: [...kin.sheet.size_mm], thickness: kin.sheet.thickness_mm.default,
    bar: bar.home, door: door.home, solid: true };
  const own = (letter) => calibration.axes[letter] ?? {};
  const travel = (a) => [own(a.letter).start ?? a.limits[0], own(a.letter).end ?? a.limits[1]];
  const shift = (a) => own(a.letter).shift ?? 0;
  const toOffset = (pose) => axes.map((a, i) => pose[i] + shift(a) - a.exported_pose_value);
  // Where a run starts and where G28 goes: a corner with both tools clear. The
  // real homing positions are not known until the Duet is configured.
  const park = () => axes.map((a) => {
    const [low, high] = travel(a);
    return a.letter === "Z" ? high : a.letter === "W" ? low : Math.min(high, Math.max(low, 0));
  });
  let pose = park();
  let run = null;
  let time = 0;
  let playing = false;
  let speed = 1;
  let mode = "gcode";
  let liveState = null;
  let livePose = null;
  let boxes = [];
  let allPairs = [];
  let checking = 0;
  let visible = false;
  let dirty = true;

  // --- drawing ---------------------------------------------------------------
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.domElement.setAttribute("role", "img");
  renderer.domElement.setAttribute("aria-label", "3D model of the machine");
  const camera = new THREE.PerspectiveCamera(35, 1, 20, 12000);
  camera.up.set(0, 0, 1);
  const orbit = new THREE.OrbitControls(camera, renderer.domElement);
  orbit.addEventListener("change", () => (dirty = true));
  const VIEWS = { Angle: [-1200, -1850, 1050], Front: [0, -2500, 0], Side: [2500, 0, 0], Back: [900, 2500, 300], Top: [0, -1, 2500] };
  function look(name) {
    orbit.target.set(160, 300, 40);
    camera.position.set(...VIEWS[name]).add(orbit.target);
    orbit.update();
    dirty = true;
  }

  function place() {
    const offset = toOffset(pose);
    axes.forEach((a, i) => {
      a.object.position.copy(a.base).addScaledVector(new THREE.Vector3(...a.direction), offset[i]);
    });
    dirty = true;
  }

  function armAngle(handle) {
    const table = kin.toggle_clamps.arm_angle_vs_handle_angle;
    const i = Math.max(1, table.findIndex((r) => r[0] >= handle));
    const [[h0, a0], [h1, a1]] = [table[i - 1], table[i]];
    return a0 + (a1 - a0) * (handle - h0) / (h1 - h0);
  }

  /** Apply everything that is not an axis, then measure all parts again. */
  function arrange() {
    const rad = THREE.MathUtils.degToRad;
    bar.object.position.copy(bar.base).addScaledVector(new THREE.Vector3(...bar.direction), setup.bar - bar.home);
    door.object.quaternion.setFromAxisAngle(new THREE.Vector3(...door.axis), rad(setup.door - door.home));
    const lift = setup.sheet ? setup.thickness - kin.sheet.thickness_mm.default : 0;
    for (const c of clamps) {
      const handle = c.open ? kin.toggle_clamps.open : kin.toggle_clamps.closed;
      c.handle.quaternion.setFromAxisAngle(c.axis, rad(handle));
      c.arm.quaternion.setFromAxisAngle(c.axis, rad(armAngle(handle)));
      for (const t of c.tips) t.object.position.copy(t.base).setZ(t.base.z + lift);
    }
    const s = calibration.station;
    for (const p of station) p.object.position.copy(p.base).add(new THREE.Vector3(s.x ?? 0, s.y ?? 0, s.z ?? 0));
    for (const t of tools) {
      t.variants.forEach((v, i) => (v.object.visible = i === t.chosen));
      t.holder.position.set(0, 0, t.side === "top" ? -t.out : t.out);
    }
    const [x, y] = kin.sheet.centre_cad_xy;
    // A sheet rests against the front clamps, so a shallower one sits further forward.
    const front = y - kin.sheet.size_mm[1] / 2;
    sheet.visible = setup.sheet;
    sheet.scale.set(setup.size[0], setup.size[1], setup.thickness);
    sheet.position.set(x, front + setup.size[1] / 2, kin.sheet.bottom_face_cad_z + setup.thickness / 2);
    for (const p of parts) {
      if (!p.group.startsWith("frame") && p.group !== "box_door") continue;
      p.mesh.userData.normal.transparent = !setup.solid;
      p.mesh.userData.normal.opacity = setup.solid ? 1 : 0.12;
      p.mesh.userData.normal.depthWrite = setup.solid;
      p.mesh.userData.normal.needsUpdate = true;
    }
    clampCount();
    measure();
    place();
    if (run && mode === "gcode") check();
  }

  function measure() {
    const before = pose;
    pose = axes.map((a) => a.exported_pose_value - shift(a));   // zero offset
    place();
    pose = before;
    scene.updateMatrixWorld(true);
    boxes = parts.map((p) => {
      const b = new THREE.Box3().setFromObject(p.mesh, true);
      return { name: p.name, group: p.group, mesh: p.mesh, box: [...b.min.toArray(), ...b.max.toArray()] };
    });
    if (setup.sheet) boxes.push(...sheetEdges());
    const outlines = tools.map((t) => {
      const [x, y, z] = t.mount;
      const rings = t.variants[t.chosen].rings;
      return { side: t.side, x, y, object: t.variants[t.chosen].object, rings: t.side === "top"
        ? rings.map(([v, r]) => [z + v - t.out, r])
        : rings.map(([v, r]) => [z - v + t.out, r]).reverse() };
    });
    allPairs = pairs(boxes, outlines);
  }

  /** The part of the sheet over the clamp plates. The middle is meant to be
   *  touched and pressed out of shape, so it is not tested. */
  function sheetEdges() {
    const of = (name) => boxes.find((b) => b.name === name)?.box;
    const [left, right, front, back] = ["clamp_plate_left", "clamp_plate_right", "clamp_plate_front", "clamp_width_plate"].map(of);
    if (!left || !right || !front || !back) return [];
    const z0 = sheet.position.z - setup.thickness / 2;
    const [x0, x1] = [-1, 1].map((k) => sheet.position.x + k * setup.size[0] / 2);
    const [y0, y1] = [-1, 1].map((k) => sheet.position.y + k * setup.size[1] / 2);
    return [["left", x0, y0, left[3], y1], ["right", right[0], y0, x1, y1],
      ["front", x0, y0, x1, front[4]], ["back", x0, back[1], x1, y1]]
      .filter(([, a, b, c, d]) => c > a && d > b)
      .map(([name, a, b, c, d]) => ({ name: `sheet_${name}`, group: "sheet", box: [a, b, z0, c, d, z0 + setup.thickness] }));
  }

  let marked = [];
  function mark() {
    const offset = toOffset(pose);
    for (const mesh of marked) mesh.material = mesh.userData.normal;
    marked = [];
    const names = new Set();
    for (const pair of allPairs) {
      if (!hit(pair, offset)) continue;
      names.add(`${readable(pair[0].name)} and ${readable(pair[1].name)}`);
      for (const item of pair) {
        (item.mesh ?? item.object)?.traverse((o) => { if (o.isMesh) { o.material = HIT; marked.push(o); } });
      }
    }
    const list = [...names];
    ui.touching.hidden = !list.length;
    ui.touching.textContent = list.length
      ? `Touching: ${list.slice(0, 2).join("; ")}${list.length > 2 ? `; and ${list.length - 2} more` : ""}` : "";
  }

  // --- G-code ------------------------------------------------------------------
  function start() {
    const text = ui.code.value;
    const limits = Object.fromEntries(axes.map((a) => [a.letter, travel(a)]));
    run = simulate(text, { limits, park: park(), maxFeed: app.maxFeed() });
    const offset = kin.machine_frame.origin_in_cad_mm;
    paths.forEach((line, side) => {
      const count = run.times.length;
      const xyz = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        for (let k = 0; k < 3; k++) {
          const out = k === 2 ? (side ? tools[1].out : -tools[0].out) : 0;
          xyz[i * 3 + k] = run.points[i * 6 + side * 3 + k] + offset[k] + shift(axes[side * 3 + k]) + out;
        }
      }
      line.geometry.dispose();
      line.geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(xyz, 3));
    });
    seek(0);
    play(run.seconds > 0);
    check();
  }

  function seek(t) {
    time = Math.min(run?.seconds ?? 0, Math.max(0, t));
    if (run) {
      const at = poseAt(run, time);
      pose = at.pose;
      ui.line.textContent = run.lines[at.index] ? `Line ${run.lines[at.index]}` : "";
    }
    ui.slider.value = run?.seconds ? time / run.seconds : 0;
    ui.clock.textContent = run ? `${clock(time)} / ${clock(run.seconds)}` : "";
    place();
  }

  function play(on) {
    playing = on && Boolean(run);
    if (playing && time >= run.seconds) seek(0);
    ui.play.textContent = playing ? "Pause" : "Play";
  }

  async function check() {
    const mine = ++checking;
    const found = new Map();
    const steps = sweep(run, toOffset, allPairs, found);
    ui.result.replaceChildren(h("p", { className: "muted", role: "status" }, "Checking for collisions"));
    let step = { done: false };
    while (!step.done) {
      const until = performance.now() + 25;
      while (!step.done && performance.now() < until) step = steps.next();
      if (!step.done) ui.result.firstChild.textContent = `Checking for collisions, ${Math.round(step.value * 100)}%`;
      await new Promise((r) => setTimeout(r));
      if (mine !== checking) return;
    }
    // Many boxes make up one clamp or holder; report each pair of names once.
    const merged = new Map();
    for (const c of [...found.values()].sort((a, b) => a.time - b.time)) {
      const text = `${readable(c.a.name)} hits ${readable(c.b.name)}`;
      if (!merged.has(text)) merged.set(text, c);
    }
    const hits = [...merged];
    const jump = (line, t) => h("button", { className: "link", onclick: () => { play(false); seek(t); } }, `Line ${line}`);
    const timeOf = (line) => run.times[Math.max(0, run.lines.indexOf(line))];
    ui.result.replaceChildren(
      !run.moves && !run.seconds ? h("div", { className: "badge" }, "No moves to show") : h("div", { className: `badge ${hits.length ? "blocked" : "pass"}` },
        hits.length ? `${hits.length} collision${hits.length > 1 ? "s" : ""} found` : "No collisions found"),
      h("ul", { className: "issues" },
        hits.slice(0, 30).map(([text, c]) => h("li", {}, jump(c.line, c.time), " ", text)),
        run.issues.map((i) => h("li", {}, jump(i.line, timeOf(i.line)), " ", i.message,
          i.count > 1 && h("span", { className: "muted" }, ` (${i.count} times)`)))),
      h("p", { className: "note" }, "Tested every 2 mm with simple shapes, for the clamps and sheet as set below. Forming the sheet, springback, screws, sensors and cables are not included. This does not replace the file check."));
  }

  // --- live --------------------------------------------------------------------
  function followLive() {
    const on = mode === "live";
    const known = on && liveState && liveState.status !== "disconnected"
      ? liveState.axes.map((a) => (a.homed && a.position !== null ? a.position : null)) : null;
    if (!known) livePose = null;
    else livePose = axes.map((a, i) => known[liveState.axes.findIndex((x) => x.letter === a.letter)] ?? pose[i]);
    const missing = known ? liveState.axes.filter((a, i) => known[i] === null).map((a) => a.letter) : [];
    ui.live.textContent = !known ? "The machine is not connected, so its position is unknown."
      : missing.length ? `Not homed, so not shown correctly: ${missing.join(", ")}`
        : `Following ${liveState.demo ? "the simulated Duet" : "the machine"}, about half a second behind.`;
  }

  // --- page ----------------------------------------------------------------------
  const number = (value, props = {}) => h("input", { type: "number", step: "any", value: value ?? "", ...props });
  const tick = (label, checked, change) => {
    const input = h("input", { type: "checkbox", checked });
    input.onchange = () => { change(input.checked); arrange(); };
    return h("label", { className: "check" }, input, " ", label);
  };
  const range = (label, min, max, value, unit, change) => {
    const shown = h("span", { className: "muted" }, `${value} ${unit}`);
    const input = h("input", { type: "range", min, max, step: 1, value });
    input.oninput = () => { shown.textContent = `${input.value} ${unit}`; change(Number(input.value)); arrange(); };
    return h("label", { className: "slide" }, h("span", {}, label), shown, input);
  };
  const bounded = (label, value, min, max, step, change) => {
    const input = number(value, { min, max, step });
    input.onchange = () => {
      const v = input.value === "" ? NaN : Number(input.value);
      if (!(v >= min && v <= max)) { toast(`${label}: use ${min} to ${max} mm`); input.value = value; return; }
      value = v; change(v); arrange();
    };
    return h("label", { className: "slide" }, h("span", {}, label), input);
  };

  const ui = {
    view: h("div", { className: "view" }), touching: h("div", { className: "touching", role: "status", hidden: true }),
    play: h("button", { onclick: () => (run ? play(!playing) : start()) }, "Play"),
    slider: h("input", { type: "range", min: 0, max: 1, step: "any", value: 0, "aria-label": "Position in the program",
      oninput: () => { play(false); seek(ui.slider.valueAsNumber * (run?.seconds ?? 0)); } }),
    clock: h("span", { className: "muted" }), line: h("span", { className: "muted" }), speeds: h("div", { className: "segments" }),
    code: h("textarea", { spellcheck: false, rows: 13, "aria-label": "G-code to try", value: localStorage.getItem(DRAFT) ?? EXAMPLE,
      oninput: () => { try { localStorage.setItem(DRAFT, ui.code.value); } catch { /* storage full: the draft is not kept */ } } }),
    result: h("div", {}), live: h("p", { className: "muted", role: "status" }), modes: h("div", { className: "segments" }),
    readout: h("div", { className: "readout" }), clampNote: h("p", { className: "note" }),
    barNote: h("p", { className: "error", hidden: true }, "The sheet is deeper than the space the sliding bar leaves."), calibration: h("form", {}),
  };
  const values = axes.map(() => h("span"));
  ui.readout.append(...axes.map((a, i) => h("div", { className: i < 3 ? "top" : "bottom" }, h("b", {}, a.letter), values[i])));

  const file = h("input", { type: "file", accept: ".gcode,.g,.nc,.gc", hidden: true, onchange: async () => {
    const chosen = file.files[0];
    file.value = "";
    if (!chosen) return;
    if (chosen.size > 5e6) return toast("The simulation takes files up to 5 MB");
    ui.code.value = await chosen.text();
    ui.code.oninput();
    name.value = chosen.name;
    start();
  } });
  const name = h("input", { type: "text", value: "sandbox.gcode", maxLength: 80, "aria-label": "File name" });
  const sandbox = h("div", {}, ui.code,
    h("div", { className: "row" }, h("button", { className: "primary", onclick: start }, "Run in 3D"),
      h("button", { onclick: () => file.click() }, "Open file"), file),
    ui.result,
    h("div", { className: "row save" }, name, h("button", { onclick: () => {
      const clean = name.value.trim() || "sandbox";
      app.save(/\.(gcode|g|nc|gc)$/i.test(clean) ? clean : `${clean}.gcode`, ui.code.value);
    } }, "Save to Files")),
    h("p", { className: "note" }, "This only moves the model. To run it on the machine, save it to Files, where it goes through the normal check."));
  const live = h("div", { hidden: true }, ui.live);
  const transport = h("div", { className: "transport" }, ui.play, ui.slider, ui.clock, ui.line, ui.speeds);

  function setMode(next) {
    mode = next;
    sandbox.hidden = transport.hidden = mode !== "gcode";
    live.hidden = mode !== "live";
    paths.forEach((p) => (p.visible = mode === "gcode"));
    play(false);
    if (mode === "gcode" && run) seek(time);
    followLive();
    dirty = true;
  }
  const modeNames = { "G-code": "gcode", "Live machine": "live" };
  app.segments(ui.modes, Object.keys(modeNames), "G-code", (v) => setMode(modeNames[v]));
  app.segments(ui.speeds, ["1×", "5×", "20×"], "1×", (v) => (speed = parseInt(v, 10)));

  function clampCount() {
    const open = clamps.filter((c) => c.open).length;
    ui.clampNote.textContent = `${clamps.length - open} of ${clamps.length} clamps closed. Click a clamp in the model to open or close it.`;
    ui.barNote.hidden = !setup.sheet || setup.size[1] <= setup.bar;
  }
  const allClamps = (open) => { clamps.forEach((c) => (c.open = open)); arrange(); };
  const limitsOf = kin.sheet;
  const settings = h("details", { open: true }, h("summary", {}, "Sheet, clamps and tools"),
    h("div", { className: "row" }, h("button", { onclick: () => allClamps(false) }, "Close clamps"), h("button", { onclick: () => allClamps(true) }, "Open clamps")),
    ui.clampNote,
    tick("Sheet mounted", setup.sheet, (v) => (setup.sheet = v)),
    bounded("Sheet thickness (mm)", setup.thickness, limitsOf.thickness_mm.min, limitsOf.thickness_mm.max, 0.1, (v) => (setup.thickness = v)),
    bounded("Sheet width (mm)", setup.size[0], 50, limitsOf.largest_mm[0], 1, (v) => (setup.size[0] = v)),
    bounded("Sheet depth (mm)", setup.size[1], 50, bar.limits[1], 1, (v) => (setup.size[1] = v)),
    range("Sliding bar", Math.ceil(bar.limits[0]), Math.floor(bar.limits[1]), Math.round(bar.home), "mm", (v) => (setup.bar = v)), ui.barNote,
    ...tools.flatMap((t) => {
      const select = h("select", {}, t.variants.map((v, i) => h("option", { value: i }, `${v.tip_radius_mm} mm`)));
      select.onchange = () => { t.chosen = Number(select.value); arrange(); };
      const [low, high] = kin.tools.offset.limits;
      const label = t.side === "top" ? "Top tool" : "Bottom tool";
      return [h("label", { className: "slide" }, h("span", {}, `${label} tip radius`), select),
        bounded(`${label} further out (mm)`, 0, low, high, 0.1, (v) => { t.out = v; })];
    }),
    range("Electrical box door", Math.round(door.limits[0]), Math.round(door.limits[1]), door.home, "°", (v) => (setup.door = v)),
    tick("See through the frame", false, (v) => (setup.solid = !v)));

  function buildCalibration() {
    const field = (value, normal, label) => number(value, { placeholder: normal, "aria-label": label });
    const rows = axes.map((a) => ({ a, start: field(own(a.letter).start, a.limits[0], `${a.letter} start`),
      end: field(own(a.letter).end, a.limits[1], `${a.letter} end`), shift: field(own(a.letter).shift, 0, `${a.letter} zero shift`) }));
    const place3 = ["x", "y", "z"].map((k) => [k, field(calibration.station[k], 0, `Calibration station ${k}`)]);
    const value = (input) => {
      if (input.validity.badInput) throw new Error(`${input.getAttribute("aria-label")} is not a number`);
      return input.value === "" ? null : Number(input.value);
    };
    ui.calibration.replaceChildren(
      h("p", { className: "note" }, "How this machine differs from the CAD, in mm. Leave a box empty to use the CAD value shown in grey. These values are kept on this Pi through updates. They change this model only, not the limits used for jogging and the file check."),
      h("table", {}, h("tr", {}, ["Axis", "Starts at", "Ends at", "Zero shift"].map((t) => h("th", {}, t))),
        rows.map((r) => h("tr", {}, h("td", {}, h("b", {}, r.a.letter)), [r.start, r.end, r.shift].map((x) => h("td", {}, x))))),
      h("p", { className: "note" }, "Starts at and ends at: what the axis reads at each end of its travel. Zero shift: how far the tool really is from the model's zero when the axis reads 0. Right, back and up are positive."),
      h("table", {}, h("tr", {}, ["Calibration station", "Right", "Back", "Up"].map((t) => h("th", {}, t))),
        h("tr", {}, h("td", {}, "Moved by"), place3.map(([, input]) => h("td", {}, input)))),
      h("div", { className: "row" }, h("button", { className: "primary" }, "Save calibration")));
    ui.calibration.onsubmit = async (e) => {
      e.preventDefault();
      if (!app.loggedIn()) return toast("Log in to change the calibration");
      try {
        calibration = await app.call("calibration", {
          axes: Object.fromEntries(rows.map((r) => [r.a.letter, { start: value(r.start), end: value(r.end), shift: value(r.shift) }])),
          station: Object.fromEntries(place3.map(([k, input]) => [k, value(input)])),
        });
      } catch (err) { return toast(err.message); }
      buildCalibration();
      if (!run) pose = park();
      arrange();
      if (run) { start(); play(false); }
      toast("Calibration saved on this Pi");
    };
  }
  buildCalibration();

  ui.view.append(renderer.domElement, ui.touching,
    h("div", { className: "views" }, Object.keys(VIEWS).map((v) => h("button", { onclick: () => look(v) }, v))));
  root.replaceChildren(h("div", { className: "simulation" },
    h("div", { className: "stage" }, ui.view, transport, ui.readout),
    h("div", { className: "panel" },
      h("div", { className: "card" }, ui.modes, sandbox, live),
      h("div", { className: "card" }, settings),
      h("div", { className: "card" }, h("details", {}, h("summary", {}, "Calibration of this machine"), ui.calibration)))));

  // A click, as opposed to a drag, on a clamp opens or closes it.
  let down = null;
  renderer.domElement.addEventListener("pointerdown", (e) => (down = [e.clientX, e.clientY]));
  renderer.domElement.addEventListener("pointerup", (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return;
    const r = renderer.domElement.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, 1 - (e.clientY - r.top) / r.height * 2), camera);
    let object = ray.intersectObject(model, true)[0]?.object;
    while (object && !clamps.some((c) => c.root === object)) object = object.parent;
    const clamp = clamps.find((c) => c.root === object);
    if (clamp) { clamp.open = !clamp.open; arrange(); }
  });

  new ResizeObserver(() => {
    const { clientWidth: w, clientHeight: t } = ui.view;
    if (!w || !t) return;
    renderer.setSize(w, t, false);
    camera.aspect = w / t;
    camera.updateProjectionMatrix();
    dirty = true;
  }).observe(ui.view);

  let last = 0;
  function frame(now) {
    if (!visible) return;
    requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (mode === "gcode" && playing) {
      seek(time + dt * speed);
      if (time >= run.seconds) play(false);
    } else if (mode === "live" && livePose) {
      if (livePose.some((v, i) => Math.abs(v - pose[i]) > 0.0005)) {
        pose = pose.map((v, i) => v + (livePose[i] - v) * Math.min(1, dt * 6));
        place();
      }
    }
    if (!dirty) return;   // nothing moved: no drawing, so an open tab stays cool
    dirty = false;
    mark();
    values.forEach((v, i) => (v.textContent = (Math.round(pose[i] * 100) / 100 || 0).toFixed(2)));
    renderer.render(scene, camera);
  }

  look("Angle");
  arrange();
  seek(0);

  return {
    live(state) { liveState = state; followLive(); },
    show(on) {
      if (on && !visible) { visible = true; dirty = true; requestAnimationFrame((t) => { last = t; frame(t); }); }
      if (!on) { visible = false; play(false); }
    },
    // For tests and the browser console.
    inspect: () => ({ pose, run, time, boxes, pairs: allPairs, touching: ui.touching.textContent, calibration, tools, axes, indexAt }),
  };
}
