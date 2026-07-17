/* RVW デモアプリ — 全レイヤーを EventBus で配線する参照実装。
 * ここが「どのモジュールとどのモジュールも直接依存しない」ことの証明になる。 */
import { EventBus } from './core/event-bus.js';
import { jaLabel } from './core/coco-names.js';
import { attachEnrichment } from './core/knowledge.js';
import { CameraSource, ImageSource } from './camera/sources.js';
import { VisionEngine } from './infer/engine.js';
import { OverlayRenderer } from './viz/overlay.js';
import { VisionStore } from './memory/store.js';
import { BroadcastTransport, NullTransport, WebSocketTransport } from './net/transport.js';
import { ClipIdentifier, parseLabelGroups } from './identify/identifier.js';
import { ThreeLayer } from './viz/three-layer.js';
import { HandLayer } from './ext/hand-layer.js';
import { FlowLayer } from './ext/flow-layer.js';
import { GlitchLayer } from './ext/glitch-layer.js';

const $ = (id) => document.getElementById(id);
const sessionId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())).slice(0, 8);

const params = new URLSearchParams(location.search);
const bus = new EventBus();

/* モデル差し替え: ?model=yoloe で同梱YOLOE、?model=<url>&names=<url> で任意モデル */
const modelParam = params.get('model');
const modelUrl = modelParam === 'yoloe' ? 'models/yoloe-11s-rvw.onnx'
  : modelParam || window.__RVW_MODEL_URL__ || 'models/yolov10n.onnx';
const namesUrl = modelParam === 'yoloe' ? 'models/yoloe-11s-rvw.names.json'
  : params.get('names');

const engine = new VisionEngine(bus, {
  modelUrl,
  namesUrl,
  backend: params.get('backend') || 'auto'
});
const overlay = new OverlayRenderer($('overlay'));
const store = new VisionStore();
let transport = new NullTransport();
let source = null;

/* ---------- ログ ---------- */
const logEl = $('log');
function log(msg, cls = '') {
  const line = document.createElement('div');
  line.className = 'log-line ' + cls;
  const t = new Date();
  line.textContent = `${t.toLocaleTimeString('ja-JP')} ${msg}`;
  logEl.prepend(line);
  while (logEl.childNodes.length > 80) logEl.removeChild(logEl.lastChild);
}

/* ---------- バス配線: 可視化 ---------- */
bus.on('tracks', (tracks) => overlay.draw(tracks));

/* ---------- バス配線: ステータス ---------- */
bus.on('engine:ready', ({ backend }) => {
  $('badge-backend').textContent = backend.toUpperCase();
  $('badge-backend').dataset.state = backend;
  log(`エンジン起動 (バックエンド: ${backend})`, 'ok');
});
bus.on('engine:error', ({ message }) => log(`エラー: ${message}`, 'err'));
bus.on('stats', (s) => {
  $('stat-cam').textContent = s.cameraFps.toFixed(1);
  $('stat-infer').textContent = s.inferFps.toFixed(1);
  $('stat-ms').textContent = s.inferMs.toFixed(0);
});

/* ---------- バス配線: 同定イベント → ログ / メモリ / 送信 ---------- */
bus.on('object:appeared', (obj) => {
  log(`出現 ${jaLabel(obj.label)} #${obj.id} (${(obj.score * 100) | 0}%)`, 'appear');
  store.append(evt('appear', obj)).then(refreshMemory);
  transport.send(evt('appear', obj));
});
bus.on('object:lost', (obj) => {
  const sec = (obj.durationMs / 1000).toFixed(1);
  log(`消失 ${jaLabel(obj.label)} #${obj.id} (滞在 ${sec}秒)`, 'lost');
  store.append(evt('lost', obj)).then(refreshMemory);
  transport.send(evt('lost', obj));
});
bus.on('object:enriched', ({ id, label, info }) => {
  log(`知識 ${jaLabel(label)} #${id} — ${info.note}`, 'enrich');
});
attachEnrichment(bus);

function evt(kind, obj) {
  return {
    kind, sessionId,
    id: obj.id, label: obj.label, cls: obj.cls,
    score: Math.round(obj.score * 1000) / 1000,
    bbox: obj.bbox.map(v => Math.round(v * 1000) / 1000),
    durationMs: kind === 'lost' ? Math.round(obj.durationMs) : undefined,
    ts: Date.now()
  };
}

