/** What makes the model look like a CAD program: dark edges, cut-open views with
 *  hatched faces and the view cube. Drawing only; the collision test
 *  does not use any of it. */
import * as THREE from "../vendor/three.js";

export const EDGE = 0x23262b;
/** One cut plane. `at` is in CAD millimetres; what lies beyond it is removed. */
export function createSection(camera) {
  const plane = new THREE.Plane();
  const uniforms = { cutWorld: { value: camera.matrixWorld },
    cutAcross: { value: new THREE.Vector3() }, cutPitch: { value: 8 } };
  const lines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: EDGE }));
  lines.frustumCulled = false;
  lines.renderOrder = 2;
  const section = { axis: -1, at: 0, high: true, plane, lines };
  let store = new Float32Array(60000);

  /** A cut-open solid shows the inside of its far wall. Those pixels are painted
   *  with a hatch lying on the cut plane, so every solid looks filled. They are
   *  drawn after the outsides and marked, so that no edge is drawn over them. */
  const caps = new Map();
  function capMaterial(color) {
    const key = color.getHex();
    if (caps.has(key)) return caps.get(key);
    const material = new THREE.MeshBasicMaterial({ color, side: THREE.BackSide, clippingPlanes: [plane],
      stencilWrite: true, stencilRef: 1, stencilZPass: THREE.ReplaceStencilOp });
    material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, uniforms);
      shader.fragmentShader = `uniform mat4 cutWorld; uniform vec3 cutAcross; uniform float cutPitch;
        ${shader.fragmentShader}`.replace("#include <opaque_fragment>", `#include <opaque_fragment>
          vec3 cutPoint = -vClipPosition * clippingPlanes[0].w / dot(vClipPosition, clippingPlanes[0].xyz);
          float hatch = dot((cutWorld * vec4(cutPoint, 1.0)).xyz, cutAcross) / cutPitch;
          float ink = 1.0 - smoothstep(0.0, fwidth(hatch) * 1.3, abs(fract(hatch) - 0.5));
          gl_FragColor.rgb = mix(diffuse * 0.95 + 0.03, diffuse * 0.3, ink * 0.6);`);
    };
    caps.set(key, material);
    return material;
  }
  let shown = [];
  function fill(mesh) {
    let cap = mesh.userData.cap;
    if (!cap) {
      cap = mesh.userData.cap = new THREE.Mesh(mesh.geometry, capMaterial((mesh.userData.normal ?? mesh.material).color));
      cap.userData.isCap = true;
      cap.renderOrder = 1;
      cap.raycast = () => {};
      mesh.add(cap);
      cap.updateMatrixWorld();
    }
    cap.visible = true;
    shown.push(cap);
  }

  /** Put the cut on a material, or take it off. */
  section.apply = (material) => {
    const on = section.axis >= 0;
    material.clippingPlanes = on ? [plane] : null;
    if (material.isLineBasicMaterial) {
      material.stencilWrite = on;   // needed for the test below; the stencil itself is kept
      material.stencilRef = 1;
      material.stencilFunc = THREE.NotEqualStencilFunc;
    }
    material.needsUpdate = true;
  };

  section.place = () => {
    lines.visible = section.axis >= 0;
    if (!lines.visible) return;
    const sign = section.high ? -1 : 1;   // high: the upper side is taken away
    plane.normal.set(0, 0, 0).setComponent(section.axis, sign);
    plane.constant = -sign * section.at;
    uniforms.cutAcross.value.set(1, 1, 1).setComponent(section.axis, 0).normalize();
  };
  section.hides = (point) => section.axis >= 0 && plane.distanceToPoint(point) < -0.01;

  /** The outline of every cut solid, worked out from its triangles. */
  const box = new THREE.Box3();
  const local = new THREE.Plane();
  const back = new THREE.Matrix4();
  section.outline = (meshes, distance) => {
    for (const cap of shown) cap.visible = false;
    shown = [];
    if (section.axis < 0) return;
    uniforms.cutPitch.value = 2 ** Math.round(Math.log2(distance / 220));   // about the same on screen at any zoom
    let n = 0;
    for (const mesh of meshes) {
      const geometry = mesh.geometry;
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      if (!box.copy(geometry.boundingBox).applyMatrix4(mesh.matrixWorld).intersectsPlane(plane)) continue;
      if (!(mesh.userData.normal ?? mesh.material).transparent) fill(mesh);
      local.copy(plane).applyMatrix4(back.copy(mesh.matrixWorld).invert());
      const { x, y, z } = local.normal;
      const w = local.constant;
      const p = geometry.attributes.position.array;
      const index = geometry.index?.array;
      const count = index ? index.length : p.length / 3;
      const m = mesh.matrixWorld.elements;
      const put = (a, da, b, db) => {
        const k = da / (da - db);
        const [i, j, l] = [p[a] + (p[b] - p[a]) * k, p[a + 1] + (p[b + 1] - p[a + 1]) * k, p[a + 2] + (p[b + 2] - p[a + 2]) * k];
        store[n++] = m[0] * i + m[4] * j + m[8] * l + m[12];
        store[n++] = m[1] * i + m[5] * j + m[9] * l + m[13];
        store[n++] = m[2] * i + m[6] * j + m[10] * l + m[14];
      };
      for (let t = 0; t < count; t += 3) {
        const a = (index ? index[t] : t) * 3;
        const b = (index ? index[t + 1] : t + 1) * 3;
        const c = (index ? index[t + 2] : t + 2) * 3;
        const da = p[a] * x + p[a + 1] * y + p[a + 2] * z + w;
        const db = p[b] * x + p[b + 1] * y + p[b + 2] * z + w;
        const dc = p[c] * x + p[c + 1] * y + p[c + 2] * z + w;
        if ((da >= 0) === (db >= 0) && (db >= 0) === (dc >= 0)) continue;
        if (n + 6 > store.length) { const more = new Float32Array(store.length * 2); more.set(store); store = more; }
        if ((da >= 0) !== (db >= 0)) put(a, da, b, db);
        if ((db >= 0) !== (dc >= 0)) put(b, db, c, dc);
        if ((dc >= 0) !== (da >= 0)) put(c, dc, a, da);
      }
    }
    const old = lines.geometry.attributes.position;
    if (!old || old.array.length < n) {
      lines.geometry.dispose();
      lines.geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(new Float32Array(store.length), 3));
    }
    const position = lines.geometry.attributes.position;
    position.array.set(store.subarray(0, n));
    position.clearUpdateRanges();
    position.addUpdateRange(0, n);
    position.needsUpdate = true;
    lines.geometry.setDrawRange(0, n / 3);
  };
  return section;
}

