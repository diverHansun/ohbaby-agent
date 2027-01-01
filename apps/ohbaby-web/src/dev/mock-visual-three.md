六张 3D 图，来回滚动时通常最多运行 4 张：

## 1. 截面

```visual three
<style>
  .card { box-sizing: border-box; display: flex; flex-wrap: wrap; overflow: hidden; }
  .card * { box-sizing: border-box; }
  .stage { position: relative; flex: 3 1 250px; min-width: 0; height: 280px; cursor: grab; touch-action: pan-y; user-select: none; -webkit-user-select: none; }
  .stage:active { cursor: grabbing; }
  .stage canvas { position: absolute; inset: 0; display: block; }
  .panel { flex: 1 1 190px; min-width: 0; display: flex; flex-direction: column; justify-content: center; }
  .panel p { margin: 0; }
  button { appearance: none; margin: 0; font: inherit; color: inherit; cursor: pointer; }
  .card { border-radius: 18px; background: linear-gradient(#1c4e8f22 1px, transparent 1px) 0 0 / 100% 20px, linear-gradient(90deg, #1c4e8f22 1px, transparent 1px) 0 0 / 20px 100%, #e6f0ff; color: #143a6b; font: 15px/1.6 system-ui, sans-serif; }
  .panel { gap: 12px; padding: 18px; }
  #shape { font-size: 26px; font-weight: 700; line-height: 1.2; }
  label { display: grid; gap: 4px; font-size: 13px; }
  input { -webkit-appearance: none; appearance: none; width: 100%; height: 32px; margin: 0; background: none; cursor: grab; }
  input::-webkit-slider-runnable-track { height: 4px; background: #143a6b; }
  input::-moz-range-track { height: 4px; background: #143a6b; }
  input::-webkit-slider-thumb { -webkit-appearance: none; width: 20px; height: 20px; margin-top: -8px; border: 3px solid #143a6b; background: #ff8a3c; transform: rotate(45deg); }
  input::-moz-range-thumb { width: 20px; height: 20px; border: 3px solid #143a6b; border-radius: 0; background: #ff8a3c; transform: rotate(45deg); }
  :focus-visible { outline: 3px solid #ff8a3c; outline-offset: -3px; }
</style>
<div class="card">
  <div class="stage" tabindex="0" role="group" aria-label="被平面切开的正方体，拖动或用方向键转动"></div>
  <div class="panel">
    <p>平面垂直于体对角线，移动它看截面。</p>
    <output id="shape"></output>
    <label>平面位置 <input id="cut" type="range" min="-2.6" max="2.6" step="0.1" value="0.4"></label>
  </div>
</div>
<script>
  const get = (id) => document.getElementById(id);
  const stage = document.querySelector(".stage");
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  stage.append(renderer.domElement);
  const scene = new THREE.Scene();
  const lamp = new THREE.DirectionalLight("#ffffff", 2.4);
  lamp.position.set(3, 5, 4);
  const sky = new THREE.HemisphereLight("#ffffff", "#8a8aa0", 1.6);
  scene.add(lamp, sky);
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  const view = { yaw: 0.6, pitch: 0.45, far: 7 };
  const render = () => {
    const flat = Math.cos(view.pitch) * view.far;
    camera.position.set(Math.sin(view.yaw) * flat, Math.sin(view.pitch) * view.far, Math.cos(view.yaw) * flat);
    camera.lookAt(0, 0, 0);
    renderer.render(scene, camera);
  };
  const turn = (x, y) => {
    view.yaw -= x;
    view.pitch = Math.max(-1.4, Math.min(1.4, view.pitch + y));
    render();
  };
  new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = stage;
    if (!width) return;
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.zoom = Math.min(1, camera.aspect);
    camera.updateProjectionMatrix();
    render();
  }).observe(stage);
  let last;
  stage.addEventListener("pointerdown", (event) => {
    stage.setPointerCapture(event.pointerId);
    last = event;
  });
  stage.addEventListener("pointermove", (event) => {
    if (!stage.hasPointerCapture(event.pointerId)) return;
    turn((event.clientX - last.clientX) * 0.01, (event.clientY - last.clientY) * 0.01);
    last = event;
  });
  stage.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: [0.15, 0], ArrowRight: [-0.15, 0], ArrowUp: [0, 0.15], ArrowDown: [0, -0.15] }[event.key];
    if (!step) return;
    event.preventDefault();
    turn(...step);
  });

  const normal = new THREE.Vector3(1, 1, 1).normalize();
  const plane = new THREE.Plane(normal.clone().negate(), 0);
  renderer.localClippingEnabled = true;
  const box = new THREE.BoxGeometry(2, 2, 2);
  const section = new THREE.Mesh(
    new THREE.BufferGeometry(),
    new THREE.MeshBasicMaterial({ color: "#ff8a3c", side: THREE.DoubleSide }),
  );
  scene.add(
    new THREE.Mesh(box, new THREE.MeshStandardMaterial({ color: "#6ea6f2", side: THREE.DoubleSide, clippingPlanes: [plane] })),
    new THREE.LineSegments(new THREE.EdgesGeometry(box), new THREE.LineBasicMaterial({ color: "#143a6b" })),
    section,
  );
  const right = new THREE.Vector3(1, -1, 0).normalize();
  const up = new THREE.Vector3().crossVectors(normal, right);
  const angle = (point) => Math.atan2(point.dot(up), point.dot(right));
  const cut = () => {
    const sum = Number(get("cut").value);
    plane.constant = sum / Math.sqrt(3);
    // Where x + y + z = sum meets the twelve edges; corners count once.
    const corners = new Map();
    for (const axis of [0, 1, 2]) for (const a of [-1, 1]) for (const b of [-1, 1]) {
      const c = sum - a - b;
      if (Math.abs(c) > 1.001) continue;
      const point = [a, b];
      point.splice(axis, 0, c);
      corners.set(point.map((n) => n.toFixed(2)).join(), new THREE.Vector3(...point));
    }
    const ring = [...corners.values()].sort((a, b) => angle(a) - angle(b));
    section.geometry.dispose();
    section.geometry = new THREE.BufferGeometry().setFromPoints(
      ring.slice(2).flatMap((point, index) => [ring[0], ring[index + 1], point]),
    );
    get("shape").textContent = ring.length === 3 ? "截面：三角形" : "截面：六边形";
    render();
  };
  get("cut").addEventListener("input", cut);
  cut();
</script>
```

