/** Collision test on the real shapes. Every closed solid of the detailed model
 *  gets a tree of boxes around its triangles; two solids collide when triangles
 *  of one cut triangles of the other. The axes only slide, so the trees never
 *  turn and stay valid while the machine moves. No browser features used here.
 *
 *  Positions are rounded to GRID before testing, which lets answers be reused. */
import { shiftOf } from "./collide.js";

export const GRID = 0.5;     // mm
const REST = 25;             // mm: pairs with more free space than this are looked at together, now and then
const GRAZE = 0.3;           // overlaps that a shift this small undoes do not count
const LEAF = 4;              // triangles per box at the bottom of a tree

/** Splits triangles into closed solids: those sharing corners belong together.
 *  Gives an array of Float32Array, nine numbers for each triangle. */
export function solidsOf(position, index) {
  const count = index ? index.length : position.length / 3;
  const ids = new Map();
  const corner = new Int32Array(count);
  const parent = [];
  const root = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  for (let i = 0; i < count; i++) {
    const v = (index ? index[i] : i) * 3;
    const key = `${Math.round(position[v] * 500)},${Math.round(position[v + 1] * 500)},${Math.round(position[v + 2] * 500)}`;
    let id = ids.get(key);
    if (id === undefined) { ids.set(key, id = parent.length); parent.push(id); }
    corner[i] = id;
  }
  for (let i = 0; i < count; i += 3) {
    const a = root(corner[i]);
    parent[root(corner[i + 1])] = a;
    parent[root(corner[i + 2])] = a;
  }
  const lists = new Map();
  for (let i = 0; i < count; i += 3) {
    const r = root(corner[i]);
    if (!lists.has(r)) lists.set(r, []);
    lists.get(r).push(i);
  }
  return [...lists.values()].map((list) => {
    const out = new Float32Array(list.length * 9);
    list.forEach((i, n) => {
      for (let k = 0; k < 3; k++) {
        const v = (index ? index[i + k] : i + k) * 3;
        out[n * 9 + k * 3] = position[v]; out[n * 9 + k * 3 + 1] = position[v + 1]; out[n * 9 + k * 3 + 2] = position[v + 2];
      }
    });
    return out;
  });
}

/** The twelve triangles of a box [x0, y0, z0, x1, y1, z1]. */
export function boxTriangles(b) {
  const p = (i) => [b[i & 1 ? 3 : 0], b[i & 2 ? 4 : 1], b[i & 4 ? 5 : 2]];
  return Float32Array.from([[0, 1, 3], [0, 3, 2], [4, 7, 5], [4, 6, 7], [0, 5, 1], [0, 4, 5], [2, 3, 7], [2, 7, 6], [0, 2, 6], [0, 6, 4], [1, 7, 3], [1, 5, 7]]
    .flatMap((t) => t.flatMap(p)));
}

/** A tree of boxes. boxes: six numbers a node. kids: two a node, either both
 *  children, or for a leaf -(first triangle) - 1 and the number of triangles. */
