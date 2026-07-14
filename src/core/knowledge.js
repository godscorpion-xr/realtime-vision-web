/* Knowledge — 同定物と「外部環境」を繋ぐ非同期エンリッチメント層。
 * lookup(label) は Promise を返すプラガブル関数。
 * ここではオフライン内蔵辞書だが、同じ形のまま fetch() による
 * 外部API/知識ベース照会に差し替えられる (疎結合の要)。 */

const LOCAL_KNOWLEDGE = {
  'person':    { note: '観測者にして観測対象。環世界の交点。', tags: ['生物', '主体'] },
  'car':       { note: '都市の外骨格。平均寿命13年。', tags: ['機械', '移動'] },
  'bus':       { note: '公共の移動体。定員は日常の器。', tags: ['機械', '移動', '公共'] },
  'bicycle':   { note: '人力機械の最高効率形態。', tags: ['機械', '移動'] },
  'cat':       { note: '半家畜。青-緑2色型色覚の狩猟者。', tags: ['生物', '環世界'] },
  'dog':       { note: '3万年前に人と共進化した嗅覚の生き物。', tags: ['生物', '環世界'] },
  'bird':      { note: '4色型色覚。紫外線が見える。', tags: ['生物', '環世界'] },
  'bottle':    { note: '液体の保存器。都市の漂流物。', tags: ['人工物', '容器'] },
  'cup':       { note: '手の延長としての器。', tags: ['人工物', '容器'] },
  'chair':     { note: '身体の姿勢を固定する装置。', tags: ['人工物', '家具'] },
  'laptop':    { note: '計算の窓。もう一つの環世界への入口。', tags: ['機械', '計算'] },
  'cell phone':{ note: 'ポケットの中のセンサー群。', tags: ['機械', '計算'] },
  'book':      { note: '外部化された記憶の最古の形式。', tags: ['人工物', '記憶'] },
  'clock':     { note: '時間の空間化装置。', tags: ['人工物', '時間'] },
  'potted plant': { note: '切り取られ移植された自然。', tags: ['生物', '植物'] }
};

/* デフォルト実装: 内蔵辞書 (即時解決)。
 * 外部API版の例:
 *   async (label) => (await fetch(`https://api.example/entity?q=${label}`)).json() */
async function localLookup(label) {
  return LOCAL_KNOWLEDGE[label] || null;
}

/* attachEnrichment(bus, lookup) — object:appeared を購読し、
 * 照会結果を object:enriched として還流させる。 */
function attachEnrichment(bus, lookup = localLookup) {
  return bus.on('object:appeared', async (obj) => {
    try {
      const info = await lookup(obj.label);
      if (info) bus.emit('object:enriched', { id: obj.id, label: obj.label, info });
    } catch (_) { /* 外部照会失敗はイベント無しで握りつぶす (認識は止めない) */ }
  });
}

export { attachEnrichment, localLookup, LOCAL_KNOWLEDGE };