## 2. 公转

```visual three
<style>
  .card { box-sizing: border-box; display: flex; flex-wrap: wrap; overflow: hidden; }
  .card * { box-sizing: border-box; }
  .stage { position: relative; flex: 3 1 250px; min-width: 0; height: 280px; cursor: grab; touch-action: pan-y; user-select: none; -webkit-user-select: none; }
  .stage:active { cursor: grabbing; }
  .stage canvas { position: absolute; inset: 0; display: block; }
  .panel { flex: 1 1 190px; min-width: 0; display: flex; flex-direction: column; justify-content: center; }
  .panel p { margin: 0; }
  button { appearance: none; margin: 0; font: inherit; color: inherit; cursor: pointer; }
  .card { border-radius: 28px; background: radial-gradient(circle at 20% 30%, #fff8 1px, transparent 2px) 0 0 / 90px 70px, radial-gradient(circle at 35% 50%, #2b2f63, #0c0d22 70%); color: #e8e6ff; font: 15px/1.6 system-ui, sans-serif; }
  .panel { gap: 16px; padding: 20px; }
  .line { display: flex; align-items: center; gap: 12px; }
  #move { flex: none; width: 58px; height: 32px; padding: 4px; border: 0; border-radius: 16px; background: #3b3f78; transition: background .2s; }
  #move::before { content: ""; display: block; width: 24px; height: 24px; border-radius: 50%; background: radial-gradient(circle at 65% 35%, #b9bdd6 0 4px, transparent 5px), #e9ebf7; transition: transform .2s; }
  #move[aria-checked="true"] { background: #f2a93b; }
  #move[aria-checked="true"]::before { transform: translateX(26px); }
  #days { font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; }
  :focus-visible { outline: 3px solid #f2a93b; outline-offset: 2px; }
  .stage:focus-visible { outline-offset: -3px; border-radius: 28px; }
</style>
<div class="card">
  <div class="stage" tabindex="0" role="group" aria-label="太阳、地球和月球，拖动或用方向键转动"></div>
  <div class="panel">
    <output id="days">第 0 天</output>
    <div class="line"><button id="move" role="switch" aria-checked="true" aria-labelledby="name"></button><span id="name">公转</span></div>
    <p>月球绕地球约 13 圈，地球才绕太阳一圈。</p>
  </div>
</div>
<script>
  const get = (id) => document.getElementById(id);
  const stage = document.querySelector(".stage");
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  stage.append(renderer.domElement);
  const scene = new THREE.Scene();
  const lamp = new THREE.DirectionalLight("#ffffff", 2.4);
  lamp.position.set(3, 5, 4);
  const sky = new THREE.HemisphereLight("#ffffff", "#8a8aa0", 1.6);
  scene.add(lamp, sky);
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  const view = { yaw: 0.6, pitch: 0.45, far: 7 };
  const render = () => {
    const flat = Math.cos(view.pitch) * view.far;
    camera.position.set(Math.sin(view.yaw) * flat, Math.sin(view.pitch) * view.far, Math.cos(view.yaw) * flat);
    camera.lookAt(0, 0, 0);
    renderer.render(scene, camera);
  };
  const turn = (x, y) => {
    view.yaw -= x;
    view.pitch = Math.max(-1.4, Math.min(1.4, view.pitch + y));
    render();
  };
  new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = stage;
    if (!width) return;
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.zoom = Math.min(1, camera.aspect);
    camera.updateProjectionMatrix();
    render();
  }).observe(stage);
  let last;
  stage.addEventListener("pointerdown", (event) => {
    stage.setPointerCapture(event.pointerId);
    last = event;
  });
  stage.addEventListener("pointermove", (event) => {
    if (!stage.hasPointerCapture(event.pointerId)) return;
    turn((event.clientX - last.clientX) * 0.01, (event.clientY - last.clientY) * 0.01);
    last = event;
  });
  stage.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: [0.15, 0], ArrowRight: [-0.15, 0], ArrowUp: [0, 0.15], ArrowDown: [0, -0.15] }[event.key];
    if (!step) return;
    event.preventDefault();
    turn(...step);
  });

  view.far = 9;
  view.pitch = 0.6;
  lamp.intensity = 0;
  sky.intensity = 0.35;
  const ball = (radius, material) => new THREE.Mesh(new THREE.SphereGeometry(radius, 40, 24), material);
  const ring = (radius, color) => {
    const points = Array.from({ length: 97 }, (_, i) => new THREE.Vector3(Math.cos(i * Math.PI / 48) * radius, 0, Math.sin(i * Math.PI / 48) * radius));
    return new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), new THREE.LineBasicMaterial({ color }));
  };
  const earth = new THREE.Group();
  const moon = ball(0.11, new THREE.MeshStandardMaterial({ color: "#d9dbe8" }));
  earth.add(ball(0.3, new THREE.MeshStandardMaterial({ color: "#4f9dff" })), ring(0.6, "#7478b8"), moon);
  scene.add(ball(0.7, new THREE.MeshBasicMaterial({ color: "#ffc14d" })), new THREE.PointLight("#fff2d0", 22), ring(2.3, "#4a4f92"), earth);
  let days = 0;
  let before = performance.now();
  const frame = (now) => {
    if (get("move").ariaChecked === "true") days += Math.min(50, now - before) * 0.02;
    before = now;
    const year = days / 365.25 * Math.PI * 2;
    const month = days / 27.3 * Math.PI * 2;
    earth.position.set(Math.cos(year) * 2.3, 0, -Math.sin(year) * 2.3);
    moon.position.set(Math.cos(month) * 0.6, 0, -Math.sin(month) * 0.6);
    get("days").textContent = "第 " + Math.floor(days) + " 天";
    render();
    requestAnimationFrame(frame);
  };
  get("move").addEventListener("click", (event) => {
    event.currentTarget.ariaChecked = String(event.currentTarget.ariaChecked !== "true");
  });
  requestAnimationFrame(frame);
</script>
```

