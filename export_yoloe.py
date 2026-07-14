# YOLOE → ONNX エクスポート (RVW用)
# 1) カスタム語彙版: テキストプロンプトを再パラメータ化してONNXに焼き込む (軽量・本命)
# 2) 語彙名JSONをWorker用に出力
import json
import shutil
from pathlib import Path

from ultralytics import YOLOE

ROOT = Path(__file__).parent
MODELS = ROOT / "models"
MODELS.mkdir(exist_ok=True)

# アート/都市観察向けの36語彙 (自由に編集して再実行)
VOCAB = [
    "person", "face", "hand", "bicycle", "car", "bus", "motorcycle", "tree",
    "flower", "potted plant", "bird", "cat", "dog", "insect", "building",
    "window", "door", "sign", "traffic light", "street lamp", "bottle", "cup",
    "book", "cell phone", "laptop", "camera", "chair", "table", "bag", "shoe",
    "umbrella", "clock", "mirror", "screen", "toy", "food",
]

model = YOLOE("models/yoloe-11s-seg.pt")  # 初回はカレントに自動DLされるので models/ へ移動済み
model.set_classes(VOCAB, model.get_text_pe(VOCAB))
path = model.export(format="onnx", opset=12, imgsz=640)
dst = MODELS / "yoloe-11s-rvw.onnx"
shutil.move(path, dst)
json.dump(VOCAB, open(MODELS / "yoloe-11s-rvw.names.json", "w", encoding="utf-8"), ensure_ascii=False)
print(f"exported: {dst} ({dst.stat().st_size/1e6:.1f} MB), vocab={len(VOCAB)}")
