/**
 * gatewayEffects.js —— 网关 JSON 指令特效层（纯增量模块）
 *
 * 隔离设计：不修改、不依赖页面原有的大脸表情 / 积分 / 主渲染逻辑。
 *   · 自带一块透明覆盖 canvas（pointer-events:none），不会拦截原有交互。
 *   · 全部状态挂在 window.__gateway 单一命名空间下，不污染全局作用域。
 *   · 若想并入主场景：在本模块加载后调用
 *       window.__gateway.attach({ scene, camera, renderer })
 *     即可，本模块不再自建 canvas。
 *
 * 接入：在 index.html 的 </body> 前（且在 three 的 importmap 之后）加一行：
 *   <script type="module" src="./gatewayEffects.js"></script>
 * 也可在加载前配置：  <script>window.__gatewayConfig = { wsUrl: 'ws://...' };</script>
 *
 * 支持的指令（网关下发 JSON 字符串）：
 *   { "action": "show_butterfly" }
 *   { "action": "show_butterfly", "color": "#ff8a3d", "particle": false, "duration": 8000 }
 *   { "action": "show_butterfly", "color": "#3df0ff", "particle": true,  "count": 1200, "duration": 6000 }
 *   { "action": "rain_effect" }                                // 开启雨滴 + 坠落蝴蝶
 *   { "action": "rain_effect", "enabled": true,  "seconds": 6 } // 开，6 秒后自动停
 *   { "action": "rain_effect", "enabled": false }               // 关闭
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const NS = (window.__gateway = window.__gateway || {});

/* ----------------------------- 配置 ----------------------------- */
const CFG = Object.assign(
  {
    wsUrl: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname}:8080/gateway`,
    modelUrl: 'models/butterfly.glb',
    butterflyColor: 0xff8a3d,   // 默认蝴蝶颜色
    butterflyScale: 0.6,        // glb 归一化后的目标尺寸（米）
    particleCount: 1500,        // 粒子蝴蝶默认粒子数
    rainCount: 3000,            // 雨滴粒子数
    fallButterflyCount: 40,     // 雨中坠落蝴蝶数量
    autoConnect: true,
  },
  window.__gatewayConfig || {},
);

NS.actors = NS.actors || [];        // 活动特效对象列表：{ update(dt, now), dispose() }
NS.modelPromise = NS.modelPromise || null;
NS._butterflyActors = NS._butterflyActors || []; // 常驻蝴蝶 actor，用于上限控制与雨效暂停
NS._rainActive = false;
const MAX_BUTTERFLIES = 2;          // 同屏最多保留的蝴蝶数量

// 清理旧蝴蝶，使同屏不超过 keep 只
function clearButterflies(keep = 0) {
  while (NS._butterflyActors.length > keep) {
    const a = NS._butterflyActors.shift();
    a.dead = true; // updateActors 会负责 remove + dispose
  }
}

/* ----------------------------- 场景 ----------------------------- */
function ensureScene() {
  if (NS.attached || NS.scene) return;

  const canvas = document.createElement('canvas');
  canvas.style.cssText =
    'position:fixed;left:0;top:0;width:100%;height:100%;' +
    'pointer-events:none;z-index:50;display:block;';
  document.body.appendChild(canvas);

  NS.renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  NS.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  NS.renderer.setSize(window.innerWidth, window.innerHeight);
  NS.renderer.outputColorSpace = THREE.SRGBColorSpace;

  NS.scene = new THREE.Scene();
  NS.camera = new THREE.PerspectiveCamera(
    60, window.innerWidth / window.innerHeight, 0.1, 200,
  );
  NS.camera.position.set(0, 1.4, 6);

  NS.scene.add(new THREE.AmbientLight(0xffffff, 1.1));
  const dir = new THREE.DirectionalLight(0xffffff, 1.6);
  dir.position.set(3, 5, 4);
  NS.scene.add(dir);

  NS.clock = new THREE.Clock();
  NS.renderer.setAnimationLoop(animate);

  window.addEventListener('resize', () => {
    if (!NS.camera || !NS.renderer) return;
    NS.camera.aspect = window.innerWidth / window.innerHeight;
    NS.camera.updateProjectionMatrix();
    NS.renderer.setSize(window.innerWidth, window.innerHeight);
  });
}

/** 并入主渲染器：传入 { scene, camera, renderer } 后本模块不再自建 canvas。 */
NS.attach = function attach({ scene, camera, renderer }) {
  NS.attached = true;
  NS.scene = scene;
  NS.camera = camera;
  NS.renderer = renderer;
  NS.clock = NS.clock || new THREE.Clock();
  if (renderer && renderer.setAnimationLoop && !NS._loopBound) {
    NS._loopBound = true;
    const orig = renderer.setAnimationLoop;
    // 主循环若已存在，这里只追加一次帧回调；否则接管。
    if (renderer.__gatewayHooked) return;
    renderer.__gatewayHooked = true;
  }
  // 用共享时钟每帧更新本模块特效（主场景的渲染由主循环负责）
  let raf = () => {
    const dt = Math.min(NS.clock.getDelta(), 0.05);
    updateActors(dt, performance.now());
    NS._rafId = requestAnimationFrame(raf);
  };
  NS._rafId = requestAnimationFrame(raf);
};

function animate() {
  if (!NS.scene) return;
  const dt = Math.min(NS.clock.getDelta(), 0.05);
  updateActors(dt, performance.now());
  NS.renderer.render(NS.scene, NS.camera);
}

function updateActors(dt, now) {
  for (let i = NS.actors.length - 1; i >= 0; i--) {
    const a = NS.actors[i];
    if (a.update) a.update(dt, now);
    if (a.dead) {
      if (a.dispose) a.dispose();
      NS.actors.splice(i, 1);
      NS._butterflyActors = NS._butterflyActors.filter((x) => x !== a);
    }
  }
}

function addActor(actor) { NS.actors.push(actor); }

/* ----------------------- show_butterfly：glb ----------------------- */
function loadModel() {
  if (!NS.modelPromise) {
    NS.modelPromise = new Promise((resolve) => {
      new GLTFLoader().load(
        CFG.modelUrl,
        (gltf) => resolve(gltf),
        undefined,
        (err) => {
          console.error('[gateway] butterfly.glb 加载失败：', CFG.modelUrl, err);
          resolve(null);
        },
      );
    });
  }
  return NS.modelPromise;
}

function spawnModelButterfly(gltf, color, opts) {
  const model = gltf.scene.clone(true);

  // 归一化尺寸：让不同来源的 glb 都保持合适大小
  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  const scale = CFG.butterflyScale / Math.max(size.x, size.y, size.z);
  model.scale.multiplyScalar(scale);
  model.position.sub(box.getCenter(new THREE.Vector3()).multiplyScalar(scale));

  // 默认保留模型原有贴图与材质色；仅 opts.tint === true 时才做乘法染色（不破坏 Tripo 原彩贴图）
  if (opts.tint === true) {
    model.traverse((o) => {
      if (o.isMesh && o.material) {
        const list = Array.isArray(o.material) ? o.material : [o.material];
        o.material = list.map((m) => {
          const c = m.clone();
          if ('color' in c) c.color.multiply(color);
          return c;
        });
      }
    });
  }

  let mixer = null;
  if (gltf.animations && gltf.animations.length) {
    mixer = new THREE.AnimationMixer(model);
    gltf.animations.forEach((clip) => mixer.clipAction(clip).play());
  }

  const root = new THREE.Group();
  root.add(model);
  root.position.set(4, 1.4, 0);
  NS.scene.add(root);

  const start = performance.now();
  const duration = opts.duration || 0; // 0 = 常驻
  clearButterflies(MAX_BUTTERFLIES - 1); // 先腾位置，保证同屏不超过上限
  const actor = {
    isButterfly: true,
    obj: root,
    update(dt) {
      // 雨效开启时默认隐藏常驻蝴蝶，避免与雨中坠落蝶重叠（opts.pauseButterfly=false 可关闭）
      if (NS._rainActive && opts.pauseButterfly !== false) {
        root.visible = false;
        return;
      }
      root.visible = true;
      const t = (performance.now() - start) / 1000;
      root.position.x = Math.sin(t * 0.8) * 1.8;
      root.position.y = 1.5 + Math.sin(t * 1.6) * 0.3;
      root.position.z = Math.cos(t * 0.5) * 1.2;
      const tx = root.position.x + Math.cos(t * 0.8);
      root.lookAt(tx, root.position.y, root.position.z);
      root.rotateZ(Math.sin(t * 2) * 0.3);
      if (mixer) mixer.update(dt);
      if (duration && performance.now() - start > duration) {
        NS.scene.remove(root);
        this.dead = true;
      }
    },
    dispose() {
      model.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) {
          (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => m.dispose());
        }
      });
    },
  };
  NS._butterflyActors.push(actor);
  addActor(actor);
}

/* ------------------- show_butterfly：粒子蝴蝶 ------------------- */
// 经典蝴蝶曲线（r = e^cos t - 2cos4t - sin^5(t/12)）
function makeParticleButterflyGeometry(count, color) {
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const base = color.clone();
  for (let i = 0; i < count; i++) {
    const t = (i / count) * 12 * Math.PI + Math.random() * 0.05;
    const r = Math.exp(Math.cos(t)) - 2 * Math.cos(4 * t) - Math.pow(Math.sin(t / 12), 5);
    let x = Math.sin(t) * r;
    let y = Math.cos(t) * r;
    x = x * 0.18 + (Math.random() - 0.5) * 0.05;
    y = y * 0.18 + (Math.random() - 0.5) * 0.05;
    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = (Math.random() - 0.5) * 0.08;
    const c = base.clone().offsetHSL(0, 0, (Math.random() - 0.5) * 0.25);
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return g;
}

function spawnParticleButterfly(color, opts) {
  const count = opts.count || CFG.particleCount;
  const geo = makeParticleButterflyGeometry(count, color);
  const mat = new THREE.PointsMaterial({
    size: 0.03,
    vertexColors: true,
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    sizeAttenuation: true,
  });
  const points = new THREE.Points(geo, mat);
  points.position.set(0, 1.6, 0);
  NS.scene.add(points);

  const start = performance.now();
  const duration = opts.duration || 0;
  clearButterflies(MAX_BUTTERFLIES - 1); // 先腾位置，保证同屏不超过上限
  const actor = {
    isButterfly: true,
    obj: points,
    update() {
      if (NS._rainActive && opts.pauseButterfly !== false) {
        points.visible = false;
        return;
      }
      points.visible = true;
      const t = (performance.now() - start) / 1000;
      points.rotation.y = t * 0.6;
      points.position.y = 1.6 + Math.sin(t * 1.4) * 0.25;
      points.scale.y = 1 + Math.sin(t * 8) * 0.25; // 模拟扇翅
      if (duration && performance.now() - start > duration) {
        NS.scene.remove(points);
        this.dead = true;
      }
    },
    dispose() { geo.dispose(); mat.dispose(); },
  };
  NS._butterflyActors.push(actor);
  addActor(actor);
}

NS.showButterfly = function showButterfly(opts = {}) {
  ensureScene();
  const color = new THREE.Color(opts.color ?? CFG.butterflyColor);
  if (opts.particle) {
    spawnParticleButterfly(color, opts);
    return;
  }
  loadModel().then((gltf) => {
    if (gltf) {
      spawnModelButterfly(gltf, color, opts);
    } else {
      console.warn('[gateway] GLB 加载失败，回退到粒子蝴蝶：', CFG.modelUrl);
      spawnParticleButterfly(color, opts); // 加载失败兜底，保证 demo 不断特效
    }
  });
};

/* ----------------------- rain_effect：雨 + 坠落蝶 ----------------------- */
NS.rain = NS.rain || null;

function makeStreakTexture() {
  const c = document.createElement('canvas');
  c.width = 8; c.height = 32;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 32);
  g.addColorStop(0, 'rgba(190,220,255,0)');
  g.addColorStop(0.4, 'rgba(190,220,255,0.95)');
  g.addColorStop(1, 'rgba(140,190,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(3, 0, 2, 32);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeButterflySpriteTexture(color) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 64, 64);
  ctx.fillStyle = color.getStyle();
  ctx.globalAlpha = 0.9;
  ctx.beginPath();
  ctx.ellipse(21, 32, 13, 19, -0.5, 0, Math.PI * 2);
  ctx.ellipse(43, 32, 13, 19, 0.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.fillStyle = 'rgba(20,20,30,0.7)';
  ctx.fillRect(30, 22, 4, 20);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createRain() {
  const count = CFG.rainCount;
  const positions = new Float32Array(count * 3);
  const speeds = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    positions[i * 3] = (Math.random() - 0.5) * 14;
    positions[i * 3 + 1] = Math.random() * 10;
    positions[i * 3 + 2] = (Math.random() - 0.5) * 14;
    speeds[i] = 9 + Math.random() * 8;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const mat = new THREE.PointsMaterial({
    size: 0.08,
    map: makeStreakTexture(),
    color: 0xbcd4ff,
    transparent: true,
    opacity: 0.7,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    sizeAttenuation: true,
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;

  // 坠落蝴蝶（Sprite 池）
  const butterflies = [];
  const palette = [0xff8a3d, 0x3df0ff, 0xffd166, 0xef476f];
  for (let i = 0; i < CFG.fallButterflyCount; i++) {
    const tex = makeButterflySpriteTexture(new THREE.Color(palette[i % palette.length]));
    const mat2 = new THREE.SpriteMaterial({ map: tex, transparent: true, opacity: 0.85, depthWrite: false });
    const sp = new THREE.Sprite(mat2);
    resetFallButterfly(sp, true);
    points.add(sp); // 挂在雨滴组下，整体统一显隐
    butterflies.push({
      sprite: sp,
      vy: -(2 + Math.random() * 2.5),
      sway: Math.random() * Math.PI * 2,
      swaySpeed: 1 + Math.random() * 2,
      rotSpeed: (Math.random() - 0.5) * 1.2, // 旋转幅度收敛，避免太乱
      baseX: sp.position.x,
    });
  }

  return { points, positions, speeds, positionAttr: geo.attributes.position, butterflies, running: true };
}

function resetFallButterfly(sp, initial = false) {
  sp.position.set((Math.random() - 0.5) * 14, initial ? Math.random() * 10 : 10 + Math.random() * 4, (Math.random() - 0.5) * 14);
  const s = 0.35 + Math.random() * 0.4;
  sp.scale.set(s, s, 1);
}

NS.setRain = function setRain(enabled = true, seconds = 0) {
  ensureScene();
  NS._rainActive = enabled; // 供蝴蝶 actor 判断是否暂停

  if (!NS.rain) {
    NS.rain = createRain();
    NS.scene.add(NS.rain.points);
  }
  NS.rain.points.visible = enabled;
  NS.rain.running = enabled;

  // 关闭时清理计时器，避免遗留
  if (NS._rainTimer) { clearTimeout(NS._rainTimer); NS._rainTimer = null; }
  if (enabled && seconds > 0) {
    NS._rainTimer = setTimeout(() => NS.setRain(false), seconds * 1000);
  }

  // update actor 只注册一次（NS.rain.actorAdded 标记），防止反复开关导致 NS.actors 无限膨胀
  if (enabled && !NS.rain.actorAdded) {
    NS.rain.actorAdded = true;
    const r = NS.rain;
    addActor({
      update(dt) {
        if (!r.running) return;
        for (let i = 0; i < CFG.rainCount; i++) {
          const ix = i * 3;
          const iy = ix + 1;
          r.positions[iy] -= r.speeds[i] * dt;
          r.positions[ix] += dt * 0.5; // 微风
          if (r.positions[iy] < 0) {
            r.positions[ix] = (Math.random() - 0.5) * 14; // 强制落在 [-7, 7]
            r.positions[iy] = 10;
            r.positions[ix + 2] = (Math.random() - 0.5) * 14;
          } else if (r.positions[ix] > 7) {
            r.positions[ix] = -7;
          } else if (r.positions[ix] < -7) {
            r.positions[ix] = 7;
          }
        }
        r.positionAttr.needsUpdate = true;

        const now = performance.now() / 1000;
        for (const b of r.butterflies) {
          b.sprite.position.y += b.vy * dt;
          b.sprite.position.x = b.baseX + Math.sin(now * b.swaySpeed + b.sway) * 0.6;
          b.sprite.material.rotation += b.rotSpeed * dt;
          if (b.sprite.position.y < -1) resetFallButterfly(b.sprite);
        }
      },
    });
  }
};

/* ----------------------------- 指令分发 ----------------------------- */
NS.handle = function handle(raw) {
  let msg;
  try {
    msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    console.warn('[gateway] 非 JSON 消息：', raw);
    return;
  }
  console.info('[gateway] handle:', msg.action, msg);
  switch (msg.action) {
    case 'show_butterfly':
      NS.showButterfly(msg);
      break;
    case 'rain_effect':
      NS.setRain(msg.enabled !== false, Number(msg.seconds) || 0);
      break;
    default:
      console.warn('[gateway] 未知指令：', msg);
  }
};

/* ----------------------------- WebSocket ----------------------------- */
let reconnectDelay = 500;

function connect() {
  const ws = new WebSocket(CFG.wsUrl);
  NS.ws = ws;
  ws.onopen = () => {
    reconnectDelay = 500;
    console.info('[gateway] 已连接：', CFG.wsUrl);
  };
  ws.onmessage = (e) => NS.handle(e.data);
  ws.onclose = () => {
    if (NS._destroyed) return; // destroy() 主动关闭时不再重连
    console.warn('[gateway] 连接断开，' + (reconnectDelay / 1000).toFixed(1) + 's 后重连');
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 8000);
  };
  ws.onerror = (e) => {
    console.error('[gateway] WebSocket 连接错误，请确认网关路由路径为 /gateway：', CFG.wsUrl, e);
    ws.close();
  };
}
NS.connect = connect;

/** 全局清理：停止雨效、关闭 ws、移除自建 canvas、释放所有 actors。 */
NS.destroy = function destroy() {
  NS._destroyed = true;
  NS._rainActive = false;

  // 停雨并清计时器
  NS.setRain(false);
  if (NS._rainTimer) { clearTimeout(NS._rainTimer); NS._rainTimer = null; }

  // 关闭 ws（onclose 会因 _destroyed 跳过重连）
  if (NS.ws) { try { NS.ws.close(); } catch (e) { /* noop */ } NS.ws = null; }

  // 释放全部特效对象
  for (const a of NS.actors) { if (a.dispose) a.dispose(); }
  NS.actors.length = 0;
  NS._butterflyActors.length = 0;

  // 取消自建的动画帧
  if (NS._rafId) { cancelAnimationFrame(NS._rafId); NS._rafId = null; }

  // 仅当 canvas 是本模块自建时才移除（attached 模式不归本模块管）
  if (NS.renderer && !NS.attached) {
    NS.renderer.setAnimationLoop(null);
    const canvas = NS.renderer.domElement;
    if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
    NS.renderer.dispose();
  }

  NS.rain = null;
  NS.modelPromise = null;
  NS.scene = NS.attached ? NS.scene : null; // attached 模式保留外部 scene
  if (!NS.attached) { NS.camera = null; NS.renderer = null; }
  console.info('[gateway] destroyed');
};

if (CFG.autoConnect) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', connect, { once: true });
  } else {
    connect();
  }
}
