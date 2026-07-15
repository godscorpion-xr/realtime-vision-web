/* ThreeLayer — Three.js による3D演出レイヤー。
 * OverlayRenderer と同じ 'tracks' トピックを購読するだけの並列ビジュアライザ。
 * 既存レイヤーに一切手を入れずに追加できることが疎結合設計の実証になる。
 *
 * 演出: 同定物の中心にパルスするリング + 軌跡パーティクル +
 *       確定オブジェクト同士を結ぶ星座線 (constellation)。
 * three.module.js は dynamic import で取得するため、ESM開発版と
 * 連結ビルド版(classic script)のどちらでも同じコードで動く。 */

const THREE_CDN = 'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js';

class ThreeLayer {
  constructor(stageEl, bus) {
    this.stage = stageEl;
    this.bus = bus;
    this.enabled = false;
    this.T = null;          // three モジュール
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.canvas = null;
    this._rings = new Map();  // trackId → {ring, mat, hue}
    this._trailPts = null;
    this._lines = null;
    this._tracks = [];
    this._raf = 0;
    this._unsub = null;
  }

  async init() {
    if (this.T) return;
    this.T = await import(THREE_CDN);
    const T = this.T;

    this.canvas = document.createElement('canvas');
    Object.assign(this.canvas.style, {
      position: 'absolute', inset: '0', width: '100%', height: '100%',
      zIndex: 1, pointerEvents: 'none'
    });
    // preserveDrawingBuffer: 合成キャプチャ/録画 (canvas.captureStream等) を可能にする
    this.renderer = new T.WebGLRenderer({ canvas: this.canvas, alpha: true, antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    this.scene = new T.Scene();
    // 正規化bbox座標(0-1)をそのまま使う直交カメラ (yは下向き→反転)
    this.camera = new T.OrthographicCamera(0, 1, 0, 1, -10, 10);

    // 軌跡パーティクル (最大2048点を使い回し)
    const pGeo = new T.BufferGeometry();
    pGeo.setAttribute('position', new T.BufferAttribute(new Float32Array(2048 * 3), 3));
    pGeo.setAttribute('color', new T.BufferAttribute(new Float32Array(2048 * 3), 3));
    this._trailPts = new T.Points(pGeo, new T.PointsMaterial({
      size: 0.008, vertexColors: true, transparent: true, opacity: 0.85,
      blending: T.AdditiveBlending, depthTest: false
    }));
    this.scene.add(this._trailPts);

    // 星座線 (オブジェクト間を結ぶ)
    const lGeo = new T.BufferGeometry();
    lGeo.setAttribute('position', new T.BufferAttribute(new Float32Array(256 * 2 * 3), 3));
    this._lines = new T.LineSegments(lGeo, new T.LineBasicMaterial({
      color: 0x4fd1c5, transparent: true, opacity: 0.28,
      blending: T.AdditiveBlending, depthTest: false
    }));
    this.scene.add(this._lines);
  }

  async enable() {
    await this.init();
    if (this.enabled) return;
    this.enabled = true;
    this.stage.appendChild(this.canvas);
    this._unsub = this.bus.on('tracks', (tracks) => { this._tracks = tracks; });
    // rAF主体 + フォールバック: 非表示タブや埋め込みビューでは rAF が止まるため、
    // 250ms以上フレームが来なければ setInterval 側が描画を引き継ぐ
    let lastRaf = 0;
    const loop = () => {
      if (!this.enabled) return;
      lastRaf = performance.now();
      this._render(lastRaf / 1000);
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
    this._fallbackTimer = setInterval(() => {
      if (!this.enabled) return;
      if (performance.now() - lastRaf > 250) this._render(performance.now() / 1000);
    }, 33);
  }

  disable() {
    this.enabled = false;
    cancelAnimationFrame(this._raf);
    if (this._fallbackTimer) { clearInterval(this._fallbackTimer); this._fallbackTimer = null; }
    if (this._unsub) { this._unsub(); this._unsub = null; }
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    for (const [, r] of this._rings) this.scene.remove(r.ring);
    this._rings.clear();
  }

  _resize() {
    const w = this.stage.clientWidth, h = this.stage.clientHeight;
    if (this.canvas.width !== w * this.renderer.getPixelRatio()) {
      this.renderer.setSize(w, h, false);
    }
    // アスペクト補正: リングが真円になるようスケールだけ調整
    this._aspect = w / Math.max(1, h);
  }

  _render(time) {
    const T = this.T;
    this._resize();
    const confirmed = this._tracks.filter(tr => tr.confirmed);

    // --- リング: 出現/消滅を差分更新 ---
    const alive = new Set();
    for (const tr of confirmed) {
      alive.add(tr.id);
      let r = this._rings.get(tr.id);
      if (!r) {
        const hue = (tr.id * 47) % 360;
        const col = new T.Color().setHSL(hue / 360, 0.9, 0.6);
        const geo = new T.RingGeometry(0.92, 1.0, 48);
        const mat = new T.MeshBasicMaterial({
          color: col, side: T.DoubleSide, transparent: true, opacity: 0.9,
          blending: T.AdditiveBlending, depthTest: false
        });
        r = { ring: new T.Mesh(geo, mat), hue, born: time };
        this.scene.add(r.ring);
        this._rings.set(tr.id, r);
      }
      const cx = tr.bbox[0] + tr.bbox[2] / 2;
      const cy = tr.bbox[1] + tr.bbox[3] / 2;
      const base = Math.min(tr.bbox[2], tr.bbox[3]) * 0.5;
      const pulse = 1 + 0.12 * Math.sin((time - r.born) * 3.2 + tr.id);
      r.ring.position.set(cx, cy, 0);
      r.ring.scale.set(base * pulse / Math.max(this._aspect, 1e-3), base * pulse, 1);
      r.ring.material.opacity = 0.55 + 0.35 * Math.sin((time - r.born) * 3.2 + tr.id) ** 2;
    }
    for (const [id, r] of this._rings) {
      if (!alive.has(id)) { this.scene.remove(r.ring); this._rings.delete(id); }
    }

    // --- 軌跡パーティクル ---
    const pPos = this._trailPts.geometry.attributes.position;
    const pCol = this._trailPts.geometry.attributes.color;
    let n = 0;
    const tmp = new T.Color();
    for (const tr of confirmed) {
      const hue = (tr.id * 47) % 360;
      const m = tr.trail.length;
      for (let i = 0; i < m && n < 2048; i++) {
        const p = tr.trail[i];
        pPos.setXYZ(n, p.cx, p.cy, 0);
        tmp.setHSL(hue / 360, 0.9, 0.25 + 0.45 * (i / Math.max(1, m - 1)));
        pCol.setXYZ(n, tmp.r, tmp.g, tmp.b);
        n++;
      }
    }
    this._trailPts.geometry.setDrawRange(0, n);
    pPos.needsUpdate = true;
    pCol.needsUpdate = true;

    // --- 星座線: 全確定オブジェクトの中心を相互接続 ---
    const lPos = this._lines.geometry.attributes.position;
    let li = 0;
    for (let a = 0; a < confirmed.length && li < 255; a++) {
      for (let b = a + 1; b < confirmed.length && li < 255; b++) {
        const ta = confirmed[a], tb = confirmed[b];
        lPos.setXYZ(li * 2, ta.bbox[0] + ta.bbox[2] / 2, ta.bbox[1] + ta.bbox[3] / 2, 0);
        lPos.setXYZ(li * 2 + 1, tb.bbox[0] + tb.bbox[2] / 2, tb.bbox[1] + tb.bbox[3] / 2, 0);
        li++;
      }
    }
    this._lines.geometry.setDrawRange(0, li * 2);
    lPos.needsUpdate = true;

    this.renderer.render(this.scene, this.camera);
  }
}

export { ThreeLayer };
