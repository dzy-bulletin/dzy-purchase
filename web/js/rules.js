/* 前後端共用規則（plan.md 共用契約「數字」）。瀏覽器掛 window.Rules，Node 用 require。 */
(function (root) {
  'use strict';
  function round2(x) { return Math.round((x + Number.EPSILON) * 100) / 100; }
  function near(a, b) { return Math.abs(a - b) < 0.01; }
  /* 金額比對要四捨五入（Eason 2026-10-07）：x＝系統算出來的數，ref＝單上印的數。
     ref 是整數 → x 四捨五入到整數再比（5742.86＋287＝6029.86 → 6030 相符）；ref 有小數 → 比到小數 2 位。 */
  function moneyEq(x, ref) {
    if (x == null || ref == null) return false;
    return Number.isInteger(ref) ? Math.round(x + 1e-9) === ref : near(round2(x), ref);
  }
  /* 總額規則（一張單只套一條式子，不准 OR）：
     taxIncluded=0（預設）：各列金額加總 ＋ 稅額（空白＝0）＝ 總額；subtotal 有值時只核對 ≈ 各列加總。
     taxIncluded=1（品項金額已含稅，Eason 2026-10-04）：各列金額加總 ＝ 總額；
       subtotal 與 tax 都有值時須 subtotal ＋ tax ＝ 總額，只有其中一個有值或都空白時不核對。
     缺總額、無明細或任一列缺金額＝不相符。 */
  function sumCheck(amounts, subtotal, tax, total, taxIncluded) {
    var missing = total == null || !amounts.length || amounts.some(function (a) { return a == null; });
    var sum = round2(amounts.reduce(function (s, a) { return s + (a == null ? 0 : a); }, 0));
    var ok;
    if (taxIncluded) ok = !missing && moneyEq(sum, total) && (tax == null || (tax >= 0 && tax < total)) && (subtotal == null || tax == null || moneyEq(subtotal + tax, total));
    else ok = !missing && moneyEq(sum + (tax == null ? 0 : tax), total) && (subtotal == null || moneyEq(sum, subtotal));
    return { sum: sum, ok: ok, missing: missing };
  }
  /* 名稱比對與自動建檔門檻（前後端共用，Eason 2026-10-04）。
     nameKey：控制字元→空白→trim→NFKC（全形轉半形）→去所有空白→去括號 （）()［］[] 與「・·」→小寫。廠商、品項同一支。 */
  function cleanName(s) { return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim(); }
  function nameKey(s) { return cleanName(s).normalize('NFKC').replace(/[\s()\[\]・·･]/g, '').toLowerCase(); }
  var PURE_NUM_RE = /^[\d\s.,\-+*\/%$]+$/;
  var ITEM_STOP_WORDS = ['合計', '小計', '總計', '總額', '稅額', '營業稅', '折扣', '折讓', '運費', '備註', '找零'];
  /* 自動建立門檻：長度 2–60、非純數字／標點；品項另外不可等於或包含合計類字樣 */
  function okAutoVendorName(name) { var n = cleanName(name); return n.length >= 2 && n.length <= 60 && !PURE_NUM_RE.test(n); }
  function okAutoItemName(name) { var n = cleanName(name); return okAutoVendorName(n) && !ITEM_STOP_WORDS.some(function (w) { return n.indexOf(w) >= 0; }); }
  /* 入帳前提醒（Eason 2026-12-21）：統一品名框「打了字但沒從清單選定」。
     rows＝每列 { typed: 框內現有文字, itemId: 已選品項 id（沒選＝空）, shownName: 已選品項的名稱（沒選＝空字串） }。
     回傳未選定的列 [{ i: 列索引(0 起), typed: 框內文字（trim） }]：
       框內有字，且（沒有 itemId，或框內文字與已選品項名稱不同〔nameKey 正規化後比〕）。
     框內空白（含被清空後的自動建檔）、或框內文字＝已選品項名稱＝不提醒。 */
  function unselectedItems(rows) {
    var out = [];
    (rows || []).forEach(function (r, i) {
      var t = cleanName(r && r.typed);
      if (!t) return;
      if (r.itemId && nameKey(t) === nameKey(r.shownName)) return;
      out.push({ i: i, typed: t });
    });
    return out;
  }
  /* 品名框「打了字沒選定」的暫存（2026-12-21）：不靠時間期限，保留到從清單選定／清空／照樣入帳或儲存或離開確認才清。
     stash＝{ sid: 單據 id, text: 打的字 }，掛在明細列物件上（換單據＝換一批列物件，舊暫存自然消失；sid 不同的也不採用）。
     stashTyped：每次輸入後算新的暫存（打的字＝已顯示的品名＝沒有未選定→回 null）。
     resolveTyped：現在這格「打了什麼」——框內文字與已顯示品名不同＝正在打，以框內為準；否則看暫存。 */
  function stashTyped(slipId, value, shown) {
    var v = value == null ? '' : String(value);
    return v === String(shown == null ? '' : shown) ? null : { sid: slipId, text: v };
  }
  function resolveTyped(domValue, shown, stash, slipId) {
    var sh = shown == null ? '' : String(shown);
    if (domValue != null && String(domValue) !== sh) return String(domValue);
    if (stash && stash.sid === slipId && typeof stash.text === 'string' && stash.text !== sh) return stash.text;
    return domValue == null ? sh : String(domValue);
  }
  var Rules = { stashTyped: stashTyped, resolveTyped: resolveTyped, round2: round2, near: near, moneyEq: moneyEq, sumCheck: sumCheck, nameKey: nameKey, okAutoVendorName: okAutoVendorName, okAutoItemName: okAutoItemName, unselectedItems: unselectedItems };
  if (typeof module !== 'undefined' && module.exports) module.exports = Rules; else root.Rules = Rules;
})(typeof window !== 'undefined' ? window : this);
