/* EchoLayer v2 — 残像: 消えたものの「実際の姿」がその場に焼き付き、ゆっくり消える。
 *
 * v1の反省: 抽象的な彗星の軌跡は何を意味するのか分からなかった。
 * v2の設計: 意味を直接見せる。
 *  - 追跡中、個体のクロップ画像を約2秒ごとに静かにキャッシュしておく
 *  - 消失した瞬間、最後の姿がその場に「残像」として現れ、
 *    わずかに浮き上がりながらぼけて消えていく (約3.5秒)
 *  → 「そこに何が居たか」の記憶が、映像そのものの物質で可視化される
 *
 * ピクセルアクセスは cropProvider(bbox) 注入 — 検出エンジンには無依存。 */

class EchoLayer {
  constructor(stage, bus, opts = {}) {
    this.stage = stage;
    this.bus = bus;
    this.opts = Object.assign({
      cropProvider: null,       // async (bbox[0-1]) => ImageBitmap | null
      cacheIntervalMs: 2000,
      lifeMs: 3600,
      intervalMs: 33
    }, opts);
    this.enabled = false;
    this.canvas = null;
    this.ctx = null;
    this.imprints = [];          // {bitmap, bbox, born}
    this._cache = new Map();     // trackId → {bitmap, bbox, at}
    this._capturing = new Set();
    this._timer = null;
    this._unsubs = [];
    this._filterOk = null;
  }

  enable() {
    if (this.enabled) return;
    this.enabled = true;
    if (!this.canvas) {
      this.canvas = document.createElement('canvas');
      Object.assign(this.canvas.style, {
        position: 'absolute', inset: '0', width: '100%', height: '100%',
        zIndex: 1, pointerEvents: 'none'
      });
      this.ctx = this.canvas.getContext('2d');
      this._filterOk = typeof this.ctx.filter === 'string';
    }
    this.stage.appendChild(this.canvas);

    const cacheCrop = (obj) => this._cacheCrop(obj);
    this._unsubs = [
      this.bus.on('object:appeared', cacheCrop),
      this.bus.on('object:updated', cacheCrop),
      this.bus.on('object:lost', (obj) => this._onLost(obj))
    ];
    this._timer = setInterval(() => this._draw(), this.opts.intervalMs);
  }

  disable() {
    this.enabled = false;
    for (const u of this._unsubs) u();
    this._unsubs = [];
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    for (const [, c] of this._cache) c.bitmap.close();
    this._cache.clear();
    for (const im of this.imprints) im.bitmap.close();
    this.imprints = [];
  }

  /* 追跡中の姿を静かにキャッシュ (個体ごとに約2秒に1回) */
  async _cacheCrop(obj) {
    if (!this.enabled || !this.opts.cropProvider) return;
    const prev = this._cache.get(obj.id);
    const now = performance.now();
    if (prev && now - prev.at < this.opts.cacheIntervalMs) return;
    if (this._capturing.has(obj.id)) return;
    this._capturing.add(obj.id);
    try {
      const bitmap = await this.opts.cropProvider(obj.bbox);
      if (bitmap) {
        if (this._cache.has(obj.id)) this._cache.get(obj.id).bitmap.close();
        this._cache.set(obj.id, { bitmap, bbox: [...obj.bbox], at: now });
      }
    } catch (_) { /* キャッシュ失敗は無視 */ }
    this._capturing.delete(obj.id);
  }

  _onLost(obj) {
    const c = this._cache.get(obj.id);
    if (!c) return;
    this._cache.delete(obj.id);
    this.imprints.push({
      bitmap: c.bitmap,
      bbox: obj.bbox ? [...obj.bbox] : c.bbox,   // 最後に居た位置
      born: performance.now()
    });
  }

  _draw() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const W = Math.round(this.canvas.clientWidth * dpr);
    const H = Math.round(this.canvas.clientHeight * dpr);
    if (!W || !H) return; // レイアウト途中の0サイズをスキップ
    if (this.canvas.width !== W || this.canvas.height !== H) {
      this.canvas.width = W; this.canvas.height = H;
    }
    const ctx = this.ctx;
    ctx.clearRect(0, 0, W, H);
    const now = performance.now();

    this.imprints = this.imprints.filter(im => {
      const t = (now - im.born) / this.opts.lifeMs;
      if (t >= 1) { im.bitmap.close(); return false; }
      const fade = Math.pow(1 - t, 1.5);
      const rise = -t * 0.035 * H;                 // わずかに浮き上がる
      const grow = 1 + t * 0.05;
      const x = im.bbox[0] * W, y = im.bbox[1] * H + rise;
      const w = im.bbox[2] * W * grow, h = im.bbox[3] * H * grow;
      const cx = x + (im.bbox[2] * W - w) / 2;

      ctx.save();
      ctx.globalAlpha = 0.85 * fade;
      if (this._filterOk) ctx.filter = `blur(${(t * 9).toFixed(1)}px) saturate(${1 - t * 0.6})`;
      ctx.drawImage(im.bitmap, cx, y, w, h);
      ctx.filter = 'none';
      // 縁のわずかな光 — 「記憶になった」ことの記号
      ctx.globalAlpha = 0.5 * fade;
      ctx.strokeStyle = 'rgba(255,255,255,.75)';
      ctx.lineWidth = 1 * dpr;
      ctx.strokeRect(cx, y, w, h);
      ctx.restore();
      return true;
    });
  }
}

export { EchoLayer };
