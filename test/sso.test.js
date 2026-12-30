'use strict';
// 會計從鼎兆元管理系統嵌入（dzy docs/purchase-fin/spec.md §4）：平台客戶端解析、/sso、/sso/counts、嵌入 session 重查、ACCT_LOGIN_UNTIL、dzy_sub。
// 假平台＝本檔的 node http server；身分、編號、姓名全是虛構。
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const { startApp, PASS } = require('./helpers');
const { loadConfig } = require('../server/config');
const { clientIp } = require('../server/sso');
const D = require('../server/dzy');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { openDb, MIGRATIONS, SCHEMA_VERSION } = require('../server/db');

const SVC = 'fake-svc-for-tests';
const tk = () => crypto.randomBytes(32).toString('hex');

// 假平台：tickets（一次性）→ sub；idents[sub] → 身分；down＝回 HTTP 502
async function fakePlatform() {
  const st = { tickets: new Map(), idents: {}, down: false, calls: [] };
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const send = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (st.down) { res.writeHead(502); return res.end('bad gateway'); }
      st.calls.push({ raw: true });
      if (st.garbage === 'html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<!doctype html><p>maintenance</p>'); }
      if (st.garbage === 'biz') return send({ ok: false, error: '輸入不正確', code: 'bad_input' });
      if (st.garbage === 'shape') return send({ ok: true, data: { sub: 'DZY904', active: true } });
      if (st.garbage === 'unauthorized' || st.garbage === 'no_emp') return send({ ok: false, code: st.garbage });
      let j; try { j = JSON.parse(b); } catch (e) { return send({ ok: false, code: 'bad_input' }); }
      st.calls.push({ action: j.action, ctype: req.headers['content-type'], payload: j.payload });
      const p = j.payload || {};
      if (p.svc_key !== SVC) return send({ ok: false, code: 'unauthorized' });
      const ident = (sub) => st.idents[sub] || { sub, active: false };
      if (j.action === 'svcPurchaseRedeem') {
        if (p.aud !== 'purchase') return send({ ok: false, code: 'bad_aud' });
        const sub = st.tickets.get(p.ticket);
        if (!sub) return send({ ok: false, code: 'ticket_invalid' });
        st.tickets.delete(p.ticket);
        return send({ ok: true, data: ident(sub) });
      }
      if (j.action === 'svcPurchaseWho') { const data = ident(p.sub); return Promise.resolve(st.onWho && st.onWho()).then(() => send({ ok: true, data })); }     // onWho：模擬查詢還沒回來時發生的事
      return send({ ok: false, code: 'bad_input' });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  st.url = `http://127.0.0.1:${srv.address().port}/api`;
  st.ticket = (sub) => { const t = tk(); st.tickets.set(t, sub); return t; };
  st.person = (sub, o) => { st.idents[sub] = Object.assign({ sub, active: true, allowed: true, name: '測試同仁' + sub.slice(-3), emp_no: /^DZY/.test(sub) ? sub : '', token_after: 0 }, o || {}); };
  st.close = () => new Promise((r) => srv.close(r));
  return st;
}

async function setup(extraCfg) {
  const fp = await fakePlatform();
  let t = Date.parse('2026-11-02T02:00:00Z');
  const clock = { now: () => new Date(t), add: (ms) => { t += ms; } };
  const ctx = await startApp({ cfg: Object.assign({ DZY_PLATFORM_URL: fp.url, DZY_PURCHASE_SVC_KEY: SVC }, extraCfg || {}), now: clock.now });
  const admin = await ctx.login('admin', PASS.SEED_PASS_ADMIN);
  const users = async () => (await ctx.call('GET', '/admin/users', { token: admin })).data;
  const uid = async (username) => (await users()).find((u) => u.username === username).id;
  const done = async () => { await ctx.close(); await fp.close(); };
  return Object.assign(ctx, { fp, clock, admin, users, uid, done });
}

// ---------- 客戶端解析 ----------
test('dzy 客戶端：parseIdent 只收契約形狀', () => {
  assert.deepStrictEqual(D.parseIdent({ sub: 'DZY001', active: false, extra: 1 }), { sub: 'DZY001', active: false });
  assert.deepStrictEqual(D.parseIdent({ sub: 'U:abc_1', active: true, allowed: false, name: ' 測試甲 ', emp_no: '', token_after: 5, x: 1 }),
    { sub: 'U:abc_1', active: true, allowed: false, name: '測試甲', emp_no: '', token_after: 5 });
  for (const bad of [null, [], { sub: 'X1', active: false }, { sub: 'DZY1', active: false }, { sub: 'DZY001', active: 'yes' },
    { sub: 'DZY001', active: true, name: '甲', emp_no: 'DZY001', token_after: 0 },                               // 少 allowed
    { sub: 'DZY001', active: true, allowed: true, name: '', emp_no: 'DZY001', token_after: 0 },
    { sub: 'DZY001', active: true, allowed: true, name: '甲', emp_no: 'A1', token_after: 0 },
    { sub: 'DZY001', active: true, allowed: true, name: '甲', emp_no: 'DZY001', token_after: -1 },
    { sub: 'DZY001', active: true, allowed: true, name: '甲', emp_no: 'DZY001', token_after: 1.5 }]) assert.strictEqual(D.parseIdent(bad), null, JSON.stringify(bad));
});

test('dzy 客戶端：外層格式、型別化結果（ok／denied／inactive／unreachable／rejected）', async () => {
  const seen = [];
  let reply = null;
  const fetch = async (url, o) => { seen.push({ url, o }); return reply(); };
  const ok = (data) => () => ({ status: 200, text: async () => JSON.stringify(data) });
  const c = D.create({ DZY_PLATFORM_URL: 'http://127.0.0.1:9/api', DZY_PURCHASE_SVC_KEY: 'k-test' }, { fetch, log: () => {} });
  assert.ok(c.enabled());
  assert.ok(!D.create({ DZY_PLATFORM_URL: 'http://x' }).enabled());
  const t = tk();
  reply = ok({ ok: true, data: { sub: 'DZY901', active: true, allowed: true, name: '測試甲', emp_no: 'DZY901', token_after: 3 } });
  let r = await c.redeem(t);
  assert.strictEqual(r.kind, 'ok'); assert.strictEqual(r.ident.token_after, 3);
  assert.strictEqual(seen[0].o.method, 'POST');
  assert.match(seen[0].o.headers['Content-Type'], /^text\/plain/);
  assert.deepStrictEqual(JSON.parse(seen[0].o.body), { action: 'svcPurchaseRedeem', payload: { svc_key: 'k-test', ticket: t, aud: 'purchase' } });
  reply = ok({ ok: true, data: { sub: 'DZY901', active: true, allowed: false, name: '測試甲', emp_no: 'DZY901', token_after: 3 } });
  assert.strictEqual((await c.who('DZY901')).kind, 'denied');
  assert.deepStrictEqual(JSON.parse(seen[1].o.body), { action: 'svcPurchaseWho', payload: { svc_key: 'k-test', sub: 'DZY901' } });
  reply = ok({ ok: true, data: { sub: 'DZY901', active: false } });
  assert.strictEqual((await c.who('DZY901')).kind, 'inactive');
  reply = ok({ ok: true, data: { sub: 'DZY902', active: false } });
  assert.deepStrictEqual(await c.who('DZY901'), { kind: 'rejected', error: 'SUB_MISMATCH' });
  for (const code of ['busy', 'internal', 'INTERNAL', 'something_new']) { reply = ok({ ok: false, code }); assert.strictEqual((await c.who('DZY901')).kind, 'unreachable', code); }
  for (const code of ['unauthorized', 'ticket_invalid', 'bad_aud', 'no_perm', 'bad_input']) { reply = ok({ ok: false, error: code }); assert.deepStrictEqual(await c.redeem(t), { kind: 'rejected', error: code }); }
  reply = () => ({ status: 500, text: async () => '' });
  assert.strictEqual((await c.redeem(t)).kind, 'unreachable');
  reply = () => { throw new Error('ECONNREFUSED'); };
  assert.strictEqual((await c.redeem(t)).kind, 'unreachable');
  reply = () => ({ status: 200, text: async () => 'not json' });
  assert.deepStrictEqual(await c.redeem(t), { kind: 'rejected', error: 'BAD_JSON' });
  reply = ok({ ok: true, data: { sub: 'DZY901', active: true } });
  assert.deepStrictEqual(await c.redeem(t), { kind: 'rejected', error: 'BAD_SCHEMA' });
  const n = seen.length;
  assert.deepStrictEqual(await c.redeem('XYZ'), { kind: 'rejected', error: 'ticket_invalid' });     // 格式不對不送出
  assert.deepStrictEqual(await c.who('bad sub'), { kind: 'rejected', error: 'bad_input' });
  assert.strictEqual(seen.length, n);
});

// ---------- /sso ----------
test('/sso：沒設平台網址或金鑰＝FORBIDDEN', async () => {
  const ctx = await startApp();
  const r = await ctx.call('POST', '/sso', { body: { ticket: tk() } });
  assert.strictEqual(r.status, 403); assert.strictEqual(r.error, 'FORBIDDEN');
  const c = await ctx.call('POST', '/sso/counts', { body: { ticket: tk() } });
  assert.strictEqual(c.status, 403);
  await ctx.close();
});

