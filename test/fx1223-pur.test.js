'use strict';
// 2026-12-23 全系統驗證後的修正（任務代號 PUR）：疑似重複入帳提醒、兩人同時改的版本檢查、價格提醒重算、廠商名稱比對、數字欄嚴格解析。資料全部虛構。
const test = require('node:test');
const assert = require('node:assert');
const { startApp, PASS, uuid } = require('./helpers');
const { parseNum, postprocess } = require('../server/postprocess');
const { matchVendor } = require('../server/slips-common');

const storeId = (db, code) => db.prepare('SELECT id FROM stores WHERE code = ?').get(code).id;
const vendorId = (db, brand, name) => db.prepare('SELECT id FROM vendors WHERE brand_id = ? AND name = ?').get(brand, name).id;
const itemId = (db, brand, name) => db.prepare('SELECT id FROM items WHERE brand_id = ? AND name = ?').get(brand, name).id;
let seq = 0;
// 待核對貨單（各列已打勾），可直接 PUT／confirm
function mkReview(db, { brand = 'C', store = 'C01', vendor = null, vendorRaw = null, date = '2026-10-05', docNo = null, lines }) {
  const id = `R${date.replace(/-/g, '')}-${String(++seq).padStart(4, '0')}`;
  const sum = lines.reduce((s, l) => s + l.amount, 0);
  db.prepare("INSERT INTO slips (id, client_id, store_id, brand_id, vendor_id, vendor_name_raw, status, doc_date, doc_no, tax, total, uploaded_at) VALUES (?,?,?,?,?,?,'review',?,?,0,?,?)")
    .run(id, uuid(), storeId(db, store), brand, vendor, vendorRaw, date, docNo, sum, '2026-10-01T00:00:00Z');
  lines.forEach((l, i) => db.prepare('INSERT INTO slip_lines (slip_id, seq, raw_name, item_id, qty, unit, unit_price, amount, checked) VALUES (?,?,?,?,?,?,?,?,1)')
    .run(id, i + 1, l.raw || 'x', l.item || null, l.qty == null ? 1 : l.qty, l.unit === undefined ? '包' : l.unit, l.price == null ? l.amount : l.price, l.amount));
  return id;
}
const L = (amount, extra) => Object.assign({ raw: '甲貨', amount, qty: 1, unit: '包', price: amount }, extra || {});
const get = async (t, token, id) => (await t.call('GET', `/slips/${id}`, { token })).data;

