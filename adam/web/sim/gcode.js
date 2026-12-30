/** Turns G-code text into timed positions for the 3D model.
 *  This is for looking and trying out. The file check on the Pi (checker.py)
 *  still decides what may run on the machine. No browser features used here. */

export const LETTERS = ["X", "Y", "Z", "U", "V", "W"];
const WORD = /([A-Z])\s*([-+]?(?:\d+\.?\d*|\.\d+))|(\S)/g;
// Problems that mean the line did nothing at all
const SKIPPED = new Set(["syntax", "arc", "arc-end"]);
const QUIET_M = new Set([0, 1, 2, 3, 4, 5, 17, 18, 73, 82, 83, 84, 117, 118, 400]);

/** Copies in every file called with M98, as the Duet would run it: positioning
 *  mode, units and feed rate go back to what they were when the file ends.
 *  `read(name)` gives a file's text, or null when there is none.
 *  Returns the lines, the number each had in the original, and any problems. */
export async function expand(text, read, state = { relative: false, inches: false, feed: null }, trail = []) {
  const out = { text: [], lines: [], problems: [] };
  const all = text.split(/\r?\n/);
  for (let i = 0; i < all.length; i++) {
    const call = /^\s*(?:N\d+\s*)?M98(?!\d)\s*(.*)$/i.exec(all[i]);
    if (!call) {
      const code = all[i].replace(/;.*/, "").replace(/\([^)]*\)/g, "").trim().toUpperCase();
      if (/^G9[01](?!\d)/.test(code)) state.relative = code[2] === "1";
      if (/^G2[01](?!\d)/.test(code)) state.inches = code[2] === "0";
      const feed = /^G0*[0-3](?!\d).*F\s*([\d.]+)/.exec(code);
      if (feed) state.feed = feed[1];
      out.text.push(all[i]);
      out.lines.push(i + 1);
      continue;
    }
    const name = /P\s*"([^"]+)"/i.exec(call[1])?.[1] ?? /P\s*([^\s;"]+)/i.exec(call[1])?.[1];
    const fail = (message) => out.problems.push({ line: i + 1, message });
    if (!name) { fail('M98 needs a file name, for example M98 P"part.gcode"'); continue; }
    const key = name.toLowerCase();
    if (trail.includes(key)) { fail(`${name} calls itself, so it was skipped`); continue; }
    if (trail.length >= 5) { fail(`${name} was skipped: files call each other too deeply`); continue; }
    const content = await read(name);
    if (content === null) { fail(`There is no file called ${name} in Files`); continue; }
    const before = { ...state };
    const inside = await expand(content, read, state, [...trail, key]);
    Object.assign(state, before);
    const lines = [`; Start of ${name}`, ...inside.text, `; End of ${name}`,
      before.inches ? "G20" : "G21", before.relative ? "G91" : "G90", ...(before.feed ? [`G1 F${before.feed}`] : [])];
    for (const line of lines) { out.text.push(line); out.lines.push(i + 1); }
    for (const p of inside.problems) fail(`${name}, line ${p.line}: ${p.message}`);
  }
  return out;
}

/** options: numbers (the line number to report for each line), limits {X: [start, end]}, park [6 values: start and homing], maxFeed.
 *  Returns points (6 values each), times (s), lines (1-based) and issues. */
export function simulate(text, { limits, park, maxFeed, numbers }) {
  const points = [...park];
  const times = [0];
  const lines = [0];
  const issues = new Map();
  let pos = [...park];
  let relative = false;
  let scale = 1;
  let feed = null;
  let time = 0;
  let moves = 0;

  const note = (key, line, message) => {
    const known = issues.get(key);
    if (known) { known.count++; known.last = line; known.message = message; }
    else if (issues.size < 50) issues.set(key, { line, last: line, message, count: 1, skipped: SKIPPED.has(key) });
  };
  const go = (target, line) => {
    const next = target.map((v, i) => {
      const [low, high] = limits[LETTERS[i]];
      if (v < low - 1e-6 || v > high + 1e-6) {
        note(`limit-${LETTERS[i]}-${v < low}`, line,
          `${LETTERS[i]} is sent to ${+v.toFixed(3)} mm, but it only travels from ${low} to ${high} mm. The model stops at the end`);
      }
      return Math.min(high, Math.max(low, v));
    });
    const distance = Math.hypot(...next.map((v, i) => v - pos[i]));
    if (distance > 0) {
      time += distance / Math.min(feed ?? 1000, maxFeed) * 60;
      points.push(...next);
      times.push(time);
      lines.push(line);
    }
    pos = next;
  };

  text.split(/\r?\n/).forEach((raw, index) => {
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
      time += args.has("S") ? args.get("S") : (args.get("P") ?? 0) / 1000;
      points.push(...pos);
      times.push(time);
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
        return args.get(LETTERS[i]) * scale + (relative ? v : 0);
      });
      for (const name of args.keys()) {
        if (!LETTERS.includes(name) && name !== "F" && !(value > 1 && "IJ".includes(name))) {
          note(`word-${name}`, line, `${name} is not simulated on G${value}`);
        }
      }
      if (!LETTERS.some((l) => args.has(l)) && !(value > 1 && (args.has("I") || args.has("J")))) return;
      moves++;
      if (feed === null) note("feed", line, "No feed rate (F) yet, so 1000 mm/min is assumed");
      else if (feed > maxFeed) note("feed-high", line, `F is above the ${maxFeed} mm/min limit, so the limit is used`);
      if (value < 2) return go(target, line);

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
    } else note(`G${value}`, line, `G${number} is not simulated`);
  });
  return { points: Float32Array.from(points), times: Float64Array.from(times), lines, moves,
    seconds: time, issues: [...issues.values()].sort((a, b) => a.line - b.line) };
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
