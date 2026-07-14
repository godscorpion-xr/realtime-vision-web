/* RVW EventBus — 全レイヤーを疎結合に繋ぐ唯一の合流点。
 * topic は 'engine:ready' / 'object:appeared' のような文字列。'*' で全購読。 */
class EventBus {
  constructor() { this._subs = new Map(); }

  on(topic, fn) {
    if (!this._subs.has(topic)) this._subs.set(topic, new Set());
    this._subs.get(topic).add(fn);
    return () => this.off(topic, fn);
  }

  off(topic, fn) {
    const set = this._subs.get(topic);
    if (set) set.delete(fn);
  }

  once(topic, fn) {
    const off = this.on(topic, (data) => { off(); fn(data); });
    return off;
  }

  emit(topic, data) {
    const set = this._subs.get(topic);
    if (set) for (const fn of [...set]) fn(data, topic);
    const all = this._subs.get('*');
    if (all) for (const fn of [...all]) fn(data, topic);
  }
}

export { EventBus };