## 3. 波纹

```visual three
<style>
  .card { box-sizing: border-box; display: flex; flex-wrap: wrap; overflow: hidden; }
  .card * { box-sizing: border-box; }
  .stage { position: relative; flex: 3 1 250px; min-width: 0; height: 280px; cursor: grab; touch-action: pan-y; user-select: none; -webkit-user-select: none; }
  .stage:active { cursor: grabbing; }
  .stage canvas { position: absolute; inset: 0; display: block; }
  .panel { flex: 1 1 190px; min-width: 0; display: flex; flex-direction: column; justify-content: center; }
  .panel p { margin: 0; }
  button { appearance: none; margin: 0; font: inherit; color: inherit; cursor: pointer; }
  .card { flex-direction: column; border-radius: 8px 40px; background: linear-gradient(#d6f5ec, #a8e0d5); color: #0d4a47; font: 15px/1.6 system-ui, sans-serif; }
  .stage { flex: none; width: 100%; height: 250px; }
  .panel { flex: none; gap: 6px; padding: 4px 24px 22px; }
  label { display: flex; justify-content: space-between; font-weight: 600; }
  input { -webkit-appearance: none; appearance: none; width: 100%; height: 34px; margin: 0; background: none; cursor: grab; }
  input::-webkit-slider-runnable-track { height: 18px; border-radius: 9px; background: #ffffffa8; box-shadow: inset 0 2px 4px #0d4a4733; }
  input::-moz-range-track { height: 18px; border-radius: 9px; background: #ffffffa8; box-shadow: inset 0 2px 4px #0d4a4733; }
  input::-webkit-slider-thumb { -webkit-appearance: none; width: 26px; height: 26px; margin-top: -4px; border-radius: 50% 50% 50% 4px; background: #0e8f87; }
  input::-moz-range-thumb { width: 26px; height: 26px; border: 0; border-radius: 50% 50% 50% 4px; background: #0e8f87; }
  :focus-visible { outline: 3px solid #0d4a47; outline-offset: -3px; border-radius: 12px; }
</style>
<div class="card">
  <div class="stage" tabindex="0" role="group" aria-label="水面上的波纹，拖动或用方向键转动"></div>
  <div class="panel">
    <label for="wave"><span>波长</span><output id="length"></output></label>
    <input id="wave" type="range" min="0.6" max="2.4" step="0.1" value="1.2">
  </div>
</div>
<script>
  const get = (id) => document.getElementById(id);
  const stage = document.querySelector(".stage");
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  stage.append(renderer.domElement);
  const scene = new THREE.Scene();
  const lamp = new THREE.DirectionalLight("#ffffff", 2.4);
  lamp.position.set(3, 5, 4);
  const sky = new THREE.HemisphereLight("#ffffff", "#8a8aa0", 1.6);
  scene.add(lamp, sky);
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  const view = { yaw: 0.6, pitch: 0.45, far: 7 };
  const render = () => {
    const flat = Math.cos(view.pitch) * view.far;
    camera.position.set(Math.sin(view.yaw) * flat, Math.sin(view.pitch) * view.far, Math.cos(view.yaw) * flat);
    camera.lookAt(0, 0, 0);
    renderer.render(scene, camera);
  };
  const turn = (x, y) => {
    view.yaw -= x;
    view.pitch = Math.max(-1.4, Math.min(1.4, view.pitch + y));
    render();
  };
  new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = stage;
    if (!width) return;
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.zoom = Math.min(1, camera.aspect);
    camera.updateProjectionMatrix();
    render();
  }).observe(stage);
  let last;
  stage.addEventListener("pointerdown", (event) => {
    stage.setPointerCapture(event.pointerId);
    last = event;
  });
  stage.addEventListener("pointermove", (event) => {
    if (!stage.hasPointerCapture(event.pointerId)) return;
    turn((event.clientX - last.clientX) * 0.01, (event.clientY - last.clientY) * 0.01);
    last = event;
  });
  stage.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: [0.15, 0], ArrowRight: [-0.15, 0], ArrowUp: [0, 0.15], ArrowDown: [0, -0.15] }[event.key];
    if (!step) return;
    event.preventDefault();
    turn(...step);
  });

  view.far = 8;
  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(4.6, 4.6, 56, 56).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: "#1fa79d", flatShading: true, roughness: 0.35, side: THREE.DoubleSide }),
  );
  scene.add(water);
  const points = water.geometry.attributes.position;
  const frame = (now) => {
    const length = Number(get("wave").value);
    for (let i = 0; i < points.count; i++) {
      const away = Math.hypot(points.getX(i), points.getZ(i));
      points.setY(i, 0.3 * Math.exp(-away * 0.35) * Math.sin((away / length - now / 1400) * Math.PI * 2));
    }
    points.needsUpdate = true;
    render();
    requestAnimationFrame(frame);
  };
  const show = () => { get("length").textContent = Number(get("wave").value).toFixed(1); };
  get("wave").addEventListener("input", show);
  show();
  requestAnimationFrame(frame);
</script>
```

