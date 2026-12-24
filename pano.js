// Просмотр equirect-панорам 2:1 на WebGL2, без внешних библиотек.
// Углы в градусах: yaw 0 — центр картинки, вправо плюс; pitch вверх плюс.
const RAD = Math.PI / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const wrap = a => ((a + 180) % 360 + 360) % 360 - 180;

const VS = `#version 300 es
out vec2 p;
void main(){ vec2 v = vec2((gl_VertexID<<1)&2, gl_VertexID&2); p = v*2.-1.; gl_Position = vec4(p,0,1); }`;
const FS = `#version 300 es
precision highp float;
in vec2 p; out vec4 c;
uniform sampler2D tex; uniform vec2 t; uniform mat3 R;
void main(){
  vec3 d = normalize(R * vec3(p*t, 1.));
  vec2 uv = vec2(atan(d.x,d.z)/6.283185307+.5, .5-asin(clamp(d.y,-1.,1.))/3.141592654);
  // Уровень детализации по угловому размеру пикселя: без ряби при медленном вращении и без шва
  float a = max(length(dFdx(d)), length(dFdy(d)));
  float lod = log2(max(a * float(textureSize(tex,0).x) / 6.283185307, 1e-6)) - .25;
  c = vec4(textureLod(tex, uv, max(lod, 0.)).rgb, 1.);
}`;

