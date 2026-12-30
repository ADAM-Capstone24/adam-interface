import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The page's files are modules without a package.json, so load them as text.
const load = async (name) => import("data:text/javascript;base64,"
  + (await readFile(new URL(`../adam/web/sim/${name}`, import.meta.url))).toString("base64"));
const { expand, simulate, poseAt } = await load("gcode.js");
const { hit, pairs, sweep, widest } = await load("collide.js");

const limits = Object.fromEntries([..."XYZUVW"].map((a) => [a, [-100, 300]]));
const run = (text) => simulate(text, { limits, park: [0, 0, 50, 0, 0, -50], maxFeed: 3000 });
const end = (r) => [...r.points.slice(-6)];

test("moves, modes, units and time", () => {
  const r = run("G21\nG90\nG1 X60 F600 ; note\nG91\nG1 X-10 (back)\nG20\nG1 Y1");
  assert.deepEqual(end(r).map((v) => +v.toFixed(3)), [50, 25.4, 50, 0, 0, -50]);
  assert.ok(Math.abs(poseAt(r, 3).pose[0] - 30) < 1e-4);   // 10 mm/s for 3 s
  assert.equal(r.issues.length, 0);
});

test("arcs go the right way round", () => {
  const half = (g) => run(`G90\nG1 X10 Y0 F600\n${g} X-10 Y0 I-10 J0`);
  const top = (r) => Math.max(...r.points.filter((_, i) => i % 6 === 1));
  assert.ok(Math.abs(top(half("G3")) - 10) < 0.02);
  assert.ok(top(half("G2")) < 0.01);
  assert.ok(Math.abs(run("G90\nG1 X10 F600\nG2 X10 Y0 I-10 J0").seconds - (1 + 2 * Math.PI)) < 0.6);
});

test("travel ends stop the model, and odd lines are reported", () => {
  const r = run("G90\nG1 X999 F600\nhello\nG93\nM106");
  assert.equal(end(r)[0], 300);
  assert.deepEqual(r.issues.map((i) => i.line), [2, 3, 4, 5]);
});

const cone = [[0, 0], [3, 3], [40, 12]];
const tool = (side, x, z) => ({ side, x, y: 0, rings: side === "top"
  ? cone.map(([v, r]) => [z + v, r]) : cone.map(([v, r]) => [z - v, r]).reverse() });

test("a tool is tested with its real outline", () => {
  assert.equal(widest(cone, 0, 3), 3);
  const block = { name: "block", group: "frame", box: [5, -5, 0, 15, 5, 10] };
  const [pair] = pairs([block], [tool("top", 0, 0)]);
  assert.equal(hit(pair, [-3, 0, 0, 0, 0, 0]), false);   // beside the narrow tip
  assert.equal(hit(pair, [2, 0, 0, 0, 0, 0]), true);
  assert.equal(hit(pair, [2, 0, 11, 0, 0, 0]), false);   // above it
});

test("the two tools are tested against each other", () => {
  const [pair] = pairs([], [tool("top", 0, 0), tool("bottom", 0, 0)]);
  assert.equal(hit(pair, [0, 0, 1, 0, 0, 0]), false);
  assert.equal(hit(pair, [0, 0, -1, 0, 0, 0]), true);
  assert.equal(hit(pair, [30, 0, -10, 0, 0, 0]), false);
});

test("a run is walked in small steps, so thin parts are not jumped over", () => {
  const wall = { name: "wall", group: "clamp", box: [100, -50, -50, 103, 50, 50] };
  const found = new Map();
  const r = run("G90\nG1 Z0 F3000\nG1 X200\nG1 X0");
  for (const _ of sweep(r, (p) => p, pairs([wall], [tool("top", 0, 0)]), found));
  assert.equal(found.size, 1);
  const [only] = found.values();
  assert.equal(only.line, 3);
  assert.equal(only.count, 2);
});

test("within a gantry, sliding contact is ignored but a crash is not", () => {
  const rail = { name: "rail", group: "top_y", box: [0, 0, 0, 100, 10, 10] };
  const stop = { name: "stop", group: "top_y", box: [90, 10, 0, 100, 20, 10] };
  const carriage = { name: "carriage", group: "top_x", box: [0, 9, 0, 10, 20, 10] };
  const at = (x) => [x, 0, 0, 0, 0, 0];
  const list = pairs([rail, stop, carriage], [], [at(0), at(45), at(90)]);
  assert.deepEqual(list.filter((p) => p.some((i) => i.name === "rail")), []);
  assert.equal(list.filter((p) => hit(p, at(85))).length, 1);
});