## 4. 分子

```visual three
<style>
  .card { box-sizing: border-box; display: flex; flex-wrap: wrap; overflow: hidden; }
  .card * { box-sizing: border-box; }
  .stage { position: relative; flex: 3 1 250px; min-width: 0; height: 280px; cursor: grab; touch-action: pan-y; user-select: none; -webkit-user-select: none; }
  .stage:active { cursor: grabbing; }
  .stage canvas { position: absolute; inset: 0; display: block; }
  .panel { flex: 1 1 190px; min-width: 0; display: flex; flex-direction: column; justify-content: center; }
  .panel p { margin: 0; }
  button { appearance: none; margin: 0; font: inherit; color: inherit; cursor: pointer; }
  .card { flex-direction: row-reverse; border: 2px solid #5b2333; border-radius: 4px; background: #ffe9dc; color: #5b2333; font: 15px/1.6 Georgia, "Songti SC", serif; }
  .panel { gap: 0; padding: 14px 18px; }
  .panel button { display: flex; justify-content: space-between; padding: 12px 4px; border: 0; border-bottom: 1px solid #5b233355; background: none; text-align: left; transition: padding .15s; }
  .panel button:hover { padding-left: 10px; }
  .panel button[aria-pressed="true"] { padding-left: 14px; border-bottom: 3px solid #d1495b; font-weight: 700; }
  #angle { padding-top: 14px; font-style: italic; }
  :focus-visible { outline: 2px dashed #d1495b; outline-offset: -2px; }
</style>
<div class="card">
  <div class="stage" tabindex="0" role="group" aria-label="分子模型，拖动或用方向键转动"></div>
  <div class="panel">
    <button data-kind="water"><span>水</span><span>H₂O</span></button>
    <button data-kind="methane"><span>甲烷</span><span>CH₄</span></button>
    <button data-kind="dioxide"><span>二氧化碳</span><span>CO₂</span></button>
    <p id="angle" aria-live="polite"></p>
  </div>
</div>
<script>
  const get = (id) => document.getElementById(id);
  const stage = document.querySelector(".stage");
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  stage.append(renderer.domElement);
  const scene = new THREE.Scene();
  const lamp = new THREE.DirectionalLight("#ffffff", 2.4);
  lamp.position.set(3, 5, 4);
  const sky = new THREE.HemisphereLight("#ffffff", "#8a8aa0", 1.6);
  scene.add(lamp, sky);
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  const view = { yaw: 0.6, pitch: 0.45, far: 7 };
  const render = () => {
    const flat = Math.cos(view.pitch) * view.far;
    camera.position.set(Math.sin(view.yaw) * flat, Math.sin(view.pitch) * view.far, Math.cos(view.yaw) * flat);
    camera.lookAt(0, 0, 0);
    renderer.render(scene, camera);
  };
  const turn = (x, y) => {
    view.yaw -= x;
    view.pitch = Math.max(-1.4, Math.min(1.4, view.pitch + y));
    render();
  };
  new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = stage;
    if (!width) return;
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.zoom = Math.min(1, camera.aspect);
    camera.updateProjectionMatrix();
    render();
  }).observe(stage);
  let last;
  stage.addEventListener("pointerdown", (event) => {
    stage.setPointerCapture(event.pointerId);
    last = event;
  });
  stage.addEventListener("pointermove", (event) => {
    if (!stage.hasPointerCapture(event.pointerId)) return;
    turn((event.clientX - last.clientX) * 0.01, (event.clientY - last.clientY) * 0.01);
    last = event;
  });
  stage.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: [0.15, 0], ArrowRight: [-0.15, 0], ArrowUp: [0, 0.15], ArrowDown: [0, -0.15] }[event.key];
    if (!step) return;
    event.preventDefault();
    turn(...step);
  });

  view.far = 6;
  view.pitch = 0.2;
  const KINDS = {
    water: { angle: "104.5°", core: ["#d1495b", 0.5], outer: ["#fffaf5", 0.32], at: [[0.95, -0.73, 0], [-0.95, -0.73, 0]] },
    methane: { angle: "109.5°", core: ["#3c3744", 0.5], outer: ["#fffaf5", 0.32], at: [[0.7, 0.7, 0.7], [-0.7, -0.7, 0.7], [-0.7, 0.7, -0.7], [0.7, -0.7, -0.7]] },
    dioxide: { angle: "180°", core: ["#3c3744", 0.46], outer: ["#d1495b", 0.46], at: [[1.3, 0, 0], [-1.3, 0, 0]] },
  };
  const sphere = new THREE.SphereGeometry(1, 40, 24);
  const rod = new THREE.CylinderGeometry(0.1, 0.1, 1, 20);
  const group = new THREE.Group();
  scene.add(group);
  const atom = ([color, size], place) => {
    const mesh = new THREE.Mesh(sphere, new THREE.MeshStandardMaterial({ color, roughness: 0.4 }));
    mesh.scale.setScalar(size);
    mesh.position.copy(place);
    return mesh;
  };
  const show = (kind) => {
    const { angle, core, outer, at } = KINDS[kind];
    for (const mesh of group.children) mesh.material.dispose();
    group.clear();
    group.add(atom(core, new THREE.Vector3()));
    for (const place of at.map((point) => new THREE.Vector3(...point))) {
      const bond = new THREE.Mesh(rod, new THREE.MeshStandardMaterial({ color: "#c9a58f" }));
      bond.scale.y = place.length();
      bond.position.copy(place).multiplyScalar(0.5);
      bond.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), place.clone().normalize());
      group.add(bond, atom(outer, place));
    }
    for (const button of document.querySelectorAll("[data-kind]")) button.ariaPressed = String(button.dataset.kind === kind);
    get("angle").textContent = "键角 " + angle;
    render();
  };
  for (const button of document.querySelectorAll("[data-kind]")) button.addEventListener("click", () => show(button.dataset.kind));
  show("water");
</script>
```

