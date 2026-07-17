/* GlitchLayer — グリッチ具現化: 出現/消失を「実映像そのもの」のシェーダー演出にする。
 *
 * 技法 (アワード級サイトのレイヤードポストエフェクト構成を1シェーダーに凝縮):
 *  - スライス変位 (横帯ごとの時間量子化ジッター)
 *  - RGBチャンネル分離 (色収差)
 *  - ノイズディゾルブ (ピクセル単位の欠落)
 *  - 走査線
 *  出現 = グリッチ量1→0: ノイズの中から実体が「解像」する
 *  消失 = グリッチ量0→1 + フェード: 像が引き裂かれて蒸発する
 *  掴み = 短いグリッチパルス (現実が一瞬ほつれる手応え)
 *
 * 対象のクロップ画像を約2秒ごとにキャッシュし、消失時はその最後の姿を使う。
 * ピクセルアクセスは cropProvider 注入 — 検出エンジンには無依存。 */

const THREE_CDN = 'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js';

const FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform float uAmp;    // グリッチ量 0..1
uniform float uAlpha;
uniform float uTime;
uniform float uSeed;

float hash(float n) { return fract(sin(n) * 43758.5453123); }
float hash2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }

void main() {
  vec2 uv = vUv;
  float tq = floor(uTime * 16.0);            // 時間量子化 (フレームを刻むジッター)

  // --- スライス変位: 横帯ごとにランダム横ズレ ---
  float band = floor(uv.y * 22.0);
  float on = step(0.55, hash(band * 7.13 + tq + uSeed));
  float shift = (hash(band * 3.7 + tq * 1.31 + uSeed) - 0.5) * 0.42 * uAmp * on;
  uv.x += shift;

  // --- 縦の細スライスにも僅かな揺れ ---
  float col = floor(uv.x * 40.0);
  uv.y += (hash(col + tq * 0.7 + uSeed * 2.0) - 0.5) * 0.06 * uAmp * step(0.8, hash(col + tq));

  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) discard;

  // --- RGB分離 (色収差) ---
  float off = 0.016 * uAmp * (0.4 + 0.6 * hash(tq + uSeed));
  float r = texture2D(uTex, uv + vec2(off, 0.0)).r;
  vec4 gs = texture2D(uTex, uv);
  float b = texture2D(uTex, uv - vec2(off, 0.0)).b;
  vec3 colr = vec3(r, gs.g, b);

  // --- ノイズディゾルブ: グリッチ量に応じてピクセルが欠落 ---
  float n = hash2(uv * vec2(97.0, 61.0) + uSeed + tq * 0.13);
  if (n < uAmp * 0.72) discard;

  // --- 走査線 + 欠落縁のわずかな発光 ---
  colr *= 0.92 + 0.08 * sin(uv.y * 480.0);
  float edge = smoothstep(uAmp * 0.72, uAmp * 0.72 + 0.06, n);
  colr += (1.0 - edge) * vec3(0.55) * uAmp;

  gl_FragColor = vec4(colr, uAlpha * gs.a);
}`;

const VERT = `
varying vec2 vUv;
void main() {
  // ImageBitmapはflipY無効 + Y反転正射影のため、UVはそのままで正立する
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

function easeOutCubic(u) { return 1 - Math.pow(1 - u, 3); }
function easeInCubic(u) { return u * u * u; }

class GlitchLayer {
  constructor(stage, bus, opts = {}) {
    this.stage = stage;
    this.bus = bus;
    this.opts = Object.assign({
      cropProvider: null,
      cacheIntervalMs: 2000,
      inMs: 620, outMs: 900, pulseMs: 380
    }, opts);
    this.enabled = false;
    this.T = null;
    this.renderer = null; this.scene = null; this.camera = null; this.canvas = null;
    this.fx = [];               // {mesh, mode, born, life}
    this._cache = new Map();    // trackId → {bitmap, bbox, at}
    this._capturing = new Set();
    this._unsubs = [];
    this._raf = 0;
  }

  async init() {
    if (this.T) return;
    const T = this.T = await import(THREE_CDN);
    this.canvas = document.createElement('canvas');
    Object.assign(this.canvas.style, {
      position: 'absolute', inset: '0', width: '100%', height: '100%',
      zIndex: 2, pointerEvents: 'none'
    });
    this.renderer = new T.WebGLRenderer({ canvas: this.canvas, alpha: true, antialias: false, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    this.scene = new T.Scene();
    this.camera = new T.OrthographicCamera(0, 1, 0, 1, -1, 1);
    this._quad = new T.PlaneGeometry(1, 1);
  }

  async enable() {
    await this.init();
    if (this.enabled) return;
    this.enabled = true;
    this.stage.appendChild(this.canvas);
    const cacheCrop = (o) => this._cacheCrop(o);
    this._unsubs = [
      this.bus.on('object:appeared', async (o) => {
        const bmp = await this._grab(o.bbox);
        if (bmp) this._spawn(bmp, o.bbox, 'in', this.opts.inMs);
        this._cacheCrop(o);
      }),
      this.bus.on('object:updated', cacheCrop),
      this.bus.on('object:lost', (o) => {
        const c = this._cache.get(o.id);
        if (!c) return;
        this._cache.delete(o.id);
        this._spawn(c.bitmap, o.bbox || c.bbox, 'out', this.opts.outMs);
      }),
      this.bus.on('object:grabbed', async (o) => {
        const bmp = await this._grab(o.bbox);
        if (bmp) this._spawn(bmp, o.bbox, 'pulse', this.opts.pulseMs);
      })
    ];
    let lastRaf = 0;
    const loop = () => {
      if (!this.enabled) return;
      lastRaf = performance.now();
      this._render();
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
    this._fallback = setInterval(() => {
      if (this.enabled && performance.now() - lastRaf > 250) this._render();
    }, 33);
  }

  disable() {
    this.enabled = false;
    cancelAnimationFrame(this._raf);
    if (this._fallback) { clearInterval(this._fallback); this._fallback = null; }
    for (const u of this._unsubs) u();
    this._unsubs = [];
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    for (const fx of this.fx) this._dispose(fx);
    this.fx = [];
    for (const [, c] of this._cache) c.bitmap.close();
    this._cache.clear();
  }

  async _grab(bbox) {
    if (!this.opts.cropProvider) return null;
    try { return await this.opts.cropProvider(bbox); } catch (_) { return null; }
  }

  async _cacheCrop(o) {
    if (!this.enabled || !this.opts.cropProvider) return;
    const prev = this._cache.get(o.id);
    const now = performance.now();
    if (prev && now - prev.at < this.opts.cacheIntervalMs) return;
    if (this._capturing.has(o.id)) return;
    this._capturing.add(o.id);
    const bmp = await this._grab(o.bbox);
    if (bmp) {
      if (this._cache.has(o.id)) this._cache.get(o.id).bitmap.close();
      this._cache.set(o.id, { bitmap: bmp, bbox: [...o.bbox], at: now });
    }
    this._capturing.delete(o.id);
  }

  _spawn(bitmap, bbox, mode, life) {
    const T = this.T;
    const tex = new T.CanvasTexture(bitmap);
    tex.colorSpace = T.SRGBColorSpace;
    const mat = new T.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG, transparent: true, depthWrite: false,
      side: T.DoubleSide, // Y反転正射影では巻き順が逆転し背面カリングされるため

      uniforms: {
        uTex: { value: tex },
        uAmp: { value: mode === 'in' ? 1 : 0 },
        uAlpha: { value: 1 },
        uTime: { value: 0 },
        uSeed: { value: Math.random() * 100 }
      }
    });
    const mesh = new T.Mesh(this._quad, mat);
    mesh.position.set(bbox[0] + bbox[2] / 2, bbox[1] + bbox[3] / 2, 0);
    mesh.scale.set(bbox[2], bbox[3], 1);
    this.scene.add(mesh);
    this.fx.push({ mesh, mat, tex, bitmap, mode, born: performance.now(), life });
  }

  _dispose(fx) {
    this.scene.remove(fx.mesh);
    fx.tex.dispose();
    fx.mat.dispose();
    if (fx.mode !== 'in') { try { fx.bitmap.close(); } catch (_) {} } // inは即時crop (呼び手が持たない)
    else { try { fx.bitmap.close(); } catch (_) {} }
  }

  _resize() {
    const w = this.stage.clientWidth, h = this.stage.clientHeight;
    if (!w || !h) return;
    const pr = this.renderer.getPixelRatio();
    if (this.canvas.width !== Math.round(w * pr)) this.renderer.setSize(w, h, false);
  }

  _render() {
    this._resize();
    const now = performance.now();
    this.fx = this.fx.filter(fx => {
      const u = (now - fx.born) / fx.life;
      if (u >= 1) { this._dispose(fx); return false; }
      fx.mat.uniforms.uTime.value = now / 1000;
      if (fx.mode === 'in') {
        // ノイズ → 実体へ「解像」。終盤はほぼ透明にして実映像へ受け渡す
        fx.mat.uniforms.uAmp.value = 1 - easeOutCubic(u);
        fx.mat.uniforms.uAlpha.value = u < 0.75 ? 1 : 1 - (u - 0.75) / 0.25;
      } else if (fx.mode === 'out') {
        fx.mat.uniforms.uAmp.value = easeInCubic(Math.min(1, u * 1.25));
        fx.mat.uniforms.uAlpha.value = 1 - easeInCubic(u);
      } else { // pulse
        const k = Math.sin(u * Math.PI);
        fx.mat.uniforms.uAmp.value = 0.55 * k;
        fx.mat.uniforms.uAlpha.value = 0.9 * k;
      }
      return true;
    });
    this.renderer.render(this.scene, this.camera);
  }
}

export { GlitchLayer };
