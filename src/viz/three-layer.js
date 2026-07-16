/* ThreeLayer v2 — 「シジル」: 同定物にアンカーする意味を持つ3Dシンボル。
 *
 * v1の反省: 正射影の平面リングは「意味をなしていない2D」だった。
 * v2の原則 (2026-07リサーチ準拠):
 *  - 透視投影 (PerspectiveCamera)。シンボル自身が奥行きを持ち、
 *    傾いた軌道リング・周回衛星・二軸回転で「3Dであること」が一目で分かる
 *  - 出現 = ばね(減衰調和振動子)のオーバーシュートで実体化
 *  - 消失 = 加算合成パーティクルへの消散 (dissolve→particles パターン)
 *  - 追従 = フレームレート非依存の指数減衰 (跳ばない・遅れすぎない)
 *  - 掴む(object:grabbed) = 衝撃波リング + コアのフラッシュ
 *  - グローは加算合成スプライトで実現 (映像へのブルームは可読性を壊すため不使用)
 *
 * 購読: 'tracks' / 'object:grabbed' のみ。他レイヤーとは無依存。 */

const THREE_CDN = 'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js';

const LAMBDA_POS = 12;
const SPRING_K = 130, SPRING_D = 11;   // 出現スケール (オーバーシュートあり)
const LAMBDA_DIE = 16;                  // 消失時の収縮

function damp(a, b, lambda, dt) { return a + (b - a) * (1 - Math.exp(-lambda * dt)); }

class ThreeLayer {
  constructor(stage, bus) {
    this.stage = stage;
    this.bus = bus;
    this.enabled = false;
    this.T = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.canvas = null;
    this._sigils = new Map();     // trackId → sigil
    this._bursts = [];            // 消散パーティクル / 衝撃波
    this._tracks = [];
    this._raf = 0;
    this._unsubs = [];
    this._lastT = performance.now();
    this._glowTex = null;
    this._ringTex = null;
  }

  async init() {
    if (this.T) return;
    const T = this.T = await import(THREE_CDN);

    this.canvas = document.createElement('canvas');
    Object.assign(this.canvas.style, {
      position: 'absolute', inset: '0', width: '100%', height: '100%',
      zIndex: 1, pointerEvents: 'none'
    });
    this.renderer = new T.WebGLRenderer({
      canvas: this.canvas, alpha: true, antialias: true, preserveDrawingBuffer: true
    });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    this.scene = new T.Scene();
    this.camera = new T.PerspectiveCamera(42, 16 / 9, 0.1, 100);
    this.camera.position.set(0, 0, 10);

    this._glowTex = this._makeRadialTexture([
      [0, 'rgba(255,255,255,1)'], [0.25, 'rgba(255,255,255,.55)'],
      [0.6, 'rgba(255,255,255,.12)'], [1, 'rgba(255,255,255,0)']
    ]);
    this._ringTex = this._makeRadialTexture([
      [0, 'rgba(255,255,255,0)'], [0.62, 'rgba(255,255,255,0)'],
      [0.72, 'rgba(255,255,255,.9)'], [0.82, 'rgba(255,255,255,0)'], [1, 'rgba(255,255,255,0)']
    ]);
  }

  _makeRadialTexture(stops) {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    for (const [p, col] of stops) grad.addColorStop(p, col);
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
    const tex = new this.T.CanvasTexture(c);
    return tex;
  }

