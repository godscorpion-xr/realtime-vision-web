/* FlowLayer v3 — オービタルリボン: 同定物を周回する連続した光の輪。
 *
 * v1(自由物理)=雪、v2(点描軌道)=粉塵。学び: 「点の集合」は静止画で構図にならない。
 * v3は**連続ジオメトリ**: 各対象に3本の傾いた楕円 LineLoop。
 *  - 頂点カラーを毎フレーム回転 → 彗星の光が線の上を流れる (先頭=白熱、尾=対象色→消灯)
 *  - 先頭には加算グロースプライト (蛍のような頭部)
 *  - リングごとに速度・傾き・向きが異なり、全体がゆっくり歳差運動 → 明確に3D
 *  - 出現 = 半径3倍からの螺旋収束 / 消失 = 展開しながらフェード
 *  - 掴み(object:grabbed) = 半径がばねで弾む
 *
 * 購読: 'tracks' / 'object:grabbed'。正規化0-1正射影 + アスペクト補正。 */

const THREE_CDN = 'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js';
const RINGS = 3;
const SEGS = 96;        // 楕円の頂点数
const COMETS = 2;       // リングごとの彗星
const HEADS = 2;        // リングごとの頭部スプライト

function damp(a, b, l, dt) { return a + (b - a) * (1 - Math.exp(-l * dt)); }

class FlowLayer {
  constructor(stage, bus) {
    this.stage = stage;
    this.bus = bus;
    this.enabled = false;
    this.T = null;
    this.renderer = null; this.scene = null; this.camera = null; this.canvas = null;
    this._tracks = [];
    this._orbs = new Map();   // trackId → orb
    this._unsubs = [];
    this._raf = 0;
    this._lastT = performance.now();
    this._time = 0;
    this._glowTex = null;
  }