test('/sso：已綁同仁編號的會計 → 發嵌入 session（形狀同 /login＋embed）；券一次性；嵌入 session 不受首次改密碼限制', async () => {
  const c = await setup();
  const id = await c.uid('acc-x');
  c.fp.person('DZY901', { token_after: 7 });
  assert.strictEqual((await c.call('PUT', '/admin/users/' + id, { token: c.admin, body: { dzy_sub: 'DZY901' } })).status, 200);
  c.app.db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(id);
  const t = c.fp.ticket('DZY901');
  const r = await c.call('POST', '/sso', { body: { ticket: t } });
  assert.strictEqual(r.status, 200, JSON.stringify(r));
  assert.strictEqual(r.data.embed, true); assert.strictEqual(r.data.role, 'accountant'); assert.strictEqual(r.data.brand_id, 'X');
  assert.strictEqual(r.data.must_change_password, false); assert.match(r.data.token, /^[0-9a-f]{64}$/);
  assert.ok(Array.isArray(r.data.brands) && r.data.brands[0].id === 'X');
  const s = c.app.db.prepare('SELECT * FROM sessions WHERE sub = ?').get('DZY901');
  assert.strictEqual(s.token_after, 7); assert.strictEqual(s.who, 'user:' + id);
  assert.strictEqual(Date.parse(s.expires_at) - Date.parse(s.created_at), 12 * 3600e3);
  assert.strictEqual((await c.call('GET', '/review', { token: r.data.token })).status, 200);
  const again = await c.call('POST', '/sso', { body: { ticket: t } });
  assert.strictEqual(again.status, 401); assert.strictEqual(again.error, 'AUTH');
  assert.strictEqual((await c.call('POST', '/sso', { body: {} })).status, 400);
  const au = c.app.db.prepare("SELECT * FROM audit WHERE action = 'sso_login'").all();
  assert.strictEqual(au.length, 1); assert.strictEqual(au[0].who, 'user:' + id);
  assert.strictEqual((await c.call('POST', '/logout', { token: r.data.token })).status, 200);
  assert.strictEqual(c.app.db.prepare('SELECT COUNT(*) n FROM sessions WHERE sub = ?').get('DZY901').n, 0);
  await c.done();
});

test('/sso：沒綁過的人自動建會計帳號（無品牌、不能用密碼登入）；admin 帳號頁看得到', async () => {
  const c = await setup();
  c.fp.person('U:abc-01', { name: '測試主管乙' });
  const r = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('U:abc-01') } });
  assert.strictEqual(r.status, 200, JSON.stringify(r));
  assert.strictEqual(r.data.role, 'accountant'); assert.strictEqual(r.data.brand_id, null); assert.deepStrictEqual(r.data.brands, []);
  const u = (await c.users()).find((x) => x.dzy_sub === 'U:abc-01');
  assert.strictEqual(u.username, 'dzy-U-abc-01'); assert.strictEqual(u.name, '測試主管乙'); assert.strictEqual(u.sso_only, 1); assert.deepStrictEqual(u.brand_ids, []);
  assert.strictEqual(c.app.db.prepare('SELECT must_change_password m FROM users WHERE id = ?').get(u.id).m, 0);
  assert.deepStrictEqual((await c.call('GET', '/review', { token: r.data.token })).data, []);      // 沒品牌：API 照舊不給資料
  const pw = await c.call('POST', '/login', { body: { account: 'dzy-U-abc-01', password: '!sso' } });
  assert.strictEqual(pw.status, 401);
  assert.strictEqual(c.app.db.prepare("SELECT COUNT(*) n FROM audit WHERE action = 'sso_user_create'").get().n, 1);
  // 第二次進來：同一個帳號，不重建
  const r2 = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('U:abc-01') } });
  assert.strictEqual(r2.status, 200);
  assert.strictEqual((await c.users()).filter((x) => x.dzy_sub === 'U:abc-01').length, 1);
  // admin 指派品牌後就看得到資料
  assert.strictEqual((await c.call('PUT', '/admin/users/' + u.id, { token: c.admin, body: { brand_ids: ['M'] } })).status, 200);
  const r3 = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('U:abc-01') } });
  assert.strictEqual(r3.data.brand_id, 'M');
  await c.done();
});

test('/sso：貨單帳號停用、管理系統停用、沒有貨單核對權限 → FORBIDDEN，既有嵌入 session 刪除', async () => {
  const c = await setup();
  c.fp.person('DZY902');
  const first = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY902') } });
  assert.strictEqual(first.status, 200);
  const count = () => c.app.db.prepare('SELECT COUNT(*) n FROM sessions WHERE sub = ?').get('DZY902').n;
  assert.strictEqual(count(), 1);
  // allowed false
  c.fp.person('DZY902', { allowed: false });
  let r = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY902') } });
  assert.strictEqual(r.status, 403); assert.match(r.message, /貨單核對/); assert.strictEqual(count(), 0);
  // 管理系統停用
  c.fp.person('DZY902');
  assert.strictEqual((await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY902') } })).status, 200);
  c.fp.person('DZY902', { active: false }); c.fp.idents.DZY902 = { sub: 'DZY902', active: false };
  r = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY902') } });
  assert.strictEqual(r.status, 403); assert.strictEqual(count(), 0);
  // 貨單帳號停用
  c.fp.person('DZY902');
  assert.strictEqual((await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY902') } })).status, 200);
  const u = (await c.users()).find((x) => x.dzy_sub === 'DZY902');
  c.app.db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(u.id);
  r = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY902') } });
  assert.strictEqual(r.status, 403); assert.match(r.message, /停用/); assert.strictEqual(count(), 0);
  // 平台連不上 → 503
  c.fp.down = true;
  r = await c.call('POST', '/sso', { body: { ticket: tk() } });
  assert.strictEqual(r.status, 503); assert.strictEqual(r.error, 'UPSTREAM');
  await c.done();
});

// ---------- 重查 ----------
test('嵌入 session 重查：5 分鐘內不打平台；過期重查成功續用；inactive／沒權限／token_after 變大 → 401', async () => {
  const c = await setup();
  c.fp.person('DZY903', { token_after: 10 });
  const enter = async () => (await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY903') } })).data.token;
  const who = () => c.fp.calls.filter((x) => x.action === 'svcPurchaseWho').length;
  let tok = await enter();
  c.clock.add(4 * 60e3);
  assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 200);
  assert.strictEqual(who(), 0);
  c.clock.add(2 * 60e3);                                        // 6 分鐘：重查
  assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 200);
  assert.strictEqual(who(), 1);
  const s = c.app.db.prepare('SELECT verified_at FROM sessions WHERE sub = ?').get('DZY903');
  assert.strictEqual(s.verified_at, c.clock.now().toISOString());
  assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 200);
  assert.strictEqual(who(), 1);                                 // 剛確認過，不再打
  // inactive
  c.fp.idents.DZY903 = { sub: 'DZY903', active: false };
  c.clock.add(6 * 60e3);
  let r = await c.call('GET', '/review', { token: tok });
  assert.strictEqual(r.status, 401); assert.match(r.message, /權限已變更/);
  assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 401);
  // allowed false
  c.fp.person('DZY903', { token_after: 10 }); tok = await enter();
  c.fp.person('DZY903', { token_after: 10, allowed: false });
  c.clock.add(6 * 60e3);
  assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 401);
  // token_after 變大（在管理系統登出全部裝置／改密碼）
  c.fp.person('DZY903', { token_after: 10 }); tok = await enter();
  c.fp.person('DZY903', { token_after: 11 });
  c.clock.add(6 * 60e3);
  assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 401);
  assert.strictEqual(c.app.db.prepare('SELECT COUNT(*) n FROM sessions WHERE sub = ?').get('DZY903').n, 0);
  // admin 清掉同仁編號 → 立即 401（不必等 5 分鐘）
  tok = await enter();
  const u = (await c.users()).find((x) => x.dzy_sub === 'DZY903');
  assert.strictEqual((await c.call('PUT', '/admin/users/' + u.id, { token: c.admin, body: { dzy_sub: '' } })).status, 200);
  assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 401);
  await c.done();
});

test('嵌入 session 重查：連不上管理系統 → 從上次確認起 30 分鐘內放行，超過回 503；恢復後續用', async () => {
  const c = await setup();
  c.fp.person('DZY904');
  const tok = (await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY904') } })).data.token;
  c.fp.down = true;
  c.clock.add(6 * 60e3);
  assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 200);
  const tried = c.app.db.prepare('SELECT tried_at, verified_at FROM sessions WHERE sub = ?').get('DZY904');
  assert.ok(tried.tried_at > tried.verified_at);
  c.clock.add(10e3);                                            // 30 秒內不再重試
  const before = c.fp.calls.length;
  assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 200);
  assert.strictEqual(c.fp.calls.length, before);
  c.clock.add(23 * 60e3);                                       // 約 29 分
  assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 200);
  c.clock.add(2 * 60e3);                                        // 31 分
  const r = await c.call('GET', '/review', { token: tok });
  assert.strictEqual(r.status, 503); assert.strictEqual(r.error, 'UPSTREAM');
  c.fp.down = false;
  c.clock.add(31e3);
  assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 200);
  await c.done();
});

