/** Collision test on simple shapes: a box per part, and the true round outline
 *  of each tool. Everything is in CAD millimetres, Z up. No browser features.
 *
 *  A part is { name, group, box: [x0,y0,z0,x1,y1,z1] }, with the box as it is
 *  when every axis offset is zero. A tool is { side, x, y, rings: [[z, r]...] },
 *  likewise, with rings sorted by z. */

const TOUCH = 0.5;   // parts that only just touch do not count
const CHAIN = {      // which axes (by position in XYZUVW) carry each group
  top_y: [1], top_x: [0, 1], top_z: [0, 1, 2], top_tool: [0, 1, 2],
  bottom_v: [4], bottom_u: [3, 4], bottom_w: [3, 4, 5], bottom_tool: [3, 4, 5],
};

export function shiftOf(group, offset) {
  const s = [0, 0, 0];
  for (const i of CHAIN[group] ?? []) s[i % 3] += offset[i];
  return s;
}

/** Widest radius of a tool between two heights. */
export function widest(rings, low, high) {
  let r = 0;
  for (let i = 0; i < rings.length; i++) {
    const [z, radius] = rings[i];
    if (z >= low && z <= high) r = Math.max(r, radius);
    if (i && rings[i - 1][0] < z) {
      const [z0, r0] = rings[i - 1];
      for (const at of [low, high]) {
        if (at > z0 && at < z) r = Math.max(r, r0 + (radius - r0) * (at - z0) / (z - z0));
      }
    }
  }
  return r;
}

function boxesHit(a, s, b, t) {
  for (let i = 0; i < 3; i++) {
    if (a[i] + s[i] + TOUCH >= b[i + 3] + t[i] || b[i] + t[i] + TOUCH >= a[i + 3] + s[i]) return false;
  }
  return true;
}

function toolBoxHit(tool, s, box, t) {
  const low = Math.max(tool.rings[0][0] + s[2], box[2] + t[2]);
  const high = Math.min(tool.rings.at(-1)[0] + s[2], box[5] + t[2]);
  if (low + TOUCH >= high) return false;
  const [x, y] = [tool.x + s[0] - t[0], tool.y + s[1] - t[1]];
  const d = Math.hypot(Math.max(box[0] - x, 0, x - box[3]), Math.max(box[1] - y, 0, y - box[4]));
  return d + TOUCH < widest(tool.rings, low - s[2], high - s[2]);
}

function toolsHit(a, s, b, t) {
  const low = Math.max(a.rings[0][0] + s[2], b.rings[0][0] + t[2]);
  const high = Math.min(a.rings.at(-1)[0] + s[2], b.rings.at(-1)[0] + t[2]);
  if (low >= high - 0.01) return false;
  const d = Math.hypot(a.x + s[0] - b.x - t[0], a.y + s[1] - b.y - t[1]);
  const heights = [low, high, ...a.rings.map((r) => r[0] + s[2]), ...b.rings.map((r) => r[0] + t[2])];
  return heights.some((z) => z >= low && z <= high
    && widest(a.rings, z - s[2], z - s[2]) + widest(b.rings, z - t[2], z - t[2]) > d + 0.01);
}

/** Every pair that could touch at all. `travel` is a few sets of offsets, such as
 *  both ends of travel and the middle. Parts of one gantry that touch at all of
 *  them slide on or are fixed to each other, like a carriage on its rail, so
 *  they are left out. Any other contact within a gantry counts. */
export function pairs(parts, tools, travel = []) {
  const items = [...parts, ...tools.map((t) => ({ ...t, group: `${t.side}_tool`, name: `${t.side}_tool` }))];
  const found = [];
  for (const a of items) {
    if (!CHAIN[a.group]) continue;
    for (const b of items) {
      if (a === b || a.group === b.group) continue;
      if (CHAIN[b.group] && a.group > b.group) continue;   // both move: take each pair once
      const pair = a.rings || !b.rings ? [a, b] : [b, a];   // a tool goes first
      const together = a.group.split("_")[0] === b.group.split("_")[0];
      if (together && travel.length && travel.every((offset) => hit(pair, offset))) continue;
      found.push(pair);
    }
  }
  return found;
}

export function hit([a, b], offset) {
  const [s, t] = [shiftOf(a.group, offset), shiftOf(b.group, offset)];
  if (!a.rings) return boxesHit(a.box, s, b.box, t);
  return b.rings ? toolsHit(a, s, b, t) : toolBoxHit(a, s, b.box, t);
}

const extent = (item) => {
  if (item.box) return item.box;
  const r = Math.max(...item.rings.map((x) => x[1]));
  return [item.x - r, item.y - r, item.rings[0][0], item.x + r, item.y + r, item.rings.at(-1)[0]];
};

/** Drop pairs that stay apart whatever happens between two sets of offsets. */
export function reachable(list, low, high) {
  return list.filter(([a, b]) => {
    const [p, q] = [extent(a), extent(b)];
    const [s0, s1, t0, t1] = [shiftOf(a.group, low), shiftOf(a.group, high), shiftOf(b.group, low), shiftOf(b.group, high)];
    return [0, 1, 2].every((i) => p[i] + s0[i] < q[i + 3] + t1[i] && q[i] + t0[i] < p[i + 3] + s1[i]);
  });
}

/** Walks a run in steps of at most `step` mm. Yields progress from 0 to 1, so
 *  the caller can keep the page responsive. `found` collects the results. */
export function* sweep(run, toOffset, list, found, step = 2) {
  const n = run.times.length;
  const low = Array(6).fill(Infinity);
  const high = Array(6).fill(-Infinity);
  for (let i = 0; i < run.points.length; i++) {
    low[i % 6] = Math.min(low[i % 6], run.points[i]);
    high[i % 6] = Math.max(high[i % 6], run.points[i]);
  }
  const near = reachable(list, toOffset(low), toOffset(high));
  let before = new Set();
  let samples = 0;
  for (let i = 0; i < n; i++) {
    const to = run.points.subarray(i * 6, i * 6 + 6);
    const from = i ? run.points.subarray(i * 6 - 6, i * 6) : to;
    const steps = Math.max(1, Math.ceil(Math.max(...to.map((v, k) => Math.abs(v - from[k]))) / step));
    for (let k = 1; k <= steps; k++) {
      const offset = toOffset([...from].map((v, m) => v + (to[m] - v) * k / steps));
      const now = new Set();
      for (const pair of near) {
        if (!hit(pair, offset)) continue;
        const key = `${pair[0].name}|${pair[1].name}`;
        now.add(key);
        if (before.has(key)) continue;
        const known = found.get(key);
        if (known) known.count++;
        else {
          const t0 = i ? run.times[i - 1] : 0;
          found.set(key, { a: pair[0], b: pair[1], line: run.lines[i], count: 1,
            time: t0 + (run.times[i] - t0) * k / steps });
        }
      }
      before = now;
      if (++samples % 200 === 0) yield i / n;
    }
  }
}
