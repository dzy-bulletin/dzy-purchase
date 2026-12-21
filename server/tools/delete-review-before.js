#!/usr/bin/env node
'use strict';
// 一次性維運工具：刪除「某門市、上傳時間早於某日（台灣時間 00:00）、狀態為待核對(review)」的貨單。
// 只刪這三個條件同時成立的單；已入帳、辨識中、失敗、退回……任何非待核對的單都不會動。
//
// 用法（在 Mac mini 終端機執行；DATA_DIR 從環境變數或 .env 讀，跟貨單伺服器同一份設定）：
//   node server/tools/delete-review-before.js --store MDGF --before 2026-12-01              只預覽（預設），不改任何東西
//   node server/tools/delete-review-before.js --store MDGF --before 2026-12-01 --expect 138 --execute
//   --before 是「台灣時間該日 00:00 之前上傳」。uploaded_at 在資料庫裡存 UTC ISO（例 2026-11-30T16:00:00.000Z），
//   工具會把台灣 00:00 換算成 UTC 界線（2026-12-01 → 2026-11-30T16:00:00.000Z）並在預覽印出。
//   --expect N：張數必須剛好等於 N 才會動，不符就中止（保險）。
//   --allow-feed-history：見下方「入帳歷史」。
//
// 預覽會印：界線、張數、按月張數與金額、前後各 5 個單號、照片檔數與大小、各表會刪的筆數、不受影響的單數。
//
// 執行（--execute）的順序：
//   1. 重新選單，張數 ≠ --expect 就中止，不動任何東西
//   2. 把整個資料庫備份（VACUUM INTO，可直接拿來還原）到 DATA_DIR/backups/before-delete-review-<店>-<日期>-<時間>.db
//   3. 單一交易（BEGIN IMMEDIATE，busy_timeout 5 秒，只刪 slip_lines、slip_photos、slips，很快）；交易內再核對一次單號清單，
//      有任何一張在這之間被別人改過狀態（例如剛好被核對）就整個回滾
//      audit 不刪；另寫一筆 delete_review_batch（含單號清單）
//   4. 交易成功後，照片檔「搬」（不是刪）到 DATA_DIR/deleted-photos/review-<店>-<日期>-<時間>/<單號>/
//
// 不動：vendors、items、item_aliases、audit、price_feed（入帳事件是歷史，不刪）、pnl_*、jobs_log。
//   - jobs_log 是排程記錄，不是跟單綁在一起的佇列；辨識佇列就是 slips.status，單刪了佇列自然沒有
//   - 廠商／品項只在「入帳」時才自動建立，待核對的單從沒產生過主檔
//
// 入帳歷史（價格同步、損益）：待核對的單通常沒入過帳，不會有 price_feed／price_alerts，損益也只算已入帳單，所以刪了不影響損益。
//   但「取消入帳」會把單退回待核對，這種單有 price_feed 的 confirm＋unconfirm 成對事件（營運系統已退回價格、損益已重算）。
//   工具會把這類單列出來：
//     - 最後一個事件是 confirm、或單上還掛著 price_alerts（資料矛盾）→ 一律拒絕執行
//     - 只是 confirm→unconfirm 成對歷史 → 預設拒絕，要人看過後加 --allow-feed-history 才放行（事件原樣保留）
//
// 復原（刪錯時）：
//   1. 停貨單伺服器（大腦用部署流程的重啟，不要手 kill）
//   2. 把備份檔複製成 DATA_DIR/purchase.db（同時刪掉殘留的 purchase.db-wal、purchase.db-shm），權限同原檔
//   3. 把 DATA_DIR/deleted-photos/review-<店>-<日期>-<時間>/<單號>/ 底下的檔案搬回原路徑
//      （原路徑＝備份庫 slip_photos.path 去掉開頭 data/ 後接 DATA_DIR，例 DATA_DIR/photos/202611/<單號>_1.jpg）
//   4. 啟動伺服器。注意：備份之後才新增或改動的貨單／入帳也會一起回到備份當時的樣子，還原後要重新確認
//   5. 若還原時間點之後營運系統已讀過 price_feed，依 DEPLOY.md 的還原手冊重產 feed_epoch
const fs = require('fs');
const path = require('path');