/* ---------- メモリパネル ---------- */
async function refreshMemory() {
  const [counts, total] = await Promise.all([store.countByLabel(), store.total()]);
  $('mem-total').textContent = total;
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 8);
  $('mem-counts').innerHTML = top
    .map(([l, n]) => `<span class="chip">${jaLabel(l)} <b>${n}</b></span>`)
    .join('') || '<span class="dim">まだ記録なし</span>';
}
$('btn-mem-clear').onclick = async () => { await store.clear(); refreshMemory(); log('メモリを消去', ''); };

/* ---------- 送受信 ---------- */
function onRemoteMessage(m) {
  if (!m || m.sessionId === sessionId) return; // 自分のechoは無視
  const kindJa = { appear: '出現', lost: '消失', identify: '同定' }[m.kind] || m.kind;
  log(`受信[${m.sessionId}] ${kindJa} ${jaLabel(m.label)}`, 'rx');
  bus.emit('remote:event', m); // 他レイヤー(可視化等)からも購読できるよう還流
}

$('sel-transport').onchange = async (e) => {
  const v = e.target.value;
  $('inp-ws').style.display = v === 'ws' ? '' : 'none';
  transport.close();
  transport = new NullTransport();
  try {
    if (v === 'broadcast') {
      transport = new BroadcastTransport();
      await transport.connect();
      log('送受信: タブ間共有 ON', 'ok');
    } else if (v === 'ws') {
      const url = $('inp-ws').value.trim() || $('inp-ws').placeholder;
      transport = new WebSocketTransport(url);
      await transport.connect();
      log(`送受信: WebSocket接続 ${url}`, 'ok');
    } else {
      log('送受信: OFF', '');
    }
    transport.onMessage(onRemoteMessage);
  } catch (err) {
    log(`送受信の接続失敗: ${err.message || err}`, 'err');
    transport = new NullTransport();
  }
};

/* ---------- ソース制御 ---------- */
const stage = $('stage');
async function startSource(s) {
  await stopSource();
  source = s;
  await source.start((bitmap, ts) => engine.push(bitmap, ts));
  source.el.className = 'media';
  stage.insertBefore(source.el, $('overlay'));
  stage.style.aspectRatio = `${source.width} / ${source.height}`;
  overlay.resize();
}
async function stopSource() {
  if (source) { source.stop(); source.el.remove(); source = null; }
  engine.flush(); // 生存トラックを消失確定 → 最終同定がメモリに書かれる
  overlay.clear();
}

$('btn-camera').onclick = async () => {
  try {
    await startSource(new CameraSource());
    log('カメラ開始', 'ok');
  } catch (e) { log(`カメラ失敗: ${e.message}`, 'err'); }
};
$('btn-test').onclick = async () => {
  // ?img=<url> でテスト画像を差し替え可能 (手の検証は ?img=assets/hand.jpg)
  const url = params.get('img') || window.__RVW_TEST_IMAGE__ || 'assets/bus.jpg';
  await startSource(new ImageSource(url, { fps: 10 }));
  log('テスト画像で駆動', 'ok');
};
$('btn-stop').onclick = async () => { await stopSource(); log('停止', ''); };

/* ---------- パラメータUI ---------- */
/* ---------- ゼロショット同定 (MobileCLIP) ---------- */
let identifier = null;

/* ピクセルアクセスの注入点: プレビュー要素からbboxを高品質クロップ。
 * 小さすぎる対象は照合精度が落ちるため、短辺224px程度へ高品質リサイズする */
async function cropFromPreview(bbox) {
  if (!source || !source.el || !source.width) return null;
  const sx = bbox[0] * source.width, sy = bbox[1] * source.height;
  const sw = bbox[2] * source.width, sh = bbox[3] * source.height;
  if (sw < 12 || sh < 12) return null;
  let scale = 224 / Math.min(sw, sh);              // 短辺を224に
  scale = Math.min(scale, 3, 448 / Math.max(sw, sh)); // 過剰拡大と巨大化を抑制
  const opts = scale < 1 || scale > 1.05
    ? { resizeWidth: Math.round(sw * scale), resizeHeight: Math.round(sh * scale), resizeQuality: 'high' }
    : undefined;
  try { return await createImageBitmap(source.el, sx, sy, sw, sh, opts); }
  catch (_) { return null; }
}