// ---------- 1 疑似重複入帳 ----------
test('疑似重複：同廠商、同日期、同總額的已入帳單 → 入帳被擋並列出是哪一張；確認「不是重複」才放行並留稽核紀錄', async () => {
  const t = await startApp();
  try {
    const db = t.app.db, acc = await t.login('acc-c', PASS.SEED_PASS_ACC_C);
    const v = vendorId(db, 'C', '測試肉品行');
    const a = mkReview(db, { vendor: v, docNo: 'N-1', lines: [L(400)] });
    const b = mkReview(db, { vendor: v, docNo: 'N-1', lines: [L(400)] });
    assert.strictEqual((await t.call('POST', `/slips/${a}/confirm`, { token: acc })).ok, true);      // 第一張沒有對手 → 正常入帳
    // 第二張：畫面詳情先帶 dup_candidates（待核對才有）
    const d = await get(t, acc, b);
    assert.deepStrictEqual(d.dup_candidates.map((x) => [x.id, x.same_store, x.same_doc_no, x.total, x.doc_date]), [[a, true, true, 400, '2026-10-05']]);
    assert.deepStrictEqual((await get(t, acc, a)).dup_candidates, []);                               // 已入帳的單不顯示
    // 沒確認 → 擋（409 DUPLICATE_SUSPECT，data.duplicates 說是哪一張）
    const r = await t.call('POST', `/slips/${b}/confirm`, { token: acc, body: {} });
    assert.strictEqual(r.ok, false); assert.strictEqual(r.status, 409); assert.strictEqual(r.error, 'DUPLICATE_SUSPECT');
    assert.deepStrictEqual(r.data.duplicates.map((x) => x.id), [a]);
    assert.strictEqual(db.prepare('SELECT status FROM slips WHERE id = ?').get(b).status, 'review');
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM audit WHERE action = 'dup_ack'").get().c, 0);
    // 只確認了別的單號 → 還是擋
    assert.strictEqual((await t.call('POST', `/slips/${b}/confirm`, { token: acc, body: { not_duplicate_of: ['S20200101-0001'] } })).error, 'DUPLICATE_SUSPECT');
    // 確認不是重複 → 入帳，稽核留紀錄（誰、哪一張、看過的對手）
    const ok = await t.call('POST', `/slips/${b}/confirm`, { token: acc, body: { not_duplicate_of: [a] } });
    assert.strictEqual(ok.ok, true, JSON.stringify(ok));
    const au = db.prepare("SELECT who, slip_id, after FROM audit WHERE action = 'dup_ack'").all();
    assert.strictEqual(au.length, 1); assert.strictEqual(au[0].slip_id, b);
    assert.deepStrictEqual(JSON.parse(au[0].after).not_duplicate_of, [a]); assert.ok(au[0].who);
    // 取消入帳 a 之後，再入帳第三張同樣的單：對手只剩 b
    const c = mkReview(db, { vendor: v, lines: [L(400)] });
    assert.deepStrictEqual((await t.call('POST', `/slips/${c}/confirm`, { token: acc, body: {} })).data.duplicates.map((x) => x.id), [a, b]);
    assert.strictEqual((await t.call('POST', `/slips/${a}/unconfirm`, { token: acc, body: { reason: '測試' } })).ok, true);
    assert.deepStrictEqual((await t.call('POST', `/slips/${c}/confirm`, { token: acc, body: {} })).data.duplicates.map((x) => x.id), [b]);
  } finally { await t.close(); }
});

test('疑似重複：廠商、日期、總額任何一個不同、或別的品牌，都不算；金額差 0.01 也不算；跨門市同品牌算（標出不同門市）；廠商沒對到時看名稱', async () => {
  const t = await startApp();
  try {
    const db = t.app.db, acc = await t.login('acc-c', PASS.SEED_PASS_ACC_C), accM = await t.login('acc-m', PASS.SEED_PASS_ACC_M);
    db.prepare("INSERT INTO stores (brand_id, code, name, pass_hash) VALUES ('C','C02','央廚二店（測試）','h')").run();
    const v1 = vendorId(db, 'C', '測試肉品行'), v2 = vendorId(db, 'C', '範例蔬果行');
    const base = mkReview(db, { vendor: v1, lines: [L(400)] });
    assert.strictEqual((await t.call('POST', `/slips/${base}/confirm`, { token: acc })).ok, true);
    const mustPass = async (o) => { const id = mkReview(db, o); const r = await t.call('POST', `/slips/${id}/confirm`, { token: acc, body: {} }); assert.strictEqual(r.ok, true, JSON.stringify(o) + JSON.stringify(r)); return id; };
    await mustPass({ vendor: v2, lines: [L(400)] });                       // 別家廠商
    await mustPass({ vendor: v1, date: '2026-10-06', lines: [L(400)] });   // 別天
    await mustPass({ vendor: v1, lines: [L(401)] });                       // 別的金額
    await mustPass({ vendor: v1, lines: [L(400.01)] });                    // 差 0.01
    // 別的品牌（M 品牌同廠商名稱）
    const vm = vendorId(db, 'M', '測試肉品行');
    const m = mkReview(db, { brand: 'M', store: 'M01', vendor: vm, lines: [L(400)] });
    assert.strictEqual((await t.call('POST', `/slips/${m}/confirm`, { token: accM, body: {} })).ok, true);
    // 同品牌別家門市：算，並標出 same_store＝false
    const x = mkReview(db, { store: 'C02', vendor: v1, lines: [L(400)] });
    const rx = await t.call('POST', `/slips/${x}/confirm`, { token: acc, body: {} });
    assert.strictEqual(rx.error, 'DUPLICATE_SUSPECT'); assert.deepStrictEqual(rx.data.duplicates.map((d) => [d.id, d.same_store, d.store_code]), [[base, false, 'C01']]);
    // 廠商沒對到（只有原字串）：名稱正規化後相同才算（全半形空白、大小寫視同）
    const r1 = mkReview(db, { vendorRaw: 'Foo Bar Foods', date: '2026-10-09', lines: [L(77)] });
    assert.strictEqual((await t.call('POST', `/slips/${r1}/confirm`, { token: acc, body: {} })).ok, true);
    const r2 = mkReview(db, { vendorRaw: 'foo　bar foods', date: '2026-10-09', lines: [L(77)] });
    const rr = await t.call('POST', `/slips/${r2}/confirm`, { token: acc, body: {} });
    assert.strictEqual(rr.error, 'DUPLICATE_SUSPECT');
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM vendors WHERE auto_created = 1').get().c, 1, '被擋的那次不能留下自動建的廠商（交易已回滾）');
  } finally { await t.close(); }
});

