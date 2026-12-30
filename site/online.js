/** The simulator on its own, without a Pi. The page is the same one the Pi shows;
 *  this file keeps in the browser what the Pi would keep. Nothing is sent. */
import { $, ask, h, segments, toast } from "./ui.js";
import { createSimulation } from "./sim/sim.js";

const NAMES = ["homeall.g", "homex.g", "homey.g", "homez.g", "homeu.g", "homev.g", "homew.g"];
const MAX_FEED = 3000;   // as max_feed in config/machine.toml

const stored = (key, normal) => {
  try { return JSON.parse(localStorage.getItem(`adam-online-${key}`)) ?? normal; } catch { return normal; }
};
function store(key, value) {
  try { localStorage.setItem(`adam-online-${key}`, JSON.stringify(value)); } catch { throw new Error("This browser has no room left to save it. Download it instead."); }
}

const defaults = await Promise.all(NAMES.map(async (name) => {
  const response = await fetch(new URL(`homing/${name}`, import.meta.url));
  return { name, text: response.ok ? await response.text() : "" };
}));
const scripts = () => {
  const own = stored("homing", {});
  return defaults.map((d) => ({ name: d.name, changed: d.name in own, text: own[d.name] ?? d.text }));
};

let files = stored("files", []);   // newest first: { id, name, size, text }
let simulation;
function keep(next) {
  store("files", next);
  files = next;
  simulation.files();
}

const values = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null));
const app = {
  online: true, h, toast, segments, ask,
  files: () => files,
  content: async (file) => file.text,
  maxFeed: () => MAX_FEED,
  loggedIn: () => true,
  get: async (path) => (path === "homing" ? scripts() : stored("calibration", { axes: {}, station: {} })),
  call: async (path, body) => {
    if (path === "homing") {
      const own = stored("homing", {});
      if (body.text === null) delete own[body.name]; else own[body.name] = body.text;
      store("homing", own);
      return scripts();
    }
    const next = { axes: Object.fromEntries(Object.entries(body.axes).map(([k, v]) => [k, values(v)])), station: values(body.station), tools: body.tools ?? {} };
    store("calibration", next);
    return next;
  },
  save(name, text) {
    try { keep([{ id: `${Date.now()}`, name, size: text.length, text }, ...files.filter((f) => f.name !== name)]); } catch (e) { return toast(e.message); }
    toast(`${name} saved in this browser`);
  },
  remove(file) { keep(files.filter((f) => f !== file)); },
  download(name, text) {
    const link = h("a", { href: URL.createObjectURL(new Blob([text], { type: "text/plain" })), download: /\.(gcode|g|nc|gc)$/i.test(name) ? name : `${name}.gcode` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  },
};

try {
  simulation = await createSimulation($("simulation"), app);
  simulation.show(true);
} catch (e) {
  console.error(e);
  $("simulation").replaceChildren(h("div", { className: "empty" }, `The 3D view could not start: ${e.message}`));
}