/** Edges for parts that have none in their file. */
export function edgesOf(geometry) {
  const lines = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 25), new THREE.LineBasicMaterial({ color: EDGE }));
  lines.renderOrder = 2;
  return lines;
}

/** A cube that turns with the camera; click a face to look from there. */
export function createCube(h, camera, look) {
  const faces = { Front: [[1, 0, 0], [0, 0, -1], [0, -1, 0]], Back: [[-1, 0, 0], [0, 0, -1], [0, 1, 0]],
    Right: [[0, 1, 0], [0, 0, -1], [1, 0, 0]], Left: [[0, -1, 0], [0, 0, -1], [-1, 0, 0]],
    Top: [[1, 0, 0], [0, -1, 0], [0, 0, 1]], Bottom: [[1, 0, 0], [0, 1, 0], [0, 0, -1]] };
  const half = 30;
  const cube = h("div", { className: "cube" }, Object.entries(faces).map(([name, [right, down, out]]) => {
    const face = h("button", { type: "button", onclick: () => look(name), "aria-label": `Look from: ${name.toLowerCase()}` }, name);
    face.style.transform = `matrix3d(${[...right, 0, ...down, 0, ...out, 0, ...out.map((v) => v * half), 1]})`;
    return face;
  }));
  return { element: h("div", { className: "cubebox" }, cube), turn() {
    const e = camera.matrixWorldInverse.elements;
    cube.style.transform = `matrix3d(${[0, 4, 8].flatMap((i) => [e[i], -e[i + 1], e[i + 2], 0]).map((v) => v.toFixed(5))},0,0,0,1)`;
  } };
}
