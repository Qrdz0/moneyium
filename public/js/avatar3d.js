// avatar3d.js: a blocky R6 avatar drawn with three.js (self-hosted at /vendor/three).
//
// Memory rules this file follows:
// - One renderer, one scene and one set of geometries/materials per avatar. Outfit changes only
//   recolor materials or toggle the hat's visibility, so nothing is allocated per change.
// - The render loop stops while the tab is hidden or the canvas is off screen.
// - dispose() stops the loop, disconnects observers, frees every geometry, material and the WebGL context.
import * as THREE from '/vendor/three/three.module.js';

// Classic Roblox body colors: bright yellow skin, bright blue torso, bright green legs.
const COLORS = { skin: 0xf5cd30, torso: 0x0d69ac, legs: 0xa4bd47, face: 0x1b1b1b };
const SPIN_RADIANS_PER_SECOND = 0.5;

// Items carry no color data, so each item gets a stable color from its asset id.
export function colorFor(item) {
  const key = String(item.asset_id ?? item.id ?? '');
  let hash = 0;
  for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  return new THREE.Color().setHSL(((hash >>> 0) % 360) / 360, 0.55, 0.45);
}

export async function fetchEquipped() {
  const res = await fetch('/api/user');
  if (!res.ok) throw new Error(res.status === 401 ? 'signed-out' : 'load-failed');
  const { user, inventory } = await res.json();
  return { user, inventory, equipped: inventory.filter(i => Number(i.is_wearing) === 1) };
}

export function createAvatar(container) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  } catch {
    return null; // no WebGL: caller shows a fallback
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.domElement.setAttribute('role', 'img');
  renderer.domElement.setAttribute('aria-label', '3D avatar');
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 100);
  camera.position.set(0, 4.2, 15);
  camera.lookAt(0, 3.1, 0);

  scene.add(new THREE.HemisphereLight(0xffffff, 0x2a2a2e, 1.6));
  const key = new THREE.DirectionalLight(0xffffff, 1.8);
  key.position.set(4, 8, 6);
  scene.add(key);

  // Geometries are shared between parts that have the same size.
  const geo = {
    limb: new THREE.BoxGeometry(1, 2, 1),
    torso: new THREE.BoxGeometry(2, 2, 1),
    head: new THREE.BoxGeometry(1.2, 1.2, 1.2),
    eye: new THREE.BoxGeometry(0.16, 0.24, 0.02),
    hat: new THREE.BoxGeometry(1.5, 0.55, 1.5),
  };
  const mat = {
    skin: new THREE.MeshStandardMaterial({ color: COLORS.skin, roughness: 0.7 }),
    torso: new THREE.MeshStandardMaterial({ color: COLORS.torso, roughness: 0.8 }),
    arms: new THREE.MeshStandardMaterial({ color: COLORS.skin, roughness: 0.7 }),
    legs: new THREE.MeshStandardMaterial({ color: COLORS.legs, roughness: 0.8 }),
    face: new THREE.MeshBasicMaterial({ color: COLORS.face }),
    hat: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5 }),
  };

  const body = new THREE.Group();
  const part = (g, m, x, y, z = 0) => {
    const mesh = new THREE.Mesh(g, m);
    mesh.position.set(x, y, z);
    body.add(mesh);
    return mesh;
  };
  part(geo.limb, mat.legs, -0.5, 1);
  part(geo.limb, mat.legs, 0.5, 1);
  part(geo.torso, mat.torso, 0, 3);
  part(geo.limb, mat.arms, -1.5, 3);
  part(geo.limb, mat.arms, 1.5, 3);
  part(geo.head, mat.skin, 0, 4.6);
  part(geo.eye, mat.face, -0.22, 4.7, 0.61);
  part(geo.eye, mat.face, 0.22, 4.7, 0.61);
  const hat = part(geo.hat, mat.hat, 0, 5.47);
  hat.visible = false;
  scene.add(body);

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const clock = new THREE.Clock();
  const render = () => renderer.render(scene, camera);
  const frame = () => {
    body.rotation.y += clock.getDelta() * SPIN_RADIANS_PER_SECOND;
    render();
  };

  // Spin only while the canvas is on screen and the tab is visible.
  let onScreen = true;
  const updateLoop = () => {
    const run = !reduceMotion && onScreen && document.visibilityState === 'visible';
    if (run) clock.getDelta(); // drop the time spent paused so the model doesn't jump
    renderer.setAnimationLoop(run ? frame : null);
  };
  const io = new IntersectionObserver(([entry]) => { onScreen = entry.isIntersecting; updateLoop(); });
  io.observe(container);
  document.addEventListener('visibilitychange', updateLoop);

  const resize = () => {
    const { clientWidth: w, clientHeight: h } = container;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    render();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(container);
  resize();
  updateLoop();

  let disposed = false;
  return {
    // Hats show a box above the head; shirts color the torso and arms; pants color the legs.
    setOutfit(items) {
      if (disposed) return;
      const first = cat => items.find(i => i.category === cat);
      const hatItem = first('Hats'), shirt = first('Shirts'), pants = first('Pants');
      hat.visible = Boolean(hatItem);
      if (hatItem) mat.hat.color.copy(colorFor(hatItem));
      mat.torso.color.set(shirt ? colorFor(shirt) : COLORS.torso);
      mat.arms.color.set(shirt ? colorFor(shirt) : COLORS.skin);
      mat.legs.color.set(pants ? colorFor(pants) : COLORS.legs);
      render();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      renderer.setAnimationLoop(null);
      io.disconnect();
      ro.disconnect();
      document.removeEventListener('visibilitychange', updateLoop);
      Object.values(geo).forEach(g => g.dispose());
      Object.values(mat).forEach(m => m.dispose());
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    },
  };
}
