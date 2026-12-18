// 실행: node test/e2e/prep.e2e.js [스크린샷 폴더]
// 준비 재료 남은 양 점검 · 지금 만들 것 · 조리 완료 → 인수인계 추천. 가짜 Firebase만 사용한다.
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const STATIC = path.join(__dirname, '../../src/main/resources/static');
const FAKE = fs.readFileSync(path.join(__dirname, 'fake-firebase.js'), 'utf8');
const OUT = process.argv[2] || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

function serve() {
    const server = http.createServer((req, res) => {
        const p = path.join(STATIC, decodeURIComponent(req.url.split('?')[0]).replace(/^\/$/, '/index.html'));
        if (!p.startsWith(STATIC) || !fs.existsSync(p)) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
        fs.createReadStream(p).pipe(res);
    });
    return new Promise(r => server.listen(0, () => r(server)));
}

async function seed(page) {
    await page.evaluate(() => {
        const F = window.__fake; const now = Date.now(); const DAY = 86400000;
        F.seed('settings', 'admin', { password: '1234' });
        F.seed('employees', 'e1', { name: '김서연', pin: '0000' });
        F.seed('employees', 'e2', { name: '박준호', pin: '0000' });
        F.seed('settings', 'inventoryCategories', { list: ['야채', '소스'] });
        F.seed('settings', 'inventoryConfig', { checksPerDay: 2, locations: ['냉장고', '준비 재료'] });
        const items = [
            ['onion', { name: '양파', location: '냉장고', quantity: 6, threshold: 5, unit: '개', stage: 'raw' }],
            ['salmon', { name: '연어', location: '준비 재료', measure: 'level', stage: 'prep', shelfLifeDays: 2, slots: [
                { id: 's1', name: '해동·염지', level: 3, minLevel: 1, madeAt: new F.Ts(now - DAY) },
                { id: 's2', name: '손질 (밧드)', level: 4, minLevel: 1 }] }],
            ['cabbage', { name: '스리라차 양배추', location: '준비 재료', measure: 'level', stage: 'prep', slots: [
                { id: 'm', name: '1/2 밧드 · 냉장고', level: 3, minLevel: 1 },
                { id: 'x', name: '1/6 밧드 · 포케 냉장고', spare: true, level: 0, minLevel: 0 }] }],
            ['pasta', { name: '조리된 파스타면', location: '준비 재료', measure: 'level', stage: 'ready', slots: [{ id: 'a', name: '', level: 4 }] }],
            ['soba', { name: '메밀면', location: '준비 재료', stage: 'ready', quantity: 4, threshold: 3, unit: '인분' }],
        ];
        items.forEach(([id, d], i) => F.seed('inventory', id, { ...d, createdAt: new F.Ts(now - (100 - i) * 1000) }));
    });
}
const store = (page, coll, id) => page.evaluate(([c, i]) => JSON.parse(JSON.stringify(window.__fake.store[c] && (i ? window.__fake.store[c][i] : window.__fake.store[c]))), [coll, id]);
const zone = async (page, title) => {
    await page.locator('#inv-pane-check .inv-zone', { hasText: title }).click();
    await page.waitForSelector('#inv-pane-check .inv-tiles');
};
const lvl = (page, id, slot, lv) => page.locator(`#inv-pane-check .inv-row[data-id="${id}"] .inv-slot[data-slot="${slot}"] [data-lv="${lv}"]`);