// ---------- 2 兩位會計同時改：版本檢查 ----------
test('版本檢查：後存的人帶舊版本 → STALE_VERSION，先存的內容不被蓋掉；沒帶 version 照舊；內容沒變不算衝突；入帳也檢查', async () => {
  const t = await startApp();
  try {
    const db = t.app.db, acc = await t.login('acc-c', PASS.SEED_PASS_ACC_C), admin = await t.login('admin', PASS.SEED_PASS_ADMIN);
    const v = vendorId(db, 'C', '測試肉品行');
    const id = mkReview(db, { vendor: v, lines: [L(100)] });
    const d0 = await get(t, acc, id);
    assert.match(d0.version, /^[0-9a-f]{16}$/);
    assert.strictEqual((await get(t, admin, id)).version, d0.version, '同一份內容，兩個人看到同一個版本碼');
    // 乙（admin 當第二個人）先改總額存檔 → 成功，版本碼換新
    const b1 = await t.call('PUT', `/slips/${id}`, { token: admin, body: { total: 900, version: d0.version } });
    assert.strictEqual(b1.ok, true, JSON.stringify(b1)); assert.notStrictEqual(b1.data.version, d0.version);
    // 甲拿舊畫面存檔 → 擋，訊息講白；乙的 900 還在
    const a1 = await t.call('PUT', `/slips/${id}`, { token: acc, body: { total: 100, version: d0.version } });
    assert.strictEqual(a1.ok, false); assert.strictEqual(a1.status, 409); assert.strictEqual(a1.error, 'STALE_VERSION'); assert.match(a1.message, /剛被別人改過.*重新整理/);
    assert.strictEqual((await get(t, acc, id)).total, 900);
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM audit WHERE action = 'edit'").get().c, 1, '被擋的那次不寫稽核');
    // 甲重新整理（拿新版本碼）再存 → 成功
    const a2 = await t.call('PUT', `/slips/${id}`, { token: acc, body: { total: 950, version: b1.data.version } });
    assert.strictEqual(a2.ok, true);
    // 明細列被改也算（不只表頭）
    const d2 = await get(t, acc, id);
    const ln = d2.lines[0];
    const chg = await t.call('PUT', `/slips/${id}`, { token: admin, body: { version: d2.version, lines: [{ id: ln.id, raw_name: ln.raw_name, unit: ln.unit, qty: ln.qty, unit_price: ln.unit_price, amount: 120, item_id: null, checked: 1 }] } });
    assert.strictEqual(chg.ok, true);
    assert.strictEqual((await t.call('PUT', `/slips/${id}`, { token: acc, body: { total: 1, version: d2.version } })).error, 'STALE_VERSION');
    // 沒帶 version：照舊能存（舊前端、腳本、既有測試）
    assert.strictEqual((await t.call('PUT', `/slips/${id}`, { token: acc, body: { total: 120 } })).ok, true);
    // 內容改了又改回去 → 版本碼回到原本，不算衝突
    const d3 = await get(t, acc, id);
    await t.call('PUT', `/slips/${id}`, { token: admin, body: { total: 777 } });
    await t.call('PUT', `/slips/${id}`, { token: admin, body: { total: d3.total } });
    assert.strictEqual((await t.call('PUT', `/slips/${id}`, { token: acc, body: { total: 130, version: d3.version } })).ok, true);
    // 入帳也檢查：帶舊版本碼 → STALE_VERSION，沒入帳
    const d4 = await get(t, acc, id);
    await t.call('PUT', `/slips/${id}`, { token: admin, body: { total: 5555 } });
    const c1 = await t.call('POST', `/slips/${id}/confirm`, { token: acc, body: { version: d4.version } });
    assert.strictEqual(c1.error, 'STALE_VERSION'); assert.strictEqual(db.prepare('SELECT status FROM slips WHERE id = ?').get(id).status, 'review');
  } finally { await t.close(); }
});

