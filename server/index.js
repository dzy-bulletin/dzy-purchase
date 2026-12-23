#!/usr/bin/env node
'use strict';
// 廠商貨單拍照建檔 — 伺服器（Node 內建模組，無框架）。路徑前綴 /purchase/api
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadConfig } = require('./config');
const { openDb, audit, jobLog, nowIso } = require('./db');
const A = require('./auth');
const { ApiError, sendJson, readBody, parseMultipart } = require('./http-util');
const { evaluate, parseNum, parseManualDate, hasRed } = require('./postprocess');
const calc = require('./calc');
const priceFeed = require('./price-feed');
const unitPrices = require('./unit-prices');
const { createWorker } = require('./worker');
const { createPnlPush } = require('./pnl-push');
const dzyClient = require('./dzy');
const sso = require('./sso');
const { photoFile, matchVendor, makeCtx, normText, nameKey, findVendorByName, findItemByName, okAutoVendorName, okAutoItemName } = require('./slips-common');

const PREFIX = '/purchase/api';
const STATUSES = ['uploaded', 'queued', 'recognizing', 'review', 'confirmed', 'failed', 'returned'];
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RAW = Symbol('raw');
const parseFlags = (s) => { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } };

function makeApp(cfg, opts) {
  opts = opts || {};
  const now = opts.now || (() => new Date());
  const db = opts.db || openDb(cfg.DATA_DIR);
  const worker = createWorker({ db, cfg, recognize: opts.recognize, log: opts.log });
  const pnlPush = createPnlPush({ db, cfg, now, fetchImpl: opts.fetchImpl, log: opts.log });
  const dzy = opts.dzy || dzyClient.create(cfg, { fetch: opts.dzyFetch });
  const resolveEmbed = sso.makeResolver(db, dzy);
  const authOpts = () => ({ storeLoginOff: cfg.STORE_LOGIN_OFF, acctLoginUntil: cfg.ACCT_LOGIN_UNTIL });      // 每次現讀（測試會在執行中改 cfg）

  // ---------- 小工具 ----------
  const taipeiDate = () => new Date(now().getTime() + 8 * 3600e3).toISOString().slice(0, 10);
  const isoNow = () => now().toISOString();

  function originAllowed(o) {
    if (!o) return false;
    if (o === 'https://dzy-bulletin.github.io') return true;
    if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o)) return true;
    return cfg.EXTRA_ORIGINS.includes(o);
  }
  function corsHeaders(req) {
    const o = req.headers.origin;
    return originAllowed(o) ? { 'Access-Control-Allow-Origin': o, Vary: 'Origin', 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS', 'Access-Control-Max-Age': '600' } : {};
  }

  // mode: 'pos'＝必須 > 0（數量／單價／金額／總額；P1 不允許負數與 0，退貨之後再議）、'nonneg'＝稅額可為 0
  const num = (v, field, mode) => {
    if (v === null || v === undefined || v === '') return null;
    const n = parseNum(v, { strict: true });
    if (n === null) throw new ApiError('BAD_INPUT', `${field} 不是數字`);
    if (mode === 'nonneg' ? n < 0 : n <= 0) throw new ApiError('BAD_INPUT', `${field} 必須${mode === 'nonneg' ? '大於或等於' : '大於'} 0`);
    return n;
  };
  // DATE_FIXED 的說明：存實際原因（date_note 欄位），旗標在才顯示
  const dateNote = (s) => (parseFlags(s.flags).includes('DATE_FIXED') ? (s.date_note || '日期已自動補上，請對照照片確認') : null);

  function slipRow(id) {
    const s = db.prepare('SELECT * FROM slips WHERE id = ?').get(id);
    if (!s) throw new ApiError('NOT_FOUND', '找不到這張貨單');
    return s;
  }
  function accessSlip(p, id, opt) {
    const s = slipRow(id);
    if (!A.canSeeSlip(p, s, opt)) throw new ApiError('FORBIDDEN', '沒有權限讀取這張貨單');
    return s;
  }
  const linesOf = (id) => db.prepare('SELECT * FROM slip_lines WHERE slip_id = ? ORDER BY seq').all(id).map((l) => Object.assign({}, l, { flags: parseFlags(l.flags) }));

  function vendorName(id) { const v = id && db.prepare('SELECT name FROM vendors WHERE id = ?').get(id); return v ? v.name : null; }

  function summary(s) {
    const st = db.prepare('SELECT code, name FROM stores WHERE id = ?').get(s.store_id) || {};
    return { id: s.id, status: s.status, brand_id: s.brand_id, store_id: s.store_id, store_code: st.code, store_name: st.name,
      vendor_id: s.vendor_id, vendor_name: vendorName(s.vendor_id) || s.vendor_name_raw || null, vendor_name_raw: s.vendor_name_raw, doc_date: s.doc_date, doc_no: s.doc_no,
      total: s.total, flags: parseFlags(s.flags), uploaded_at: s.uploaded_at, confirmed_at: s.confirmed_at, return_reason: s.return_reason,
      error: s.error, photo_count: db.prepare('SELECT COUNT(*) c FROM slip_photos WHERE slip_id = ?').get(s.id).c };
  }

  function lastPrice(s, l) {
    const r = db.prepare(`SELECT l.unit_price, l.unit, s.doc_date FROM slip_lines l JOIN slips s ON s.id = l.slip_id
      WHERE s.status = 'confirmed' AND s.brand_id = ? AND s.id <> ? AND l.unit_price IS NOT NULL AND
      ((? IS NOT NULL AND s.vendor_id = ? AND l.raw_name = ?) OR (? IS NOT NULL AND l.item_id = ?))
      ORDER BY s.confirmed_at DESC LIMIT 1`).get(s.brand_id, s.id, s.vendor_id, s.vendor_id, l.raw_name, l.item_id, l.item_id);
    return r || null;
  }

  function detail(s) {
    const o = summary(s);
    o.date_note = dateNote(s); o.doc_date = s.doc_date; o.subtotal = s.subtotal; o.tax = s.tax; o.tax_included = s.tax_included ? 1 : 0; o.total_handwritten = s.total_handwritten ? 1 : 0;
    o.handwritten_note = s.handwritten_note; o.confirmed_by = s.confirmed_by; o.ai_model = s.ai_model; o.ai_seconds = s.ai_seconds; o.attempts = s.attempts;
    o.version = versionOf(s);
    o.dup_candidates = s.status === 'review' ? dupCandidates(s) : [];
    o.photos = db.prepare('SELECT seq FROM slip_photos WHERE slip_id = ? ORDER BY seq').all(s.id).map((p) => ({ seq: p.seq, url: `${PREFIX}/photos/${s.id}/${p.seq}` }));
    o.lines = linesOf(s.id).map((l) => ({ id: l.id, seq: l.seq, raw_name: l.raw_name, item_id: l.item_id, qty: l.qty, unit: l.unit, unit_price: l.unit_price,
      amount: l.amount, flags: l.flags, checked: l.checked ? 1 : 0, edited_by_human: l.edited_by_human ? 1 : 0, last_price: lastPrice(s, l) }));
    return o;
  }
  const snapshot = (s) => { const d = detail(s); delete d.photos; delete d.version; delete d.dup_candidates; return d; };   // 稽核紀錄不放版本碼與疑似重複清單（都是即時算的）

  // 版本碼（2026-12-23）：會計能改的欄位＋明細列的內容雜湊。PUT 帶回 version，不一致＝這張在你打開之後被別人改過 → STALE_VERSION。
  // 不另開資料庫欄位（內容沒變就不算衝突；舊版程式讀同一個庫不受影響）。旗標、編輯標記是算出來的，不納入
  function versionOf(s) {
    const lines = linesOf(s.id).map((l) => [l.id, l.seq, l.raw_name, l.item_id, l.qty, l.unit, l.unit_price, l.amount, l.checked ? 1 : 0]);
    const head = [s.vendor_id, s.vendor_name_raw, s.doc_date, s.doc_no, s.subtotal, s.tax, s.total, s.tax_included ? 1 : 0, s.total_handwritten ? 1 : 0, s.handwritten_note];
    return crypto.createHash('sha1').update(JSON.stringify([head, lines])).digest('hex').slice(0, 16);
  }
  function checkVersion(b, s) {
    if (b.version === undefined || b.version === null) return;                // 沒帶＝不檢查（舊前端、腳本）；畫面一定會帶
    if (String(b.version) !== versionOf(s)) throw new ApiError('STALE_VERSION', '這張貨單剛被別人改過，請重新整理後再改');
  }

  // 疑似重複（2026-12-23，主管同意：提醒、不直接擋）：同品牌、同日期、同總額、同廠商的「已入帳」貨單。
  // 廠商＝同一個 vendor_id，或（任一邊沒對到 vendor_id 時）名稱正規化後相同。跨門市也算（門市欄一起列出，由會計判斷）
  function dupCandidates(s) {
    if (s.total == null || !s.doc_date) return [];
    const vkey = (x) => nameKey(vendorName(x.vendor_id) || x.vendor_name_raw || '');
    const mine = vkey(s);
    return db.prepare("SELECT * FROM slips WHERE status = 'confirmed' AND brand_id = ? AND doc_date = ? AND ABS(total - ?) < 0.005 AND id <> ? ORDER BY confirmed_at, id")
      .all(s.brand_id, s.doc_date, s.total, s.id)
      .filter((c) => (s.vendor_id && s.vendor_id === c.vendor_id) || (mine && mine === vkey(c)))
      .map((c) => { const st = db.prepare('SELECT code, name FROM stores WHERE id = ?').get(c.store_id) || {};
        return { id: c.id, store_code: st.code, store_name: st.name, vendor_name: vendorName(c.vendor_id) || c.vendor_name_raw || null, doc_date: c.doc_date, doc_no: c.doc_no, total: c.total,
          confirmed_at: c.confirmed_at, same_store: c.store_id === s.store_id, same_doc_no: !!(c.doc_no && s.doc_no && String(c.doc_no).trim() === String(s.doc_no).trim()) }; });
  }

  // 重算檢核並寫回（PUT／confirm 共用）。回傳 {flags, red}
  function recheck(s) {
    const lines = linesOf(s.id);
    const ctx = makeCtx(db, s.brand_id, s.vendor_id);
    const r = evaluate({ total: s.total, subtotal: s.subtotal, tax: s.tax, tax_included: s.tax_included, handwritten_note: s.handwritten_note, flags: parseFlags(s.flags) }, lines, ctx);
    const up = db.prepare('UPDATE slip_lines SET flags = ? WHERE id = ?');
    r.lines.forEach((l) => up.run(JSON.stringify(l.flags), l.id));
    db.prepare('UPDATE slips SET flags = ? WHERE id = ?').run(JSON.stringify(r.flags), s.id);
    const all = r.flags.concat(...r.lines.map((l) => l.flags));
    return { flags: r.flags, lines: r.lines, red: all.filter((f) => hasRed([f])) };
  }

  // ---------- 路由 ----------
  const routes = [];
  const route = (method, re, roles, fn) => routes.push({ method, re, roles, fn });

  route('POST', /^\/login$/, null, async ({ req }) => {
    const raw = await readBody(req, 64 * 1024);
    const b = parseJson(raw);
    const r = A.login(db, b.account, b.password, now(), authOpts());
    const p = r.principal;
    return { token: r.token, expires_at: r.expires_at, role: p.role, must_change_password: p.must_change_password, name: p.name, brand: p.brand_id, brand_id: p.brand_id, brands: p.brands, store_id: p.store_id, store: p.kind === 'store' ? { id: p.id, code: p.code, name: p.name } : null };
  });
  // 會計切換目前品牌（P4）：之後所有依品牌過濾的 API 都用這個品牌
  route('POST', /^\/session\/brand$/, ['accountant'], async ({ req, p }) => {
    const b = parseJson(await readBody(req, 16 * 1024));
    A.switchBrand(db, p, b.brand_id);
    return { brand_id: p.brand_id, brands: p.brands };
  });
  // 自己改密碼（所有角色；首次登入強制改密碼時唯一能呼叫的 API 之一）
  route('POST', /^\/password$/, ['store', 'accountant', 'admin'], async ({ req, p }) => {
    const b = parseJson(await readBody(req, 16 * 1024));
    const r = A.changePassword(db, p, b.old_password, b.new_password, now());
    audit(db, A.whoOf(p), 'password_change', null, null, { by: 'self' });
    return { token: r.token, expires_at: r.expires_at, must_change_password: false };
  });
  route('POST', /^\/logout$/, ['store', 'accountant', 'admin'], async ({ p }) => { A.logout(db, p); return {}; });

  route('GET', /^\/vendors$/, ['store', 'accountant', 'admin'], async ({ p, url }) => {
    const all = url.searchParams.get('all') === '1';
    const givenBrand = url.searchParams.get('brand_id');
    if (p.role === 'accountant' && givenBrand && givenBrand !== p.brand_id) throw new ApiError('FORBIDDEN', '不能操作其他品牌的資料');
    if (all && p.role === 'store') throw new ApiError('FORBIDDEN', '這個帳號沒有權限做這件事');
    const act = all ? '' : ' AND active = 1';
    let rows;
    if (p.role === 'admin') {
      const b = url.searchParams.get('brand_id');
      rows = b ? db.prepare(`SELECT id, name, brand_id, active, auto_created FROM vendors WHERE brand_id = ?${act} ORDER BY name`).all(b)
               : db.prepare(`SELECT id, name, brand_id, active, auto_created FROM vendors WHERE 1 = 1${act} ORDER BY brand_id, name`).all();
    } else rows = db.prepare(`SELECT id, name, brand_id, active, auto_created FROM vendors WHERE brand_id = ?${act} ORDER BY name`).all(p.brand_id);
    if (all) return rows.map((v) => ({ id: v.id, name: v.name, brand_id: v.brand_id, active: v.active ? 1 : 0, auto_created: v.auto_created ? 1 : 0 }));
    return rows.map((v) => (p.role === 'admin' ? { id: v.id, name: v.name, brand_id: v.brand_id } : { id: v.id, name: v.name }));
  });

  // 上傳（門市）
  route('POST', /^\/slips$/, ['store'], async ({ req, p }) => {
    const limit = cfg.MAX_PHOTOS * cfg.MAX_PHOTO_BYTES + 1024 * 1024;
    const buf = await readBody(req, limit);
    if (!buf) throw new ApiError('BAD_INPUT', '上傳內容太大（照片每張最大 8MB、最多 6 張）');
    const { fields, files } = parseMultipart(buf, req.headers['content-type']);
    const clientId = String(fields.client_id || '').trim();
    if (!UUID4.test(clientId)) throw new ApiError('BAD_INPUT', 'client_id 必須是小寫 UUID v4');
    const photos = files.filter((f) => f.data.length > 0);
    // 冪等：同一個 client_id 重送 → 回原本那張
    const dup = db.prepare('SELECT * FROM slips WHERE client_id = ?').get(clientId);
    if (dup) {
      if (dup.store_id !== p.store_id) throw new ApiError('CONFLICT', 'client_id 已被使用');
      return { id: dup.id, status: dup.status, duplicate: true };
    }
    if (!photos.length) throw new ApiError('BAD_INPUT', '至少要一張照片');
    if (photos.length > cfg.MAX_PHOTOS) throw new ApiError('BAD_INPUT', `一次最多 ${cfg.MAX_PHOTOS} 張照片`);
    for (const f of photos) {
      if (f.data.length > cfg.MAX_PHOTO_BYTES) throw new ApiError('BAD_INPUT', '單張照片最大 8MB');
      if (!(f.data[0] === 0xff && f.data[1] === 0xd8)) throw new ApiError('BAD_INPUT', '照片必須是 JPEG');
    }
    let vendorId = null, vendorRaw = null;
    if (fields.vendor_id !== undefined && String(fields.vendor_id).trim() !== '') {
      const v = db.prepare('SELECT id FROM vendors WHERE id = ? AND brand_id = ? AND active = 1').get(Number(fields.vendor_id), p.brand_id);
      if (!v) throw new ApiError('BAD_INPUT', 'vendor_id 不存在或不屬於這個品牌');
      vendorId = v.id;
    } else if (fields.vendor_name && fields.vendor_name.trim()) {
      vendorRaw = fields.vendor_name.trim().slice(0, 100);
      vendorId = matchVendor(db, p.brand_id, vendorRaw);
      if (vendorId) vendorRaw = null;                  // 對得到就不留原字串
    }
    const day = taipeiDate(); const ym = day.slice(0, 7).replace('-', ''); const dkey = day.replace(/-/g, '');
    const out = db.tx(() => {
      const last = db.prepare('SELECT id FROM slips WHERE id LIKE ? ORDER BY id DESC LIMIT 1').get(`S${dkey}-%`);
      const seqNo = last ? Number(last.id.slice(-4)) + 1 : 1;
      if (seqNo > 9999) throw new ApiError('INTERNAL', '今日貨單流水號已滿');
      const id = `S${dkey}-${String(seqNo).padStart(4, '0')}`;
      const dir = path.join(cfg.DATA_DIR, 'photos', ym);
      fs.mkdirSync(dir, { recursive: true });
      db.prepare("INSERT INTO slips (id, client_id, store_id, brand_id, vendor_id, vendor_name_raw, status, uploaded_at) VALUES (?,?,?,?,?,?, 'uploaded', ?)")
        .run(id, clientId, p.store_id, p.brand_id, vendorId, vendorRaw, isoNow());
      const insP = db.prepare('INSERT INTO slip_photos (slip_id, seq, path, sha256) VALUES (?,?,?,?)');
      photos.forEach((f, i) => {
        const rel = `data/photos/${ym}/${id}_${i + 1}.jpg`;
        const full = photoFile(cfg, rel);
        fs.writeFileSync(full + '.tmp', f.data); fs.renameSync(full + '.tmp', full);
        insP.run(id, i + 1, rel, crypto.createHash('sha256').update(f.data).digest('hex'));
      });
      db.prepare("UPDATE slips SET status = 'queued' WHERE id = ?").run(id);
      audit(db, A.whoOf(p), 'upload', id, null, { photos: photos.length, vendor_id: vendorId, vendor_name_raw: vendorRaw });
      return id;
    });
    worker.kick();
    return { id: out, status: 'queued', duplicate: false };
  });

  route('GET', /^\/slips$/, ['store'], async ({ p, url }) => {
    if (url.searchParams.get('mine') !== '1') throw new ApiError('BAD_INPUT', '需要 mine=1');
    const since = new Date(now().getTime() - 30 * 86400e3).toISOString();
    return db.prepare('SELECT * FROM slips WHERE store_id = ? AND uploaded_at >= ? ORDER BY uploaded_at DESC, id DESC').all(p.store_id, since).map(summary);
  });

  route('GET', /^\/review$/, ['accountant', 'admin'], async ({ p, url }) => {
    const st = url.searchParams.get('status') || 'review';
    if (!STATUSES.includes(st)) throw new ApiError('BAD_INPUT', '狀態值不正確');
    let rows;
    if (p.role === 'accountant') {
      if (!p.brand_id) return [];
      rows = db.prepare('SELECT * FROM slips WHERE status = ? AND brand_id = ? ORDER BY uploaded_at, id').all(st, p.brand_id);
    } else {
      const b = url.searchParams.get('brand_id');
      rows = b ? db.prepare('SELECT * FROM slips WHERE status = ? AND brand_id = ? ORDER BY uploaded_at, id').all(st, b)
               : db.prepare('SELECT * FROM slips WHERE status = ? ORDER BY uploaded_at, id').all(st);
    }
    return rows.map(summary);
  });

  route('GET', /^\/slips\/([^/]+)$/, ['accountant', 'admin'], async ({ p, m }) => detail(accessSlip(p, m[1])));

  route('GET', /^\/photos\/([^/]+)\/(\d+)$/, ['store', 'accountant', 'admin'], async ({ p, m, res, req }) => {
    const s = accessSlip(p, m[1]);                                       // 門市只能看自己門市的
    const ph = db.prepare('SELECT path FROM slip_photos WHERE slip_id = ? AND seq = ?').get(s.id, Number(m[2]));
    if (!ph) throw new ApiError('NOT_FOUND', '找不到這張照片');
    let data;
    try { data = fs.readFileSync(photoFile(cfg, ph.path)); } catch (e) { throw new ApiError('NOT_FOUND', '照片檔不存在'); }
    res.writeHead(200, Object.assign({ 'Content-Type': 'image/jpeg', 'Content-Length': data.length, 'Cache-Control': 'private, max-age=300' }, corsHeaders(req)));
    res.end(data);
    return RAW;
  });

  route('PUT', /^\/slips\/([^/]+)$/, ['accountant', 'admin'], async ({ req, p, m }) => {
    const b = parseJson(await readBody(req, 1024 * 1024));
    return db.tx(() => {
      const s = accessSlip(p, m[1]);
      if (!['review', 'failed'].includes(s.status)) throw new ApiError('CONFLICT', s.status === 'confirmed' ? '已入帳的貨單要先取消入帳才能修改' : s.status === 'returned' ? '已退回的貨單要先「重新開放」才能修改' : '這張貨單目前不能修改');
      checkVersion(b, s);                                               // 後存的人：這張在你打開之後被別人改過 → 擋下、請重新整理（不蓋掉先存的）
      const before = snapshot(s);
      const set = {};
      if (b.vendor_id === undefined && b.vendor_name !== undefined) {      // vendor_name → 解析成 vendor_id，對不到存原字串
        const nm = String(b.vendor_name == null ? '' : b.vendor_name).trim().slice(0, 100);
        const vid = nm ? matchVendor(db, s.brand_id, nm) : null;
        set.vendor_id = vid; set.vendor_name_raw = vid || !nm ? null : nm;
      }
      if (b.vendor_id !== undefined) {
        if (b.vendor_id === null) set.vendor_id = null;
        else {
          const v = db.prepare('SELECT id FROM vendors WHERE id = ? AND brand_id = ?').get(Number(b.vendor_id), s.brand_id);
          if (!v) throw new ApiError('BAD_INPUT', 'vendor_id 不存在或不屬於這個品牌');
          set.vendor_id = v.id;
        }
      }
      if (b.doc_date !== undefined) {
        // 人工輸入日期：只收 YYYY-MM-DD／民國 YYY-MM-DD／YYY/MM/DD；其他一律 BAD_INPUT，不得改成拍照日。
        // 會計送出的日期（即使等於系統補的值）視為人工確認，移除 DATE_FIXED。
        const nd = parseManualDate(b.doc_date);
        if (!nd) throw new ApiError('BAD_INPUT', '日期格式看不懂，請重新輸入');
        set.doc_date = nd;
        set.flags = JSON.stringify(parseFlags(s.flags).filter((f) => f !== 'DATE_FIXED'));
        set.date_note = null;
      }
      if (b.doc_no !== undefined) set.doc_no = b.doc_no == null ? null : String(b.doc_no).slice(0, 60);
      if (b.total !== undefined) set.total = num(b.total, 'total', 'pos');
      if (b.tax !== undefined) set.tax = num(b.tax, 'tax', 'nonneg');
      if (b.subtotal !== undefined) set.subtotal = num(b.subtotal, 'subtotal', 'pos');
      if (b.tax_included !== undefined) {
        if (![0, 1, true, false].includes(b.tax_included)) throw new ApiError('BAD_INPUT', 'tax_included 只能是 0 或 1');
        set.tax_included = b.tax_included ? 1 : 0;
      }
      if (b.handwritten_note !== undefined) {
        const hn = b.handwritten_note == null ? '' : String(b.handwritten_note).trim().slice(0, 500);
        set.handwritten_note = hn || null;
        if (!hn) set.total_handwritten = 0;                              // 清空說明＝取消手寫標記（旗標由 recheck 重算移除）
      }
      const cols = Object.keys(set);
      if (cols.length) db.prepare(`UPDATE slips SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE id = ?`).run(...cols.map((c) => set[c]), s.id);
      if (b.lines !== undefined) {
        if (!Array.isArray(b.lines)) throw new ApiError('BAD_INPUT', 'lines 必須是陣列');
        const old = new Map(linesOf(s.id).map((l) => [l.id, l]));
        const keep = new Set();
        const seenIds = new Set();
        b.lines.forEach((l, i) => {
          if (!l || typeof l !== 'object') throw new ApiError('BAD_INPUT', 'lines 格式錯誤');
          if (l.id !== undefined && l.id !== null) {
            if (seenIds.has(Number(l.id))) throw new ApiError('BAD_INPUT', `明細列 ${l.id} 重複出現`);
            seenIds.add(Number(l.id));
          }
          const nl = { raw_name: normText(l.raw_name, 200), unit: normText(l.unit, 20),
            qty: num(l.qty, `第 ${i + 1} 列數量`, 'pos'), unit_price: num(l.unit_price, `第 ${i + 1} 列單價`, 'pos'), amount: num(l.amount, `第 ${i + 1} 列金額`, 'pos'), item_id: null };
          if (l.item_id) {
            const it = db.prepare('SELECT id, active FROM items WHERE id = ? AND brand_id = ?').get(Number(l.item_id), s.brand_id);
            if (!it) throw new ApiError('BAD_INPUT', 'item_id 不存在或不屬於這個品牌');
            const prevOwn = l.id !== undefined && l.id !== null ? old.get(Number(l.id)) : null;
            if (!it.active && !(prevOwn && prevOwn.item_id === it.id)) throw new ApiError('BAD_INPUT', '這個品項已停用，請改選其他品項');   // 原本就掛著的列維持原樣不擋
            nl.item_id = it.id;
          }
          const o = l.id !== undefined && l.id !== null ? old.get(Number(l.id)) : null;
          if (l.id !== undefined && l.id !== null && !o) throw new ApiError('BAD_INPUT', `找不到明細列 ${l.id}`);
          const changed = !o || ['raw_name', 'unit', 'qty', 'unit_price', 'amount', 'item_id'].some((k) => (o[k] == null ? null : o[k]) !== (nl[k] == null ? null : nl[k]));
          let flags = o ? o.flags : [];
          if (o && o.amount !== nl.amount) flags = flags.filter((f) => f !== 'AMOUNT_FIXED');
          const checked = l.checked !== undefined ? (l.checked ? 1 : 0) : (changed ? 0 : (o ? o.checked : 0));
          if (o) {
            keep.add(o.id);
            db.prepare('UPDATE slip_lines SET seq=?, raw_name=?, item_id=?, qty=?, unit=?, unit_price=?, amount=?, flags=?, checked=?, edited_by_human=? WHERE id=?')
              .run(i + 1, nl.raw_name, nl.item_id, nl.qty, nl.unit, nl.unit_price, nl.amount, JSON.stringify(flags), checked, (o.edited_by_human || changed) ? 1 : 0, o.id);
          } else {
            db.prepare('INSERT INTO slip_lines (slip_id, seq, raw_name, item_id, qty, unit, unit_price, amount, flags, checked, edited_by_human) VALUES (?,?,?,?,?,?,?,?,?,?,1)')
              .run(s.id, i + 1, nl.raw_name, nl.item_id, nl.qty, nl.unit, nl.unit_price, nl.amount, '[]', checked);
          }
        });
        for (const id of old.keys()) if (!keep.has(id)) db.prepare('DELETE FROM slip_lines WHERE id = ?').run(id);
      }
      if (s.status !== 'review') db.prepare("UPDATE slips SET status = 'review', error = NULL WHERE id = ?").run(s.id);
      const cur = slipRow(s.id);
      recheck(cur);
      const after = snapshot(slipRow(s.id));
      audit(db, A.whoOf(p), 'edit', s.id, before, after);
      return detail(slipRow(s.id));
    });
  });

  // 入帳自動建檔：廠商（vendor_id 空且有 vendor_name_raw）、品項（item_id 空且 raw_name 有值）。找得到同名就沿用，找不到才新增；只在入帳呼叫
  function autoCreateMaster(s, whoStr) {
    if (!s.vendor_id && okAutoVendorName(s.vendor_name_raw)) {      // 長度 2–60、非純數字；不合格維持空（不建）
      const name = normText(s.vendor_name_raw);
      let vid = findVendorByName(db, s.brand_id, name);
      if (!vid) {
        vid = Number(db.prepare('INSERT INTO vendors (brand_id, name, aliases, active, auto_created) VALUES (?,?,?,1,1)').run(s.brand_id, name, '[]').lastInsertRowid);
        audit(db, whoStr, 'auto_vendor', s.id, null, { id: vid, name, brand_id: s.brand_id });
      }
      db.prepare('UPDATE slips SET vendor_id = ? WHERE id = ?').run(vid, s.id);
    }
    const slip = slipRow(s.id);
    for (const l of linesOf(s.id)) {
      const rn = normText(l.raw_name);
      if (l.item_id || !okAutoItemName(rn)) continue;                // 不合格（太短／太長／純數字／合計類字樣）→ item_id 維持 NULL（未分類）
      let iid = findItemByName(db, slip.brand_id, rn);
      if (!iid) {
        const unit = normText(l.unit, 20) || null;
        iid = Number(db.prepare('INSERT INTO items (brand_id, name, category, base_unit, active, auto_created) VALUES (?,?,NULL,?,1,1)').run(slip.brand_id, rn, unit).lastInsertRowid);
        audit(db, whoStr, 'auto_item', s.id, null, { id: iid, name: rn, brand_id: slip.brand_id, category: null, base_unit: unit, raw_name: l.raw_name });
      }
      db.prepare('UPDATE slip_lines SET item_id = ? WHERE id = ?').run(iid, l.id);
    }
  }

  route('POST', /^\/slips\/([^/]+)\/confirm$/, ['accountant', 'admin'], async ({ req, p, m }) => {
    const b = parseJson(await readBody(req, 64 * 1024));
    return db.tx(() => {
      const s = accessSlip(p, m[1]);
      if (s.status !== 'review') throw new ApiError('CONFLICT', '只有「待核對」的貨單可以入帳');
      checkVersion(b, s);
      const before = snapshot(s);
      autoCreateMaster(s, A.whoOf(p));                                     // 入帳才自動補建廠商／品項（同一交易；後面任何檢查失敗整筆回滾）
      const r = recheck(slipRow(s.id));                                    // 後端重算，不信前端；紅色只是提醒，不擋入帳（Eason 2026-10-07），旗標照存進稽核紀錄
      const cur = slipRow(s.id);
      if (!cur.doc_date) throw new ApiError('BAD_INPUT', '缺少進貨日期');
      if (!r.lines.length) throw new ApiError('BAD_INPUT', '沒有品項明細');
      if (cur.total == null) throw new ApiError('BAD_INPUT', '缺少總額');
      const miss = r.lines.findIndex((l) => l.qty == null || l.unit_price == null || l.amount == null);
      if (miss >= 0) throw new ApiError('BAD_INPUT', `第 ${miss + 1} 列的數量、單價、金額都要填`);
      if (r.lines.some((l) => !l.checked)) throw new ApiError('CONFLICT', '還有明細列沒打勾');
      // 疑似重複：有同廠商、同日期、同總額的已入帳貨單 → 要會計明確確認「不是重複」（not_duplicate_of 列出看過的單號）才放行，並記一筆稽核。上面的自動建檔會跟著這個錯誤一起回滾
      const dups = dupCandidates(cur);
      if (dups.length) {
        const ack = new Set(Array.isArray(b.not_duplicate_of) ? b.not_duplicate_of.map(String) : []);
        if (dups.some((d) => !ack.has(d.id))) throw new ApiError('DUPLICATE_SUSPECT', `疑似重複：已入帳的 ${dups.map((d) => d.id).join('、')} 與這張同廠商、同日期、同總額。請先確認不是重複再入帳`, { duplicates: dups });
        audit(db, A.whoOf(p), 'dup_ack', s.id, null, { not_duplicate_of: dups.map((d) => d.id), vendor_id: cur.vendor_id, doc_date: cur.doc_date, total: cur.total, doc_no: cur.doc_no });
      }
      const confirmedAt = isoNow();
      db.prepare("UPDATE slips SET status='confirmed', confirmed_at=?, confirmed_by=? WHERE id=?").run(confirmedAt, A.whoOf(p), s.id);
      if (cur.vendor_id) db.prepare('UPDATE vendors SET tax_included = ? WHERE id = ?').run(cur.tax_included ? 1 : 0, cur.vendor_id);   // 廠商記憶：入帳時把這張的旗標寫回廠商
      // 廠商記憶：有對到統一品名的列，記下「廠商＋原始寫法 → 品名」；再算價格變動提醒（先清掉舊的，避免重複）
      if (cur.vendor_id) {
        const up = db.prepare('INSERT OR REPLACE INTO item_aliases (vendor_id, raw_name, item_id) VALUES (?,?,?)');
        for (const l of r.lines) { const rn = normText(l.raw_name, 200); if (l.item_id && rn) up.run(cur.vendor_id, rn, l.item_id); }
      }
      calc.refreshPriceAlerts(db, cur.brand_id, r.lines.map((l) => l.item_id), isoNow());   // 價格提醒：這張的品項整批重算（補較早日期的單時，後面幾張的基準也會變）
      pnlPush.markDirty(cur.store_id, cur.doc_date, isoNow());          // 損益推送：入帳 → 該店該月重推
      priceFeed.record(db, s.id, 'confirm', confirmedAt);                // 貨單價格同步：入帳事件（同一交易，入帳失敗就不會有事件）
      audit(db, A.whoOf(p), 'confirm', s.id, before, snapshot(slipRow(s.id)));
      return detail(slipRow(s.id));
    });
  });

  route('POST', /^\/slips\/([^/]+)\/unconfirm$/, ['accountant', 'admin'], async ({ req, p, m }) => {
    const b = parseJson(await readBody(req, 64 * 1024));
    const reason = String(b.reason == null ? '' : b.reason).trim();
    return db.tx(() => {
      const s = accessSlip(p, m[1]);
      if (s.status !== 'confirmed') throw new ApiError('CONFLICT', '只有已入帳的貨單可以取消入帳');
      if (!reason) throw new ApiError('BAD_INPUT', '取消入帳必須寫原因');
      const before = snapshot(s);
      pnlPush.markDirty(s.store_id, s.doc_date, isoNow());               // 損益推送：取消入帳 → 該店該月重推（該科目可能變 0）
      db.prepare("UPDATE slips SET status='review', confirmed_at=NULL, confirmed_by=NULL WHERE id=?").run(s.id);
      calc.clearPriceAlerts(db, s.id);                                   // 取消入帳 → 撤銷這張產生的價格提醒，並重算同品項其他張（它們的比較基準可能就是這一張）
      calc.refreshPriceAlerts(db, s.brand_id, linesOf(s.id).map((l) => l.item_id), isoNow());
      priceFeed.record(db, s.id, 'unconfirm', isoNow());                // 貨單價格同步：取消入帳事件
      audit(db, A.whoOf(p), 'unconfirm', s.id, before, Object.assign(snapshot(slipRow(s.id)), { reason }));
      return detail(slipRow(s.id));
    });
  });

  // 退回後要重新開放，必須明確動作：回到待核對，保留退回原因，寫 audit
  route('POST', /^\/slips\/([^/]+)\/reopen$/, ['accountant', 'admin'], async ({ p, m }) => db.tx(() => {
    const s = accessSlip(p, m[1]);
    if (s.status !== 'returned') throw new ApiError('CONFLICT', '只有「退回重拍」的貨單可以重新開放');
    const before = snapshot(s);
    db.prepare("UPDATE slips SET status='review', error=NULL WHERE id=?").run(s.id);        // return_reason 保留；清掉殘留的辨識錯誤
    audit(db, A.whoOf(p), 'reopen', s.id, before, Object.assign(snapshot(slipRow(s.id)), { return_reason: s.return_reason }));
    return detail(slipRow(s.id));
  }));

  // 辨識失敗（含停機中途被標 failed）→ 重新辨識：回到 queued、重試次數歸零、清錯誤
  route('POST', /^\/slips\/([^/]+)\/retry$/, ['accountant', 'admin'], async ({ p, m }) => {
    const out = db.tx(() => {
      const s = accessSlip(p, m[1]);
      if (s.status !== 'failed') throw new ApiError('CONFLICT', '只有「辨識失敗」的貨單可以重新辨識');
      const before = snapshot(s);
      db.prepare("UPDATE slips SET status='queued', attempts=0, error=NULL WHERE id=?").run(s.id);
      audit(db, A.whoOf(p), 'retry', s.id, before, snapshot(slipRow(s.id)));
      return detail(slipRow(s.id));
    });
    worker.kick();
    return out;
  });

  route('POST', /^\/slips\/([^/]+)\/return$/, ['accountant', 'admin'], async ({ req, p, m }) => {
    const b = parseJson(await readBody(req, 64 * 1024));
    const reason = String(b.reason == null ? '' : b.reason).trim().slice(0, 300);
    return db.tx(() => {
      const s = accessSlip(p, m[1]);
      if (!['review', 'failed'].includes(s.status)) throw new ApiError('CONFLICT', '這張貨單目前不能退回');
      const before = snapshot(s);
      db.prepare("UPDATE slips SET status='returned', return_reason=? WHERE id=?").run(reason || '照片不清楚，請重拍', s.id);
      audit(db, A.whoOf(p), 'return', s.id, before, Object.assign(snapshot(slipRow(s.id)), { reason }));
      return detail(slipRow(s.id));
    });
  });

  function parseJson(buf) {
    if (buf === null) throw new ApiError('BAD_INPUT', '內容太大');
    if (!buf.length) return {};
    try { const o = JSON.parse(buf.toString('utf8')); if (o && typeof o === 'object' && !Array.isArray(o)) return o; } catch (e) { /* fallthrough */ }
    throw new ApiError('BAD_INPUT', '請求內容不是 JSON 物件');
  }

  // ---------- P2：管理、基本資料、報表 ----------
  const rctx = { route, db, A, now, readBody, parseJson, RAW, corsHeaders, cfg, pnlPush, sendJson };
  require('./master')(rctx);
  require('./reports')(rctx);
  // ---------- P3：損益對照、健康檢查 ----------
  // 貨單價格同步（plan.md C1）：只給服務金鑰、只給 PRICE_FEED_STORES 裡的門市；營運系統依 after 往下讀
  route('GET', /^\/svc\/price-feed$/, ['store'], async ({ p, url }) => {
    if (!p.via_service_key) throw new ApiError('FORBIDDEN', '入帳事件只能用服務金鑰讀取');
    if (!cfg.PRICE_FEED_STORES.includes(String(p.code || '').toUpperCase())) throw new ApiError('FORBIDDEN', '這家門市沒有開貨單價格同步');
    const int = (k) => {
      const v = url.searchParams.get(k);
      if (v == null || v === '') return undefined;
      if (!/^\d{1,12}$/.test(v)) throw new ApiError('BAD_INPUT', `${k} 要是 0 以上的整數`);   // 不靜默當 0，免得營運端從頭重拉
      return Number(v);
    };
    return priceFeed.page(db, p.store_id, int('after'), int('limit'));
  });
  // 進貨單價（營運系統叫貨頁）：認證與門市名單比照上面的入帳事件；只讀，店別只認金鑰通道驗出來的門市
  route('GET', /^\/svc\/unit-prices$/, ['store'], async ({ p }) => {
    if (!p.via_service_key) throw new ApiError('FORBIDDEN', '進貨單價只能用服務金鑰讀取');
    if (!cfg.PRICE_FEED_STORES.includes(String(p.code || '').toUpperCase())) throw new ApiError('FORBIDDEN', '這家門市沒有開貨單價格同步');
    return { asOf: isoNow(), prices: unitPrices.list(db, p.store_id) };
  });
  require('./pnl-map')(rctx);
  require('./health')(rctx);
  // ---------- 會計從鼎兆元管理系統嵌入 ----------
  sso.register(route, { db, dzy, now, readBody, parseJson });

  // ---------- 派送 ----------
  async function handle(req, res) {
    const cors = corsHeaders(req);
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      const url = new URL(req.url, 'http://x');
      if (!url.pathname.startsWith(PREFIX + '/')) throw new ApiError('NOT_FOUND', '找不到這個路徑');
      const sub = url.pathname.slice(PREFIX.length);
      let matched = false;
      for (const r of routes) {
        const m = r.re.exec(sub);
        if (!m) continue;
        matched = true;
        if (r.method !== req.method) continue;
        let p = null;
        if (r.roles) {
          const sp = cfg.STORE_SVC_KEY || req.headers['x-store-key'] !== undefined ? A.authenticateServiceKey(db, req, cfg.STORE_SVC_KEY) : null;
          if (sp) {                                                  // 服務金鑰通道：只放行上傳與查自己
            const ok = (req.method === 'POST' && sub === '/slips') || (req.method === 'GET' && sub === '/slips' && url.searchParams.get('mine') === '1')
              || (req.method === 'GET' && sub === '/vendors' && !url.searchParams.has('all')) || (req.method === 'GET' && /^\/photos\/[^/]+\/\d+$/.test(sub))
              || (req.method === 'GET' && (sub === '/svc/price-feed' || sub === '/svc/unit-prices'));
            if (!ok) throw new ApiError('FORBIDDEN', '服務金鑰只能用於上傳貨單、查詢廠商、查詢自己門市的貨單和照片，以及讀取入帳事件和進貨單價');
            p = sp; A.requireRole(p, ...r.roles);
          } else {
            p = A.authenticate(db, req, now(), authOpts());
            if (p.embed) await resolveEmbed(p, now());          // 管理系統嵌入 session：超過 5 分鐘就向管理系統重查
            A.requireRole(p, ...r.roles);
          }
          if (p.must_change_password && sub !== '/password' && sub !== '/logout') throw new ApiError('PASSWORD_CHANGE_REQUIRED', '第一次登入請先設定你自己的密碼');
        }
        const out = await r.fn({ req, res, p, m, url });
        if (out === RAW) return;
        return sendJson(res, 200, { ok: true, data: out === undefined ? {} : out }, cors);
      }
      throw new ApiError('NOT_FOUND', matched ? '不支援這個方法' : '找不到這個路徑');
    } catch (e) {
      if (e instanceof ApiError) return sendJson(res, e.status, Object.assign({ ok: false, error: e.code, message: e.message }, e.data !== undefined ? { data: e.data } : {}), cors);
      jobLog(db, 'http', false, `${req.method} ${req.url} ${e && e.stack || e}`);
      return sendJson(res, 500, { ok: false, error: 'INTERNAL', message: '伺服器發生錯誤' }, cors);
    }
  }

  const server = http.createServer((req, res) => { handle(req, res); });
  server.requestTimeout = 120000;
  return {
    server, db, worker, cfg, pnlPush,
    listen(port, host) { return new Promise((r) => server.listen(port === undefined ? cfg.PORT : port, host || cfg.BIND, () => { if (cfg.WORKER) { worker.start(); pnlPush.start(); } r(server.address()); })); },
    close() { pnlPush.stop(); return worker.stop().then(() => new Promise((r) => server.close(() => { try { db.close(); } catch (e) { /* ignore */ } r(); }))); }
  };
}

if (require.main === module) {
  const major = parseInt(process.versions.node, 10);
  if (major < 24) { console.error(`需要 Node 24 以上，目前是 v${process.versions.node}`); process.exit(1); }
  const cfg = loadConfig();
  const app = makeApp(cfg, { log: (m) => console.log(new Date().toISOString(), m) });
  app.listen().then((a) => console.log(`purchase server listening on ${a.address}:${a.port}, data=${cfg.DATA_DIR}, model=${cfg.MODEL}`));
  const bye = () => app.close().then(() => process.exit(0));
  process.on('SIGINT', bye); process.on('SIGTERM', bye);
}
module.exports = { makeApp, PREFIX };
