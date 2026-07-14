/* フレームソース抽象 — カメラ/静止画/動画を同一インターフェースで供給する。
 * source.start(onFrame) : onFrame(bitmap: ImageBitmap, ts: number) を繰り返し呼ぶ。
 *                         bitmap の所有権は受け手に渡る (受け手が close する)。
 * source.stop()
 * source.width / height : start 後に確定。
 * source.el              : プレビュー表示用のDOM要素 (video または img)。 */

class CameraSource {
  constructor(opts = {}) {
    this.facingMode = opts.facingMode || 'environment';
    this.el = document.createElement('video');
    this.el.autoplay = true;
    this.el.muted = true;
    this.el.playsInline = true; // iOS Safari 必須
    this.width = 0;
    this.height = 0;
    this._running = false;
    this._stream = null;
  }

  async start(onFrame) {
    this._stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: this.facingMode, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
    this.el.srcObject = this._stream;
    await this.el.play();
    this.width = this.el.videoWidth;
    this.height = this.el.videoHeight;
    this._running = true;

    const grab = async () => {
      if (!this._running) return;
      try {
        const bitmap = await createImageBitmap(this.el);
        onFrame(bitmap, performance.now());
      } catch (_) { /* タブ非表示等での一時失敗は無視 */ }
      this._schedule(grab);
    };
    this._schedule(grab);
  }

  _schedule(fn) {
    // requestVideoFrameCallback があれば新フレーム到着に同期 (無駄な重複キャプチャを回避)
    if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
      this._cb = this.el.requestVideoFrameCallback(() => fn());
    } else {
      this._cb = requestAnimationFrame(() => fn());
    }
  }

  stop() {
    this._running = false;
    if (this._stream) for (const t of this._stream.getTracks()) t.stop();
    this._stream = null;
    this.el.srcObject = null;
  }
}

class ImageSource {
  constructor(url, opts = {}) {
    this.url = url;
    this.fps = opts.fps || 10;
    // img要素+decode()はレンダラのデコードスレッド枯渇でハングし得るため、
    // fetch → createImageBitmap → canvas表示 の経路で自己完結させる
    this.el = document.createElement('canvas');
    this.width = 0;
    this.height = 0;
    this._master = null;
    this._timer = null;
  }

  async start(onFrame) {
    const blob = await (await fetch(this.url)).blob();
    this._master = await createImageBitmap(blob);
    this.width = this._master.width;
    this.height = this._master.height;
    this.el.width = this.width;
    this.el.height = this.height;
    this.el.getContext('2d').drawImage(this._master, 0, 0);
    const tick = async () => {
      if (!this._master) return;
      try {
        const bitmap = await createImageBitmap(this._master);
        onFrame(bitmap, performance.now());
      } catch (_) { /* noop */ }
    };
    this._timer = setInterval(tick, 1000 / this.fps);
    tick();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    if (this._master) { this._master.close(); this._master = null; }
  }
}

class VideoSource {
  constructor(url, opts = {}) {
    this.url = url;
    this.el = document.createElement('video');
    this.el.muted = true;
    this.el.loop = true;
    this.el.playsInline = true;
    this.width = 0;
    this.height = 0;
    this._running = false;
  }

  async start(onFrame) {
    this.el.src = this.url;
    await this.el.play();
    this.width = this.el.videoWidth;
    this.height = this.el.videoHeight;
    this._running = true;
    const grab = async () => {
      if (!this._running) return;
      try {
        const bitmap = await createImageBitmap(this.el);
        onFrame(bitmap, performance.now());
      } catch (_) { /* noop */ }
      requestAnimationFrame(grab);
    };
    requestAnimationFrame(grab);
  }

  stop() {
    this._running = false;
    this.el.pause();
  }
}

export { CameraSource, ImageSource, VideoSource };