// ---------- /sso/counts ----------
test('/sso/counts：會計＝自己全部品牌加總、admin＝全部；不自動建帳、不發 session', async () => {
  const c = await setup();
  const db = c.app.db;
  const store = (code) => db.prepare('SELECT id, brand_id FROM stores WHERE code = ?').get(code);
  let i = 0;
  const slip = (code, status) => { const s = store(code); i++; db.prepare("INSERT INTO slips (id, client_id, store_id, brand_id, status, uploaded_at) VALUES (?,?,?,?,?,'2026-11-01T00:00:00Z')").run('S20261101-' + String(i).padStart(4, '0'), 'c' + i, s.id, s.brand_id, status); };
  slip('X01', 'review'); slip('X01', 'review'); slip('X01', 'failed'); slip('M01', 'review'); slip('M01', 'failed'); slip('C01', 'review'); slip('C01', 'confirmed');
  const accX = await c.uid('acc-x');
  db.prepare("INSERT INTO user_brands (user_id, brand_id) VALUES (?, 'M')").run(accX);
  c.fp.person('DZY905'); c.fp.person('U:boss-01'); c.fp.person('DZY906');
  await c.call('PUT', '/admin/users/' + accX, { token: c.admin, body: { dzy_sub: 'DZY905' } });
  await c.call('PUT', '/admin/users/' + (await c.uid('admin')), { token: c.admin, body: { dzy_sub: 'U:boss-01' } });
  const sessions = () => db.prepare('SELECT COUNT(*) n FROM sessions').get().n;
  const users = () => db.prepare('SELECT COUNT(*) n FROM users').get().n;
  const s0 = sessions(), u0 = users();
  let r = await c.call('POST', '/sso/counts', { body: { ticket: c.fp.ticket('DZY905') } });
  assert.deepStrictEqual(r.data, { review: 3, failed: 2 });
  r = await c.call('POST', '/sso/counts', { body: { ticket: c.fp.ticket('U:boss-01') } });
  assert.deepStrictEqual(r.data, { review: 4, failed: 2 });
  r = await c.call('POST', '/sso/counts', { body: { ticket: c.fp.ticket('DZY906') } });
  assert.deepStrictEqual(r.data, { review: 0, failed: 0 });
  assert.strictEqual(sessions(), s0); assert.strictEqual(users(), u0);
  c.fp.person('DZY905', { allowed: false });
  assert.strictEqual((await c.call('POST', '/sso/counts', { body: { ticket: c.fp.ticket('DZY905') } })).status, 403);
  assert.strictEqual((await c.call('POST', '/sso/counts', { body: { ticket: tk() } })).status, 401);
  // 從管理系統頁面直接呼叫：CORS 依 ALLOW_ORIGIN
  const pre = await fetch(c.base + '/sso/counts', { method: 'OPTIONS', headers: { Origin: 'http://localhost:8777' } });
  assert.strictEqual(pre.headers.get('access-control-allow-origin'), 'http://localhost:8777');
  await c.done();
});

// ---------- ACCT_LOGIN_UNTIL ----------
test('ACCT_LOGIN_UNTIL：台北時間該日結束後擋會計密碼登入（含既有密碼 session），admin 不擋', async () => {
  assert.strictEqual(loadConfig({ ACCT_LOGIN_UNTIL: '2026-11-07' }).ACCT_LOGIN_UNTIL, Date.parse('2026-11-07T16:00:00Z'));
  assert.strictEqual(loadConfig({}).ACCT_LOGIN_UNTIL, null);
  const err = console.error; console.error = () => {};
  assert.strictEqual(loadConfig({ ACCT_LOGIN_UNTIL: '2026-13-40' }).ACCT_LOGIN_UNTIL, null);
  console.error = err;
  let t = Date.parse('2026-11-07T15:59:58Z');                       // 台北 23:59:58
  const ctx = await startApp({ cfg: { ACCT_LOGIN_UNTIL: Date.parse('2026-11-07T16:00:00Z') }, now: () => new Date(t) });
  const before = await ctx.login('acc-x', PASS.SEED_PASS_ACC_X);
  assert.ok(before);
  assert.strictEqual((await ctx.call('GET', '/review', { token: before })).status, 200);
  t = Date.parse('2026-11-07T16:00:01Z');                            // 台北 11/08 00:00:01
  const r = await ctx.call('POST', '/login', { body: { account: 'acc-x', password: PASS.SEED_PASS_ACC_X } });
  assert.strictEqual(r.status, 403); assert.match(r.message, /管理系統/);
  const wrong = await ctx.call('POST', '/login', { body: { account: 'acc-x', password: 'wrong-pass' } });
  assert.strictEqual(wrong.status, 401);                              // 密碼錯仍是一般錯誤，不洩漏
  assert.strictEqual((await ctx.call('GET', '/review', { token: before })).status, 401);
  assert.ok(await ctx.login('admin', PASS.SEED_PASS_ADMIN));
  assert.ok(await ctx.login('X01', PASS.SEED_PASS_X01));
  await ctx.close();
});

// ---------- dzy_sub ----------
test('帳號頁 dzy_sub：格式驗證、大小寫整理、唯一衝突回 BAD_INPUT 中文、可清空、新增帳號可帶', async () => {
  const c = await setup();
  const accX = await c.uid('acc-x'), accM = await c.uid('acc-m');
  ['DZY007', 'U:acct_m-2', 'DZY908'].forEach((sub) => c.fp.person(sub));
  let r = await c.call('PUT', '/admin/users/' + accX, { token: c.admin, body: { dzy_sub: 'dzy007' } });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.data.dzy_sub, 'DZY007');
  r = await c.call('PUT', '/admin/users/' + accM, { token: c.admin, body: { dzy_sub: 'DZY007' } });
  assert.strictEqual(r.status, 400); assert.strictEqual(r.error, 'BAD_INPUT'); assert.match(r.message, /已經綁在帳號「acc-x」/);
  for (const bad of ['DZY1', 'ABC123', 'U:', 'U:有中文', 'U:' + 'a'.repeat(65)]) {
    r = await c.call('PUT', '/admin/users/' + accM, { token: c.admin, body: { dzy_sub: bad } });
    assert.strictEqual(r.status, 400, bad); assert.match(r.message, /格式不對/);
  }
  r = await c.call('PUT', '/admin/users/' + accM, { token: c.admin, body: { dzy_sub: 'u:acct_m-2' } });
  assert.strictEqual(r.data.dzy_sub, 'U:acct_m-2');
  r = await c.call('PUT', '/admin/users/' + accX, { token: c.admin, body: { dzy_sub: '' } });
  assert.strictEqual(r.data.dzy_sub, '');
  assert.strictEqual(c.app.db.prepare('SELECT dzy_sub FROM users WHERE id = ?').get(accX).dzy_sub, null);
  r = await c.call('PUT', '/admin/users/' + (await c.uid('acc-c')), { token: c.admin, body: { dzy_sub: 'DZY007' } });   // 清掉後可給別人
  assert.strictEqual(r.status, 200);
  r = await c.call('POST', '/admin/users', { token: c.admin, body: { username: 'acc-new', name: '測試會計丁', role: 'accountant', brand_ids: ['X'], password: 'pw-new-1', dzy_sub: 'U:acct_m-2' } });
  assert.strictEqual(r.status, 400);
  r = await c.call('POST', '/admin/users', { token: c.admin, body: { username: 'acc-new', name: '測試會計丁', role: 'accountant', brand_ids: ['X'], password: 'pw-new-1', dzy_sub: 'DZY908' } });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.data.dzy_sub, 'DZY908'); assert.strictEqual(r.data.sso_only, 0);
  const au = c.app.db.prepare("SELECT before, after FROM audit WHERE action = 'admin_user_update' ORDER BY id").all();
  assert.ok(au.some((a) => JSON.parse(a.after).dzy_sub === 'DZY007' && JSON.parse(a.before).dzy_sub === ''));
  // DB 層也擋重複
  assert.throws(() => c.app.db.prepare('UPDATE users SET dzy_sub = ? WHERE id = ?').run('DZY908', accM));
  await c.done();
});

// ---------- 對抗審查補強 ----------
test('/sso＋/sso/counts 限流：同一來源每分鐘合計 20 次，超過 429 不打平台；格式不對的券 BAD_INPUT 不打平台也算一次', async () => {
  const c = await setup();
  const raw = () => c.fp.calls.filter((x) => x.raw).length;
  for (let i = 0; i < 10; i++) {
    const r = await c.call('POST', i % 2 ? '/sso' : '/sso/counts', { body: { ticket: 'NOT-A-TICKET-' + i } });
    assert.strictEqual(r.status, 400); assert.strictEqual(r.error, 'BAD_INPUT');
  }
  assert.strictEqual((await c.call('POST', '/sso', { body: { ticket: tk().toUpperCase() } })).status, 400);       // 大寫十六進位也不收
  assert.strictEqual(raw(), 0);
  for (let i = 0; i < 9; i++) assert.strictEqual((await c.call('POST', '/sso', { body: { ticket: tk() } })).status, 401);   // 隨機券：格式對，打平台
  assert.strictEqual(raw(), 9);
  let r = await c.call('POST', '/sso/counts', { body: { ticket: tk() } });                                         // 第 21 次
  assert.strictEqual(r.status, 429); assert.strictEqual(r.error, 'TOO_MANY'); assert.strictEqual(r.message, '嘗試太頻繁，請稍後再試');
  c.fp.person('DZY907');
  r = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY907') } });
  assert.strictEqual(r.status, 429);
  assert.strictEqual(raw(), 9);
  // 從 loopback 進來（Funnel）：依 X-Forwarded-For 最後一段分開計
  r = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY907') }, headers: { 'X-Forwarded-For': '203.0.113.9, 198.51.100.7' } });
  assert.strictEqual(r.status, 200);
  // 一分鐘後恢復
  c.clock.add(61e3);
  r = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY907') } });
  assert.strictEqual(r.status, 200);
  await c.done();
});

