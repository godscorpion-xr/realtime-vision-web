# RVW — Realtime Vision Web

**Live**: https://realtime-vision-web.vercel.app / **Repo**: https://github.com/godscorpion-xr/realtime-vision-web
(mainへのpushで自動デプロイ)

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

## ゼロショット同定層 v2 (継続観測・多軸)

UIの「ゼロショット同定」に **1行=1軸** で語彙を入力→適用。

```
人物@person: businessman, tourist, worker, child
上着@person: fur coat, black jacket, hoodie, suit
色: black, white, beige, red, blue
```

- `軸名@yoloラベル: …` で「この検出クラスにだけ適用」(人に乗り物軸が付く誤適用を防止)
- **継続観測**: 追跡中の個体を約1.5秒ごとに再観測し、埋め込みを蓄積した平均で判定
  → 観測回数が増えるほど安定 (ログの `[n回目]` が票数)
- スコアは softmax確率 (%)。どのラベルにも似ていない軸 (コサイン<0.10) は「—」で非表示
- **モデル自動選択**: デスクトップ=CLIP-B/16 (高精度) / モバイル=MobileCLIP-S0 (軽量)。
  `?clip=s0|s1|s2|b16` で明示切替
- 最終同定 (消失時の平均埋め込み+全軸の結論) を一次情報メモリに保存
- 検証実績: バス→"electric city bus" 89%、毛皮コート→"man in warm fur coat" 97% (B/16)。
  S0では同ケースを誤答するため、精度が要る場面ではB/16以上を使う
- 注意: CLIPは英語プロンプトが安定。1軸2ラベル以上必要

## 既知の制約 (リサーチ由来)

- iOS Safari はJSメモリ約100-200MBで例外なしクラッシュ → モデルは量子化数十MB級に保つ
- モバイルGPUは連続30秒でサーマルスロットリング約3x → `推論レート` UI で上限を下げる
- WASMマルチスレッドは crossOriginIsolated 必須 → 単一HTML配布では threads=1 (設定済み)
- ORT WebのWorkerプロキシはWebGPU非互換 → Worker内でセッション生成する構成 (実装済み)

## 記憶の地図 (map.html)

蓄積した512次元埋め込みをPCAで2次元に投影した星図。**意味的に近いものは近くに並ぶ**
(検証例: バスは人々のクラスタから離れた位置に、毛皮コートの複数観測は互いに近接)。
- 意味的近傍 (cos>0.9) を線で結ぶ / hoverで軸別詳細 / 5秒毎に自動更新
- 記録される条件: ゼロショット同定を適用した個体が**画面から消える or ⏹停止**した時
  (停止時は `engine.flush()` が生存トラックを消失確定させる)

## 複数端末連携 (WebSocketリレー)

```
node tools/relay-server.mjs        # ws://<ホスト>:8521 (依存ゼロ・RFC6455最小実装)
```
各端末のUIで「送受信: WebSocket」を選びURLを指定すると、構造化イベント
(出現/消失) が全端末へブロードキャストされる。http://<ホスト>:8521 で接続数を確認可。
インスタレーション時はトンネル (Cloudflare Tunnel等) でwss化して公開する。

## 拡張レイヤー (サンプル集)

UIの「拡張レイヤー」カードから個別にON/OFF。全て既存コード無改変のEventBus購読レイヤーで、
新しい拡張はこの3つ (+3D演出) のどれかを雛形にコピーして作れる。

| 拡張 | 内容 | 実装 |
|---|---|---|
| ✋ ハンドトラッキング | MediaPipe Hands。21点骨格を左右色分け描画。親指-人差し指のピンチで `gesture:pinch` / 物体上なら `object:grabbed` | [hand-layer.js](src/ext/hand-layer.js) |
| 🔮 3Dシジル | 透視投影のワイヤー多面体+傾斜軌道リング+周回衛星。出現=ばね実体化 / 消失=粒子消散 / 掴み=衝撃波 | [three-layer.js](src/viz/three-layer.js) |
| ✨ パーティクルフロー | 同定物を周回する連続した光のリボン (傾いた楕円LineLoop×3、彗星の光が線上を流れる、先頭=白熱)。出現=螺旋収束 / 消失=展開霧散 / 掴み=半径が弾む | [flow-layer.js](src/ext/flow-layer.js) |
| ⚡ グリッチ具現化 | 出現/消失を実映像クロップへのシェーダーで演出 (スライス変位+RGB分離+ノイズディゾルブ+走査線)。出現=ノイズから解像 / 消失=引き裂かれて蒸発 / 掴み=現実がほつれるパルス | [glitch-layer.js](src/ext/glitch-layer.js) |

手の検証は `?img=assets/hand.jpg` でテスト画像を差し替えて行える。

## 検証済み v0.2 (2026-07-14 追加分)

- YOLOE-11s カスタム語彙: bus.jpg → ヒト4+バス1 正検出、**43ms/frame (WebGPU)**
- MobileCLIP同定: 毛皮コートの人物→"man in warm coat"、黒ジャケット→"man in black jacket" を正しく区別
- 512次元埋め込みのIndexedDB保存を確認

## ロードマップ

1. **スマホ実機計測** — HTTPS配信でカメラ起動、fps/発熱/メモリ確認
2. ~~YOLOE統合~~ ✅ / ~~MobileCLIP同定 (v2: 継続観測・多軸)~~ ✅
3. ~~Three.jsビジュアライズ層~~ ✅ / ~~WebSocketリレー~~ ✅ / ~~記憶の地図~~ ✅
4. **再同定 (re-identification)** — 埋め込み類似で「前に見た個体」の再訪を検出
5. **セグメンテーションマスク描画** — YOLOEのマスク係数は出力済み (現在未使用)
6. **記憶の地図の深化** — 時間軸アニメーション、セッション横断の重ね描き
