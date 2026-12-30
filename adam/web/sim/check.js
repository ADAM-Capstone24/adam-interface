/** The collision check of a whole file before it is printed. Runs apart from the
 *  page (a worker), reads the file as it arrives and keeps none of it, so length
 *  only costs time. It uses the same G-code reader and shapes as the page. */
import { createSimulator } from "./gcode.js";
import { createWalker, solidPairs } from "./precise.js";

onmessage = async ({ data: { url, solids, spread, options, add, tips, reach } }) => {
  try {
    const list = solidPairs(solids, spread);
    const walker = createWalker(list, (pose) => pose.map((v, i) => v + add[i]), tips, reach);
    const simulator = createSimulator(options);
    const follow = () => { const { points, lines } = simulator.take(); walker.feed(points, lines); };

    const response = await fetch(url);
    if (!response.ok) throw new Error("The file could not be read from the Pi");
    const total = Number(response.headers.get("content-length")) || 0;
    const reader = response.body.getReader();
    const text = new TextDecoder();
    let rest = "";
    let read = 0;
    let number = 0;
    let told = 0;
    for (;;) {
      const { done, value } = await reader.read();
      const lines = (rest + (done ? text.decode() : text.decode(value, { stream: true }))).split(/\r?\n/);
      rest = done ? "" : lines.pop();
      for (const line of lines) {
        simulator.line(line, number++);
        if (number % 2000 === 0) follow();
      }
      follow();
      if (done) break;
      read += value.length;
      if (total && performance.now() - told > 200) { told = performance.now(); postMessage({ progress: Math.min(1, read / total) }); }
    }
    postMessage({ done: true, gap: walker.gap, issues: simulator.issues(),
      hits: [...walker.hits.values()].map((h) => ({ a: solids.indexOf(h.a), b: solids.indexOf(h.b), where: h.where, line: h.line, pose: h.pose })) });
  } catch (e) {
    postMessage({ error: e.message });
  }
};