const files = { "part.gcode": "G91\nG1 X10 F600\nG1 X10", "loop.g": 'M98 P"loop.g"', "outer.g": 'M98 P"part.gcode"\nG1 Y5' };
const read = async (name) => files[name] ?? null;

test("M98 runs a saved file and then restores the mode and feed rate", async () => {
  const text = 'G90\nG1 X50 F1200\nM98 P"part.gcode"\nG1 X60';
  const whole = await expand(text, read);
  const r = simulate(whole.text.join("\n"), { limits, park: [0, 0, 50, 0, 0, -50], maxFeed: 3000, numbers: whole.lines });
  assert.equal(end(r)[0], 60);
  assert.ok(Math.abs(r.seconds - (2.5 + 2 + 0.5)) < 1e-9);
  assert.deepEqual([...new Set(r.lines)], [0, 2, 3, 4]);
  assert.deepEqual(r.issues, []);
});

test("M98 problems are reported on the line that called", async () => {
  assert.match((await expand('G90\nM98 P"none.g"', read)).problems[0].message, /no file called none.g/);
  assert.match((await expand('M98 P"loop.g"', read)).problems[0].message, /calls itself/);
  assert.match((await expand("M98", read)).problems[0].message, /needs a file name/);
  assert.deepEqual((await expand('M98 P"outer.g"', read)).problems, []);
  assert.equal((await expand("; M98 P\"none.g\"\nM980", read)).problems.length, 0);
});

const HOMING = new Map([["homeall.g", 'G91\nG1 H1 Z500 F3000\nM98 P"homex.g"\nG90'], ["homex.g", "G91\nG1 H1 X-500 Y-50 F600\nG1 X5\nM999"], ["homeu.g", "G91\nG1 H1 U-20 F600"]]);
const homed = async (text, scripts = HOMING) => {
  const whole = await expand(text, async () => null, scripts);
  return { whole, run: simulate(whole.text.join("\n"), { limits, park: [0, 0, 50, 0, 0, -50], maxFeed: 3000, numbers: whole.lines, places: whole.places }) };
};

test("G28 runs the homing scripts, each axis up to its own endstop", async () => {
  const { run: r } = await homed("G90\nG28\nG1 Y10 F600");
  assert.deepEqual(end(r), [-95, 10, 300, 0, 0, -50]);   // Y was 50 lower; absolute again afterwards
  assert.deepEqual(r.issues.map((i) => i.message), ["homex.g, line 2: Y does not reach its endstop with this move", "homex.g, line 4: M999 is not simulated"]);
  assert.equal(r.issues[0].line, 2);
  const one = await homed("G28 U");
  assert.equal(end(one.run)[3], -20);
  assert.match(one.run.issues[0].message, /^homeu.g, line 2: U does not reach/);
});

test("without scripts G28 is left alone, and missing ones are reported", async () => {
  assert.deepEqual((await homed("G28", null)).whole.text, ["G28"]);
  assert.match((await homed("G28 V")).whole.problems[0].message, /homev.g/);
});

test("G92 changes what later positions mean", () => {
  const r = run("G90\nG1 X10 F600\nG92 X0\nG1 X5");
  assert.equal(end(r)[0], 15);
  assert.equal(r.issues.length, 1);
});

// precise.js imports another module, so it is loaded with that address filled in.
const text = async (name) => readFile(new URL(`../adam/web/sim/${name}`, import.meta.url), "utf8");
const asUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
const { boxTriangles, solidPairs, solidsOf, treeOf, walk } = await import(asUrl(
  (await text("precise.js")).replace('"./collide.js"', `"${asUrl(await text("collide.js"))}"`)));