  async init() {
    if (this.T) return;
    const T = this.T = await import(THREE_CDN);
    this.canvas = document.createElement('canvas');
    Object.assign(this.canvas.style, {
      position: 'absolute', inset: '0', width: '100%', height: '100%',
      zIndex: 1, pointerEvents: 'none'
    });
    this.renderer = new T.WebGLRenderer({ canvas: this.canvas, alpha: true, antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    this.scene = new T.Scene();
    this.camera = new T.OrthographicCamera(0, 1, 0, 1, -1, 1);

    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const g = c.getContext('2d');
    const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, 'rgba(255,255,255,1)');
    gr.addColorStop(0.3, 'rgba(255,255,255,.5)');
    gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
    this._glowTex = new T.CanvasTexture(c);
  }

  async enable() {
    await this.init();
    if (this.enabled) return;
    this.enabled = true;
    this.stage.appendChild(this.canvas);
    this._unsubs = [
      this.bus.on('tracks', (t) => { this._tracks = t; }),
      this.bus.on('object:grabbed', (o) => {
        const orb = this._orbs.get(o.id);
        if (orb) orb.bv += 3.4;
      })
    ];
    let lastRaf = 0;
    const loop = () => {
      if (!this.enabled) return;
      lastRaf = performance.now();
      this._step();
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
    this._fallback = setInterval(() => {
      if (this.enabled && performance.now() - lastRaf > 250) this._step();
    }, 33);
  }

  disable() {
    this.enabled = false;
    cancelAnimationFrame(this._raf);
    if (this._fallback) { clearInterval(this._fallback); this._fallback = null; }
    for (const u of this._unsubs) u();
    this._unsubs = [];
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    for (const [, o] of this._orbs) this._removeOrb(o);
    this._orbs.clear();
  }

  _makeOrb(id, hue) {
    const T = this.T;
    const col = new T.Color().setHSL(hue / 360, 0.9, 0.6);
    const rings = [];
    for (let ri = 0; ri < RINGS; ri++) {
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.BufferAttribute(new Float32Array(SEGS * 3), 3));
      geo.setAttribute('color', new T.BufferAttribute(new Float32Array(SEGS * 3), 3));
      const mat = new T.LineBasicMaterial({
        vertexColors: true, transparent: true, opacity: 1,
        blending: T.AdditiveBlending, depthWrite: false
      });
      const line = new T.LineLoop(geo, mat);
      line.frustumCulled = false;
      this.scene.add(line);
      // 頭部スプライト
      const heads = [];
      for (let h = 0; h < HEADS; h++) {
        const sp = new T.Sprite(new T.SpriteMaterial({
          map: this._glowTex, color: col, transparent: true, opacity: 0.95,
          blending: T.AdditiveBlending, depthWrite: false
        }));
        sp.scale.setScalar(0.028);
        this.scene.add(sp);
        heads.push(sp);
      }
      rings.push({ geo, mat, line, heads });
    }
    return { id, hue, colR: col.r, colG: col.g, colB: col.b, rings,
             x: 0, y: 0, r: 0.1, born: this._time, leftAt: null, bounce: 0, bv: 0 };
  }

  _removeOrb(o) {
    for (const rg of o.rings) {
      this.scene.remove(rg.line);
      rg.geo.dispose(); rg.mat.dispose();
      for (const h of rg.heads) { this.scene.remove(h); h.material.dispose(); }
    }
  }

  _resize() {
    const w = this.stage.clientWidth, h = this.stage.clientHeight;
    if (!w || !h) return 16 / 9;
    const pr = this.renderer.getPixelRatio();
    if (this.canvas.width !== Math.round(w * pr)) this.renderer.setSize(w, h, false);
    return w / h;
  }

  _step() {
    const now = performance.now();
    const dt = Math.min(0.05, (now - this._lastT) / 1000);
    this._lastT = now;
    this._time += dt;
    const t = this._time;
    const aspect = this._resize();

    // ---- 対象 → orb 同期 ----
    const alive = new Set();
    for (const tr of this._tracks) {
      if (!tr.confirmed) continue;
      alive.add(tr.id);
      let o = this._orbs.get(tr.id);
      const cx = tr.bbox[0] + tr.bbox[2] / 2;
      const cy = tr.bbox[1] + tr.bbox[3] / 2;
      // 半径は下限/上限でクランプ — 大きな対象でも軌道が画面を覆わない
      const rT = Math.min(0.17, Math.max(0.04, Math.min(tr.bbox[2] / aspect, tr.bbox[3]) * 0.5));
      if (!o) {
        o = this._makeOrb(tr.id, (tr.id * 47) % 360);
        o.x = cx; o.y = cy; o.r = rT;
        this._orbs.set(tr.id, o);
      }
      o.leftAt = null;
      o.x = damp(o.x, cx, 10, dt);
      o.y = damp(o.y, cy, 10, dt);
      o.r = damp(o.r, rT, 6, dt);
    }
    for (const [id, o] of this._orbs) {
      if (!alive.has(id) && o.leftAt === null) o.leftAt = t;
      if (o.leftAt !== null && t - o.leftAt > 0.9) { this._removeOrb(o); this._orbs.delete(id); continue; }
      const acc = -90 * o.bounce - 9 * o.bv;
      o.bv += acc * dt;
      o.bounce += o.bv * dt;
    }

    // ---- 各orbのリング更新 ----
    for (const [, o] of this._orbs) {
      const age = t - o.born;
      const spiral = 1 + 2.6 * Math.exp(-4.5 * age);
      let fade = Math.min(1, age * 2.4);
      let expand = 1;
      if (o.leftAt !== null) {
        const g = (t - o.leftAt) / 0.9;
        expand = 1 + g * 1.6;
        fade *= Math.max(0, 1 - g);
      }
      const R = o.r * spiral * expand * (1 + o.bounce);

      for (let ri = 0; ri < RINGS; ri++) {
        const rg = o.rings[ri];
        const dir = ri % 2 ? 1 : -1;
        const speed = (0.22 + ri * 0.07) * dir;
        const tilt = (ri / RINGS) * Math.PI + t * 0.15;
        const ca = Math.cos(tilt), sa = Math.sin(tilt);
        const squash = 0.30 + ri * 0.06;
        const posA = rg.geo.attributes.position.array;
        const colA = rg.geo.attributes.color.array;
        const flow = t * speed;

        for (let j = 0; j < SEGS; j++) {
          const u = j / SEGS;
          const phi = u * Math.PI * 2;
          const rr = R * (1 + 0.04 * Math.sin(phi * 3 + ri * 2));
          const lx = Math.cos(phi) * rr;
          const ly = Math.sin(phi) * rr * squash;
          posA[j * 3] = o.x + (lx * ca - ly * sa) / aspect;
          posA[j * 3 + 1] = o.y + (lx * sa + ly * ca);
          posA[j * 3 + 2] = 0;
          // 彗星: 線上を流れる明滅 (先頭=白熱、尾=対象色、末端=消灯)
          const k = ((u - flow) * COMETS % 1 + 1) % 1;
          const head = Math.pow(k, 2.6);
          const base = 0.16 + 0.84 * head;
          colA[j * 3] = (o.colR + (1 - o.colR) * head * 0.9) * base * fade;
          colA[j * 3 + 1] = (o.colG + (1 - o.colG) * head * 0.9) * base * fade;
          colA[j * 3 + 2] = (o.colB + (1 - o.colB) * head * 0.9) * base * fade;
        }
        rg.geo.attributes.position.needsUpdate = true;
        rg.geo.attributes.color.needsUpdate = true;
        rg.mat.opacity = fade;

        // 頭部スプライト: 彗星の先頭位置に追従
        for (let h = 0; h < rg.heads.length; h++) {
          const uHead = ((flow + (h + 1) / COMETS) % 1 + 1) % 1;
          const phi = uHead * Math.PI * 2;
          const rr = R * (1 + 0.04 * Math.sin(phi * 3 + ri * 2));
          const lx = Math.cos(phi) * rr;
          const ly = Math.sin(phi) * rr * squash;
          const sp = rg.heads[h];
          sp.position.set(o.x + (lx * ca - ly * sa) / aspect, o.y + (lx * sa + ly * ca), 0);
          sp.scale.setScalar((0.022 + 0.010 * Math.sin(t * 3 + h * 2 + ri)) * (0.5 + R * 2.2));
          sp.material.opacity = 0.9 * fade;
        }
      }
    }
    this.renderer.render(this.scene, this.camera);
  }
}

export { FlowLayer };
