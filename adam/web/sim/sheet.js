/** The sheet as it is drawn, and which part of the program has formed it so far.
 *  form.js decides where the metal goes. Drawing only: the collision test does
 *  not use the formed shape. */
import * as THREE from "../vendor/three.js";
import { EDGE } from "./cad.js";
import { createForming } from "./form.js";
import { indexAt, poseAt } from "./gcode.js";

const FLAT = new THREE.Color(0xc9d3da);
const DEEP = new THREE.Color(0x4f8fbd);
const SNAPSHOTS = 40;   // kept, so that dragging the slider back is quick

export function createSheet(scene) {
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(),
    new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.3, roughness: 0.5, transparent: true, opacity: 0.55, depthWrite: false, side: THREE.DoubleSide }));
  const edges = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: EDGE }));
  edges.renderOrder = 2;
  mesh.add(edges);
  scene.add(mesh);
  let form = null;
  let made = "";
  let thick = 1;
  let columns = 0;
  let rows = 0;
  let changed = false;
  let run = null;
  let tips = null;     // pose to the ends of both tools
  let at = 0;          // how far the program has formed the sheet, in seconds
  let last = null;     // the tips there
  let kept = [];       // { at, last, form }, by time
  let apart = 1500;    // pushes between two of them

  /** `outer` and `inner`: [x0, y0, x1, y1] of the sheet and of the free part between
   *  the clamps, in machine mm. `origin`: machine zero in the model. */
  function build(outer, inner, thickness, origin) {
    const key = JSON.stringify([outer, inner, thickness]);
    mesh.position.set(...origin);
    if (key === made) return;
    made = key;
    thick = thickness;
    form = createForming([Math.max(outer[0], inner[0]), Math.max(outer[1], inner[1])], [Math.min(outer[2], inner[2]), Math.min(outer[3], inner[3])], thickness);
    const line = (from, n, step, a, b) => [...(a < from ? [a] : []), ...Array.from({ length: n }, (_, i) => from + i * step), ...(b > from + (n - 1) * step ? [b] : [])];
    const xs = line(form.low[0], form.nx, form.dx, outer[0], outer[2]);
    const ys = line(form.low[1], form.ny, form.dy, outer[1], outer[3]);
    [columns, rows] = [xs.length, ys.length];
    const skip = [xs[0] < form.low[0] ? 1 : 0, ys[0] < form.low[1] ? 1 : 0];
    mesh.userData.skip = skip;
    const n = columns * rows;
    const position = new Float32Array(n * 6);
    for (let i = 0; i < n * 2; i++) {
      position[i * 3] = xs[i % columns];
      position[i * 3 + 1] = ys[Math.floor((i % n) / columns)];
      position[i * 3 + 2] = i < n ? thickness : 0;
    }
    const faces = [];
    for (let j = 0; j < rows - 1; j++) {
      for (let i = 0; i < columns - 1; i++) {
        const [a, b, c, d] = [j * columns + i, j * columns + i + 1, (j + 1) * columns + i + 1, (j + 1) * columns + i];
        faces.push(a, b, c, a, c, d, n + a, n + c, n + b, n + a, n + d, n + c);
      }
    }
    const rim = (a, b) => faces.push(a, n + a, n + b, a, n + b, b);
    for (let i = 0; i < columns - 1; i++) { rim(i + 1, i); rim((rows - 1) * columns + i, (rows - 1) * columns + i + 1); }
    for (let j = 0; j < rows - 1; j++) { rim(j * columns, (j + 1) * columns); rim((j + 1) * columns + columns - 1, j * columns + columns - 1); }
    mesh.geometry.dispose();
    mesh.geometry = new THREE.BufferGeometry();
    for (const [name, array] of [["position", position], ["normal", new Float32Array(n * 6)], ["color", new Float32Array(n * 6)]]) {
      mesh.geometry.setAttribute(name, new THREE.BufferAttribute(array, 3).setUsage(THREE.DynamicDrawUsage));
    }
    mesh.geometry.setIndex(faces);
    mesh.geometry.boundingBox = new THREE.Box3(new THREE.Vector3(outer[0], outer[1], -200), new THREE.Vector3(outer[2], outer[3], 200));
    mesh.geometry.boundingSphere = mesh.geometry.boundingBox.getBoundingSphere(new THREE.Sphere());
    const [x0, y0, x1, y1] = outer;
    const corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    edges.geometry.dispose();
    edges.geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(new Float32Array(corners.flatMap((p, i) => {
      const q = corners[(i + 1) % 4];
      return [...p, 0, ...q, 0, ...p, thickness, ...q, thickness, ...p, 0, ...p, thickness];
    })), 3));
    restart();
  }

  function draw() {
    const { position, normal, color } = mesh.geometry.attributes;
    const [p, m, c] = [position.array, normal.array, color.array];
    const { nx, ny, dx, dy, z } = form;
    const [sx, sy] = mesh.userData.skip;
    const n = columns * rows;
    for (let k = 0; k < n; k++) {   // the flat border
      for (const v of [k, n + k]) { m[v * 3] = m[v * 3 + 1] = 0; m[v * 3 + 2] = v < n ? 1 : -1; c[v * 3] = FLAT.r; c[v * 3 + 1] = FLAT.g; c[v * 3 + 2] = FLAT.b; }
    }
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const f = j * nx + i;
        const k = (j + sy) * columns + i + sx;
        p[k * 3 + 2] = z[f] + thick;
        p[(n + k) * 3 + 2] = z[f];
        const a = (z[f - (i ? 1 : 0)] - z[f + (i < nx - 1 ? 1 : 0)]) / (2 * dx);
        const b = (z[f - (j ? nx : 0)] - z[f + (j < ny - 1 ? nx : 0)]) / (2 * dy);
        const l = 1 / Math.sqrt(a * a + b * b + 1);
        m[k * 3] = a * l; m[k * 3 + 1] = b * l; m[k * 3 + 2] = l;
        m[(n + k) * 3] = -a * l; m[(n + k) * 3 + 1] = -b * l; m[(n + k) * 3 + 2] = -l;
        const t = Math.min(1, Math.abs(z[f]) / 50) * 0.8;
        for (const v of [k * 3, (n + k) * 3]) {
          c[v] = FLAT.r + (DEEP.r - FLAT.r) * t; c[v + 1] = FLAT.g + (DEEP.g - FLAT.g) * t; c[v + 2] = FLAT.b + (DEEP.b - FLAT.b) * t;
        }
      }
    }
    position.needsUpdate = normal.needsUpdate = color.needsUpdate = true;
    // Clear while flat, so the tool below shows; solid once there is a shape to see
    const solid = form.touched;
    if (mesh.material.depthWrite !== solid) Object.assign(mesh.material, { transparent: !solid, opacity: solid ? 1 : 0.55, depthWrite: solid, needsUpdate: true });
  }

  function restart() {
    form.load(null);
    at = 0;
    last = null;
    kept = [];
    apart = 1500;
    changed = true;
  }

  function keep() {
    if (form.pushes - (kept.at(-1)?.form.pushes ?? 0) < apart) return;
    kept.push({ at, last, form: form.save() });
    if (kept.length > SNAPSHOTS) { kept = kept.filter((_, i) => i % 2); apart *= 2; }
  }

  /** Form up to `time`, for at most `most` ms. */
  function follow(time, most) {
    if (time < at) {
      while (kept.length && kept.at(-1).at > time) kept.pop();
      const from = kept.at(-1);
      form.load(from?.form);
      at = from?.at ?? 0;
      last = from?.last ?? null;
      changed = true;
    }
    last ??= tips(run.points.subarray(0, 6));
    if (time === at) return;
    const end = performance.now() + most;
    const before = form.pushes;
    let i = indexAt(run.times, at);
    while (at < time) {
      const next = i + 1 < run.times.length ? run.times[i + 1] : Infinity;
      const whole = next <= time;
      const to = tips(whole ? run.points.subarray(i * 6 + 6, i * 6 + 12) : poseAt(run, time).pose);
      form.move(last, to);
      last = to;
      at = whole ? next : time;
      i++;
      keep();
      if (performance.now() > end) break;
    }
    if (form.pushes !== before && !form.still) changed = true;
  }

  return {
    mesh, build,
    /** A program to form the sheet with. `reach`: from a pose to both tips. */
    use(next, reach) { run = next; tips = reach; restart(); },
    /** Without a program, as when following the machine. */
    clear() { run = null; restart(); },
    /** The tools went to these tips, away from any program. */
    press(to) {
      if (last) form.move(last, to);
      last = to;
      if (!form.still) changed = true;
    },
    lift() { last = null; },
    /** Call for each picture, with the time it may take in ms. True when the sheet
     *  looks different. */
    step(time, most) {
      const end = performance.now() + most;
      if (run && time !== null) follow(time, most);
      if (!form.still) {
        do form.settle(4); while (!form.still && performance.now() < end);
        changed = true;
      }
      if (!changed) return false;
      changed = false;
      draw();
      return true;
    },
    get busy() { return !form.still || Boolean(run && last === null); },
    get touched() { return form.touched; },
    get depth() { return form.depth(); },
    get at() { return at; },
  };
}
