/* SoundLayer v2 — サウンドスケープ: 「いま画面に居るものたち」の持続的な音像。
 *
 * v1の反省: 出現/消失の単発音は情報にもならず音楽にもならなかった。
 * v2の設計: 音がシーンの状態そのものになる。
 *  - 確定トラック1つ = 1ボイス (持続音)。居る間ずっと静かに鳴り続ける
 *  - 音高 = ラベルのハッシュ → ペンタトニック (同じ種類は常に同じ音)
 *  - パン = 画面上のX位置に追従 / 音量 = 対象の大きさに追従
 *  - 出現 = 0.9秒かけて立ち上がる / 消失 = 1.6秒かけて減衰して消える
 *  - 各ボイスに周期の異なる緩いトレモロ → 和音が呼吸する
 *  → 目を閉じても「何が・どこに・どれくらいの存在感で」居るかが聴こえる
 *
 * 購読: 'tracks' (状態) と 'object:identified' (初回のみ、名付けのチャイム) */

const PENTATONIC = [0, 3, 5, 7, 10, 12, 15, 17];  // マイナーペンタ寄り (半音)
const BASE_FREQ = 110;                              // A2 — 低めの静かな帯域
const MAX_VOICES = 8;

class SoundLayer {
  constructor(bus, opts = {}) {
    this.bus = bus;
    this.opts = Object.assign({ volume: 0.22 }, opts);
    this.ctx = null;
    this.master = null;
    this.enabled = false;
    this.voices = new Map();       // trackId → voice
    this.notesPlayed = 0;          // 検証用 (チャイム含む発音回数)
    this._identified = new Set();
    this._unsubs = [];
  }

  get voicesActive() { return this.voices.size; }

  async enable() {
    if (this.enabled) return;
    if (!this.ctx) {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.opts.volume;
      // 高域を落として「環境音」の帯域に収める
      const lp = this.ctx.createBiquadFilter();
      lp.type = 'lowpass'; lp.frequency.value = 2400; lp.Q.value = 0.4;
      this.master.connect(lp); lp.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.enabled = true;
    this._unsubs = [
      this.bus.on('tracks', (tracks) => this._sync(tracks)),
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
    for (const [id] of this.voices) this._release(id, 0.4);
    if (this.ctx) setTimeout(() => { if (!this.enabled && this.ctx.state === 'running') this.ctx.suspend(); }, 600);
  }

  /* ---- シーン状態 → ボイス集合の同期 ---- */
  _sync(tracks) {
    if (!this.enabled) return;
    const confirmed = tracks.filter(t => t.confirmed).slice(0, MAX_VOICES);
    const alive = new Set();
    const t = this.ctx.currentTime;

    for (const tr of confirmed) {
      alive.add(tr.id);
      let v = this.voices.get(tr.id);
      if (!v) {
        v = this._spawnVoice(tr);
        this.voices.set(tr.id, v);
        this.notesPlayed++;
      }
      // 位置と大きさへの追従 (setTargetAtTime = 音のばね)
      const panX = Math.max(-1, Math.min(1, (tr.bbox[0] + tr.bbox[2] / 2) * 2 - 1));
      const size = Math.sqrt(Math.min(1, tr.bbox[2] * tr.bbox[3]));       // 面積→存在感
      const target = 0.05 + size * 0.22;
      if (v.pan) v.pan.pan.setTargetAtTime(panX, t, 0.25);
      v.level.gain.setTargetAtTime(target, t, 0.4);
    }

    for (const [id] of this.voices) {
      if (!alive.has(id)) this._release(id, 1.6);
    }
  }

  _spawnVoice(tr) {
    const t = this.ctx.currentTime;
    const freq = this._freqFromLabel(tr.label || '?');

    const osc = this.ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = freq;
    const osc2 = this.ctx.createOscillator();          // 微デチューンで厚み
    osc2.type = 'sine';
    osc2.frequency.value = freq * 2.003;

    const level = this.ctx.createGain();               // 存在感 (面積追従)
    level.gain.setValueAtTime(0.0001, t);
    level.gain.exponentialRampToValueAtTime(0.12, t + 0.9); // アタック0.9s

    const trem = this.ctx.createGain();                // トレモロ (呼吸)
    trem.gain.value = 1;
    const lfo = this.ctx.createOscillator();
    lfo.frequency.value = 0.12 + Math.random() * 0.18; // 個体ごとに周期が違う
    const lfoDepth = this.ctx.createGain();
    lfoDepth.gain.value = 0.3;
    lfo.connect(lfoDepth); lfoDepth.connect(trem.gain);

    const osc2Gain = this.ctx.createGain();
    osc2Gain.gain.value = 0.35;

    let pan = null;
    let out = trem;
    if (this.ctx.createStereoPanner) {
      pan = this.ctx.createStereoPanner();
      out.connect(pan); pan.connect(this.master);
    } else {
      out.connect(this.master);
    }
    osc.connect(level);
    osc2.connect(osc2Gain); osc2Gain.connect(level);
    level.connect(trem);

    osc.start(t); osc2.start(t); lfo.start(t);
    return { osc, osc2, lfo, level, trem, pan };
  }

  _release(id, sec) {
    const v = this.voices.get(id);
    if (!v) return;
    this.voices.delete(id);
    const t = this.ctx.currentTime;
    v.level.gain.cancelScheduledValues(t);
    v.level.gain.setTargetAtTime(0.0001, t, sec / 3);
    const stopAt = t + sec + 0.3;
    try { v.osc.stop(stopAt); v.osc2.stop(stopAt); v.lfo.stop(stopAt); } catch (_) {}
  }

  _hash(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h;
  }

  _freqFromLabel(label) {
    const semi = PENTATONIC[this._hash(label) % PENTATONIC.length];
    return BASE_FREQ * Math.pow(2, semi / 12);
  }

  /* 初回同定の「名付け」— 完全五度の柔らかいチャイム (1個体1回だけ) */
  _chime(freq) {
    if (!this.enabled) return;
    const t = this.ctx.currentTime;
    [[freq * 2, 0], [freq * 3, 0.14]].forEach(([f, dt]) => {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = f;
      gain.gain.setValueAtTime(0.0001, t + dt);
      gain.gain.exponentialRampToValueAtTime(0.16, t + dt + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + dt + 1.4);
      osc.connect(gain); gain.connect(this.master);
      osc.start(t + dt); osc.stop(t + dt + 1.5);
    });
    this.notesPlayed++;
  }
}

export { SoundLayer };
