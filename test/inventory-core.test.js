const test = require('node:test');
const assert = require('node:assert');
const C = require('../src/main/resources/static/inventory-core.js');

const DAY = 86400000;
const ts = (ms) => ({ toMillis: () => ms, toDate: () => new Date(ms) });

test('normalizeItem maps legacy docs', () => {
  const a = C.normalizeItem({ id: 'a', name: '양파', isOrdered: true, quantity: 3 });
  assert.strictEqual(a.orderState, 'ordered');
  assert.strictEqual(a.trackMode, 'count');
  assert.strictEqual(a.purchaseType, 'fixed');
  assert.strictEqual(a.location, '');
  assert.strictEqual(a.threshold, 0);
  const b = C.normalizeItem({ id: 'b', name: 'x', orderState: 'needed', isOrdered: true });
  assert.strictEqual(b.orderState, 'needed');
  assert.strictEqual(C.normalizeItem({ id: 'c', name: 'y' }).orderState, 'none');
});

test('groupForCheck: location first, then category, then 기타', () => {
  const items = [
    { id: '1', name: 'a', location: '냉장고', category: '야채' },
    { id: '2', name: 'b', location: '', category: '소스' },
    { id: '3', name: 'c', location: '', category: '' },
    { id: '4', name: 'd', location: '냉장고', category: '' },
  ].map(C.normalizeItem);
  const g = C.groupForCheck(items, ['냉동고', '냉장고']);
  assert.deepStrictEqual(g.map(x => x.title), ['냉장고', '소스', '기타']);
  assert.deepStrictEqual(g[0].items.map(i => i.id), ['1', '4']);
});

test('computeCheckResult only touches confirmed, existing items', () => {
  const items = [
    { id: 'a', name: 'A', quantity: 5, threshold: 3 },
    { id: 'b', name: 'B', quantity: 5, threshold: 3 },
    { id: 'c', name: 'C', quantity: 0, threshold: 3, orderState: 'ordered' },
    { id: 'd', name: 'D', quantity: 1, threshold: 3 },
  ].map(C.normalizeItem);
  const draft = {
    a: { qty: 2, confirmed: true },
    b: { qty: 0, confirmed: false },
    c: { qty: 0, confirmed: true },
    zz: { qty: 9, confirmed: true },
  };
  const r = C.computeCheckResult(items, draft);
  assert.deepStrictEqual(r.updates.map(u => u.id).sort(), ['a', 'c']);
  assert.deepStrictEqual(r.updates.find(u => u.id === 'a'), { id: 'a', name: 'A', before: 5, after: 2 });
  assert.deepStrictEqual(r.shortageIds, ['a']);
  assert.strictEqual(r.unconfirmed, 2); // b, d
});

test('computeCheckResult: confirmed above threshold clears needed', () => {
  const items = [C.normalizeItem({ id: 'a', name: 'A', quantity: 1, threshold: 3, orderState: 'needed' })];
  const r = C.computeCheckResult(items, { a: { qty: 4, confirmed: true } });
  assert.deepStrictEqual(r.shortageIds, []);
  assert.deepStrictEqual(r.clearedIds, ['a']);
});

test('freshInfo', () => {
  const now = Date.parse('2026-12-10T12:00:00+09:00');
  assert.strictEqual(C.freshInfo(C.normalizeItem({ id: 'x', name: 'x' }), now), null);
  const opened = C.normalizeItem({ id: 'x', name: 'x', trackMode: 'fresh', openedAt: ts(now - 2 * DAY), shelfLifeDays: 3 });
  assert.deepStrictEqual(C.freshInfo(opened, now), { label: '개봉 3일째', level: 'warn' });
  const expired = C.normalizeItem({ id: 'x', name: 'x', trackMode: 'fresh', openedAt: ts(now - 3 * DAY), shelfLifeDays: 3 });
  assert.strictEqual(C.freshInfo(expired, now).level, 'danger');
  const recv = C.normalizeItem({ id: 'x', name: 'x', trackMode: 'fresh', receivedAt: ts(now) });
  assert.deepStrictEqual(C.freshInfo(recv, now), { label: '입고 1일째', level: 'ok' });
  const none = C.normalizeItem({ id: 'x', name: 'x', trackMode: 'fresh' });
  assert.deepStrictEqual(C.freshInfo(none, now), { label: '미개봉', level: 'ok' });
});

test('searchUrls encodes keyword', () => {
  const u = C.searchUrls('쌀 20kg');
  assert.ok(u.coupang.startsWith('https://www.coupang.com/np/search?q='));
  assert.ok(u.coupang.includes(encodeURIComponent('쌀 20kg')));
  assert.ok(u.naver.includes(encodeURIComponent('쌀 20kg')));
});

