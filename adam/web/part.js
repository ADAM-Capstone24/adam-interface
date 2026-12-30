/** The formed sheet of a file in 3D, from the heights the Pi works out (adam/part.py). */
import { h } from "./ui.js";

const THICK = 1.5;   // mm drawn; the real sheet is thinner than one can see

export function createPart() {
  const element = h("div", { className: "part" });
  let shown = "";
  let view = null;   // made the first time: three.js is large

  function fallback(file) {
    element.replaceChildren(file.preview
      ? h("img", { src: `/api/files/${file.id}/preview.png?v=${file.preview}`, alt: `Picture of ${file.name}` })
      : h("span", {}, file.report ? "No picture" : "Checking"));
  }

  async function show(file) {
    const key = `${file.id} ${file.preview} ${file.part}`;
    if (key === shown) return;
    shown = key;
    fallback(file);
    if (!file.part) return;
    try {
      const response = await fetch(`/api/files/${file.id}/part?v=${file.preview}`);
      if (!response.ok) return;
      const data = await response.arrayBuffer();
      view ??= await createView();
      if (key !== shown) return;   // another file was chosen meanwhile
      view.load(data);
      view.canvas.setAttribute("aria-label", `3D view of the sheet formed by ${file.name}`);
      element.replaceChildren(view.canvas, h("span", { className: "hint" }, "Drag to turn"));
      view.resize();
    } catch (e) { console.error(e); }   // the picture stays
  }

  async function createView() {
    const THREE = await import("./vendor/three.js");
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    const canvas = renderer.domElement;
    canvas.setAttribute("role", "img");
    const scene = new THREE.Scene();
    scene.add(new THREE.HemisphereLight(0xffffff, 0x7d858c, 1.7));
    for (const [x, y, z, strength] of [[-300, 250, 260, 2.2], [350, -300, 220, 0.7]]) {
      const light = new THREE.DirectionalLight(0xffffff, strength);
      light.position.set(x, y, z);
      scene.add(light);
    }
    const camera = new THREE.PerspectiveCamera(30, 1, 5, 6000);
    camera.up.set(0, 0, 1);
    const orbit = new THREE.OrbitControls(camera, canvas);
    orbit.enablePan = false;
    const material = new THREE.MeshStandardMaterial({ color: 0xc3cbd2, metalness: 0.25, roughness: 0.5, side: THREE.DoubleSide });
    let mesh = null;
    let waiting = false;
    const draw = () => {
      if (waiting) return;
      waiting = true;
      requestAnimationFrame(() => { waiting = false; renderer.render(scene, camera); });
    };
    orbit.addEventListener("change", draw);
    const resize = () => {
      const { clientWidth: w, clientHeight: t } = element;
      if (!w || !t || canvas.parentNode !== element) return;
      renderer.setSize(w, t, false);
      camera.aspect = w / t;
      camera.zoom = Math.min(1, camera.aspect / 1.35);   // a narrow view still shows the whole sheet
      camera.updateProjectionMatrix();
      draw();
    };
    new ResizeObserver(resize).observe(element);

    function load(data) {
      const [, , w, d] = new Int32Array(data, 0, 4);
      const z = new Int16Array(data, 16, w * d);
      const points = new Float32Array(w * d * 6);   // upper face, then lower face
      for (let i = 0; i < w * d; i++) {
        const [x, y] = [(i % w) - w / 2, Math.floor(i / w) - d / 2];
        points.set([x, y, z[i] / 100], i * 3);
        points.set([x, y, z[i] / 100 - THICK], (w * d + i) * 3);
      }
      const faces = [];
      const quad = (a, b, c, e) => faces.push(a, b, c, a, c, e);
      const under = w * d;
      for (let y = 0; y < d - 1; y++) {
        for (let x = 0; x < w - 1; x++) {
          const i = y * w + x;
          quad(i, i + 1, i + w + 1, i + w);
          quad(under + i, under + i + w, under + i + w + 1, under + i + 1);
        }
      }
      const upper = new THREE.BufferGeometry();
      upper.setAttribute("position", new THREE.BufferAttribute(points, 3));
      upper.setIndex(faces);
      upper.computeVertexNormals();
      const rim = [];
      const edge = (a, b) => rim.push(a, under + a, under + b, a, under + b, b);
      for (let x = 0; x < w - 1; x++) { edge(x, x + 1); edge((d - 1) * w + x + 1, (d - 1) * w + x); }
      for (let y = 0; y < d - 1; y++) { edge((y + 1) * w, y * w); edge(y * w + w - 1, (y + 1) * w + w - 1); }
      const side = new THREE.BufferGeometry();
      side.setAttribute("position", new THREE.BufferAttribute(new Float32Array(rim.flatMap((i) => [...points.subarray(i * 3, i * 3 + 3)])), 3));
      side.computeVertexNormals();
      if (mesh) { scene.remove(mesh); mesh.traverse((m) => m.geometry?.dispose()); }
      mesh = new THREE.Group();
      mesh.add(new THREE.Mesh(upper, material), new THREE.Mesh(side, material));
      scene.add(mesh);
      const reach = Math.hypot(w, d);
      camera.position.set(reach * 0.75, -reach * 1.05, reach * 1.2);
      orbit.minDistance = reach * 0.3;
      orbit.maxDistance = reach * 4;
      orbit.target.set(0, 0, 0);
      orbit.update();
      draw();
    }
    return { canvas, load, resize };
  }
  return { element, show };
}
