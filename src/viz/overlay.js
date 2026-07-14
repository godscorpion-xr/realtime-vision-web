/* OverlayRenderer — トラック情報をcanvasに描画するビジュアライズ層。
 * bboxは正規化座標 (0-1) 前提。ID毎に色相を固定し、軌跡と角括弧型フレームを描く。 */
import { jaLabel } from '../core/coco-names.js';

class OverlayRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.showTentative = false;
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
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  draw(tracks) {
    this.resize();
    this.clear();
    const { ctx } = this;
    const W = this.canvas.width, H = this.canvas.height;

    for (const tr of tracks) {
      if (!tr.confirmed && !this.showTentative) continue;
      const hue = (tr.id * 47) % 360;
      const col = `hsl(${hue} 90% 60%)`;
      const x = tr.bbox[0] * W, y = tr.bbox[1] * H;
      const w = tr.bbox[2] * W, h = tr.bbox[3] * H;

      // 軌跡
      if (tr.trail.length > 1) {
        ctx.beginPath();
        ctx.strokeStyle = `hsl(${hue} 90% 60% / .45)`;
        ctx.lineWidth = 2;
        tr.trail.forEach((p, i) => {
          const px = p.cx * W, py = p.cy * H;
          i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
        });
        ctx.stroke();
      }

      // 角括弧型フレーム
      const cl = Math.min(w, h) * 0.22;
      ctx.strokeStyle = col;
      ctx.lineWidth = tr.confirmed ? 3 : 1.5;
      ctx.beginPath();
      corner(ctx, x, y, cl, 1, 1);
      corner(ctx, x + w, y, cl, -1, 1);
      corner(ctx, x, y + h, cl, 1, -1);
      corner(ctx, x + w, y + h, cl, -1, -1);
      ctx.stroke();

      // ラベルチップ
      const fs = Math.max(11, Math.round(H / 46));
      ctx.font = `600 ${fs}px system-ui, sans-serif`;
      const text = tr.clipLabel
        ? `${jaLabel(tr.label)}≒${tr.clipLabel} #${tr.id}  ${(tr.score * 100) | 0}%`
        : `${jaLabel(tr.label)} #${tr.id}  ${(tr.score * 100) | 0}%`;
      const tw = ctx.measureText(text).width;
      const pad = fs * 0.45;
      const ly = Math.max(0, y - fs - pad * 1.6);
      ctx.fillStyle = `hsl(${hue} 70% 16% / .82)`;
      roundRect(ctx, x, ly, tw + pad * 2, fs + pad * 1.4, fs * 0.35);
      ctx.fill();
      ctx.fillStyle = col;
      ctx.fillText(text, x + pad, ly + fs + pad * 0.2);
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
