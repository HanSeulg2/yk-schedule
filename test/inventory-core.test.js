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

// ---------- 준비 재료 잔량 (level) ----------
const salmon = () => C.normalizeItem({
  id: 'sal', name: '연어', measure: 'level', stage: 'prep', quantity: 0, threshold: 0,
  slots: [
    { id: 's1', name: '해동·염지', level: 2 },
    { id: 's2', name: '손질 (밧드)', level: 4, minLevel: 1 },
  ],
});
const cabbage = () => C.normalizeItem({
  id: 'cab', name: '스리라차 양배추', measure: 'level', stage: 'prep',
  slots: [
    { id: 'm', name: '1/2 밧드 · 냉장고', level: 3 },
    { id: 'x', name: '1/6 밧드 · 포케 냉장고', spare: true, level: 0 },
  ],
});
const pasta = () => C.normalizeItem({ id: 'pas', name: '조리된 파스타면', measure: 'level', stage: 'ready', slots: [{ id: 'a', name: '통', level: 0 }] });

test('normalizeItem: measure/stage/slots defaults', () => {
  const a = C.normalizeItem({ id: 'a', name: 'x' });
  assert.strictEqual(a.measure, 'count');
  assert.strictEqual(a.stage, '');
  assert.deepStrictEqual(a.slots, []);
  const s = salmon();
  assert.strictEqual(s.measure, 'level');
  assert.strictEqual(s.slots[0].minLevel, 1, 'main slot default = ¼ 이하');
  assert.strictEqual(s.slots[0].spare, false);
  const c = cabbage();
  assert.strictEqual(c.slots[1].minLevel, 0, 'spare default = 없으면');
  const bad = C.normalizeItem({ id: 'b', name: 'y', measure: 'level', slots: [{ name: 'z', level: 9, minLevel: -3 }] });
  assert.strictEqual(bad.slots[0].level, 4);
  assert.strictEqual(bad.slots[0].minLevel, 0);
  assert.ok(bad.slots[0].id, 'slot gets id');
  assert.strictEqual(C.normalizeItem({ id: 'c', name: 'q', measure: 'level' }).slots.length, 1, 'level item has at least one slot');
});

test('levelLabel', () => {
  assert.deepStrictEqual([0, 1, 2, 3, 4].map(C.levelLabel), ['없음', '¼', '½', '¾', '가득']);
});

test('makeList: level slots at/below trigger and short in-house count items', () => {
  const cnt = C.normalizeItem({ id: 'soba', name: '메밀면', stage: 'ready', quantity: 1, threshold: 3 });
  const bought = C.normalizeItem({ id: 'on', name: '양파', stage: 'raw', quantity: 0, threshold: 3 });
  const list = C.makeList([salmon(), cabbage(), pasta(), cnt, bought]);
  const keys = list.map(e => e.itemId + '|' + (e.slotId || '')).sort();
  assert.deepStrictEqual(keys, ['cab|x', 'pas|a', 'soba|']);
  assert.strictEqual(list.find(e => e.itemId === 'cab').spare, true);
  assert.strictEqual(list.find(e => e.itemId === 'soba').levelText, '1/3');
});

test('computeCheckResult: level items save levels, never go to order list', () => {
  const items = [salmon(), cabbage(), pasta(), C.normalizeItem({ id: 'soba', name: '메밀면', stage: 'ready', quantity: 5, threshold: 3 })];
  const draft = {
    sal: { levels: { s2: 1 }, confirmed: true },
    pas: { levels: { a: 0 }, confirmed: true },
    soba: { qty: 1, confirmed: true },
  };
  const r = C.computeCheckResult(items, draft);
  assert.deepStrictEqual(r.shortageIds, [], 'in-house items not ordered');
  assert.strictEqual(r.unconfirmed, 1);
  const sal = r.updates.find(u => u.id === 'sal');
  assert.deepStrictEqual(sal.levelsBefore, { s1: 2, s2: 4 });
  assert.deepStrictEqual(sal.levelsAfter, { s1: 2, s2: 1 });
  assert.deepStrictEqual(sal.slots.map(s => s.level), [2, 1]);
  // 조리 완료 → 인수인계 추천
  assert.deepStrictEqual(r.handoverSuggest.map(e => e.itemId + '|' + (e.slotId || '')), ['pas|a', 'soba|']);
});

test('applyMade fills slot and stamps madeAt', () => {
  const s = salmon();
  const slots = C.applyMade(s, 's1', 'NOW');
  assert.strictEqual(slots[0].level, 4);
  assert.strictEqual(slots[0].madeAt, 'NOW');
  assert.strictEqual(slots[1].level, 4);
  assert.notStrictEqual(slots, s.slots);
});

