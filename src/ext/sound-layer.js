/* SoundLayer — 認識イベントを生成音に変換する拡張レイヤー (WebAudio、依存ゼロ)。
 * 出現=上昇プラック、消失=下降プラック、初回同定=柔らかいチャイム。
 * 音高はラベルのハッシュからペンタトニックスケールで決まるため、
 * 「同じ種類のものは同じ音」になる — 音だけで環境を聴き分けられる。 */

const PENTATONIC = [0, 2, 4, 7, 9, 12, 14, 16, 19, 21]; // 半音オフセット (2オクターブ)

class SoundLayer {
  constructor(bus, opts = {}) {
    this.bus = bus;
    this.opts = Object.assign({ volume: 0.14, baseFreq: 220 }, opts);
    this.ctx = null;
    this.master = null;
    this.enabled = false;
    this.notesPlayed = 0;          // 検証・デバッグ用カウンタ
    this._identified = new Set();  // 同定チャイムはIDごとに初回のみ
    this._unsubs = [];
  }

  async enable() {
    if (this.enabled) return;
    if (!this.ctx) {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.opts.volume;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.enabled = true;
    this._unsubs = [
      this.bus.on('object:appeared', (o) => this._pluck(this._freq(o), o.bbox, +5)),
      this.bus.on('object:lost', (o) => this._pluck(this._freq(o) / 2, o.bbox, -7)),
      this.bus.on('object:identified', (r) => {
        if (this._identified.has(r.id)) return;
        this._identified.add(r.id);
        this._chime(this._freqFromLabel(r.axes?.[0]?.label || r.label || '?'));
      })
    ];
  }

  disable() {
    this.enabled = false;
    for (const u of this._unsubs) u();
    this._unsubs = [];
    if (this.ctx && this.ctx.state === 'running') this.ctx.suspend();
  }

  _hash(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h;
  }

  _freqFromLabel(label) {
    const semi = PENTATONIC[this._hash(label) % PENTATONIC.length];
    return this.opts.baseFreq * Math.pow(2, semi / 12);
  }

  _freq(obj) { return this._freqFromLabel(obj.label || '?'); }

  /* プラック音: glide=正で上昇、負で下降 (半音単位)。bbox x位置でパン */
  _pluck(freq, bbox, glide = 0) {
    if (!this.enabled) return;
    const t = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const pan = this.ctx.createStereoPanner ? this.ctx.createStereoPanner() : null;
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, t);
    if (glide) osc.frequency.exponentialRampToValueAtTime(freq * Math.pow(2, glide / 12), t + 0.35);
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(1, t + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
    let node = osc;
    node.connect(gain);
    if (pan && bbox) {
      pan.pan.value = Math.max(-1, Math.min(1, (bbox[0] + bbox[2] / 2) * 2 - 1));
      gain.connect(pan); pan.connect(this.master);
    } else {
      gain.connect(this.master);
    }
    osc.start(t);
    osc.stop(t + 0.6);
    this.notesPlayed++;
  }

  /* チャイム: 完全五度の2音 (初回同定の「名付け」の合図) */
  _chime(freq) {
    if (!this.enabled) return;
    const t = this.ctx.currentTime;
    [[freq, 0], [freq * 1.5, 0.12]].forEach(([f, dt]) => {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = f * 2;
      gain.gain.setValueAtTime(0, t + dt);
      gain.gain.linearRampToValueAtTime(0.7, t + dt + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, t + dt + 1.1);
      osc.connect(gain); gain.connect(this.master);
      osc.start(t + dt);
      osc.stop(t + dt + 1.2);
    });
    this.notesPlayed++;
  }
}

export { SoundLayer };
