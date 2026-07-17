/* RVW 単一HTMLビルダー — node build.mjs で dist/rvw.html を生成する。
 * - 全ESモジュールを依存順に連結し、import/export行を除去して1本のスクリプトへ
 * - 推論Workerはソース文字列として内蔵 (実行時に Blob URL で起動)
 * - テスト画像は data URI で内蔵
 * - モデルとONNX Runtime本体は外部URL (合計20MB超のためHTML内蔵は非現実的)
 *   → dist先頭の window.__RVW_MODEL_URL__ を書き換えれば差し替え可能 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));

// 依存順 (後のファイルは前のファイルのグローバルを参照できる)
const MODULES = [
  'src/core/event-bus.js',
  'src/core/coco-names.js',
  'src/core/knowledge.js',
  'src/camera/sources.js',
  'src/track/tracker.js',
  'src/infer/engine.js',
  'src/viz/overlay.js',
  'src/memory/store.js',
  'src/net/transport.js',
  'src/identify/identifier.js',
  'src/viz/three-layer.js',
  'src/ext/hand-layer.js',
  'src/ext/flow-layer.js',
  'src/ext/glitch-layer.js',
  'src/app.js'
];

const MODEL_URL = 'https://huggingface.co/onnx-community/yolov10n/resolve/main/onnx/model.onnx';

function stripModuleSyntax(code, name) {
  return `/* ===== ${name} ===== */\n` + code
    .replace(/^import\s.*$/gm, '')
    .replace(/^export\s*\{[^}]*\};?\s*$/gm, '');
}

const parts = [];
for (const m of MODULES) {
  parts.push(stripModuleSyntax(await readFile(join(ROOT, m), 'utf8'), m));
}
const bundle = parts.join('\n');

const workerSrc = await readFile(join(ROOT, 'src/infer/infer-worker.js'), 'utf8');
const clipWorkerSrc = await readFile(join(ROOT, 'src/identify/clip-worker.js'), 'utf8');
const testImg = await readFile(join(ROOT, 'assets/bus.jpg'));
const html = await readFile(join(ROOT, 'index.html'), 'utf8');

const inject = `<script>
window.__RVW_WORKER_SRC__ = ${JSON.stringify(workerSrc)};
window.__RVW_CLIP_WORKER_SRC__ = ${JSON.stringify(clipWorkerSrc)};
window.__RVW_MODEL_URL__ = ${JSON.stringify(MODEL_URL)};
window.__RVW_TEST_IMAGE__ = "data:image/jpeg;base64,${testImg.toString('base64')}";
</script>
<script>
(function () {
${bundle}
})();
</script>`;

const out = html.replace('<script type="module" src="src/app.js"></script>', inject);
if (out === html) throw new Error('script tag placeholder not found in index.html');

await mkdir(join(ROOT, 'dist'), { recursive: true });
await writeFile(join(ROOT, 'dist/rvw.html'), out);
console.log(`dist/rvw.html generated (${(out.length / 1024).toFixed(0)} KB)`);