  async enable() {
    await this.init();
    if (this.enabled) return;
    this.enabled = true;
    this.stage.appendChild(this.canvas);
    this._unsubs.push(this.bus.on('tracks', (tracks) => { this._tracks = tracks; }));
    this._unsubs.push(this.bus.on('object:grabbed', (o) => this._onGrab(o)));

    let lastRaf = 0;
    const loop = () => {
      if (!this.enabled) return;
      lastRaf = performance.now();
      this._render();
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
    this._fallbackTimer = setInterval(() => {
      if (!this.enabled) return;
      if (performance.now() - lastRaf > 250) this._render();
    }, 33);
  }

  disable() {
    this.enabled = false;
    cancelAnimationFrame(this._raf);
    if (this._fallbackTimer) { clearInterval(this._fallbackTimer); this._fallbackTimer = null; }
    for (const u of this._unsubs) u();
    this._unsubs = [];
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    for (const [, s] of this._sigils) this.scene.remove(s.group);
    this._sigils.clear();
    for (const b of this._bursts) this.scene.remove(b.obj);
    this._bursts = [];
  }

  /* 正規化座標(0-1) → z=0平面のワールド座標 */
  _toWorld(nx, ny) {
    const planeH = 2 * this.camera.position.z * Math.tan(this.camera.fov * Math.PI / 360);
    const planeW = planeH * this.camera.aspect;
    return [(nx - 0.5) * planeW, (0.5 - ny) * planeH, planeW, planeH];
  }

  _makeSigil(id, hue) {
    const T = this.T;
    const col = new T.Color().setHSL(hue / 360, 0.85, 0.62);
    const colDim = new T.Color().setHSL(hue / 360, 0.75, 0.45);
    const group = new T.Group();

    // 多面体コア (ワイヤーフレーム・二軸回転)
    const ico = new T.Mesh(
      new T.IcosahedronGeometry(1, 0),
      new T.MeshBasicMaterial({
        color: col, wireframe: true, transparent: true, opacity: 0.6,
        blending: T.AdditiveBlending, depthWrite: false
      })
    );
    group.add(ico);

    // 発光コア (加算スプライト = 疑似ブルーム)
    const glow = new T.Sprite(new T.SpriteMaterial({
      map: this._glowTex, color: col, transparent: true, opacity: 0.85,
      blending: T.AdditiveBlending, depthWrite: false
    }));
    glow.scale.setScalar(1.5);
    group.add(glow);

    // 傾いた軌道リング (これが奥行きの決め手)
    const ring = new T.Mesh(
      new T.TorusGeometry(1.55, 0.016, 6, 72),
      new T.MeshBasicMaterial({
        color: col, transparent: true, opacity: 0.75,
        blending: T.AdditiveBlending, depthWrite: false
      })
    );
    ring.rotation.x = 1.15;   // 傾ける → 楕円に見える = 透視の証拠
    group.add(ring);

    // 周回衛星 ×3 (軌道上を運動 = 動きの奥行き)
    const sats = [];
    for (let i = 0; i < 3; i++) {
      const sat = new T.Mesh(
        new T.OctahedronGeometry(0.09, 0),
        new T.MeshBasicMaterial({
          color: i === 0 ? col : colDim, transparent: true, opacity: 0.95,
          blending: T.AdditiveBlending, depthWrite: false
        })
      );
      group.add(sat);
      sats.push(sat);
    }

    this.scene.add(group);
    return {
      group, ico, glow, ring, sats, hue, col,
      x: 0, y: 0, s: 0.001, sv: 0, target: 1,
      born: performance.now() / 1000, dying: false, flash: 0
    };
  }

  _onGrab(o) {
    const s = this._sigils.get(o.id);
    if (!s) return;
    s.flash = 1;
    this._spawnShockwave(s.group.position, s.col);
  }

  _spawnShockwave(pos, col) {
    const T = this.T;
    const sp = new T.Sprite(new T.SpriteMaterial({
      map: this._ringTex, color: col, transparent: true, opacity: 0.9,
      blending: T.AdditiveBlending, depthWrite: false
    }));
    sp.position.copy(pos);
    sp.scale.setScalar(0.4);
    this.scene.add(sp);
    this._bursts.push({ type: 'wave', obj: sp, born: performance.now() / 1000, life: 0.7 });
  }

  _spawnDissolve(sigil) {
    const T = this.T;
    const N = 46;
    const geo = new T.BufferGeometry();
    const pos = new Float32Array(N * 3);
    const vel = [];
    const base = sigil.group.position;
    const r0 = Math.max(0.2, sigil.s);
    for (let i = 0; i < N; i++) {
      const th = Math.random() * Math.PI * 2, ph = Math.acos(2 * Math.random() - 1);
      const rr = r0 * (0.4 + Math.random() * 0.8);
      pos[i * 3] = base.x + rr * Math.sin(ph) * Math.cos(th);
      pos[i * 3 + 1] = base.y + rr * Math.sin(ph) * Math.sin(th);
      pos[i * 3 + 2] = base.z + rr * Math.cos(ph);
      vel.push([
        (Math.random() - 0.5) * 1.6,
        Math.random() * 1.4 + 0.4,           // 上方へ立ちのぼる
        (Math.random() - 0.5) * 1.6
      ]);
    }
    geo.setAttribute('position', new T.BufferAttribute(pos, 3));
    const mat = new T.PointsMaterial({
      map: this._glowTex, color: sigil.col, size: 0.16, transparent: true,
      opacity: 0.95, blending: T.AdditiveBlending, depthWrite: false
    });
    const pts = new T.Points(geo, mat);
    this.scene.add(pts);
    this._bursts.push({ type: 'dissolve', obj: pts, vel, born: performance.now() / 1000, life: 1.15 });
  }

  _resize() {
    const w = this.stage.clientWidth, h = this.stage.clientHeight;
    if (!w || !h) return;
    const pr = this.renderer.getPixelRatio();
    if (this.canvas.width !== Math.round(w * pr) || this.canvas.height !== Math.round(h * pr)) {
      this.renderer.setSize(w, h, false);
    }
    if (Math.abs(this.camera.aspect - w / h) > 1e-3) {
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
  }

  _render() {
    const now = performance.now();
    const time = now / 1000;
    const dt = Math.min(0.1, (now - this._lastT) / 1000);
    this._lastT = now;
    this._resize();

    const confirmed = this._tracks.filter(t => t.confirmed);
    const alive = new Set();

    for (const tr of confirmed) {
      alive.add(tr.id);
      let s = this._sigils.get(tr.id);
      const [wx, wy, planeW, planeH] = this._toWorld(
        tr.bbox[0] + tr.bbox[2] / 2, tr.bbox[1] + tr.bbox[3] / 2
      );
      const targetS = Math.max(0.22, Math.min(1.4,
        Math.min(tr.bbox[2] * planeW, tr.bbox[3] * planeH) * 0.32));
      if (!s) {
        s = this._makeSigil(tr.id, (tr.id * 47) % 360);
        s.x = wx; s.y = wy;
        this._sigils.set(tr.id, s);
        this._spawnShockwave(new this.T.Vector3(wx, wy, 0), s.col); // 出現の合図
      }
      s.dying = false;
      s.target = targetS;
      // 位置: 指数減衰追従
      s.x = damp(s.x, wx, LAMBDA_POS, dt);
      s.y = damp(s.y, wy, LAMBDA_POS, dt);
      // スケール: ばね (出現オーバーシュート)
      const acc = -SPRING_K * (s.s - s.target) - SPRING_D * s.sv;
      s.sv += acc * dt;
      s.s += s.sv * dt;
    }

    for (const [id, s] of this._sigils) {
      if (!alive.has(id) && !s.dying) {
        s.dying = true;
        this._spawnDissolve(s);
      }
      if (s.dying) {
        s.s = damp(s.s, 0, LAMBDA_DIE, dt);
        if (s.s < 0.02) {
          this.scene.remove(s.group);
          this._sigils.delete(id);
          continue;
        }
      }

      const t = time - s.born;
      // ambient motion (絶えず生きている感じ)
      const bob = Math.sin(t * 1.4 + id) * 0.045 * s.s;
      s.group.position.set(s.x, s.y + bob, 0);
      s.group.scale.setScalar(Math.max(0.001, s.s));

      // 二軸回転 + リング逆回転
      s.ico.rotation.x = t * 0.45;
      s.ico.rotation.y = t * 0.7 + id;
      s.ring.rotation.z = -t * 0.5;

      // 衛星の周回 (傾いた軌道面上)
      for (let i = 0; i < s.sats.length; i++) {
        const a = t * (0.9 + i * 0.22) + i * (Math.PI * 2 / 3);
        const sat = s.sats[i];
        sat.position.set(Math.cos(a) * 1.55, Math.sin(a) * Math.cos(1.15) * 1.55, Math.sin(a) * Math.sin(1.15) * 1.55);
        sat.rotation.y = t * 2;
      }

      // コアの呼吸 + 掴みフラッシュ
      s.flash = damp(s.flash, 0, 6, dt);
      const pulse = 1 + 0.1 * Math.sin(t * 2.6 + id) + s.flash * 1.1;
      s.glow.scale.setScalar(1.5 * pulse);
      s.glow.material.opacity = 0.6 + 0.25 * Math.sin(t * 2.6 + id) + s.flash * 0.4;
    }

    // バースト類 (衝撃波 / 消散)
    const tNow = time;
    this._bursts = this._bursts.filter(b => {
      const u = (tNow - b.born) / b.life;
      if (u >= 1) { this.scene.remove(b.obj); return false; }
      if (b.type === 'wave') {
        const e = 1 - Math.pow(1 - u, 3); // ease-out cubic
        b.obj.scale.setScalar(0.4 + e * 3.0);
        b.obj.material.opacity = 0.9 * (1 - u);
      } else {
        const posAttr = b.obj.geometry.attributes.position;
        for (let i = 0; i < b.vel.length; i++) {
          posAttr.array[i * 3] += b.vel[i][0] * dt;
          posAttr.array[i * 3 + 1] += b.vel[i][1] * dt;
          posAttr.array[i * 3 + 2] += b.vel[i][2] * dt;
          b.vel[i][1] -= 0.5 * dt; // わずかな重力で弧を描く
        }
        posAttr.needsUpdate = true;
        b.obj.material.opacity = 0.95 * (1 - u) * (1 - u);
      }
      return true;
    });

    this.renderer.render(this.scene, this.camera);
  }
}

export { ThreeLayer };
