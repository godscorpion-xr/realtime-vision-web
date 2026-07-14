/* ClipIdentifier — ゼロショット同定層のファサード。
 * object:appeared を購読し、cropProvider から切り出した画像を
 * CLIP Worker に渡して「ユーザー定義語彙での同定」を行う。
 * 結果は object:identified としてバスに還流する (埋め込み付き)。
 *
 * 疎結合の要点: このモジュールは検出エンジンにもソースにも直接依存しない。
 * ピクセルへのアクセスは cropProvider(bbox) 経由でアプリから注入される。 */

class ClipIdentifier {
  constructor(bus, opts = {}) {
    this.bus = bus;
    this.opts = Object.assign({
      model: null,                       // null = worker側のデフォルト (MobileCLIP-S0)
      workerUrl: 'src/identify/clip-worker.js',
      cropProvider: null,                // async (bbox[0-1]) => ImageBitmap | null
      maxQueue: 4,
      pad: 0.08                          // クロップ余白 (bbox比)
    }, opts);
    this.worker = null;
    this.ready = false;
    this.labels = [];
    this._queue = [];
    this._busy = false;
    this._reqId = 0;
    this._meta = new Map(); // reqId → 対象トラック情報
    this._unsub = null;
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

    // 出現イベントで自動同定 (語彙が設定されている場合のみ)
    this._unsub = this.bus.on('object:appeared', (obj) => {
      if (this.labels.length) this.enqueue(obj);
    });
  }

  setLabels(labels) {
    this.labels = labels.map(s => s.trim()).filter(Boolean);
    if (this.ready) this.worker.postMessage({ type: 'labels', labels: this.labels });
  }

  /* obj: {id, label, bbox} — bbox は正規化座標 */
  async enqueue(obj) {
    if (!this.ready || !this.opts.cropProvider) return;
    if (this._queue.length >= this.opts.maxQueue) return; // 過負荷時は黙って捨てる
    this._queue.push(obj);
    this._drain();
  }

  async _drain() {
    if (this._busy || !this._queue.length) return;
    this._busy = true;
    const obj = this._queue.shift();
    try {
      const p = this.opts.pad;
      const bbox = [
        Math.max(0, obj.bbox[0] - obj.bbox[2] * p),
        Math.max(0, obj.bbox[1] - obj.bbox[3] * p),
        Math.min(1 - Math.max(0, obj.bbox[0] - obj.bbox[2] * p), obj.bbox[2] * (1 + 2 * p)),
        Math.min(1 - Math.max(0, obj.bbox[1] - obj.bbox[3] * p), obj.bbox[3] * (1 + 2 * p))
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
      if (this.labels.length) this.worker.postMessage({ type: 'labels', labels: this.labels });
      return;
    }
    if (msg.type === 'labels-ready') {
      this.bus.emit('identify:labels', { count: msg.count });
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
      this.bus.emit('object:identified', {
        id: msg.id,
        label: obj.label,
        clipLabel: msg.best ? msg.best.label : null,
        clipScore: msg.best ? msg.best.score : 0,
        all: msg.all,
        embedding: msg.embedding
      });
      this._drain();
    }
  }

  dispose() {
    if (this._unsub) this._unsub();
    if (this.worker) this.worker.terminate();
    this.worker = null;
    this.ready = false;
  }
}

export { ClipIdentifier };