test('clientIp：只有 peer 是 loopback 才信 X-Forwarded-For 最後一段', () => {
  const mk = (peer, xff) => ({ socket: { remoteAddress: peer }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } });
  assert.strictEqual(clientIp(mk('127.0.0.1', '1.1.1.1, 2.2.2.2')), '2.2.2.2');
  assert.strictEqual(clientIp(mk('::1', '3.3.3.3')), '3.3.3.3');
  assert.strictEqual(clientIp(mk('::ffff:127.0.0.1', '4.4.4.4')), '4.4.4.4');
  assert.strictEqual(clientIp(mk('127.0.0.1')), '127.0.0.1');
  assert.strictEqual(clientIp(mk('192.0.2.5', '9.9.9.9')), '192.0.2.5');
});

test('嵌入 session 重查：平台回 200 但不是 JSON／形狀不對 → 當連不上（30 分鐘內放行、之後 503），不刪 session', async () => {
  const c = await setup();
  const err = console.error; console.error = () => {};
  try {
    c.fp.person('DZY904');
    const tok = (await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY904') } })).data.token;
    c.fp.garbage = 'html';
    c.clock.add(6 * 60e3);
    assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 200);
    c.fp.garbage = 'shape';
    c.clock.add(60e3);
    assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 200);
    assert.strictEqual(c.app.db.prepare('SELECT COUNT(*) n FROM sessions WHERE sub = ?').get('DZY904').n, 1);
    c.clock.add(25 * 60e3);                                       // 距上次確認 32 分
    const r = await c.call('GET', '/review', { token: tok });
    assert.strictEqual(r.status, 503);
    c.fp.garbage = null;
    c.clock.add(31e3);
    assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 200);
    // 契約內的業務錯誤（bad_input）才刪 session
    c.fp.garbage = 'biz';
    c.clock.add(6 * 60e3);
    assert.strictEqual((await c.call('GET', '/review', { token: tok })).status, 401);
    assert.strictEqual(c.app.db.prepare('SELECT COUNT(*) n FROM sessions WHERE sub = ?').get('DZY904').n, 0);
  } finally { console.error = err; }
  await c.done();
});