const solid = (group, triangles) => ({ group, tree: treeOf(triangles), at: [0, 0, 0] });
const ball = (x, y, z, r, n = 48) => {
  const p = (i, j) => { const [a, b] = [2 * Math.PI * i / n, Math.PI * j / n]; return [x + r * Math.sin(b) * Math.cos(a), y + r * Math.sin(b) * Math.sin(a), z + r * Math.cos(b)]; };
  const out = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) out.push(...p(i, j), ...p(i + 1, j), ...p(i + 1, j + 1), ...p(i, j), ...p(i + 1, j + 1), ...p(i, j + 1));
  return Float32Array.from(out);
};
const walked = (r, solids, travel = []) => {
  const found = new Map();
  for (const _ of walk(r, (p) => p, solidPairs(solids, travel), found));
  return [...found.values()];
};

test("real shapes collide where they really meet, not where their boxes do", () => {
  const post = solid("frame", ball(100, 0, 0, 20));
  const tip = solid("top_tool", ball(0, 0, 0, 10));
  const straight = walked(run("G90\nG1 Z0 F3000\nG1 X200"), [post, tip]);
  assert.equal(straight.length, 1);
  assert.equal(straight[0].line, 3);
  assert.ok(Math.abs((straight[0].time - 1) * 50 - 70) < 1, `met at X${(straight[0].time - 1) * 50}, not X70`);
  assert.ok(Math.hypot(straight[0].where[0][0] - 10, straight[0].where[0][1], straight[0].where[0][2]) < 3);
  // Passing the corner: the boxes overlap here, the balls stay 1 mm apart.
  assert.equal(walked(run("G90\nG1 Z21.93 F3000\nG1 Y21.93\nG1 X200"), [post, tip]).length, 0);
  assert.equal(walked(run("G90\nG1 Z20 F3000\nG1 Y20\nG1 X200"), [post, tip]).length, 1);
});

test("real shapes: a thin sheet is not jumped over, and a rail does not count", () => {
  const sheet = solid("sheet", boxTriangles([-50, -50, 0, 50, 50, 0.5]));
  const hits = walked(run("G90\nG1 X0 F3000\nG1 Z-50\nG1 Z50"), [sheet, solid("top_tool", ball(0, 0, 0, 3))]);
  assert.equal(hits[0].count, 2);
  const rail = solid("top_y", boxTriangles([0, 0, 0, 200, 10, 10]));
  const block = solid("top_y", boxTriangles([190, 5, 0, 200, 80, 10]));
  const carriage = solid("top_x", boxTriangles([0, 5, 2, 60, 60, 8]));
  const travel = [0, 70, 140].map((x) => [x, 0, 0, 0, 0, 0]);
  const crash = walked(run("G90\nG1 X100 F3000\nG1 X140"), [rail, block, carriage], travel);
  assert.deepEqual(crash.map((c) => [c.b, c.line]).concat(crash.map((c) => c.a === carriage || c.b === carriage)), [[crash[0].b, 3], true]);
});

test("triangles are sorted into separate solids", () => {
  const two = Float32Array.from([...boxTriangles([0, 0, 0, 1, 1, 1]), ...boxTriangles([5, 0, 0, 6, 1, 1])]);
  assert.deepEqual(solidsOf(two, null).map((s) => s.length / 9), [12, 12]);
});

test("tool length and offsets shift the program, not the axes' limits", async () => {
  const zero = [0, 0, 10, 0, 0, -4];
  const go = (text) => simulate(text, { limits, park: [0, 0, 50, 0, 0, -50], maxFeed: 3000, zero });
  assert.deepEqual(end(go("G90\nG1 Z-5 W2 F600")), [0, 0, 5, 0, 0, -2]);
  assert.deepEqual(end(go("G91\nG1 Z-5 F600")), [0, 0, 45, 0, 0, -50]);
  assert.match(go("G90\nG1 Z295 F600").issues[0].message, /sent to 295 mm, but it only travels from -110 to 290/);
  assert.equal(end(go("G91\nG1 H1 Z500 F600\nG90\nG1 Z0"))[2], 10);   // homing keeps the offset
});