test('filterNewSuggestions skips ones already open in unchecked handovers', () => {
  const sug = [{ itemId: 'pas', slotId: 'a' }, { itemId: 'soba', slotId: '' }];
  const open = [
    { checkedBy: [], makeItems: [{ itemId: 'pas', slotId: 'a' }], made: {} },
    { checkedBy: ['김'], makeItems: [{ itemId: 'soba', slotId: '' }] },
  ];
  assert.deepStrictEqual(C.filterNewSuggestions(sug, open).map(e => e.itemId), ['soba']);
  const madeAlready = [{ checkedBy: [], makeItems: [{ itemId: 'pas', slotId: 'a' }], made: { 'pas|a': { by: 'x' } } }];
  assert.strictEqual(C.filterNewSuggestions(sug, madeAlready).length, 2);
});

test('slotAgeInfo uses madeAt and shelfLifeDays', () => {
  const now = new Date(2026, 11, 14, 12).getTime();
  const it = C.normalizeItem({ id: 'z', name: 'z', measure: 'level', shelfLifeDays: 2, slots: [{ id: 'a', name: 'a', level: 2, madeAt: ts(now - 2 * DAY) }] });
  const info = C.slotAgeInfo(it, it.slots[0], now);
  assert.strictEqual(info.label, '만든 지 3일째');
  assert.strictEqual(info.level, 'danger');
  assert.strictEqual(C.slotAgeInfo(it, { madeAt: null }, now), null);
});

// ---------- 구역별 점검 ----------
test('zoneDraft confirms untouched items as unchanged', () => {
  const items = [
    C.normalizeItem({ id: 'a', name: 'A', quantity: 5, threshold: 3 }),
    C.normalizeItem({ id: 'b', name: 'B', quantity: 2, threshold: 3 }),
    C.normalizeItem({ id: 'c', name: 'C', measure: 'level', slots: [{ id: 's1', level: 3 }] }),
  ];
  const zd = C.zoneDraft(items, { a: { qty: 1, confirmed: true }, other: { qty: 9, confirmed: true } });
  assert.deepStrictEqual(Object.keys(zd).sort(), ['a', 'b', 'c'], 'only zone items');
  assert.deepStrictEqual(zd.a, { qty: 1, confirmed: true });
  assert.deepStrictEqual(zd.b, { qty: 2, confirmed: true });
  assert.deepStrictEqual(zd.c, { levels: {}, confirmed: true });
  const r = C.computeCheckResult(items, zd);
  assert.strictEqual(r.unconfirmed, 0);
  assert.deepStrictEqual(r.shortageIds.sort(), ['a', 'b']);
});

test('isTouched', () => {
  assert.strictEqual(C.isTouched(undefined), false);
  assert.strictEqual(C.isTouched({ levels: {}, confirmed: false }), false);
  assert.strictEqual(C.isTouched({ qty: 3, confirmed: true }), true);
  assert.strictEqual(C.isTouched({ levels: { s1: 2 } }), true);
  assert.strictEqual(C.isTouched({ confirmed: true }), true);
});

test('zoneChecks and nextZone', () => {
  const z = (key, ids) => ({ key, title: key, items: ids.map(id => ({ id })) });
  const zones = [z('loc:A', ['a1']), z('loc:B', ['b1']), z('loc:C', ['c1'])];
  const checks = [
    { zone: 'loc:B', counts: { b1: {} } },
    { counts: { a1: {}, x: {} } }, // 예전 전체 점검
  ];
  assert.strictEqual(C.zoneChecks(zones[0], checks).length, 1);
  assert.strictEqual(C.zoneChecks(zones[1], checks).length, 1);
  assert.strictEqual(C.zoneChecks(zones[2], checks).length, 0);
  assert.strictEqual(C.nextZone(zones, checks, 1, 'loc:A').key, 'loc:C');
  assert.strictEqual(C.nextZone(zones, checks, 2, 'loc:B').key, 'loc:C');
  assert.strictEqual(C.nextZone(zones, checks, 2, 'loc:C').key, 'loc:A', 'wraps to front');
  assert.strictEqual(C.nextZone(zones, checks.concat([{ zone: 'loc:C', counts: {} }]), 1, 'loc:C'), null);
});

// ---------- 타이트 관리: 예비 ----------
test('spareStatus only for tight items, by level threshold', () => {
  const lv = (level, extra) => C.normalizeItem({ id: 'av', name: '아보카도', measure: 'level', stage: 'prep', tight: true, slots: [{ id: 'm', level }, { id: 'x', spare: true, level: 0 }], ...extra });
  assert.strictEqual(C.spareStatus(C.normalizeItem({ id: 'a', name: 'A', quantity: 0, threshold: 3 }), {}), null, 'not tight');
  assert.strictEqual(lv(2).spareAt, 1, 'default ¼');
  assert.deepStrictEqual([C.spareStatus(lv(3), {}).kind, C.spareStatus(lv(2), {}).kind], ['ok', 'ok'], '½ 이상은 경고 없음');
  assert.strictEqual(C.spareStatus(lv(1), {}).kind, 'order');
  assert.strictEqual(C.spareStatus(lv(2, { spareAt: 2 }), {}).kind, 'order', 'spareAt ½');
  const withSpare = lv(0, { spares: [{ id: 'p1', amount: '1/6 밧드', place: '냉장고(상)', by: '박준호' }] });
  assert.strictEqual(C.spareStatus(withSpare, {}).kind, 'spare');
  assert.strictEqual(C.spareStatus(withSpare, {}).need, false);
});