export function treeOf(source) {
  const n = source.length / 9;
  const order = Uint32Array.from({ length: n }, (_, i) => i);
  const middle = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) middle[i * 3 + k] = source[i * 9 + k] + source[i * 9 + 3 + k] + source[i * 9 + 6 + k];
  const boxes = [];
  const kids = [];
  const build = (from, to) => {
    const at = kids.length / 2;
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const low = [Infinity, Infinity, Infinity];
    const high = [-Infinity, -Infinity, -Infinity];
    for (let i = from; i < to; i++) {
      const t = order[i];
      for (let k = 0; k < 3; k++) {
        const [a, b, c] = [source[t * 9 + k], source[t * 9 + 3 + k], source[t * 9 + 6 + k]];
        box[k] = Math.min(box[k], a, b, c);
        box[k + 3] = Math.max(box[k + 3], a, b, c);
        low[k] = Math.min(low[k], middle[t * 3 + k]);
        high[k] = Math.max(high[k], middle[t * 3 + k]);
      }
    }
    boxes.push(...box);
    kids.push(-from - 1, to - from);
    if (to - from <= LEAF) return at;
    const size = [0, 1, 2].map((k) => high[k] - low[k]);
    const axis = size.indexOf(Math.max(...size));
    const cut = (low[axis] + high[axis]) / 2;
    let half = from;
    for (let i = from; i < to; i++) {
      if (middle[order[i] * 3 + axis] < cut) { const t = order[i]; order[i] = order[half]; order[half++] = t; }
    }
    if (half === from || half === to) half = (from + to) >> 1;
    const a = build(from, half);
    kids[at * 2] = a;
    kids[at * 2 + 1] = build(half, to);
    return at;
  };
  build(0, n);
  const triangles = new Float32Array(source.length);
  for (let i = 0; i < n; i++) triangles.set(source.subarray(order[i] * 9, order[i] * 9 + 9), i * 9);
  return { triangles, boxes: Float32Array.from(boxes), kids: Int32Array.from(kids) };
}

/** Do two triangles cut each other? The second is moved by (x, y, z).
 *  Separating axes: both normals and the nine products of their edges. */
function cuts(p, a, q, b, x, y, z) {
  const ax = p[a], ay = p[a + 1], az = p[a + 2];
  // everything relative to the first corner, which keeps the numbers small
  const e0x = p[a + 3] - ax, e0y = p[a + 4] - ay, e0z = p[a + 5] - az;
  const e1x = p[a + 6] - ax, e1y = p[a + 7] - ay, e1z = p[a + 8] - az;
  const b0x = q[b] + x - ax, b0y = q[b + 1] + y - ay, b0z = q[b + 2] + z - az;
  const b1x = q[b + 3] + x - ax, b1y = q[b + 4] + y - ay, b1z = q[b + 5] + z - az;
  const b2x = q[b + 6] + x - ax, b2y = q[b + 7] + y - ay, b2z = q[b + 8] + z - az;
  const apart = (nx, ny, nz) => {
    const a1 = e0x * nx + e0y * ny + e0z * nz, a2 = e1x * nx + e1y * ny + e1z * nz;
    const c0 = b0x * nx + b0y * ny + b0z * nz, c1 = b1x * nx + b1y * ny + b1z * nz, c2 = b2x * nx + b2y * ny + b2z * nz;
    return Math.min(0, a1, a2) > Math.max(c0, c1, c2) || Math.max(0, a1, a2) < Math.min(c0, c1, c2);
  };
  if (apart(e0y * e1z - e0z * e1y, e0z * e1x - e0x * e1z, e0x * e1y - e0y * e1x)) return false;
  const f0x = b1x - b0x, f0y = b1y - b0y, f0z = b1z - b0z;
  const f1x = b2x - b0x, f1y = b2y - b0y, f1z = b2z - b0z;
  if (apart(f0y * f1z - f0z * f1y, f0z * f1x - f0x * f1z, f0x * f1y - f0y * f1x)) return false;
  const e2x = e1x - e0x, e2y = e1y - e0y, e2z = e1z - e0z;
  const f2x = f1x - f0x, f2y = f1y - f0y, f2z = f1z - f0z;
  const cross = (ex, ey, ez, fx, fy, fz) => apart(ey * fz - ez * fy, ez * fx - ex * fz, ex * fy - ey * fx);
  return !(cross(e0x, e0y, e0z, f0x, f0y, f0z) || cross(e0x, e0y, e0z, f1x, f1y, f1z) || cross(e0x, e0y, e0z, f2x, f2y, f2z)
    || cross(e1x, e1y, e1z, f0x, f0y, f0z) || cross(e1x, e1y, e1z, f1x, f1y, f1z) || cross(e1x, e1y, e1z, f2x, f2y, f2z)
    || cross(e2x, e2y, e2z, f0x, f0y, f0z) || cross(e2x, e2y, e2z, f1x, f1y, f1z) || cross(e2x, e2y, e2z, f2x, f2y, f2z));
}

