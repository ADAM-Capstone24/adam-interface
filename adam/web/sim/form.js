/** How the sheet bends under the tools: geometry only, no forces and no
 *  springback. The sheet is a grid of heights.
 *
 *  - A tip that goes past the sheet pushes the cells under its ball along. They
 *    stay where they were pushed to, as metal does.
 *  - Next to the ball the sheet cannot be steeper than STEEPEST, so cells there
 *    follow along the side of a cone: the triangle between the tip and the sheet.
 *  - Metal that was not touched is stretched evenly between the cells that were
 *    and the clamps, like a skin: each such cell is the mean of its neighbours. */
export const CELL = 2;   // mm
const STEEPEST = 75 * Math.PI / 180;
const STEP = 1.5;        // mm of path between two pushes
const SETTLE = 150;      // pushes between two roundings of the skin on the way
const STILL = 0.004;     // mm; the skin counts as settled below this

/** `low` and `high`: the corners [x, y] of the free part, in machine mm. */
export function createForming(low, high, thickness) {
  const nx = Math.max(3, Math.round((high[0] - low[0]) / CELL) + 1);
  const ny = Math.max(3, Math.round((high[1] - low[1]) / CELL) + 1);
  const [dx, dy] = [(high[0] - low[0]) / (nx - 1), (high[1] - low[1]) / (ny - 1)];
  const z = new Float32Array(nx * ny);       // how far each cell moved; up is positive
  const held = new Uint8Array(nx * ny);      // pushed there by a tool
  const over = 2 / (1 + Math.sin(Math.PI / Math.max(nx, ny)));   // best rate for a skin of this size
  const [slope, reach, rise] = [Math.tan(STEEPEST), Math.sin(STEEPEST), 1 - Math.cos(STEEPEST)];
  const form = { nx, ny, dx, dy, low, z, held, touched: false, still: true, pushes: 0 };
  let [lowest, highest] = [0, 0];

  /** One tip at (x, y) with its end at `end`. `side`: -1 pushes down, 1 up. */
  function push(side, x, y, end, r) {
    const level = side < 0 ? end - thickness : end;   // the tip meets the near face of the sheet
    const past = side < 0 ? highest - level : level - lowest;
    if (past <= 0) return;
    const wide = r * reach + Math.max(0, past - r * rise) / slope;
    const [x0, x1] = [Math.max(1, Math.ceil((x - wide - low[0]) / dx)), Math.min(nx - 2, Math.floor((x + wide - low[0]) / dx))];
    const [y0, y1] = [Math.max(1, Math.ceil((y - wide - low[1]) / dy)), Math.min(ny - 2, Math.floor((y + wide - low[1]) / dy))];
    for (let j = y0; j <= y1; j++) {
      const v = low[1] + j * dy - y;
      for (let i = x0; i <= x1; i++) {
        const u = low[0] + i * dx - x;
        const away = Math.sqrt(u * u + v * v);
        const ball = away <= r * reach;
        const at = level - side * (ball ? r - Math.sqrt(r * r - away * away) : r * rise + (away - r * reach) * slope);
        const n = j * nx + i;
        if (side < 0 ? z[n] <= at : z[n] >= at) continue;
        z[n] = at;
        if (ball) held[n] = 1;
        if (at < lowest) lowest = at;
        if (at > highest) highest = at;
        form.touched = true;
        form.still = false;
      }
    }
  }

  /** `tips`: [x, y, end, radius] of the top and the bottom tool. */
  form.press = ([top, bottom]) => {
    push(1, ...bottom);
    push(-1, ...top);   // where both press, the top one wins
  };
  /** Both tools from one place to another. */
  form.move = (from, to) => {
    const length = Math.max(...from.map((a, k) => Math.hypot(to[k][0] - a[0], to[k][1] - a[1], to[k][2] - a[2])));
    const steps = Math.max(1, Math.ceil(length / STEP));
    for (let s = 1; s <= steps; s++) {
      form.press(from.map((a, k) => a.map((v, m) => v + (to[k][m] - v) * s / steps)));
      if (++form.pushes % SETTLE === 0) form.settle(3);
    }
  };

  /** Stretch the untouched metal. Returns true once nothing moves any more. */
  form.settle = (rounds) => {
    if (!form.touched) form.still = true;
    for (let k = 0; k < rounds && !form.still; k++) {
      let most = 0;
      for (let j = 1; j < ny - 1; j++) {
        for (let n = j * nx + 1, end = j * nx + nx - 1; n < end; n++) {
          if (held[n]) continue;
          const by = over * ((z[n - 1] + z[n + 1] + z[n - nx] + z[n + nx]) / 4 - z[n]);
          z[n] += by;
          if (by > most) most = by; else if (-by > most) most = -by;
        }
      }
      if (most < STILL) form.still = true;
    }
    return form.still;
  };

  form.save = () => ({ z: z.slice(), held: held.slice(), lowest, highest, touched: form.touched, pushes: form.pushes });
  form.load = (kept) => {
    if (kept) { z.set(kept.z); held.set(kept.held); ({ lowest, highest } = kept); } else { z.fill(0); held.fill(0); lowest = highest = 0; }
    form.touched = kept?.touched ?? false;
    form.pushes = kept?.pushes ?? 0;
    form.still = false;
  };
  form.depth = () => z.reduce(([a, b], v) => [Math.min(a, v), Math.max(b, v)], [0, 0]);
  return form;
}
