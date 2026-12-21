'use strict';
// 維運工具 delete-review-before：只刪「某店、早於某日（台灣 00:00）、待核對」的貨單。全部虛構資料、暫存資料夾
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { openDb } = require('../server/db');
const { run, parseArgs } = require('../server/tools/delete-review-before');

const TOOL = path.join(__dirname, '..', 'server', 'tools', 'delete-review-before.js');
// 台灣 2026-12-01 00:00 ＝ UTC 2026-11-30T16:00:00.000Z
const BEFORE_OK = ['2026-11-30T15:59:59.999Z', '2026-11-10T03:00:00.000Z', '2026-10-05T01:00:00.000Z'];
const AT_BOUNDARY = '2026-11-30T16:00:00.000Z';
const AFTER = ['2026-11-30T16:00:00.001Z', '2026-12-02T02:00:00.000Z'];

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'del-review-'));
  const db = openDb(dir);
  db.prepare("INSERT OR IGNORE INTO brands (id, name) VALUES ('M','範例品牌')").run();
  db.prepare("INSERT INTO stores (brand_id, code, name, pass_hash) VALUES ('M','TSTA','測試店甲','x')").run();
  db.prepare("INSERT INTO stores (brand_id, code, name, pass_hash) VALUES ('M','TSTB','測試店乙','x')").run();
  const sid = (c) => db.prepare('SELECT id FROM stores WHERE code = ?').get(c).id;
  let seq = 0;
  const add = (code, status, uploadedAt, o = {}) => {
    const id = `T${String(++seq).padStart(4, '0')}`;
    db.prepare('INSERT INTO slips (id, client_id, store_id, brand_id, status, doc_date, total, uploaded_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, 'c-' + id, sid(code), 'M', status, o.doc_date || '2026-11-10', o.total === undefined ? 100 : o.total, uploadedAt);
    const rel = `data/photos/202611/${id}_1.jpg`;
    fs.mkdirSync(path.join(dir, 'photos', '202611'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'photos', '202611', `${id}_1.jpg`), 'fake-photo-' + id);
    db.prepare('INSERT INTO slip_photos (slip_id, seq, path, sha256) VALUES (?,?,?,?)').run(id, 1, rel, 'h');
    db.prepare("INSERT INTO slip_lines (slip_id, seq, raw_name, qty, unit_price, amount) VALUES (?,?,?,?,?,?)").run(id, 1, '範例品', 1, 100, 100);
    return id;
  };
  const count = (t, where = '1=1') => db.prepare(`SELECT COUNT(*) c FROM ${t} WHERE ${where}`).get().c;
  return { dir, db, add, count, cfg: { DATA_DIR: dir }, close: () => { try { db.close(); } catch (e) { /* */ } fs.rmSync(dir, { recursive: true, force: true }); } };
}

// 一組混合資料：回傳預期會被刪的 id 與不該動的 id
function fixture(t) {
  const del = BEFORE_OK.map((u) => t.add('TSTA', 'review', u));
  const keep = {
    boundary: t.add('TSTA', 'review', AT_BOUNDARY),               // 剛好等於界線：不刪（嚴格小於）
    after: AFTER.map((u) => t.add('TSTA', 'review', u)),
    confirmed: t.add('TSTA', 'confirmed', '2026-11-05T01:00:00.000Z'),
    recognizing: t.add('TSTA', 'recognizing', '2026-11-05T01:00:00.000Z'),
    queued: t.add('TSTA', 'queued', '2026-11-05T01:00:00.000Z'),
    failed: t.add('TSTA', 'failed', '2026-11-05T01:00:00.000Z'),
    returned: t.add('TSTA', 'returned', '2026-11-05T01:00:00.000Z'),
    otherStore: t.add('TSTB', 'review', '2026-11-05T01:00:00.000Z'),
  };
  return { del, keep, keepIds: [keep.boundary, ...keep.after, keep.confirmed, keep.recognizing, keep.queued, keep.failed, keep.returned, keep.otherStore] };
}
const ARGS = ['--store', 'TSTA', '--before', '2026-12-01'];
const quiet = () => { const lines = []; return { lines, log: (s) => lines.push(s) }; };
const snapshot = (t) => JSON.stringify(['slips', 'slip_lines', 'slip_photos', 'audit', 'price_feed'].map((n) => t.db.prepare(`SELECT * FROM ${n} ORDER BY 1, 2`).all()));
const listFiles = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).sort() : []);