const stack = new Int32Array(4096);
let touch = [0, 0, 0];   // the middle of the triangle of `a` that was cut last
/** -1 when b, moved by (x, y, z), cuts a. Otherwise a distance that is surely
 *  free between them, measured along the widest axis (0 when it is not known). */
function distance(a, b, x, y, z) {
  const p = a.boxes, q = b.boxes;
  let free = Infinity;
  let n = 0;
  stack[n++] = 0; stack[n++] = 0;
  while (n) {
    const j = stack[--n], i = stack[--n];
    const u = i * 6, v = j * 6;
    const gap = Math.max(p[u] - q[v + 3] - x, q[v] + x - p[u + 3], p[u + 1] - q[v + 4] - y, q[v + 1] + y - p[u + 4],
      p[u + 2] - q[v + 5] - z, q[v + 2] + z - p[u + 5]);
    if (gap >= free) continue;
    const ka = a.kids[i * 2], kb = b.kids[j * 2];
    if (ka < 0 && kb < 0) {
      if (gap > 0) { free = gap; continue; }
      free = 0;   // keep looking: only a real cut matters now
      for (let s = -ka - 1, m = s + a.kids[i * 2 + 1]; s < m; s++) {
        for (let t = -kb - 1, o = t + b.kids[j * 2 + 1]; t < o; t++) {
          if (cuts(a.triangles, s * 9, b.triangles, t * 9, x, y, z)) {
            const p9 = a.triangles.subarray(s * 9, s * 9 + 9);
            touch = [0, 1, 2].map((c) => (p9[c] + p9[c + 3] + p9[c + 6]) / 3);
            return -1;
          }
        }
      }
      continue;
    }
    // Open the larger box, so that both shrink together.
    const sizeA = ka < 0 ? -1 : p[u + 3] - p[u] + p[u + 4] - p[u + 1] + p[u + 5] - p[u + 2];
    const sizeB = kb < 0 ? -1 : q[v + 3] - q[v] + q[v + 4] - q[v + 1] + q[v + 5] - q[v + 2];
    if (sizeA >= sizeB) { stack[n++] = ka; stack[n++] = j; stack[n++] = a.kids[i * 2 + 1]; stack[n++] = j; }
    else { stack[n++] = i; stack[n++] = kb; stack[n++] = i; stack[n++] = b.kids[j * 2 + 1]; }
  }
  return free;
}

const NUDGES = [0, 1, 2].flatMap((k) => [-GRAZE, GRAZE].map((v) => [0, 1, 2].map((i) => (i === k ? v : 0))));

const GROUPS = ["fixed", "top_y", "top_x", "top_z", "top_tool", "bottom_v", "bottom_u", "bottom_w", "bottom_tool"];
const STAGES = new Set(["top_x|top_y", "top_x|top_z", "bottom_u|bottom_v", "bottom_u|bottom_w"]);
const SENSOR = 45;   // mm, the largest a part of a bought linear stage may be to be let through

/** How far each group has moved, three numbers a group, from the axis offsets. */
export function shifts(offset) {
  return Float64Array.from(GROUPS.flatMap((g) => shiftOf(g, offset)));
}

