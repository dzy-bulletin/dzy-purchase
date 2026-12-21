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
