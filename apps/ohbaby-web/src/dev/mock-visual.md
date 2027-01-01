## SVG

导数是切线的斜率：

```visual
<style>
  .lab { --tone: #c8402a; box-sizing: border-box; display: flex; flex-wrap: wrap; gap: 14px 28px; padding: clamp(16px, 4vw, 26px); border-radius: 20px; background: #fbf5ea; color: #2b2a33; font: 15px/1.6 system-ui, sans-serif; }
  .panel { flex: 1 1 200px; display: flex; flex-direction: column; justify-content: center; gap: 12px; }
  .panel p { margin: 0; color: #6f6557; }
  #slope { color: var(--tone); font-size: 28px; font-weight: 700; line-height: 1.2; font-variant-numeric: tabular-nums; }
  .row { display: flex; flex-wrap: wrap; gap: 10px; }
  .row button { appearance: none; margin: 0; padding: 10px 18px; border: 0; border-radius: 999px; background: #eee1c9; color: #2b2a33; font: inherit; font-weight: 600; cursor: pointer; transition: transform .15s, background .15s; }
  .row button:hover { background: #e4d3b3; }
  .row button:active { transform: scale(.95); }
  #play { background: #2b2a33; color: #fff; }
  #play:hover { background: #474554; }
  #play::before { content: ""; display: inline-block; margin-right: 8px; border: solid transparent; border-width: 5px 0 5px 9px; border-left-color: #ffc45c; }
  .plot { flex: 3 1 320px; min-width: 0; }
  svg { display: block; width: 100%; touch-action: none; }
  #curve { fill: #f4e7cf; stroke: #2b2a33; stroke-width: 3; stroke-linecap: round; }
  #tangent { stroke: var(--tone); stroke-width: 4; stroke-linecap: round; }
  #drop { stroke: var(--tone); stroke-width: 1.5; stroke-dasharray: 3 5; }
  #point { fill: var(--tone); stroke: var(--tone); stroke-opacity: .2; stroke-width: 16; cursor: grab; }
  #point:active { cursor: grabbing; }
  label { display: block; position: relative; }
  label i { position: absolute; left: 0; top: 4px; font-family: Georgia, serif; font-size: 17px; }
  #x, .ticks { box-sizing: border-box; width: calc(80% + 28px); margin: 0 0 0 calc(10% - 14px); padding: 0; }
  #x { -webkit-appearance: none; appearance: none; display: block; height: 36px; border: 0; border-radius: 18px; background: none; cursor: grab; }
  #x:active { cursor: grabbing; }
  #x::-webkit-slider-runnable-track { height: 10px; border-radius: 5px; background: linear-gradient(90deg, #2f62c9, #e8dac0, #c8402a); }
  #x::-moz-range-track { height: 10px; border-radius: 5px; background: linear-gradient(90deg, #2f62c9, #e8dac0, #c8402a); }
  #x::-webkit-slider-thumb { -webkit-appearance: none; box-sizing: border-box; width: 28px; height: 28px; margin-top: -9px; border: 7px solid var(--tone); border-radius: 50%; background: #fff; }
  #x::-moz-range-thumb { box-sizing: border-box; width: 28px; height: 28px; border: 7px solid var(--tone); border-radius: 50%; background: #fff; }
  .ticks { display: flex; justify-content: space-between; color: #6f6557; font-size: 12px; }
  .ticks span { width: 28px; text-align: center; }
  .lab :focus-visible { outline: 3px solid #2b2a33; outline-offset: 2px; }
</style>
<div class="lab">
  <div class="panel">
    <p>拖动滑块或图上的点，看切线怎样变化。</p>
    <output id="slope"></output>
    <div class="row">
      <button id="play">播放</button>
      <button id="reset">回到原点</button>
    </div>
  </div>
  <div class="plot">
    <svg viewBox="0 0 400 250" role="img" aria-label="抛物线和切线">
      <path id="curve"></path>
      <path d="M40 30V222M120 30V222M200 30V222M280 30V222M360 30V222M20 222H380" stroke="#2b2a33" stroke-opacity=".12"></path>
      <line id="drop" y2="250"></line>
      <line id="tangent"></line>
      <circle id="point" r="9"></circle>
    </svg>
    <label><i>x</i> <input id="x" type="range" min="-2" max="2" step="0.01" value="1"></label>
    <div class="ticks" aria-hidden="true"><span>−2</span><span>−1</span><span>0</span><span>1</span><span>2</span></div>
  </div>
</div>
<script>
  const get = (id) => document.getElementById(id);
  const svg = document.querySelector("svg");
  const px = (x) => 200 + x * 80;
  const py = (y) => 222 - y * 40;
  let playing = 0;
  get("curve").setAttribute("d", Array.from({ length: 81 }, (_, i) => {
    const x = -2 + i / 20;
    return (i ? "L" : "M") + px(x) + " " + py(x * x);
  }).join(""));
  const draw = () => {
    const x = Number(get("x").value);
    const line = get("tangent");
    const reach = 62 / Math.hypot(80, 80 * x);
    for (const [n, side] of [[1, -reach], [2, reach]]) {
      line.setAttribute("x" + n, px(x) + 80 * side);
      line.setAttribute("y" + n, py(x * x) - 80 * x * side);
    }
    get("point").setAttribute("cx", px(x));
    get("point").setAttribute("cy", py(x * x));
    get("drop").setAttribute("x1", px(x));
    get("drop").setAttribute("x2", px(x));
    get("drop").setAttribute("y1", py(x * x));
    get("slope").textContent = "斜率 " + (2 * x).toFixed(2);
    document.querySelector(".lab").style.setProperty("--tone", x < 0 ? "#2f62c9" : x > 0 ? "#c8402a" : "#6f6557");
  };
  const set = (x) => { get("x").value = x; draw(); };
  const stop = () => cancelAnimationFrame(playing);
  get("x").addEventListener("input", () => { stop(); draw(); });
  get("reset").addEventListener("click", () => { stop(); set(0); });
  get("play").addEventListener("click", () => {
    stop();
    const from = performance.now();
    const step = (now) => {
      const progress = Math.min(1, (now - from) / 2000);
      set(-2 + 4 * progress);
      if (progress < 1) playing = requestAnimationFrame(step);
    };
    playing = requestAnimationFrame(step);
  });
  get("point").addEventListener("pointerdown", (event) => {
    stop();
    event.target.setPointerCapture(event.pointerId);
  });
  get("point").addEventListener("pointermove", (event) => {
    if (!event.target.hasPointerCapture(event.pointerId)) return;
    const box = svg.getBoundingClientRect();
    set(((event.clientX - box.left) / box.width * 400 - 200) / 80);
  });
  draw();
</script>
```