/** As `distance`, for two solids; answers are remembered for each position. */
function gap(a, b, s) {
  const [u, v] = [a.moves * 3, b.moves * 3];
  const i = Math.round((s[v] + b.at[0] - s[u] - a.at[0]) / GRID);
  const j = Math.round((s[v + 1] + b.at[1] - s[u + 1] - a.at[1]) / GRID);
  const k = Math.round((s[v + 2] + b.at[2] - s[u + 2] - a.at[2]) / GRID);
  const [x, y, z] = [i * GRID, j * GRID, k * GRID];
  const p = a.tree.boxes, q = b.tree.boxes;
  const free = Math.max(p[0] - q[3] - x, q[0] + x - p[3], p[1] - q[4] - y, q[1] + y - p[4], p[2] - q[5] - z, q[2] + z - p[5]);
  if (free > 5) return free;   // far apart: not worth remembering
  const memory = (a.tree.known ??= new Map());
  let mine = memory.get(b.tree);
  if (!mine) memory.set(b.tree, mine = new Map());
  const key = ((i + 8192) * 16384 + j + 8192) * 16384 + k + 8192;
  let result = mine.get(key);
  if (result !== undefined) return result;
  result = distance(a.tree, b.tree, x, y, z);
  if (result < 0 && NUDGES.some(([l, m, n]) => distance(a.tree, b.tree, x + l, y + m, z + n) >= 0)) result = 0;
  if (mine.size > 100000) mine.clear();
  mine.set(key, result);
  return result;
}

/** Where two solids that collide touch, as it is when every offset is zero. */
export function contact([a, b], s) {
  const [u, v] = [a.moves * 3, b.moves * 3];
  const d = [0, 1, 2].map((k) => Math.round((s[v + k] + b.at[k] - s[u + k] - a.at[k]) / GRID) * GRID);
  if (distance(a.tree, b.tree, ...d) >= 0) return null;
  return [touch.map((c, k) => c + a.at[k]), touch.map((c, k) => c - d[k] + b.at[k])];
}

/** A solid is { group, tree, at: [x, y, z] }; `at` slides the whole tree, as it
 *  is when every axis offset is zero. Gives every pair that can move against each
 *  other. `travel` is a few sets of offsets over the travel: parts of one gantry
 *  that touch at all of them are fixed to each other or slide, so they are left
 *  out. So are the limit sensors inside a linear stage, which the CAD draws
 *  overlapping with the tab that trips them. */
export function solidPairs(solids, travel) {
  for (const s of solids) s.moves = Math.max(0, GROUPS.indexOf(s.group));
  const all = travel.map(shifts);
  const small = (s) => Math.max(...[0, 1, 2].map((k) => s.tree.boxes[k + 3] - s.tree.boxes[k])) < SENSOR;
  const found = [];
  for (const a of solids) {
    if (!a.moves) continue;
    for (const b of solids) {
      if (a.moves === b.moves || (b.moves && a.moves > b.moves)) continue;
      if (b.moves && (a.moves < 5) === (b.moves < 5)) {
        if (STAGES.has([a.group, b.group].sort().join("|")) && (small(a) || small(b))) continue;
        if (all.length && all.every((s) => gap(a, b, s) < 0)) continue;
      }
      found.push([a, b]);
    }
  }
  return found;
}

/** Follows a list of pairs along a path. A pair with free space between its
 *  parts is left alone until something has moved that far, so most positions
 *  cost next to nothing. `once`: only the first place where a pair collides
 *  matters, so it is not looked at again. */
