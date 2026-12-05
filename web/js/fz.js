/* 字體大小（2026-12-05，管理系統「字體」設定；處理方式與約定見 test/fontsize.test.js 檔頭）。只在「嵌在管理系統裡」（API.embed）才用，獨立網址永遠是標準。
   段數代號 fz：1＝標準、2＝大、3＝特大。倍率（--fz＝1／1.15／1.3）寫在 css/style.css：:root[data-fz="2"|"3"]。
   來源有兩個：開頁時網址帶 fz=<1|2|3>（跟 ui=new 同一處）；已經開著的畫面收管理系統的 postMessage {type:'dzy-fz', fz}（common.js 的嵌入訊息監聽，驗過 origin 與 source）。
   不是 1／2／3（沒帶、空字串、小數、1.15、物件、陣列…）一律當 1。
   需先載入 api.js（讀 API.embed）；瀏覽器掛 window.Fz，Node 測試用 require。 */
(function (root) {
  'use strict';
  function parse(v) {
    var s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
    return s === '2' ? 2 : s === '3' ? 3 : 1;
  }
  function fromSearch(search) {
    var m = /(?:^|[?&])fz=([^&#]*)/.exec(search || ''), v = '';
    if (m) { try { v = decodeURIComponent(m[1]); } catch (e) { v = ''; } }
    return parse(v);
  }
  /* 套到 <html>：data-fz 一律寫（1 也寫，方便看出目前第幾段）；CSS 只認 2、3 */
  function apply(el, fz) { var n = parse(fz); el.setAttribute('data-fz', String(n)); return n; }
  /* 把網址的 fz= 同步成目前這段：頁內跳頁（?embed=dzy&…照帶 location.search）、整頁重新載入都不會跳回開頁時的舊大小；1 就拿掉參數。其他參數與 # 後面照舊 */
  function syncUrl(loc, hist, fz) {
    try {
      var n = parse(fz);
      var rest = String(loc.search || '').replace(/^\?/, '').split('&').filter(function (x) { return x && !/^fz=/.test(x); });
      if (n !== 1) rest.push('fz=' + n);
      hist.replaceState(hist.state, '', loc.pathname + (rest.length ? '?' + rest.join('&') : '') + (loc.hash || ''));
    } catch (e) { /* 不能改網址就算了，管理系統之後換頁還會再帶一次 */ }
  }
  var Fz = { parse: parse, fromSearch: fromSearch, apply: apply, syncUrl: syncUrl };
  if (typeof module !== 'undefined' && module.exports) module.exports = Fz;
  if (root && root.document) {
    root.Fz = Fz;
    if (root.API && root.API.embed) apply(root.document.documentElement, fromSearch(root.location.search));
  }
})(typeof window !== 'undefined' ? window : null);