test('參數：--before 格式、--execute 一定要 --expect、不認得的參數', () => {
  assert.throws(() => parseArgs(['--store', 'A', '--before', '2026/12/01']), /YYYY-MM-DD/);
  assert.throws(() => parseArgs(['--store', 'A', '--before', '2026-02-31']), /有效日期/);
  assert.throws(() => parseArgs(['--store', 'A', '--before', '2026-12-01', '--execute']), /--expect/);
  assert.throws(() => parseArgs(['--store', 'A', '--before', '2026-12-01', '--apply']), /不認得/);
  assert.throws(() => parseArgs(['--before', '2026-12-01']), /--store/);
  assert.strictEqual(parseArgs(['--store', 'A', '--before', '2026-12-01']).boundaryIso, '2026-11-30T16:00:00.000Z');
});

test('dry-run 輸出內容與零副作用', () => {
  const t = setup();
  try {
    const f = fixture(t);
    const before = snapshot(t); const photos = listFiles(path.join(t.dir, 'photos'));
    const o = quiet();
    const r = run(ARGS, t.cfg, o.log);
    const text = o.lines.join('\n');
    assert.strictEqual(r.executed, false);
    assert.strictEqual(r.count, 3);
    assert.deepStrictEqual([...r.ids].sort(), [...f.del].sort());
    assert.match(text, /UTC 2026-11-30T16:00:00\.000Z/);
    assert.match(text, /選中 3 張/);
    assert.match(text, /2026-10（上傳月，台灣時間）：1 張/);
    assert.match(text, /2026-11（上傳月，台灣時間）：2 張/);
    assert.match(text, /前 5 個單號/);
    assert.match(text, /照片：3 筆記錄，檔案存在 3 個/);
    assert.match(text, /slips 3、slip_lines 3、slip_photos 3/);
    assert.match(text, /非待核對的單 5 張、2026-12-01 之後的待核對單 3 張/);
    assert.strictEqual(snapshot(t), before);
    assert.deepStrictEqual(listFiles(path.join(t.dir, 'photos')), photos);
    assert.ok(!fs.existsSync(path.join(t.dir, 'backups')));
    assert.ok(!fs.existsSync(path.join(t.dir, 'deleted-photos')));
  } finally { t.close(); }
});