const identifiedNow = new Map(); // id → 最新の同定結果 (消失時に最終記録を書く)

$('btn-labels').onclick = async () => {
  const groups = parseLabelGroups($('inp-labels').value);
  if (!groups.length) { log('語彙が空です (1軸につき2ラベル以上必要)', 'err'); return; }
  if (!identifier) {
    // 既定モデル: デスクトップは高精度 B/16、モバイルは軽量 S0 (iOSメモリ上限対策)。
    // ?clip=s0|s1|s2|b16 で明示切替可
    const isMobile = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
    identifier = new ClipIdentifier(bus, {
      cropProvider: cropFromPreview,
      model: params.get('clip') || (isMobile ? 's0' : 'b16')
    });
    $('clip-status').textContent = 'モデルロード中… (初回は数十MB取得)';
    try {
      await identifier.init();
    } catch (e) {
      $('clip-status').textContent = 'ロード失敗: ' + e.message;
      identifier = null;
      return;
    }
  }
  identifier.setLabelGroups(groups);
};
bus.on('identify:ready', ({ model }) => {
  $('clip-status').textContent = `稼働中: ${model}`;
  log(`CLIP同定 起動 (${model})`, 'ok');
});
bus.on('identify:labels', ({ groups, count }) => log(`同定語彙: ${groups}軸 ${count}ラベルを適用`, 'ok'));
bus.on('identify:error', ({ message }) => log(`CLIPエラー: ${message}`, 'err'));

bus.on('object:identified', (r) => {
  if (!r.axes || !r.axes.length) return;
  const active = r.axes.filter(a => !a.suppressed);
  // 確信度の高い軸だけをラベル表示に採用 (低確信は「?」付き)
  const parts = active.map(a =>
    a.prob >= 0.5 ? a.label : (a.prob >= 0.3 ? a.label + '?' : null)).filter(Boolean);
  const text = r.axes.map(a =>
    a.suppressed ? `${a.axis}:—` : `${a.axis}:${a.label} ${(a.prob * 100) | 0}%`).join(' / ');
  log(`同定[${r.n}回目] #${r.id} ${jaLabel(r.label)} → ${text}`, 'ident');
  const tr = engine.tracker.tracks.find(t => t.id === r.id);
  if (tr) tr.clipLabel = parts.join('・') || null;
  identifiedNow.set(r.id, r);
});

// 消失時に「最終同定」を一次情報メモリへ書く (観測を重ねた最も確かな結果だけを残す)
bus.on('object:lost', (obj) => {
  const r = identifiedNow.get(obj.id);
  if (!r) return;
  identifiedNow.delete(obj.id);
  store.append({
    kind: 'identify', sessionId, id: obj.id,
    label: r.axes[0] ? r.axes[0].label : obj.label, cls: -1,
    votes: r.n,
    axes: r.axes.map(a => ({ axis: a.axis, label: a.label, prob: Math.round(a.prob * 1000) / 1000 })),
    embedding: [...r.embedding].map(v => Math.round(v * 10000) / 10000),
    ts: Date.now()
  }).then(refreshMemory);
});

/* ---------- 3D演出レイヤー (Three.js) ---------- */
let threeLayer = null;
$('chk-three').onchange = async (e) => {
  if (e.target.checked) {
    if (!threeLayer) threeLayer = new ThreeLayer(stage, bus);
    try {
      await threeLayer.enable();
      log('3D演出 ON (Three.js)', 'ok');
    } catch (err) {
      log(`Three.js読込失敗: ${err.message}`, 'err');
      e.target.checked = false;
    }
  } else if (threeLayer) {
    threeLayer.disable();
    log('3D演出 OFF', '');
  }
};

/* ---------- 拡張レイヤー (サンプル): チェックボックスで個別ON/OFF ---------- */
let handLayer = null, flowLayer = null, glitchLayer = null;