export function createTracker(list, once = false) {
  const n = list.length;
  const wait = new Float64Array(n);                    // how far the pair may move before it needs a look
  const moved = new Float64Array(GROUPS.length);       // how far each group has moved so far
  const [ga, gb] = [0, 1].map((k) => Uint8Array.from(list, (p) => p[k].moves));
  const hits = new Set();
  let last = null;
  let active = null;   // the pairs with less than REST to go; the others are looked at when that much may be used up
  let spent = 0;
  const all = Uint32Array.from({ length: n }, (_, i) => i);
  return {
    hits, list,
    /** Go to a position; `hits` then holds the pairs that collide there.
     *  `began(pair)` is called for each new one. */
    go(s, began) {
      let most = 0;
      if (last) for (let g = 1; g < moved.length; g++) {
        const step = Math.max(Math.abs(s[g * 3] - last[g * 3]), Math.abs(s[g * 3 + 1] - last[g * 3 + 1]), Math.abs(s[g * 3 + 2] - last[g * 3 + 2]));
        moved[g] += step;
        if (step > most) most = step;
      }
      last = s;
      spent += 2 * most;   // both parts of a pair can move
      const every = !active || spent >= REST;
      for (const i of every ? all : active) {
        const now = moved[ga[i]] + moved[gb[i]];
        if (now < wait[i] - 1e-6) continue;
        const [a, b] = list[i];
        const free = gap(a, b, s);
        if (free < 0) {
          if (!hits.has(list[i])) { hits.add(list[i]); began?.(list[i]); }
          wait[i] = once ? Infinity : now;   // looked at again wherever it goes next
        } else {
          hits.delete(list[i]);
          wait[i] = now + Math.max(free - GRID, 0);
        }
      }
      if (every) {
        active = all.filter((i) => wait[i] - moved[ga[i]] - moved[gb[i]] < REST);
        spent = 0;
      }
    },
    /** The part of a move, 0 to 1, that is free of any need to look. `rate` is
     *  how far each group goes in the whole move. */
    free(rate) {
      const most = 2 * Math.max(...rate);
      let part = most ? Math.min(1, (REST - spent) / most) : 1;
      for (const i of active) {
        const speed = rate[ga[i]] + rate[gb[i]];
        if (speed) part = Math.min(part, (wait[i] - moved[ga[i]] - moved[gb[i]]) / speed);
      }
      return part;
    },
  };
}

/** Walks a run and records where pairs start to collide, as collide.js does.
 *  Yields progress from 0 to 1 so that the page stays responsive. */
export function* walk(run, toOffset, list, found) {
  const low = Array(6).fill(Infinity);
  const high = Array(6).fill(-Infinity);
  for (let i = 0; i < run.points.length; i++) {
    low[i % 6] = Math.min(low[i % 6], run.points[i]);
    high[i % 6] = Math.max(high[i % 6], run.points[i]);
  }
  yield* follow(run, toOffset, createTracker(within(list, shifts(toOffset(low)), shifts(toOffset(high)))), found);
}

/** The pairs that can meet at all while every group stays between two positions. */
function within(list, l, m) {
  return list.filter(([a, b]) => [0, 1, 2].every((k) => {
    const [p, q, u, v] = [a.tree.boxes, b.tree.boxes, a.moves * 3 + k, b.moves * 3 + k];
    return p[k] + a.at[k] + l[u] <= q[k + 3] + b.at[k] + m[v] + 1 && q[k] + b.at[k] + l[v] <= p[k + 3] + a.at[k] + m[u] + 1;
  }));
}

function* follow(run, toOffset, tracker, found) {
  const at = (i) => shifts(toOffset([...run.points.subarray(i * 6, i * 6 + 6)]));
  const total = run.times.length;
  let from = at(0);
  let time = 0;
  let line = run.lines[0];
  const began = (s) => (pair) => {
    const known = found.get(pair);
    if (known) known.count++;
    else found.set(pair, { a: pair[0], b: pair[1], where: contact(pair, s), line, time, count: 1 });
  };
  tracker.go(from, began(from));
  let looks = 0;
  for (let i = 1; i < total; i++) {
    const to = at(i);
    line = run.lines[i];
    const rate = GROUPS.map((_, g) => Math.max(...[0, 1, 2].map((k) => Math.abs(to[g * 3 + k] - from[g * 3 + k]))));
    const length = Math.max(...rate);
    let done = 0;
    while (length && done < 1) {
      done = Math.min(1, done + Math.max(tracker.free(rate), GRID / length));
      const here = from.map((v, k) => v + (to[k] - v) * done);
      time = run.times[i - 1] + (run.times[i] - run.times[i - 1]) * done;
      tracker.go(here, began(here));
      if (++looks % 16 === 0) yield (i - 1 + done) / total;
    }
    from = to;
    if (i % 64 === 0) yield i / total;
  }
}

/** Follows positions that arrive in parts, for files of any length. `hits` maps
 *  each pair that collides to the first place.
 *  The two tools work closer together than GRID, so they are tested without
 *  rounding: `tips` gives the ball at the end of each, {x, y, z, r}, as an offset
 *  from the pose. All positions have to be between the poses `low` and `high`.
 *  `gap` is the smallest space there was between those balls. */
