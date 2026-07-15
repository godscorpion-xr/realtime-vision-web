/* ClipIdentifier v2 — 継続観測・多軸ゼロショット同定のファサード。
 *
 * v1: 出現時に1回だけ照合 → 1フレームの運任せ
 * v2: 追跡中の個体を一定間隔で観測し続け、Worker側の平均埋め込みに
 *     証拠を蓄積。観測回数が増えるほど同定が安定する。
 *     ラベルは「軸」(人物/上着/色 など)ごとに独立判定。
 *
 * 疎結合: 検出エンジンにもソースにも直接依存しない。
 * ピクセルは cropProvider(bbox) 経由でアプリから注入される。 */

class ClipIdentifier {
  constructor(bus, opts = {}) {
    this.bus = bus;
    this.opts = Object.assign({
      model: null,                 // 's0'|'s1'|'s2'|'b16' またはHFモデルID (null=worker既定)
      workerUrl: 'src/identify/clip-worker.js',
      cropProvider: null,          // async (bbox[0-1]) => ImageBitmap | null
      intervalMs: 1500,            // 個体ごとの再観測間隔
      maxQueue: 4,
      pad: 0.10                    // クロップ余白 (bbox比)
    }, opts);
    this.worker = null;
    this.ready = false;
    this.groups = [];
    this._queue = [];
    this._busy = false;
    this._reqId = 0;
    this._meta = new Map();      // reqId → 対象トラック情報
    this._lastAt = new Map();    // trackId → 最終観測時刻
    this._unsubs = [];
  }

  async init() {
    const src = (typeof window !== 'undefined' && window.__RVW_CLIP_WORKER_SRC__)
      ? URL.createObjectURL(new Blob([window.__RVW_CLIP_WORKER_SRC__], { type: 'text/javascript' }))
      : this.opts.workerUrl;
    this.worker = new Worker(src, { type: 'module' });
    this.worker.onmessage = (e) => this._onMessage(e.data);
    this.worker.onerror = (e) => this.bus.emit('identify:error', { message: e.message || 'clip worker error' });
    this.worker.postMessage({ type: 'init', model: this.opts.model });

    await new Promise((resolve, reject) => {
      const offR = this.bus.on('identify:ready', () => { offR(); offE(); resolve(); });
      const offE = this.bus.on('identify:error', (d) => {
        if (d.fatal) { offR(); offE(); reject(new Error(d.message)); }
      });
    });

    // 出現時 + 追跡中の定期再観測。消失時は蓄積を破棄
    const observe = (obj) => {
      if (!this.groups.length) return;
      const last = this._lastAt.get(obj.id) || 0;
      if (performance.now() - last < this.opts.intervalMs) return;
      this.enqueue(obj);
    };
    this._unsubs.push(this.bus.on('object:appeared', observe));
    this._unsubs.push(this.bus.on('object:updated', observe));
    this._unsubs.push(this.bus.on('object:lost', (obj) => {
      this._lastAt.delete(obj.id);
      if (this.worker) this.worker.postMessage({ type: 'forget', id: obj.id });
    }));
  }

  /* groups: [{name, labels:[...]}] */
  setLabelGroups(groups) {
    this.groups = groups.filter(g => g.labels && g.labels.length);
    this._lastAt.clear();
    if (this.ready) this.worker.postMessage({ type: 'labels', groups: this.groups });
  }

  async enqueue(obj) {
    if (!this.ready || !this.opts.cropProvider) return;
    if (this._queue.length >= this.opts.maxQueue) return; // 過負荷時は黙って捨てる
    this._lastAt.set(obj.id, performance.now());
    this._queue.push(obj);
    this._drain();
  }

  async _drain() {
    if (this._busy || !this._queue.length) return;
    this._busy = true;
    const obj = this._queue.shift();
    try {
      const p = this.opts.pad;
      const x = Math.max(0, obj.bbox[0] - obj.bbox[2] * p);
      const y = Math.max(0, obj.bbox[1] - obj.bbox[3] * p);
      const bbox = [
        x, y,
        Math.min(1 - x, obj.bbox[2] * (1 + 2 * p)),
        Math.min(1 - y, obj.bbox[3] * (1 + 2 * p))
      ];
      const bitmap = await this.opts.cropProvider(bbox);
      if (bitmap) {
        const reqId = ++this._reqId;
        this._meta.set(reqId, obj);
        this.worker.postMessage({ type: 'crop', reqId, id: obj.id, bitmap }, [bitmap]);
        return; // 応答時に _busy 解除
      }
    } catch (_) { /* クロップ失敗は同定スキップ */ }
    this._busy = false;
    this._drain();
  }

  _onMessage(msg) {
    if (msg.type === 'ready') {
      this.ready = true;
      this.bus.emit('identify:ready', { model: msg.model });
      if (this.groups.length) this.worker.postMessage({ type: 'labels', groups: this.groups });
      return;
    }
    if (msg.type === 'labels-ready') {
      this.bus.emit('identify:labels', { groups: msg.groups, count: msg.labels });
      return;
    }
    if (msg.type === 'error') {
      this.bus.emit('identify:error', { message: msg.message, fatal: msg.fatal });
      this._busy = false;
      this._drain();
      return;
    }
    if (msg.type === 'identified') {
      const obj = this._meta.get(msg.reqId) || {};
      this._meta.delete(msg.reqId);
      this._busy = false;
      // 軸ゲーティング: appliesTo が指定された軸は該当検出クラスの個体にのみ適用
      const applicable = msg.axes.filter(a => {
        const g = this.groups.find(x => x.name === a.axis);
        return !g || !g.appliesTo || g.appliesTo.includes(obj.label);
      });
      this.bus.emit('object:identified', {
        id: msg.id,
        label: obj.label,
        n: msg.n,               // 観測回数 (多いほど安定)
        axes: applicable,       // [{axis, label, prob, suppressed, runnerUp}]
        embedding: msg.embedding
      });
      this._drain();
    }
  }

  dispose() {
    for (const u of this._unsubs) u();
    this._unsubs = [];
    if (this.worker) this.worker.terminate();
    this.worker = null;
    this.ready = false;
  }
}

/* テキスト→軸定義のパーサ。1行=1軸。
 *   「軸名: a, b, c」            … 全検出クラスに適用
 *   「軸名@person|bus: a, b, c」 … 指定した検出クラスにのみ適用 (誤適用防止)
 *   「a, b, c」                  … 軸名省略 (=「同定」) */
function parseLabelGroups(text) {
  const groups = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^([^:：]{1,40})[:：](.+)$/);
    let name = m ? m[1].trim() : '同定';
    let appliesTo = null;
    const am = name.match(/^(.+?)[@＠](.+)$/);
    if (am) {
      name = am[1].trim();
      appliesTo = am[2].split(/[|｜,、]/).map(s => s.trim()).filter(Boolean);
    }
    const labels = (m ? m[2] : line).split(/[,、]/).map(s => s.trim()).filter(Boolean);
    if (labels.length >= 2) groups.push({ name, labels, appliesTo });
  }
  return groups;
}

export { ClipIdentifier, parseLabelGroups };
