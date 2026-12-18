'use strict';
/* 核對頁新版版面（2026-12-19，嵌入管理系統新外觀 html.rv2）的靜態檢查。只換畫面：動作、掛勾、計算都照舊。
   行為（點得到、版面尺寸、手機兩層）由 e2e/review_ui.py 與 e2e/run.py 實際開瀏覽器驗。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const WEB = path.join(__dirname, '..', 'web');
const read = (p) => fs.readFileSync(path.join(WEB, p), 'utf8');
const rv = read('review.html');
const cm = read('js/common.js');
const css = read('css/style.css');

test('嵌入頂部：不再畫內頁大標題與說明小字，直接一排工具列（品牌＋各頁篩選槽 #tbx｜右邊分段按鈕 #esub）', () => {
  const m = cm.match(/if \(API\.embed\) return '<header class="topbar">(.*)<\/header>';/);
  assert.ok(m, 'topbarHTML 嵌入分支');
  assert.ok(!/<h1>|class="sub"|ehead/.test(m[1]), '嵌入分支沒有 h1／說明小字');
  assert.ok(/id="tbx"/.test(m[1]) && /id="esub"/.test(m[1]));
  assert.ok(!/用管理系統帳號自動登入/.test(cm + rv), '貨單網頁不畫「用管理系統帳號自動登入」那行（那行是管理系統畫的）');
});

test('頁內小切換是分段按鈕，不是品牌色膠囊；嵌入新外觀時品牌色換成管理系統藍、不用等寬字', () => {
  assert.ok(!/\.esub button\{[^}]*999px/.test(css), '不再是 999px 膠囊');
  assert.ok(/\.esub\{[^}]*background:#e8e8ed/.test(css), '分段按鈕底色');
  assert.ok(/html\.embed\.ui-new\{[^}]*--brand:#0066cc!important/.test(css), '品牌色在嵌入新外觀時＝管理系統藍');
  assert.ok(/--mono:var\(--sans\)/.test(css), '單號、金額不用等寬字（--mono 指向一般字型）');
});

test('新版在嵌入時一律開（或 e2e 測試開關）；獨立網址的舊版面保留', () => {
  assert.ok(/API\.embed \|\| rv2Hook/.test(cm) && /classList\.add\('embed', 'ui-new'\)/.test(cm), '嵌入一律新外觀；html.rv2 的開法');
  assert.ok(/purchase_rv2/.test(cm));
  for (const sel of ['.lcard', '.dscroll', '.dfoot', '.lside .item', '.photo']) assert.ok(rv.indexOf(sel) >= 0, '舊版選擇器還在：' + sel);
});

test('新版掛勾：篩選標籤、搜尋、只看有問題的、下一張、手寫說明、× 刪除、回清單都有固定 id／data（e2e 的按鈕稽核靠它）', () => {
  for (const id of ['chip_', 'fStore', 'fSearch', 'onlyBad', 'prevSlip', 'nextSlip', 'handEdit', 'backList', 'stBadge', 'posTxt', 'cntBad', 'cntUnm', 'cntAll', 'f_hand', 'reload']) assert.ok(rv.indexOf(id) >= 0, id);
  for (const k of ['raw_name', 'qty', 'unit', 'unit_price', 'amount', 'checked', 'item']) assert.ok(rv.indexOf('data-k="' + k + '"') >= 0 || rv.indexOf("'" + k + "'") >= 0, 'data-k=' + k);
  assert.ok(/data-del="' \+ i/.test(rv) && /data-pk="' \+ i/.test(rv) && /data-why="' \+ i/.test(rv));
  assert.ok(/id="r' \+ i \+ '"/.test(rv), '品項列 id=r<i>');
});

test('尺寸：左清單 270、右面板 420、欄位 3 欄、手機 ≤860 兩層（清單／單張）', () => {
  assert.ok(/html\.rv2 \.lside\{width:270px/.test(rv));
  assert.ok(/html\.rv2 \.detail\{width:420px/.test(rv));
  assert.ok(/html\.rv2 \.fg\{display:grid;grid-template-columns:repeat\(3,/.test(rv));
  assert.ok(/#app\.m-detail \.lside\{display:none\}/.test(rv) && /#app\.m-detail \.work\{display:flex\}/.test(rv));
  assert.ok(/html\.rv2 body\{height:100vh;height:100dvh\}/.test(rv), '整頁高度＝視窗高度，三欄各自捲');
});

test('每一列的原因預設看不到、滑過或點有問題的格子才浮出；× 滑過才出現', () => {
  assert.ok(/html\.rv2 \.lcard \.why\{[^}]*opacity:0;pointer-events:none/.test(rv));
  assert.ok(/html\.rv2 \.lcard:has\(input\.x:hover,input\.y:hover,input\.x:focus,input\.y:focus\) \.why\{opacity:1\}/.test(rv));
  assert.ok(/html\.rv2 \.lcard \.xdel\{[^}]*opacity:0/.test(rv) && /html\.rv2 \.lcard:hover \.xdel/.test(rv));
});

test('動作與計算沒動：入帳可否按仍是 missing／noTotal／unchecked／無明細；對帳卡的白話建議取自 sumWhy', () => {
  assert.ok(/var blocked = missing > 0 \|\| noTotal \|\| unchecked > 0 \|\| !cur\.lines\.length;/.test(rv));
  assert.ok(/b\.disabled = blocked;/.test(rv));
  assert.ok(/function adviceOf\(w\)/.test(rv) && /var w = ok \? '' : sumWhy\(c\)/.test(rv));
  for (const call of ["'/confirm'", "'/return'", "'/retry'", "'/reopen'", "'/unconfirm'", "method: 'PUT'"]) assert.ok(rv.indexOf(call) >= 0 || rv.indexOf(call.replace(/'/g, '')) >= 0, call);
});
