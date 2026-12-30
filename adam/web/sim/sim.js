/** The Simulation page: the machine model, a G-code sandbox, a live view and
 *  the calibration. It only draws. Nothing here can move the machine. */
import * as THREE from "../vendor/three.js";
import { LETTERS, expand, simulate, indexAt, poseAt } from "./gcode.js";
import { hit, pairs, sweep } from "./collide.js";
import { boxTriangles, contact, createTracker, shifts, solidPairs, solidsOf, treeOf, walk } from "./precise.js";
import { EXAMPLES, createGuide } from "./guide.js";
import { createSheet } from "./sheet.js";
import { EDGE, createCube, createSection, edgesOf } from "./cad.js";

const MODEL = new URL("./model/", import.meta.url);
const DRAFT = "adam-sandbox";
const FIELD = { min: "from", max: "to", speed: "speed", acceleration: "acceleration", jerk: "jerk" };
const LOOK = "adam-look";
const BIGGEST = 5e6;
const HIT = new THREE.MeshStandardMaterial({ color: 0xe0281a, emissive: 0x7a0d05, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
// Over the detailed look a colliding box is drawn as a red haze around the part
const HAZE = new THREE.MeshStandardMaterial({ color: 0xe0281a, emissive: 0x7a0d05, transparent: true, opacity: 0.6, depthWrite: false });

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
  const here = app.online ? "in this browser" : "on this Pi";
  const kin = await json(new URL("kinematics.json", MODEL));
  const loader = new THREE.GLTFLoader();
  const load = async (file) => (await loader.loadAsync(new URL(file, MODEL).href)).scene;
  const [machine, ...toolScenes] = await Promise.all([load(kin.glb.file), ...kin.tools.files.map((t) => load(t.file))]);
  let calibration = { axes: {}, station: {} };
  try { calibration = await app.get("calibration"); } catch (e) { toast(`${e.message}. Using the CAD values.`); }
  let scripts = [];   // the homing scripts kept on the Pi
  try { scripts = await app.get("homing"); } catch (e) { toast(`${e.message}. G28 goes straight to the start position.`); }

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
    name: c.name, open: false, side: Math.abs(c.axis[1]) > 0.5,   // side: at the left or right of the sheet
    axis: new THREE.Vector3(...c.axis), root: node(c.node),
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
  /** Faces step back a little so that the edges on them stay clear. */
  const flat = (material) => {
    Object.assign(material, { metalness: 0, roughness: 0.85, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    return material;
  };
  const camera = new THREE.PerspectiveCamera(35, 1, 20, 16000);
  camera.up.set(0, 0, 1);
  const section = createSection(camera);
  scene.add(section.lines);
  for (const p of parts) {
    flat(p.mesh.material).color.lerp(new THREE.Color(0xffffff), 0.35);
    p.edges = edgesOf(p.mesh.geometry);
    p.mesh.add(p.edges);
  }

  /** The detailed look: drawn in place of the boxes, and used for the collision
   *  test. Its parts hang under the same named nodes. The boxes give the parts
   *  their names, take the clicks, and stand in until this has loaded. */
  const look3d = [];
  async function loadLook() {
    if (!kin.look) return;
    const detailed = inner(await load(kin.look.file));
    const meshes = [];
    detailed.traverse((o) => { if (o.isMesh || o.isLineSegments) meshes.push(o); });
    for (const mesh of meshes) {
      let owner = mesh.parent;
      let top = mesh;   // a part with several materials arrives as a group of meshes
      while (owner !== detailed && !(owner.name && model.getObjectByName(owner.name))) { top = owner; owner = owner.parent; }
      const target = model.getObjectByName(owner.name) ?? model;
      if (top.parent !== owner) continue;   // already moved with its group
      target.add(top);
      if (top.name.startsWith(kin.calibration_station.node_prefix)) station.push({ object: top, base: top.position.clone() });
    }
    for (const mesh of meshes) {
      let group = mesh;
      while (group && !groups.has(group.name) && !/^toggle_\d+$/.test(group.name)) group = group.parent;
      mesh.material = mesh.material.clone();
      mesh.raycast = () => {};   // clicks are tested on the boxes
      if (mesh.isMesh) flat(mesh.material); else { mesh.material = new THREE.LineBasicMaterial({ color: EDGE }); mesh.renderOrder = 2; }
      look3d.push({ mesh, group: group?.name ?? "frame" });
    }
    cut();
    // Cutting this into solids takes about a second, so let the page breathe.
    const solids = [];
    let pause = performance.now() + 25;
    for (const { mesh, group } of look3d) {
      if (!mesh.isMesh) continue;
      solids.push(...solidsOf(mesh.geometry.attributes.position.array, mesh.geometry.index?.array).map((local) => ({ mesh, group, local })));
      if (performance.now() > pause) { await new Promise((r) => setTimeout(r)); pause = performance.now() + 25; }
    }
    scene.updateMatrixWorld(true);
    for (const s of solids) {
      bake(s);
      if (performance.now() > pause) { await new Promise((r) => setTimeout(r)); pause = performance.now() + 25; }
    }
    shapes.push(...solids);
  }

  // --- real shapes for the collision test -------------------------------------
  const shapes = [];     // the solids of the machine, once the detailed look has loaded
  /** Work out a solid where it stands. Only needed again after it has turned. */
  function bake(s) {
    const m = s.mesh.matrixWorld;
    const v = new THREE.Vector3();
    const out = new Float32Array(s.local.length);
    for (let i = 0; i < out.length; i += 3) v.fromArray(s.local, i).applyMatrix4(m).toArray(out, i);
    s.tree = treeOf(out);
    s.baked = m.clone();
    s.at = [0, 0, 0];
  }
  /** A sheet wider than the space between the side clamps is put in without them. */
  const mounted = (group) => clamps.find((c) => c.name === group)?.root.visible ?? true;
  /** Bring the solids up to date with clamps, door, bar, tools and sheet. */
  function settle() {
    const now = shapes.filter((s) => mounted(s.group));
    for (const t of tools) {
      for (const mesh of t.variants[t.chosen].meshes) {
        mesh.userData.solids ??= solidsOf(mesh.geometry.attributes.position.array, mesh.geometry.index?.array)
          .map((local) => ({ mesh, group: `${t.side}_tool`, name: `${t.side}_tool`, local }));
        now.push(...mesh.userData.solids);
      }
    }
    for (const s of now) {
      const m = s.mesh.matrixWorld.elements;
      const b = s.baked?.elements;
      if (!b || [0, 1, 2, 4, 5, 6, 8, 9, 10].some((i) => Math.abs(m[i] - b[i]) > 1e-6)) bake(s);
      else s.at = [m[12] - b[12], m[13] - b[13], m[14] - b[14]];
    }
    if (setup.sheet) now.push(...sheetEdges().map((e) => ({ group: "sheet", name: e.name, tree: treeOf(boxTriangles(e.box)), at: [0, 0, 0] })));
    return now;
  }
  /** What a solid is called at the point where it was hit. */
  function called(solid, point, among = boxes) {
    if (solid.name || !point) return solid.name ?? solid.group;
    let best = null;
    let least = Infinity;
    for (const { name, group, box } of among) {
      if (group !== solid.group) continue;
      const away = Math.hypot(...[0, 1, 2].map((k) => Math.max(box[k] - point[k], 0, point[k] - box[k + 3])));
      const size = away + Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]) / 1e4;   // the smaller one when it is in both
      if (size < least) { least = size; best = name; }
    }
    return best ?? solid.group;
  }

  const normalOut = Math.round(kin.tools.tool_length_from_mount_mm * 10) / 10;   // tip to holder face as drawn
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
        mesh.userData.normal = flat(mesh.material);
        const p = mesh.geometry.attributes.position;
        const v = new THREE.Vector3();
        for (let k = 0; k < p.count; k++) {
          v.fromBufferAttribute(p, k).applyMatrix4(mesh.matrixWorld);
          const z = Math.round(v.z * 100) / 100;
          profile.set(z, Math.max(profile.get(z) ?? 0, Math.hypot(v.x, v.y)));
        }
      });
      const meshes = [];
      object.traverse((o) => { if (o.isMesh) meshes.push(o); });
      for (const mesh of meshes) mesh.add(edgesOf(mesh.geometry));
      holder.add(object);
      return { ...file, object, meshes, rings: [...profile].sort((a, b) => a[0] - b[0]) };
    });
    const kept = calibration.tools?.[side] ?? {};
    return { side, holder, variants, chosen: Math.max(0, variants.findIndex((v) => v.tip_radius_mm === kept.tip_radius)),
      out: (kept.stickout ?? normalOut) - normalOut, mount: kin.tools.mount[side].point_cad_mm };
  });

  const metal = createSheet(scene);
  const sheet = metal.mesh;
  const paths = [0x2b8fd0, 0xd98324].map((color) => {
    const line = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color, depthTest: false }));
    line.renderOrder = 2;
    line.frustumCulled = false;
    scene.add(line);
    return line;
  });

  // --- state -----------------------------------------------------------------
  const setup = { sheet: true, size: [...kin.sheet.size_mm], thickness: kin.sheet.thickness_mm.default,
    bar: bar.home, door: door.home, solid: true, path: false,
    detailed: Boolean(kin.look) && localStorage.getItem(LOOK) !== "simple" };
  const own = (letter) => calibration.axes[letter] ?? {};
  const duetAxis = (letter) => (source === "CAD" ? undefined
    : source === "Duet" ? duet?.axes[letter] : { ...duet?.axes[letter], ...duet?.config?.axes[letter] });
  // What was measured on the machine wins, then what the Duet says, then the CAD.
  const travel = (a) => {
    const reported = duetAxis(a.letter);
    const ends = [own(a.letter).start ?? reported?.min ?? a.limits[0], own(a.letter).end ?? reported?.max ?? a.limits[1]];
    return ends[0] < ends[1] ? ends : a.limits;
  };
  /** Where each axis stands when a program says 0: the Duet's active offsets, or
   *  else as if zero was set with the tools as they are fitted. */
  const zeros = () => axes.map((a) => (source !== "CAD" && duet ? duetAxis(a.letter)?.offset ?? 0
    : a.letter === "Z" ? tools[0].out : a.letter === "W" ? -tools[1].out : 0));
  const shift = (a) => own(a.letter).shift ?? 0;
  const toOffset = (pose) => axes.map((a, i) => pose[i] + shift(a) - a.exported_pose_value);
  // Where a run starts and where G28 goes: a corner with both tools clear. The
  // real homing positions are not known until the Duet is configured.
  const park = () => axes.map((a) => {
    const [low, high] = travel(a);
    return a.letter === "Z" ? high : a.letter === "W" ? low : Math.min(high, Math.max(low, 0));
  });
  let duet = null;      // limits, speeds and offsets last read from the Duet
  let source = app.online ? "CAD" : "Duet";   // or "config.g": as after the Duet's next restart
  let pose = park();
  let run = null;
  let time = 0;
  let playing = false;
  let speed = 1;
  let mode = "gcode";
  let liveState = null;
  let livePose = null;
  let unknown = [];   // axes whose real position is not known, in the live view
  let boxes = [];
  let allPairs = [];
  let spread = [];
  let tracker = null;   // the pairs of real shapes, followed as the model moves
  let checking = 0;
  let visible = false;
  let dirty = true;
  let sheetAt = [0, 0, 1, 1];   // the sheet, [x0, y0, x1, y1] in the model
  let formedWith = "";          // what the shape of the sheet was worked out with
  let caughtUp = 0;             // seconds the live view has followed the machine

  // --- drawing ---------------------------------------------------------------
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, stencil: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.domElement.setAttribute("role", "img");
  renderer.domElement.setAttribute("aria-label", "3D model of the machine");
  renderer.localClippingEnabled = true;
  const orbit = new THREE.OrbitControls(camera, renderer.domElement);
  orbit.addEventListener("change", () => (dirty = true));
  const VIEWS = { Angle: [-1200, -1850, 1050], Front: [0, -2500, 0], Back: [0, 2500, 0], Left: [-2500, 0, 0], Right: [2500, 0, 0],
    Top: [0, -1, 2500], Bottom: [0, -1, -2500] };
  function look(name) {
    orbit.target.set(160, 300, 40);
    camera.position.set(...VIEWS[name]).add(orbit.target);
    orbit.update();
    dirty = true;
  }

  /** Bring the whole machine back into view without turning it. */
  function fit() {
    const way = camera.position.clone().sub(orbit.target).setLength(2450);
    orbit.target.set(160, 300, 40);
    camera.position.copy(orbit.target).add(way);
    orbit.update();
    dirty = true;
  }

  /** Close to the sheet, from the front and above. */
  function lookAtSheet() {
    const [x0, y0, x1, y1] = sheetAt;
    orbit.target.set((x0 + x1) / 2, (y0 + y1) / 2, kin.sheet.bottom_face_cad_z - 10);
    camera.position.copy(orbit.target).add(new THREE.Vector3(-190, -640, 480));
    orbit.update();
    dirty = true;
  }

  /** The whole path over a flat sheet. Once the sheet takes shape only the last part,
   *  because the rest would cover it. */
  function trail() {
    const all = setup.path || !setup.sheet || !metal.touched || !run;
    let [from, count] = [0, Infinity];
    if (!all) {
      const end = indexAt(run.times, time) + 1;
      for (from = end; from > 0 && end - from < 4000;) {
        const [a, b] = [from * 6 - 6, from * 6];
        count = count === Infinity ? 0 : count;
        count += Math.hypot(...[0, 1, 2].map((k) => (run.points[b + k] ?? run.points[a + k]) - run.points[a + k]));
        from--;
        if (count > 200) break;
      }
      count = end - from;
    }
    for (const p of paths) p.geometry.setDrawRange(from, count);
  }

  // Solid parts as drawn now, and the simple shapes a click is tested on
  const drawn = () => [...(setup.detailed && look3d.length ? look3d.filter((p) => p.mesh.isMesh) : parts).filter((p) => mounted(p.group)).map((p) => p.mesh),
    ...tools.flatMap((t) => t.variants[t.chosen].meshes), ...(setup.sheet ? [sheet] : [])];
  const solids = () => [...parts.filter((p) => mounted(p.group)).map((p) => p.mesh), ...tools.flatMap((t) => t.variants[t.chosen].meshes), ...(setup.sheet ? [sheet] : [])];
  const first = (ray) => ray.intersectObjects(solids(), false).find((f) => !section.hides(f.point));
  function pointed(e) {
    const r = renderer.domElement.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, 1 - (e.clientY - r.top) / r.height * 2), camera);
    return first(ray)?.object;
  }

  /** Put the cut plane in place on everything except the tool paths. */
  function cut() {
    section.place();
    for (const m of [HIT, HAZE]) section.apply(m);
    const all = [sheet, ...parts.map((p) => p.mesh), ...look3d.map((p) => p.mesh), ...tools.flatMap((t) => t.variants.flatMap((v) => v.meshes))];
    for (const o of all) {
      section.apply(o.userData.normal ?? o.material);
      for (const c of o.children) if (c.isLineSegments) section.apply(c.material);
    }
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
  function arrange(checked = true) {
    const rad = THREE.MathUtils.degToRad;
    bar.object.position.copy(bar.base).addScaledVector(new THREE.Vector3(...bar.direction), setup.bar - bar.home);
    door.object.quaternion.setFromAxisAngle(new THREE.Vector3(...door.axis), rad(setup.door - door.home));
    const lift = setup.sheet ? setup.thickness - kin.sheet.thickness_mm.default : 0;
    const wide = setup.sheet && setup.size[0] > kin.sheet.allowed.side_clamps_up_to_mm;
    for (const c of clamps) {
      c.root.visible = !(wide && c.side);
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
    sheetAt = [x - setup.size[0] / 2, front, x + setup.size[0] / 2, front + setup.size[1]];
    const detailed = setup.detailed && look3d.length > 0;
    for (const p of parts) p.mesh.userData.normal.visible = p.edges.visible = !detailed;
    for (const p of look3d) p.mesh.visible = detailed;
    for (const [group, material] of [...parts.flatMap((p) => [[p.group, p.mesh.userData.normal], [p.group, p.edges.material]]), ...look3d.map((p) => [p.group, p.mesh.material])]) {
      if (group !== "frame" && group !== "box_door") continue;
      material.transparent = !setup.solid;
      material.opacity = setup.solid ? 1 : 0.12;
      material.depthWrite = setup.solid;
      material.needsUpdate = true;
    }
    clampCount();
    measure();
    place();
    if (checked && run && mode === "gcode") check();
  }

  function measure() {
    const before = pose;
    pose = axes.map((a) => a.exported_pose_value - shift(a));   // zero offset
    place();
    pose = before;
    scene.updateMatrixWorld(true);
    boxes = parts.filter((p) => mounted(p.group)).map((p) => {
      const b = new THREE.Box3().setFromObject(p.mesh, true);
      return { name: p.name, group: p.group, mesh: p.mesh, box: [...b.min.toArray(), ...b.max.toArray()] };
    });
    if (setup.sheet) boxes.push(...sheetEdges());
    const free = opening();
    const [ox, oy, oz] = kin.machine_frame.origin_in_cad_mm;
    const local = (b) => [b[0] - ox, b[1] - oy, b[2] - ox, b[3] - oy];
    metal.build(local(sheetAt), local(free ?? sheetAt), setup.thickness, [ox, oy, oz]);
    const now = JSON.stringify([setup.thickness, tools.map((t) => [t.out, t.chosen]), axes.map(shift)]);
    if (now !== formedWith) { formedWith = now; reform(); }
    const outlines = tools.map((t) => {
      const [x, y, z] = t.mount;
      const rings = t.variants[t.chosen].rings;
      return { side: t.side, x, y, object: t.variants[t.chosen].object, rings: t.side === "top"
        ? rings.map(([v, r]) => [z + v - t.out, r])
        : rings.map(([v, r]) => [z - v + t.out, r]).reverse() };
    });
    spread = spreadOf();
    if (shapes.length) tracker = createTracker(solidPairs(settle(), spread));
    else allPairs = pairs(boxes, outlines, spread);
  }
  const spreadOf = () => {
    const ends = axes.map(travel);
    return [0, 0.5, 1].map((k) => toOffset(ends.map(([low, high]) => low + (high - low) * k)));
  };

  /** The space between the clamp plates, [x0, y0, x1, y1] in the model. */
  function opening() {
    const [left, right, front, back] = ["clamp_plate_left", "clamp_plate_right", "clamp_plate_front", "clamp_width_plate"].map((name) => boxes.find((b) => b.name === name)?.box);
    return left && right && front && back ? [left[3], front[4], right[0], back[1]] : null;
  }
  /** Where both tips are for a pose, as form.js needs them: x, y, end and radius. */
  function tipsOf(at) {
    return tools.map((t, i) => [at[i * 3] + shift(axes[i * 3]), at[i * 3 + 1] + shift(axes[i * 3 + 1]),
      at[i * 3 + 2] + shift(axes[i * 3 + 2]) + (i ? t.out : -t.out), t.variants[t.chosen].tip_radius_mm]);
  }
  /** Start again with a flat sheet. */
  function reform() {
    if (mode === "gcode" && run) metal.use(run, tipsOf); else metal.clear();
    dirty = true;
  }

  /** The part of the sheet over the clamp plates. The middle is meant to be
   *  touched and pressed out of shape, so it is not tested. */
  function sheetEdges() {
    const free = opening();
    if (!free) return [];
    const z0 = kin.sheet.bottom_face_cad_z;
    const [x0, y0, x1, y1] = sheetAt;
    return [["left", x0, y0, free[0], y1], ["right", free[2], y0, x1, y1],
      ["front", x0, y0, x1, free[1]], ["back", x0, free[3], x1, y1]]
      .filter(([, a, b, c, d]) => c > a && d > b)
      .map(([name, a, b, c, d]) => ({ name: `sheet_${name}`, group: "sheet", box: [a, b, z0, c, d, z0 + setup.thickness] }));
  }

  /** Draws a solid in red over itself. */
  const red = new THREE.Group();
  scene.add(red);
  function redden(solid, s) {
    if (solid.tree.red?.visible) return;
    if (!solid.tree.red) {
      const geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(solid.tree.triangles, 3));
      geometry.computeVertexNormals();
      solid.tree.red = new THREE.Mesh(geometry, HIT);
      solid.tree.red.renderOrder = 1;
      red.add(solid.tree.red);
      if (red.children.length > 60) { red.children[0].geometry.dispose(); red.remove(red.children[0]); }
    } else if (!solid.tree.red.parent) red.add(solid.tree.red);
    solid.tree.red.visible = true;
    solid.tree.red.position.set(...[0, 1, 2].map((k) => s[solid.moves * 3 + k] + solid.at[k]));
  }

  let marked = [];
  function mark() {
    const offset = toOffset(pose);
    for (const mesh of marked) mesh.material = mesh.userData.normal;
    marked = [];
    const names = new Set();
    for (const s of red.children) s.visible = false;
    if (tracker) {
      const s = shifts(offset);
      tracker.go(s);
      for (const pair of tracker.hits) {
        const where = contact(pair, s);
        names.add(pair.map((solid, i) => readable(called(solid, where?.[i]))).join(" and "));
        pair.forEach((solid) => redden(solid, s));
      }
    } else for (const pair of allPairs) {
      if (!hit(pair, offset)) continue;
      names.add(`${readable(pair[0].name)} and ${readable(pair[1].name)}`);
      for (const item of pair) {
        (item.mesh ?? item.object)?.traverse((o) => { if (o.isMesh && !o.userData.isCap) { o.material = item.mesh && setup.detailed && look3d.length ? HAZE : HIT; marked.push(o); } });
      }
    }
    const list = [...names];
    ui.touching.hidden = !list.length;
    ui.touching.textContent = list.length
      ? `Touching: ${list.slice(0, 2).join("; ")}${list.length > 2 ? `; and ${list.length - 2} more` : ""}` : "";
  }

  // --- G-code ------------------------------------------------------------------
  const contents = new Map();
  /** A file from the Files page, by name as M98 gives it: folders, capitals and
   *  the extension do not matter. The newest wins when names repeat. */
  async function read(name) {
    const plain = (n) => n.toLowerCase().replace(/^.*\//, "");
    const bare = (n) => plain(n).replace(/\.(gcode|g|nc|gc)$/, "");
    const file = app.files().find((f) => plain(f.name) === plain(name)) ?? app.files().find((f) => bare(f.name) === bare(name));
    if (!file) return null;
    if (file.size > BIGGEST) throw new Error(`${file.name} is too large for the simulation (5 MB at most)`);
    if (!contents.has(file.id)) {
      contents.set(file.id, await app.content(file));
    }
    return contents.get(file.id);
  }

  async function prepare(text) {
    const whole = await expand(text, read, scripts.length ? new Map(scripts.map((s) => [s.name, s.text])) : null);
    const limits = Object.fromEntries(axes.map((a) => [a.letter, travel(a)]));
    const next = simulate(whole.text.join("\n"), { limits, park: park(), maxFeed: app.maxFeed(), numbers: whole.lines, places: whole.places, zero: zeros(),
      rates: Object.fromEntries(axes.map((a) => [a.letter, duetAxis(a.letter)])) });
    next.issues.push(...whole.problems.map((p) => ({ ...p, last: p.line, count: 1, skipped: true })));
    next.issues.sort((a, b) => a.line - b.line);
    next.text = text;
    return next;
  }

  /** Show a prepared run. The time stays where it is. */
  function use(next) {
    run = next;
    reform();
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
    check();
  }

  async function start() {
    let next;
    try { next = await prepare(ui.code.value); } catch (e) { return toast(e.message); }
    use(next);
    seek(0);
    play(run.seconds > 0);
  }

  // --- command line ------------------------------------------------------------
  let waiting = Promise.resolve();
  let recall = 0;   // how many lines back the arrow keys are
  const written = () => ui.code.value.split("\n").filter((l) => l.trim());
  function setProgram(text) {
    ui.code.value = text;
    ui.code.oninput();
    ui.code.scrollTop = ui.code.scrollHeight;
  }
  function reply(text, bad = false) {
    ui.reply.textContent = text;
    ui.reply.className = bad ? "error" : "muted";
  }

  /** Run one line after everything in the program, then keep it there. */
  async function command(line) {
    const before = ui.code.value.replace(/\s+$/, "");
    const text = before ? `${before}\n${line}` : line;
    const number = text.split("\n").length;
    let next;
    try { next = await prepare(text); } catch (e) { reply(e.message, true); return false; }
    const said = next.issues.filter((i) => i.last === number);
    const wrong = said.find((i) => i.skipped);
    if (wrong && !/^\s*(M98|G28)/i.test(line)) { reply(wrong.message, true); return false; }
    if (wrong && !next.lines.includes(number)) { reply(wrong.message, true); return false; }
    // Lines sent while the model still moves wait their turn, as on the Duet.
    const first = next.lines.indexOf(number);
    const begin = first < 0 ? next.seconds : next.times[first - 1];
    const queued = playing && run && before === run.text.replace(/\s+$/, "") && time < begin;
    use(next);
    setProgram(`${text}\n`);
    if (!queued) seek(begin);
    play(run.seconds > time);
    reply(said.length ? said.map((i) => i.message).join(". ") : `Line ${number}: ${line}`, said.length > 0);
    return true;
  }

  /** The line stays in the box, so Send runs it again. */
  function submit(line = ui.command.value.trim()) {
    if (!line) return;
    waiting = waiting.then(() => command(line)).then((ok) => { if (ok && ui.command.value.trim() === line) recall = 1; });
  }

  /** Take back the last line and stand where the program then ends. */
  async function undo() {
    const lines = ui.code.value.replace(/\s+$/, "").split("\n");
    const last = lines.pop();
    if (!last) return;
    setProgram(lines.length ? `${lines.join("\n")}\n` : "");
    try { use(await prepare(ui.code.value)); } catch (e) { return toast(e.message); }
    play(false);
    seek(run.seconds);
    reply(`Removed: ${last}`);
  }

  async function replace(text, fileName) {
    if (written().length && !await app.ask("Replace the current program?",
      ["The lines in the program now are removed. Save them to Files first if you want to keep them."], "Replace")) return;
    setProgram(text);
    if (fileName) name.value = fileName;
    await start();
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

  // --- files, before they are printed --------------------------------------------
  /** Set the model up as `basis` says: the sheet, tools and calibration kept on the
   *  Pi and what the Duet reports. Clamps closed, bar against the sheet, door shut. */
  function setUp(basis) {
    calibration = basis.calibration;
    source = "Duet";
    if (basis.duet) duet = { ...duet, axes: Object.fromEntries(Object.entries(basis.duet).map(([k, v]) => [k, { ...duet?.axes?.[k], ...v }])) };
    Object.assign(setup, { sheet: true, door: 0 });
    for (const c of clamps) c.open = false;
    useSetup(basis);
  }
  /** Only the sheet, the bar that follows it, and the tools. */
  function useSetup(basis) {
    Object.assign(setup, { size: [basis.sheet.width, basis.sheet.depth], thickness: basis.sheet.thickness,
      bar: barFor(basis.sheet.depth) });
    for (const t of tools) {
      const kept = basis.tools[t.side];
      t.out = kept.stickout - normalOut;
      t.chosen = Math.max(0, t.variants.findIndex((v) => v.tip_radius_mm === kept.tip_radius));
    }
  }

  /** Check a whole file with the setup in `basis`, from the pose `start` or else
   *  from where a program starts here. What the page shows does not change. */
  async function checkFile(file, basis, start, progress) {
    await (looking ??= loadLook());
    if (!shapes.length) throw new Error("The detailed model is not available, so collisions cannot be checked");
    const before = { calibration, source, duet, setup: { ...setup, size: [...setup.size] }, open: clamps.map((c) => c.open), tools: tools.map((t) => [t.out, t.chosen]) };
    let job, names;
    try {
      setUp(basis);
      arrange(false);
      names = boxes;
      const solids = settle().map(({ group, name, tree: { triangles, boxes: b, kids }, at }) => ({ group, name, tree: { triangles, boxes: b, kids }, at }));
      const add = toOffset([0, 0, 0, 0, 0, 0]);
      const tip = (i) => ({ x: shift(axes[i * 3]), y: shift(axes[i * 3 + 1]), r: tools[i].variants[tools[i].chosen].tip_radius_mm,
        z: shift(axes[i * 3 + 2]) + (i ? 1 : -1) * (tools[i].out - tools[i].variants[tools[i].chosen].tip_radius_mm) });
      const [from, zero] = [start ?? park(), zeros()];
      const home = park();   // where G28 goes
      const ends = axes.map((a, i) => [from[i], home[i], ...(file.report?.bounds[a.letter] ?? []).map((v) => Math.min(travel(a)[1], Math.max(travel(a)[0], v + zero[i])))]);
      const reach = [ends.map((e) => Math.min(...e)), ends.map((e) => Math.max(...e))];
      job = { url: new URL(`/api/files/${file.id}/content`, location.href).href, solids, spread, add, reach, tips: { top: tip(0), bottom: tip(1) },
        options: { limits: Object.fromEntries(axes.map((a) => [a.letter, travel(a)])), park: from, maxFeed: basis.max_feed, zero } };
    } finally {
      ({ calibration, source, duet } = before);
      Object.assign(setup, before.setup);
      clamps.forEach((c, i) => (c.open = before.open[i]));
      tools.forEach((t, i) => ([t.out, t.chosen] = before.tools[i]));
      arrange(false);
    }
    const found = await new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./check.js", import.meta.url), { type: "module" });
      const end = (act, value) => { worker.terminate(); act(value); };
      worker.onmessage = ({ data }) => {
        if (data.error) end(reject, new Error(data.error));
        else if (data.done) end(resolve, data);
        else progress?.(data.progress);
      };
      worker.onerror = (e) => end(reject, new Error(e.message || "The collision check could not start"));
      worker.postMessage(job);
    });
    const merged = new Map();   // many solids make up one clamp or holder
    for (const c of found.hits.sort((a, b) => a.line - b.line)) {
      const text = [[c.a, 0], [c.b, 1]].map(([i, k]) => readable(called(job.solids[i], c.where?.[k], names))).join(" hits ");
      if (!merged.has(text)) merged.set(text, { text, line: c.line, pose: c.pose });
    }
    // A move past the end of the travel was cut short, so the rest was not really checked.
    const cut = found.issues.filter((i) => i.message.includes("only travels from")).map((i) => ({ text: i.message, line: i.line, pose: null }));
    return { start: job.options.park, gap: found.gap, hits: [...merged.values(), ...cut] };
  }

  /** Open a file with the setup it is checked with, at the place of a collision. */
  async function showFile(file, basis, hit) {
    if (file.size <= BIGGEST) {
      const text = await app.content(file);
      if (written().length && ui.code.value.trim() !== text.trim() && !await app.ask("Replace the program in the simulator?",
        ["The lines in the program now are removed. Save them to Files first if you want to keep them."], "Replace")) return false;
      setProgram(text);
      name.value = file.name;
    }
    app.segments(ui.modes, Object.keys(modeNames), "Try G-code", (v) => setMode(modeNames[v]));
    setMode("gcode");
    setUp(basis);
    buildSettings();
    arrange(false);
    showSource();
    if (file.size <= BIGGEST) use(await prepare(ui.code.value));
    else { run = null; reform(); ui.result.replaceChildren(h("p", { className: "muted" }, `${file.name} is too long to play here, so only this position is shown.`)); }
    if (hit?.pose) {
      if (run) seek(timeAt(hit));
      pose = [...hit.pose];
      place();
    }
    reply(hit ? `${file.name}, line ${hit.line}: ${hit.text}` : `${file.name} with the setup for printing`, Boolean(hit));
    return true;
  }

  /** When the run passes a pose on a line. */
  function timeAt({ line, pose: at }) {
    let best = 0;
    let least = Infinity;
    for (let i = 1; i < run.lines.length; i++) {
      if (run.lines[i] !== line) continue;
      const [a, b] = [run.points.subarray(i * 6 - 6, i * 6), run.points.subarray(i * 6, i * 6 + 6)];
      const length = a.reduce((n, v, k) => n + (b[k] - v) ** 2, 0);
      const part = length ? Math.min(1, Math.max(0, a.reduce((n, v, k) => n + (at[k] - v) * (b[k] - v), 0) / length)) : 1;
      const away = a.reduce((n, v, k) => n + (v + (b[k] - v) * part - at[k]) ** 2, 0);
      if (away < least) { least = away; best = run.times[i - 1] + (run.times[i] - run.times[i - 1]) * part; }
    }
    return best;
  }

  async function check() {
    const mine = ++checking;
    const found = new Map();
    const real = Boolean(tracker);
    const steps = real ? walk(run, toOffset, tracker.list, found) : sweep(run, toOffset, allPairs, found);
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
      const [a, b] = real ? [called(c.a, c.where?.[0]), called(c.b, c.where?.[1])] : [c.a.name, c.b.name];
      const text = `${readable(a)} hits ${readable(b)}`;
      if (!merged.has(text)) merged.set(text, c);
    }
    const hits = [...merged];
    const jump = (line, t) => h("button", { className: "link", onclick: () => {
      play(false); seek(t);
      const lines = ui.code.value.split("\n");
      const from = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
      ui.code.focus({ preventScroll: true });
      ui.code.setSelectionRange(from, from + (lines[line - 1]?.length ?? 0));
    } }, line ? `Line ${line}` : "At the start");
    const timeOf = (line) => run.times[Math.max(0, run.lines.indexOf(line))];
    ui.result.replaceChildren(
      !run.moves && !run.seconds ? h("div", { className: "badge" }, "No moves to show") : h("div", { className: `badge ${hits.length ? "blocked" : "pass"}` },
        hits.length ? `${hits.length} collision${hits.length > 1 ? "s" : ""} found` : "No collisions found"),
      h("ul", { className: "issues" },
        hits.slice(0, 30).map(([text, c]) => h("li", {}, jump(c.line, c.time), " ", text)),
        run.issues.map((i) => h("li", {}, jump(i.line, timeOf(i.line)), " ", i.message,
          i.count > 1 && h("span", { className: "muted" }, ` (${i.count} times)`)))),
      h("p", { className: "note" }, `${real ? "Tested on the real shapes, to within about 1 mm," : "A first test on simple shapes, until the detailed model has loaded,"} for the clamps and sheet as set below. The formed shape of the sheet, springback and cables are not included. ${app.online ? "" : "This does not replace the file check."}`));
  }

  // --- live --------------------------------------------------------------------
  function followLive() {
    const on = mode === "live";
    const known = on && liveState && liveState.status !== "disconnected"
      ? liveState.axes.map((a) => (a.homed && a.position !== null ? a.position : null)) : null;
    if (!known) livePose = null;
    else livePose = axes.map((a, i) => known[liveState.axes.findIndex((x) => x.letter === a.letter)] ?? pose[i]);
    const missing = known ? liveState.axes.filter((a, i) => known[i] === null).map((a) => a.letter) : [];
    unknown = on ? LETTERS.filter((l) => !known || missing.includes(l)) : [];
    const what = liveState?.demo ? "the simulated Duet" : "the machine";
    ui.live.textContent = !known ? "The model cannot follow the machine: the Duet is not connected."
      : missing.length ? `The model cannot follow ${what} yet, because ${missing.length === 6 ? "no axis has" : `${missing.join(", ")} ${missing.length > 1 ? "have" : "has"} not`} been homed. Go to Control, take control and press Home all.`
        : `The model is following ${what}, about half a second behind. Jog it or run a file to see it move.`;
    dirty = true;
  }

  // --- page ----------------------------------------------------------------------
  const number = (value, props = {}) => h("input", { type: "number", step: "any", value: value ?? "", ...props });
  const tick = (label, checked, change) => {
    const input = h("input", { type: "checkbox", checked });
    input.onchange = () => { change(input.checked); arrange(); };
    return h("label", { className: "check" }, input, " ", label);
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
    code: h("textarea", { spellcheck: false, rows: 12, "aria-label": "Program", value: localStorage.getItem(DRAFT) ?? "",
      placeholder: "Every line you run below the model is kept here. You can edit or delete lines, then run the program again.",
      oninput: () => { try { localStorage.setItem(DRAFT, ui.code.value); } catch { /* storage full: the draft is not kept */ } } }),
    command: h("input", { type: "text", id: "command", autocomplete: "off", spellcheck: false, autocapitalize: "off", "aria-label": "G-code command",
      placeholder: 'G-code, then Enter. For example G1 X100 Y100 F3000, or M98 P"part.gcode" to run a saved file' }),
    reply: h("p", { className: "muted", role: "status" }, "Lines run one after another, from where the program ends."),
    clamps: h("button", {}), door: h("button", {}), doorState: h("span", { className: "muted" }), pick: h("select", { "aria-label": "File from Files" }),
    result: h("div", {}), live: h("p", { className: "muted", role: "status" }), modes: h("div", { className: "segments" }),
    readout: h("div", { className: "readout" }), bar: h("input", { type: "range", "aria-label": "Rear clamp bar position" }), barState: h("span", { className: "muted" }), length: h("p", { className: "error", hidden: true }), config: h("div"),
    barNote: h("p", { className: "error", hidden: true }, "The sheet is deeper than this space. Move the bar back or use a shallower sheet."), calibration: h("form", {}),
  };
  const values = axes.map(() => h("span"));
  ui.readout.append(...axes.map((a, i) => h("div", { className: i < 3 ? "top" : "bottom" }, h("b", {}, a.letter), values[i])));

  const file = h("input", { type: "file", accept: ".gcode,.g,.nc,.gc", hidden: true, onchange: async () => {
    const chosen = file.files[0];
    file.value = "";
    if (!chosen) return;
    if (chosen.size > BIGGEST) return toast("The simulation takes files up to 5 MB");
    replace(await chosen.text(), chosen.name);
  } });
  const name = h("input", { type: "text", value: "sandbox.gcode", maxLength: 80, "aria-label": "File name" });
  const picked = () => app.files().find((f) => f.id === ui.pick.value);
  const openPicked = h("button", { onclick: async () => {
    const f = picked();
    if (!f) return;
    try { await replace(await read(f.name), f.name); } catch (e) { toast(e.message); }
  } }, "Open");
  const callPicked = h("button", { title: "Runs the file after the current program, with M98", onclick: () => {
    if (picked()) submit(`M98 P"${picked().name}"`);
  } }, "Run");
  function listFiles() {
    const files = app.files();
    const before = ui.pick.value;
    ui.pick.replaceChildren(...(files.length ? files.map((f) => h("option", { value: f.id }, f.name)) : [h("option", { value: "" }, app.online ? "Nothing saved yet" : "No files uploaded yet")]));
    if (files.some((f) => f.id === before)) ui.pick.value = before;
    ui.pick.disabled = openPicked.disabled = callPicked.disabled = !files.length;
  }
  const sandbox = h("div", {}, h("h2", {}, "Program"), ui.code,
    h("div", { className: "row" }, h("button", { className: "primary", onclick: start }, "Run from start"),
      h("button", { onclick: async () => {
        if (written().length && !await app.ask("Clear the program?", ["All its lines are removed and the model goes back to the start."], "Clear")) return;
        setProgram("");
        await start();
        reply("Program cleared");
      } }, "Clear"),
      h("button", { onclick: () => replace(EXAMPLES[0].text) }, "Example")),
    ui.result,
    h("h3", {}, "Saved files"),
    h("div", { className: "row save" }, ui.pick, openPicked, callPicked,
      app.online && h("button", { onclick: async () => {
        if (picked() && await app.ask(`Delete ${picked().name}?`, ["It is removed from this browser."], "Delete")) app.remove(picked());
      } }, "Delete")),
    h("div", { className: "row" }, h("button", { onclick: () => file.click() }, "Open from this computer"), file),
    h("h3", {}, "Keep this program"),
    h("div", { className: "row save" }, name, h("button", { onclick: async () => {
      const clean = name.value.trim() || "sandbox";
      if (!written().length) return toast("The program is empty");
      let whole;
      try { whole = await expand(ui.code.value, read); } catch (e) { return toast(e.message); }
      if (whole.problems.length) return toast(`Line ${whole.problems[0].line}: ${whole.problems[0].message}`);
      app.save(/\.(gcode|g|nc|gc)$/i.test(clean) ? clean : `${clean}.gcode`, whole.text.join("\n"));
    } }, app.online ? "Save" : "Save to Files"),
      app.online && h("button", { onclick: () => app.download(name.value.trim() || "program", ui.code.value) }, "Download")),
    h("p", { className: "note" }, app.online ? "Saved programs stay in this browser. Download one to keep it or pass it on." : "This only moves the model. To run a program on the machine, save it to Files, where it goes through the normal check. Files called with M98 are copied into the saved program."));
  const live = h("div", { hidden: true }, ui.live,
    h("p", { className: "note" }, "The sheet is formed from the moment you open this view."),
    h("button", { onclick: () => reform() }, "Flatten the sheet"));
  // --- homing scripts ----------------------------------------------------------
  const homing = h("details", { hidden: !scripts.length });
  function buildHoming() {
    let current = scripts[0];
    const pick = h("select", { "aria-label": "Homing script" }, scripts.map((s) =>
      h("option", { value: s.name }, `${s.name}: ${s.name === "homeall.g" ? "all axes" : s.name[4].toUpperCase()}`)));
    const text = h("textarea", { spellcheck: false, rows: 9, "aria-label": "Homing script text" });
    const state = h("p", { className: "muted", role: "status" });
    const edited = () => text.value !== current.text;
    const show = () => { state.textContent = edited() ? "Not saved yet" : current.changed ? `Changed ${here}` : "Default script"; };
    const open = (name) => { current = scripts.find((s) => s.name === name); pick.value = name; text.value = current.text; show(); };
    const send = async (value, said) => {
      if (!app.loggedIn()) return toast("Log in to change the homing scripts");
      try { scripts = await app.call("homing", { name: current.name, text: value }); } catch (e) { return toast(e.message); }
      open(current.name);
      if (run) { const at = time; try { use(await prepare(run.text)); } catch (e) { return toast(e.message); } play(false); seek(at); }
      toast(said);
    };
    text.oninput = show;
    pick.onchange = async () => {
      const next = pick.value;
      pick.value = current.name;
      if (!edited() || await app.ask("Leave without saving?", [`Your changes to ${current.name} are lost.`], "Leave")) open(next);
    };
    homing.replaceChildren(h("summary", {}, "Homing scripts"),
      h("p", { className: "note" }, "G28 and the Home button run homeall.g. G28 X runs homex.g, and so on, as on the Duet. G1 H1 moves an axis until its endstop, which the model takes to be the end of its travel."),
      pick, text, state,
      h("div", { className: "row" }, h("button", { className: "primary", onclick: () => send(text.value, `${current.name} saved ${here}`) }, "Save"),
        !app.online && h("button", { onclick: async () => {
          if (!app.loggedIn()) return toast("Log in to read the Duet's scripts");
          const { name } = current;
          let got;
          try { got = await app.get(`homing/duet/${name}`); } catch (e) { return toast(e.message); }
          if (name !== current.name) return;
          text.value = got.text;
          show();
          toast(`${name} read from the Duet. Save it to use it here.`);
        } }, "Read from the Duet"),
        h("button", { onclick: async () => {
          if (await app.ask(`Go back to the default ${current.name}?`, [`The version saved ${here} is removed.`], "Use default")) send(null, `${current.name} is the default again`);
        } }, "Use default")),
      h("p", { className: "note" }, app.online ? "On the real machine these files are on the Duet's SD card, in its sys folder." : "These scripts move the model only. The real machine homes with the scripts on the Duet, from the Control page."));
    open("homeall.g");
  }
  if (scripts.length) buildHoming();

  const transport = h("div", { className: "transport" }, ui.play, ui.slider, ui.clock, ui.line, ui.speeds);
  const console_ = h("form", { className: "command", onsubmit: (e) => { e.preventDefault(); submit(); } },
    h("div", { className: "line" }, ui.command, h("button", { className: "primary" }, "Send"),
      h("button", { type: "button", onclick: undo, title: "Removes the last line of the program" }, "Undo")), ui.reply);
  ui.command.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const lines = written();
    recall = Math.min(lines.length, Math.max(0, recall + (e.key === "ArrowUp" ? 1 : -1)));
    ui.command.value = recall ? lines[lines.length - recall] : "";
  });

  function setMode(next) {
    mode = next;
    sandbox.hidden = transport.hidden = console_.hidden = homeButton.hidden = mode !== "gcode";
    live.hidden = mode !== "live";
    paths.forEach((p) => (p.visible = mode === "gcode"));
    play(false);
    if (mode === "gcode" && run) seek(time);
    caughtUp = 0;
    reform();
    followLive();
    dirty = true;
  }
  const guide = createGuide(h, (text) => replace(text), (line) => { ui.command.value = line; ui.command.focus(); });
  const homeButton = h("button", { title: "Runs homeall.g in the model, and adds G28 to the program", onclick: () => submit("G28") }, "Home");
  const modeNames = { "Try G-code": "gcode", "Follow the machine": "live" };
  ui.modes.hidden = Boolean(app.online);   // there is no machine to follow
  app.segments(ui.modes, Object.keys(modeNames), "Try G-code", (v) => setMode(modeNames[v]));
  app.segments(ui.speeds, ["1×", "5×", "20×"], "1×", (v) => (speed = parseInt(v, 10)));

  function clampCount() {
    const there = clamps.filter((c) => c.root.visible);
    const open = there.filter((c) => c.open).length;
    ui.clamps.textContent = !open ? "Clamps: closed" : open === there.length ? "Clamps: open" : `Clamps: ${open} of ${there.length} open`;
    ui.clamps.setAttribute("aria-pressed", String(open > 0));
    ui.clamps.title = open ? "Close all clamps" : "Open all clamps";
    ui.doorState.textContent = setup.door ? "Open" : "Closed";
    ui.door.textContent = setup.door ? "Close" : "Open";
    ui.barState.textContent = `Fits a sheet up to ${setup.bar} mm deep`;
    ui.bar.value = setup.bar;
    ui.barNote.hidden = !setup.sheet || setup.size[1] <= setup.bar;
  }
  const allClamps = (open) => { clamps.forEach((c) => (c.open = open)); arrange(); };
  ui.clamps.onclick = () => allClamps(!clamps.some((c) => c.root.visible && c.open));
  ui.door.onclick = () => { setup.door = setup.door ? 0 : door.limits[1]; arrange(); };
  const [barLow, barHigh] = [Math.ceil(bar.limits[0]), Math.floor(bar.limits[1])];
  const barFor = (depth) => Math.min(barHigh, Math.max(barLow, Math.round(depth)));
  const moveBar = (v) => { setup.bar = barFor(v); arrange(); };
  setup.bar = Math.round(setup.bar);
  Object.assign(ui.bar, { min: barLow, max: barHigh, step: 1, oninput: () => moveBar(ui.bar.valueAsNumber) });
  const limitsOf = kin.sheet;
  const { width_mm: widths, depth_mm: depths, side_clamps_up_to_mm: clamped } = limitsOf.allowed;
  const settings = h("details", { open: true });
  const keepSheet = () => { if (!app.online) keepSetup(); };   // the online page keeps tools only
  const buildSettings = () => settings.replaceChildren(...[h("summary", {}, "Sheet, clamp bar and tools"),
    h("p", { className: "note" }, "Click a clamp in the model to open or close only that one."),
    tick("Sheet mounted", setup.sheet, (v) => (setup.sheet = v)),
    bounded("Sheet thickness (mm)", setup.thickness, limitsOf.thickness_mm.min, limitsOf.thickness_mm.max, 0.1, (v) => { setup.thickness = v; keepSheet(); }),
    bounded("Sheet width (mm)", setup.size[0], ...widths, 1, (v) => { setup.size[0] = v; keepSheet(); }),
    bounded("Sheet depth (mm)", setup.size[1], ...depths, 1, (v) => { setup.size[1] = v; setup.bar = barFor(v); keepSheet(); }),
    h("p", { className: "note" }, `Wider than ${clamped} mm, the left and right clamps come off and the sheet is centred. The rear clamp bar slides to the depth you enter.`),
    h("div", { className: "bar" },
      h("div", {}, h("strong", {}, "Rear clamp bar"), ui.barState),
      h("div", { className: "line" }, h("span", { className: "muted" }, "Front"), ui.bar, h("span", { className: "muted" }, "Back")),
      h("button", { onclick: () => moveBar(setup.size[1]) }, "Fit to sheet"), ui.barNote),
    ...tools.flatMap((t) => {
      const select = h("select", {}, t.variants.map((v, i) => h("option", { value: i, selected: i === t.chosen }, `${v.tip_radius_mm} mm`)));
      select.onchange = () => { t.chosen = Number(select.value); arrange(); keepSetup(); };
      const [low, high] = kin.tools.offset.limits;
      const label = t.side === "top" ? "Top tool" : "Bottom tool";
      return [h("label", { className: "slide" }, h("span", {}, `${label} tip radius`), select),
        bounded(`${label} sticks out (mm)`, normalOut + t.out, normalOut + low, normalOut + high, 0.1, (v) => { t.out = Math.round((v - normalOut) * 1000) / 1000; keepSetup(); refresh(); })];
    }),
    h("p", { className: "note" }, `Measure from the end face of the holder to the tip. ${normalOut} mm is all the way in. Past 120 mm less than 25 mm of the rod is held.`), ui.length,
    kin.look && tick("Detailed look (turn off on slow devices)", setup.detailed, (v) => {
      setup.detailed = v;
      try { localStorage.setItem(LOOK, v ? "detailed" : "simple"); } catch { /* not kept */ }
      if (v) showLook();
    }),
    tick("Whole tool path while forming", setup.path, (v) => (setup.path = v)),
    tick("See through the frame", false, (v) => (setup.solid = !v)),
    h("div", { className: "row small" }, h("span", {}, "Electrical box door"), ui.doorState, ui.door)].filter(Boolean));
  buildSettings();

  /** Work the program out again after limits, offsets or tools changed. */
  async function refresh() {
    if (run) {
      const at = time;
      try { use(await prepare(run.text)); } catch (e) { return toast(e.message); }
      play(false);
      seek(at);
    } else { pose = park(); place(); }
    showSource();
  }
  /** The sheet and tools are one setup, shared with the page before a print. */
  let known = "";
  const sameSetup = (b) => JSON.stringify([b.sheet, b.tools]);
  async function readSetup() {
    if (app.online) return;
    try {
      const basis = await app.get("basis");
      if (sameSetup(basis) === known) return;
      known = sameSetup(basis);
      calibration = basis.calibration;
      useSetup(basis);
      buildSettings();
      arrange();
      refresh();
    } catch (e) { toast(e.message); }
  }
  async function keepSetup() {
    if (!app.loggedIn()) return toast("Used on this page only. Log in to keep the setup on this Pi");
    const next = Object.fromEntries(tools.map((t) => [t.side, { stickout: normalOut + t.out, tip_radius: t.variants[t.chosen].tip_radius_mm }]));
    try {
      if (app.online) { calibration = await app.call("calibration", { ...calibration, tools: next }); return; }
      const basis = await app.call("setup", { sheet: { width: setup.size[0], depth: setup.size[1], thickness: setup.thickness }, tools: next });
      known = sameSetup(basis);
      calibration = basis.calibration;
    } catch (e) { toast(e.message); }
  }

  // --- limits and offsets from the Duet ----------------------------------------
  const sources = h("div", { className: "segments" });
  const sourceNote = h("p", { className: "note" });
  const sourceTable = h("table", {});
  function showSource() {
    const [z, w] = [2, 5].map((i) => zeros()[i] + shift(axes[i]));
    const wrong = [[tools[0], z - tools[0].out], [tools[1], w + tools[1].out]].filter(([, d]) => source !== "CAD" && duet && Math.abs(d) > 0.05);
    ui.length.hidden = !wrong.length;
    ui.length.textContent = wrong.map(([t, d]) => `The ${t.side} tip is ${Math.abs(d).toFixed(1)} mm ${d > 0 ? "higher" : "lower"} than the program says, because the offset on the Duet does not match how far the tool sticks out.`).join(" ");
    if (app.online) return;
    app.segments(sources, ["Duet", "config.g", "CAD"], source, (v) => { source = v; arrange(); refresh(); });
    const name = duet?.demo ? "simulated Duet" : "Duet";
    sourceNote.textContent = source === "CAD" ? "Travel from the CAD, full speed at once, and zero as if it was set with the tools fitted now."
      : !duet ? "No Duet has been connected yet, so the CAD values are used."
        : `${source === "Duet" ? `What is active on the ${name} now` : `What the ${name}'s config.g sets at its next restart. Offsets are the active ones`}. Last changed ${new Date(duet.time * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}. Changes show here by themselves.`;
    const different = Object.entries(duet?.config?.axes ?? {}).flatMap(([letter, set]) => Object.entries(set)
      .filter(([k, v]) => duet.axes[letter]?.[k] !== undefined && Math.abs(duet.axes[letter][k] - v) > 0.005)
      .map(([k, v]) => `${letter} ${FIELD[k]} ${+v.toFixed(3)} (now ${+duet.axes[letter][k].toFixed(3)})`));
    ui.config.replaceChildren(...[
      different.length && `config.g differs from what the Duet uses now: ${different.join(", ")}. The Duet reads config.g when it restarts. Choose config.g above to try it first.`,
      duet?.config?.unsure.length && `Not worked out from config.g, because it is conditional or calculated: ${duet.config.unsure.join(", ")}.`,
    ].filter(Boolean).map((t) => h("p", { className: "small" }, t)));
    sourceTable.replaceChildren(h("tr", {}, ["Axis", "From", "To", "Offset", "Speed", "Accel."].map((t) => h("th", {}, t))),
      ...axes.map((a, i) => h("tr", {}, [h("b", {}, a.letter), ...travel(a), zeros()[i], duetAxis(a.letter)?.speed ?? "–", duetAxis(a.letter)?.acceleration ?? "–"]
        .map((x) => h("td", {}, typeof x === "number" ? String(+x.toFixed(3)) : x)))));
  }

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
      h("p", { className: "note" }, "How this machine differs from the CAD, in mm. Leave a box empty to use the value above, or the CAD value shown in grey. These values are kept " + (app.online ? "in this browser." : "on this Pi through updates. They change this model only, not the limits used for jogging and the file check.")),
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
          tools: calibration.tools ?? {},
          station: Object.fromEntries(place3.map(([k, input]) => [k, value(input)])),
        });
      } catch (err) { return toast(err.message); }
      buildCalibration();
      if (!run) pose = park();
      arrange();
      if (run) { await start(); play(false); }
      showSource();
      toast(`Calibration saved ${here}`);
    };
  }
  buildCalibration();
  showSource();

  // --- cut, cube -------------------------------------------------------
  const origin = kin.machine_frame.origin_in_cad_mm;
  const whole = new THREE.Box3().setFromObject(model);
  const cutAt = [0, 1, 2].map((i) => Math.round(origin[i] + (i < 2 ? 150 : 5)));   // through the middle of the forming area
  const cutSlider = h("input", { type: "range", step: 1, "aria-label": "Where the model is cut", oninput: () => {
    cutAt[section.axis] = section.at = cutSlider.valueAsNumber + origin[section.axis];
    showCut();
  } });
  const cutValue = h("span", {});
  const cutRow = h("div", { className: "cut", hidden: true }, cutSlider, cutValue,
    h("button", { onclick: () => { section.high = !section.high; showCut(); } }, "Other side"));
  function showCut() {
    cutValue.textContent = `${"XYZ"[section.axis]} ${Math.round(section.at - origin[section.axis])} mm`;
    section.place();
    dirty = true;
  }
  const cuts = h("div", { className: "segments" });
  const cutNames = { Off: -1, Side: 0, Front: 1, Top: 2 };
  app.segments(cuts, Object.keys(cutNames), "Off", (v) => {
    section.axis = cutNames[v];
    cutRow.hidden = section.axis < 0;
    if (section.axis >= 0) {
      const i = section.axis;
      section.at = cutAt[i];
      section.high = camera.position.getComponent(i) > section.at;   // take away the half nearest to the viewer
      Object.assign(cutSlider, { min: Math.floor(whole.min.getComponent(i) - origin[i]), max: Math.ceil(whole.max.getComponent(i) - origin[i]), value: section.at - origin[i] });
      showCut();
    }
    cut();
  });

  const cutMenu = h("details", { className: "menu" }, h("summary", {}, "Cut open"), h("div", {}, cuts, cutRow));
  const cube = createCube(h, camera, look);
  ui.view.append(renderer.domElement, ui.touching,
    h("div", { className: "tools" }, homeButton, h("button", { onclick: fit, title: "Bring the whole machine into view" }, "Fit"),
      h("button", { onclick: lookAtSheet, title: "Look at the sheet from close by" }, "Sheet"), cutMenu),
    h("div", { className: "views" }, cube.element, h("button", { onclick: () => look("Angle") }, "Angle"), ui.clamps));
  root.replaceChildren(h("div", { className: "simulation" },
    h("div", { className: "stage" }, ui.view, console_, transport, ui.readout),
    h("div", { className: "panel" },
      h("div", { className: "card" }, ui.modes, sandbox, live),
      h("div", { className: "card" }, settings),
      h("div", { className: "card" }, guide),
      h("div", { className: "card" }, homing),
      !app.online && h("div", { className: "card" }, h("details", {}, h("summary", {}, "Limits, offsets and calibration"), h("h3", {}, "Travel and zero from"), h("div", { className: "row" }, sources), sourceNote, sourceTable, h("p", { className: "note" }, "From, to and offset in mm, speed in mm/min, acceleration in mm/s²."), ui.config, h("h3", {}, "Measured on this machine"), ui.calibration)))));

  // A click, as opposed to a drag, on a clamp opens or closes it.
  let down = null;
  renderer.domElement.addEventListener("pointerdown", (e) => (down = [e.clientX, e.clientY]));
  renderer.domElement.addEventListener("pointerup", (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return;
    let object = pointed(e);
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
      // The way from an earlier pose to the machine's is not a real movement.
      caughtUp += dt;
      if (caughtUp > 1.5 && !unknown.length) metal.press(tipsOf(pose)); else metal.lift();
    }
    if (setup.sheet && metal.step(mode === "gcode" ? time : null, Math.min(40, Math.max(8, dt * 400)))) dirty = true;
    if (!dirty) return;   // nothing moved: no drawing, so an open tab stays cool
    dirty = false;
    mark();
    trail();
    const origins = zeros();
    values.forEach((v, i) => (v.textContent = unknown.includes(LETTERS[i]) ? "–" : (Math.round((pose[i] - (mode === "gcode" ? origins[i] : 0)) * 100) / 100 || 0).toFixed(2)));
    scene.updateMatrixWorld();
    camera.updateMatrixWorld();
    section.outline(drawn(), camera.position.distanceTo(orbit.target));
    renderer.render(scene, camera);
    cube.turn();
  }

  let looking = null;
  /** Loads in the background: the boxes are shown until it is ready. */
  function showLook() {
    (looking ??= loadLook()).then(arrange, (e) => { console.error(e); toast("The detailed model could not be loaded, so simple shapes are shown and tested"); });
  }

  look("Angle");
  listFiles();
  arrange();
  seek(0);
  showLook();

  return {
    live(state) {
      liveState = state;
      const before = JSON.stringify([duet?.axes, duet?.config]);
      if (state?.duet) duet = state.duet;
      if (duet && JSON.stringify([duet.axes, duet.config]) !== before) { if (source !== "CAD") { arrange(); refresh(); } else showSource(); }
      followLive();
    },
    files: listFiles, checkFile, showFile,
    show(on) {
      if (on && !visible) { visible = true; readSetup(); dirty = true; requestAnimationFrame((t) => { last = t; frame(t); }); }
      if (!on) { visible = false; play(false); }
    },
    // For tests and the browser console.
    inspect: () => ({ metal, pose, run, tracker, time, boxes, pairs: allPairs, touching: ui.touching.textContent, calibration, tools, axes, indexAt }),
  };
}
