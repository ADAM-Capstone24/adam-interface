/** Turns G-code text into timed positions for the 3D model.
 *  This is for looking and trying out. The file check on the Pi (checker.py)
 *  still decides what may run on the machine. No browser features used here. */

export const LETTERS = ["X", "Y", "Z", "U", "V", "W"];
const RATES = new Map([[201, "acceleration"], [203, "speed"], [566, "jerk"]]);   // mm/s2, mm/min, mm/min
const WORD = /([A-Z])\s*([-+]?(?:\d+\.?\d*|\.\d+))|(\S)/g;
// Problems that mean the line did nothing at all
const SKIPPED = new Set(["syntax", "arc", "arc-end"]);
const QUIET_M = new Set([0, 1, 2, 3, 4, 5, 17, 18, 73, 82, 83, 84, 117, 118, 400,
  204, 205, 569, 906, 913, 915]);   // the second row sets up motors, as homing scripts do

/** Copies in every file called with M98, as the Duet would run it: positioning
 *  mode, units and feed rate go back to what they were when the file ends.
 *  `read(name)` gives a file's text, or null when there is none.
 *  `scripts` maps homing script names to their text. With it, G28 runs homeall.g
 *  and G28 X runs homex.g, and M98 finds them too; without it G28 stays as it is.
 *  Returns the lines, the number each had in the original, where in a called file
 *  each came from, and any problems. */
export async function expand(text, read, scripts = null, state = { relative: false, inches: false, feed: null }, trail = []) {
  const out = { text: [], lines: [], places: [], problems: [] };
  const all = text.split(/\r?\n/);
  for (let i = 0; i < all.length; i++) {
    const fail = (message) => out.problems.push({ line: i + 1, message });
    const call = /^\s*(?:N\d+\s*)?M98(?!\d)\s*(.*)$/i.exec(all[i]);
    const home = scripts && /^\s*(?:N\d+\s*)?G28(?![\d.])([^;(]*)/i.exec(all[i]);
    if (!call && !home) {
      const code = all[i].replace(/;.*/, "").replace(/\([^)]*\)/g, "").trim().toUpperCase();
      if (/^G9[01](?!\d)/.test(code)) state.relative = code[2] === "1";
      if (/^G2[01](?!\d)/.test(code)) state.inches = code[2] === "0";
      const feed = /^G0*[0-3](?!\d).*F\s*([\d.]+)/.exec(code);
      if (feed) state.feed = feed[1];
      out.text.push(all[i]);
      out.lines.push(i + 1);
      out.places.push("");
      continue;
    }
    if (home) {
      const named = LETTERS.filter((l) => home[1].toUpperCase().includes(l));
      const all6 = !named.length || named.length === LETTERS.length;
      for (const name of all6 ? ["homeall.g"] : named.map((l) => `home${l.toLowerCase()}.g`)) await include(name, fail, i);
      continue;
    }
    const name = /P\s*"([^"]+)"/i.exec(call[1])?.[1] ?? /P\s*([^\s;"]+)/i.exec(call[1])?.[1];
    if (!name) { fail('M98 needs a file name, for example M98 P"part.gcode"'); continue; }
    await include(name, fail, i);
  }
  return out;

  async function include(name, fail, i) {
    const key = name.toLowerCase().replace(/^.*\//, "");
    if (trail.includes(key)) return fail(`${name} calls itself, so it was skipped`);
    if (trail.length >= 5) return fail(`${name} was skipped: files call each other too deeply`);
    const content = scripts?.get(key) ?? await read(name);
    if (content === null) return fail(`There is no file called ${name} in Files`);
    const before = { ...state };
    const inside = await expand(content, read, scripts, state, [...trail, key]);
    Object.assign(state, before);
    const lines = [`; Start of ${name}`, ...inside.text, `; End of ${name}`,
      before.inches ? "G20" : "G21", before.relative ? "G91" : "G90", ...(before.feed ? [`G1 F${before.feed}`] : [])];
    lines.forEach((line, k) => {
      const n = inside.lines[k - 1];   // the first line is the "Start of" comment
      out.text.push(line);
      out.lines.push(i + 1);
      out.places.push(n ? inside.places[k - 1] || `${name}, line ${n}` : "");
    });
    for (const p of inside.problems) fail(`${name}, line ${p.line}: ${p.message}`);
  }
}

