'use strict';
// 進貨單價查詢（給門市營運系統的叫貨頁）：這家店已入帳貨單裡，每個「廠商＋品項＋單位」最近一次的單價。只讀。
// 哪些單算數、先後順序、稅別、未稅比例一律用 calc.js，不在這裡另寫。
const calc = require('./calc');

const unitOf = (u) => String(u == null ? '' : u).trim() || null;      // null、空字串、空白（含全形）都是「沒寫」

// 回傳依「採用的那一筆」由舊到新排（單據日期、入帳時間、單號、列號）；同一天的兩筆，後面的就是後入帳的
function list(db, storeId) {
  const names = new Map(db.prepare('SELECT id, name FROM vendors').all().map((v) => [v.id, v.name]));
  const latest = new Map();
  for (const l of calc.confirmedLines(db, { storeId })) {
    if (!l.doc_date || l.item_id == null || !(Number.isFinite(l.unit_price) && l.unit_price > 0)) continue;
    const vendor = names.get(l.vendor_id) || l.vendor_name_raw || '';
    const unit = unitOf(l.unit);
    const key = JSON.stringify([vendor, l.item_id, unit]);
    const status = calc.taxStatusOf(l);
    latest.delete(key);                                               // 先刪再放，Map 的順序才會跟著最後一筆走
    latest.set(key, {
      vendor, itemId: l.item_id, itemName: l.item_name || '', unit,
      price: l.unit_price,                                            // 單上印的單價，不換算
      netPrice: status === 'unknown' ? null : l.unit_price * calc.netRatio(l),
      docDate: l.doc_date, qty: l.qty,
    });
  }
  return [...latest.values()];
}

module.exports = { list };