test('execute：只刪對的單；備份存在且是完整舊資料；照片搬走；其他完全不變；audit 有批次記錄', () => {
  const t = setup();
  try {
    const f = fixture(t);
    const keepSlips = JSON.stringify(t.db.prepare(`SELECT * FROM slips WHERE id IN (${f.keepIds.map(() => '?').join(',')}) ORDER BY id`).all(...f.keepIds));
    const keepLines = t.count('slip_lines', `slip_id IN (${f.keepIds.map((x) => `'${x}'`).join(',')})`);
    const keepPhotoRows = t.count('slip_photos', `slip_id IN (${f.keepIds.map((x) => `'${x}'`).join(',')})`);
    const o = quiet();
    const r = run([...ARGS, '--expect', '3', '--execute'], t.cfg, o.log);
    assert.strictEqual(r.executed, true);
    assert.deepStrictEqual(r.stats, { slips: 3, lines: 3, photos: 3 });
    // 該刪的沒了
    for (const id of f.del) {
      assert.strictEqual(t.count('slips', `id = '${id}'`), 0);
      assert.strictEqual(t.count('slip_lines', `slip_id = '${id}'`), 0);
      assert.strictEqual(t.count('slip_photos', `slip_id = '${id}'`), 0);
      assert.ok(!fs.existsSync(path.join(t.dir, 'photos', '202611', `${id}_1.jpg`)));
      assert.ok(fs.existsSync(path.join(r.trash, id, `${id}_1.jpg`)), '照片應搬到 deleted-photos');
    }
    // 不該動的完全不變（資料列、明細、照片記錄、照片檔）
    assert.strictEqual(JSON.stringify(t.db.prepare(`SELECT * FROM slips WHERE id IN (${f.keepIds.map(() => '?').join(',')}) ORDER BY id`).all(...f.keepIds)), keepSlips);
    assert.strictEqual(t.count('slips'), f.keepIds.length);
    assert.strictEqual(t.count('slip_lines', `slip_id IN (${f.keepIds.map((x) => `'${x}'`).join(',')})`), keepLines);
    assert.strictEqual(t.count('slip_photos', `slip_id IN (${f.keepIds.map((x) => `'${x}'`).join(',')})`), keepPhotoRows);
    for (const id of f.keepIds) assert.ok(fs.existsSync(path.join(t.dir, 'photos', '202611', `${id}_1.jpg`)), `${id} 的照片不該被搬`);
    // 主檔不動
    assert.strictEqual(t.count('stores'), 2);
    // 備份：檔名含店與日期，內容是刪除前的完整資料
    assert.ok(fs.existsSync(r.backup));
    assert.match(path.basename(r.backup), /^before-delete-review-TSTA-2026-12-01-\d{8}T\d{6}\.db$/);
    const { DatabaseSync } = require('node:sqlite');
    const b = new DatabaseSync(r.backup, { readOnly: true });
    assert.strictEqual(b.prepare('SELECT COUNT(*) c FROM slips').get().c, f.del.length + f.keepIds.length);
    assert.strictEqual(b.prepare('SELECT COUNT(*) c FROM slip_lines').get().c, f.del.length + f.keepIds.length);
    b.close();
    // audit：批次記錄含單號清單
    const a = t.db.prepare("SELECT * FROM audit WHERE action = 'delete_review_batch'").all();
    assert.strictEqual(a.length, 1);
    assert.deepStrictEqual(JSON.parse(a[0].before).slip_ids.sort(), [...f.del].sort());
    assert.match(o.lines.join('\n'), /復原方法/);
    // 再跑一次預覽＝0 張
    assert.strictEqual(run(ARGS, t.cfg, () => {}).count, 0);
  } finally { t.close(); }
});

test('execute：--expect 不符就中止，什麼都不動（連備份都不建）', () => {
  const t = setup();
  try {
    fixture(t);
    const before = snapshot(t); const photos = listFiles(path.join(t.dir, 'photos'));
    assert.throws(() => run([...ARGS, '--expect', '4', '--execute'], t.cfg, () => {}), /不符/);
    assert.strictEqual(snapshot(t), before);
    assert.deepStrictEqual(listFiles(path.join(t.dir, 'photos')), photos);
    assert.ok(!fs.existsSync(path.join(t.dir, 'backups')));
    assert.ok(!fs.existsSync(path.join(t.dir, 'deleted-photos')));
  } finally { t.close(); }
});

test('其他門市、已入帳、辨識中等：即使界線前也不刪（選 TSTB 只刪 TSTB 的待核對）', () => {
  const t = setup();
  try {
    const f = fixture(t);
    const r = run(['--store', 'TSTB', '--before', '2026-12-01', '--expect', '1', '--execute'], t.cfg, () => {});
    assert.deepStrictEqual(r.ids, [f.keep.otherStore]);
    assert.strictEqual(t.count('slips', "store_id = (SELECT id FROM stores WHERE code='TSTA')"), f.del.length + 1 + f.keep.after.length + 5);
  } finally { t.close(); }
});

test('入帳歷史：曾入帳又取消的待核對單 → 預設拒絕；--allow-feed-history 才放行且 price_feed 原樣保留', () => {
  const t = setup();
  try {
    const f = fixture(t);
    const id = f.del[0];
    const ins = t.db.prepare("INSERT INTO price_feed (store_id, slip_id, kind, at, payload) VALUES ((SELECT id FROM stores WHERE code='TSTA'),?,?,?,'{}')");
    ins.run(id, 'confirm', '2026-11-11T01:00:00.000Z'); ins.run(id, 'unconfirm', '2026-11-12T01:00:00.000Z');
    const before = snapshot(t);
    const o = quiet();
    const p = run(ARGS, t.cfg, o.log);
    assert.ok(p.problems.length >= 1);
    assert.match(o.lines.join('\n'), /曾入帳又取消入帳的單 1 張/);
    assert.throws(() => run([...ARGS, '--expect', '3', '--execute'], t.cfg, () => {}), /未處理的問題/);
    assert.strictEqual(snapshot(t), before);
    const r = run([...ARGS, '--expect', '3', '--execute', '--allow-feed-history'], t.cfg, () => {});
    assert.strictEqual(r.stats.slips, 3);
    assert.strictEqual(t.count('price_feed'), 2);
  } finally { t.close(); }
});

