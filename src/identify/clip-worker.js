/* RVW CLIP同定Worker v2 (module worker) — 継続観測・多軸同定
 *
 * v1からの改善:
 *  - 個体(トラックID)ごとに画像埋め込みを蓄積し「平均埋め込み」で判定
 *    → 1フレームのブレ・ボケ・オクルージョンに強い (観測を重ねるほど安定)
 *  - ラベルを「軸」(グループ)単位で持ち、軸ごとに独立して判定
 *    → 例: 軸「人物」「上着」「色」を同時に同定 = 細粒度化
 *  - スコアは softmax(logit_scale×cos) の確率に正規化 → 解釈可能な確信度
 *
 * プロトコル:
 *   in : {type:'init', model?}                    → {type:'ready', model}
 *        {type:'labels', groups:[{name,labels[]}]} → {type:'labels-ready', groups, labels}
 *        {type:'crop', reqId, id, bitmap}          → {type:'identified', reqId, id, n,
 *                axes:[{axis,label,prob,cos,runnerUp}], embedding:Float32Array(平均)}
 *        {type:'forget', id}                       (トラック消失時に蓄積を破棄)
 *   out: {type:'error', message, fatal}
 */
import {
  AutoTokenizer, CLIPTextModelWithProjection,
  AutoProcessor, CLIPVisionModelWithProjection,
  RawImage
} from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.2.0';

const MODEL_ALIASES = {
  s0: 'Xenova/mobileclip_s0',
  s1: 'Xenova/mobileclip_s1',
  s2: 'Xenova/mobileclip_s2',
  b16: 'Xenova/clip-vit-base-patch16'
};
const DEFAULT_MODEL = MODEL_ALIASES.s0;
const FALLBACK_MODEL = MODEL_ALIASES.b16;
const LOGIT_SCALE = 100; // CLIP系の標準 logit scale (≈ exp(4.6))

let tokenizer = null, textModel = null, processor = null, visionModel = null;
let modelId = '';
let groups = [];              // [{name, labels[], embs:[Float32Array]}]
let acc = new Map();          // trackId → {sum:Float32Array, n}
const template = 'A photo of a {}';

async function loadModel(id) {
  const opts = { dtype: 'q8' };
  tokenizer = await AutoTokenizer.from_pretrained(id);
  textModel = await CLIPTextModelWithProjection.from_pretrained(id, opts);
  processor = await AutoProcessor.from_pretrained(id);
  visionModel = await CLIPVisionModelWithProjection.from_pretrained(id, opts);
  modelId = id;
}

async function init(msg) {
  const want = MODEL_ALIASES[msg.model] || msg.model || DEFAULT_MODEL;
  try {
    await loadModel(want);
  } catch (e) {
    if (want !== FALLBACK_MODEL) await loadModel(FALLBACK_MODEL);
    else throw e;
  }
  postMessage({ type: 'ready', model: modelId });
}

function l2normalize(arr) {
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i] * arr[i];
  s = Math.sqrt(s) || 1;
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] / s;
  return out;
}

// 「どれでもない」抑制: 隠しラベル方式はCLIPでは汎用句が強く出過ぎて
// 正解まで潰すため不採用。代わりに生コサインの下限で判定する
// (無関係な軸 — 人物クロップに乗り物軸など — はコサイン自体が低い)
let minCos = 0.10;

async function setLabels(msg) {
  groups = [];
  acc.clear(); // 語彙が変わったら蓄積もリセット (古い判定と混ざらないように)
  if (typeof msg.minCos === 'number') minCos = msg.minCos;
  let total = 0;
  for (const g of msg.groups || []) {
    const labels = g.labels.filter(Boolean);
    if (!labels.length) continue;
    const texts = labels.map(l => template.replace('{}', l));
    // MobileCLIPのテキスト塔は固定長入力のため max_length パディング必須
    const inputs = tokenizer(texts, { padding: 'max_length', truncation: true });
    const { text_embeds } = await textModel(inputs);
    const dim = text_embeds.dims[1];
    const embs = labels.map((_, i) => l2normalize(text_embeds.data.slice(i * dim, (i + 1) * dim)));
    groups.push({ name: g.name, labels, embs });
    total += labels.length;
  }
  postMessage({ type: 'labels-ready', groups: groups.length, labels: total });
}

function scoreAxes(meanEmb) {
  return groups.map(g => {
    const cos = g.embs.map(t => {
      let d = 0;
      for (let i = 0; i < meanEmb.length; i++) d += meanEmb[i] * t[i];
      return d;
    });
    // softmax(logit_scale × cos) → ラベル集合内での確率
    const mx = Math.max(...cos);
    const ex = cos.map(c => Math.exp(LOGIT_SCALE * (c - mx)));
    const sum = ex.reduce((a, b) => a + b, 0);
    const probs = ex.map(e => e / sum);
    const order = probs.map((p, i) => i).sort((a, b) => probs[b] - probs[a]);
    const top = order[0], second = order[1];
    return {
      axis: g.name,
      label: g.labels[top],
      prob: probs[top],
      cos: cos[top],
      suppressed: cos[top] < minCos, // どのラベルにも似ていない → この軸は表示しない
      runnerUp: second !== undefined ? { label: g.labels[second], prob: probs[second] } : null
    };
  });
}

async function identify(msg) {
  const bmp = msg.bitmap;
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const image = new RawImage(new Uint8ClampedArray(data), width, height, 4);

  const inputs = await processor(image);
  const { image_embeds } = await visionModel(inputs);
  const emb = l2normalize(image_embeds.data);

  // 個体ごとの証拠蓄積: 平均埋め込みで判定 (単発のブレを吸収)
  let a = acc.get(msg.id);
  if (!a) { a = { sum: new Float32Array(emb.length), n: 0 }; acc.set(msg.id, a); }
  for (let i = 0; i < emb.length; i++) a.sum[i] += emb[i];
  a.n++;
  const mean = l2normalize(a.sum);

  postMessage(
    { type: 'identified', reqId: msg.reqId, id: msg.id, n: a.n, axes: scoreAxes(mean), embedding: mean },
    [mean.buffer]
  );
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') await init(msg);
    else if (msg.type === 'labels') await setLabels(msg);
    else if (msg.type === 'crop') await identify(msg);
    else if (msg.type === 'forget') acc.delete(msg.id);
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.message || err), fatal: msg.type === 'init' });
  }
};