/** Positions in the result are those of the axes themselves, which are the
 *  program's plus `zero` (tool length and other offsets).
 *  options: numbers (the line number to report for each line), places (where in a called file it came from), limits {X: [start, end]}, park [6 values: start and homing], maxFeed.
 *  rates {X: {speed, acceleration, jerk}} as set on the Duet, in its units; what is missing is not limited.
 *  Returns points (6 values each), times (s), lines (1-based) and issues. */
export function simulate(text, options) {
  const simulator = createSimulator(options);
  text.split(/\r?\n/).forEach(simulator.line);
  return simulator.finish();
}

/** The same, a line at a time. `take()` hands over the points so far and forgets
 *  them, so that a file of any length can be followed. */
export function createSimulator({ limits, park, maxFeed, numbers, places, zero: base = [0, 0, 0, 0, 0, 0], rates = {} }) {
  let points = [...park];
  let steps = [{ wait: 0 }];   // for each point: how it is reached, turned into times at the end
  const own = LETTERS.map((l) => ({ ...rates[l] }));
  let lines = [0];
  const issues = new Map();
  let pos = [...park];     // where the model is
  const zero = [...base];   // where the axis stands when the program says 0; G92 moves it
  let place = "";
  let relative = false;
  let scale = 1;
  let feed = null;
  let moves = 0;

  const note = (key, line, text) => {
    const message = place ? `${place}: ${text}` : text;
    if (place) key += `@${place}`;
    const known = issues.get(key);
    if (known) { known.count++; known.last = line; known.message = message; }
    else if (issues.size < 50) issues.set(key, { line, last: line, message, count: 1, skipped: SKIPPED.has(key.split("@")[0]) });
  };
  const go = (target, line) => {
    const next = target.map((v, i) => {
      const [low, high] = limits[LETTERS[i]];
      if (v < low - 1e-6 || v > high + 1e-6) {
        note(`limit-${LETTERS[i]}-${v < low}`, line,
          `${LETTERS[i]} is sent to ${+(v - base[i]).toFixed(3)} mm, but it only travels from ${+(low - base[i]).toFixed(3)} to ${+(high - base[i]).toFixed(3)} mm. The model stops at the end`);
      }
      return Math.min(high, Math.max(low, v));
    });
    const distance = Math.hypot(...next.map((v, i) => v - pos[i]));
    if (distance > 0) {
      const along = next.map((v, i) => (v - pos[i]) / distance);
      const wanted = Math.min(feed ?? 1000, maxFeed);
      let top = wanted;
      let rate = Infinity;
      let slow = -1;
      along.forEach((part, i) => {
        if (!part) return;
        const most = (own[i].speed || Infinity) / Math.abs(part);
        if (most < top) { top = most; slow = i; }
        rate = Math.min(rate, (own[i].acceleration || Infinity) / Math.abs(part));
      });
      if (slow >= 0 && top < wanted - 0.5) note(`speed-${LETTERS[slow]}`, line, `${LETTERS[slow]} may go at most ${+own[slow].speed.toFixed(1)} mm/min, so this move runs at ${Math.round(top)} instead of ${Math.round(wanted)} mm/min`);
      points.push(...next);
      steps.push({ distance, along, top: top / 60, rate, jerk: own.map((o) => (o.jerk || 0) / 60) });
      lines.push(line);
    }
    pos = next;
  };

  /** G1 H1: each axis stops at its own endstop, taken to be the end of its travel. */
  const seek = (target, line) => {
    const from = [...pos];
    const share = from.map((v, i) => {   // the part of the move done when the axis stops
      const [low, high] = limits[LETTERS[i]];
      const end = target[i] < v ? low : high;
      const part = target[i] === v ? 1 : (end - v) / (target[i] - v);
      if (target[i] !== v && part > 1) note(`stop-${LETTERS[i]}`, line, `${LETTERS[i]} does not reach its endstop with this move`);
      else if (target[i] !== v) zero[i] = base[i];
      return Math.min(1, Math.max(0, part));
    });
    for (const part of [...new Set(share)].sort((a, b) => a - b)) {
      go(from.map((v, i) => v + (target[i] - v) * Math.min(part, share[i])), line);
    }
  };

  const read = (raw, index) => {
    place = places?.[index] ?? "";
    const line = numbers?.[index] ?? index + 1;
    const code = raw.replace(/"[^"]*"/g, "").replace(/;.*/, "").replace(/\([^)]*\)/g, " ")
      .replace(/^\s*N\d+\s*/i, "").replace(/\*\d+\s*$/, "").trim().toUpperCase();
    if (!code || code === "%") return;
    const words = [...code.matchAll(WORD)];
    if (words.some((w) => w[3]) || !"GMT".includes(words[0][1])) {
      return note("syntax", line, `Not understood, so skipped: ${raw.trim().slice(0, 40)}`);
    }
    const [, letter, number] = words[0];
    const value = Number(number);
    const args = new Map(words.slice(1).map((w) => [w[1], Number(w[2])]));
    if (letter === "M" && QUIET_M.has(value)) return;
    if (letter === "M" && RATES.has(value)) {   // as on the Duet, for the lines after this one
      LETTERS.forEach((l, i) => { if (args.get(l) > 0) own[i][RATES.get(value)] = args.get(l) * scale; });
      return;
    }
    if (letter !== "G") return note(letter + value, line, `${letter}${number} is not simulated`);
    if (words.slice(1).some((w) => w[1] === "G" || w[1] === "M") || args.size !== words.length - 1) {
      return note("syntax", line, `More than one command or a repeated letter, so skipped: ${code.slice(0, 40)}`);
    }

    if (value === 90) relative = false;
    else if (value === 91) relative = true;
    else if (value === 21) scale = 1;
    else if (value === 20) scale = 25.4;
    else if (value === 17) return;
    else if (value === 4) {
      steps.push({ wait: args.has("S") ? args.get("S") : (args.get("P") ?? 0) / 1000 });
      points.push(...pos);
      lines.push(line);
    } else if (value === 28) {
      const named = [...code.slice(words[0][0].length)].filter((c) => LETTERS.includes(c));
      const previous = feed;
      feed = maxFeed;
      // Vertical axes first, so homing does not drag a tool through the clamps.
      for (const part of ["ZW", "XYUV"]) {
        go(pos.map((v, i) => (part.includes(LETTERS[i]) && (!named.length || named.includes(LETTERS[i])) ? park[i] : v)), line);
      }
      feed = previous;
    } else if (value >= 0 && value <= 3 && Number.isInteger(value)) {
      if (args.has("F")) {
        if (args.get("F") > 0) feed = args.get("F") * scale;
        else note("feed-zero", line, "The feed rate must be above zero");
      }
      const target = pos.map((v, i) => {
        if (!args.has(LETTERS[i])) return v;
        return args.get(LETTERS[i]) * scale + (relative ? v : zero[i]);
      });
      for (const name of args.keys()) {
        if (!LETTERS.includes(name) && name !== "F" && name !== "H" && !(value > 1 && "IJ".includes(name))) {
          note(`word-${name}`, line, `${name} is not simulated on G${value}`);
        }
      }
      if (!LETTERS.some((l) => args.has(l)) && !(value > 1 && (args.has("I") || args.has("J")))) return;
      moves++;
      if (feed === null) note("feed", line, "No feed rate (F) yet, so 1000 mm/min is assumed");
      else if (feed > maxFeed) note("feed-high", line, `F is above the ${maxFeed} mm/min limit, so the limit is used`);
      const homing = args.get("H") ?? 0;
      if (homing > 2) note(`H${homing}`, line, `H${homing} is not simulated, so this is shown as a normal move`);
      if (value < 2) return homing === 1 ? seek(target, line) : go(target, line);

      const [i, j] = [(args.get("I") ?? 0) * scale, (args.get("J") ?? 0) * scale];
      const radius = Math.hypot(i, j);
      if (!radius) return note("arc", line, "Arcs need I and J, so this one was skipped");
      const from = [...pos];
      const centre = [from[0] + i, from[1] + j];
      if (Math.abs(Math.hypot(target[0] - centre[0], target[1] - centre[1]) - radius) > 0.05) {
        return note("arc-end", line, "The arc's end point is not on the arc, so it was skipped");
      }
      const a0 = Math.atan2(-j, -i);
      const a1 = Math.atan2(target[1] - centre[1], target[0] - centre[0]);
      const turn = 2 * Math.PI;
      let sweep = (((value === 3 ? a1 - a0 : a0 - a1) % turn) + turn) % turn;
      if (sweep < 1e-9 || turn - sweep < 1e-9) sweep = turn;
      // Chords stay within 0.01 mm of the true arc.
      const steps = Math.max(8, Math.ceil(sweep / (2 * Math.acos(1 - Math.min(0.01 / radius, 1)))));
      for (let k = 1; k <= steps; k++) {
        const part = k / steps;
        const angle = a0 + (value === 3 ? 1 : -1) * sweep * part;
        const at = from.map((v, n) => v + (target[n] - v) * part);
        if (k < steps) {
          at[0] = centre[0] + radius * Math.cos(angle);
          at[1] = centre[1] + radius * Math.sin(angle);
        }
        go(at, line);
      }
    } else if (value === 92) {
      for (const [i, name] of LETTERS.entries()) {
        if (!args.has(name)) continue;
        zero[i] = pos[i] - args.get(name) * scale;
        if (Math.abs(zero[i] - base[i]) > 0.01) note(`G92-${name}`, line, `This calls ${name} ${args.get(name)}, but the model is at ${name} ${+(pos[i] - base[i]).toFixed(2)}. Later ${name} moves are shown from here`);
      }
    } else note(`G${value}`, line, `G${number} is not simulated`);
  };
  const told = () => [...issues.values()].sort((a, b) => a.line - b.line);
  return {
    line: read,
    take() {
      const taken = { points, lines };
      points = []; lines = []; steps = [];
      return taken;
    },
    issues: told,
    finish() {
      const times = schedule(steps);
      return { points: Float32Array.from(points), times, lines, moves, seconds: times.at(-1), issues: told() };
    },
  };
}