test('spareStatus uses linked backup item', () => {
  const thaw = C.normalizeItem({ id: 't', name: '해동 부채살', quantity: 1, threshold: 2, unit: '팩', tight: true, backupId: 'f' });
  const frozenHas = C.normalizeItem({ id: 'f', name: '부채살', location: '냉동고(하)', quantity: 2, unit: '팩' });
  const frozenNone = C.normalizeItem({ id: 'f', name: '부채살', quantity: 0, unit: '팩' });
  const st = C.spareStatus(thaw, { f: frozenHas });
  assert.strictEqual(st.kind, 'backup');
  assert.strictEqual(st.backup.text, '2팩');
  assert.strictEqual(C.spareStatus(thaw, { f: frozenNone }).kind, 'order');
  assert.strictEqual(C.spareStatus({ ...thaw, quantity: 2 }, { f: frozenNone }).kind, 'ok', 'not low');
  const alerts = C.spareAlerts([thaw, C.normalizeItem({ id: 'z', name: 'Z', measure: 'level', tight: true, slots: [{ id: 'a', level: 0 }] })], { f: frozenHas });
  assert.deepStrictEqual(alerts.map(a => a.item.id + ':' + a.status.kind), ['z:order', 't:backup']);
});

test('checkDetail splits changed and unchanged items', () => {
  const byId = {
    a: C.normalizeItem({ id: 'a', name: '양파(새 이름)', unit: '개' }),
    lv: C.normalizeItem({ id: 'lv', name: '양배추', measure: 'level', slots: [{ id: 's2', name: '냉장고' }, { id: 's1', name: '포케' }] }),
  };
  const d = C.checkDetail({
    zone: 'loc:냉장고', zoneTitle: '냉장고', shortageIds: ['a'],
    counts: {
      a: { name: '양파', before: 6, after: 4 },
      gone: { name: '지운 품목', before: 2, after: 2 },
      lv: { name: '양배추', levelsBefore: { s1: 4, s2: 2 }, levelsAfter: { s1: 1, s2: 2 } },
    },
  }, byId);
  assert.strictEqual(d.title, '냉장고');
  assert.deepStrictEqual([d.total, d.shortage], [3, 1]);
  assert.deepStrictEqual(d.changed.map(r => r.name), ['양배추', '양파'], '점검 당시 이름');
  assert.deepStrictEqual(d.changed[0].parts, [
    { label: '냉장고', before: '½', after: '½', diff: 0 },
    { label: '포케', before: '가득', after: '¼', diff: -3 },
  ]);
  assert.deepStrictEqual(d.changed[1].parts, [{ label: '', before: '6개', after: '4개', diff: -2 }]);
  assert.strictEqual(d.changed[1].short, true);
  assert.deepStrictEqual(d.same.map(r => [r.name, r.parts[0].after]), [['지운 품목', '2']]);
});

test('checkDetail tolerates old and incomplete records', () => {
  const d = C.checkDetail({ counts: { x: { name: 'X', after: 3 }, y: { levelsAfter: { q: 0, r: 4 } } } }, {});
  assert.strictEqual(d.title, '전체 점검');
  assert.strictEqual(d.changed.length, 0);
  assert.deepStrictEqual(d.same.map(r => r.parts.map(p => [p.label, p.before, p.after])), [
    [['칸 1', null, '없음'], ['칸 2', null, '가득']], [['', null, '3']],
  ]);
  assert.strictEqual(C.checkDetail(null, {}).total, 0);
});

test('groupChecksByDate keeps order, dateLabel shows year only when different', () => {
  const g = C.groupChecksByDate([{ id: 1, date: '2026-12-28' }, { id: 2, date: '2026-12-27' }, { id: 3, date: '2026-12-27' }]);
  assert.deepStrictEqual(g.map(x => [x.date, x.checks.length]), [['2026-12-28', 1], ['2026-12-27', 2]]);
  assert.strictEqual(C.dateLabel('2026-12-28', '2026-12-30'), '12월 28일 (월)');
  assert.strictEqual(C.dateLabel('2026-12-28', '2027-01-02'), '2026년 12월 28일 (월)');
  assert.strictEqual(C.dateLabel('', '2027-01-02'), '날짜 없음');
});
