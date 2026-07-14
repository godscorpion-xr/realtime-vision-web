# デプロイ手順

このリポジトリは**ビルド不要の静的サイト**。ルートの `index.html` がそのまま動く。
Vercel は HTTPS 配信なので、スマホ実機の `getUserMedia`(カメラ)もそのまま動作する。

## 1. GitHub へプッシュ (初回のみ認証が必要)

```sh
gh auth login          # ブラウザでGitHub認証 (初回のみ)
cd C:\Users\aroer\realtime-vision-web
gh repo create realtime-vision-web --public --source . --push
```

既にリモートを作った場合は `git push -u origin main` だけでよい。

## 2. Vercel で公開

### 方法A: ダッシュボード連携 (推奨 — push毎に自動デプロイ)
1. https://vercel.com/new を開き、GitHub リポジトリ `realtime-vision-web` を Import
2. Framework Preset は **Other**、Build Command **なし**、Output Directory **そのまま(ルート)**
3. Deploy → `https://<project>.vercel.app` が発行される

### 方法B: CLI 直接デプロイ
```sh
npx vercel login       # メールリンク認証 (初回のみ)
cd C:\Users\aroer\realtime-vision-web
npx vercel --prod
```

## 動作確認 (デプロイ後)

- `https://<project>.vercel.app/` — 標準 (YOLOv10n / COCO 80クラス)
- `https://<project>.vercel.app/?model=yoloe` — カスタム36語彙 (YOLOE)
- `https://<project>.vercel.app/?backend=wasm` — WASM強制 (低速環境の切り分け用)
- スマホ: カメラ許可ダイアログ→「📷 カメラ開始」。iOS Safariでも WASM フォールバックで動作する設計

## 注意

- `models/*.onnx` (計50MB) はリポジトリに同梱。Vercelの静的配信は100MB/ファイルまでなので問題ない
- 語彙を変えた新しい YOLOE を作る場合はローカルで `py export_yoloe.py` → 生成物をコミット
  (再エクスポートに必要な .pt / mobileclip_blt.ts は .gitignore 済みのためローカルにのみ存在する)
- ONNX Runtime 本体は jsDelivr CDN から、MobileCLIP は Hugging Face Hub から実行時取得