(async () => {
    const server = await serve();
    const base = `http://localhost:${server.address().port}/`;
    const browser = await chromium.launch();
    const errors = [];
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, serviceWorkers: 'block', hasTouch: true });
    await ctx.route(/^https?:\/\/(?!localhost)/, route => {
        const u = route.request().url();
        if (u.includes('firebase-app-compat')) return route.fulfill({ contentType: 'application/javascript', body: FAKE });
        if (u.endsWith('.css') || u.includes('fonts.googleapis')) return route.fulfill({ contentType: 'text/css', body: '' });
        return route.fulfill({ contentType: 'application/javascript', body: '' });
    });
    // 설치 안내 시트가 버튼을 가리지 않게 '나중에'를 누른 상태로 시작
    await ctx.addInitScript(() => { try { localStorage.setItem('ykPwaInstallDismissedAt', String(Date.now())); } catch (e) {} });
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('dialog', d => d.dismiss());
    await page.goto(base);
    await seed(page);
    await page.evaluate(() => document.getElementById('view-inventory-btn').click());
    await page.waitForSelector('#inv-pane-check .inv-zone');
    await page.waitForTimeout(200);

    // 처음: 여분 없는 양배추만 지금 만들 것
    let make = await page.locator('.inv-make-row').evaluateAll(rs => rs.map(r => r.dataset.item + '|' + r.dataset.slot));
    assert.deepStrictEqual(make, ['cabbage|x']);
    await zone(page, '준비 재료');
    assert.strictEqual(await page.locator('.inv-row[data-id="cabbage"] .inv-flag.need').innerText(), '여분 없음');
    assert.strictEqual(await page.locator('.inv-row[data-id="salmon"] .inv-slot[data-slot="s1"] .inv-slot-sub').innerText(), '만든 지 2일째');

    // 점검: 버튼 한 번으로 단계 선택 + 확인됨
    await page.selectOption('#inv-checker', 'e2');
    await lvl(page, 'salmon', 's2', 1).click();
    assert.ok(await page.locator('.inv-row[data-id="salmon"]').evaluate(e => e.classList.contains('is-confirmed') && e.classList.contains('is-short')));
    assert.strictEqual(await page.locator('.inv-row[data-id="salmon"] .inv-flag.need').innerText(), '준비 필요');
    await lvl(page, 'pasta', 'a', 0).click();
    await page.locator('.inv-row[data-id="soba"] [data-act="tile"]').click();
    await page.locator('.inv-row[data-id="soba"] [data-act="dec"]').click();
    await page.locator('.inv-row[data-id="soba"] [data-act="dec"]').click(); // 4 -> 2 (기준 3)
    assert.strictEqual(await page.locator('.inv-row[data-id="soba"] .inv-tile-tag.short').innerText(), '만들기');
    assert.strictEqual(await page.locator('.inv-foot-note').innerText(), '고친 품목 3개');
    assert.strictEqual(await page.locator('[data-act="zone-save"]').innerText(), '나머지 1개는 그대로 두고 저장');
    await page.locator('.inv-row[data-id="salmon"]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(OUT, 'prep-1-check.png'), fullPage: false });
    await page.locator('[data-act="zone-back"]').click();
    await zone(page, '냉장고');
    await page.locator('.inv-row[data-id="onion"] [data-act="tile"]').click();
    assert.strictEqual(await page.locator('.inv-row[data-id="onion"] [data-act="setup"]').count(), 1);

    // 점검 탭에서 바로: 개수 품목을 남은 양으로 바꾸기 (비밀번호 없이)
    await page.locator('.inv-row[data-id="onion"] [data-act="setup"]').click();
    await page.waitForSelector('#inv-quick-form');
    assert.ok(!(await page.locator('#password-modal').isVisible()), 'setup from check tab needs no admin password');
    await page.locator('#inv-quick-form .inv-seg label:has-text("남은 양")').click();
    await page.fill('#inv-quick-slots .inv-slot-edit-row:nth-child(1) [data-f="name"]', '1/3 밧드 · 냉장고');
    await page.locator('#inv-quick-form button[type="submit"]').click();
    await page.waitForSelector('.inv-row[data-id="onion"].inv-lvl-row');
    const onion = await store(page, 'inventory', 'onion');
    assert.strictEqual(onion.measure, 'level');
    assert.deepStrictEqual(onion.slots.map(x => x.name), ['1/3 밧드 · 냉장고']);
    assert.ok(Object.values(await store(page, 'inventoryLogs')).some(l => l.type === 'setup' && l.itemId === 'onion' && l.empName === '박준호'));
    // 준비 재료 새로 추가
    await page.locator('[data-act="add-prep"]').click();
    await page.waitForSelector('#inv-quick-form [name="name"]');
    await page.fill('#inv-quick-form [name="name"]', '와사비 마요');
    await page.selectOption('#inv-quick-form [name="location"]', '__new__');
    await page.fill('#inv-quick-form [name="newLocation"]', '토핑 냉장고');
    await page.locator('#inv-quick-form .inv-seg label:has-text("조리 완료")').click();
    assert.ok((await page.locator('#inv-quick-form [data-help="stage"]').innerText()).includes('인수인계로 넘길지'));
    await page.locator('#inv-quick-form .inv-seg-4').evaluate(e => e.scrollIntoView({ block: 'start' }));
    await page.waitForTimeout(3300);
    await page.screenshot({ path: path.join(OUT, 'prep-7-stage-help.png') });
    await page.fill('#inv-quick-slots .inv-slot-edit-row:nth-child(1) [data-f="name"]', '1/6 밧드');
    await page.click('#inv-quick-slot-add');
    await page.fill('#inv-quick-slots .inv-slot-edit-row:nth-child(2) [data-f="name"]', '1/9 밧드 · 여분');
    await page.waitForTimeout(3300);
    await page.screenshot({ path: path.join(OUT, 'prep-5-quick-add.png') });
    await page.locator('#inv-quick-form button[type="submit"]').click();
    await page.waitForTimeout(200);
    const wasabi = Object.values(await store(page, 'inventory')).find(i => i.name === '와사비 마요');
    assert.ok(wasabi && wasabi.measure === 'level' && wasabi.stage === 'ready' && wasabi.location === '토핑 냉장고');
    assert.deepStrictEqual((await store(page, 'settings', 'inventoryConfig')).locations, ['냉장고', '준비 재료', '토핑 냉장고'], 'new location saved to settings');
    assert.deepStrictEqual(wasabi.slots.map(x => [x.name, x.spare]), [['1/6 밧드', false], ['1/9 밧드 · 여분', true]]);
    // 원래대로 되돌리기 (아래 검증을 위해)
    await page.evaluate(() => { const F = window.__fake; const id = Object.keys(F.store.inventory).find(k => F.store.inventory[k].name === '와사비 마요'); delete F.store.inventory[id]; F.write('inventory', 'onion', { measure: 'count' }); });
    await page.waitForTimeout(150);

    // 새로고침해도 고른 단계 유지
    await page.reload();
    await seed(page);
    await page.evaluate(() => document.getElementById('view-inventory-btn').click());
    await page.waitForSelector('#inv-pane-check .inv-zone');
    await page.waitForTimeout(200);
    assert.ok((await page.locator('.inv-zone', { hasText: '준비 재료' }).innerText()).includes('이어서 하기'));
    await zone(page, '준비 재료');
    assert.strictEqual(await lvl(page, 'salmon', 's2', 1).getAttribute('aria-checked'), 'true');

    // 구역 저장 → 조리 완료 재료 인수인계 추천
    await page.locator('[data-act="zone-save"]').click();
    await page.waitForSelector('.inv-ho');
    const inv = await store(page, 'inventory');
    assert.deepStrictEqual(inv.salmon.slots.map(s => s.level), [3, 1]);
    assert.ok(inv.salmon.slots[0].madeAt, 'madeAt preserved');
    assert.deepStrictEqual(inv.pasta.slots.map(s => s.level), [0]);
    assert.strictEqual(inv.soba.quantity, 2);
    assert.ok(inv.soba.orderState !== 'needed', 'in-house item must not go to order list');
    assert.strictEqual(await page.locator('#inv-order-badge').isVisible(), false);
    const hoRows = await page.locator('.inv-ho-row').allInnerTexts();
    assert.strictEqual(hoRows.length, 2);
    assert.ok((await page.locator('.inv-ho-preview').innerText()).includes('조리된 파스타면 (지금 없음)'));
    make = await page.locator('.inv-make-row').evaluateAll(rs => rs.map(r => r.dataset.item + '|' + r.dataset.slot));
    assert.deepStrictEqual(make.sort(), ['cabbage|x', 'pasta|a', 'salmon|s2', 'soba|']);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(OUT, 'prep-2-after-check.png') });
    await page.locator('[data-act="ho-post"]').click();
    await page.waitForTimeout(150);
    const hos = Object.values(await store(page, 'handovers'));
    assert.strictEqual(hos.length, 1);
    assert.strictEqual(hos[0].source, 'inventoryCheck');
    assert.strictEqual(hos[0].empName, '박준호');
    assert.deepStrictEqual(hos[0].makeItems.map(e => e.itemId + '|' + e.slotId), ['pasta|a', 'soba|']);
    assert.ok(hos[0].content.includes('메밀면 (지금 2/3)'));

    // 지금 만들 것: 연어 손질 만들었음 → 가득
    await page.locator('.inv-make-row[data-item="salmon"] [data-act="made"]').click();
    await page.waitForTimeout(200);
    const sal = await store(page, 'inventory', 'salmon');
    assert.strictEqual(sal.slots[1].level, 4);
    assert.ok(sal.slots[1].madeAt && sal.slots[1].madeAt.ms > Date.now() - 5000);
    assert.ok(Object.values(await store(page, 'inventoryLogs')).some(l => l.type === 'made' && l.empName === '박준호' && l.slotName === '손질 (밧드)'));

    // 두 번째 점검: 이미 인수인계에 있는 재료는 다시 추천하지 않음
    await zone(page, '준비 재료');
    await lvl(page, 'pasta', 'a', 0).click();
    await page.locator('[data-act="zone-save"]').click();
    await page.waitForSelector('.inv-summary');
    await page.waitForTimeout(150);
    assert.strictEqual(await page.locator('.inv-ho').count(), 0, 'no duplicate handover suggestion');

    // 인수인계 화면: 파스타면 만들었음 → 재고도 가득
    await page.evaluate(() => document.getElementById('view-handover-btn').click());
    await page.waitForSelector('.ho-make-row button');
    await page.locator('.ho-make-row button[data-item="pasta"]').first().click();
    await page.waitForSelector('#inv-made-emp');
    assert.strictEqual(await page.locator('#inv-made-emp').inputValue(), 'e2');
    await page.selectOption('#inv-made-emp', 'e1');
    await page.click('#inv-made-save');
    await page.waitForTimeout(250);
    assert.strictEqual((await store(page, 'inventory', 'pasta')).slots[0].level, 4);
    const ho = Object.values(await store(page, 'handovers'))[0];
    assert.strictEqual(ho.made['pasta|a'].by, '김서연');
    assert.ok((await page.locator('.ho-make-done').first().innerText()).includes('김서연'));
    await page.waitForTimeout(3300); // 토스트가 사라진 뒤 캡처
    await page.locator('.ho-make').first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(OUT, 'prep-3-handover.png') });

    // 품목 관리: 남은 양 품목 추가
    await page.evaluate(() => document.getElementById('view-inventory-btn').click());
    await page.locator('.inv-tab[data-tab="manage"]').click();
    await page.waitForSelector('#password-modal', { state: 'visible' });
    await page.fill('#salary-password-input', '1234');
    await page.click('#confirm-password-btn');
    await page.waitForSelector('#inv-manage-body .inv-manage-row');
    assert.strictEqual(await page.locator('.inv-manage-row[data-id="salmon"] .inv-manage-lv').innerText(), '¾ · 가득');
    await page.locator('.inv-manage-row[data-id="cabbage"]').click();
    await page.waitForSelector('#inv-slot-edit .inv-slot-edit-row');
    assert.strictEqual(await page.locator('#inv-slot-edit .inv-slot-edit-row').count(), 2);
    assert.ok(!(await page.locator('#inv-edit-form [name="threshold"]').isVisible()), 'count fields hidden');
    assert.ok(!(await page.locator('#inv-edit-form [name="purchaseSite"]').isVisible()), 'purchase hidden for in-house');
    await page.waitForTimeout(3200);
    await page.locator('#inv-slot-edit').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(OUT, 'prep-4-edit.png') });
    await page.locator('#inv-modal [data-close]').first().click();

    await page.click('#inv-add-item-btn');
    await page.fill('#inv-edit-form [name="name"]', '와사비 마요');
    await page.locator('#inv-edit-form .inv-seg label:has-text("준비 재료")').click();
    await page.locator('#inv-edit-form .inv-seg label:has-text("남은 양")').click();
    await page.fill('#inv-slot-edit .inv-slot-edit-row:nth-child(1) [data-f="name"]', '1/6 밧드');
    await page.click('#inv-slot-add');
    assert.ok(await page.locator('#inv-slot-edit .inv-slot-edit-row:nth-child(2) [data-f="spare"]').isChecked(), 'second slot defaults to spare');
    await page.fill('#inv-slot-edit .inv-slot-edit-row:nth-child(2) [data-f="name"]', '1/9 밧드 · 포케 냉장고');
    await page.locator('#inv-edit-form button[type="submit"]').click();
    await page.waitForTimeout(150);
    const added = Object.values(await store(page, 'inventory')).find(i => i.name === '와사비 마요');
    assert.ok(added, 'added');
    assert.strictEqual(added.measure, 'level');
    assert.strictEqual(added.stage, 'prep');
    assert.deepStrictEqual(added.slots.map(s => [s.name, s.spare, s.minLevel]), [['1/6 밧드', false, 1], ['1/9 밧드 · 포케 냉장고', true, 0]]);

    // 위치·점검 설정: [추가]를 안 누르고 저장해도 입력한 위치가 저장된다
    await page.click('#inv-settings-btn');
    await page.waitForSelector('#inv-set-loc');
    await page.fill('#inv-set-loc', '포케 냉장고');
    await page.click('#inv-set-save');
    await page.waitForTimeout(150);
    assert.ok((await store(page, 'settings', 'inventoryConfig')).locations.includes('포케 냉장고'));
    // 품목 관리 편집에서도 새 위치 바로 추가
    await page.locator('.inv-manage-row[data-id="soba"]').click();
    await page.waitForSelector('#inv-edit-form');
    await page.selectOption('#inv-edit-form [name="location"]', '__new__');
    assert.ok(await page.locator('#inv-edit-form [name="newLocation"]').isVisible());
    await page.fill('#inv-edit-form [name="newLocation"]', '면 냉장고');
    await page.locator('#inv-edit-form button[type="submit"]').click();
    await page.waitForTimeout(200);
    assert.strictEqual((await store(page, 'inventory', 'soba')).location, '면 냉장고');
    assert.ok((await store(page, 'settings', 'inventoryConfig')).locations.includes('면 냉장고'));

    await browser.close();
    server.close();
    const real = errors.filter(e => !/favicon|Failed to load resource|ServiceWorker|updatePresetSelects/i.test(e));
    if (real.length) { console.error('Console errors:\n' + real.join('\n')); process.exit(1); }
    console.log('PREP E2E OK, screenshots in', OUT);
})().catch(e => { console.error(e); process.exit(1); });