/** When each point is reached. Like the Duet, it looks ahead: a corner is taken as
 *  fast as each axis' jerk allows, and speed changes no faster than the
 *  acceleration. Without an acceleration, moves run at their full speed throughout. */
function schedule(steps) {
  const n = steps.length;
  const enter = new Float64Array(n + 1);   // speed at the start of each move, mm/s
  for (let k = 1; k < n; k++) {
    const [a, b] = [steps[k - 1], steps[k]];
    if (!a.distance || !b.distance) continue;   // it stands still in between
    let speed = Math.min(a.top, b.top);
    for (let i = 0; i < 6; i++) {
      const turn = Math.abs(b.along[i] - a.along[i]);
      if (turn > 1e-6) speed = Math.min(speed, b.jerk[i] / turn);
    }
    enter[k] = speed;
  }
  const reach = (speed, s) => Math.sqrt(speed * speed + 2 * s.rate * s.distance);
  for (let k = n - 1; k > 0; k--) if (steps[k].distance) enter[k] = Math.min(enter[k], reach(enter[k + 1], steps[k]));
  const times = new Float64Array(n);
  for (let k = 1; k < n; k++) {
    const s = steps[k];
    let took = s.wait;
    if (s.distance) {
      if (s.rate === Infinity) took = s.distance / s.top;
      else {
        enter[k + 1] = Math.min(enter[k + 1], reach(enter[k], s));
        const [from, to] = [enter[k], enter[k + 1]];
        const peak = Math.min(s.top, Math.sqrt(s.rate * s.distance + (from * from + to * to) / 2));
        const ramps = (2 * peak * peak - from * from - to * to) / (2 * s.rate);
        took = (2 * peak - from - to) / s.rate + Math.max(0, s.distance - ramps) / peak;
      }
    }
    times[k] = times[k - 1] + took;
  }
  return times;
}

/** Index of the last point reached at `time`. */
export function indexAt(times, time) {
  let low = 0;
  let high = times.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (times[middle] <= time) low = middle; else high = middle - 1;
  }
  return low;
}

export function poseAt(run, time) {
  const i = indexAt(run.times, time);
  const from = run.points.subarray(i * 6, i * 6 + 6);
  if (i === run.times.length - 1) return { pose: [...from], index: i };
  const to = run.points.subarray(i * 6 + 6, i * 6 + 12);
  const part = (time - run.times[i]) / (run.times[i + 1] - run.times[i]);
  return { pose: [...from].map((v, k) => v + (to[k] - v) * part), index: i + 1 };
}
