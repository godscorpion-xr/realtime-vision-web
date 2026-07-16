/* EchoLayer — 残響。消えたものの軌跡が数秒間、幽霊のように再生される拡張レイヤー。
 * object:lost の trail (エンジンのスナップショットに含まれる) を使い、
 * 彗星型のヘッドが軌跡をなぞって薄れていく。一次情報(記憶)と表現を繋ぐサンプル。 */

class EchoLayer {
  constructor(stage, bus, opts = {}) {
    this.stage = stage;
    this.bus = bus;
    this.opts = Object.assign({ lifeMs: 4200, intervalMs: 33 }, opts);
    this.enabled = false;
    this.canvas = null;
    this.ctx = null;
    this.ghosts = [];      // {trail, hue, born}
    this._timer = null;
    this._unsub = null;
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
    }
    this.stage.appendChild(this.canvas);
    this._unsub = this.bus.on('object:lost', (o) => {
      if (o.trail && o.trail.length > 1) {
        this.ghosts.push({ trail: o.trail, hue: (o.id * 47) % 360, born: performance.now() });
      }
    });
    this._timer = setInterval(() => this._draw(), this.opts.intervalMs);
  }

  disable() {
    this.enabled = false;
    if (this._unsub) { this._unsub(); this._unsub = null; }
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    this.ghosts = [];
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
    const now = performance.now();
    this.ghosts = this.ghosts.filter(g => now - g.born < this.opts.lifeMs);

    for (const g of this.ghosts) {
      const t = (now - g.born) / this.opts.lifeMs;      // 0→1
      const fade = 1 - t;
      const n = g.trail.length;

      // 軌跡: 進行に合わせて薄れる線
      ctx.strokeStyle = `hsl(${g.hue} 80% 65% / ${0.35 * fade})`;
      ctx.lineWidth = 2 * dpr;
      ctx.beginPath();
      g.trail.forEach((p, i) => {
        const x = p.cx * W, y = p.cy * H;
        i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      });
      ctx.stroke();

      // 彗星ヘッド: 軌跡を最初から最後へなぞる (逆再生の追想)
      const fi = Math.min(n - 1, t * (n - 1) * 1.6);    // 少し先行して走る
      const i0 = Math.floor(fi), frac = fi - i0;
      const p0 = g.trail[Math.min(i0, n - 1)];
      const p1 = g.trail[Math.min(i0 + 1, n - 1)];
      const hx = (p0.cx + (p1.cx - p0.cx) * frac) * W;
      const hy = (p0.cy + (p1.cy - p0.cy) * frac) * H;
      const r = 9 * dpr * fade;
      if (r > 0.5) {
        const grad = ctx.createRadialGradient(hx, hy, 0, hx, hy, r * 3);
        grad.addColorStop(0, `hsl(${g.hue} 95% 75% / ${0.9 * fade})`);
        grad.addColorStop(1, 'transparent');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(hx, hy, r * 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

export { EchoLayer };
