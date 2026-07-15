# RVW — Realtime Vision Web

モバイル/Webブラウザで動くリアルタイム画像認識の**疎結合基盤**。
物体同定 → 環境連携 → ビジュアライズ → 一次情報メモリ → 送受信 を、
互いに直接依存しないレイヤーとして実装し、EventBus だけで配線する。

2026-07 のディープリサーチ(28ソース/133クレーム)に基づく設計。
リサーチ要旨はメモリ `realtime-vision-web-engine` を参照。

## 実行

```
node tools/dev-server.mjs          # http://localhost:8517
node build.mjs           # dist/rvw.html (単一HTML、221KB) を生成
```

- `?backend=wasm` でWASM強制 (Safari相当の経路を他ブラウザで検証する用)
- スマホ実機はHTTPSが必要 (getUserMedia制約) → ngrok / Cloudflare Tunnel等で配信

## アーキテクチャ

```
CameraSource / ImageSource / VideoSource     … フレーム供給 (同一IF、差し替え自由)
      │ ImageBitmap (所有権移転)
      ▼
VisionEngine ── infer-worker.js (別スレッド)  … ORT Web / YOLOv10n
      │  latest-winsゲート + 推論レート制限     WebGPU→WASM自動フォールバック
      │                                        (WebKitはJSEPバグ回避でWASM強制)
      ▼ IouTracker (同定 = 永続ID付与)
   EventBus ─────────────────────────────────  全レイヤーの唯一の合流点
      ├─ OverlayRenderer   … 角括弧フレーム+軌跡+ラベルチップ (viz層)
      ├─ VisionStore       … IndexedDB 一次情報メモリ (appear/lost保存・集計)
      ├─ attachEnrichment  … 知識照会 (内蔵辞書 ⇄ 外部APIに差し替え可)
      └─ Transport         … BroadcastChannel / WebSocket (構造化イベントのみ送信)
```

### バスのトピック

| topic | payload | 発火元 |
|---|---|---|
| `engine:ready` | `{backend}` | engine |
| `detections` | `{dets, ts, inferMs, seq}` | engine (毎推論) |
| `tracks` | トラック配列 | engine (毎推論) |
| `object:appeared / updated / lost` | `{id, label, cls, score, bbox, durationMs…}` | tracker確定 |
| `object:enriched` | `{id, label, info}` | knowledge |
| `stats` | `{cameraFps, inferFps, inferMs}` | engine (毎秒) |

### 送受信イベントのスキーマ

```json
{ "kind": "appear", "sessionId": "9849b2b5", "id": 9, "label": "person",
  "cls": 0, "score": 0.832, "bbox": [0.831, 0.363, 0.169, 0.447], "ts": 1784022665307 }
```

生映像は送らない。構造化イベントのみ(リサーチで確認したエッジ検出系の定石)。

## 検証済み (2026-07-14, 開発機ブラウザペイン)

- WebGPU: bus.jpg → バス94% + ヒト4名を正検出、推論20-37ms
- WASM (Safari相当経路): 同一検出、223ms/frame (シングルスレッド)
- IndexedDBメモリ: リロード跨ぎで累積・ラベル別集計OK
- BroadcastChannel: 構造化イベント送受信OK
- dist/rvw.html 単一ファイル: Worker Blob起動+HFモデル取得で全経路動作

## モデル差し替え / オープンボキャブラリ (v0.2で実装済み)

- `?model=yoloe` — 同梱の **YOLOE-11s カスタム36語彙版** (models/yoloe-11s-rvw.onnx, 40.6MB)
- `?model=<url>&names=<url>` — 任意のONNX+クラス名JSON
- 出力形状で自動判別: `[1,N,6]`=YOLOv10系(NMS内蔵) / `[1,4+nc(+32),N]`=YOLOv8/11/YOLOE系
  (セグモデルはoutput数で判定し末尾32行のマスク係数を自動除外)

**語彙の変更**: [export_yoloe.py](export_yoloe.py) の `VOCAB` を編集して `py export_yoloe.py`。
テキストプロンプトがONNXに再パラメータ化で焼き込まれるため、実行時のテキストエンコーダは不要。
(再エクスポートには models/yoloe-11s-seg.pt と mobileclip_blt.ts=572MB を使用)

## ゼロショット同定層 (MobileCLIP, v0.2で実装済み)

UIの「ゼロショット同定」に語彙をカンマ区切りで入力→適用。
- Transformers.js + **Xenova/mobileclip_s0** (q8) を module worker で実行 (失敗時 CLIP-ViT-B/16 に自動フォールバック)
- `object:appeared` を購読し、プレビューからクロップ→512次元埋め込み→コサイン照合
- 結果は `object:identified` で還流、オーバーレイに「ヒト≒man in warm coat」形式で二段表示
- **埋め込みは一次情報メモリに保存**され、後段の類似検索・クラスタリングの素材になる
- 注意: CLIPは英語プロンプトが安定。スコアは生コサイン(0.1〜0.35程度)で、ラベル間の相対順位で解釈する

## 既知の制約 (リサーチ由来)

- iOS Safari はJSメモリ約100-200MBで例外なしクラッシュ → モデルは量子化数十MB級に保つ
- モバイルGPUは連続30秒でサーマルスロットリング約3x → `推論レート` UI で上限を下げる
- WASMマルチスレッドは crossOriginIsolated 必須 → 単一HTML配布では threads=1 (設定済み)
- ORT WebのWorkerプロキシはWebGPU非互換 → Worker内でセッション生成する構成 (実装済み)

## 検証済み v0.2 (2026-07-14 追加分)

- YOLOE-11s カスタム語彙: bus.jpg → ヒト4+バス1 正検出、**43ms/frame (WebGPU)**
- MobileCLIP同定: 毛皮コートの人物→"man in warm coat"、黒ジャケット→"man in black jacket" を正しく区別
- 512次元埋め込みのIndexedDB保存を確認

## ロードマップ

1. **スマホ実機計測** — HTTPS配信でカメラ起動、fps/発熱/メモリ確認
2. ~~YOLOE統合~~ ✅ / ~~MobileCLIP-S0~~ ✅
3. **Three.jsビジュアライズ層** — OverlayRendererと同じ`tracks`購読で差し替え
4. **WebSocketサーバ例** — インスタレーション用の中央集約
5. **埋め込み活用** — メモリ内クラスタリング/類似検索、「見たものの地図」可視化