export function createWalker(everything, toOffset, tips, [low, high]) {
  const all = within(everything, shifts(toOffset(low)), shifts(toOffset(high)));
  const tools = (p) => p[0].group === "top_tool" && p[1].group === "bottom_tool";
  const facing = all.filter(tools);
  const tracker = createTracker(all.filter((p) => !tools(p)), true);
  const hits = new Map();
  const gap = { mm: Infinity, line: 0 };
  const add = [tips.top.x - tips.bottom.x, tips.top.y - tips.bottom.y, tips.top.z - tips.bottom.z];
  const radii = tips.top.r + tips.bottom.r;
  const between = (pose) => [0, 1, 2].map((k) => pose[k] - pose[k + 3] + add[k]);
  let last = null;   // { pose, moved, apart } where the previous part ended
  const hit = (pair, line, pose, where) => {
    if (!hits.has(pair)) hits.set(pair, { a: pair[0], b: pair[1], where, line, pose: pose() });
  };
  const visit = (s, line, pose) => tracker.go(s, (pair) => hit(pair, line, pose, contact(pair, s)));

  /** Balls first, along the whole move at once. The rods only need a look when the
   *  bottom tip is higher than the top one: otherwise a level plane parts them. */
  function face(from, to, line, at) {
    const way = to.map((v, k) => v - from[k]);
    const square = way.reduce((n, v) => n + v * v, 0);
    const part = square ? Math.min(1, Math.max(0, -from.reduce((n, v, k) => n + v * way[k], 0) / square)) : 0;
    const mm = Math.hypot(...from.map((v, k) => v + way[k] * part)) - radii;
    if (mm < gap.mm) { gap.mm = mm; gap.line = line; }
    if (mm < 0) return facing.forEach((p) => hit(p, line, () => at(part), null));
    if (Math.min(from[2], to[2]) >= radii || !facing.length) return;
    const steps = Math.max(1, Math.ceil(Math.sqrt(square) / GRID));
    for (let i = 0; i <= steps; i++) {
      const s = shifts(toOffset(at(i / steps)));
      for (const p of facing) {
        if (hits.has(p)) continue;
        const d = [0, 1, 2].map((k) => s[p[1].moves * 3 + k] + p[1].at[k] - s[p[0].moves * 3 + k] - p[0].at[k]);
        if (distance(p[0].tree, p[1].tree, ...d) < 0) hit(p, line, () => at(i / steps), null);
      }
    }
  }

  return {
    hits, gap,
    feed(points, lines) {
      for (let i = 0; i < lines.length; i++) {
        const pose = points.slice(i * 6, i * 6 + 6);
        if (pose.some((v, k) => v < low[k] - 0.01 || v > high[k] + 0.01)) throw new Error(`Line ${lines[i]} goes outside the range found by the file check`);
        const to = shifts(toOffset(pose));
        const apart = between(pose);
        const from = last?.moved;
        const start = last?.pose ?? pose;
        const at = (part) => start.map((v, k) => v + (pose[k] - v) * part);
        face(last?.apart ?? apart, apart, lines[i], at);
        if (!from) visit(to, lines[i], () => pose);
        else {
          const rate = GROUPS.map((_, g) => Math.max(Math.abs(to[g * 3] - from[g * 3]), Math.abs(to[g * 3 + 1] - from[g * 3 + 1]), Math.abs(to[g * 3 + 2] - from[g * 3 + 2])));
          const length = Math.max(...rate);
          let done = 0;
          while (length && done < 1) {
            done = Math.min(1, done + Math.max(tracker.free(rate), GRID / length));
            visit(done === 1 ? to : from.map((v, k) => v + (to[k] - v) * done), lines[i], () => at(done));
          }
        }
        last = { pose, moved: to, apart };
      }
    },
  };
}
