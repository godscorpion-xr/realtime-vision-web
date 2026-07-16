/* VisionEngine — カメラ層とWorker推論層を仲介するファサード。
 * - latest-wins ゲート: 推論中に届いたフレームは最新1枚だけ保持 (遅延蓄積を防ぐ)
 * - 推論レート制限: thermal対策として描画fpsから推論fpsを分離できる
 * - 結果は EventBus へ流す:
 *   engine:ready {backend} / engine:error {message}
 *   detections   {dets, ts, inferMs, seq}
 *   object:appeared / object:updated / object:lost  (tracker確定イベント)
 *   stats        {cameraFps, inferFps, inferMs}
 */
import { IouTracker } from '../track/tracker.js';

class VisionEngine {
  constructor(bus, opts = {}) {
    this.bus = bus;
    this.opts = Object.assign({
      modelUrl: 'models/yolov10n.onnx',
      size: 640,
      conf: 0.35,
      iou: 0.45,
      backend: 'auto',          // 'auto' | 'webgpu' | 'wasm'
      inferIntervalMs: 0,       // 0 = 可能な限り推論
      workerUrl: 'src/infer/infer-worker.js',
      names: null,              // クラス名配列 (省略時COCO)
      namesUrl: null            // クラス名JSONのURL (namesが優先)
    }, opts);

    this.tracker = new IouTracker(opts.tracker);
    this.worker = null;
    this.ready = false;
    this._busy = false;
    this._pending = null;   // {bitmap, ts}
    this._seq = 0;
    this._lastSentTs = 0;
    this._stats = { camFrames: 0, inferFrames: 0, inferMsSum: 0, windowStart: performance.now() };
    this._statsTimer = null;
  }

  async init() {
    // ビルド版は Worker ソースを文字列で内蔵し Blob URL から起動する
    const src = (typeof window !== 'undefined' && window.__RVW_WORKER_SRC__)
      ? URL.createObjectURL(new Blob([window.__RVW_WORKER_SRC__], { type: 'text/javascript' }))
      : this.opts.workerUrl;
    this.worker = new Worker(src);
    this.worker.onmessage = (e) => this._onMessage(e.data);
    this.worker.onerror = (e) => this.bus.emit('engine:error', { message: e.message || 'worker error' });

    const modelUrl = new URL(this.opts.modelUrl, location.href).href;
    let names = this.opts.names || null;
    if (!names && this.opts.namesUrl) {
      try { names = await (await fetch(this.opts.namesUrl)).json(); }
      catch (_) { /* 名前ファイル無しはCOCO既定で続行 */ }
    }
    this.worker.postMessage({
      type: 'init',
      cfg: {
        modelUrl,
        size: this.opts.size,
        conf: this.opts.conf,
        iou: this.opts.iou,
        backend: this.opts.backend,
        names
      }
    });

    await new Promise((resolve, reject) => {
      const offReady = this.bus.on('engine:ready', () => { offReady(); offErr(); resolve(); });
      const offErr = this.bus.on('engine:error', (d) => {
        if (d.fatal) { offReady(); offErr(); reject(new Error(d.message)); }
      });
    });

    this._statsTimer = setInterval(() => this._flushStats(), 1000);
  }

  setConf(conf) {
    this.opts.conf = conf;
    if (this.worker) this.worker.postMessage({ type: 'config', conf });
  }

  setInferInterval(ms) { this.opts.inferIntervalMs = ms; }

  /* FrameSource から呼ばれる入口。bitmap の所有権はここが引き取る。 */
  push(bitmap, ts) {
    this._stats.camFrames++;
    if (!this.ready) { bitmap.close(); return; }
    if (this.opts.inferIntervalMs > 0 && ts - this._lastSentTs < this.opts.inferIntervalMs) {
      bitmap.close();
      return;
    }
    if (this._busy) {
      // latest-wins: 古い保留フレームは破棄して差し替え
      if (this._pending) this._pending.bitmap.close();
      this._pending = { bitmap, ts };
      return;
    }
    this._send(bitmap, ts);
  }

  _send(bitmap, ts) {
    this._busy = true;
    this._lastSentTs = ts;
    this.worker.postMessage({ type: 'frame', bitmap, ts, seq: ++this._seq }, [bitmap]);
  }

  _onMessage(msg) {
    if (msg.type === 'ready') {
      this.ready = true;
      this.bus.emit('engine:ready', { backend: msg.backend });
      return;
    }
    if (msg.type === 'error') {
      this.bus.emit('engine:error', { message: msg.message, fatal: msg.fatal });
      return;
    }
    if (msg.type === 'result') {
      this._busy = false;
      this._stats.inferFrames++;
      this._stats.inferMsSum += msg.inferMs;
      if (this._pending) {
        const p = this._pending;
        this._pending = null;
        this._send(p.bitmap, p.ts);
      }
      this.bus.emit('detections', msg);

      const { appeared, updated, lost } = this.tracker.update(msg.dets, msg.ts);
      for (const tr of appeared) this.bus.emit('object:appeared', snapshot(tr));
      for (const tr of updated) this.bus.emit('object:updated', snapshot(tr));
      for (const tr of lost) this.bus.emit('object:lost', snapshot(tr));
      this.bus.emit('tracks', this.tracker.tracks);
    }
  }

  _flushStats() {
    const now = performance.now();
    const dt = (now - this._stats.windowStart) / 1000;
    if (dt <= 0) return;
    this.bus.emit('stats', {
      cameraFps: this._stats.camFrames / dt,
      inferFps: this._stats.inferFrames / dt,
      inferMs: this._stats.inferFrames ? this._stats.inferMsSum / this._stats.inferFrames : 0
    });
    this._stats = { camFrames: 0, inferFrames: 0, inferMsSum: 0, windowStart: now };
  }

  /* ソース停止/切替時に、生存中の確定トラックを「消失」として確定させる。
   * これが無いと静止シーンでは object:lost が発火せず、最終同定がメモリに残らない */
  flush() {
    const lost = this.tracker.tracks.filter(tr => tr.confirmed);
    this.tracker.reset();
    for (const tr of lost) {
      tr.durationMs = tr.lastTs - tr.firstTs;
      this.bus.emit('object:lost', snapshot(tr));
    }
    this.bus.emit('tracks', []);
  }

  dispose() {
    if (this._statsTimer) clearInterval(this._statsTimer);
    if (this._pending) { this._pending.bitmap.close(); this._pending = null; }
    if (this.worker) this.worker.terminate();
    this.worker = null;
    this.ready = false;
  }
}

/* トラックの外部公開用スナップショット (内部参照を漏らさない) */
function snapshot(tr) {
  return {
    id: tr.id, cls: tr.cls, label: tr.label,
    bbox: [...tr.bbox], score: tr.score,
    firstTs: tr.firstTs, lastTs: tr.lastTs,
    durationMs: tr.durationMs ?? (tr.lastTs - tr.firstTs),
    trail: tr.trail.map(p => ({ cx: p.cx, cy: p.cy })) // 残響等の拡張レイヤー用
  };
}

export { VisionEngine };
