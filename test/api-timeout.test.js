'use strict';
/* web/js/api.js 的逾時要涵蓋「讀完回應內容」，不只 fetch 到標頭（2026-12-21 審查 BLOCKER 3）。
   在 vm 裡載入 api.js，假的 fetch／AbortController，不連網。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '../web/js/api.js'), 'utf8');

function load(fetchImpl, timeout) {
  const store = {};
  const ctx = {
    console, setTimeout, clearTimeout, Promise, Error, JSON, Intl, Date, URLSearchParams, AbortController,
    FormData: class FormData {},
    location: { search: '' }, window: {},
    localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; }, removeItem: (k) => { delete store[k]; } },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    CFG: { API_BASE: 'http://x/api', TIMEOUT: timeout, UNCONFIGURED: false },
    fetch: fetchImpl,
  };
  ctx.window.parent = ctx.window;
  vm.createContext(ctx);
  vm.runInContext(SRC + '\n;this.API = API;', ctx);
  return ctx.API;
}
const okRes = (body) => ({ ok: true, status: 200, json: async () => body, blob: async () => 'BLOB' });

test('正常回應：照舊解出 data', async () => {
  const API = load(async () => okRes({ ok: true, data: { a: 1 } }), 500);
  assert.deepStrictEqual(await API.call('/x'), { a: 1 });
});

test('伺服器回了標頭但內容永遠不來（json 遵守 abort）→ 逾時丟錯，不掛住', async () => {
  const API = load((url, o) => Promise.resolve({
    ok: true, status: 200,
    json: () => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted')))),
  }), 80);
  const t0 = Date.now();
  await assert.rejects(API.call('/x'), (e) => e.code === 'NETWORK' && /逾時/.test(e.message));
  assert.ok(Date.now() - t0 < 1500);
});

test('內容永遠不來而且不理會 abort（json 是永不結束的 promise）→ 照樣逾時丟錯', async () => {
  const API = load(async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) }), 80);
  await assert.rejects(API.call('/x'), (e) => e.code === 'NETWORK' && /逾時/.test(e.message));
});

test('連標頭都沒回 → 逾時丟錯（舊行為不變）', async () => {
  const API = load((url, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted')))), 80);
  await assert.rejects(API.call('/x'), (e) => e.code === 'NETWORK');
});

test('raw（下載）：讀 blob 卡住也要逾時；正常時回 blob', async () => {
  const API1 = load(async () => ({ ok: true, status: 200, blob: () => new Promise(() => {}) }), 80);
  await assert.rejects(API1.call('/x', { raw: true }), (e) => e.code === 'NETWORK' && /逾時/.test(e.message));
  const API2 = load(async () => okRes(null), 500);
  assert.strictEqual(await API2.call('/x', { raw: true }), 'BLOB');
});

test('opts.timeout 可單次放寬（照片上傳用 120000）：比 CFG.TIMEOUT 慢的回應不被提早中斷', async () => {
  const API = load(async () => { await new Promise((r) => setTimeout(r, 150)); return okRes({ ok: true, data: 'late' }); }, 50);
  assert.strictEqual(await API.call('/x', { timeout: 2000 }), 'late');
  await assert.rejects(API.call('/x'), (e) => e.code === 'NETWORK');
});

test('非 JSON 內容照舊視為伺服器錯誤（不是逾時）', async () => {
  const API = load(async () => ({ ok: false, status: 502, json: async () => { throw new Error('bad json'); } }), 500);
  await assert.rejects(API.call('/x'), (e) => e.code === 'INTERNAL' && e.status === 502);
});

test('錯誤回應 {ok:false,error} 照舊帶 code 與 message', async () => {
  const API = load(async () => ({ ok: false, status: 400, json: async () => ({ ok: false, error: 'BAD', message: '壞了' }) }), 500);
  await assert.rejects(API.call('/x'), (e) => e.code === 'BAD' && e.message === '壞了' && e.status === 400);
});

test('逾時後 timer 已清：正常結束不留逾時計時器', async () => {
  const API = load(async () => okRes({ ok: true, data: 1 }), 100000);
  await API.call('/x');   // 若計時器沒清，node:test 結束時會因為 handle 還在而卡住
});
