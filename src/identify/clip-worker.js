/* RVW CLIP同定Worker (module worker)
 * Transformers.js + MobileCLIP-S0 によるゼロショット同定。
 * ユーザー定義語彙のテキスト埋め込みを保持し、クロップ画像との
 * コサイン類似度で最良ラベルを返す。埋め込み(512次元)も返却し、
 * 一次情報メモリに保存できるようにする。
 *
 * プロトコル:
 *   in  : {type:'init', model?}    → out {type:'ready', model, dtype}
 *         {type:'labels', labels:[string]}  → out {type:'labels-ready', count}
 *         {type:'crop', reqId, id, bitmap}  → out {type:'identified', reqId, id,
 *                    best:{label,score}, all:[{label,score}], embedding:Float32Array}
 *   out : {type:'error', message, fatal}
 */
import {
  AutoTokenizer, CLIPTextModelWithProjection,
  AutoProcessor, CLIPVisionModelWithProjection,
  RawImage
} from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.2.0';

const DEFAULT_MODEL = 'Xenova/mobileclip_s0';
const FALLBACK_MODEL = 'Xenova/clip-vit-base-patch16';

let tokenizer = null, textModel = null, processor = null, visionModel = null;
let modelId = '';
let labelSet = [];          // [{label, emb:Float32Array}]
let template = 'A photo of a {}';

async function loadModel(id) {
  const opts = { dtype: 'q8' }; // WASM既定・軽量優先 (S0で約30MB級)
  tokenizer = await AutoTokenizer.from_pretrained(id);
  textModel = await CLIPTextModelWithProjection.from_pretrained(id, opts);
  processor = await AutoProcessor.from_pretrained(id);
  visionModel = await CLIPVisionModelWithProjection.from_pretrained(id, opts);
  modelId = id;
}

async function init(msg) {
  const want = msg.model || DEFAULT_MODEL;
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

async function setLabels(labels) {
  labelSet = [];
  if (!labels.length) { postMessage({ type: 'labels-ready', count: 0 }); return; }
  const texts = labels.map(l => template.replace('{}', l));
  // MobileCLIPのテキスト塔は固定長(77)入力のため max_length パディング必須
  const inputs = tokenizer(texts, { padding: 'max_length', truncation: true });
  const { text_embeds } = await textModel(inputs);
  const dim = text_embeds.dims[1];
  for (let i = 0; i < labels.length; i++) {
    labelSet.push({ label: labels[i], emb: l2normalize(text_embeds.data.slice(i * dim, (i + 1) * dim)) });
  }
  postMessage({ type: 'labels-ready', count: labelSet.length });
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

  const all = labelSet.map(({ label, emb: t }) => {
    let dot = 0;
    for (let i = 0; i < emb.length; i++) dot += emb[i] * t[i];
    return { label, score: dot };
  }).sort((a, b) => b.score - a.score);

  postMessage(
    { type: 'identified', reqId: msg.reqId, id: msg.id, best: all[0] || null, all, embedding: emb },
    [emb.buffer]
  );
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') await init(msg);
    else if (msg.type === 'labels') await setLabels(msg.labels);
    else if (msg.type === 'crop') await identify(msg);
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.message || err), fatal: msg.type === 'init' });
  }
};