// ---------- 3 價格提醒：補較早的單、基準取消入帳 → 重算 ----------
test('價格提醒重算：補入較早日期的單 → 後面那張的提醒跟著改（相同價就撤掉）；基準單取消入帳 → 提醒撤銷；再入帳回來又出現', async () => {
  const t = await startApp();
  try {
    const db = t.app.db, acc = await t.login('acc-c', PASS.SEED_PASS_ACC_C);
    const v = vendorId(db, 'C', '測試肉品行'), hb = itemId(db, 'C', '測試高麗菜');
    const mk = (date, price) => mkReview(db, { vendor: v, date, lines: [L(price * 10, { raw: '高麗菜', item: hb, qty: 10, unit: '公斤', price })] });
    const confirm = async (id) => { const r = await t.call('POST', `/slips/${id}/confirm`, { token: acc, body: {} }); assert.strictEqual(r.ok, true, JSON.stringify(r)); };
    const alerts = async () => (await t.call('GET', '/alerts', { token: acc })).data.map((a) => [a.slip_id, a.prev_price, a.new_price, a.direction]).sort();
    const e1 = mk('2026-06-10', 100), e2 = mk('2026-06-20', 120), e0 = mk('2026-06-15', 120);
    await confirm(e1); await confirm(e2);
    assert.deepStrictEqual(await alerts(), [[e2, 100, 120, 'up']]);
    const idBefore = db.prepare('SELECT id, created_at FROM price_alerts').get();
    await confirm(e0);                        // 補一張較早（6/15）的單：它自己 100→120 漲；6/20 那張基準變 6/15（120）→ 相同、不該再提醒
    assert.deepStrictEqual(await alerts(), [[e0, 100, 120, 'up']]);
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM price_alerts WHERE id = ?').get(idBefore.id).c, 0);
    // 基準 e1 取消入帳 → e0 沒有前一筆：提醒撤銷；e2 vs e0 相同
    assert.strictEqual((await t.call('POST', `/slips/${e1}/unconfirm`, { token: acc, body: { reason: '測試' } })).ok, true);
    assert.deepStrictEqual(await alerts(), []);
    // e1 重新入帳 → 回到上面的結果
    await confirm(e1);
    assert.deepStrictEqual(await alerts(), [[e0, 100, 120, 'up']]);
    // 取消 e0（中間那張）→ e2 的基準變回 e1：100→120 又出現
    assert.strictEqual((await t.call('POST', `/slips/${e0}/unconfirm`, { token: acc, body: { reason: '測試' } })).ok, true);
    assert.deepStrictEqual(await alerts(), [[e2, 100, 120, 'up']]);
    // 沒變的提醒保留原本的 id 與建立時間（重算不重發）
    const keep = db.prepare('SELECT id, created_at FROM price_alerts').get();
    const e3 = mk('2026-06-25', 120); await confirm(e3);              // 價格同 e2 → 不產生；e2 的提醒原封不動
    assert.deepStrictEqual(db.prepare('SELECT id, created_at FROM price_alerts').all().map((r) => [r.id, r.created_at]), [[keep.id, keep.created_at]]);
  } finally { await t.close(); }
});

