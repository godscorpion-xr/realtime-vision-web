/* OverlayRenderer v2 — 対象アンカー型グラスHUD。
 *
 * 品質原則 (2026-07リサーチ準拠):
 *  - フレームレート非依存の指数減衰スムージング lerp(a,b,1-exp(-λdt))
 *    → 検出ボックスの跳びを消し、30/60/120fpsで同一の追従感
 *  - 出現はばね(オーバーシュート)でゆっくり、退出は高速フェード (M3の非対称原則)
 *  - チップ(ラベル)はボックスより遅い λ で追従 = secondary motion
 *  - 映像上の可読性: すりガラス風ピル+1px微細ボーダー+発光ドット (NN/gの抑制原則)
 *
 * 外部APIは v1 互換: draw(tracks) はターゲット更新のみ。描画は内部ループが行う。 */
import { jaLabel } from '../core/coco-names.js';

const LAMBDA_BOX = 14;    // ボックス追従の減衰率 (大=機敏)
const LAMBDA_CHIP = 7;    // チップ追従 (遅らせて有機的に)
const LAMBDA_IN = 9;      // 出現フェード
const LAMBDA_OUT = 20;    // 退出フェード (速く)
const SPRING_K = 170;     // 出現スケールのばね定数
const SPRING_D = 13;      // 減衰

function damp(a, b, lambda, dt) { return a + (b - a) * (1 - Math.exp(-lambda * dt)); }

class OverlayRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.showTentative = false;
    this._targets = new Map();   // id → track (最新の生値)
    this._disp = new Map();      // id → 表示状態 (平滑化済み)
    this._lastT = performance.now();
    this._raf = 0;
    this._startLoop();
  }

  /* rAF主体 + 停止環境向け setInterval フォールバック */
  _startLoop() {
    let lastRaf = 0;
    const step = () => {
      lastRaf = performance.now();
      this._render();
      this._raf = requestAnimationFrame(step);
    };
    this._raf = requestAnimationFrame(step);
    this._fallback = setInterval(() => {
      if (performance.now() - lastRaf > 250) this._render();
    }, 33);
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(this.canvas.clientWidth * dpr);
    const h = Math.round(this.canvas.clientHeight * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  clear() {
    this._targets.clear();
  }

  /* 外部API: 最新トラックをターゲットとして登録するだけ (描画はループ側) */
  draw(tracks) {
    this._targets.clear();
    for (const tr of tracks) {
      if (tr.confirmed || this.showTentative) this._targets.set(tr.id, tr);
    }
  }

  _render() {
    this.resize();
    const now = performance.now();
    const dt = Math.min(0.1, (now - this._lastT) / 1000);
    this._lastT = now;
    const { ctx } = this;
    const W = this.canvas.width, H = this.canvas.height;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    ctx.clearRect(0, 0, W, H);

    // ---- 表示状態の生成/更新 ----
    for (const [id, tr] of this._targets) {
      let d = this._disp.get(id);
      const cx = tr.bbox[0] + tr.bbox[2] / 2;
      if (!d) {
        d = {
          x: tr.bbox[0], y: tr.bbox[1], w: tr.bbox[2], h: tr.bbox[3],
          chipX: cx, chipY: tr.bbox[1],
          alpha: 0, scale: 0.65, sv: 0, // ばね: scale, 速度
          hue: (id * 47) % 360, dying: false
        };
        this._disp.set(id, d);
      }
      d.tr = tr;
      d.dying = false;
    }
    for (const [id, d] of this._disp) {
      if (!this._targets.has(id)) d.dying = true;
    }

    // ---- 描画 ----
    const placedChips = []; // チップ同士の重なり回避用
    for (const [id, d] of this._disp) {
      const tr = d.tr;
      // 追従 (指数減衰) — 生bboxではなく平滑値を描く
      if (!d.dying) {
        d.x = damp(d.x, tr.bbox[0], LAMBDA_BOX, dt);
        d.y = damp(d.y, tr.bbox[1], LAMBDA_BOX, dt);
        d.w = damp(d.w, tr.bbox[2], LAMBDA_BOX, dt);
        d.h = damp(d.h, tr.bbox[3], LAMBDA_BOX, dt);
        d.alpha = damp(d.alpha, 1, LAMBDA_IN, dt);
        // 出現ばね (減衰調和振動子: a = -k*x - c*v)
        const acc = -SPRING_K * (d.scale - 1) - SPRING_D * d.sv;
        d.sv += acc * dt;
        d.scale += d.sv * dt;
      } else {
        d.alpha = damp(d.alpha, 0, LAMBDA_OUT, dt);
        if (d.alpha < 0.02) { this._disp.delete(id); continue; }
      }
      // チップは遅い減衰で追従 (secondary motion)
      const chipTX = d.x + d.w / 2;
      const chipTY = d.y;
      d.chipX = damp(d.chipX, chipTX, LAMBDA_CHIP, dt);
      d.chipY = damp(d.chipY, chipTY, LAMBDA_CHIP, dt);

      const hue = d.hue;
      const a = d.alpha;
      const cx = (d.x + d.w / 2) * W, cy = (d.y + d.h / 2) * H;
      const bw = d.w * W * d.scale, bh = d.h * H * d.scale;
      const x = cx - bw / 2, y = cy - bh / 2;

      // --- コーナーブラケット (細線 + 色相グロー) ---
      const cl = Math.min(bw, bh) * 0.16;
      ctx.save();
      ctx.globalAlpha = a;
      ctx.shadowColor = `hsl(${hue} 90% 60%)`;
      ctx.shadowBlur = 14 * dpr * a;
      ctx.strokeStyle = 'rgba(255,255,255,.92)';
      ctx.lineWidth = 1.4 * dpr;
      ctx.lineCap = 'round';
      ctx.beginPath();
      corner(ctx, x, y, cl, 1, 1);
      corner(ctx, x + bw, y, cl, -1, 1);
      corner(ctx, x, y + bh, cl, 1, -1);
      corner(ctx, x + bw, y + bh, cl, -1, -1);
      ctx.stroke();
      ctx.shadowBlur = 0;

      // --- リーダーライン + グラスチップ ---
      const fs = Math.max(11, Math.round(H / 52));
      const label = jaLabel(tr.label) + (tr.clipLabel ? ` · ${tr.clipLabel}` : '');
      const sub = `#${id}  ${(tr.score * 100) | 0}%`;
      ctx.font = `600 ${fs}px Inter, system-ui, sans-serif`;
      const lw = ctx.measureText(label).width;
      ctx.font = `500 ${fs * 0.82}px Inter, system-ui, sans-serif`;
      const sw = ctx.measureText(sub).width;
      const padX = fs * 0.85, dotR = fs * 0.26, gap = fs * 0.55;
      const chipW = padX * 2 + dotR * 2 + gap + lw + gap + sw;
      const chipH = fs * 2.05;
      const anchorX = d.chipX * W;
      const anchorY = d.chipY * H;
      let chipCX = anchorX;
      let chipCY = anchorY - chipH * 1.7;
      // 上に余白がなければボックス内側 (上辺の下) に置く — 長いリーダーラインを作らない
      if (chipCY < chipH / 2 + 6) chipCY = anchorY + chipH * 1.25;
      chipCX = Math.max(chipW / 2 + 4, Math.min(W - chipW / 2 - 4, chipCX));
      // 既配置チップとの重なりは下方向へ退避 (最大4段)
      for (let k = 0; k < 4; k++) {
        const hit = placedChips.some(p =>
          Math.abs(chipCX - p.x) < (chipW + p.w) / 2 + 6 &&
          Math.abs(chipCY - p.y) < (chipH + p.h) / 2 + 4);
        if (!hit) break;
        chipCY += chipH * 1.18;
      }
      placedChips.push({ x: chipCX, y: chipCY, w: chipW, h: chipH });

      // リーダーライン (ブラケット上辺 → チップ下辺)
      ctx.strokeStyle = `hsl(${hue} 85% 65% / ${0.55 * a})`;
      ctx.lineWidth = 1 * dpr;
      ctx.beginPath();
      ctx.moveTo(anchorX, y);
      ctx.lineTo(chipCX, chipCY + chipH / 2);
      ctx.stroke();
      ctx.fillStyle = `hsl(${hue} 85% 65% / ${a})`;
      ctx.beginPath();
      ctx.arc(anchorX, y, 2.2 * dpr, 0, Math.PI * 2);
      ctx.fill();

      // チップ本体 (ガラスピル: 濃色半透明 + 1px 微細ボーダー)
      const gx = chipCX - chipW / 2, gy = chipCY - chipH / 2;
      roundRect(ctx, gx, gy, chipW, chipH, chipH / 2);
      ctx.fillStyle = `rgba(9, 12, 17, ${0.72 * a})`;
      ctx.fill();
      ctx.strokeStyle = `rgba(255,255,255,${0.16 * a})`;
      ctx.lineWidth = 1 * dpr;
      ctx.stroke();

      // 内容: 発光ドット + ラベル + サブ情報
      let tx = gx + padX;
      ctx.shadowColor = `hsl(${hue} 90% 60%)`;
      ctx.shadowBlur = 8 * dpr * a;
      ctx.fillStyle = `hsl(${hue} 90% 62% / ${a})`;
      ctx.beginPath();
      ctx.arc(tx + dotR, chipCY, dotR, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
      tx += dotR * 2 + gap;
      ctx.font = `600 ${fs}px Inter, system-ui, sans-serif`;
      ctx.fillStyle = `rgba(240,244,250,${a})`;
      ctx.textBaseline = 'middle';
      ctx.fillText(label, tx, chipCY + fs * 0.05);
      tx += lw + gap;
      ctx.font = `500 ${fs * 0.82}px Inter, system-ui, sans-serif`;
      ctx.fillStyle = `rgba(150,160,175,${a})`;
      ctx.fillText(sub, tx, chipCY + fs * 0.05);
      ctx.restore();
    }
  }
}

function corner(ctx, x, y, len, sx, sy) {
  ctx.moveTo(x + len * sx, y);
  ctx.lineTo(x, y);
  ctx.lineTo(x, y + len * sy);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export { OverlayRenderer };