export class Pano {
  constructor(root) {
    this.root = root;
    this.yaw = 0; this.pitch = 0; this.fov = 90;   // что показано сейчас
    this.goal = { yaw: 0, pitch: 0, fov: 90 };      // к чему камера плавно идёт
    this.limit = 90;                                // видимая половина высоты, градусы
    this.spots = [];
    this.gyro = null;
    this.autorotate = false;
    this.spin = 0; this.idleFrom = 0;
    this.token = 0;
    this.onclick = null;
    root.classList.add('pano');
    this.canvas = document.createElement('canvas');
    this.layer = document.createElement('div');
    this.layer.className = 'spots';
    root.append(this.canvas, this.layer);
    this.initGL();
    this.canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); this.ready = false; });
    this.canvas.addEventListener('webglcontextrestored', () => {
      this.initGL();
      if (this.last) this.load(...this.last);
    });
    this.bindInput();
    new ResizeObserver(() => { this.dirty = true; }).observe(root);
    this.prev = performance.now();
    const loop = now => {
      const dt = Math.min(now - this.prev, 100); this.prev = now;
      this.tick(dt);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  initGL() {
    const gl = this.gl = this.canvas.getContext('webgl2', { antialias: false });
    if (!gl) throw new Error('Браузер не поддерживает WebGL 2. Обновите браузер.');
    const prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(prog, s);
    }
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    this.uT = gl.getUniformLocation(prog, 't');
    this.uR = gl.getUniformLocation(prog, 'R');
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.tex = null;
  }

  // Загружает картинку в видеопамять полосами, чтобы вращение не дёргалось.
  // Возвращает false, если за это время открыли другую сцену.
  async upload(bmp, my) {
    const gl = this.gl, W = bmp.width, H = bmp.height, tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, Math.floor(Math.log2(Math.max(W, H))) + 1, gl.RGBA8, W, H);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    // Очистка силами видеокарты: иначе браузер делает её сам и подвисает на больших картинках
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    const rows = Math.max(64, Math.floor(4194304 / W));
    for (let y = 0; y < H; y += rows) {
      const h = Math.min(rows, H - y), part = await createImageBitmap(bmp, 0, y, W, h);
      if (my !== this.token) { part.close(); gl.deleteTexture(tex); return false; }
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y, gl.RGBA, gl.UNSIGNED_BYTE, part);
      part.close();
      if (H > 1024) await new Promise(r => setTimeout(r, 12));
    }
    if (my !== this.token) { gl.deleteTexture(tex); return false; }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (this.tex) gl.deleteTexture(this.tex);
    this.tex = tex;
    return true;
  }

  // urls: от маленькой картинки к большой; каждая заменяет предыдущую.
  // Промис завершается после первой показанной картинки.
  load(urls, view, onProgress) {
    this.last = [urls, null, onProgress];
    const my = ++this.token;
    return new Promise((resolve, reject) => {
      (async () => {
        let shown = false, error = null;
        for (let i = 0; i < urls.length; i++) {
          try {
            const r = await fetch(urls[i]);
            if (!r.ok) throw new Error('Картинка не загрузилась (' + r.status + ')');
            const bmp = await createImageBitmap(await r.blob());
            if (my !== this.token) { bmp.close(); return resolve(false); }
            const done = await this.upload(bmp, my);
            bmp.close();
            if (!done) return resolve(false);
            if (!shown) { shown = true; if (view) this.setView(view); resolve(true); }
            this.ready = this.dirty = true;
          } catch (e) { error = e; }
          if (my !== this.token) return resolve(false);
          onProgress?.((i + 1) / urls.length);
        }
        if (!shown) reject(error || new Error('Нет изображения'));
      })();
    });
  }

  // Мгновенно ставит ракурс. limit — половина высоты картинки в градусах (90 у полной сферы)
  setView(v) {
    this.vx = this.vy = this.spin = 0;
    this.limit = v.limit ?? 90;
    this.goal = { yaw: v.yaw ?? 0, pitch: v.pitch ?? 0, fov: v.fov ?? 90 };
    this.keepInside();
    ({ yaw: this.yaw, pitch: this.pitch, fov: this.fov } = this.goal);
    if (this.gyro) this.gyro.offset = null, this.gyro.want = v.yaw ?? 0;
    this.idleFrom = performance.now() + 1500;
    this.dirty = true;
  }
  getView() {
    const r = x => Math.round(x * 100) / 100;
    return { yaw: r(wrap(this.yaw)), pitch: r(this.pitch), fov: r(this.fov) };
  }
  // Плавно сдвигает ракурс (клавиатура)
  nudge(yaw, pitch) {
    this.goal.yaw += yaw; this.goal.pitch += pitch;
    this.touch();
  }
  // Любое действие зрителя останавливает автовращение на несколько секунд
  touch() { this.spin = 0; this.idleFrom = performance.now() + 4000; }

  // Не даёт заглянуть за верхний и нижний край картинки
  keepInside() {
    const g = this.goal, a = this.root.clientWidth / Math.max(1, this.root.clientHeight), k = a > 1 ? a : 1;
    let max = 115;
    if (this.limit < 90) max = Math.min(max, 2 * Math.atan(Math.tan(this.limit * RAD) * k) / RAD);
    g.fov = clamp(g.fov, Math.min(30, max), max);
    const half = Math.atan(Math.tan(g.fov * RAD / 2) / k) / RAD;
    const p = this.limit < 90 ? Math.max(0, this.limit - half) : 90;
    g.pitch = clamp(g.pitch, -p, p);
  }

  // Матрица камеры: столбцы right, up, forward в координатах мира
  basis() {
    if (this.gyro?.m) return this.gyro.m;
    const cy = Math.cos(this.yaw * RAD), sy = Math.sin(this.yaw * RAD);
    const cp = Math.cos(this.pitch * RAD), sp = Math.sin(this.pitch * RAD);
    return [cy, 0, -sy, -sp * sy, cp, -sp * cy, cp * sy, sp, cp * cy];
  }
  scale() {
    const s = Math.tan(this.fov * RAD / 2), a = this.root.clientWidth / Math.max(1, this.root.clientHeight);
    return a > 1 ? [s, s / a] : [s * a, s];
  }
  toAngles(px, py) {
    const [tx, ty] = this.scale(), R = this.basis();
    const x = (px / this.root.clientWidth * 2 - 1) * tx, y = (1 - py / this.root.clientHeight * 2) * ty;
    const d = [0, 1, 2].map(i => R[i] * x + R[3 + i] * y + R[6 + i]);
    const n = Math.hypot(...d);
    return { yaw: Math.atan2(d[0], d[2]) / RAD, pitch: Math.asin(d[1] / n) / RAD };
  }

  // spots: [{yaw, pitch, el}]
  setSpots(spots) {
    this.spots = spots;
    this.layer.replaceChildren(...spots.map(s => s.el));
    this.dirty = true;
  }

  tick(dt) {
    const g = this.goal;
    if (!this.gyro) {
      if (!this.dragging) {
        // Инерция после отпускания: скорость плавно затухает
        g.yaw += this.vx * dt; g.pitch += this.vy * dt;
        const k = Math.exp(-dt / 350); this.vx *= k; this.vy *= k;
        // Автовращение: мягкий разгон до 2.5 градуса в секунду
        const want = this.autorotate && performance.now() > this.idleFrom ? 0.0025 : 0;
        this.spin += (want - this.spin) * (1 - Math.exp(-dt / 900));
        g.yaw += this.spin * dt;
      }
      this.keepInside();
      const k = 1 - Math.exp(-dt / 90), dy = g.yaw - this.yaw, dp = g.pitch - this.pitch;
      if (Math.abs(dy) + Math.abs(dp) > 1e-4) { this.yaw += dy * k; this.pitch += dp * k; this.dirty = true; }
    }
    const df = g.fov - this.fov;
    if (Math.abs(df) > 1e-3) { this.fov += df * (1 - Math.exp(-dt / 120)); this.dirty = true; }
    if (!this.dirty || !this.ready) return;
    this.dirty = false;
    const gl = this.gl, dpr = Math.min(devicePixelRatio || 1, 2);
    const W = this.root.clientWidth, H = this.root.clientHeight;
    if (!W || !H) return;
    const w = Math.round(W * dpr), h = Math.round(H * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    const R = this.basis(), [tx, ty] = this.scale();
    gl.viewport(0, 0, w, h);
    gl.uniform2f(this.uT, tx, ty);
    gl.uniformMatrix3fv(this.uR, false, R);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    for (const s of this.spots) {
      const cp = Math.cos(s.pitch * RAD);
      const d = [cp * Math.sin(s.yaw * RAD), Math.sin(s.pitch * RAD), cp * Math.cos(s.yaw * RAD)];
      const [x, y, z] = [0, 3, 6].map(o => R[o] * d[0] + R[o + 1] * d[1] + R[o + 2] * d[2]);
      const nx = x / z / tx, ny = y / z / ty;
      const vis = z > 0.01 && Math.abs(nx) < 1.2 && Math.abs(ny) < 1.2;
      s.el.style.visibility = vis ? 'visible' : 'hidden';
      if (vis) s.el.style.transform = `translate(${(nx + 1) / 2 * W}px,${(1 - ny) / 2 * H}px)`;
    }
  }

  bindInput() {
    const c = this.canvas, pts = new Map();
    let moved = 0, lastT = 0, pinch = 0;
    this.vx = this.vy = 0;
    const perPx = () => 2 * this.scale()[0] / this.root.clientWidth / RAD;
    const zoom = k => { this.goal.fov = clamp(this.goal.fov * k, 30, 115); this.keepInside(); this.touch(); };
    this.zoom = zoom;
    const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
    c.addEventListener('pointerdown', e => {
      if (e.button) return;
      try { c.setPointerCapture(e.pointerId); } catch {}
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 1) moved = 0;
      if (pts.size === 2) { pinch = dist(); moved = 99; }
      this.dragging = true; this.vx = this.vy = 0; lastT = performance.now();
      this.touch();
    });
    c.addEventListener('pointermove', e => {
      const p = pts.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      p.x = e.clientX; p.y = e.clientY;
      if (pts.size === 2) { const d = dist(); if (d > 0) zoom(pinch / d); pinch = d; return; }
      moved += Math.abs(dx) + Math.abs(dy);
      const k = perPx(), now = performance.now(), dt = Math.max(now - lastT, 8); lastT = now;
      if (this.gyro) { this.gyro.offset -= dx * k; this.applyGyro(); return; }
      this.goal.yaw -= dx * k; this.goal.pitch += dy * k;
      // Скорость усредняется, чтобы рывок руки не раскручивал панораму
      this.vx = clamp(this.vx * 0.6 - dx * k / dt * 0.4, -0.04, 0.04);
      this.vy = clamp(this.vy * 0.6 + dy * k / dt * 0.4, -0.04, 0.04);
    });
    const end = e => {
      if (!pts.delete(e.pointerId)) return;
      if (pts.size) { this.vx = this.vy = 0; return; }
      this.dragging = false;
      this.touch();
      if (performance.now() - lastT > 80) this.vx = this.vy = 0;
      if (e.type === 'pointerup' && moved < 6 && this.onclick) {
        this.vx = this.vy = 0;
        const r = c.getBoundingClientRect();
        this.onclick(this.toAngles(e.clientX - r.left, e.clientY - r.top));
      }
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    this.root.addEventListener('wheel', e => { e.preventDefault(); zoom(Math.exp(clamp(e.deltaY, -200, 200) * 0.001)); }, { passive: false });
  }

  // Гироскоп: вызывать из обработчика нажатия (требование iOS)
  async toggleGyro() {
    if (this.gyro) {
      removeEventListener('deviceorientation', this.gyro.fn);
      this.gyro = null; this.dirty = true;
      this.vx = this.vy = 0;
      this.goal.yaw = this.yaw; this.goal.pitch = this.pitch;
      this.touch();
      return false;
    }
    if (typeof DeviceOrientationEvent === 'undefined') throw new Error('Гироскоп недоступен');
    if (DeviceOrientationEvent.requestPermission && await DeviceOrientationEvent.requestPermission() !== 'granted')
      throw new Error('Нет разрешения на гироскоп');
    const fn = e => {
      if (e.alpha == null || !this.gyro) return;
      this.gyro.e = [e.alpha * RAD, e.beta * RAD, e.gamma * RAD];
      this.applyGyro();
    };
    this.gyro = { fn, want: this.yaw, offset: null };
    addEventListener('deviceorientation', fn);
    return true;
  }
  applyGyro() {
    const g = this.gyro;
    if (!g?.e) return;
    const [a, b, c] = g.e, s = (screen.orientation?.angle ?? window.orientation ?? 0) * RAD;
    const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cg = Math.cos(c), sg = Math.sin(c);
    // Оси устройства в земной системе (восток, север, верх)
    const X = [ca * cg - sa * sb * sg, sa * cg + ca * sb * sg, -cb * sg];
    const Y = [-sa * cb, ca * cb, sb];
    const Z = [ca * sg + sa * sb * cg, sa * sg - ca * sb * cg, cb * cg];
    const cs = Math.cos(s), ss = Math.sin(s);
    const r = X.map((v, i) => cs * v - ss * Y[i]), u = X.map((v, i) => ss * v + cs * Y[i]), f = Z.map(v => -v);
    if (g.offset == null) g.offset = g.want - Math.atan2(f[0], f[1]) / RAD;
    const co = Math.cos(g.offset * RAD), so = Math.sin(g.offset * RAD);
    const turn = v => [v[0] * co + v[1] * so, v[2], -v[0] * so + v[1] * co];
    const F = turn(f);
    g.m = [...turn(r), ...turn(u), ...F];
    this.yaw = Math.atan2(F[0], F[2]) / RAD;
    this.pitch = Math.asin(clamp(F[1], -1, 1)) / RAD;
    this.dirty = true;
  }
}

export function makeSpot(label, onclick) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'spot';
  el.setAttribute('aria-label', label);
  const dot = document.createElement('i'), text = document.createElement('span');
  text.textContent = label;
  el.append(dot, text);
  el.onclick = onclick;
  return el;
}

// Адреса картинок сцены от меньшей к большей с учётом возможностей устройства
export function sceneUrls(base, scene, maxTex) {
  const urls = [base + scene.id + '_s.jpg', base + scene.id + '_m.jpg'];
  const phone = matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 600;
  if (scene.large && maxTex >= 8192 && !phone) urls.push(base + scene.id + '_l.jpg');
  // 16K занимает около 700 МБ видеопамяти, поэтому только для мощных компьютеров
  if (scene.xl && maxTex >= 16384 && !matchMedia('(pointer: coarse)').matches && (navigator.deviceMemory ?? 8) >= 8) urls.push(base + scene.id + '_x.jpg');
  return urls;
}