## Canvas

```visual
<style>
  .stage { overflow: hidden; border-radius: 20px; background: #1b1838; color: #f6efff; font: 15px/1.6 system-ui, sans-serif; }
  canvas { display: block; width: 100%; height: 240px; touch-action: none; cursor: grab; background: radial-gradient(circle at 12% 22%, #fff 1.5px, transparent 2px), radial-gradient(circle at 31% 40%, #fff9 1px, transparent 2px), radial-gradient(circle at 68% 16%, #fffc 1px, transparent 2px), radial-gradient(circle at 88% 34%, #fff 1.5px, transparent 2px), linear-gradient(#1f1c47, #54418a 60%, #d97f78); }
  canvas:active { cursor: grabbing; }
  .bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 20px; padding: 14px 18px; }
  .bar p { margin: 0; }
  .bar button { appearance: none; margin: 0; padding: 10px 20px; border: 0; border-radius: 12px; background: #ffc95e; box-shadow: 0 4px 0 #b97a24; color: #2b1c3d; font: inherit; font-weight: 700; cursor: pointer; transition: transform .1s, box-shadow .1s; }
  .bar button:hover { background: #ffd680; }
  .bar button:active { transform: translateY(4px); box-shadow: 0 0 0 #b97a24; }
  .bar button:focus-visible { outline: 3px solid #fff; outline-offset: 3px; }
</style>
<div class="stage">
  <canvas role="img" aria-label="会弹跳的小球"></canvas>
  <div class="bar">
    <p>按住小球拖动，松手后它会落下。</p>
    <button>重新落下</button>
  </div>
</div>
<script>
  const canvas = document.querySelector("canvas");
  const pen = canvas.getContext("2d");
  const size = 22;
  const floor = 200;
  const ball = { x: 0, y: 30, speed: 0, squash: 0, held: false };
  let width = 0;
  const fit = () => {
    const next = canvas.clientWidth;
    if (next === width) return;
    ball.x = width ? ball.x / width * next : next / 2;
    width = next;
    canvas.width = width * devicePixelRatio;
    canvas.height = 240 * devicePixelRatio;
    pen.scale(devicePixelRatio, devicePixelRatio);
  };
  const oval = (color, x, y, rx, ry) => {
    pen.fillStyle = color;
    pen.beginPath();
    pen.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    pen.fill();
  };
  const frame = () => {
    fit();
    ball.squash *= 0.85;
    if (!ball.held) {
      ball.speed += 0.5;
      ball.y += ball.speed;
      if (ball.y > floor) {
        ball.y = floor;
        ball.squash = Math.min(0.3, ball.speed * 0.02);
        ball.speed *= -0.75;
      }
    }
    pen.clearRect(0, 0, width, 240);
    pen.fillStyle = "#2c2450";
    pen.fillRect(0, floor + size - 4, width, 24);
    oval("#0006", ball.x, floor + size + 2, size * (0.4 + 0.7 * ball.y / floor), 4);
    if (ball.held) {
      pen.strokeStyle = "#ffe3a8";
      pen.setLineDash([3, 7]);
      pen.beginPath();
      pen.moveTo(ball.x, ball.y);
      pen.lineTo(ball.x, floor + size);
      pen.stroke();
    }
    const wide = size * (1 + ball.squash);
    const tall = size * (1 - ball.squash);
    const middle = ball.y + size - tall;
    oval("#ffc95e", ball.x, middle, wide, tall);
    oval("#fff3cf", ball.x - wide * 0.35, middle - tall * 0.4, wide * 0.22, tall * 0.16);
    requestAnimationFrame(frame);
  };
  const move = (event) => {
    const box = canvas.getBoundingClientRect();
    ball.x = Math.max(size, Math.min(width - size, event.clientX - box.left));
    ball.y = Math.max(size, Math.min(floor, event.clientY - box.top));
    ball.speed = 0;
  };
  canvas.addEventListener("pointerdown", (event) => {
    canvas.setPointerCapture(event.pointerId);
    ball.held = true;
    move(event);
  });
  canvas.addEventListener("pointermove", (event) => { if (ball.held) move(event); });
  for (const end of ["pointerup", "pointercancel"]) canvas.addEventListener(end, () => { ball.held = false; });
  document.querySelector("button").addEventListener("click", () => { ball.y = 30; ball.speed = 0; });
  frame();
</script>
```

