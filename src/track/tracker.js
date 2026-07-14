/* IoUトラッカー — フレーム単位の検出結果に永続IDを付与し「同定」を成立させる。
 * 同一クラスかつ IoU > 閾値 の検出を貪欲マッチング。
 * update() は {appeared, updated, lost, tracks} を返す。 */

let _nextId = 1;

class IouTracker {
  constructor(opts = {}) {
    this.iouThr = opts.iouThr ?? 0.35;
    this.minHits = opts.minHits ?? 3;   // このヒット数で「出現」確定
    this.maxMissed = opts.maxMissed ?? 10; // この連続未検出で「消失」
    this.trailLen = opts.trailLen ?? 30;
    this.tracks = [];
  }

  update(dets, ts) {
    const appeared = [], updated = [], lost = [];
    const unmatched = new Set(dets.map((_, i) => i));

    // 既存トラック×新検出の IoU を全計算し、高い順に割当
    const pairs = [];
    this.tracks.forEach((tr, ti) => {
      dets.forEach((d, di) => {
        if (d.cls !== tr.cls) return;
        const v = iouXYWH(tr.bbox, d.bbox);
        if (v >= this.iouThr) pairs.push({ ti, di, v });
      });
    });
    pairs.sort((a, b) => b.v - a.v);

    const usedT = new Set(), usedD = new Set();
    for (const p of pairs) {
      if (usedT.has(p.ti) || usedD.has(p.di)) continue;
      usedT.add(p.ti); usedD.add(p.di); unmatched.delete(p.di);
      const tr = this.tracks[p.ti];
      const d = dets[p.di];
      tr.bbox = d.bbox;
      tr.score = d.score;
      tr.hits++;
      tr.missed = 0;
      tr.lastTs = ts;
      tr.trail.push(center(d.bbox));
      if (tr.trail.length > this.trailLen) tr.trail.shift();
      if (!tr.confirmed && tr.hits >= this.minHits) {
        tr.confirmed = true;
        appeared.push(tr);
      } else if (tr.confirmed) {
        updated.push(tr);
      }
    }

    // 未マッチ検出 → 新規トラック (tentative)
    for (const di of unmatched) {
      const d = dets[di];
      this.tracks.push({
        id: _nextId++,
        cls: d.cls, label: d.label,
        bbox: d.bbox, score: d.score,
        hits: 1, missed: 0,
        firstTs: ts, lastTs: ts,
        trail: [center(d.bbox)],
        confirmed: false
      });
    }

    // 未マッチトラック → miss カウント、閾値超えで消失
    const survivors = [];
    for (const tr of this.tracks) {
      if (tr.lastTs !== ts) {
        tr.missed++;
        if (tr.missed > this.maxMissed) {
          if (tr.confirmed) {
            tr.durationMs = tr.lastTs - tr.firstTs;
            lost.push(tr);
          }
          continue; // 破棄
        }
      }
      survivors.push(tr);
    }
    this.tracks = survivors;

    return { appeared, updated, lost, tracks: this.tracks };
  }

  reset() { this.tracks = []; }
}

function center(b) { return { cx: b[0] + b[2] / 2, cy: b[1] + b[3] / 2 }; }

function iouXYWH(a, b) {
  const ax2 = a[0] + a[2], ay2 = a[1] + a[3];
  const bx2 = b[0] + b[2], by2 = b[1] + b[3];
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(ax2, bx2), y2 = Math.min(ay2, by2);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const ua = a[2] * a[3] + b[2] * b[3] - inter;
  return ua > 0 ? inter / ua : 0;
}

export { IouTracker };