// ---------- 4 廠商名稱比對 ----------
test('廠商名稱比對：完全相符優先；沒有才退回包含比對，且取相符最長的一家（不是先建的）', async () => {
  const t = await startApp();
  try {
    const db = t.app.db;
    const add = (name, aliases) => Number(db.prepare("INSERT INTO vendors (brand_id, name, aliases, active) VALUES ('C', ?, ?, 1)").run(name, JSON.stringify(aliases || [])).lastInsertRowid);
    const short = add('甲乙丙商行'), long1 = add('甲乙丙丁戊商行'), other = add('完全不同行');
    // 輸入「甲乙丙丁戊」：包含「甲乙丙」(3 字)也被「甲乙丙丁戊商行」包含(5 字) → 取相符較長的後者，雖然前者先建
    assert.strictEqual(matchVendor(db, 'C', '甲乙丙丁戊'), long1);
    // 完全相符（含全半形空白、大小寫）優先於任何包含比對
    assert.strictEqual(matchVendor(db, 'C', '甲乙丙商行'), short);
    assert.strictEqual(matchVendor(db, 'C', ' 甲乙丙丁戊商行 '), long1);
    // 別名完全相符優先
    const al = add('某某公司', ['簡稱大大']);
    assert.strictEqual(matchVendor(db, 'C', '簡稱大大'), al);
    // 沒有任何相符 → null；太短（<3 字）不做包含比對
    assert.strictEqual(matchVendor(db, 'C', '毫無關係的名字'), null);
    assert.strictEqual(matchVendor(db, 'C', '甲乙'), null);
    // 相符長度一樣：取名字長度跟輸入較接近的；再一樣取先建的
    const a1 = add('東西南北大行'), a2 = add('東西南北大行冷凍部');
    assert.strictEqual(matchVendor(db, 'C', '東西南北大'), a1);
    void other; void a2;
    // 上傳時也走同一套：門市輸入「甲乙丙丁戊」→ 歸到 long1
    const st = await t.login('C01', PASS.SEED_PASS_C01);
    const up = await t.upload(st, { vendor_name: '甲乙丙丁戊' });
    assert.strictEqual(db.prepare('SELECT vendor_id FROM slips WHERE id = ?').get(up.data.id).vendor_id, long1);
  } finally { await t.close(); }
});

// ---------- 5 數字欄嚴格解析 ----------
test('parseNum 嚴格：1e3、12abc、約100、1.2.3 這類 → null；正常寫法（千分位、全形、$、NT$、元）照收；辨識結果另收黏著的單位字，人工輸入不收', () => {
  for (const bad of ['1e3', '1E3', '12abc', 'abc12', '約100', '1.2.3', '1-2', '--5', '', '   ', '.5', '5.', '+5', 'NaN', 'Infinity', '0x10', '１e3', '12 abc', '1,2,3x', null, undefined, true, NaN, Infinity]) {
    assert.strictEqual(parseNum(bad), null, `不該收：${String(bad)}`);
  }
  for (const [raw, want] of [['1,500', 1500], ['１,０００', 1000], ['1500', 1500], ['-3.5', -3.5], ['0.25', 0.25], [' 12 ', 12], ['$1,200', 1200], ['NT$ 1.5', 1.5], ['120元', 120], ['3.456', 3.46], [7, 7], [2.345, 2.35]]) {
    assert.strictEqual(parseNum(raw), want, String(raw));
    assert.strictEqual(parseNum(raw, { strict: true }), want, '人工輸入也收：' + String(raw));
  }
  for (const [raw, want] of [['１,000kg', 1000], ['2包', 2], ['15公斤', 15], ['3.5 KG', 3.5], ['10pcs', 10]]) {
    assert.strictEqual(parseNum(raw), want, String(raw));                           // 辨識結果：單位黏在後面照收
    assert.strictEqual(parseNum(raw, { strict: true }), null, '人工輸入不收單位字：' + String(raw));
  }
});

