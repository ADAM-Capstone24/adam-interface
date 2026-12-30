/** The list of commands and the example programs, for people new to the machine. */
export const EXAMPLES = [
  { name: "Square", text: `; Both tools follow a square, 1 mm of sheet between them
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
` },
  { name: "Circle", text: `; Two circles, the second one deeper. G2 turns clockwise, G3 counterclockwise
G21
G90
G1 X250 Y150 Z5 U250 V150 W-20 F3000
G1 Z-2 W-3 F600
G2 X250 Y150 I-100 J0 F1500
G1 Z-4 W-5 F600
G2 X250 Y150 I-100 J0 F1500
G1 Z5 W-20 F600
G28
`, note: "Arcs move X and Y, so only the top tool goes round here. The bottom tool waits." },
  { name: "Cone", text: cone() },
  { name: "Crash", text: `; This one goes wrong on purpose: the top tool drives into a clamp.
; Press "Clamps: closed" in the model to open them and see what changes.
G90
G1 X150 Y150 F3000
G1 Z5
G1 Y-75
` },
];

/** A cone 30 mm deep, both tools together, one step down for each turn. */
function cone() {
  const lines = ["; A cone, 30 mm deep. The bottom tool follows on the other side of the sheet", "G21", "G90", "G1 X250 Y150 Z5 U250 V150 W-20 F3000"];
  for (let depth = 0; depth <= 30; depth += 2) {
    const r = 100 - depth;
    lines.push(`; ${depth} mm deep`, `G1 X${150 + r} Y150 Z${-depth} U${150 + r} V150 W${-depth - 1} F1500`);
    for (let k = 1; k <= 48; k++) {
      const [x, y] = [Math.cos, Math.sin].map((f) => (150 + r * f(k / 24 * Math.PI)).toFixed(2));
      lines.push(`G1 X${x} Y${y} U${x} V${y}`);
    }
  }
  return `${[...lines, "G1 Z5 W-45 F600", "G28"].join("\n")}\n`;
}

const COMMANDS = [
  ["G28", "Home every axis. The Duet finds its endstops, so it knows where the tools are. Always first after switching on", "G28"],
  ["G28 X", "Home one axis", "G28 X"],
  ["G1", "Move in a straight line. X, Y and Z are the top tool, U, V and W the bottom tool. F is the speed in mm per minute", "G1 X100 Y100 F3000"],
  ["G0", "The same as G1, normally used for moves in the air", "G0 Z20"],
  ["G90", "Positions count from zero (the normal way)", "G90"],
  ["G91", "Positions count from where the tool is now. Go back with G90", "G91"],
  ["G2, G3", "Arc, clockwise or counterclockwise. I and J give the way from the start to the centre", "G2 X100 Y100 I25 J0 F1500"],
  ["G4", "Wait. S is in seconds, P in milliseconds", "G4 S1"],
  ["G20, G21", "Numbers are inches, or millimetres (normal)", "G21"],
  ["G92", "Call the present position something else, without moving", "G92 X0"],
  ["M98", "Run a saved file", 'M98 P"part.gcode"'],
  ["M400", "Wait until all moves are finished", "M400"],
  [";", "The rest of the line is a note for people", "; my first program"],
];

/** `open(text)` puts an example in the program; `fill(line)` puts a command in
 *  the command line without running it. */
export function createGuide(h, open, fill) {
  return h("details", {}, h("summary", {}, "Commands and examples"),
    h("p", { className: "note" }, "Zero is the front-left corner of the forming area, on the clamp plate. X and U go right, Y and V go back, Z and W go up. The top tool presses the sheet with negative Z. These are the Duet's own commands. Click one to put it in the command line."),
    h("table", { className: "commands" }, COMMANDS.map(([code, text, line]) => h("tr", {},
      h("td", {}, h("button", { type: "button", className: "link", title: line, onclick: () => fill(line) }, code)), h("td", {}, text)))),
    h("p", { className: "note" }, "On the real machine, M112 is the emergency stop command and M999 restarts the Duet after it. Use the red button on the machine in a real emergency."),
    h("h3", {}, "Example programs"),
    h("div", { className: "row" }, EXAMPLES.map((e) => h("button", { type: "button", title: e.note ?? "", onclick: () => open(e.text) }, e.name))));
}