test('資料矛盾：待核對卻有 price_alerts、或 feed 最後事件是入帳 → 即使有 --allow-feed-history 也拒絕', () => {
  for (const kind of ['alert', 'feed']) {
    const t = setup();
    try {
      const f = fixture(t);
      const id = f.del[1];
      if (kind === 'alert') {
        const lid = t.db.prepare('SELECT id FROM slip_lines WHERE slip_id = ?').get(id).id;
        t.db.prepare("INSERT INTO price_alerts (line_id, store_id, direction) VALUES (?,1,'up')").run(lid);
      } else {
        t.db.prepare("INSERT INTO price_feed (store_id, slip_id, kind, at, payload) VALUES (1,?,'confirm','2026-11-11T01:00:00.000Z','{}')").run(id);
      }
      const before = snapshot(t);
      assert.throws(() => run([...ARGS, '--expect', '3', '--execute', '--allow-feed-history'], t.cfg, () => {}), /未處理的問題/);
      assert.strictEqual(snapshot(t), before);
    } finally { t.close(); }
  }
});

test('交易內單號清單被改動（模擬預覽後有人核對了一張）→ 整個回滾', () => {
  const t = setup();
  try {
    const f = fixture(t);
    // 在工具讀完預覽、開始刪之前改狀態：用 log 回呼在「已備份資料庫」那行當下偷改
    const log = (s) => { if (String(s).includes('已備份資料庫')) { const d2 = openDb(t.dir); d2.prepare("UPDATE slips SET status='confirmed' WHERE id = ?").run(f.del[0]); d2.close(); } };
    assert.throws(() => run([...ARGS, '--expect', '3', '--execute'], t.cfg, log), /有變動/);
    assert.strictEqual(t.count('slips'), f.del.length + f.keepIds.length);
    assert.strictEqual(t.count('slip_lines'), f.del.length + f.keepIds.length);
    assert.strictEqual(t.count('audit', "action = 'delete_review_batch'"), 0);
    for (const id of f.del) assert.ok(fs.existsSync(path.join(t.dir, 'photos', '202611', `${id}_1.jpg`)));
  } finally { t.close(); }
});

test('uploaded_at 格式不是 UTC ISO → 中止', () => {
  const t = setup();
  try {
    fixture(t);
    t.add('TSTA', 'review', '2026-11-05 10:00:00');
    assert.throws(() => run(ARGS, t.cfg, () => {}), /不是 UTC ISO 格式/);
  } finally { t.close(); }
});

test('命令列：DATA_DIR 指向暫存資料夾，dry-run 與 execute 都能跑；缺參數離開碼 1', () => {
  const t = setup();
  try {
    const f = fixture(t);
    t.db.close();
    const env = Object.assign({}, process.env, { DATA_DIR: t.dir, PURCHASE_NO_DOTENV: '1' });
    const a = spawnSync(process.execPath, [TOOL, ...ARGS], { env, encoding: 'utf8' });
    assert.strictEqual(a.status, 0, a.stderr);
    assert.match(a.stdout, /選中 3 張/);
    const b = spawnSync(process.execPath, [TOOL, ...ARGS, '--expect', '3', '--execute'], { env, encoding: 'utf8' });
    assert.strictEqual(b.status, 0, b.stderr);
    assert.match(b.stdout, /已刪除：slips 3/);
    const c = spawnSync(process.execPath, [TOOL, '--store', 'TSTA'], { env, encoding: 'utf8' });
    assert.strictEqual(c.status, 1);
    assert.match(c.stderr, /--before/);
    const d = openDb(t.dir); assert.strictEqual(d.prepare('SELECT COUNT(*) c FROM slips').get().c, f.keepIds.length); d.close();
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});