$('ext-hand').onchange = async (e) => {
  if (e.target.checked) {
    if (!handLayer) handLayer = new HandLayer(stage, bus, () => source);
    $('ext-status').textContent = 'MediaPipeロード中… (初回は約8MB取得)';
    try {
      await handLayer.enable();
      $('ext-status').textContent = `ハンドトラッキング稼働中 (${handLayer.delegate})`;
      log(`ハンドトラッキング ON (MediaPipe/${handLayer.delegate})`, 'ok');
    } catch (err) {
      $('ext-status').textContent = 'MediaPipeロード失敗';
      log(`MediaPipe失敗: ${err.message}`, 'err');
      e.target.checked = false;
    }
  } else if (handLayer) {
    handLayer.disable();
    log('ハンドトラッキング OFF', '');
  }
};
/* ピンチ位置を現在のトラックにヒットテスト → 「物体を掴む」を一次イベント化。
 * どのレイヤーからでも object:grabbed を購読して反応できる (3D演出/音/情報表示…) */
bus.on('gesture:pinch', ({ hand, x, y }) => {
  const hit = engine.tracker.tracks.find(t =>
    t.confirmed &&
    x >= t.bbox[0] && x <= t.bbox[0] + t.bbox[2] &&
    y >= t.bbox[1] && y <= t.bbox[1] + t.bbox[3]);
  const handJa = hand === 'Left' ? '左' : hand === 'Right' ? '右' : '?';
  if (hit) {
    bus.emit('object:grabbed', {
      id: hit.id, label: hit.label, clipLabel: hit.clipLabel || null,
      bbox: [...hit.bbox], hand, x, y
    });
    log(`掴んだ: ${jaLabel(hit.label)}${hit.clipLabel ? '≒' + hit.clipLabel : ''} #${hit.id} (${handJa}手ピンチ)`, 'appear');
  } else {
    log(`ピンチ (${handJa}手) @ ${(x * 100) | 0},${(y * 100) | 0}`, 'ident');
  }
});

$('ext-flow').onchange = async (e) => {
  if (e.target.checked) {
    if (!flowLayer) flowLayer = new FlowLayer(stage, bus);
    try {
      await flowLayer.enable();
      log('パーティクルフロー ON — 光の群れが同定物に棲みつきます', 'ok');
    } catch (err) {
      log(`パーティクルフロー失敗: ${err.message}`, 'err');
      e.target.checked = false;
    }
  } else if (flowLayer) {
    flowLayer.disable();
    log('パーティクルフロー OFF', '');
  }
};

$('ext-glitch').onchange = async (e) => {
  if (e.target.checked) {
    if (!glitchLayer) glitchLayer = new GlitchLayer(stage, bus, { cropProvider: cropFromPreview });
    try {
      await glitchLayer.enable();
      log('グリッチ具現化 ON — 出現は解像、消失は蒸発、掴みはほつれ', 'ok');
    } catch (err) {
      log(`グリッチ具現化失敗: ${err.message}`, 'err');
      e.target.checked = false;
    }
  } else if (glitchLayer) {
    glitchLayer.disable();
    log('グリッチ具現化 OFF', '');
  }
};

$('rng-conf').oninput = (e) => {
  const v = +e.target.value / 100;
  $('val-conf').textContent = v.toFixed(2);
  engine.setConf(v);
};
$('sel-rate').onchange = (e) => {
  const fps = +e.target.value;
  engine.setInferInterval(fps === 0 ? 0 : 1000 / fps);
  log(fps === 0 ? '推論レート: 最大' : `推論レート: ${fps}fps上限 (発熱対策)`, '');
};

window.addEventListener('resize', () => overlay.resize());

/* ---------- デバッグ用ハンドル (console/検証から内部状態にアクセス) ---------- */
window.__rvw = {
  bus, engine, store, cropFromPreview,
  get source() { return source; },
  get handLayer() { return handLayer; },
  get flowLayer() { return flowLayer; },
  get glitchLayer() { return glitchLayer; }
};

/* ---------- 起動 ---------- */
(async () => {
  $('badge-backend').textContent = '起動中…';
  await store.open();
  refreshMemory();
  try {
    await engine.init();
  } catch (e) {
    log(`初期化失敗: ${e.message}`, 'err');
    $('badge-backend').textContent = 'ERROR';
  }
})();
