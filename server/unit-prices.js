'use strict';
// 進貨單價查詢（給門市營運系統的叫貨頁）：這家店已入帳貨單裡，每個「廠商＋品項＋單位」最近一次的單價。只讀。
// 哪些單算數、先後順序、稅別、未稅比例一律用 calc.js，不在這裡另寫。
// 輸出順序是契約的一部分：沿用 calc.confirmedLines 的先後（單據日期、入帳時間、單號、列號），舊到新。
// 營運端靠這個順序分同一天兩筆的新舊，不可改成依廠商或品項排。
const calc = require('./calc');

const unitOf = (u) => String(u == null ? '' : u).trim() || null;      // null、空字串、空白（含全形）都是「沒寫」

// 每組回最後一筆；最後一筆沒有未稅價（稅別 unknown）時，再多回同組最近一筆有未稅價的——加稅廠商要跳過沒有的往前找。
// 同一組回兩筆時，較舊（有未稅價）的在前、最新的在後。
function list(db, storeId) {
  const names = new Map(db.prepare('SELECT id, name FROM vendors').all().map((v) => [v.id, v.name]));
  const latest = new Map(), latestNet = new Map();                     // key → { at, row }；at＝先後順序
  let at = 0;
  for (const l of calc.confirmedLines(db, { storeId })) {
    if (!l.doc_date || l.item_id == null || !(Number.isFinite(l.unit_price) && l.unit_price > 0)) continue;
    const vendor = names.get(l.vendor_id) || l.vendor_name_raw || '';
    const unit = unitOf(l.unit);
    const key = JSON.stringify([vendor, l.item_id, unit]);
    const status = calc.taxStatusOf(l);
    const row = {
      vendor, itemId: l.item_id, itemName: l.item_name || '', unit,
      price: l.unit_price,                                            // 單上印的單價，不換算
      netPrice: status === 'unknown' ? null : l.unit_price * calc.netRatio(l),
      docDate: l.doc_date, qty: l.qty,
    };
    const hit = { at: at++, row };
    latest.set(key, hit);
    if (row.netPrice != null) latestNet.set(key, hit);
  }
  const out = [...latest.values()];
  for (const [key, hit] of latest) if (hit.row.netPrice == null && latestNet.has(key)) out.push(latestNet.get(key));
  return out.sort((a, b) => a.at - b.at).map((x) => x.row);
}

module.exports = { list };
