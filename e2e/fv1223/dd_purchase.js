#!/usr/bin/env node
'use strict';
/* 貨單辨識系統 — 整月資料帶入測試＋對抗性探測（fv1223，API 層，不開瀏覽器、不呼叫任何模型或外部網路）
 *
 *   node e2e/fv1223/dd_purchase.js
 *   DD_SEED=12345 node e2e/fv1223/dd_purchase.js
 *
 * 既有 e2e/run.py 走畫面（約 9 分鐘）。這支補的是「整月、多店、多會計」在 API 層的逐筆驗算與既有測試沒有的邊界：
 *   取消入帳／改單／換月後的成本報表與損益推送金額（含科目歸零要送 0）、品項改類別與對照表變更後重推、
 *   廠商含稅記憶、品名對照記憶、兩位會計同時核同一張、同一張貨單重複上傳、提早日期補入帳後的價格提醒、進貨單價端點。
 * 辨識用 recognize 替身（把準備好的辨識結果當輸入）；損益端用 fetch 替身。DATA_DIR 在系統暫存資料夾。
 * 預期值全部由本檔的獨立模型計算（不 import server/calc.js、web/js/rules.js）。「探測」區只記錄行為，不算失敗。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const { loadConfig } = require(path.join(ROOT, 'server', 'config.js'));
const { makeApp } = require(path.join(ROOT, 'server', 'index.js'));
const { hashPassword } = require(path.join(ROOT, 'server', 'auth.js'));
const ExcelJS = require(path.join(ROOT, 'node_modules', 'exceljs'));

const SEED = Number(process.env.DD_SEED) || Math.floor(Math.random() * 1e9) + 1;
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const rnd = mulberry32(SEED);
const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const chance = (p) => rnd() < p;
const pad = (n, w) => String(n).padStart(w || 2, '0');
const code = (n) => Array.from({ length: n }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[ri(0, 23)]).join('');

let total = 0, failed = 0; const fails = [], findings = [];
function check(name, ok, detail) { total++; if (!ok) { failed++; fails.push(name + (detail ? '　' + String(detail).slice(0, 500) : '')); console.log('❌ ' + name + (detail ? '　' + String(detail).slice(0, 500) : '')); } }
function eq(name, got, want) {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  let d = '';
  if (a !== b && Array.isArray(got) && Array.isArray(want)) {       // 陣列：只印兩邊不一樣的元素，才看得出差在哪
    const A = got.map((x) => JSON.stringify(x)), B = want.map((x) => JSON.stringify(x));
    const onlyA = A.filter((x) => !B.includes(x)).slice(0, 4), onlyB = B.filter((x) => !A.includes(x)).slice(0, 4);
    d = `（${A.length} 對 ${B.length} 筆）只在實際：${onlyA.join(' ')}　只在預期：${onlyB.join(' ')}`;
  }
  check(name, a === b, a === b ? '' : d || '實際 ' + a.slice(0, 400) + '　預期 ' + b.slice(0, 400));
}
function finding(id, text) { findings.push(id + '｜' + text); console.log('🔎 發現 ' + id + '｜' + text); }

// ---------- 獨立算式（照 skill／plan 的規格文字寫，不引用系統模組） ----------
const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;                 // 四捨五入到小數 2 位
const toCents = (x) => Math.round((x + Number.EPSILON) * 100);
const CATS = ['食材', '包材', '雜貨', '其他'], COST_CATS = CATS.concat(['未分類']);
function moneyEq(x, ref) { if (x == null || ref == null) return false; return Number.isInteger(ref) ? Math.round(x + 1e-9) === ref : Math.abs(r2(x) - ref) < 0.01; }
// 總額：未勾含稅 → 各列加總＋稅額＝總額；勾含稅 → 各列加總＝總額，且稅額（有填時）0 ≤ 稅額 < 總額
function sumOk(amounts, tax, tot, inc) {
  const sum = r2(amounts.reduce((s, a) => s + a, 0));
  if (tot == null || !amounts.length) return false;
  return inc ? (moneyEq(sum, tot) && (tax == null || (tax >= 0 && tax < tot))) : moneyEq(sum + (tax == null ? 0 : tax), tot);
}
const nameKey = (s) => String(s == null ? '' : s).trim().normalize('NFKC').replace(/[\s()\[\]・·･]/g, '').toLowerCase();
function lastDay(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
function addMonth(month, k) { const y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7)); const i = y * 12 + (m - 1) + k; return Math.floor(i / 12) + '-' + pad((i % 12) + 1); }

// ---------- 隨機主檔 ----------
const M = ri(2024, 2027) + '-' + pad(ri(1, 12));
const MONTHS = [addMonth(M, -1), M, addMonth(M, 1)];
const [BA, BB] = (() => { const a = ['X', 'M', 'C', 'H']; for (let i = 3; i > 0; i--) { const j = ri(0, i); [a[i], a[j]] = [a[j], a[i]]; } return a; })();
const BR_NAME = { X: '小辛辣', M: '墨竹亭', C: '央廚', H: '總部' };
const stores = [{ k: 'A1', brand: BA, pnl: 'U' + ri(100, 999) }, { k: 'A2', brand: BA, pnl: null }, { k: 'B1', brand: BB, pnl: 'U' + ri(1000, 9999) }];
stores.forEach((s, i) => { s.code = 'T' + code(3) + i; s.name = '測試店' + s.k + code(2); s.pw = 'pw' + ri(100000, 999999) + code(3); });
const accts = [{ k: 'accA1', brand: BA }, { k: 'accA2', brand: BA }, { k: 'accB', brand: BB }];
accts.forEach((a) => { a.username = 'acc.' + code(5).toLowerCase(); a.name = '測試會計' + a.k; a.pw = 'pw' + ri(100000, 999999) + code(3); });
const ADMIN = { username: 'adm.' + code(5).toLowerCase(), pw: 'pw' + ri(100000, 999999) + code(4) };
const SVC_KEY = 'svc-' + code(12) + ri(1000, 9999), PNL_KEY = 'pnl-' + code(12);
const TAX_MODES = ['untaxed5', 'notax', 'included', 'included_unknown'];
const vendors = [], items = [];
for (const b of [BA, BB]) {
  const used = new Set();
  for (let i = 0, n = ri(4, 7); i < n; i++) { let c; do { c = code(4); } while (used.has(c)); used.add(c); vendors.push({ brand: b, name: '廠' + c + '行', mode: i < 4 ? TAX_MODES[i] : pick(TAX_MODES), id: null }); }
  for (let i = 0, n = ri(8, 15); i < n; i++) {
    let c; do { c = code(4); } while (used.has(c)); used.add(c);
    const base = pick(['kg', '包', '箱', '瓶', '公斤']);
    const convs = {}; for (const u of ['件', '台斤', '盒', 'g', '桶']) if (chance(0.35)) convs[u] = pick([0.001, 0.6, 2, 6, 12, 20, 0.5, 1.5, 24]);
    items.push({ brand: b, name: '品' + c, category: pick(CATS), base, convs, level: pick([3.5, 12, 38, 75.5, 120, 260, 999, 1480]), id: null, auto: false });
  }
}
const pnlMap = {};   // brand → { 'vendorName|cat': acc }
for (const b of [BA, BB]) { pnlMap[b] = {}; for (const v of vendors.filter((x) => x.brand === b)) for (const c of CATS) if (chance(0.7)) pnlMap[b][v.name + '|' + c] = 'A' + pad(ri(1, 12), 3); }

// ---------- 啟動（暫存庫、假時鐘每次呼叫前進 250ms：入帳時間嚴格遞增） ----------
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fv1223-purchase-'));
let tickMs = Date.now();
const now = () => new Date((tickMs += 250));
const aiQueue = new Map();    // slipId → 辨識結果 JSON 字串
const pnlLog = []; let pnlMode = null;
const fetchImpl = async (url, opts) => {
  const body = JSON.parse(opts.body);
  const reply = pnlMode ? pnlMode(body) : { ok: true, data: {} };
  pnlLog.push({ body, reply });
  return { text: async () => JSON.stringify(reply) };
};
const cfg = loadConfig({ DATA_DIR: DATA, HOME: DATA, WORKER: '0', RETRY_DELAY_MS: '1', PORT: '0', LOG_DIR: path.join(DATA, 'logs'), PNL_PUSH_URL: 'http://pnl.invalid/exec', PNL_PURCHASE_KEY: PNL_KEY,
  STORE_SVC_KEY: SVC_KEY, PRICE_FEED_STORES: stores.map((s) => s.code).join(','), MODEL: 'fake' });
const app = makeApp(cfg, { now, fetchImpl, recognize: async (files, slip) => { const t = aiQueue.get(slip.id); if (!t) throw new Error('no fake result'); return t; }, log: () => {} });
let BASE = '';
async function call(method, p, o) {
  o = o || {}; const h = Object.assign({}, o.headers || {});
  if (o.token) h.Authorization = 'Bearer ' + o.token;
  let b = o.raw;
  if (o.body !== undefined) { b = JSON.stringify(o.body); h['Content-Type'] = 'application/json'; }
  const r = await fetch(BASE + p, { method, headers: h, body: b });
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('json')) return Object.assign({ status: r.status }, await r.json());
  return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
}
const uuid = () => { const h = (k) => Array.from({ length: k }, () => ri(0, 15).toString(16)).join(''); return `${h(8)}-${h(4)}-4${h(3)}-a${h(3)}-${h(12)}`; };
let photoN = 0;
async function upload(token, f) {
  const bd = '----fv' + code(10); const parts = [];
  const field = (k, v) => parts.push(Buffer.from(`--${bd}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  field('client_id', f.clientId || uuid());
  if (f.vendor_id !== undefined) field('vendor_id', f.vendor_id);
  if (f.vendor_name !== undefined) field('vendor_name', f.vendor_name);
  parts.push(Buffer.from(`--${bd}\r\nContent-Disposition: form-data; name="photos[]"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake' + (++photoN))]), Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${bd}--\r\n`));
  return call('POST', '/slips', { token, raw: Buffer.concat(parts), headers: Object.assign({ 'Content-Type': `multipart/form-data; boundary=${bd}` }, f.headers || {}) });
}

// ---------- 模型 ----------
const model = { slips: [], alias: new Map(), vendorInc: new Map(), autoItems: new Map(), alerts: new Map(), confirmSeq: 0, pushed: new Map() };
const itemByKey = (brand, name) => items.find((i) => i.brand === brand && nameKey(i.name) === nameKey(name));
function lineCalc(slip, l) {       // 回 {converted, base_qty, unit_cost, net}
  const it = l.item;
  let f = null;
  if (it && l.unit) f = l.unit === it.base ? 1 : (it.convs[l.unit] > 0 ? it.convs[l.unit] : null);
  const split = slip.inc && slip.tax != null && slip.total > 0 && slip.tax >= 0 && slip.tax < slip.total;
  const net = l.amount * (split ? (slip.total - slip.tax) / slip.total : 1);
  const ok = f != null && l.qty > 0;
  // 換算單價＝未稅金額 ÷（數量×係數）；報表顯示與加權平均用的統一單位數量則取到小數 4 位（兩者精度不同，見探測 P8）
  const base = ok ? Math.round(l.qty * f * 10000) / 10000 : null;
  return { converted: ok, base_qty: base, net, unit_cost: ok ? r2(net / (l.qty * f)) : null };
}
function slipCats(slip) {         // 各類別（分）；未勾含稅時稅額依比例分攤，最後一類吃尾差
  const cats = {}; COST_CATS.forEach((c) => { cats[c] = 0; });
  slip.lines.forEach((l) => { cats[l.item && CATS.includes(l.item.category) ? l.item.category : '未分類'] += toCents(l.amount); });
  if (slip.inc) return cats;
  const tax = toCents(slip.tax || 0); if (!tax) return cats;
  const live = COST_CATS.filter((c) => cats[c] > 0), sum = live.reduce((s, c) => s + cats[c], 0);
  if (!live.length || sum <= 0) { cats['未分類'] += tax; return cats; }
  let used = 0;
  live.forEach((c, i) => { const share = i === live.length - 1 ? tax - used : Math.floor((2 * tax * cats[c] + sum) / (2 * sum)); used += share; cats[c] += share; });
  return cats;
}
const confirmed = () => model.slips.filter((s) => s.status === 'confirmed');
const orderKey = (s, l) => [s.date, pad(s.confirmedSeq, 8), s.id, pad(l.seq, 6)].join('|');
function modelConfirm(slip) {
  slip.status = 'confirmed'; slip.confirmedSeq = ++model.confirmSeq;
  if (slip.vendor) model.vendorInc.set(slip.vendor.name + '|' + slip.vendor.brand, slip.inc ? 1 : 0);
  slip.lines.forEach((l) => { if (slip.vendor && l.item && l.raw) model.alias.set(slip.vendor.name + '|' + slip.brand + '|' + l.raw, l.item); });
  model.alerts.delete(slip.id);
  modelRefreshAlerts(slip.brand, slip.lines.map((l) => l.item));
}
function modelUnconfirm(slip) { slip.status = 'review'; slip.confirmedSeq = null; model.alerts.delete(slip.id); modelRefreshAlerts(slip.brand, slip.lines.map((l) => l.item)); }
// 價格提醒（2026-12-23 起）：每次入帳／取消入帳，把受影響品項的全部已入帳列照順序重新比一遍——每一列跟「排在前面、不同張」的最近一列比，差不到 1 分不提醒。
// 沒被入帳／取消入帳動到的品項不重算（例如事後改單位換算係數，舊提醒維持原樣，見探測 P4）
function modelRefreshAlerts(brand, itemList) {
  for (const it of new Set(itemList.filter(Boolean))) {
    for (const [sid, arr] of model.alerts) model.alerts.set(sid, arr.filter((a) => a.itRef !== it));
    const ls = [];
    for (const sl of confirmed()) { if (sl.brand !== brand) continue; for (const x of sl.lines) { if (x.item !== it) continue; const cx = lineCalc(sl, x); if (cx.converted) ls.push({ sl, x, cx, key: orderKey(sl, x) }); } }
    ls.sort((p, q) => (p.key < q.key ? -1 : (p.key === q.key ? 0 : 1)));
    ls.forEach((cur, i) => {
      let prev = null; for (let j = i - 1; j >= 0; j--) if (ls[j].sl !== cur.sl) { prev = ls[j]; break; }
      if (!prev || !(prev.cx.unit_cost > 0) || Math.abs(toCents(cur.cx.unit_cost) - toCents(prev.cx.unit_cost)) < 1) return;
      const arr = model.alerts.get(cur.sl.id) || [];
      arr.push({ item: it.name, itRef: it, prev: prev.cx.unit_cost, neu: cur.cx.unit_cost, pct: Math.round(((cur.cx.unit_cost - prev.cx.unit_cost) / prev.cx.unit_cost) * 1000) / 10, dir: cur.cx.unit_cost - prev.cx.unit_cost > 0 ? 'up' : 'down' });
      model.alerts.set(cur.sl.id, arr);
    });
  }
}
// 疑似重複（2026-12-23）：同品牌、同日期、同總額、同廠商的「已入帳」單（不含自己），依入帳先後
const dupExpected = (slip) => confirmed().filter((x) => x !== slip && x.brand === slip.brand && x.date === slip.date && Math.abs(x.total - slip.total) < 0.005 && x.vendor === slip.vendor)
  .sort((p, q) => p.confirmedSeq - q.confirmedSeq).map((x) => x.id);

function genSlip() {
  const st = pick([stores[0], stores[0], stores[0], stores[1], stores[2], stores[2]]);
  const vend = pick(vendors.filter((v) => v.brand === st.brand));
  const month = pick([MONTHS[0], M, M, M, M, M, MONTHS[2]]);
  const y = Number(month.slice(0, 4)), mo = Number(month.slice(5, 7)), ld = lastDay(y, mo);
  const date = month + '-' + pad(pick([1, ld, ri(1, ld), ri(1, ld), ri(1, ld)]));
  const integerSlip = chance(0.6);
  const lines = [];
  const mine = items.filter((i) => i.brand === st.brand && !i.auto);
  for (let i = 0, n = ri(1, 7); i < n; i++) {
    const kind = ri(0, 99);
    let item = null, raw, unit;
    if (kind < 80) { item = pick(mine); raw = item.name + pick(['', '', 'A級', '特選']); const u = ri(0, 9); const cu = Object.keys(item.convs); unit = u < 5 || !cu.length ? item.base : u < 9 ? pick(cu) : '怪單位'; }
    else if (kind < 93) { raw = '雜項' + pick(['甲', '乙', '丙', '丁']) + st.brand; unit = pick(['個', '組']); }
    else { raw = '運費'; unit = '式'; }
    const f = item ? (unit === item.base ? 1 : item.convs[unit] || 1) : 1;
    const qty = pick([ri(1, 40), ri(1, 40), ri(1, 200) / 10, ri(1, 999) / 100]);
    const lvl = item ? item.level : pick([15, 80, 300]);
    const price = Math.max(0.05, r2(lvl * f * pick([1, 1, 1, 1.01, 0.99, 1.1, 0.9, 1.003])));     // 單價必須 > 0
    let amount = integerSlip ? Math.max(1, Math.round(qty * price + 1e-9)) : r2(qty * price);
    if (amount <= 0) amount = 1;
    const mismatch = chance(0.06); if (mismatch) amount = r2(amount + pick([1, 7, 100]));
    lines.push({ seq: i + 1, raw, unit, qty, price, amount, item, kind: item ? 'known' : raw === '運費' ? 'stop' : 'unknown' });
  }
  const sum = r2(lines.reduce((s, l) => s + l.amount, 0));
  let tax = null, inc = 0, tot;
  if (vend.mode === 'untaxed5') { tax = Math.round(sum * 0.05 + 1e-9); tot = r2(sum + tax); }
  else if (vend.mode === 'notax') { tot = sum; }
  else if (vend.mode === 'included') { inc = 1; tot = sum; tax = Math.round((tot - tot / 1.05) + 1e-9); if (!(tax < tot)) tax = 0; }
  else { inc = 1; tot = sum; }
  if (chance(0.08)) tot = r2(tot + pick([1, 10, 50]));                    // 總額對不上（紅字只提醒不擋）
  return { store: st, brand: st.brand, vendor: vend, date, docNo: 'D' + ri(10000, 99999), lines, tax, inc, total: tot, status: 'new', byName: chance(0.4),
    fate: (() => { const f = ri(0, 99); return f < 68 ? 'confirm' : f < 76 ? 'review' : f < 81 ? 'return' : f < 88 ? 'unconfirm' : 'reedit'; })() };
}

function expectedLineFlags(slip, l, itemResolved) {
  const f = [];
  if (!moneyEq(l.qty * l.price, l.amount)) f.push('AMOUNT_MISMATCH');
  if (!itemResolved) f.push('ITEM_UNMAPPED');
  else if (!l.unit || (l.unit !== itemResolved.base && !(itemResolved.convs[l.unit] > 0))) f.push('UNIT_UNCONVERTED');
  return f;
}

async function main() {
  // --- 初始化：品牌與管理者直接建（同 e2e/bootstrap.js），其餘全走 API ---
  for (const b of ['X', 'M', 'C', 'H']) app.db.prepare('INSERT OR IGNORE INTO brands (id, name) VALUES (?,?)').run(b, BR_NAME[b]);
  app.db.prepare("INSERT INTO users (username, role, brand_id, name, pass_hash) VALUES (?, 'admin', NULL, ?, ?)").run(ADMIN.username, '測試管理者', hashPassword(ADMIN.pw));
  const addr = await app.listen(0, '127.0.0.1');
  BASE = `http://127.0.0.1:${addr.port}/purchase/api`;
  console.log(`種子 DD_SEED=${SEED}　主月份 ${M}　品牌 ${BA}／${BB}　埠 ${addr.port}　資料夾 ${DATA}`);
  const login = async (account, password) => (await call('POST', '/login', { body: { account, password } })).data;
  const adminTok = (await login(ADMIN.username, ADMIN.pw)).token;
  for (const s of stores) {
    const r = await call('POST', '/admin/stores', { token: adminTok, body: { code: s.code, name: s.name, brand_id: s.brand, password: s.pw + 'x', pnl_unit_code: s.pnl || undefined } });
    check('建門市 ' + s.k, r.ok, JSON.stringify(r)); s.id = r.data.id;
    const l1 = await login(s.code, s.pw + 'x');
    eq('門市首次登入要改密碼 ' + s.k, l1.must_change_password, true);
    eq('未改密碼前不能上傳 ' + s.k, (await upload(l1.token, {})).error, 'PASSWORD_CHANGE_REQUIRED');
    s.token = (await call('POST', '/password', { token: l1.token, body: { old_password: s.pw + 'x', new_password: s.pw } })).data.token;
  }
  for (const a of accts) {
    const r = await call('POST', '/admin/users', { token: adminTok, body: { username: a.username, name: a.name, role: 'accountant', brand_ids: [a.brand], password: a.pw + 'x' } });
    check('建會計 ' + a.k, r.ok, JSON.stringify(r));
    const l1 = await login(a.username, a.pw + 'x');
    a.token = (await call('POST', '/password', { token: l1.token, body: { old_password: a.pw + 'x', new_password: a.pw } })).data.token;
  }
  const acctOf = (brand) => (brand === BA ? pick([accts[0], accts[1]]) : accts[2]);
  for (const v of vendors) { const r = await call('POST', '/vendors', { token: acctOf(v.brand).token, body: { name: v.name } }); check('建廠商', r.ok, JSON.stringify(r)); v.id = r.data.id; }
  for (const it of items) {
    const r = await call('POST', '/items', { token: acctOf(it.brand).token, body: { name: it.name, category: it.category, base_unit: it.base } }); check('建品項', r.ok, JSON.stringify(r)); it.id = r.data.id;
    const u = await call('PUT', `/items/${it.id}/units`, { token: acctOf(it.brand).token, body: Object.keys(it.convs).map((k) => ({ unit: k, factor: it.convs[k] })) });
    check('設單位換算', u.ok, JSON.stringify(u));
  }
  for (const b of [BA, BB]) {
    const entries = Object.keys(pnlMap[b]).map((k) => { const [vn, c] = k.split('|'); return { vendor_id: vendors.find((v) => v.brand === b && v.name === vn).id, category: c, acc_id: pnlMap[b][k] }; });
    const r = await call('PUT', '/pnl-map', { token: acctOf(b).token, body: { entries } }); eq('存損益對照 ' + b, [r.ok, r.data && r.data.entries.length], [true, entries.length]);
  }

  // --- 一張單的流程 ---
  async function recognizeAndFill(slip, opts) {
    opts = opts || {};
    const tok = slip.store.token;
    const up = await upload(tok, slip.byName ? { vendor_name: slip.vendor.name } : { vendor_id: slip.vendor.id });
    if (!up.ok) { check('上傳成功', false, JSON.stringify(up)); return false; }
    slip.id = up.data.id; model.slips.push(slip);
    aiQueue.set(slip.id, JSON.stringify({ vendor: slip.vendor.name, date: slip.date, doc_no: slip.docNo, lines: slip.lines.map((l) => ({ name: l.raw, qty: String(l.qty), unit: l.unit, unit_price: String(l.price), amount: String(l.amount) })),
      subtotal: '', tax: slip.tax == null ? '' : String(slip.tax), total: String(slip.total), handwritten_changes: '無' }));
    await app.worker.processOne();
    const acc = opts.acc || acctOf(slip.brand);
    const d = await call('GET', '/slips/' + slip.id, { token: acc.token });
    if (!d.ok || d.data.status !== 'review') { check('辨識後待核對 ' + slip.id, false, JSON.stringify(d).slice(0, 300)); return false; }
    eq('辨識後廠商對到 ' + slip.id, d.data.vendor_id, slip.vendor.id);
    // 廠商含稅記憶：新單預設值＝這家廠商上一次入帳時的勾選
    eq('廠商含稅記憶 ' + slip.id, d.data.tax_included, model.vendorInc.get(slip.vendor.name + '|' + slip.brand) || 0);
    // 品名對照記憶：同廠商＋同寫法 → 帶出上次入帳時對到的品項（品項仍啟用）
    eq('品名對照記憶 ' + slip.id, d.data.lines.map((l) => l.item_id), slip.lines.map((l) => { const it = model.alias.get(slip.vendor.name + '|' + slip.brand + '|' + l.raw); return it ? it.id : null; }));
    eq('辨識後明細數值 ' + slip.id, d.data.lines.map((l) => [l.raw_name, l.qty, l.unit, l.unit_price, l.amount, l.checked]), slip.lines.map((l) => [l.raw, l.qty, l.unit, l.price, l.amount, 0]));
    // 會計核對：選品項、打勾、日期／總額／稅額／含稅
    slip.lines.forEach((l) => { if (l.kind === 'unknown') l.item = model.autoItems.get(slip.brand + '|' + nameKey(l.raw)) || null; });
    const body = { doc_date: slip.date, total: slip.total, tax: slip.tax, tax_included: slip.inc, doc_no: slip.docNo,
      lines: d.data.lines.map((x, i) => ({ id: x.id, raw_name: slip.lines[i].raw, unit: slip.lines[i].unit, qty: slip.lines[i].qty, unit_price: slip.lines[i].price, amount: slip.lines[i].amount, item_id: slip.lines[i].item ? slip.lines[i].item.id : null, checked: 1 })) };
    const p = await call('PUT', '/slips/' + slip.id, { token: acc.token, body });
    if (!p.ok) { check('儲存核對 ' + slip.id, false, JSON.stringify(p)); return false; }
    slip.lineIds = p.data.lines.map((l) => l.id);
    eq('核對後明細旗標 ' + slip.id, p.data.lines.map((l) => l.flags), slip.lines.map((l) => expectedLineFlags(slip, l, l.item)));
    eq('核對後總額旗標 ' + slip.id, p.data.flags, sumOk(slip.lines.map((l) => l.amount), slip.tax, slip.total, slip.inc) ? [] : ['SUM_MISMATCH']);
    slip.status = 'review';
    return true;
  }
  async function doConfirm(slip, acc) {
    const tok = (acc || acctOf(slip.brand)).token;
    const exp = dupExpected(slip);
    if (exp.length) {                                   // 同廠商同日期同總額已有已入帳單：第一次不帶確認要被擋並指出是哪幾張；再帶確認才入帳
      const blk = await call('POST', `/slips/${slip.id}/confirm`, { token: tok, body: {} });
      eq('疑似重複入帳被擋 ' + slip.id, [blk.error, blk.data && blk.data.duplicates ? blk.data.duplicates.map((x) => x.id) : null], ['DUPLICATE_SUSPECT', exp]);
    }
    const c = await call('POST', `/slips/${slip.id}/confirm`, exp.length ? { token: tok, body: { not_duplicate_of: exp } } : { token: tok });
    if (!c.ok) { check('入帳 ' + slip.id, false, JSON.stringify(c)); return false; }
    if (exp.length) eq('確認不是重複後稽核有紀錄 ' + slip.id, app.db.prepare("SELECT after FROM audit WHERE action = 'dup_ack' AND slip_id = ?").all(slip.id).map((r) => JSON.parse(r.after).not_duplicate_of).pop(), exp);
    // 自動建立的品項：未分類、統一單位＝第一次出現的單位；同名沿用同一個
    slip.lines.forEach((l, i) => {
      const gotId = c.data.lines[i].item_id;
      if (l.kind === 'unknown') {
        const k = slip.brand + '|' + nameKey(l.raw);
        if (!model.autoItems.has(k)) { const it = { brand: slip.brand, name: l.raw, category: null, base: l.unit, convs: {}, id: gotId, auto: true }; model.autoItems.set(k, it); items.push(it); }
        l.item = model.autoItems.get(k);
      }
      eq(`入帳後品項 ${slip.id}#${i + 1}`, gotId, l.item ? l.item.id : null);
    });
    modelConfirm(slip);
    return true;
  }
  async function doUnconfirm(slip, acc) {
    const c = await call('POST', `/slips/${slip.id}/unconfirm`, { token: (acc || acctOf(slip.brand)).token, body: { reason: '測試取消' } });
    check('取消入帳 ' + slip.id, c.ok && c.data.status === 'review', JSON.stringify(c).slice(0, 200));
    modelUnconfirm(slip);
  }

  // --- 帶入整月資料 ---
  const N = ri(55, 90); const stat = { confirm: 0, review: 0, return: 0, unconfirm: 0, reedit: 0 };
  for (let i = 0; i < N; i++) {
    const slip = genSlip();
    if (!(await recognizeAndFill(slip))) continue;
    stat[slip.fate]++;
    if (slip.fate === 'review') continue;
    if (slip.fate === 'return') { const r = await call('POST', `/slips/${slip.id}/return`, { token: acctOf(slip.brand).token, body: { reason: '測試退回' } }); eq('退回 ' + slip.id, r.data && r.data.status, 'returned'); slip.status = 'returned'; continue; }
    if (!(await doConfirm(slip))) continue;
    if (slip.fate === 'unconfirm') await doUnconfirm(slip);
    if (slip.fate === 'reedit') {
      await doUnconfirm(slip);
      const l = pick(slip.lines), how = ri(0, 2);
      if (how === 0) { l.amount = r2(l.amount + pick([5, 30])); slip.total = r2(slip.total + 100); }           // 改金額（總額故意不一致也照入）
      else if (how === 1) slip.date = pick(MONTHS) + '-' + pad(ri(1, 28));                                     // 改日期（可能換月）
      else { slip.inc = slip.inc ? 0 : 1; }                                                                     // 切換含稅
      const body = { doc_date: slip.date, total: slip.total, tax: slip.tax, tax_included: slip.inc, lines: slip.lines.map((x, k) => ({ id: slip.lineIds[k], raw_name: x.raw, unit: x.unit, qty: x.qty, unit_price: x.price, amount: x.amount, item_id: x.item ? x.item.id : null, checked: 1 })) };
      const p = await call('PUT', '/slips/' + slip.id, { token: acctOf(slip.brand).token, body });
      check('改單儲存 ' + slip.id, p.ok, JSON.stringify(p).slice(0, 200));
      await doConfirm(slip);
    }
  }
  console.log(`帶入 ${model.slips.length} 張（入帳 ${stat.confirm}、留待核對 ${stat.review}、退回 ${stat.return}、入帳後取消 ${stat.unconfirm}、取消後改單再入帳 ${stat.reedit}）；自動建立品項 ${model.autoItems.size} 個`);

  // ---------- 比對（可重複呼叫） ----------
  async function compareAll(tag) {
    for (const b of [BA, BB]) {
      const acc = acctOf(b), tok = acc.token;
      const mine = confirmed().filter((s) => s.brand === b);
      const bStores = stores.filter((s) => s.brand === b);
      for (const month of MONTHS) {
        for (const st of [null].concat(bStores)) {
          const sl = mine.filter((s) => s.date.slice(0, 7) === month && (!st || s.store === st));
          const cat = {}; COST_CATS.forEach((c) => { cat[c] = 0; }); const byV = new Map(), byS = new Map(); let tot = 0;
          sl.forEach((s) => { const c = slipCats(s); let t = 0; COST_CATS.forEach((k) => { cat[k] += c[k]; t += c[k]; }); tot += t; byV.set(s.vendor.name, (byV.get(s.vendor.name) || 0) + t); byS.set(s.store.name, (byS.get(s.store.name) || 0) + t); });
          const r = await call('GET', `/reports/cost?month=${month}` + (st ? '&store_id=' + st.id : ''), { token: tok });
          const tagc = `${tag} 成本報表 ${b} ${month} ${st ? st.k : '全部'}`;
          if (!r.ok) { check(tagc, false, JSON.stringify(r)); continue; }
          eq(tagc + '：總額', toCents(r.data.total), tot);
          eq(tagc + '：各類別', COST_CATS.map((c) => toCents(r.data.by_category[c])), COST_CATS.map((c) => cat[c]));
          eq(tagc + '：各廠商', r.data.by_vendor.map((x) => [x.vendor, toCents(x.amount)]).sort(), [...byV].map(([k, v]) => [k, v]).sort());
          eq(tagc + '：各門市', r.data.by_store.map((x) => [x.store, toCents(x.amount)]).sort(), [...byS].map(([k, v]) => [k, v]).sort());
          check(tagc + '：類別加總＝總額＝廠商加總', COST_CATS.reduce((s, c) => s + toCents(r.data.by_category[c]), 0) === toCents(r.data.total) && r.data.by_vendor.reduce((s, x) => s + toCents(x.amount), 0) === toCents(r.data.total));
          check(tagc + '：廠商依金額由大到小', r.data.by_vendor.every((x, i, a) => i === 0 || a[i - 1].amount >= x.amount));
        }
        // 會計現行格式匯出：日 × 廠商
        const x = await call('GET', `/export/legacy.xlsx?month=${month}`, { token: tok });
        const wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.buf); const ws = wb.worksheets[0];
        const sl = mine.filter((s) => s.date.slice(0, 7) === month);
        const vn = [...new Set(sl.map((s) => s.vendor.name))].sort((p, q) => (p < q ? -1 : p > q ? 1 : 0));
        const days = lastDay(Number(month.slice(0, 4)), Number(month.slice(5, 7)));
        eq(`${tag} 匯出 ${b} ${month}：表頭廠商欄`, (ws.getRow(2).values || []).slice(1), ['進貨日期'].concat(vn));
        const cell = new Map(); sl.forEach((s) => { const k = Number(s.date.slice(8)) + '|' + s.vendor.name; cell.set(k, (cell.get(k) || 0) + COST_CATS.reduce((t, c) => t + slipCats(s)[c], 0)); });
        let bad = '';
        for (let d = 1; d <= days && !bad; d++) vn.forEach((v, i) => { const g = ws.getRow(2 + d).getCell(2 + i).value; const w = cell.get(d + '|' + v); if ((g == null ? null : toCents(g)) !== (w ? w : null)) bad = `${d} 日 ${v} 實際 ${g} 預期 ${w ? w / 100 : null}`; });
        check(`${tag} 匯出 ${b} ${month}：每日每廠商逐格`, !bad, bad);
        eq(`${tag} 匯出 ${b} ${month}：總計列`, vn.map((v, i) => toCents(ws.getRow(3 + days).getCell(2 + i).value || 0)), vn.map((v) => sl.filter((s) => s.vendor.name === v).reduce((t, s) => t + COST_CATS.reduce((u, c) => u + slipCats(s)[c], 0), 0)));
      }
      // 每日明細（三個月整段）
      const from = MONTHS[0] + '-01', to = MONTHS[2] + '-' + pad(lastDay(Number(MONTHS[2].slice(0, 4)), Number(MONTHS[2].slice(5, 7))));
      const dly = await call('GET', `/reports/daily?from=${from}&to=${to}`, { token: tok });
      const wantD = []; mine.filter((s) => s.date >= from && s.date <= to).forEach((s) => s.lines.forEach((l) => { const c = lineCalc(s, l); wantD.push([s.date, s.store.name, s.vendor.name, l.item ? l.item.name : null, l.raw, l.qty, l.unit, l.price, l.amount, c.base_qty, c.unit_cost]); }));
      const srt = (a) => a.map((x) => JSON.stringify(x)).sort();
      eq(`${tag} 每日明細 ${b}：逐列`, srt((dly.data || []).map((l) => [l.doc_date, l.store, l.vendor, l.item, l.raw_name, l.qty, l.unit, l.unit_price, l.amount, l.base_qty, l.unit_cost])), srt(wantD));
      // 單價走勢與加權平均（每個有已換算紀錄的品項）
      for (const it of items.filter((i) => i.brand === b)) {
        const pts = []; let aM = 0, qM = 0, a3 = 0, q3 = 0;
        const from3 = addMonth(M, -2) + '-01', toM = M + '-' + pad(lastDay(Number(M.slice(0, 4)), Number(M.slice(5, 7))));
        mine.forEach((s) => s.lines.forEach((l) => { if (l.item !== it) return; const c = lineCalc(s, l); if (!c.converted || s.date < from3 || s.date > toM) return; pts.push([s.date, s.vendor.name, c.unit_cost, s.id]); a3 += toCents(c.net); q3 += c.base_qty; if (s.date.slice(0, 7) === M) { aM += toCents(c.net); qM += c.base_qty; } }));
        if (!pts.length && !chance(0.2)) continue;
        const pr = await call('GET', `/reports/price?item_id=${it.id}&month=${M}&months=3`, { token: tok });
        eq(`${tag} 單價走勢 ${it.name}：各點`, srt((pr.data.points || []).map((x) => [x.doc_date, x.vendor, x.unit_cost, x.slip_id])), srt(pts));
        eq(`${tag} 單價走勢 ${it.name}：當月／三個月加權平均`, [pr.data.avg_month, pr.data.avg_3m], [qM > 0 ? r2(aM / 100 / qM) : null, q3 > 0 ? r2(a3 / 100 / q3) : null]);
      }
      // 價格變動提醒
      const al = await call('GET', '/alerts', { token: tok });
      const wantA = []; for (const [sid, arr] of model.alerts) { const s = model.slips.find((x) => x.id === sid); if (s.brand === b && s.status === 'confirmed') arr.forEach((a) => wantA.push([sid, a.item, a.prev, a.neu, a.pct, a.dir])); }
      eq(`${tag} 價格提醒 ${b}：逐筆`, srt((al.data || []).map((a) => [a.slip_id, a.item, a.prev_price, a.new_price, a.pct, a.direction])), srt(wantA));
      // 待核對／已入帳清單
      for (const stt of ['review', 'confirmed', 'returned', 'failed', 'queued']) {
        const rv = await call('GET', '/review?status=' + stt, { token: tok });
        eq(`${tag} 清單 ${b} ${stt}`, (rv.data || []).map((x) => x.id).sort(), model.slips.filter((s) => s.brand === b && s.status === stt).map((s) => s.id).sort());
      }
    }
    // 進貨單價端點（營運系統叫貨頁用）：每組 廠商＋品項＋單位 的最近一筆
    for (const st of stores) {
      const r = await call('GET', '/svc/unit-prices', { headers: { 'X-Store-Key': SVC_KEY, 'X-Store-Code': st.code } });
      const latest = new Map();
      confirmed().filter((s) => s.store === st).sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.confirmedSeq - b.confirmedSeq)).forEach((s) => s.lines.forEach((l) => {
        if (!l.item) return; const split = s.inc && s.tax != null && s.tax >= 0 && s.tax < s.total; const unknown = s.inc && !split;
        latest.set(JSON.stringify([s.vendor.name, l.item.id, l.unit]), [s.vendor.name, l.item.id, l.unit, l.price, s.date, l.qty, unknown ? null : 'net']);
      }));
      const got = new Map(); (r.data ? r.data.prices : []).forEach((x) => got.set(JSON.stringify([x.vendor, x.itemId, x.unit]), [x.vendor, x.itemId, x.unit, x.price, x.docDate, x.qty, x.netPrice == null ? null : 'net']));   // 同組回兩筆時後者＝最新
      eq(`${tag} 進貨單價 ${st.k}：每組最近一筆`, [...got.values()].map((x) => JSON.stringify(x)).sort(), [...latest.values()].map((x) => JSON.stringify(x)).sort());
    }
  }
  // 損益推送：送出後比對每個 店×月 最後一次送出的內容
  async function pushAndCheck(tag) {
    const before = pnlLog.length;
    const out = await app.pnlPush.tick({ force: true });
    const sent = new Map(); pnlLog.slice(before).forEach((x) => sent.set(x.body.store_id + '|' + x.body.month, x.body));
    for (const st of stores) for (const month of MONTHS.concat([addMonth(M, 2), addMonth(M, -2)])) {
      const key = st.pnl + '|' + month;
      const entries = {}; let un = 0;
      confirmed().filter((s) => s.store === st && s.date.slice(0, 7) === month).forEach((s) => { const c = slipCats(s); COST_CATS.forEach((k) => { if (!c[k]) return; const acc = k === '未分類' ? null : pnlMap[st.brand][s.vendor.name + '|' + k]; if (acc) entries[acc] = (entries[acc] || 0) + c[k]; else un += c[k]; }); });
      const pk = st.k + '|' + month; const prev = model.pushed.get(pk) || new Set();
      prev.forEach((a) => { if (!(a in entries)) entries[a] = 0; });
      const body = sent.get(key);
      if (!st.pnl) { check(`${tag} 損益推送 ${st.k} ${month}：沒設損益代號不推`, ![...sent.values()].some((b) => b.store_id === null)); continue; }
      if (!body) continue;                                    // 這個店×月這一輪沒有變動 → 沒送；有送的才驗內容
      eq(`${tag} 損益推送 ${st.k} ${month}：各科目金額（含歸零）`, Object.keys(body.entries).sort().map((a) => [a, toCents(body.entries[a])]), Object.keys(entries).sort().map((a) => [a, entries[a]]));
      eq(`${tag} 損益推送 ${st.k} ${month}：待補對照金額`, toCents(body.pending_unmapped), un);
      eq(`${tag} 損益推送 ${st.k} ${month}：金鑰與動作`, [body.action, body.key], ['purchasePush', PNL_KEY]);
      model.pushed.set(pk, new Set(Object.keys(entries)));
    }
    return { out, sent };
  }

  await compareAll('帶入後');
  const p1 = await pushAndCheck('帶入後');
  // 有入帳且有對照的 店×月 一定要有送出
  for (const st of stores.filter((s) => s.pnl)) for (const month of MONTHS) {
    const need = confirmed().some((s) => s.store === st && s.date.slice(0, 7) === month && s.lines.some((l) => l.item && CATS.includes(l.item.category) && pnlMap[st.brand][s.vendor.name + '|' + l.item.category]));
    if (need) check(`帶入後 損益推送 ${st.k} ${month}：有送出`, p1.sent.has(st.pnl + '|' + month));
  }
  eq('帶入後 再跑一輪沒有新東西要推', (await pushAndCheck('空轮')).sent.size, 0);

  // --- 第二階段：取消入帳、品項改類別、改對照、補分類 → 報表與損益要跟著變（含科目歸零送 0） ---
  {
    const pool = confirmed().filter((s) => s.store.pnl);
    for (let i = 0; i < Math.min(6, pool.length); i++) { const s = pool.splice(ri(0, pool.length - 1), 1)[0]; await doUnconfirm(s); }
    for (const b of [BA, BB]) {
      const its = items.filter((i) => i.brand === b && !i.auto);
      for (let k = 0; k < 2; k++) { const it = pick(its); const nc = pick(CATS.filter((c) => c !== it.category)); const r = await call('PUT', '/items/' + it.id, { token: acctOf(b).token, body: { category: nc } }); check('品項改類別', r.ok, JSON.stringify(r)); it.category = nc; }
      const au = items.filter((i) => i.brand === b && i.auto);
      if (au.length) { const it = au[0]; const r = await call('PUT', '/items/' + it.id, { token: acctOf(b).token, body: { category: '雜貨' } }); check('自動建立品項補分類', r.ok, JSON.stringify(r)); it.category = '雜貨'; }
      const keys = Object.keys(pnlMap[b]);
      if (keys.length > 2) { delete pnlMap[b][keys[0]]; pnlMap[b][keys[1]] = 'A' + pad(ri(13, 20), 3); }
      const entries = Object.keys(pnlMap[b]).map((k) => { const [vn, c] = k.split('|'); return { vendor_id: vendors.find((v) => v.brand === b && v.name === vn).id, category: c, acc_id: pnlMap[b][k] }; });
      const r = await call('PUT', '/pnl-map', { token: acctOf(b).token, body: { entries } }); check('改損益對照', r.ok, JSON.stringify(r));
    }
    await compareAll('變更後');
    await pushAndCheck('變更後');
  }

  // --- 月結後補單（損益端該月已定稿）：金額有變 → 終態並標明差額；金額沒變 → 靜靜略過 ---
  {
    const st = stores[0];
    const s1 = confirmed().find((s) => s.store === st && s.date.slice(0, 7) === M);
    if (s1) {
      const liveBefore = {}; const c0 = {}; confirmed().filter((s) => s.store === st && s.date.slice(0, 7) === M).forEach((s) => { const c = slipCats(s); COST_CATS.forEach((k) => { const acc = k === '未分類' ? null : pnlMap[st.brand][s.vendor.name + '|' + k]; if (acc && c[k]) c0[acc] = (c0[acc] || 0) + c[k]; }); });
      Object.keys(c0).forEach((a) => { liveBefore[a] = c0[a] / 100; });
      pnlMode = (body) => (body.month === M && body.store_id === st.pnl ? { ok: false, code: 'LOCKED', message: '已定稿', live: liveBefore, manual: [] } : { ok: true, data: {} });
      await doUnconfirm(s1);
      const c1 = {}; confirmed().filter((s) => s.store === st && s.date.slice(0, 7) === M).forEach((s) => { const c = slipCats(s); COST_CATS.forEach((k) => { const acc = k === '未分類' ? null : pnlMap[st.brand][s.vendor.name + '|' + k]; if (acc && c[k]) c1[acc] = (c1[acc] || 0) + c[k]; }); });
      let delta = 0; new Set(Object.keys(c0).concat(Object.keys(c1))).forEach((a) => { delta += (c1[a] || 0) - (c0[a] || 0); });
      await app.pnlPush.tick({ force: true });
      const pm = await call('GET', '/pnl-map', { token: accts[0].token });
      const stuck = (pm.data.stuck || []).find((x) => x.store_id === st.id && x.month === M);
      if (Object.keys(c0).length && delta !== 0) {
        check('定稿月取消入帳：亮「已定稿」終態', !!stuck && stuck.state === 'locked', JSON.stringify(pm.data.stuck));
        const want = `進貨金額變動 ${delta < 0 ? '−' : '+'}${String(Number((Math.abs(delta) / 100).toFixed(2)))} 元`;
        check('定稿月取消入帳：差額與方向正確', !!stuck && stuck.reason.includes(want), (stuck && stuck.reason) + '　預期含「' + want + '」');
      }
      // 再入帳回來（金額與定稿當時相同）→ 該月不再卡終態
      const bodyL = { lines: s1.lines.map((x, k) => ({ id: s1.lineIds[k], raw_name: x.raw, unit: x.unit, qty: x.qty, unit_price: x.price, amount: x.amount, item_id: x.item ? x.item.id : null, checked: 1 })) };
      await call('PUT', '/slips/' + s1.id, { token: accts[0].token, body: bodyL });
      await doConfirm(s1, accts[0]);
      await app.pnlPush.tick({ force: true });
      const pm2 = await call('GET', '/pnl-map', { token: accts[0].token });
      check('定稿月金額恢復後：終態解除', !(pm2.data.stuck || []).some((x) => x.store_id === st.id && x.month === M), JSON.stringify(pm2.data.stuck));
      pnlMode = null;
      await compareAll('定稿月演練後');
    }
  }

  // --- 權限分隔 ---
  {
    const sA = model.slips.find((s) => s.brand === BA), sB = model.slips.find((s) => s.brand === BB);
    if (sA && sB) {
      eq('別品牌會計看不到貨單', (await call('GET', '/slips/' + sA.id, { token: accts[2].token })).error, 'FORBIDDEN');
      eq('別品牌會計改不到貨單', (await call('PUT', '/slips/' + sA.id, { token: accts[2].token, body: { total: 1 } })).error, 'FORBIDDEN');
      eq('別品牌會計不能入帳', (await call('POST', `/slips/${sA.id}/confirm`, { token: accts[2].token })).error, 'FORBIDDEN');
      eq('別品牌會計不能取消入帳', (await call('POST', `/slips/${sA.id}/unconfirm`, { token: accts[2].token, body: { reason: 'x' } })).error, 'FORBIDDEN');
      eq('門市不能看別店照片', (await call('GET', `/photos/${sB.id}/1`, { token: stores[0].token })).error, 'FORBIDDEN');
      eq('門市不能進核對清單', (await call('GET', '/review', { token: stores[0].token })).error, 'FORBIDDEN');
      eq('會計不能查別品牌成本', (await call('GET', `/reports/cost?month=${M}&brand_id=${BB}`, { token: accts[0].token })).error, 'FORBIDDEN');
      eq('會計不能用別品牌門市篩選', (await call('GET', `/reports/cost?month=${M}&store_id=${stores[2].id}`, { token: accts[0].token })).error, 'FORBIDDEN');
      eq('會計不能改別品牌品項', (await call('PUT', '/items/' + items.find((i) => i.brand === BB).id, { token: accts[0].token, body: { category: '其他' } })).error, 'FORBIDDEN');
      eq('服務金鑰不能入帳', (await call('POST', `/slips/${sA.id}/confirm`, { headers: { 'X-Store-Key': SVC_KEY, 'X-Store-Code': stores[0].code } })).error, 'FORBIDDEN');
      eq('服務金鑰錯', (await call('GET', '/svc/unit-prices', { headers: { 'X-Store-Key': SVC_KEY + 'x', 'X-Store-Code': stores[0].code } })).status, 401);
      eq('沒登入', (await call('GET', '/review')).status, 401);
    }
  }
  // --- 輸入邊界 ---
  {
    const s = model.slips.find((x) => x.status === 'review');
    if (s) {
      const tok = acctOf(s.brand).token; const L = (o) => ({ lines: s.lines.map((x, k) => Object.assign({ id: s.lineIds[k], raw_name: x.raw, unit: x.unit, qty: x.qty, unit_price: x.price, amount: x.amount, item_id: x.item ? x.item.id : null, checked: 1 }, k === 0 ? o : {})) });
      for (const [n, body] of [['總額 0', { total: 0 }], ['總額負數', { total: -5 }], ['稅額負數', { tax: -1 }], ['日期 2 月 30 日', { doc_date: M.slice(0, 4) + '-02-30' }], ['日期民國兩位數年', { doc_date: '99-01-01' }], ['日期亂字', { doc_date: '昨天' }], ['含稅旗標亂填', { tax_included: 2 }],
        ['數量 0', L({ qty: 0 })], ['金額負數', L({ amount: -10 })], ['單價非數字', L({ unit_price: 'abc' })], ['別品牌品項', L({ item_id: items.find((i) => i.brand !== s.brand).id })], ['明細列重複', { lines: [{ id: s.lineIds[0] }, { id: s.lineIds[0] }] }], ['不存在的明細列', { lines: [{ id: 99999999, qty: 1, unit_price: 1, amount: 1 }] }]])
        eq('PUT 擋：' + n, (await call('PUT', '/slips/' + s.id, { token: tok, body })).error, 'BAD_INPUT');
      eq('民國年日期可收並轉西元', (await call('PUT', '/slips/' + s.id, { token: tok, body: { doc_date: (Number(s.date.slice(0, 4)) - 1911) + '/' + s.date.slice(5, 7) + '/' + s.date.slice(8) } })).data.doc_date, s.date);
      // 沒打勾不能入帳；缺總額不能入帳
      const un = await call('PUT', '/slips/' + s.id, { token: tok, body: { lines: s.lines.map((x, k) => ({ id: s.lineIds[k], raw_name: x.raw, unit: x.unit, qty: x.qty, unit_price: x.price, amount: x.amount, item_id: x.item ? x.item.id : null, checked: k === 0 ? 0 : 1 })) } });
      eq('有列沒打勾 → 入帳被擋', [un.ok, (await call('POST', `/slips/${s.id}/confirm`, { token: tok })).error], [true, 'CONFLICT']);
      await call('PUT', '/slips/' + s.id, { token: tok, body: L({}) });
      eq('已退回的單不能改', (await call('PUT', '/slips/' + (model.slips.find((x) => x.status === 'returned') || { id: 'none' }).id, { token: adminTok, body: { total: 5 } })).error, model.slips.some((x) => x.status === 'returned') ? 'CONFLICT' : 'NOT_FOUND');
      const cf = confirmed()[0];
      if (cf) { eq('已入帳的單不能直接改', (await call('PUT', '/slips/' + cf.id, { token: adminTok, body: { total: 5 } })).error, 'CONFLICT'); eq('取消入帳要寫原因', (await call('POST', `/slips/${cf.id}/unconfirm`, { token: adminTok, body: { reason: '  ' } })).error, 'BAD_INPUT'); }
      await compareAll('邊界後');
    }
  }
  // --- 同一張單連按入帳（並發）與上傳重送 ---
  {
    const s = genSlip(); s.store = stores[0]; s.brand = BA; s.vendor = vendors.find((v) => v.brand === BA); s.byName = false; s.lines.forEach((l) => { if (l.item && l.item.brand !== BA) { l.item = null; l.kind = 'stop'; l.raw = '運費'; } });
    if (await recognizeAndFill(s, { acc: accts[0] })) {
      const ackIds = dupExpected(s);
      const rs = await Promise.all([accts[0], accts[1], accts[0], accts[1]].map((a) => call('POST', `/slips/${s.id}/confirm`, { token: a.token, body: { not_duplicate_of: ackIds } })));
      eq('四個入帳請求同時到：只成功一次', [rs.filter((x) => x.ok).length, rs.filter((x) => x.error === 'CONFLICT').length], [1, 3]);
      const before = model.confirmSeq; s.lines.forEach((l, i) => { if (l.kind === 'unknown') { const k = s.brand + '|' + nameKey(l.raw); if (!model.autoItems.has(k)) { const it = { brand: s.brand, name: l.raw, category: null, base: l.unit, convs: {}, id: rs.find((x) => x.ok).data.lines[i].item_id, auto: true }; model.autoItems.set(k, it); items.push(it); } l.item = model.autoItems.get(k); } });
      modelConfirm(s); void before;
      const cid = uuid();
      const u1 = await upload(stores[0].token, { clientId: cid, vendor_id: s.vendor.id }), u2 = await upload(stores[0].token, { clientId: cid, vendor_id: s.vendor.id });
      eq('同一 client_id 重送：回同一張', [u2.data.id, u2.data.duplicate], [u1.data.id, true]);
      eq('別店拿同一 client_id：被擋', (await upload(stores[2].token, { clientId: cid })).error, 'CONFLICT');
      await app.worker.processOne();                               // 這張沒有辨識結果 → 重試後標「辨識失敗」，不留在佇列裡擋後面的單
      model.slips.push({ id: u1.data.id, brand: BA, store: stores[0], status: 'failed', lines: [], date: '' });
      eq('沒有辨識結果的單：標成辨識失敗', (await call('GET', '/review?status=failed', { token: accts[0].token })).data.map((x) => x.id), [u1.data.id]);
      await compareAll('並發後');
    }
  }

  // =============== 探測（對抗性；P1、P2、P3、P5、P6 在 2026-12-23 修正後改成明確斷言，其餘仍只記錄） ===============
  const mkSlip = (date, lines, o) => Object.assign({ store: stores[0], brand: BA, vendor: vendors.find((v) => v.brand === BA && v.mode === 'notax') || vendors.find((v) => v.brand === BA), date, docNo: 'P' + ri(1000, 9999), lines, tax: null, inc: 0, total: r2(lines.reduce((s, l) => s + l.amount, 0)), status: 'new', byName: false }, o || {});
  const itA = items.find((i) => i.brand === BA && !i.auto);
  const ln = (price, qty) => ({ seq: 1, raw: itA.name, unit: itA.base, qty: qty || 10, price, amount: r2((qty || 10) * price), item: itA, kind: 'known' });
  {
    // PU1：兩位會計同時開同一張，後存的要被擋下（版本檢查），先存的不被蓋掉
    const s = mkSlip('2035-03-10', [ln(50)]);
    if (await recognizeAndFill(s, { acc: accts[0] })) {
      const viewA = (await call('GET', '/slips/' + s.id, { token: accts[0].token })).data;       // 會計甲打開
      check('P1 畫面詳情帶版本碼', /^[0-9a-f]{16}$/.test(viewA.version || ''), viewA.version);
      const bSave = await call('PUT', '/slips/' + s.id, { token: accts[1].token, body: { version: viewA.version, total: 900, lines: [{ id: viewA.lines[0].id, raw_name: itA.name, unit: itA.base, qty: 10, unit_price: 90, amount: 900, item_id: itA.id, checked: 1 }] } });   // 會計乙改成 900 存檔
      const aSave = await call('PUT', '/slips/' + s.id, { token: accts[0].token, body: { version: viewA.version, total: viewA.total, lines: viewA.lines.map((l) => ({ id: l.id, raw_name: l.raw_name, unit: l.unit, qty: l.qty, unit_price: l.unit_price, amount: l.amount, item_id: l.item_id, checked: 1 })) } });   // 甲用舊畫面存檔
      eq('P1 乙先存成功、甲用舊畫面存被擋（STALE_VERSION）', [bSave.ok, aSave.error, aSave.status], [true, 'STALE_VERSION', 409]);
      const nowS = (await call('GET', '/slips/' + s.id, { token: accts[0].token })).data;
      eq('P1 乙的修改沒有被蓋掉（總額、單價、金額）', [nowS.total, nowS.lines[0].unit_price, nowS.lines[0].amount], [900, 90, 900]);
      eq('P1 入帳帶舊版本碼也被擋、沒入帳', [(await call('POST', `/slips/${s.id}/confirm`, { token: accts[0].token, body: { version: viewA.version } })).error, nowS.status], ['STALE_VERSION', 'review']);
      s.lines[0].price = 90; s.lines[0].amount = 900; s.total = 900;                               // 模型：最後內容＝乙存的
      await doConfirm(s, accts[0]);                                                                 // 甲重新整理後照新內容入帳
    }
    // PU2：同一張貨單拍兩次（不同 client_id）：第二張入帳要被擋、指出第一張；會計確認不是重複才入帳並留稽核
    const d1 = mkSlip('2035-04-05', [ln(40)], { docNo: 'SAME-001' }), d2 = mkSlip('2035-04-05', [ln(40)], { docNo: 'SAME-001' });
    if (await recognizeAndFill(d1, { acc: accts[0] }) && await recognizeAndFill(d2, { acc: accts[0] })) {
      const c1 = await doConfirm(d1, accts[0]);
      const dd2 = (await call('GET', '/slips/' + d2.id, { token: accts[0].token })).data;
      eq('P2 第二張的詳情列出第一張為疑似重複', (dd2.dup_candidates || []).map((x) => [x.id, x.same_store, x.same_doc_no]), [[d1.id, true, true]]);
      eq('P2 第一張自己沒有對手', ((await call('GET', '/slips/' + d1.id, { token: accts[0].token })).data.dup_candidates || []).map((x) => x.id), []);
      const blk = await call('POST', `/slips/${d2.id}/confirm`, { token: accts[0].token, body: {} });
      eq('P2 第二張入帳被擋（409 DUPLICATE_SUSPECT）並指出第一張', [blk.status, blk.error, (blk.data || {}).duplicates && blk.data.duplicates.map((x) => x.id)], [409, 'DUPLICATE_SUSPECT', [d1.id]]);
      eq('P2 被擋的那張還是待核對', (await call('GET', '/slips/' + d2.id, { token: accts[0].token })).data.status, 'review');
      const c2 = await doConfirm(d2, accts[0]);                            // 確認不是重複 → 入帳（doConfirm 內再驗一次被擋、確認後稽核）
      const cost = (await call('GET', '/reports/cost?month=2035-04', { token: accts[0].token })).data.total;
      check('P2 兩張都入帳後 2035-04 成本＝800（會計確認過是兩張）', c1 && c2 && cost === 800, cost);
    }
    // PU3：價格提醒不會回頭重算
    const e1 = mkSlip('2035-06-10', [ln(100)]), e2 = mkSlip('2035-06-20', [ln(120)]), e0 = mkSlip('2035-06-15', [ln(120)]);
    if (await recognizeAndFill(e1, { acc: accts[0] }) && await recognizeAndFill(e2, { acc: accts[0] }) && await recognizeAndFill(e0, { acc: accts[0] })) {
      await doConfirm(e1, accts[0]); await doConfirm(e2, accts[0]);
      const a1 = (await call('GET', '/alerts?month=2035-06', { token: accts[0].token })).data.filter((a) => a.slip_id === e2.id);
      await doConfirm(e0, accts[0]);                                   // 補入一張日期較早（6/15）、單價已是 120 的單
      const a2 = (await call('GET', '/alerts?month=2035-06', { token: accts[0].token })).data;
      const still = a2.find((a) => a.slip_id === e2.id);
      check('P3 6/20 的單先入帳時有「100→120」提醒', a1.length === 1 && a1[0].prev_price === 100 && a1[0].new_price === 120, JSON.stringify(a1));
      check('P3 補入較早日期（6/15、同價 120）的單後，6/20 那筆提醒已重算撤掉', !still, JSON.stringify(still));
      await call('POST', `/slips/${e1.id}/unconfirm`, { token: accts[0].token, body: { reason: '探測' } }); modelUnconfirm(e1);
      const a3 = (await call('GET', '/alerts?month=2035-06', { token: accts[0].token })).data.find((a) => a.slip_id === e0.id);
      check('P3b 被拿來比的那張（6/10，100 元）取消入帳後，6/15 那張的提醒不再指向已取消的 100 元（重算成跟更早的一張比）', !a3 || a3.prev_price !== 100, JSON.stringify(a3));
    }
    // PU4：改單位換算係數／統一單位 → 歷史單價全部跟著變，但已產生的提醒不變
    const convItem = items.find((i) => i.brand === BA && !i.auto && Object.keys(i.convs).length);
    if (convItem) {
      const u = Object.keys(convItem.convs)[0];
      const g1 = mkSlip('2035-08-01', [{ seq: 1, raw: convItem.name, unit: u, qty: 2, price: 100, amount: 200, item: convItem, kind: 'known' }]);
      if (await recognizeAndFill(g1, { acc: accts[0] }) && await doConfirm(g1, accts[0])) {
        const before = (await call('GET', '/reports/daily?from=2035-08-01&to=2035-08-01', { token: accts[0].token })).data[0].unit_cost;
        const nf = convItem.convs[u] * 10;
        await call('PUT', `/items/${convItem.id}/units`, { token: accts[0].token, body: Object.keys(convItem.convs).map((k) => ({ unit: k, factor: k === u ? nf : convItem.convs[k] })) });
        const after = (await call('GET', '/reports/daily?from=2035-08-01&to=2035-08-01', { token: accts[0].token })).data[0].unit_cost;
        if (before !== after) finding('P4', `改某品項的單位換算係數（${u}：${convItem.convs[u]}→${nf}）後，已入帳舊單的換算單價立刻跟著變（${before}→${after}），單價走勢與加權平均的歷史整段改寫；已產生的價格提醒不會重算、之後入帳的單會跟「改寫後」的舊單價比。畫面沒有提示這個動作會回溯。屬規格疑問：係數打錯要更正時這是對的，但廠商改包裝規格時歷史不該變。`);
        convItem.convs[u] = nf;
      }
    }
    // PU5：廠商名稱「包含」比對的歧義
    const v1 = await call('POST', '/vendors', { token: accts[0].token, body: { name: '探測甲乙丙' } }), v2 = await call('POST', '/vendors', { token: accts[0].token, body: { name: '探測甲乙丙丁戊商行' } });
    if (v1.ok && v2.ok) {
      const up = await upload(stores[0].token, { vendor_name: '探測甲乙丙丁戊' });
      const row = app.db.prepare('SELECT vendor_id, vendor_name_raw FROM slips WHERE id = ?').get(up.data.id);
      await app.worker.processOne();
      model.slips.push({ id: up.data.id, brand: BA, store: stores[0], status: 'failed', lines: [], date: '' });
      eq('P5 「探測甲乙丙丁戊」歸到相符較長的「探測甲乙丙丁戊商行」、不是先建的「探測甲乙丙」', row.vendor_id, v2.data.id);
    }
    // PU6：數字欄位的寬鬆解析
    const s6 = mkSlip('2035-09-01', [ln(10)]);
    if (await recognizeAndFill(s6, { acc: accts[0] })) {
      for (const [f, v] of [['total', '1e3'], ['tax', '12abc'], ['total', '12kg'], ['tax', '1.2.3']]) eq(`P6 ${f} 送 "${v}" → BAD_INPUT`, (await call('PUT', '/slips/' + s6.id, { token: accts[0].token, body: { [f]: v } })).error, 'BAD_INPUT');
      eq('P6 擋下的不改動資料', (await call('GET', '/slips/' + s6.id, { token: accts[0].token })).data.total, s6.total);
      const okNum = await call('PUT', '/slips/' + s6.id, { token: accts[0].token, body: { total: '１,０００' } });
      eq('P6 全形千分位照收', [okNum.ok, okNum.data && okNum.data.total], [true, 1000]); s6.total = 1000;
    }
    // PU7：未來日期
    const s7 = mkSlip('2099-12-31', [ln(10)]);
    if (await recognizeAndFill(s7, { acc: accts[0] }) && await doConfirm(s7, accts[0])) finding('P7', '進貨日期只檢查 2000～2100 年的合法日期：打錯年份（例 2099-12-31）照樣入帳，金額進到那個月的成本與損益推送，不會出現在本月報表，也沒有「日期離今天太遠」的提醒（AI 讀出的日期有校正，人工輸入沒有）。');
    // PU8：極小數量時，單筆換算單價與加權平均用的數量精度不同
    const tiny = { brand: BA, name: '探測微量品' + code(3), category: '食材', base: 'kg', convs: { g: 0.001 }, id: null, auto: false };
    const ti = await call('POST', '/items', { token: accts[0].token, body: { name: tiny.name, category: tiny.category, base_unit: 'kg' } });
    if (ti.ok) {
      tiny.id = ti.data.id; items.push(tiny);
      await call('PUT', `/items/${tiny.id}/units`, { token: accts[0].token, body: [{ unit: 'g', factor: 0.001 }] });
      const s8 = mkSlip('2035-10-05', [{ seq: 1, raw: tiny.name, unit: 'g', qty: 2.19, price: 0.04, amount: 0.09, item: tiny, kind: 'known' }]);
      if (await recognizeAndFill(s8, { acc: accts[0] }) && await doConfirm(s8, accts[0])) {
        const pr = (await call('GET', `/reports/price?item_id=${tiny.id}&month=2035-10&months=1`, { token: accts[0].token })).data;
        if (pr.points.length === 1 && pr.points[0].unit_cost !== pr.avg_month) finding('P8', `只有一筆進貨的品項，單價走勢的那一點是 ${pr.points[0].unit_cost}、同一畫面的「當月加權平均」卻是 ${pr.avg_month}：單筆用「數量×係數」原值（0.00219）去除，平均用四捨五入到小數 4 位的數量（0.0022）去除。只有統一單位數量小於約 0.01（例：幾公克換算成公斤）才看得出差異。`);
      }
    }
    await compareAll('探測後');
  }

  await app.close();
  fs.rmSync(DATA, { recursive: true, force: true });
  console.log('\n發現（探測區）' + findings.length + ' 項');
  if (failed) { console.log('\n失敗項目：'); fails.slice(0, 40).forEach((f) => console.log('  - ' + f)); }
  console.log(`\n共 ${total} 項檢查，通過 ${total - failed}，失敗 ${failed}｜引擎 node ${process.version}＋真 HTTP 伺服器（暫存庫、辨識替身、損益端替身）｜種子 ${SEED}` + (failed ? `（重現：DD_SEED=${SEED} node e2e/fv1223/dd_purchase.js）` : ''));
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('測試本身出錯（種子 ' + SEED + '）', e); try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e2) { /* */ } process.exit(2); });
