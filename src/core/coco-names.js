/* COCO 80クラス + 日本語表示名 (UI/ログ用。Workerは英語名を自己完結で保持) */
const COCO_JA = {
  'person': 'ヒト', 'bicycle': '自転車', 'car': '自動車', 'motorcycle': 'バイク',
  'airplane': '飛行機', 'bus': 'バス', 'train': '電車', 'truck': 'トラック', 'boat': 'ボート',
  'traffic light': '信号機', 'fire hydrant': '消火栓', 'stop sign': '停止標識',
  'parking meter': 'パーキングメーター', 'bench': 'ベンチ', 'bird': '鳥', 'cat': 'ネコ',
  'dog': 'イヌ', 'horse': 'ウマ', 'sheep': 'ヒツジ', 'cow': 'ウシ', 'elephant': 'ゾウ',
  'bear': 'クマ', 'zebra': 'シマウマ', 'giraffe': 'キリン', 'backpack': 'リュック',
  'umbrella': '傘', 'handbag': 'ハンドバッグ', 'tie': 'ネクタイ', 'suitcase': 'スーツケース',
  'frisbee': 'フリスビー', 'skis': 'スキー板', 'snowboard': 'スノーボード',
  'sports ball': 'ボール', 'kite': '凧', 'baseball bat': 'バット', 'baseball glove': 'グローブ',
  'skateboard': 'スケートボード', 'surfboard': 'サーフボード', 'tennis racket': 'ラケット',
  'bottle': 'ボトル', 'wine glass': 'ワイングラス', 'cup': 'カップ', 'fork': 'フォーク',
  'knife': 'ナイフ', 'spoon': 'スプーン', 'bowl': 'ボウル', 'banana': 'バナナ',
  'apple': 'リンゴ', 'sandwich': 'サンドイッチ', 'orange': 'オレンジ', 'broccoli': 'ブロッコリー',
  'carrot': 'ニンジン', 'hot dog': 'ホットドッグ', 'pizza': 'ピザ', 'donut': 'ドーナツ',
  'cake': 'ケーキ', 'chair': '椅子', 'couch': 'ソファ', 'potted plant': '鉢植え',
  'bed': 'ベッド', 'dining table': 'テーブル', 'toilet': 'トイレ', 'tv': 'テレビ',
  'laptop': 'ノートPC', 'mouse': 'マウス', 'remote': 'リモコン', 'keyboard': 'キーボード',
  'cell phone': 'スマホ', 'microwave': '電子レンジ', 'oven': 'オーブン', 'toaster': 'トースター',
  'sink': 'シンク', 'refrigerator': '冷蔵庫', 'book': '本', 'clock': '時計', 'vase': '花瓶',
  'scissors': 'ハサミ', 'teddy bear': 'ぬいぐるみ', 'hair drier': 'ドライヤー',
  'toothbrush': '歯ブラシ'
};

function jaLabel(en) { return COCO_JA[en] || en; }

export { COCO_JA, jaLabel };
