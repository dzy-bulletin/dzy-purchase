'use strict';
/* 字體大小（2026-12-05，管理系統「字體」設定，第 2 批：貨單辨識系統）。
   約定（與管理系統、營運系統同一份）：段數 fz＝1／2／3，倍率 --fz＝1／1.15／1.3，密集表格 --fz-tbl＝min(--fz,1.15)；
   開頁網址帶 fz=、已開著的畫面收 postMessage {type:'dzy-fz', fz}；沒帶或不合法＝1；列印一律 1；標準段與改版前逐像素相同。
   rem／em 的處理：根字級（html）不動。font-size 寫 px 或 rem 的一律改成 calc(原值 * var(--fz))；em 是跟著父層字級算，父層已放大，不再另乘（不會疊兩次）；
   間距、寬高的 rem 不動（只放大字）。例外：logo 方塊 .logos .txt（固定 40px 的商標）、guide.html（獨立的操作教學頁）。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Fz = require('../web/js/fz.js');

const WEB = path.join(__dirname, '..', 'web');
const read = (p) => fs.readFileSync(path.join(WEB, p), 'utf8');

test('fz：只認 1／2／3，其餘（沒帶、空、小數、1.15、物件、陣列、0、4）一律 1', () => {
  assert.strictEqual(Fz.parse(2), 2); assert.strictEqual(Fz.parse('3'), 3); assert.strictEqual(Fz.parse(' 2 '), 2);
  for (const v of [undefined, null, '', 'abc', 0, 4, 1.15, '1.15', '2.5', {}, [], [2], true, NaN]) assert.strictEqual(Fz.parse(v), 1, String(v));
});

test('fz：fromSearch 讀網址 fz=，亂值當 1，其他參數不干擾', () => {
  assert.strictEqual(Fz.fromSearch('?embed=dzy&ui=new&fz=2'), 2);
  assert.strictEqual(Fz.fromSearch('?fz=3&embed=dzy'), 3);
  assert.strictEqual(Fz.fromSearch('?embed=dzy'), 1);
  assert.strictEqual(Fz.fromSearch(''), 1);
  assert.strictEqual(Fz.fromSearch('?embed=dzy&fz=9'), 1);
  assert.strictEqual(Fz.fromSearch('?embed=dzy&fz=%E0%A4%A'), 1);
  assert.strictEqual(Fz.fromSearch('?xfz=3'), 1);
});

test('fz：apply 寫 data-fz（1 也寫）；syncUrl 把網址的 fz= 同步，1 就拿掉，其他參數與 # 不動', () => {
  const attrs = {}; const el = { setAttribute: (k, v) => { attrs[k] = v; } };
  assert.strictEqual(Fz.apply(el, '3'), 3); assert.strictEqual(attrs['data-fz'], '3');
  assert.strictEqual(Fz.apply(el, 'x'), 1); assert.strictEqual(attrs['data-fz'], '1');
  let got; const hist = { state: null, replaceState: (s, t, u) => { got = u; } };
  Fz.syncUrl({ pathname: '/dzy-purchase/review.html', search: '?embed=dzy&ui=new&fz=1', hash: '#review' }, hist, 2);
  assert.strictEqual(got, '/dzy-purchase/review.html?embed=dzy&ui=new&fz=2#review');
  Fz.syncUrl({ pathname: '/p/review.html', search: '?embed=dzy&fz=3&ui=new', hash: '' }, hist, 1);
  assert.strictEqual(got, '/p/review.html?embed=dzy&ui=new');
  Fz.syncUrl({ pathname: '/p/a.html', search: '', hash: '#x' }, hist, 3);
  assert.strictEqual(got, '/p/a.html?fz=3#x');
});

test('css：倍率變數、表格倍率逐段明寫、列印強制 1', () => {
  const css = read('css/style.css');
  assert.match(css, /:root\{--fz:1;--fz-tbl:1;--fz-tr:1\}/);
  assert.match(css, /:root\[data-fz="2"\]\{--fz:1\.15;--fz-tbl:1\.15;--fz-tr:1\}/);
  assert.match(css, /:root\[data-fz="3"\]\{--fz:1\.3;--fz-tbl:1\.15;--fz-tr:\.8846154\}/);
  assert.ok(Math.abs(1.3 * 0.8846154 - 1.15) < 1e-6, '--fz-tr＝--fz-tbl÷--fz');
  assert.match(css, /table\{font-size:calc\(1em \* var\(--fz-tr\)\)\}/);
  assert.match(css, /@media print\{:root,:root\[data-fz\]\{--fz:1!important;--fz-tbl:1!important;--fz-tr:1!important\}\}/);
  assert.match(css, /table,\.chart\{--fz:var\(--fz-tbl\)\}/);
  assert.match(css, /--fs:calc\(16px \* var\(--fz\)\)/);
  assert.ok(!/min\(\s*var\(--fz/.test(css), '不靠 min()');
  assert.match(css, /:root\[data-fz="2"\] \.page,:root\[data-fz="3"\] \.page\{max-width:min\(1100px,100%\)\}/);      // 放大時 .page 不超出螢幕寬
});

test('掃描：網頁裡不能有沒乘 --fz 的 font-size（px／rem）；根字級不動；例外只有 logo 方塊', () => {
  const files = ['css/style.css', 'admin.html', 'reports.html', 'review.html', 'upload.html', 'js/common.js'];
  const left = [];
  for (const f of files) {
    read(f).split('\n').forEach((line, i) => {
      const re = /font-size\s*:\s*(-?[\d.]+)(px|rem)(?![\w%])/g; let m;
      while ((m = re.exec(line))) {
        if (/\.logos \.txt\{/.test(line)) continue;
        left.push(`${f}:${i + 1} ${m[0]}`);
      }
      const re2 = /font-size\s*:\s*calc\(.{0,40}/g;
      while ((m = re2.exec(line))) if (!/^font-size\s*:\s*calc\((-?[\d.]+(px|rem) \* var\(--fz\)|1em \* var\(--fz-tr\))\)/.test(m[0])) left.push(`${f}:${i + 1} ${m[0]}`);
    });
  }
  assert.deepStrictEqual(left, []);
  for (const f of files) for (const m of read(f).matchAll(/--fs\s*:\s*([^;}]*)/g)) assert.match(m[1], /var\(--fz\)/, f + ' 的 --fs 要乘 --fz：' + m[0]);
  assert.ok(!/html\s*\{[^}]*font-size/.test(read('css/style.css')), '不改根字級（rem 的間距才不會被連帶放大）');
  assert.ok(!/(^|[^\w-])font:\s*[^;}]*\d(px|rem)/.test(read('css/style.css')), 'font 簡寫不寫死字級，全走 --fs');
});

test('頁面：四個會嵌進管理系統的頁都載 fz.js（在 api.js 之後、common.js 之前）；訊息監聽收 dzy-fz', () => {
  for (const f of ['upload.html', 'review.html', 'reports.html', 'admin.html']) {
    const h = read(f);
    const a = h.indexOf('js/api.js'), z = h.indexOf('js/fz.js'), c = h.indexOf('js/common.js');
    assert.ok(a > 0 && z > a && c > z, f);
  }
  const c = read('js/common.js');
  assert.match(c, /m\.type === 'dzy-fz' && \(m\.v === undefined \|\| m\.v === 1\)/);
  // 來源檢查在 dzy-fz 之前：source＝window.parent 且 origin 在白名單
  assert.ok(c.indexOf("e.source !== window.parent || DZY_ORIGINS.indexOf(e.origin) < 0") < c.indexOf("m.type === 'dzy-fz'"));
});
