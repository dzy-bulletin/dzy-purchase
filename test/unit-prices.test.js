'use strict';
// 單價查詢 GET /svc/unit-prices（給門市營運系統的叫貨頁）。廠商、品項、價格、金鑰全部虛構
const test = require('node:test');
const assert = require('node:assert');
const { startApp, PASS } = require('./helpers');

const KEY = 'test-svc-key-0123456789';
const sk = (code, key) => ({ 'X-Store-Key': key === undefined ? KEY : key, 'X-Store-Code': code });
const URL_PATH = '/svc/unit-prices';

async function start(cfg) {
  const t = await startApp({ cfg: Object.assign({ STORE_SVC_KEY: KEY, PRICE_FEED_STORES: ['C01'] }, cfg || {}) });
  const db = t.app.db;
  const vendor = (name) => Number(db.prepare("INSERT INTO vendors (brand_id, name) VALUES ('C', ?)").run(name).lastInsertRowid);
  const item = (name) => Number(db.prepare("INSERT INTO items (brand_id, name, category, base_unit) VALUES ('C', ?, '食材', '包')").run(name).lastInsertRowid);
  let seq = 0;
  // 直接寫一張貨單（含明細）。o 沒給的欄位用合理預設；回傳貨單 id
  const slip = (lines, o) => {
    const s = Object.assign({ id: 'S' + String(++seq).padStart(3, '0'), store: 'C01', status: 'confirmed', doc_date: '2026-10-01',
      confirmed_at: '2026-10-10T00:00:00.000Z', vendor_id: null, vendor_name_raw: null, tax: null, total: 100, tax_included: 0 }, o || {});
    const st = db.prepare('SELECT id, brand_id FROM stores WHERE code = ?').get(s.store);
    db.prepare(`INSERT INTO slips (id, client_id, store_id, brand_id, vendor_id, vendor_name_raw, status, doc_date, tax, total, tax_included, uploaded_at, confirmed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(s.id, 'c-' + s.id, st.id, st.brand_id, s.vendor_id, s.vendor_name_raw, s.status, s.doc_date,
      s.tax, s.total, s.tax_included, 'u', s.status === 'confirmed' ? s.confirmed_at : null);
    lines.forEach((l, i) => {
      const x = Object.assign({ raw_name: '原始寫法', item_id: null, qty: 1, unit: '包', unit_price: 10 }, l);
      db.prepare('INSERT INTO slip_lines (slip_id, seq, raw_name, item_id, qty, unit, unit_price, amount) VALUES (?,?,?,?,?,?,?,?)')
        .run(s.id, i + 1, x.raw_name, x.item_id, x.qty, x.unit, x.unit_price, 10);
    });
    return s.id;
  };
  const get = (headers, qs) => t.call('GET', URL_PATH + (qs || ''), { headers: headers || sk('C01') });
  const prices = async () => { const r = await get(); assert.strictEqual(r.status, 200, JSON.stringify(r)); return r.data.prices; };
  return { t, db, vendor, item, slip, get, prices };
}

test('回傳欄位與格式：{asOf, prices:[{vendor,itemId,itemName,unit,price,netPrice,docDate,qty}]}', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行'), i = x.item('假品項甲');
    x.slip([{ item_id: i, qty: 3, unit: '包', unit_price: 30 }], { vendor_id: v, doc_date: '2026-10-02' });
    const r = await x.get();
    assert.strictEqual(r.status, 200, JSON.stringify(r));
    assert.deepStrictEqual(Object.keys(r.data).sort(), ['asOf', 'prices']);
    assert.match(r.data.asOf, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.deepStrictEqual(r.data.prices, [{ vendor: '虛構甲商行', itemId: i, itemName: '假品項甲', unit: '包', price: 30, netPrice: 30, docDate: '2026-10-02', qty: 3 }]);
  } finally { await x.t.close(); }
});

test('沒有任何已入帳單 → prices 是空陣列', async () => {
  const x = await start();
  try { assert.deepStrictEqual(await x.prices(), []); } finally { await x.t.close(); }
});

test('同品項兩張：取單據日期新的（即使比較早入帳）', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行'), i = x.item('假品項甲');
    x.slip([{ item_id: i, unit_price: 55, qty: 5 }], { vendor_id: v, doc_date: '2026-10-09', confirmed_at: '2026-10-10T00:00:00.000Z' });
    x.slip([{ item_id: i, unit_price: 44, qty: 4 }], { vendor_id: v, doc_date: '2026-10-03', confirmed_at: '2026-10-20T00:00:00.000Z' });
    const p = await x.prices();
    assert.deepStrictEqual(p.map((r) => [r.price, r.docDate, r.qty]), [[55, '2026-10-09', 5]]);
  } finally { await x.t.close(); }
});

test('同一天：取後入帳的（不是看單號先後）', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行'), i = x.item('假品項甲');
    x.slip([{ item_id: i, unit_price: 61 }], { id: 'A-later', vendor_id: v, confirmed_at: '2026-10-12T09:00:00.000Z' });
    x.slip([{ item_id: i, unit_price: 62 }], { id: 'B-earlier', vendor_id: v, confirmed_at: '2026-10-12T08:00:00.000Z' });
    assert.deepStrictEqual((await x.prices()).map((r) => r.price), [61]);
  } finally { await x.t.close(); }
});

test('同一張單同品項兩列：取後面那一列', async () => {
  const x = await start();
  try {
    const i = x.item('假品項甲');
    x.slip([{ item_id: i, unit_price: 70 }, { item_id: i, unit_price: 71 }], { vendor_id: x.vendor('虛構甲商行') });
    assert.deepStrictEqual((await x.prices()).map((r) => r.price), [71]);
  } finally { await x.t.close(); }
});

test('取消入帳 → 回到前一張的價格；再沒有別張就不出現', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行'), i = x.item('假品項甲');
    const older = x.slip([{ item_id: i, unit_price: 20 }], { vendor_id: v, doc_date: '2026-10-01' });
    const newer = x.slip([{ item_id: i, unit_price: 25 }], { vendor_id: v, doc_date: '2026-10-08' });
    const acc = await x.t.login('acc-c', PASS.SEED_PASS_ACC_C);
    assert.deepStrictEqual((await x.prices()).map((r) => r.price), [25]);
    const u1 = await x.t.call('POST', `/slips/${newer}/unconfirm`, { token: acc, body: { reason: '單價打錯' } });
    assert.strictEqual(u1.ok, true, JSON.stringify(u1));
    assert.deepStrictEqual((await x.prices()).map((r) => [r.price, r.docDate]), [[20, '2026-10-01']]);
    const u2 = await x.t.call('POST', `/slips/${older}/unconfirm`, { token: acc, body: { reason: '單價打錯' } });
    assert.strictEqual(u2.ok, true, JSON.stringify(u2));
    assert.deepStrictEqual(await x.prices(), []);
  } finally { await x.t.close(); }
});

test('待核對、退回、別店、沒有單據日期、沒有 item_id 的都不出現', async () => {
  const x = await start({ PRICE_FEED_STORES: ['C01', 'M01'] });
  try {
    const v = x.vendor('虛構甲商行');
    const ids = ['假品項甲', '假品項乙', '假品項丙', '假品項丁', '假品項戊', '假品項己'].map((n) => x.item(n));
    x.slip([{ item_id: ids[0] }], { vendor_id: v });
    x.slip([{ item_id: ids[1] }], { vendor_id: v, status: 'review' });
    x.slip([{ item_id: ids[2] }], { vendor_id: v, status: 'returned' });
    x.slip([{ item_id: ids[3] }], { vendor_id: v, store: 'M01' });
    x.slip([{ item_id: ids[4] }], { vendor_id: v, doc_date: null });
    x.slip([{ item_id: ids[5] }], { vendor_id: v, doc_date: '' });
    x.slip([{ item_id: null }], { vendor_id: v });
    assert.deepStrictEqual((await x.prices()).map((r) => r.itemId), [ids[0]]);
    assert.deepStrictEqual((await x.get(sk('M01'))).data.prices.map((r) => r.itemId), [ids[3]]);
  } finally { await x.t.close(); }
});

test('三種稅別的 netPrice：untaxed 同 price；split 扣稅（不捨入）；unknown 是 null；price 一律是單上印的數字', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行');
    const [a, b, c] = ['假品項甲', '假品項乙', '假品項丙'].map((n) => x.item(n));
    x.slip([{ item_id: a, unit_price: 30 }], { vendor_id: v, tax_included: 0, tax: 20, total: 420 });
    x.slip([{ item_id: b, unit_price: 30 }], { vendor_id: v, tax_included: 1, tax: 20, total: 420 });
    x.slip([{ item_id: c, unit_price: 30 }], { vendor_id: v, tax_included: 1, tax: null, total: 420 });
    const by = Object.fromEntries((await x.prices()).map((r) => [r.itemId, r]));
    assert.deepStrictEqual([by[a].price, by[a].netPrice], [30, 30]);
    assert.strictEqual(by[b].price, 30);
    assert.strictEqual(by[b].netPrice, 30 * (400 / 420));
    assert.deepStrictEqual([by[c].price, by[c].netPrice], [30, null]);
  } finally { await x.t.close(); }
});

test('單價不是大於 0 的有限數字的列不出現，也不會蓋掉前一筆好的價格', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行');
    const bad = [null, 0, -5, '看不清楚', Infinity];
    const ids = bad.map((_, k) => x.item('假品項' + k));
    ids.forEach((id, k) => x.slip([{ item_id: id, unit_price: bad[k] }], { vendor_id: v }));
    const good = x.item('假品項好');
    x.slip([{ item_id: good, unit_price: 12.5 }], { vendor_id: v, doc_date: '2026-10-01' });
    x.slip([{ item_id: good, unit_price: 0 }], { vendor_id: v, doc_date: '2026-10-09' });
    assert.deepStrictEqual((await x.prices()).map((r) => [r.itemId, r.price]), [[good, 12.5]]);
  } finally { await x.t.close(); }
});

test('單位 null、空字串、空白（含全形）視為同一種「沒寫」，回 unit:null', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行'), i = x.item('假品項甲');
    [null, '', '   ', '　'].forEach((u, k) => x.slip([{ item_id: i, unit: u, unit_price: 80 + k }], { vendor_id: v, doc_date: `2026-10-0${k + 1}` }));
    const p = await x.prices();
    assert.deepStrictEqual(p.map((r) => [r.unit, r.price, r.docDate]), [[null, 83, '2026-10-04']]);
  } finally { await x.t.close(); }
});

test('同品項不同單位各一筆；不同廠商同品項各一筆；陣列由舊到新', async () => {
  const x = await start();
  try {
    const a = x.vendor('虛構甲商行'), b = x.vendor('虛構乙商行'), i = x.item('假品項甲');
    x.slip([{ item_id: i, unit: '斤', unit_price: 31 }], { vendor_id: a, doc_date: '2026-10-01' });
    x.slip([{ item_id: i, unit: '包', unit_price: 90 }], { vendor_id: a, doc_date: '2026-10-02' });
    x.slip([{ item_id: i, unit: '包', unit_price: 95 }], { vendor_id: b, doc_date: '2026-10-03' });
    x.slip([{ item_id: i, unit: '斤', unit_price: 33 }], { vendor_id: a, doc_date: '2026-10-04' });
    assert.deepStrictEqual((await x.prices()).map((r) => [r.vendor, r.unit, r.price]),
      [['虛構甲商行', '包', 90], ['虛構乙商行', '包', 95], ['虛構甲商行', '斤', 33]]);
  } finally { await x.t.close(); }
});

test('廠商名取 vendors.name；沒有對到廠商才用 vendor_name_raw', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行'), i = x.item('假品項甲'), j = x.item('假品項乙');
    x.slip([{ item_id: i }], { vendor_id: v, vendor_name_raw: '手寫的甲' });
    x.slip([{ item_id: j }], { vendor_id: null, vendor_name_raw: '虛構丙行' });
    const by = Object.fromEntries((await x.prices()).map((r) => [r.itemId, r.vendor]));
    assert.deepStrictEqual(by, { [i]: '虛構甲商行', [j]: '虛構丙行' });
  } finally { await x.t.close(); }
});

test('認證：沒金鑰、錯金鑰、缺代號、未知代號 401；使用者登入 token（門市／會計／admin）一律 403', async () => {
  const x = await start();
  try {
    assert.strictEqual((await x.t.call('GET', URL_PATH)).status, 401);
    assert.strictEqual((await x.get(sk('C01', 'wrong-key'))).status, 401);
    assert.strictEqual((await x.get({ 'X-Store-Key': KEY })).status, 401);
    assert.strictEqual((await x.get({ 'X-Store-Code': 'C01' })).status, 401);
    assert.strictEqual((await x.get(sk('NOPE'))).status, 401);
    for (const [acct, pw] of [['C01', PASS.SEED_PASS_C01], ['acc-c', PASS.SEED_PASS_ACC_C], ['admin', PASS.SEED_PASS_ADMIN]]) {
      const tk = await x.t.login(acct, pw);
      assert.ok(tk, acct);
      assert.strictEqual((await x.t.call('GET', URL_PATH, { token: tk })).status, 403, acct);
    }
  } finally { await x.t.close(); }
});

test('通道關閉（沒設服務金鑰）→ 401；PRICE_FEED_STORES 空或不含這家店 → 403', async () => {
  const off = await start({ STORE_SVC_KEY: '' });
  try { assert.strictEqual((await off.get()).status, 401); } finally { await off.t.close(); }
  const none = await start({ PRICE_FEED_STORES: [] });
  try { assert.strictEqual((await none.get()).status, 403); } finally { await none.t.close(); }
  const x = await start();
  try {
    const r = await x.get(sk('M01'));
    assert.deepStrictEqual([r.status, r.error, r.data], [403, 'FORBIDDEN', undefined]);
  } finally { await x.t.close(); }
});

test('店別只看驗出來的門市：query 帶別店代號／id 一律不採用', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行'), i = x.item('假品項甲'), j = x.item('假品項乙');
    x.slip([{ item_id: i }], { vendor_id: v });
    x.slip([{ item_id: j }], { vendor_id: v, store: 'M01' });
    const m01 = x.db.prepare("SELECT id FROM stores WHERE code = 'M01'").get().id;
    const r = await x.get(sk('C01'), `?store=M01&store_code=M01&code=M01&store_id=${m01}&storeId=${m01}`);
    assert.deepStrictEqual(r.data.prices.map((p) => p.itemId), [i]);
  } finally { await x.t.close(); }
});

test('服務金鑰仍打不進其他非白名單路由；unit-prices 只收 GET', async () => {
  const x = await start();
  try {
    for (const [m, p] of [['GET', '/review'], ['GET', '/items'], ['GET', '/slips/abc'], ['POST', '/slips/abc/unconfirm']]) {
      const r = await x.t.call(m, p, { headers: sk('C01'), body: m === 'GET' ? undefined : {} });
      assert.strictEqual(r.status, 403, `${m} ${p} → ${r.status}`);
    }
    assert.strictEqual((await x.t.call('POST', URL_PATH, { headers: sk('C01'), body: {} })).status, 404);
  } finally { await x.t.close(); }
});

test('唯讀：查詢前後資料庫沒有任何寫入', async () => {
  const x = await start();
  try {
    x.slip([{ item_id: x.item('假品項甲') }], { vendor_id: x.vendor('虛構甲商行') });
    const changes = () => x.db.prepare('SELECT total_changes() n').get().n;
    const before = changes();
    assert.strictEqual((await x.prices()).length, 1);
    await x.get(sk('M01'));
    assert.strictEqual(changes(), before);
  } finally { await x.t.close(); }
});

// 加稅廠商要跳過沒有未稅價的那筆找前一筆，所以最後一筆 netPrice 是 null 時要多回一筆有未稅價的
const UNKNOWN = { tax_included: 1, tax: null, total: 420 };
const SPLIT = { tax_included: 1, tax: 20, total: 420 };

test('最後一張 unknown、前面有 split → 回兩筆（多回的是最近一筆有未稅價的，排在前面）', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行'), i = x.item('假品項甲');
    x.slip([{ item_id: i, unit_price: 40, qty: 1 }], Object.assign({ vendor_id: v, doc_date: '2026-10-01' }, SPLIT));
    x.slip([{ item_id: i, unit_price: 42, qty: 2 }], Object.assign({ vendor_id: v, doc_date: '2026-10-02' }, SPLIT));
    x.slip([{ item_id: i, unit_price: 44, qty: 3 }], Object.assign({ vendor_id: v, doc_date: '2026-10-03' }, UNKNOWN));
    x.slip([{ item_id: i, unit_price: 46, qty: 4 }], Object.assign({ vendor_id: v, doc_date: '2026-10-04' }, UNKNOWN));
    assert.deepStrictEqual(await x.prices(), [
      { vendor: '虛構甲商行', itemId: i, itemName: '假品項甲', unit: '包', price: 42, netPrice: 42 * (400 / 420), docDate: '2026-10-02', qty: 2 },
      { vendor: '虛構甲商行', itemId: i, itemName: '假品項甲', unit: '包', price: 46, netPrice: null, docDate: '2026-10-04', qty: 4 },
    ]);
  } finally { await x.t.close(); }
});

test('整組都是 unknown → 只回最後一筆；別的單位、別的廠商的未稅價不借用', async () => {
  const x = await start();
  try {
    const a = x.vendor('虛構甲商行'), b = x.vendor('虛構乙商行'), i = x.item('假品項甲');
    x.slip([{ item_id: i, unit: '斤', unit_price: 31 }], Object.assign({ vendor_id: a, doc_date: '2026-10-01' }, SPLIT));
    x.slip([{ item_id: i, unit: '包', unit_price: 32 }], Object.assign({ vendor_id: b, doc_date: '2026-10-02' }, SPLIT));
    x.slip([{ item_id: i, unit: '包', unit_price: 33 }], Object.assign({ vendor_id: a, doc_date: '2026-10-03' }, UNKNOWN));
    x.slip([{ item_id: i, unit: '包', unit_price: 34 }], Object.assign({ vendor_id: a, doc_date: '2026-10-04' }, UNKNOWN));
    assert.deepStrictEqual((await x.prices()).filter((r) => r.vendor === '虛構甲商行' && r.unit === '包').map((r) => [r.price, r.netPrice]), [[34, null]]);
    assert.strictEqual((await x.prices()).length, 3);
  } finally { await x.t.close(); }
});

test('最後一筆有未稅價 → 只回一筆，即使更早的是 unknown', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行'), i = x.item('假品項甲');
    x.slip([{ item_id: i, unit_price: 40 }], Object.assign({ vendor_id: v, doc_date: '2026-10-01' }, SPLIT));
    x.slip([{ item_id: i, unit_price: 42 }], Object.assign({ vendor_id: v, doc_date: '2026-10-02' }, UNKNOWN));
    x.slip([{ item_id: i, unit_price: 44 }], { vendor_id: v, doc_date: '2026-10-03' });
    assert.deepStrictEqual((await x.prices()).map((r) => [r.price, r.netPrice]), [[44, 44]]);
  } finally { await x.t.close(); }
});

test('順序：同一天回兩筆時，先入帳（有未稅價）的在前、後入帳的在後', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行'), i = x.item('假品項甲');
    // 單號刻意反著排：順序要看入帳時間，不是單號
    x.slip([{ item_id: i, unit_price: 46 }], Object.assign({ id: 'A-later', vendor_id: v, confirmed_at: '2026-10-12T09:00:00.000Z' }, UNKNOWN));
    x.slip([{ item_id: i, unit_price: 42 }], Object.assign({ id: 'B-earlier', vendor_id: v, confirmed_at: '2026-10-12T08:00:00.000Z' }, SPLIT));
    assert.deepStrictEqual((await x.prices()).map((r) => [r.price, r.netPrice === null]), [[42, false], [46, true]]);
  } finally { await x.t.close(); }
});

test('順序：整個陣列照單據日期、入帳時間、單號、列號由舊到新，多回的那筆插在它原本的位置', async () => {
  const x = await start();
  try {
    const v = x.vendor('虛構甲商行');
    const [a, b, c, d] = ['假品項甲', '假品項乙', '假品項丙', '假品項丁'].map((n) => x.item(n));
    const at = '2026-10-20T00:00:00.000Z';
    x.slip([{ item_id: c, unit_price: 5 }], { id: 'P9', vendor_id: v, doc_date: '2026-10-05', confirmed_at: at });
    x.slip([{ item_id: a, unit_price: 2 }], Object.assign({ id: 'P1', vendor_id: v, doc_date: '2026-10-02', confirmed_at: at }, SPLIT));
    x.slip([{ item_id: a, unit_price: 6 }], Object.assign({ id: 'P2', vendor_id: v, doc_date: '2026-10-06', confirmed_at: at }, UNKNOWN));
    x.slip([{ item_id: d, unit_price: 3 }, { item_id: b, unit_price: 4 }], { id: 'P3', vendor_id: v, doc_date: '2026-10-03', confirmed_at: at });
    assert.deepStrictEqual((await x.prices()).map((r) => r.price), [2, 3, 4, 5, 6]);
  } finally { await x.t.close(); }
});
