/* HandLayer — MediaPipe Hands によるハンドトラッキング拡張レイヤー。
 * 既存の推論パイプラインとは完全に独立して動く並列レイヤー:
 * プレビュー要素を直接 detectForVideo() に渡し、結果を自前canvasに描画しつつ
 * EventBus へ還流する。
 *
 * 発行イベント:
 *   'hands'         {hands:[{handedness, score, landmarks:[{x,y,z}×21], pinch}], ts}
 *   'gesture:pinch' {hand, x, y}   … 親指-人差し指の接触開始時 (「掴む」操作の基本)
 *
 * MediaPipe Tasks Vision は CDN から動的import (ESM開発版/連結ビルド版の両対応)。
 * GPU delegate → 失敗時 CPU に自動フォールバック。 */

const TASKS_VERSION = '0.10.14';
const TASKS_CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VERSION}`;
const HAND_MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

// 21ランドマークの骨格接続 (MediaPipe Hands標準)
const CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],          // 親指
  [0, 5], [5, 6], [6, 7], [7, 8],          // 人差し指
  [5, 9], [9, 10], [10, 11], [11, 12],     // 中指
  [9, 13], [13, 14], [14, 15], [15, 16],   // 薬指
  [13, 17], [17, 18], [18, 19], [19, 20],  // 小指
  [0, 17]
];

class HandLayer {
  constructor(stage, bus, getSource, opts = {}) {
    this.stage = stage;
    this.bus = bus;
    this.getSource = getSource;      // () => FrameSource | null (疎結合の注入点)
    this.opts = Object.assign({ numHands: 2, intervalMs: 33, pinchThreshold: 0.055 }, opts);
    this.enabled = false;
    this.landmarker = null;
    this.delegate = null;
    this.canvas = null;
    this.ctx = null;
    this._timer = null;
    this._lastResults = [];
    this._pinching = new Map();      // handIndex → bool (立ち上がり検出用)
    this._lastVideoTs = -1;
  }

  async init() {
    if (this.landmarker) return;
    const vision = await import(`${TASKS_CDN}/vision_bundle.mjs`);
    const fileset = await vision.FilesetResolver.forVisionTasks(`${TASKS_CDN}/wasm`);
    const make = (delegate) => vision.HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: HAND_MODEL, delegate },
      numHands: this.opts.numHands,
      runningMode: 'VIDEO'
    });
    try {
      this.landmarker = await make('GPU');
      this.delegate = 'GPU';
    } catch (_) {
      this.landmarker = await make('CPU');
      this.delegate = 'CPU';
    }
    this.canvas = document.createElement('canvas');
    Object.assign(this.canvas.style, {
      position: 'absolute', inset: '0', width: '100%', height: '100%',
      zIndex: 2, pointerEvents: 'none'
    });
    this.ctx = this.canvas.getContext('2d');
  }

  async enable() {
    await this.init();
    if (this.enabled) return;
    this.enabled = true;
    this.stage.appendChild(this.canvas);
    this._timer = setInterval(() => this._tick(), this.opts.intervalMs);
  }

  disable() {
    this.enabled = false;
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    this._lastResults = [];
    this._pinching.clear();
  }

  _tick() {
    const source = this.getSource();
    if (!source || !source.el || !source.width) { this._clear(); return; }
    // detectForVideo のタイムスタンプは単調増加が必須
    const ts = Math.max(performance.now(), this._lastVideoTs + 1);
    this._lastVideoTs = ts;
    let result;
    try {
      result = this.landmarker.detectForVideo(source.el, ts);
    } catch (_) { return; }

    const hands = (result.landmarks || []).map((lm, i) => {
      const handedness = result.handedness?.[i]?.[0];
      const pinchDist = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y);
      const pinch = pinchDist < this.opts.pinchThreshold;
      // ピンチの立ち上がりでジェスチャーイベント
      if (pinch && !this._pinching.get(i)) {
        this.bus.emit('gesture:pinch', {
          hand: handedness?.categoryName || '?',
          x: (lm[4].x + lm[8].x) / 2,
          y: (lm[4].y + lm[8].y) / 2
        });
      }
      this._pinching.set(i, pinch);
      return {
        handedness: handedness?.categoryName || '?',
        score: handedness?.score || 0,
        landmarks: lm,
        pinch
      };
    });

    this._lastResults = hands;
    if (hands.length) this.bus.emit('hands', { hands, ts });
    this._draw();
  }

  _clear() {
    if (this.ctx) this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  _draw() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const W = Math.round(this.canvas.clientWidth * dpr);
    const H = Math.round(this.canvas.clientHeight * dpr);
    if (this.canvas.width !== W || this.canvas.height !== H) {
      this.canvas.width = W; this.canvas.height = H;
    }
    const ctx = this.ctx;
    ctx.clearRect(0, 0, W, H);
    for (const hand of this._lastResults) {
      const hueBase = hand.handedness === 'Left' ? 160 : 300;
      const col = hand.pinch ? '#ffd76a' : `hsl(${hueBase} 85% 62%)`;
      ctx.strokeStyle = col;
      ctx.lineWidth = 2 * dpr;
      ctx.beginPath();
      for (const [a, b] of CONNECTIONS) {
        ctx.moveTo(hand.landmarks[a].x * W, hand.landmarks[a].y * H);
        ctx.lineTo(hand.landmarks[b].x * W, hand.landmarks[b].y * H);
      }
      ctx.stroke();
      ctx.fillStyle = col;
      for (const p of hand.landmarks) {
        ctx.beginPath();
        ctx.arc(p.x * W, p.y * H, 3 * dpr, 0, Math.PI * 2);
        ctx.fill();
      }
      // ピンチ中は接触点をリングで強調
      if (hand.pinch) {
        const cx = (hand.landmarks[4].x + hand.landmarks[8].x) / 2 * W;
        const cy = (hand.landmarks[4].y + hand.landmarks[8].y) / 2 * H;
        ctx.strokeStyle = '#ffd76a';
        ctx.lineWidth = 3 * dpr;
        ctx.beginPath();
        ctx.arc(cx, cy, 14 * dpr, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }
}

export { HandLayer };