// ---------- 2026-10-26：admin 改角色／品牌 → 這個帳號的 session 作廢（嵌入頁會自動重要入場券） ----------
test('帳號頁改角色或品牌清單 → 該帳號 session（嵌入＋密碼）全部作廢；只改姓名／預設品牌不作廢；admin 改自己不會被登出', async () => {
  const c = await setup();
  const id = await c.uid('acc-x');
  c.fp.person('DZY911');
  assert.strictEqual((await c.call('PUT', '/admin/users/' + id, { token: c.admin, body: { dzy_sub: 'DZY911' } })).status, 200);
  const embed = async () => { const r = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY911') } }); assert.strictEqual(r.status, 200, JSON.stringify(r)); return r.data.token; };
  const alive = async (tok) => (await c.call('GET', '/review', { token: tok })).status;
  const put = async (body) => { const r = await c.call('PUT', '/admin/users/' + id, { token: c.admin, body }); assert.strictEqual(r.status, 200, JSON.stringify(r)); return r.data; };
  const resets = () => c.app.db.prepare("SELECT after FROM audit WHERE action = 'admin_user_update'").all().filter((a) => JSON.parse(a.after).sessions_reset).length;

  // 只改姓名：不作廢
  let e1 = await embed();
  const pw = await c.login('acc-x', PASS.SEED_PASS_ACC_X);
  await put({ name: '測試會計改名' });
  assert.strictEqual(await alive(e1), 200); assert.strictEqual(await alive(pw), 200);
  // 給同樣的品牌清單（沒變）：不作廢
  await put({ brand_ids: ['X'] });
  assert.strictEqual(await alive(e1), 200);
  assert.strictEqual(resets(), 0);

  // 品牌清單變了（X → X＋M）：嵌入與密碼 session 都作廢；重新兌券拿到新品牌
  await put({ brand_ids: ['X', 'M'] });
  assert.strictEqual(await alive(e1), 401); assert.strictEqual(await alive(pw), 401);
  assert.strictEqual(resets(), 1);
  const au = c.app.db.prepare("SELECT before, after FROM audit WHERE action = 'admin_user_update' ORDER BY id DESC LIMIT 1").get();
  assert.deepStrictEqual(JSON.parse(au.before).brand_ids, ['X']); assert.deepStrictEqual(JSON.parse(au.after).brand_ids, ['M', 'X']);   // 稽核的 before 是改之前
  const r2 = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY911') } });
  assert.deepStrictEqual(r2.data.brands.map((b) => b.id).sort(), ['M', 'X']);
  // 只改預設品牌（清單不變）：不作廢
  await put({ brand_id: 'M' });
  assert.strictEqual(await alive(r2.data.token), 200);

  // 會計 → admin：作廢；重新兌券是 admin
  await put({ role: 'admin' });
  assert.strictEqual(await alive(r2.data.token), 401);
  const r3 = await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY911') } });
  assert.strictEqual(r3.data.role, 'admin');
  // admin → 會計：也作廢
  await put({ role: 'accountant', brand_ids: ['X'] });
  assert.strictEqual(await alive(r3.data.token), 401);

  // admin 改自己（角色仍是 admin）：不會把自己登出；降級自己照舊擋
  const me = await c.uid('admin');
  assert.strictEqual((await c.call('PUT', '/admin/users/' + me, { token: c.admin, body: { role: 'admin', name: '測試管理者' } })).status, 200);
  assert.strictEqual((await c.call('GET', '/admin/users', { token: c.admin })).status, 200);
  assert.strictEqual((await c.call('PUT', '/admin/users/' + me, { token: c.admin, body: { role: 'accountant', brand_ids: ['X'] } })).status, 400);
  assert.strictEqual((await c.call('GET', '/admin/users', { token: c.admin })).status, 200);
  await c.done();
});

// ---------- 管理系統停用 → 本機帳號跟著停用 ----------
// 綁好同仁編號、也有本機密碼的會計 acc-x
async function boundSetup(sub) {
  const c = await setup();
  const id = await c.uid('acc-x');
  const put = async (body) => { const r = await c.call('PUT', '/admin/users/' + id, { token: c.admin, body }); assert.strictEqual(r.status, 200, JSON.stringify(r)); return r.data; };
  c.fp.person(sub);
  await put({ dzy_sub: sub });
  const sso = () => c.call('POST', '/sso', { body: { ticket: c.fp.ticket(sub) } });
  const counts = () => c.call('POST', '/sso/counts', { body: { ticket: c.fp.ticket(sub) } });
  const pwLogin = () => c.call('POST', '/login', { body: { account: 'acc-x', password: PASS.SEED_PASS_ACC_X } });
  const off = () => { c.fp.idents[sub] = { sub, active: false }; };
  const on = () => c.fp.person(sub);
  const row = () => ({ ...c.app.db.prepare('SELECT active, disabled_by_sso FROM users WHERE id = ?').get(id) });
  const sessions = () => c.app.db.prepare('SELECT COUNT(*) n FROM sessions WHERE who = ?').get('user:' + id).n;
  return Object.assign(c, { id, put, sso, counts, pwLogin, off, on, row, sessions });
}

test('管理系統停用（重查／進入／首頁提醒三條路都一樣）→ active=0、登入全部作廢、本機密碼被拒', async () => {
  for (const [sub, path_] of [['DZY921', 'recheck'], ['DZY922', 'sso'], ['DZY923', 'counts']]) {
    const c = await boundSetup(sub);
    try {
      const embed = (await c.sso()).data.token;
      const pw = (await c.pwLogin()).data.token;
      assert.ok(embed && pw);
      c.off();
      if (path_ === 'recheck') { c.clock.add(6 * 60e3); assert.strictEqual((await c.call('GET', '/review', { token: embed })).status, 401, path_); }
      else assert.strictEqual((await c[path_]()).status, 403, path_);
      assert.deepStrictEqual(c.row(), { active: 0, disabled_by_sso: 1 }, path_);
      assert.strictEqual(c.sessions(), 0, path_);
      assert.strictEqual((await c.call('GET', '/review', { token: pw })).status, 401, path_);
      const n = rawCalls(c);
      const r = await c.pwLogin();
      assert.strictEqual(r.status, 401, path_); assert.strictEqual(r.message, '帳號或密碼錯誤');
      assert.strictEqual(rawCalls(c), n + 1, '停用同步停掉的帳號：密碼對了問一次有沒有恢復');
      assert.strictEqual(c.app.db.prepare("SELECT COUNT(*) n FROM audit WHERE action = 'sso_user_disable'").get().n, 1, path_);
    } finally { await c.done(); }
  }
});

test('管理系統恢復後從管理系統進來 → 自動開回；首頁提醒只讀、不開回；只是沒有貨單核對權限不算停用', async () => {
  const c = await boundSetup('DZY924');
  try {
    c.off();
    assert.strictEqual((await c.sso()).status, 403);
    c.on();
    assert.strictEqual((await c.counts()).status, 200);
    assert.deepStrictEqual(c.row(), { active: 0, disabled_by_sso: 1 });
    c.fp.person('DZY924', { allowed: false });                        // 恢復在職但沒權限：不開回
    assert.strictEqual((await c.sso()).status, 403);
    assert.deepStrictEqual(c.row(), { active: 0, disabled_by_sso: 1 });
    c.on();
    const r = await c.sso();
    assert.strictEqual(r.status, 200, JSON.stringify(r));
    assert.deepStrictEqual(c.row(), { active: 1, disabled_by_sso: 0 });
    assert.strictEqual((await c.call('GET', '/review', { token: r.data.token })).status, 200);
    assert.strictEqual((await c.pwLogin()).status, 200);
    assert.strictEqual(c.app.db.prepare("SELECT COUNT(*) n FROM audit WHERE action = 'sso_user_enable'").get().n, 1);
    // 沒有貨單核對權限：本來啟用的帳號不停用
    c.fp.person('DZY924', { allowed: false });
    assert.strictEqual((await c.sso()).status, 403);
    assert.deepStrictEqual(c.row(), { active: 1, disabled_by_sso: 0 });
  } finally { await c.done(); }
});

test('管理員手動停用的帳號：管理系統停用再恢復、SSO 登入都不會復活；管理員存過檔或改綁編號就清掉自動開回的記號', async () => {
  const c = await boundSetup('DZY925');
  try {
    const stays = async (why) => {
      c.on();
      assert.strictEqual((await c.sso()).status, 403, why);
      assert.strictEqual((await c.counts()).status, 403, why);
      assert.deepStrictEqual(c.row(), { active: 0, disabled_by_sso: 0 }, why);
      assert.strictEqual((await c.pwLogin()).status, 401, why);
    };
    await c.put({ active: 0 });
    await stays('手動停用');
    c.off();
    assert.strictEqual((await c.sso()).status, 403);
    await stays('手動停用後管理系統又停用');
    // 管理系統停用 → 管理員再按一次停用（帳號頁儲存會帶 active:0）
    await c.put({ active: 1 }); c.off(); await c.sso();
    assert.deepStrictEqual(c.row(), { active: 0, disabled_by_sso: 1 });
    await c.put({ name: '測試會計改名' });                                   // 沒帶 active：記號保留
    assert.deepStrictEqual(c.row(), { active: 0, disabled_by_sso: 1 });
    await c.put({ active: 0 });
    await stays('管理系統停用後管理員再存成停用');
    // 管理員手動開回：清記號
    await c.put({ active: 1 }); c.off(); await c.sso(); await c.put({ active: 1 });
    assert.deepStrictEqual(c.row(), { active: 1, disabled_by_sso: 0 });
    // 改綁到另一個人：舊編號的停用記號不帶過去
    c.off(); await c.sso();
    c.fp.person('DZY926');
    await c.put({ dzy_sub: 'DZY926' });
    assert.deepStrictEqual(c.row(), { active: 0, disabled_by_sso: 0 });
    assert.strictEqual((await c.call('POST', '/sso', { body: { ticket: c.fp.ticket('DZY926') } })).status, 403);
  } finally { await c.done(); }
});

test('純本機帳號（沒綁同仁編號）：密碼登入不問管理系統、別人被停用不受影響', async () => {
  const c = await boundSetup('DZY927');
  try {
    c.off(); await c.sso();
    const n = c.fp.calls.length;
    assert.ok(await c.login('acc-m', PASS.SEED_PASS_ACC_M));
    assert.ok(await c.login('admin', PASS.SEED_PASS_ADMIN));
    assert.ok(await c.login('X01', PASS.SEED_PASS_X01));
    assert.strictEqual(c.fp.calls.length, n);
    assert.deepStrictEqual(c.app.db.prepare("SELECT username FROM users WHERE active = 0 OR disabled_by_sso = 1").all().map((u) => u.username), ['acc-x']);
  } finally { await c.done(); }
});

test('沒有嵌入頁開著就被停用：本機密碼登入當場問管理系統 → 被拒並停用；連不上或只是沒權限照舊放行', async () => {
  const c = await boundSetup('DZY928');
  try {
    c.fp.person('DZY928', { allowed: false });
    assert.strictEqual((await c.pwLogin()).status, 200, '只是沒有貨單核對權限');
    c.off(); c.fp.down = true;
    assert.strictEqual((await c.pwLogin()).status, 200, '管理系統連不上');
    c.fp.down = false;
    const n = c.fp.calls.length;
    assert.strictEqual((await c.call('POST', '/login', { body: { account: 'acc-x', password: 'wrong-pass' } })).status, 401);
    assert.strictEqual(c.fp.calls.length, n, '密碼錯不打管理系統');
    const r = await c.pwLogin();
    assert.strictEqual(r.status, 401); assert.strictEqual(r.message, '帳號或密碼錯誤'); assert.ok(!r.data);
    assert.deepStrictEqual(c.row(), { active: 0, disabled_by_sso: 1 });
    assert.strictEqual(c.sessions(), 0);
    c.on();
    assert.strictEqual((await c.sso()).status, 200);
    assert.strictEqual((await c.pwLogin()).status, 200);
  } finally { await c.done(); }
});

// ---------- 綁定同仁編號當場查、登入時回覆異常放行 ----------
test('帳號頁新綁或改綁同仁編號：當場查；查無／連不上／回覆異常一律不存；在職（含沒有貨單權限）可存；沒改綁定的存檔不查', async () => {
  const c = await setup();
  const err = console.error; console.error = () => {};
  try {
    const id = await c.uid('acc-x');
    const put = (body) => c.call('PUT', '/admin/users/' + id, { token: c.admin, body });
    const row = () => ({ ...c.app.db.prepare('SELECT name, dzy_sub, active, brand_id, disabled_by_sso FROM users WHERE id = ?').get(id) });
    const raw = () => c.fp.calls.filter((x) => x.raw).length;
    const userCount = () => c.app.db.prepare('SELECT COUNT(*) n FROM users').get().n;
    const before = row(), n0 = userCount();
    const refused = async (status, re, why) => {
      const r = await put({ name: '不該存進去', brand_ids: ['M'], dzy_sub: 'DZY941' });
      assert.strictEqual(r.status, status, why + ' ' + JSON.stringify(r)); assert.match(r.message, re, why);
      assert.deepStrictEqual(row(), before, why);
    };
    await refused(400, /查不到 DZY941 的在職帳號/, '查無');
    c.fp.person('DZY941'); c.fp.down = true;
    await refused(503, /稍後再試/, '連不上');
    c.fp.down = false;
    for (const g of ['html', 'shape', 'biz', 'unauthorized', 'no_emp']) { c.fp.garbage = g; await refused(503, /稍後再試/, g); }
    c.fp.garbage = null;
    // 新增帳號帶編號也要查
    const add = (dzy_sub) => c.call('POST', '/admin/users', { token: c.admin, body: { username: 'acc-new', name: '測試會計丁', role: 'accountant', brand_ids: ['X'], password: 'pw-new-1', dzy_sub } });
    assert.strictEqual((await add('DZY943')).status, 400); assert.strictEqual(userCount(), n0);
    // 在職 → 可存
    assert.strictEqual((await put({ dzy_sub: 'dzy941' })).status, 200);
    assert.strictEqual(row().dzy_sub, 'DZY941');
    c.fp.person('DZY943', { allowed: false });
    assert.strictEqual((await add('DZY943')).status, 200);
    // 沒改綁定欄位（帳號頁每次都會帶原值）、清空、格式不對：不查；管理系統掛掉也照常
    const n = raw();
    c.fp.down = true;
    assert.strictEqual((await put({ name: '改名', dzy_sub: 'dzy941', active: 1 })).status, 200);
    assert.strictEqual((await put({ name: '再改名' })).status, 200);
    assert.strictEqual((await put({ dzy_sub: 'BAD' })).status, 400);
    assert.strictEqual((await put({ dzy_sub: '' })).status, 200);
    assert.strictEqual(row().dzy_sub, null);
    c.fp.down = false;
    assert.strictEqual(raw(), n);
  } finally { console.error = err; await c.done(); }
});

for (const [kind, label] of [['html', '不是 JSON'], ['shape', '欄位不符'], ['unauthorized', '服務金鑰被拒'], ['no_emp', 'no_emp']]) {
  test(`本機密碼登入時管理系統回覆異常（${label}）→ 放行、不停用`, async () => {
    const c = await boundSetup('DZY904');
    const err = console.error; console.error = () => {};
    try {
      c.off();                                                  // 回覆正常的話會被擋
      c.fp.garbage = kind;
      const n = c.fp.calls.filter((x) => x.raw).length;
      assert.strictEqual((await c.pwLogin()).status, 200);
      assert.strictEqual(c.fp.calls.filter((x) => x.raw).length, n + 1, '有查過');
      assert.deepStrictEqual(c.row(), { active: 1, disabled_by_sso: 0 });
      c.fp.garbage = null;
      assert.strictEqual((await c.pwLogin()).status, 401);
    } finally { console.error = err; await c.done(); }
  });
}

// ---------- 本機密碼的登入狀態也要向管理系統重查 ----------
const whoCalls = (c) => c.fp.calls.filter((x) => x.action === 'svcPurchaseWho').length;
const rawCalls = (c) => c.fp.calls.filter((x) => x.raw).length;
const review = (c, token) => c.call('GET', '/review', { token });
const sessRow = (c, token) => c.app.db.prepare('SELECT verified_at, tried_at FROM sessions WHERE token_hash = ?').get(crypto.createHash('sha256').update(token).digest('hex'));

const disables = (c) => c.app.db.prepare("SELECT COUNT(*) n FROM audit WHERE action = 'sso_user_disable'").get().n;
const UNTOUCHED = { active: 1, disabled_by_sso: 0 };
const HELD_MSG = '暫時無法向管理系統確認帳號狀態，請稍後再試或從管理系統進入';

test('密碼登入後才在管理系統停用（沒有嵌入頁）→ 超過重查間隔回 401、所有裝置的密碼登入失效、本機旗標不動；停用期間再登入仍被擋', async () => {
  const c = await boundSetup('DZY951');
  try {
    const toks = [];
    for (let i = 0; i < 3; i++) toks.push((await c.pwLogin()).data.token);       // 三台裝置
    for (const k of toks) assert.strictEqual((await review(c, k)).status, 200);
    c.off();
    c.clock.add(86400e3);
    const r = await review(c, toks[0]);
    assert.strictEqual(r.status, 401); assert.strictEqual(r.error, 'AUTH'); assert.strictEqual(r.message, '你的貨單帳號已停用，請洽 Eason');
    assert.strictEqual(c.sessions(), 0);
    for (const k of toks) assert.strictEqual((await review(c, k)).status, 401);
    assert.deepStrictEqual(c.row(), UNTOUCHED);
    assert.strictEqual(disables(c), 0);
    const again = await c.pwLogin();                                              // 登入當下查詢（主線既有行為）
    assert.strictEqual(again.status, 401); assert.strictEqual(again.message, '帳號或密碼錯誤');
    assert.deepStrictEqual(c.row(), { active: 0, disabled_by_sso: 1 });
  } finally { await c.done(); }
});

test('重查到停用後管理系統又重新啟用（停用期間沒再登入）→ 本機密碼直接登得進來', async () => {
  const c = await boundSetup('DZY961');
  try {
    const tok = (await c.pwLogin()).data.token;
    c.off();
    c.clock.add(6 * 60e3);
    assert.strictEqual((await review(c, tok)).status, 401);
    c.on();
    const r = await c.pwLogin();
    assert.strictEqual(r.status, 200, JSON.stringify(r));
    assert.strictEqual((await review(c, r.data.token)).status, 200);
    assert.strictEqual((await review(c, tok)).status, 401, '收掉的舊登入不復活');
    assert.deepStrictEqual(c.row(), UNTOUCHED);
  } finally { await c.done(); }
});

test('密碼登入重查到停用：只收密碼登入，嵌入登入等自己下次重查才失效並標記停用', async () => {
  const c = await boundSetup('DZY962');
  try {
    const tok = (await c.pwLogin()).data.token;
    c.clock.add(3 * 60e3);
    const embed = (await c.sso()).data.token;                        // 嵌入登入比密碼登入晚 3 分鐘
    c.off();
    c.clock.add(3 * 60e3);                                           // 密碼登入到期該查，嵌入登入還在 5 分鐘內
    assert.strictEqual((await review(c, tok)).status, 401);
    assert.strictEqual(c.sessions(), 1);
    assert.strictEqual((await review(c, embed)).status, 200);
    assert.deepStrictEqual(c.row(), UNTOUCHED);
    c.clock.add(3 * 60e3);
    assert.strictEqual((await review(c, embed)).status, 401);
    assert.strictEqual(c.sessions(), 0);
    assert.deepStrictEqual(c.row(), { active: 0, disabled_by_sso: 1 });
  } finally { await c.done(); }
});

for (const [mode, label] of [['down', '斷線'], ['unauthorized', '金鑰被拒']]) {
  test(`嵌入＋密碼登入都在線→停用→密碼頁先請求→嵌入頁請求→管理系統${label}時密碼登入：仍被擋（與主線相同）`, async () => {
    const c = await boundSetup('DZY963');
    const err = console.error; console.error = () => {};
    try {
      const embed = (await c.sso()).data.token;
      const tok = (await c.pwLogin()).data.token;
      c.off();
      c.clock.add(6 * 60e3);
      assert.strictEqual((await review(c, tok)).status, 401);
      assert.strictEqual((await review(c, embed)).status, 401);
      if (mode === 'down') c.fp.down = true; else c.fp.garbage = mode;
      const r = await c.pwLogin();
      assert.strictEqual(r.status, 503); assert.strictEqual(r.message, HELD_MSG); assert.ok(!r.data);
      assert.strictEqual(c.sessions(), 0);
      assert.deepStrictEqual(c.row(), { active: 0, disabled_by_sso: 1 });
    } finally { console.error = err; await c.done(); }
  });
}

test('密碼登入狀態重查：5 分鐘內不打管理系統；過期後同時多個請求只查一次', async () => {
  const c = await boundSetup('DZY952');
  try {
    const n = whoCalls(c);
    const tok = (await c.pwLogin()).data.token;
    assert.strictEqual(whoCalls(c), n + 1, '登入查一次');
    for (let i = 0; i < 5; i++) { c.clock.add(50e3); assert.strictEqual((await review(c, tok)).status, 200); }      // 到 4 分 10 秒
    assert.strictEqual(whoCalls(c), n + 1, '5 分鐘內不重查');
    c.clock.add(2 * 60e3);
    const rs = await Promise.all(Array.from({ length: 6 }, () => review(c, tok)));
    assert.deepStrictEqual(rs.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
    assert.strictEqual(whoCalls(c), n + 2, '同時 6 個請求只查一次');
    assert.strictEqual((await review(c, tok)).status, 200);
    assert.strictEqual(whoCalls(c), n + 2);
    // 只是沒有貨單核對權限：密碼登入本來就放行，重查也不踢
    c.fp.person('DZY952', { allowed: false, token_after: 99 });
    c.clock.add(6 * 60e3);
    assert.strictEqual((await review(c, tok)).status, 200);
    assert.strictEqual(whoCalls(c), n + 3);
    assert.deepStrictEqual(c.row(), { active: 1, disabled_by_sso: 0 });
  } finally { await c.done(); }
});

test('部署前就發出去的密碼登入狀態（沒有確認紀錄）：第一個請求就重查', async () => {
  const c = await boundSetup('DZY953');
  try {
    const tok = (await c.pwLogin()).data.token;
    c.app.db.prepare('UPDATE sessions SET verified_at = NULL, tried_at = NULL').run();
    c.off();
    assert.strictEqual((await review(c, tok)).status, 401);
    assert.strictEqual(c.sessions(), 0);
    assert.deepStrictEqual(c.row(), UNTOUCHED);
  } finally { await c.done(); }
});

for (const [mode, label] of [['down', '連不上'], ['html', '回的不是 JSON'], ['unauthorized', '服務金鑰被拒']]) {
  test(`密碼登入狀態重查時管理系統${label} → 從上次確認起 30 分鐘內放行、之後 503，不刪登入、恢復後續用`, async () => {
    const c = await boundSetup('DZY954');
    const err = console.error; console.error = () => {};
    const broken = (v) => { if (mode === 'down') c.fp.down = v; else c.fp.garbage = v ? mode : null; };
    try {
      const tok = (await c.pwLogin()).data.token;
      c.off(); broken(true);
      c.clock.add(6 * 60e3);
      assert.strictEqual((await review(c, tok)).status, 200);
      const tried = sessRow(c, tok).tried_at;
      c.clock.add(10e3);
      assert.strictEqual((await review(c, tok)).status, 200);
      assert.strictEqual(sessRow(c, tok).tried_at, tried, '30 秒內不重試');
      c.clock.add(25 * 60e3);                                       // 距上次確認 31 分
      const r = await review(c, tok);
      assert.strictEqual(r.status, 503); assert.strictEqual(r.message, '暫時連不上管理系統，請稍後再試');
      assert.strictEqual(c.sessions(), 1);
      assert.deepStrictEqual(c.row(), { active: 1, disabled_by_sso: 0 });
      assert.strictEqual((await c.call('POST', '/logout', { token: tok })).status, 200, '登出不受影響');
      assert.strictEqual(c.sessions(), 0);
      // 管理系統掛掉時密碼登入照舊放行（本機備用入口），但這個登入一樣只能沿用 30 分鐘
      const again = (await c.pwLogin()).data.token;
      assert.strictEqual((await review(c, again)).status, 200);
      c.clock.add(31 * 60e3);
      assert.strictEqual((await review(c, again)).status, 503);
      broken(false);
      c.on();
      c.clock.add(31e3);
      assert.strictEqual((await review(c, again)).status, 200);
    } finally { console.error = err; await c.done(); }
  });
}

test('停用後在重查間隔內改密碼，拿到的新登入狀態下一個請求就重查（不能靠改密碼一直延後）', async () => {
  const c = await boundSetup('DZY955');
  try {
    const tok = (await c.pwLogin()).data.token;
    c.off();
    const r = await c.call('POST', '/password', { token: tok, body: { old_password: PASS.SEED_PASS_ACC_X, new_password: 'pw-new-955' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r));
    assert.strictEqual((await review(c, r.data.token)).status, 401);
    assert.strictEqual(c.sessions(), 0);
    assert.deepStrictEqual(c.row(), UNTOUCHED);
  } finally { await c.done(); }
});

// ---------- 停用同步停掉的帳號：管理系統重新啟用後，用本機密碼登入就開回 ----------
const HELD = { active: 0, disabled_by_sso: 1 };
const enableRows = (c) => c.app.db.prepare("SELECT who, before, after FROM audit WHERE action = 'sso_user_enable'").all();
const lockRow = (c) => ({ ...c.app.db.prepare('SELECT fail_count, locked_until FROM users WHERE id = ?').get(c.id) });
const wrongLogin = (c, password) => c.call('POST', '/login', { body: { account: 'acc-x', password: password || 'wrong-pass' } });
const quiet = async (fn) => { const err = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = err; } };
// 管理系統停用、本機帳號已被同步停掉；接著管理系統那邊重新啟用（c.on）
async function heldSetup(sub) {
  const c = await boundSetup(sub);
  c.off();
  assert.strictEqual((await c.sso()).status, 403);
  assert.deepStrictEqual(c.row(), HELD);
  c.on();
  return c;
}
// 被拒而且什麼都沒開
async function refused(c, r, why) {
  assert.strictEqual(r.status, 401, why); assert.strictEqual(r.error, 'AUTH', why); assert.strictEqual(r.message, '帳號或密碼錯誤', why); assert.ok(!r.data, why);
  assert.strictEqual(c.sessions(), 0, why); assert.strictEqual(enableRows(c).length, 0, why);
}

test('停用同步停掉→管理系統重新啟用→本機密碼登入：當場開回並登入、記一筆稽核（不含密碼）、之後照常 5 分鐘重查', async () => {
  const c = await heldSetup('DZY970');
  try {
    assert.strictEqual((await wrongLogin(c)).status, 401);
    const n = rawCalls(c);
    const r = await c.pwLogin();
    assert.strictEqual(r.status, 200, JSON.stringify(r)); assert.strictEqual(r.data.role, 'accountant');
    assert.strictEqual(rawCalls(c), n + 1);
    assert.deepStrictEqual(c.row(), UNTOUCHED);
    assert.deepStrictEqual(lockRow(c), { fail_count: 0, locked_until: null });
    const a = enableRows(c);
    assert.strictEqual(a.length, 1); assert.strictEqual(a[0].who, 'sso');
    assert.deepStrictEqual(JSON.parse(a[0].after), { id: c.id, sub: 'DZY970', active: 1, via: 'password_login', reason: '密碼正確，管理系統回報啟用中' });
    assert.ok(!c.app.db.prepare('SELECT before, after FROM audit').all().some((x) => (String(x.before) + x.after).includes(PASS.SEED_PASS_ACC_X)));
    assert.strictEqual((await review(c, r.data.token)).status, 200);
    assert.strictEqual(rawCalls(c), n + 1, '登入當下查過，5 分鐘內不重查');
    c.off(); c.clock.add(6 * 60e3);
    assert.strictEqual((await review(c, r.data.token)).status, 401, '又停用：下次重查就失效');
  } finally { await c.done(); }
});

test('停用同步停掉：管理系統仍停用、或在職但沒有貨單核對權限（/sso 也不開回）→ 照舊拒絕、計一次失敗', async () => {
  const c = await heldSetup('DZY971');
  try {
    c.off();
    await refused(c, await c.pwLogin(), '仍停用');
    c.fp.person('DZY971', { allowed: false });
    assert.strictEqual((await c.sso()).status, 403);
    await refused(c, await c.pwLogin(), '沒有貨單核對權限');
    assert.deepStrictEqual(c.row(), HELD);
    assert.strictEqual(lockRow(c).fail_count, 2);
  } finally { await c.done(); }
});

test('停用同步停掉：管理系統查不到（斷線／逾時／缺欄位／不是 JSON／編號不符／金鑰被拒／業務錯誤／沒設網址或金鑰）→ 503 請稍後再試、不開回', async () => quiet(async () => {
  const c = await heldSetup('DZY972');
  try {
    const unsure = async (x, why) => {
      const r = await x.call('POST', '/login', { body: { account: 'acc-x', password: PASS.SEED_PASS_ACC_X } });
      assert.strictEqual(r.status, 503, why); assert.strictEqual(r.error, 'UPSTREAM', why); assert.strictEqual(r.message, HELD_MSG, why); assert.ok(!r.data, why);
      assert.deepStrictEqual({ ...x.app.db.prepare("SELECT active, disabled_by_sso FROM users WHERE username = 'acc-x'").get() }, HELD, why);
      assert.strictEqual(enableRows(x).length, 0, why);
    };
    c.fp.down = true; await unsure(c, '斷線'); c.fp.down = false;
    for (const g of ['html', 'shape', 'biz', 'unauthorized', 'no_emp']) { c.fp.garbage = g; await unsure(c, g); }
    c.fp.garbage = null;
    const good = c.fp.idents.DZY972;
    for (const k of ['active', 'allowed', 'name', 'emp_no', 'token_after']) { c.fp.idents.DZY972 = Object.assign({}, good, { [k]: undefined }); await unsure(c, '缺 ' + k); }
    c.fp.idents.DZY972 = Object.assign({}, good, { active: 'true' }); await unsure(c, 'active 不是布林');
    c.fp.idents.DZY972 = Object.assign({}, good, { sub: 'DZY999', emp_no: 'DZY999' }); await unsure(c, '回了別人');
    c.fp.idents.DZY972 = good;
    assert.strictEqual(c.sessions(), 0);
    assert.strictEqual(lockRow(c).fail_count, 0, '密碼是對的，不計失敗');
    // 沒設網址、沒設金鑰、逾時：各起一台
    const slow = http.createServer(() => {});                              // 永遠不回
    await new Promise((r) => slow.listen(0, '127.0.0.1', r));
    try {
      for (const [why, cfg] of [['沒設網址', { DZY_PURCHASE_SVC_KEY: SVC }], ['沒設金鑰', { DZY_PLATFORM_URL: c.fp.url }], ['逾時', { DZY_PLATFORM_URL: `http://127.0.0.1:${slow.address().port}/api`, DZY_PURCHASE_SVC_KEY: SVC, DZY_TIMEOUT_MS: 100 }]]) {
        const x = await startApp({ cfg });
        try {
          x.app.db.prepare("UPDATE users SET active = 0, disabled_by_sso = 1, dzy_sub = 'DZY972' WHERE username = 'acc-x'").run();
          await unsure(x, why);
        } finally { await x.close(); }
      }
    } finally { slow.closeAllConnections(); await new Promise((r) => slow.close(r)); }
    assert.strictEqual((await c.pwLogin()).status, 200, '管理系統恢復正常後可登入');
  } finally { await c.done(); }
}));

test('手動停用、帳號頁存過檔、改綁過編號的帳號：管理系統回啟用中，本機密碼也不開回、不問管理系統', async () => {
  const cases = {
    手動停用: async (c) => { await c.sso(); c.app.db.prepare("DELETE FROM audit WHERE action = 'sso_user_enable'").run(); await c.put({ active: 0 }); },
    帳號頁存過檔: async (c) => { await c.put({ active: 0 }); },
    改綁過編號: async (c) => { c.fp.person('DZY974'); await c.put({ dzy_sub: 'DZY974' }); },
    解除綁定: async (c) => { await c.put({ dzy_sub: '' }); },
  };
  for (const [why, act] of Object.entries(cases)) {
    const c = await heldSetup('DZY973');
    try {
      await act(c);
      const n = rawCalls(c);
      await refused(c, await c.pwLogin(), why);
      assert.strictEqual(rawCalls(c), n, why);
      assert.deepStrictEqual(c.row(), { active: 0, disabled_by_sso: 0 }, why);
    } finally { await c.done(); }
  }
});

test('停用帳號密碼錯：不問管理系統；手動停用與同步停用的回應、計次、鎖定逐次相同；鎖定中密碼對也不查不開', async () => {
  const seen = {};
  for (const how of ['同步停用', '手動停用']) {
    const c = await heldSetup('DZY975');
    try {
      if (how === '手動停用') await c.put({ active: 0 });
      const n = rawCalls(c), out = [];
      for (let i = 0; i < 7; i++) { const r = await wrongLogin(c); out.push([r.status, r.error, r.message, lockRow(c)]); }
      const locked = await c.pwLogin();
      out.push([locked.status, locked.error, locked.message]);
      assert.strictEqual(rawCalls(c), n, how);
      assert.strictEqual(c.row().active, 0, how); assert.strictEqual(enableRows(c).length, 0, how);
      assert.deepStrictEqual(out.map((x) => x[1]), ['AUTH', 'AUTH', 'AUTH', 'AUTH', 'AUTH', 'LOCKED', 'LOCKED', 'LOCKED'], how);
      seen[how] = out;
      c.clock.add(16 * 60e3);
      assert.strictEqual((await c.pwLogin()).status, how === '同步停用' ? 200 : 401, how);
    } finally { await c.done(); }
  }
  assert.deepStrictEqual(seen['同步停用'], seen['手動停用']);
});

test('停用帳號沒設過密碼（從管理系統自動建的）：任何字串都登不進、不問管理系統', async () => {
  const c = await heldSetup('DZY976');
  try {
    c.app.db.prepare("UPDATE users SET pass_hash = '!sso' WHERE id = ?").run(c.id);
    const n = rawCalls(c);
    for (const pw of ['!sso', 'dummy-not-a-real-password']) await refused(c, await wrongLogin(c, pw), pw);
    assert.strictEqual(rawCalls(c), n);
    assert.deepStrictEqual(c.row(), HELD);
  } finally { await c.done(); }
});

test('會計密碼登入截止後：停用同步停掉的會計不開回、不問管理系統；管理員不受截止日影響、照樣開回', async () => {
  const c = await heldSetup('DZY977');
  try {
    c.cfg.ACCT_LOGIN_UNTIL = c.clock.now().getTime() - 1;
    const n = rawCalls(c);
    await refused(c, await c.pwLogin(), '會計');
    assert.strictEqual(rawCalls(c), n);
    assert.deepStrictEqual(c.row(), HELD);
    c.app.db.prepare("UPDATE users SET role = 'admin', brand_id = NULL WHERE id = ?").run(c.id);
    const r = await c.pwLogin();
    assert.strictEqual(r.status, 200); assert.strictEqual(r.data.role, 'admin');
    assert.deepStrictEqual(c.row(), UNTOUCHED);
  } finally { await c.done(); }
});

test('等管理系統回覆期間狀態變了：手動停用／改綁／重設密碼／被鎖／過了截止日 → 都不登入、不開回、不留稽核', async () => {
  const cases = {
    手動停用: [(c) => c.app.db.prepare('UPDATE users SET disabled_by_sso = 0 WHERE id = ?').run(c.id), 401],
    改綁編號: [(c) => c.app.db.prepare("UPDATE users SET dzy_sub = 'DZY979' WHERE id = ?").run(c.id), 401],
    重設密碼: [(c) => c.app.db.prepare("UPDATE users SET pass_hash = 'scrypt$00$00' WHERE id = ?").run(c.id), 401],
    被鎖定: [(c) => c.app.db.prepare('UPDATE users SET locked_until = ? WHERE id = ?').run(new Date(c.clock.now().getTime() + 60e3).toISOString(), c.id), 403],
    過了會計截止日: [(c) => { c.cfg.ACCT_LOGIN_UNTIL = c.clock.now().getTime() - 1; }, 403],
  };
  for (const [why, [act, status]] of Object.entries(cases)) {
    const c = await heldSetup('DZY978');
    try {
      c.fp.onWho = () => act(c);
      const r = await c.pwLogin();
      assert.strictEqual(r.status, status, why); assert.ok(!r.data, why);
      assert.strictEqual(c.row().active, 0, why);
      assert.strictEqual(c.sessions(), 0, why); assert.strictEqual(enableRows(c).length, 0, why);
    } finally { await c.done(); }
  }
});

// A＝acc-x（同步停用、管理系統已重新啟用）；B＝acc-m（密碼與 A 相同、本機啟用、管理系統已停用但還沒同步到本機）。during 在等管理系統回覆 A 的期間執行
async function renameSetup(during) {
  const c = await heldSetup('DZY981');
  const b = await c.uid('acc-m');
  c.app.db.prepare("UPDATE users SET dzy_sub = 'DZY982', pass_hash = (SELECT pass_hash FROM users WHERE id = ?) WHERE id = ?").run(c.id, b);
  c.fp.idents.DZY982 = { sub: 'DZY982', active: false };
  const rename = async (id, username) => assert.strictEqual((await c.call('PUT', '/admin/users/' + id, { token: c.admin, body: { username } })).status, 200);
  const rowB = () => ({ ...c.app.db.prepare('SELECT active, disabled_by_sso, fail_count, locked_until, dzy_sub FROM users WHERE id = ?').get(b) });
  const sessionsB = () => c.app.db.prepare('SELECT COUNT(*) n FROM sessions WHERE who = ?').get('user:' + b).n;
  const beforeB = rowB();
  let ran = 0;
  c.fp.onWho = async () => { ran++; await during({ c, b, rename }); };
  try {
    const r = await c.pwLogin();
    assert.strictEqual(ran, 1);
    assert.strictEqual(sessionsB(), 0, 'B 不能被登入'); assert.deepStrictEqual(rowB(), beforeB);
    return { c, r };
  } catch (e) { await c.done(); throw e; }                      // 沒關掉伺服器，測試程序會一直不結束
}

test('等管理系統回覆期間 A 改名、B 接手 A 的舊名稱（兩人密碼相同）→ 401，A 沒開回、B 沒被登入', async () => {
  const { c, r } = await renameSetup(async ({ c, b, rename }) => { await rename(c.id, 'acc-old'); await rename(b, 'acc-x'); });
  try {
    await refused(c, r, '名稱換人');
    assert.deepStrictEqual(c.row(), HELD);
  } finally { await c.done(); }
});

test('等管理系統回覆期間 A 被鎖定、改名，B 接手舊名稱 → 401，A 沒開回、鎖定還在', async () => {
  const { c, r } = await renameSetup(async ({ c, b, rename }) => {
    for (let i = 0; i < 5; i++) await wrongLogin(c);
    await rename(c.id, 'acc-old'); await rename(b, 'acc-x');
  });
  try {
    await refused(c, r, '鎖定＋名稱換人');
    assert.deepStrictEqual(c.row(), HELD);
    assert.ok(lockRow(c).locked_until);
  } finally { await c.done(); }
});

test('等管理系統回覆期間只有 A 改名、沒人接手舊名稱 → 401、不開回；用新名稱再登入就開回', async () => {
  const { c, r } = await renameSetup(({ c, rename }) => rename(c.id, 'acc-old'));
  try {
    await refused(c, r, '只改名');
    assert.deepStrictEqual(c.row(), HELD);
    c.fp.onWho = null;
    assert.strictEqual((await c.call('POST', '/login', { body: { account: 'acc-old', password: PASS.SEED_PASS_ACC_X } })).status, 200);
    assert.deepStrictEqual(c.row(), UNTOUCHED);
  } finally { await c.done(); }
});

test('對照：有密碼相同的 B、但查詢期間沒人改名 → A 照常開回登入', async () => {
  const { c, r } = await renameSetup(async () => {});
  try {
    assert.strictEqual(r.status, 200, JSON.stringify(r));
    assert.deepStrictEqual(c.row(), UNTOUCHED);
    assert.strictEqual(c.sessions(), 1); assert.strictEqual(enableRows(c).length, 1);
  } finally { await c.done(); }
});

test('停用同步停掉的帳號同時送兩次登入：都成功、只開回一次', async () => {
  const c = await heldSetup('DZY980');
  try {
    const rs = await Promise.all([c.pwLogin(), c.pwLogin()]);
    assert.deepStrictEqual(rs.map((r) => r.status), [200, 200]);
    assert.strictEqual(enableRows(c).length, 1);
    assert.deepStrictEqual(c.row(), UNTOUCHED);
  } finally { await c.done(); }
});

test('沒綁同仁編號的密碼登入狀態、門市登入：過多久都不問管理系統，管理系統掛掉也照常', async () => {
  const c = await boundSetup('DZY956');
  try {
    const accM = await c.login('acc-m', PASS.SEED_PASS_ACC_M), adm = await c.login('admin', PASS.SEED_PASS_ADMIN), store = await c.login('X01', PASS.SEED_PASS_X01);
    const n = rawCalls(c);
    for (const down of [false, true]) {
      c.fp.down = down;
      c.clock.add(86400e3);
      assert.strictEqual((await review(c, accM)).status, 200);
      assert.strictEqual((await review(c, adm)).status, 200);
      assert.strictEqual((await c.call('GET', '/slips?mine=1', { token: store })).status, 200);
    }
    assert.strictEqual(rawCalls(c), n);
    assert.strictEqual(c.app.db.prepare('SELECT COUNT(*) n FROM sessions WHERE verified_at IS NOT NULL OR tried_at IS NOT NULL').get().n, 0);
  } finally { c.fp.down = false; await c.done(); }
});

test('遷移 v14：沒有 disabled_by_sso 欄位的既有資料庫升級、重開不重跑；原本停用的帳號不會被當成管理系統停的', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v14mig-'));
  const raw = new DatabaseSync(path.join(dir, 'purchase.db'));
  MIGRATIONS.slice(0, 13).forEach((m, i) => { raw.exec('BEGIN'); if (typeof m === 'function') m(raw); else raw.exec(m); raw.exec(`PRAGMA user_version = ${i + 1}`); raw.exec('COMMIT'); });
  raw.exec("INSERT INTO users (username, role, name, pass_hash, active, dzy_sub) VALUES ('old-on','admin','甲','h',1,'DZY931'), ('old-off','admin','乙','h',0,'DZY932')");
  assert.ok(!raw.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'disabled_by_sso'));
  raw.close();
  for (let i = 0; i < 3; i++) {
    const db = openDb(dir);
    assert.strictEqual(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.deepStrictEqual(db.prepare('SELECT username, active, disabled_by_sso FROM users ORDER BY id').all().map((r) => Object.values(r)), [['old-on', 1, 0], ['old-off', 0, 0]]);
    db.close();
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