test('groupForOrder groups needed by site, search items last', () => {
  const items = [
    { id: '1', name: 'a', orderState: 'needed', purchaseType: 'fixed', purchaseSite: '영칼', purchaseUrl: 'https://y.example' },
    { id: '2', name: 'b', orderState: 'needed', purchaseType: 'search' },
    { id: '3', name: 'c', orderState: 'ordered' },
    { id: '4', name: 'd', orderState: 'none' },
    { id: '5', name: 'e', orderState: 'needed', purchaseType: 'fixed', purchaseSite: '' },
  ].map(C.normalizeItem);
  const g = C.groupForOrder(items);
  assert.deepStrictEqual(g.needed.map(x => x.title), ['영칼', '구매처 미지정', '그때그때 최저가']);
  assert.strictEqual(g.needed[0].url, 'https://y.example');
  assert.deepStrictEqual(g.ordered.map(i => i.id), ['3']);
  assert.strictEqual(g.neededCount, 3);
});

test('groupForOrder: unnamed site group has no group link', () => {
  const items = [
    { id: '1', name: 'a', orderState: 'needed', purchaseType: 'fixed', purchaseUrl: 'https://a.example' },
    { id: '2', name: 'b', orderState: 'needed', purchaseType: 'fixed' },
  ].map(C.normalizeItem);
  const g = C.groupForOrder(items);
  assert.strictEqual(g.needed[0].title, '구매처 미지정');
  assert.strictEqual(g.needed[0].url, '');
});

test('receivePatch adds quantity and resets order', () => {
  const p = C.receivePatch(C.normalizeItem({ id: 'a', name: 'A', quantity: 2, trackMode: 'fresh' }), 5);
  assert.strictEqual(p.quantity, 7);
  assert.strictEqual(p.orderState, 'none');
  assert.strictEqual(p.isOrdered, false);
  assert.strictEqual(p.openedAt, null);
  const q = C.receivePatch(C.normalizeItem({ id: 'a', name: 'A', quantity: 2 }), 1);
  assert.ok(!('openedAt' in q));
});

test('legacyFields keeps old screens consistent', () => {
  assert.deepStrictEqual(C.legacyFields('ordered', 1, 3), { isOrdered: true, status: 'ordered' });
  assert.deepStrictEqual(C.legacyFields('needed', 1, 3), { isOrdered: false, status: 'danger' });
  assert.deepStrictEqual(C.legacyFields('none', 5, 3), { isOrdered: false, status: 'good' });
});

test('escapeHtml', () => {
  assert.strictEqual(C.escapeHtml(`<a href="x">'&`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
  assert.strictEqual(C.escapeHtml(undefined), '');
});

test('expiryInfo: D-day levels for fresh items', () => {
  const now = new Date(2026, 11, 10, 15, 0).getTime(); // 2026-12-10 local
  const mk = (expiryDate, trackMode = 'fresh') => C.normalizeItem({ id: 'x', name: 'x', trackMode, expiryDate });
  assert.strictEqual(C.expiryInfo(mk(''), now), null);
  assert.strictEqual(C.expiryInfo(mk('2026-12-11', 'count'), now), null);
  assert.deepStrictEqual(C.expiryInfo(mk('2026-12-09'), now), { label: '유통기한 지남', level: 'danger', days: -1 });
  assert.deepStrictEqual(C.expiryInfo(mk('2026-12-10'), now), { label: '유통기한 오늘', level: 'danger', days: 0 });
  assert.deepStrictEqual(C.expiryInfo(mk('2026-12-12'), now), { label: '유통기한 D-2', level: 'danger', days: 2 });
  assert.deepStrictEqual(C.expiryInfo(mk('2026-12-13'), now), { label: '유통기한 D-3', level: 'warn', days: 3 });
  assert.deepStrictEqual(C.expiryInfo(mk('2026-12-20'), now), { label: '유통기한 12/20', level: 'ok', days: 10 });
  assert.strictEqual(C.expiryInfo(mk('nonsense'), now), null);
});

test('countExpiring counts danger-level fresh items', () => {
  const now = new Date(2026, 11, 10, 9, 0).getTime();
  const items = [
    { id: 'a', name: 'a', trackMode: 'fresh', expiryDate: '2026-12-11' },
    { id: 'b', name: 'b', trackMode: 'fresh', expiryDate: '2026-12-30' },
    { id: 'c', name: 'c', trackMode: 'count', expiryDate: '2026-12-01' },
  ].map(C.normalizeItem);
  assert.strictEqual(C.countExpiring(items, now), 1);
});
