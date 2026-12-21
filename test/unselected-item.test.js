'use strict';
/* 入帳前提醒：統一品名打了字但沒從清單選定（Rules.unselectedItems，2026-12-21） */
const test = require('node:test');
const assert = require('node:assert');
const Rules = require('../web/js/rules.js');

const un = (rows) => Rules.unselectedItems(rows);

test('沒選品項、框內有字 → 未選定', () => {
  assert.deepStrictEqual(un([{ typed: '甲乙丙', itemId: null, shownName: '' }]), [{ i: 0, typed: '甲乙丙' }]);
});
test('已選品項、框內文字被改成別的字 → 未選定', () => {
  assert.deepStrictEqual(un([{ typed: '甲乙丙', itemId: 5, shownName: '丁戊己' }]), [{ i: 0, typed: '甲乙丙' }]);
});
test('已選品項、框內文字＝品項名稱 → 不提醒（含全半形、空白、括號差異）', () => {
  assert.deepStrictEqual(un([{ typed: '丁戊己', itemId: 5, shownName: '丁戊己' }]), []);
  assert.deepStrictEqual(un([{ typed: ' 丁 戊己（大） ', itemId: 5, shownName: '丁戊己(大)' }]), []);
  assert.deepStrictEqual(un([{ typed: 'ＡＢＣ１２', itemId: 5, shownName: 'abc12' }]), []);
});
test('框內空白（被清空、自動建檔）→ 不提醒', () => {
  assert.deepStrictEqual(un([{ typed: '', itemId: null, shownName: '' }]), []);
  assert.deepStrictEqual(un([{ typed: '   ', itemId: null, shownName: '' }]), []);
  assert.deepStrictEqual(un([{ typed: null, itemId: null, shownName: '' }]), []);
});
test('多列只回有問題的列，索引從 0 起，文字已 trim', () => {
  const r = un([
    { typed: '甲', itemId: 1, shownName: '甲' },
    { typed: '  乙乙 ', itemId: null, shownName: '' },
    { typed: '', itemId: null, shownName: '' },
    { typed: '丙', itemId: 3, shownName: '丁' },
  ]);
  assert.deepStrictEqual(r, [{ i: 1, typed: '乙乙' }, { i: 3, typed: '丙' }]);
});
test('沒傳資料不會丟錯', () => {
  assert.deepStrictEqual(un(undefined), []);
  assert.deepStrictEqual(un([]), []);
});

/* ---- 暫存（打了字沒選定，不靠 2 秒期限；2026-12-21 審查 BLOCKER 1） ---- */
const SID = 'S-1';
const typedOf = (rows) => un(rows.map((r) => ({ typed: Rules.resolveTyped(r.dom, r.shown, r.stash, SID), itemId: r.itemId, shownName: r.shown })));

test('stashTyped：打的字＝已顯示的品名 → 沒有暫存；不同 → 記下單據 id 與字', () => {
  assert.strictEqual(Rules.stashTyped(SID, '丁戊己', '丁戊己'), null);
  assert.strictEqual(Rules.stashTyped(SID, '', ''), null);
  assert.strictEqual(Rules.stashTyped(SID, null, ''), null);
  assert.deepStrictEqual(Rules.stashTyped(SID, '青蔥', ''), { sid: SID, text: '青蔥' });
  assert.deepStrictEqual(Rules.stashTyped(SID, '', '丁戊己'), { sid: SID, text: '' });
});
test('resolveTyped：框內與已顯示不同＝正在打，以框內為準（即使有舊暫存）', () => {
  assert.strictEqual(Rules.resolveTyped('新字', '', { sid: SID, text: '舊字' }, SID), '新字');
});
test('resolveTyped：框內被還原成已顯示的品名，暫存仍在 → 用暫存（沒有 2 秒期限）', () => {
  assert.strictEqual(Rules.resolveTyped('', '', { sid: SID, text: '青蔥' }, SID), '青蔥');
  assert.strictEqual(Rules.resolveTyped('丁戊己', '丁戊己', { sid: SID, text: '青蔥' }, SID), '青蔥');
});
test('resolveTyped：暫存屬於別張單據 → 不採用；暫存＝已顯示 → 不採用；沒框也沒暫存 → 已顯示', () => {
  assert.strictEqual(Rules.resolveTyped('', '', { sid: 'S-2', text: '青蔥' }, SID), '');
  assert.strictEqual(Rules.resolveTyped('丁', '丁', { sid: SID, text: '丁' }, SID), '丁');
  assert.strictEqual(Rules.resolveTyped(null, '丁', undefined, SID), '丁');
});
test('兩列都打字、框內都已被還原：兩列都還查得到（回去選要全部恢復）', () => {
  const r = typedOf([
    { dom: '', shown: '', stash: { sid: SID, text: '青蔥' }, itemId: null },
    { dom: '', shown: '', stash: { sid: SID, text: '豆腐' }, itemId: null },
    { dom: '丁', shown: '丁', stash: undefined, itemId: 3 },
  ]);
  assert.deepStrictEqual(r, [{ i: 0, typed: '青蔥' }, { i: 1, typed: '豆腐' }]);
});
test('暫存被清掉（選定、清空、照樣處理）後不再提醒', () => {
  assert.deepStrictEqual(typedOf([{ dom: '', shown: '', stash: null, itemId: null }]), []);
  assert.deepStrictEqual(typedOf([{ dom: '', shown: '', stash: { sid: SID, text: '' }, itemId: null }]), []);
});
