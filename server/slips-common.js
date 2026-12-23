'use strict';
// 貨單共用小函式：照片檔路徑、廠商比對、品名／單位解析（給 postprocess 的 ctx）
const path = require('path');

// 共用文字正規化（#18）：控制字元→空白→trim→截長度。PUT 明細、辨識後處理、廠商記憶 alias、單位換算、品名建議全部走這一支，
// 才不會「存的」和「查的」差一個 tab 或差一個長度上限而對不上。
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
function normText(s, max) {
  const t = String(s == null ? '' : s).replace(CTRL_RE, ' ').trim();
  return max > 0 ? t.slice(0, max) : t;
}

// DB 裡的照片路徑照契約 data/photos/YYYYMM/<id>_<seq>.jpg；實際檔案在 DATA_DIR/photos/...
function photoFile(cfg, dbPath) { return path.join(cfg.DATA_DIR, dbPath.replace(/^data\//, '')); }

function matchVendor(db, brandId, name) {
  name = String(name || '').trim();
  if (!name) return null;
  const rows = db.prepare('SELECT id, name, aliases FROM vendors WHERE brand_id = ? AND active = 1 ORDER BY id').all(brandId);
  const norm = nameKey;
  const n = norm(name);
  for (const v of rows) {
    let al = []; try { al = JSON.parse(v.aliases || '[]'); } catch (e) { /* ignore */ }
    if ([v.name].concat(al).some((x) => x && norm(x) === n)) return v.id;
  }
  // 退而求其次：包含關係（至少 3 個字）。可能同時有好幾家（總店／分店、XX行／XX行冷凍部）：
  // 取「相符的字最長」的那家（＝兩個名字裡較短的那個的長度）；一樣長就取名字長度跟輸入最接近的，再一樣取先建的（id 小）。不再是誰先建就歸誰
  let best = null;
  for (const v of rows) {
    const vn = norm(v.name);
    if (!(vn.length >= 3 && n.length >= 3 && (n.includes(vn) || vn.includes(n)))) continue;
    const overlap = Math.min(vn.length, n.length), gap = Math.abs(vn.length - n.length);
    if (!best || overlap > best.overlap || (overlap === best.overlap && gap < best.gap)) best = { id: v.id, overlap, gap };
  }
  return best ? best.id : null;
}

// useAlias＝辨識當下才用廠商記憶自動帶品名；之後會計核對（recheck）只認明確的 item_id，清掉就是清掉
function makeCtx(db, brandId, vendorId, useAlias) {
  return {
    resolveItem(line) {
      if (line.item_id) {
        const it = db.prepare('SELECT id, base_unit FROM items WHERE id = ? AND brand_id = ?').get(line.item_id, brandId);
        if (it) return it;
      }
      if (useAlias && vendorId && line.raw_name) {
        return db.prepare('SELECT i.id, i.base_unit FROM item_aliases a JOIN items i ON i.id = a.item_id WHERE a.vendor_id = ? AND a.raw_name = ? AND i.brand_id = ? AND i.active = 1').get(vendorId, normText(line.raw_name, 200), brandId) || null;
      }
      return null;
    },
    hasConv(itemId, unit) { return !!db.prepare('SELECT 1 FROM unit_conv WHERE item_id = ? AND unit = ?').get(itemId, unit); }
  };
}

// 入帳自動建檔（plan.md「廠商與品項自動建立」）。
// 比對鍵 nameKey 與門檻函式在 web/js/rules.js（前後端共用）
const { nameKey, okAutoVendorName, okAutoItemName } = require('../web/js/rules');   // 前後端共用同一份
// 同品牌找廠商：名稱或別名 nameKey 相同（含已停用）；找不到回 null
function findVendorByName(db, brandId, name) {
  const k = nameKey(name); if (!k) return null;
  for (const v of db.prepare('SELECT id, name, aliases, active FROM vendors WHERE brand_id = ? ORDER BY active DESC, id').all(brandId)) {
    let al = []; try { al = JSON.parse(v.aliases || '[]'); } catch (e) { /* ignore */ }
    if ([v.name].concat(al).some((x) => x && nameKey(x) === k)) return v.id;
  }
  return null;
}
// 同品牌找統一品名：nameKey 相同（優先啟用中的）
function findItemByName(db, brandId, name) {
  const k = nameKey(name); if (!k) return null;
  for (const r of db.prepare('SELECT id, name FROM items WHERE brand_id = ? ORDER BY active DESC, id').all(brandId)) if (nameKey(r.name) === k) return r.id;
  return null;
}

module.exports = { nameKey, okAutoVendorName, okAutoItemName, findVendorByName, findItemByName, normText, photoFile, matchVendor, makeCtx };