test("the Duet's speeds, accelerations and jerk set the timing", () => {
  const rates = { X: { speed: 1200, acceleration: 100, jerk: 60 }, Y: { speed: 6000, acceleration: 100, jerk: 60 } };
  const go = (text, r = rates) => simulate(text, { limits, park: [0, 0, 50, 0, 0, -50], maxFeed: 3000, rates: r });
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);
  const slow = go("G90\nG1 X100 F3000");
  near(slow.seconds, 100 / 20 + 20 / 100);   // 20 mm/s, plus one ramp's worth
  assert.match(slow.issues[0].message, /X may go at most 1200 mm\/min.*1200 instead of 3000/);
  near(go("G90\nG1 X1 F1200").seconds, 2 * Math.sqrt(1 / 100));   // too short to reach full speed
  near(go("G90\nG1 X50 F1200\nG1 X100").seconds, slow.seconds);   // no stop on a straight line
  const corner = go("G90\nG1 X50 F1200\nG1 Y50").seconds;
  near(corner, 2 * (50 / 20 + 0.2) - 2 * (1 / 100) + 2 * (1 / (2 * 100 * 20)));   // corner at 1 mm/s
  near(go("G90\nG1 X50 F1200\nG4 S1\nG1 X100").seconds, slow.seconds + 1 + 0.2);
  near(go("G90\nM203 X600\nG1 X100 F3000").seconds, 10 + 0.1);   // set in the program itself
  near(go("G90\nG1 X100 F3000", {}).seconds, 2);
});

test("a whole file is followed in parts, and the space between the tips is measured along each move", async () => {
  const { createWalker } = await import("../adam/web/sim/precise.js");
  const tips = { top: { x: 0, y: 0, z: 3, r: 3 }, bottom: { x: 0, y: 0, z: -3, r: 3 } };
  const reach = [[0, 0, -20, 0, 0, -20], [100, 100, 20, 100, 100, 20]];
  const walker = createWalker([], (pose) => [...pose], tips, reach);
  walker.feed(Float64Array.of(0, 50, 5, 50, 50, 0), [1]);
  walker.feed(Float64Array.of(100, 50, 5, 50, 50, 0), [2]);   // passes over the bottom tip half way
  assert.ok(Math.abs(walker.gap.mm - 5) < 1e-6);
  assert.equal(walker.gap.line, 2);
  assert.throws(() => walker.feed(Float64Array.of(200, 50, 5, 50, 50, 0), [3]), /Line 3/);
});

const { createForming } = await load("form.js");
const top = (x, y, z) => [[x, y, z, 5], [x, y, -100, 5]];
/** A cone of rings, `deep` mm deep, with walls of 45 degrees. */
function formCone(sheet, deep) {
  let last = top(80, 0, 0);
  for (let d = 0.5; d <= deep; d += 0.5) {
    for (let a = 0; a <= 120; a++) {
      const next = top((80 - d) * Math.cos(a * Math.PI / 60), (80 - d) * Math.sin(a * Math.PI / 60), -d);
      sheet.move(last, next);
      last = next;
    }
  }
  while (!sheet.settle(20));
}
const height = (s, x, y) => s.z[Math.round((y - s.low[1]) / s.dy) * s.nx + Math.round((x - s.low[0]) / s.dx)];

test("the sheet takes the shape of a cone and keeps it", () => {
  const sheet = createForming([-200, -200], [200, 200], 0);
  formCone(sheet, 40);
  // The wall touches every ball: 5 mm from the line their centres are on
  const wall = (r) => -(80 - r) + 5 - 5 * Math.SQRT2;
  for (const r of [50, 60, 70]) assert.ok(Math.abs(height(sheet, r, 0) - wall(r)) < 0.5, `at ${r}: ${height(sheet, r, 0)}`);
  assert.ok(Math.abs(height(sheet, 0, 0) + 40) < 0.8);        // the middle goes down with the last ring
  assert.ok(height(sheet, 130, 0) > -2.5);                    // outside it stays nearly flat
  const before = height(sheet, 0, 0);
  sheet.move(top(0, 0, 20), top(50, 0, 20));                  // tools in the air change nothing
  assert.equal(height(sheet, 0, 0), before);
});

test("the bottom tool pushes the sheet up, and a kept shape comes back", () => {
  const sheet = createForming([0, 0], [100, 100], 1);
  sheet.press([[50, 50, 60, 3], [50, 50, 4, 3]]);
  while (!sheet.settle(20));
  assert.ok(Math.abs(height(sheet, 50, 50) - 4) < 0.01);
  assert.ok(height(sheet, 70, 50) > 0 && height(sheet, 70, 50) < 4);
  const kept = sheet.save();
  sheet.press(top(30, 30, -8));
  sheet.load(kept);
  assert.ok(Math.abs(height(sheet, 50, 50) - 4) < 0.01 && height(sheet, 30, 30) > 0);
});
