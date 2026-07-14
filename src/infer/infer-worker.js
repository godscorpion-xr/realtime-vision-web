/* ============================================================
 * RVW 推論Worker (classic worker / 自己完結)
 * - ONNX Runtime Web を CDN から読み込み
 * - バックエンド自動選択: WebGPU → WASM フォールバック
 *   * Safari/WebKit は JSEP暴走バグ (onnxruntime#26827) のため WASM 強制
 * - モデル出力の自動判別: YOLOv10 (NMS内蔵 [1,300,6]) / YOLOv8/11 ([1,4+nc,N])
 * - プロトコル:
 *   in  : {type:'init', cfg:{modelUrl,size,conf,iou,backend}}
 *         {type:'frame', bitmap, ts, seq}   (bitmap は transfer)
 *         {type:'config', conf?, iou?}
 *   out : {type:'ready', backend, inputName, outputName}
 *         {type:'result', seq, ts, inferMs, dets:[{bbox:[x,y,w,h] 0-1, score, cls, label}]}
 *         {type:'error', message, fatal}
 * ============================================================ */
'use strict';

const ORT_VERSION = '1.22.0';
const ORT_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@' + ORT_VERSION + '/dist/';

const COCO_NAMES = [
  'person','bicycle','car','motorcycle','airplane','bus','train','truck','boat','traffic light',
  'fire hydrant','stop sign','parking meter','bench','bird','cat','dog','horse','sheep','cow',
  'elephant','bear','zebra','giraffe','backpack','umbrella','handbag','tie','suitcase','frisbee',
  'skis','snowboard','sports ball','kite','baseball bat','baseball glove','skateboard','surfboard',
  'tennis racket','bottle','wine glass','cup','fork','knife','spoon','bowl','banana','apple',
  'sandwich','orange','broccoli','carrot','hot dog','pizza','donut','cake','chair','couch',
  'potted plant','bed','dining table','toilet','tv','laptop','mouse','remote','keyboard',
  'cell phone','microwave','oven','toaster','sink','refrigerator','book','clock','vase',
  'scissors','teddy bear','hair drier','toothbrush'
];

let session = null;
let inputName = '';
let outputName = '';
let backendInUse = 'wasm';
let canvas = null;
let cctx = null;
let names = COCO_NAMES;      // cfg.names で差し替え可能 (YOLOEカスタム語彙等)
let hasProto = false;        // セグモデル (YOLOE等): 出力に32次元マスク係数が付く
let cfg = { modelUrl: '', size: 640, conf: 0.35, iou: 0.45, backend: 'auto', names: null };

function isWebKitSafari() {
  const ua = (self.navigator && self.navigator.userAgent) || '';
  return /Safari/i.test(ua) && !/Chrom(e|ium)/i.test(ua) && !/Edg/i.test(ua);
}

function pickBackend(pref) {
  if (pref === 'wasm') return 'wasm';
  const hasWebGPU = typeof self.navigator !== 'undefined' && 'gpu' in self.navigator;
  if (!hasWebGPU) return 'wasm';
  // ORT Web JSEP は WebKit で CPU/メモリ暴走 (microsoft/onnxruntime#26827) → WASM 強制
  if (isWebKitSafari() && pref !== 'webgpu') return 'wasm';
  return 'webgpu';
}

async function init(userCfg) {
  cfg = Object.assign(cfg, userCfg);
  backendInUse = pickBackend(cfg.backend);

  // webgpu バンドルは wasm EP も同梱しているため、フォールバックも同一バンドルで完結する
  importScripts(ORT_CDN + (backendInUse === 'webgpu' ? 'ort.webgpu.min.js' : 'ort.min.js'));
  ort.env.wasm.wasmPaths = ORT_CDN;
  // crossOriginIsolated でないpage (単一HTML配布) ではマルチスレッド不可のため明示的に1
  ort.env.wasm.numThreads = 1;

  const opts = { executionProviders: [backendInUse] };
  try {
    session = await ort.InferenceSession.create(cfg.modelUrl, opts);
  } catch (e) {
    if (backendInUse === 'webgpu') {
      backendInUse = 'wasm';
      session = await ort.InferenceSession.create(cfg.modelUrl, { executionProviders: ['wasm'] });
    } else {
      throw e;
    }
  }
  inputName = session.inputNames[0];
  outputName = session.outputNames[0];
  hasProto = session.outputNames.length > 1; // output1 = マスクproto → 検出行に32係数が付随
  if (Array.isArray(cfg.names) && cfg.names.length) names = cfg.names;

  canvas = new OffscreenCanvas(cfg.size, cfg.size);
  cctx = canvas.getContext('2d', { willReadFrequently: true });

  // ウォームアップ (初回推論はシェーダ/カーネルコンパイルで極端に遅いため)
  const zero = new ort.Tensor('float32', new Float32Array(3 * cfg.size * cfg.size), [1, 3, cfg.size, cfg.size]);
  await session.run({ [inputName]: zero });

  postMessage({ type: 'ready', backend: backendInUse, inputName, outputName });
}