## 5. 正多面体

```visual three
<style>
  .card { box-sizing: border-box; display: flex; flex-wrap: wrap; overflow: hidden; }
  .card * { box-sizing: border-box; }
  .stage { position: relative; flex: 3 1 250px; min-width: 0; height: 280px; cursor: grab; touch-action: pan-y; user-select: none; -webkit-user-select: none; }
  .stage:active { cursor: grabbing; }
  .stage canvas { position: absolute; inset: 0; display: block; }
  .panel { flex: 1 1 190px; min-width: 0; display: flex; flex-direction: column; justify-content: center; }
  .panel p { margin: 0; }
  button { appearance: none; margin: 0; font: inherit; color: inherit; cursor: pointer; }
  .card { border-radius: 24px; background: #ffd84d; color: #2a1a5e; font: 600 15px/1.5 system-ui, sans-serif; }
  .panel { gap: 14px; padding: 18px; }
  .tiles { display: flex; flex-wrap: wrap; gap: 8px; }
  .tiles button { width: 46px; height: 46px; padding: 0; border: 3px solid #2a1a5e; border-radius: 12px; background: #fff; box-shadow: 0 4px 0 #2a1a5e; font-weight: 800; transition: transform .1s, box-shadow .1s; }
  .tiles button:hover { background: #fff1b8; }
  .tiles button[aria-pressed="true"] { background: #6b3df5; color: #fff; transform: translateY(4px); box-shadow: 0 0 0 #2a1a5e; }
  #count { font-size: 17px; font-variant-numeric: tabular-nums; }
  :focus-visible { outline: 3px solid #6b3df5; outline-offset: 3px; }
  .stage:focus-visible { outline-offset: -4px; border-radius: 24px; }
</style>
<div class="card">
  <div class="stage" tabindex="0" role="group" aria-label="正多面体，拖动或用方向键转动"></div>
  <div class="panel">
    <p>选择面数：</p>
    <div class="tiles"></div>
    <output id="count"></output>
  </div>
</div>
<script>
  const get = (id) => document.getElementById(id);
  const stage = document.querySelector(".stage");
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  stage.append(renderer.domElement);
  const scene = new THREE.Scene();
  const lamp = new THREE.DirectionalLight("#ffffff", 2.4);
  lamp.position.set(3, 5, 4);
  const sky = new THREE.HemisphereLight("#ffffff", "#8a8aa0", 1.6);
  scene.add(lamp, sky);
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  const view = { yaw: 0.6, pitch: 0.45, far: 7 };
  const render = () => {
    const flat = Math.cos(view.pitch) * view.far;
    camera.position.set(Math.sin(view.yaw) * flat, Math.sin(view.pitch) * view.far, Math.cos(view.yaw) * flat);
    camera.lookAt(0, 0, 0);
    renderer.render(scene, camera);
  };
  const turn = (x, y) => {
    view.yaw -= x;
    view.pitch = Math.max(-1.4, Math.min(1.4, view.pitch + y));
    render();
  };
  new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = stage;
    if (!width) return;
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.zoom = Math.min(1, camera.aspect);
    camera.updateProjectionMatrix();
    render();
  }).observe(stage);
  let last;
  stage.addEventListener("pointerdown", (event) => {
    stage.setPointerCapture(event.pointerId);
    last = event;
  });
  stage.addEventListener("pointermove", (event) => {
    if (!stage.hasPointerCapture(event.pointerId)) return;
    turn((event.clientX - last.clientX) * 0.01, (event.clientY - last.clientY) * 0.01);
    last = event;
  });
  stage.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: [0.15, 0], ArrowRight: [-0.15, 0], ArrowUp: [0, 0.15], ArrowDown: [0, -0.15] }[event.key];
    if (!step) return;
    event.preventDefault();
    turn(...step);
  });

  view.far = 6;
  const SOLIDS = [
    [4, 4, 6, new THREE.TetrahedronGeometry(1.4)],
    [6, 8, 12, new THREE.BoxGeometry(1.7, 1.7, 1.7)],
    [8, 6, 12, new THREE.OctahedronGeometry(1.45)],
    [12, 20, 30, new THREE.DodecahedronGeometry(1.4)],
    [20, 12, 30, new THREE.IcosahedronGeometry(1.4)],
  ];
  const solid = new THREE.Mesh(SOLIDS[0][3], new THREE.MeshStandardMaterial({ color: "#7d55f7", flatShading: true, roughness: 0.5 }));
  const edges = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: "#2a1a5e" }));
  scene.add(solid, edges);
  const buttons = SOLIDS.map(([faces, corners, sides, geometry]) => {
    const button = document.createElement("button");
    button.textContent = faces;
    button.ariaLabel = "正" + faces + "面体";
    button.addEventListener("click", () => {
      solid.geometry = geometry;
      edges.geometry.dispose();
      edges.geometry = new THREE.EdgesGeometry(geometry);
      for (const other of buttons) other.ariaPressed = String(other === button);
      get("count").textContent = "顶点 " + corners + " − 棱 " + sides + " + 面 " + faces + " = 2";
      render();
    });
    return button;
  });
  document.querySelector(".tiles").append(...buttons);
  buttons[4].click();
</script>
```