const TAIPEI_MS = 8 * 3600e3;
const FLAGS = new Set(['--store', '--before', '--expect', '--execute', '--allow-feed-history']);

function parseArgs(argv) {
  const o = { execute: false, allowFeedHistory: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!FLAGS.has(a)) throw new Error(`不認得的參數：${a}`);
    if (a === '--execute') o.execute = true;
    else if (a === '--allow-feed-history') o.allowFeedHistory = true;
    else {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} 後面要接值`);
      if (a === '--store') o.store = v; else if (a === '--before') o.before = v; else o.expect = v;
    }
  }
  if (!o.store) throw new Error('缺 --store <門市代號>');
  if (!o.before || !/^\d{4}-\d{2}-\d{2}$/.test(o.before)) throw new Error('--before 要是 YYYY-MM-DD');
  const ms = Date.parse(o.before + 'T00:00:00+08:00');
  if (!Number.isFinite(ms) || new Date(ms + TAIPEI_MS).toISOString().slice(0, 10) !== o.before) throw new Error(`--before 不是有效日期：${o.before}`);
  o.boundaryIso = new Date(ms).toISOString();
  if (o.expect !== undefined) {
    if (!/^\d+$/.test(o.expect)) throw new Error('--expect 要是整數');
    o.expect = Number(o.expect);
  }
  if (o.execute && o.expect === undefined) throw new Error('--execute 一定要同時給 --expect <張數>');
  return o;
}

const fmtBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1024).toFixed(1) + ' KB');
const taipeiMonth = (iso) => new Date(Date.parse(iso) + TAIPEI_MS).toISOString().slice(0, 7);
const inList = (n) => Array.from({ length: n }, () => '?').join(',');

// 選單：三個條件（店、時間、待核對）一律同時帶
function selectSlips(db, storeId, boundaryIso) {
  return db.prepare("SELECT id, uploaded_at, doc_date, total FROM slips WHERE store_id = ? AND uploaded_at < ? AND status = 'review' ORDER BY uploaded_at, id").all(storeId, boundaryIso);
}

// 這批單的相關資料（唯讀）
function inspect(db, cfg, ids) {
  const out = { photos: [], lineCount: 0, alertSlips: [], feedHistory: [], feedBad: [], auditHistory: [] };
  if (!ids.length) return out;
  const q = inList(ids.length);
  out.photos = db.prepare(`SELECT slip_id, seq, path FROM slip_photos WHERE slip_id IN (${q}) ORDER BY slip_id, seq`).all(...ids)
    .map((p) => Object.assign({}, p));
  out.lineCount = db.prepare(`SELECT COUNT(*) c FROM slip_lines WHERE slip_id IN (${q})`).get(...ids).c;
  out.alertSlips = db.prepare(`SELECT DISTINCT l.slip_id FROM price_alerts a JOIN slip_lines l ON l.id = a.line_id WHERE l.slip_id IN (${q})`).all(...ids).map((r) => r.slip_id);
  const feed = db.prepare(`SELECT slip_id, kind FROM price_feed WHERE slip_id IN (${q}) ORDER BY id`).all(...ids);
  const last = {};
  feed.forEach((r) => { last[r.slip_id] = r.kind; });
  out.feedHistory = Object.keys(last);
  out.feedBad = Object.keys(last).filter((k) => last[k] !== 'unconfirm');
  out.auditHistory = db.prepare(`SELECT DISTINCT slip_id FROM audit WHERE slip_id IN (${q}) AND action IN ('confirm','unconfirm')`).all(...ids).map((r) => r.slip_id);
  let size = 0, missing = 0;
  out.photos.forEach((p) => {
    const f = require('../slips-common').photoFile(cfg, p.path);
    p.file = f;
    try { size += fs.statSync(f).size; p.exists = true; } catch (e) { missing++; p.exists = false; }
  });
  out.photoSize = size; out.photoMissing = missing;
  return out;
}

function run(argv, cfg, log) {
  log = log || ((s) => console.log(s));
  const { openDb, audit } = require('../db');
  const o = parseArgs(argv);
  const db = openDb(cfg.DATA_DIR);
  try {
    const store = db.prepare('SELECT id, code, name FROM stores WHERE code = ?').get(o.store);
    if (!store) throw new Error(`找不到門市代號 ${o.store}`);
    const bad = db.prepare("SELECT COUNT(*) c FROM slips WHERE store_id = ? AND uploaded_at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'").get(store.id).c;
    if (bad) throw new Error(`該店有 ${bad} 張單的 uploaded_at 不是 UTC ISO 格式，無法用字串比大小，工具中止`);

    const sel = selectSlips(db, store.id, o.boundaryIso);
    const ids = sel.map((s) => s.id);
    const info = inspect(db, cfg, ids);
    const all = db.prepare('SELECT status, uploaded_at FROM slips WHERE store_id = ?').all(store.id);
    const nonReview = all.filter((s) => s.status !== 'review').length;
    const reviewAfter = all.filter((s) => s.status === 'review' && s.uploaded_at >= o.boundaryIso).length;

    log(`資料夾：${cfg.DATA_DIR}`);
    log(`門市：${store.code} ${store.name}`);
    log(`界線：台灣時間 ${o.before} 00:00 ＝ UTC ${o.boundaryIso}（上傳時間早於它、且狀態為待核對才選）`);
    log(`選中 ${sel.length} 張待核對貨單${o.expect !== undefined ? `（--expect ${o.expect}）` : ''}`);
    const byMonth = {};
    sel.forEach((s) => { const m = taipeiMonth(s.uploaded_at); (byMonth[m] = byMonth[m] || { n: 0, amt: 0 }); byMonth[m].n++; byMonth[m].amt += Number(s.total) || 0; });
    Object.keys(byMonth).sort().forEach((m) => log(`  ${m}（上傳月，台灣時間）：${byMonth[m].n} 張，金額合計 ${byMonth[m].amt.toLocaleString()} 元`));
    if (sel.length) {
      log(`前 5 個單號：${ids.slice(0, 5).join('、')}`);
      log(`後 5 個單號：${ids.slice(-5).join('、')}`);
      log(`上傳時間範圍：${sel[0].uploaded_at} ～ ${sel[sel.length - 1].uploaded_at}`);
    }
    log(`照片：${info.photos.length} 筆記錄，檔案存在 ${info.photos.length - info.photoMissing} 個，共 ${fmtBytes(info.photoSize)}${info.photoMissing ? `（${info.photoMissing} 個檔案找不到，只刪記錄）` : ''}`);
    log(`會刪的筆數：slips ${sel.length}、slip_lines ${info.lineCount}、slip_photos ${info.photos.length}；audit 保留（另寫 1 筆批次記錄）`);
    log(`不受影響：該店非待核對的單 ${nonReview} 張、${o.before} 之後的待核對單 ${reviewAfter} 張；其他門市、vendors、items、item_aliases、price_feed、損益推送資料都不動`);
    log('損益：只有已入帳單進損益，待核對單不算，刪除不影響損益金額，也不會觸發重推');

    const feedOnly = info.feedHistory.filter((x) => !info.feedBad.includes(x));
    const auditOnly = info.auditHistory.filter((x) => !info.feedHistory.includes(x));
    const problems = [];
    if (info.alertSlips.length) { log(`！有 price_alerts 掛在這些單上（資料矛盾）：${info.alertSlips.join('、')}`); problems.push('price_alerts'); }
    if (info.feedBad.length) { log(`！price_feed 最後事件是「入帳」但狀態是待核對（資料矛盾）：${info.feedBad.join('、')}`); problems.push('feed 矛盾'); }
    if (feedOnly.length || auditOnly.length) {
      log(`！曾入帳又取消入帳的單 ${feedOnly.length + auditOnly.length} 張（價格已退回、損益已重算；事件原樣保留）：${[...feedOnly, ...auditOnly].join('、')}`);
      if (!o.allowFeedHistory) problems.push('入帳歷史（確認後加 --allow-feed-history）');
    }

    if (!o.execute) {
      log('\n（預覽，沒有改任何東西。確認無誤後加 --expect <張數> --execute 執行）');
      if (problems.length) log(`執行前要先處理：${problems.join('、')}`);
      return { executed: false, count: sel.length, ids, problems };
    }

    // ---- 執行 ----
    if (sel.length !== o.expect) throw new Error(`選中 ${sel.length} 張，跟 --expect ${o.expect} 不符，中止，沒有改任何東西`);
    if (!sel.length) throw new Error('沒有可刪的貨單');
    if (problems.length) throw new Error(`有未處理的問題（${problems.join('、')}），中止，沒有改任何東西`);

    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    const tag = `${store.code}-${o.before}-${stamp}`;
    const backupDir = path.join(cfg.DATA_DIR, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const backup = path.join(backupDir, `before-delete-review-${tag}.db`);
    if (fs.existsSync(backup)) throw new Error(`備份檔已存在：${backup}`);
    db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
    log(`\n已備份資料庫：${backup}`);

    const at = new Date().toISOString();
    const stats = { slips: 0, lines: 0, photos: 0 };
    db.tx(() => {
      const again = selectSlips(db, store.id, o.boundaryIso).map((s) => s.id);
      if (again.length !== ids.length || again.some((x, i) => x !== ids[i])) throw new Error('預覽到現在單子有變動（有人改了狀態或新增），已回滾，請重跑預覽');
      const q = inList(ids.length);
      stats.lines = Number(db.prepare(`DELETE FROM slip_lines WHERE slip_id IN (${q})`).run(...ids).changes);
      stats.photos = Number(db.prepare(`DELETE FROM slip_photos WHERE slip_id IN (${q})`).run(...ids).changes);
      const del = db.prepare("DELETE FROM slips WHERE id = ? AND store_id = ? AND uploaded_at < ? AND status = 'review'");
      for (const id of ids) {
        const n = Number(del.run(id, store.id, o.boundaryIso).changes);
        if (n !== 1) throw new Error(`單 ${id} 刪不掉（狀態剛被改？），已回滾`);
        stats.slips += n;
      }
      audit(db, 'tool:delete-review-before', 'delete_review_batch', null,
        { store: store.code, before: o.before, boundary: o.boundaryIso, expect: o.expect, slip_ids: ids },
        { slips: stats.slips, lines: stats.lines, photos: stats.photos, backup, allow_feed_history: o.allowFeedHistory, at });
    });
    log(`已刪除：slips ${stats.slips}、slip_lines ${stats.lines}、slip_photos ${stats.photos}（audit 已另寫 1 筆批次記錄）`);

    // 交易成功後才搬照片（搬不動的列出來，資料庫那邊已經刪了，檔案留在原地也無害）
    const trash = path.join(cfg.DATA_DIR, 'deleted-photos', `review-${tag}`);
    let moved = 0; const failed = [];
    for (const p of info.photos) {
      if (!p.exists) continue;
      try {
        const dst = path.join(trash, p.slip_id, path.basename(p.file));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.renameSync(p.file, dst); moved++;
      } catch (e) { failed.push(`${p.file}（${e.message}）`); }
    }
    log(`照片已搬到：${trash}（${moved} 個）`);
    if (failed.length) log(`！${failed.length} 個照片沒搬成功，留在原位：\n  ${failed.join('\n  ')}`);
    log(`\n復原方法：停伺服器 → 備份檔 ${backup} 複製成 ${path.join(cfg.DATA_DIR, 'purchase.db')}（刪 -wal／-shm）→ 把 ${trash} 底下的照片搬回原路徑 → 啟動。詳見本檔檔頭註解。`);
    return { executed: true, count: stats.slips, ids, stats, backup, trash, moved, failed };
  } finally { db.close(); }
}

module.exports = { run, parseArgs };

if (require.main === module) {
  try {
    const { loadConfig } = require('../config');
    run(process.argv.slice(2), loadConfig());
  } catch (e) {
    console.error('中止：' + e.message);
    console.error('用法：node server/tools/delete-review-before.js --store <代號> --before <YYYY-MM-DD> [--expect <張數> --execute] [--allow-feed-history]');
    process.exit(1);
  }
}