## Three.js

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

## 高度

点按钮 1.5 秒后高度改变：

```visual
<style>
  section { padding: 16px; border-radius: 20px; background: #dff1ea; color: #12453a; font: 600 15px/1.6 system-ui, sans-serif; }
  button { appearance: none; margin: 0 0 14px; padding: 10px 20px; border: 2px solid #12453a; border-radius: 999px; background: #fff; color: inherit; font: inherit; cursor: pointer; transition: background .15s, color .15s; }
  button:hover { background: #c3e5d8; }
  button:active { background: #12453a; color: #fff; }
  button:focus-visible { outline: 3px solid #e08a2e; outline-offset: 2px; }
  div { display: grid; place-content: center; border-radius: 12px; background: repeating-linear-gradient(#8fd0b9 0 38px, #7cc3aa 38px 40px); font-size: 24px; }
</style>
<section>
  <button>改变高度</button>
  <div style="height: 320px">320px</div>
</section>
<script>
  const box = document.querySelector("div");
  document.querySelector("button").addEventListener("click", () => {
    setTimeout(() => {
      box.style.height = box.style.height === "320px" ? "80px" : "320px";
      box.textContent = box.style.height;
    }, 1500);
  });
</script>
```

内容比一屏还高，停在 720 像素：

```visual
<style>
  div, p { margin: 0; color: #3c2a5e; font: 600 15px/1.6 system-ui, sans-serif; }
  div { display: grid; place-content: center; height: 100vh; border-radius: 20px 20px 0 0; background: linear-gradient(#e9e0fb, #f9d9d3); font-size: 28px; }
  p { padding: 14px 18px; border-radius: 0 0 20px 20px; background: #f3bfb5; }
</style>
<div>100vh</div>
<p>再加一行</p>
```

## 出错

启动时出错，显示源码和原因：

```visual
<p>不会显示</p>
<script>
  missingFunction();
</script>
```

操作时出错：

```visual
<style>
  section { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px 20px; padding: 18px; border-radius: 20px; background: #fde8e4; color: #5c1f1a; font: 15px/1.6 system-ui, sans-serif; }
  p { margin: 0; }
  button { appearance: none; margin: 0; padding: 10px 20px; border: 0; border-radius: 12px; background: #b8372b; color: #fff; font: inherit; font-weight: 600; cursor: pointer; transition: transform .15s, background .15s; }
  button:hover { background: #9c2b20; }
  button:active { transform: rotate(-3deg) scale(.96); }
  button:focus-visible { outline: 3px solid #5c1f1a; outline-offset: 3px; }
</style>
<section>
  <p>点按钮后图保留，下方出现原因。</p>
  <button onclick="missingHandler()">点我出错</button>
</section>
```

对照用的 Mermaid 和普通代码块：

```mermaid
flowchart LR
  A[提问] --> B[回答] --> C[画图]
```

```ts
const answer = 42;
```
