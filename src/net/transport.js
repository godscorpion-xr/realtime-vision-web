/* Transport — 認識イベント送受信層。
 * 生映像ではなく構造化イベントのみを送る設計 (リサーチで確認した定石)。
 * 同一インターフェース: connect() / send(obj) / close() / onMessage(fn)
 * - BroadcastTransport : 同一端末のタブ間 (オフラインデモ・可視化分離に有効)
 * - WebSocketTransport : 中央サーバ型
 * どちらも使わない場合は NullTransport。 */

class NullTransport {
  async connect() {}
  send() {}
  close() {}
  onMessage() {}
}

class BroadcastTransport {
  constructor(channel = 'rvw-events') {
    this.channelName = channel;
    this._ch = null;
    this._fn = null;
  }
  async connect() {
    this._ch = new BroadcastChannel(this.channelName);
    this._ch.onmessage = (e) => { if (this._fn) this._fn(e.data); };
  }
  send(obj) { if (this._ch) this._ch.postMessage(obj); }
  onMessage(fn) { this._fn = fn; }
  close() { if (this._ch) this._ch.close(); this._ch = null; }
}

class WebSocketTransport {
  constructor(url, opts = {}) {
    this.url = url;
    this.reconnectMs = opts.reconnectMs ?? 3000;
    this._ws = null;
    this._fn = null;
    this._closed = false;
  }
  async connect() {
    this._closed = false;
    await this._open();
  }
  _open() {
    return new Promise((resolve) => {
      this._ws = new WebSocket(this.url);
      this._ws.onopen = () => resolve();
      this._ws.onmessage = (e) => {
        if (!this._fn) return;
        try { this._fn(JSON.parse(e.data)); } catch (_) { this._fn(e.data); }
      };
      this._ws.onclose = () => {
        if (!this._closed) setTimeout(() => this._open(), this.reconnectMs);
      };
      this._ws.onerror = () => { /* onclose で再接続 */ };
    });
  }
  send(obj) {
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
    }
  }
  onMessage(fn) { this._fn = fn; }
  close() { this._closed = true; if (this._ws) this._ws.close(); }
}

export { NullTransport, BroadcastTransport, WebSocketTransport };