## 6. 纽结

```visual three
<style>
  .card { box-sizing: border-box; display: flex; flex-wrap: wrap; overflow: hidden; }
  .card * { box-sizing: border-box; }
  .stage { position: relative; flex: 3 1 250px; min-width: 0; height: 280px; cursor: grab; touch-action: pan-y; user-select: none; -webkit-user-select: none; }
  .stage:active { cursor: grabbing; }
  .stage canvas { position: absolute; inset: 0; display: block; }
  .panel { flex: 1 1 190px; min-width: 0; display: flex; flex-direction: column; justify-content: center; }
  .panel p { margin: 0; }
  button { appearance: none; margin: 0; font: inherit; color: inherit; cursor: pointer; }
  .card { border: 1px solid #c6ff4a; background: #0b0d0a; color: #c6ff4a; font: 14px/1.6 ui-monospace, Menlo, monospace; }
  .panel { gap: 12px; padding: 18px; border-left: 1px dashed #c6ff4a66; }
  .step { display: grid; grid-template-columns: 1fr 40px 32px 40px; align-items: center; text-align: center; }
  .step span { text-align: left; }
  .step button { height: 40px; padding: 0; border: 1px solid #c6ff4a; background: none; font-size: 18px; transition: background .1s, color .1s; }
  .step button:hover { background: #c6ff4a2e; }
  .step button:active { background: #c6ff4a; color: #0b0d0a; }
  .step button:disabled { opacity: .3; cursor: default; }
  :focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
  .stage:focus-visible { outline-offset: -4px; }
</style>
<div class="card">
  <div class="stage" tabindex="0" role="group" aria-label="环面纽结，拖动或用方向键转动"></div>
  <div class="panel">
    <div class="step"><span>绕轴 p</span><button data-key="p" data-by="-1" aria-label="减少 p">−</button><output id="p"></output><button data-key="p" data-by="1" aria-label="增加 p">+</button></div>
    <div class="step"><span>绕管 q</span><button data-key="q" data-by="-1" aria-label="减少 q">−</button><output id="q"></output><button data-key="q" data-by="1" aria-label="增加 q">+</button></div>
    <p>p 和 q 互质时，是一根打了结的闭合曲线。</p>
  </div>
</div>
<script>
  const get = (id) => document.getElementById(id);
  const stage = document.querySelector(".stage");
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  stage.append(renderer.domElement);
  const scene = new THREE.Scene();
  const lamp = new THREE.DirectionalLight("#ffffff", 2.4);
  lamp.position.set(3, 5, 4);
  const sky = new THREE.HemisphereLight("#ffffff", "#8a8aa0", 1.6);
  scene.add(lamp, sky);
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  const view = { yaw: 0.6, pitch: 0.45, far: 7 };
  const render = () => {
    const flat = Math.cos(view.pitch) * view.far;
    camera.position.set(Math.sin(view.yaw) * flat, Math.sin(view.pitch) * view.far, Math.cos(view.yaw) * flat);
    camera.lookAt(0, 0, 0);
    renderer.render(scene, camera);
  };
  const turn = (x, y) => {
    view.yaw -= x;
    view.pitch = Math.max(-1.4, Math.min(1.4, view.pitch + y));
    render();
  };
  new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = stage;
    if (!width) return;
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.zoom = Math.min(1, camera.aspect);
    camera.updateProjectionMatrix();
    render();
  }).observe(stage);
  let last;
  stage.addEventListener("pointerdown", (event) => {
    stage.setPointerCapture(event.pointerId);
    last = event;
  });
  stage.addEventListener("pointermove", (event) => {
    if (!stage.hasPointerCapture(event.pointerId)) return;
    turn((event.clientX - last.clientX) * 0.01, (event.clientY - last.clientY) * 0.01);
    last = event;
  });
  stage.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: [0.15, 0], ArrowRight: [-0.15, 0], ArrowUp: [0, 0.15], ArrowDown: [0, -0.15] }[event.key];
    if (!step) return;
    event.preventDefault();
    turn(...step);
  });

  view.far = 7.5;
  const turns = { p: 2, q: 3 };
  const knot = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshNormalMaterial());
  scene.add(knot);
  const show = () => {
    knot.geometry.dispose();
    knot.geometry = new THREE.TorusKnotGeometry(1.15, 0.2, 260, 16, turns.p, turns.q);
    for (const button of document.querySelectorAll("[data-key]")) {
      const next = turns[button.dataset.key] + Number(button.dataset.by);
      button.disabled = next < 1 || next > 7;
    }
    get("p").textContent = turns.p;
    get("q").textContent = turns.q;
    render();
  };
  for (const button of document.querySelectorAll("[data-key]")) button.addEventListener("click", () => {
    turns[button.dataset.key] += Number(button.dataset.by);
    show();
  });
  show();
</script>
```

最后一段文字，用来检查滚动位置。