/* --- 前処理: レターボックス → CHW float32 --- */
function preprocess(bitmap) {
  const s = cfg.size;
  const scale = Math.min(s / bitmap.width, s / bitmap.height);
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const dx = Math.floor((s - w) / 2);
  const dy = Math.floor((s - h) / 2);
  cctx.fillStyle = '#727272';
  cctx.fillRect(0, 0, s, s);
  cctx.drawImage(bitmap, dx, dy, w, h);
  const { data } = cctx.getImageData(0, 0, s, s);
  const n = s * s;
  const chw = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    chw[i]         = data[i * 4]     / 255; // R
    chw[n + i]     = data[i * 4 + 1] / 255; // G
    chw[2 * n + i] = data[i * 4 + 2] / 255; // B
  }
  return { chw, scale, dx, dy, srcW: bitmap.width, srcH: bitmap.height };
}

/* --- 座標復元: レターボックス空間 → 元画像正規化座標 [x,y,w,h] --- */
function unletterbox(x1, y1, x2, y2, geo) {
  const sx1 = Math.max(0, (x1 - geo.dx) / geo.scale);
  const sy1 = Math.max(0, (y1 - geo.dy) / geo.scale);
  const sx2 = Math.min(geo.srcW, (x2 - geo.dx) / geo.scale);
  const sy2 = Math.min(geo.srcH, (y2 - geo.dy) / geo.scale);
  return [sx1 / geo.srcW, sy1 / geo.srcH, (sx2 - sx1) / geo.srcW, (sy2 - sy1) / geo.srcH];
}

/* --- デコーダ: YOLOv10系 (NMS内蔵, [1, N, 6] = x1,y1,x2,y2,score,cls) --- */
function decodeV10(out, geo) {
  const dets = [];
  const n = out.dims[1];
  const d = out.data;
  for (let i = 0; i < n; i++) {
    const o = i * 6;
    const score = d[o + 4];
    if (score < cfg.conf) continue;
    const cls = Math.round(d[o + 5]);
    dets.push({
      bbox: unletterbox(d[o], d[o + 1], d[o + 2], d[o + 3], geo),
      score, cls,
      label: names[cls] || String(cls)
    });
  }
  return dets;
}

/* --- デコーダ: YOLOv8/11/YOLOE系 ([1, 4+nc(+32), N], 要NMS) --- */
function decodeV8(out, geo) {
  const c = out.dims[1];
  const n = out.dims[2];
  const nc = c - 4 - (hasProto ? 32 : 0); // セグモデルは末尾32行がマスク係数
  const d = out.data;
  const cand = [];
  for (let i = 0; i < n; i++) {
    let best = 0, bestCls = -1;
    for (let k = 0; k < nc; k++) {
      const v = d[(4 + k) * n + i];
      if (v > best) { best = v; bestCls = k; }
    }
    if (best < cfg.conf) continue;
    const cx = d[i], cy = d[n + i], w = d[2 * n + i], h = d[3 * n + i];
    cand.push({ x1: cx - w / 2, y1: cy - h / 2, x2: cx + w / 2, y2: cy + h / 2, score: best, cls: bestCls });
  }
  const kept = nms(cand, cfg.iou);
  return kept.map(b => ({
    bbox: unletterbox(b.x1, b.y1, b.x2, b.y2, geo),
    score: b.score, cls: b.cls,
    label: names[b.cls] || String(b.cls)
  }));
}

function nms(boxes, iouThr) {
  boxes.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const b of boxes) {
    let ok = true;
    for (const k of kept) {
      if (k.cls !== b.cls) continue;
      if (iou(b, k) > iouThr) { ok = false; break; }
    }
    if (ok) kept.push(b);
    if (kept.length >= 300) break;
  }
  return kept;
}

function iou(a, b) {
  const x1 = Math.max(a.x1, b.x1), y1 = Math.max(a.y1, b.y1);
  const x2 = Math.min(a.x2, b.x2), y2 = Math.min(a.y2, b.y2);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const ua = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter;
  return ua > 0 ? inter / ua : 0;
}

async function runFrame(msg) {
  const bitmap = msg.bitmap;
  const t0 = performance.now();
  const geo = preprocess(bitmap);
  bitmap.close(); // VideoFrame/Bitmap は即時解放 (FullHDで200MB/秒級のリークになる)
  const tensor = new ort.Tensor('float32', geo.chw, [1, 3, cfg.size, cfg.size]);
  const outputs = await session.run({ [inputName]: tensor });
  const out = outputs[outputName];
  const dets = (out.dims.length === 3 && out.dims[2] === 6) ? decodeV10(out, geo) : decodeV8(out, geo);
  postMessage({ type: 'result', seq: msg.seq, ts: msg.ts, inferMs: performance.now() - t0, dets });
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') await init(msg.cfg);
    else if (msg.type === 'frame') await runFrame(msg);
    else if (msg.type === 'config') {
      if (typeof msg.conf === 'number') cfg.conf = msg.conf;
      if (typeof msg.iou === 'number') cfg.iou = msg.iou;
    }
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.message || err), fatal: msg.type === 'init' });
  }
};