test('辨識結果裡不合法的數字欄 → 該欄讀不出（null）、不是亂取一段數字；單列金額讀不出 → 不自動補', () => {
  const ai = { vendor: '測試肉品行', date: '2026-10-05', doc_no: 'A', lines: [{ name: '甲', qty: '1e3', unit: '包', unit_price: '12abc', amount: '約100' }, { name: '乙', qty: '2', unit: '包', unit_price: '5', amount: '10' }], subtotal: '', tax: '1e1', total: '12abc', handwritten_changes: '無' };
  const r = postprocess(ai, '2026-10-05', { resolveItem: () => null, hasConv: () => false });
  assert.deepStrictEqual([r.lines[0].qty, r.lines[0].unit_price, r.lines[0].amount], [null, null, null]);
  assert.deepStrictEqual([r.total, r.tax], [null, null]);
  assert.deepStrictEqual([r.lines[1].qty, r.lines[1].unit_price, r.lines[1].amount], [2, 5, 10]);
  assert.ok(r.lines[0].flags.includes('PRICE_MISSING'), '單價讀不出＝紅色，請人工填');
  assert.ok(r.flags.includes('SUM_MISMATCH'), '總額讀不出＝紅色');
});

test('人工輸入（PUT）：總額 "1e3"、稅額 "12abc" → BAD_INPUT，不再靜靜截成 1、12；千分位與全形照收', async () => {
  const t = await startApp();
  try {
    const db = t.app.db, acc = await t.login('acc-c', PASS.SEED_PASS_ACC_C);
    const id = mkReview(db, { vendor: vendorId(db, 'C', '測試肉品行'), lines: [L(100)] });
    const e1 = await t.call('PUT', `/slips/${id}`, { token: acc, body: { total: '1e3' } });
    assert.strictEqual(e1.error, 'BAD_INPUT'); assert.match(e1.message, /total 不是數字/);
    assert.strictEqual((await t.call('PUT', `/slips/${id}`, { token: acc, body: { tax: '12abc' } })).error, 'BAD_INPUT');
    assert.strictEqual((await t.call('PUT', `/slips/${id}`, { token: acc, body: { total: '12kg' } })).error, 'BAD_INPUT');
    assert.strictEqual((await get(t, acc, id)).total, 100, '擋下的不能動到資料');
    const ok = await t.call('PUT', `/slips/${id}`, { token: acc, body: { total: '１,２００' } });
    assert.strictEqual(ok.ok, true); assert.strictEqual(ok.data.total, 1200);
  } finally { await t.close(); }
});

// ---------- 資料庫相容 ----------
test('這次修正不動資料庫格式：遷移數量不變、slips 欄位不變（舊版程式讀同一個庫不受影響）', async () => {
  const { MIGRATIONS } = require('../server/db');
  assert.strictEqual(MIGRATIONS.length, 13);
  const t = await startApp();
  try {
    const cols = t.app.db.prepare('PRAGMA table_info(slips)').all().map((c) => c.name);
    assert.ok(!cols.includes('rev') && !cols.includes('version'));
    assert.strictEqual(t.app.db.prepare('PRAGMA user_version').get().user_version, 13);
  } finally { await t.close(); }
});
