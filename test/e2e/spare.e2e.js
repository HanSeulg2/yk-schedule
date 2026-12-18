// 실행: node test/e2e/spare.e2e.js [스크린샷 폴더]
// 타이트 관리 품목의 예비 재고: 직원이 예비 만듦/다 씀, 예비 필요 알림, 품목 관리 설정. 가짜 Firebase만 사용한다.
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
        const F = window.__fake; const now = Date.now();
        F.seed('settings', 'admin', { password: '1234' });
        F.seed('employees', 'e1', { name: '김서연', pin: '0000' });
        F.seed('employees', 'e2', { name: '박준호', pin: '0000' });
        F.seed('settings', 'inventoryConfig', { checksPerDay: 1, locations: ['포케 냉장고', '작업대', '냉장고(하)', '냉동고(하)'] });
        const items = [
            ['avo', { name: '아보카도 (손질)', location: '포케 냉장고', measure: 'level', stage: 'prep', tight: true, spareAt: 1, backupId: 'ripe', slots: [{ id: 'm', name: '', level: 1, minLevel: 0 }] }],
            ['pasta', { name: '파스타 (조리)', location: '포케 냉장고', measure: 'level', stage: 'ready', tight: true, slots: [{ id: 'a', name: '', level: 2, minLevel: 0 }] }],
            ['salad', { name: '샌드위치 야채', location: '포케 냉장고', measure: 'level', stage: 'prep', slots: [{ id: 'a', name: '', level: 3, minLevel: 0 }] }],
            ['ripe', { name: '아보카도 (후숙중)', location: '작업대', quantity: 0, threshold: 3, unit: '개' }],
            ['thaw', { name: '해동 부채살', location: '냉장고(하)', quantity: 1, threshold: 2, unit: '팩', stage: 'prep', tight: true, backupId: 'frozen' }],
            ['frozen', { name: '부채살', location: '냉동고(하)', quantity: 2, threshold: 1, unit: '팩' }],
        ];
        items.forEach(([id, d], i) => F.seed('inventory', id, { ...d, createdAt: new F.Ts(now - (100 - i) * 1000) }));
    });
}
const store = (page, coll, id) => page.evaluate(([c, i]) => JSON.parse(JSON.stringify(window.__fake.store[c] && (i ? window.__fake.store[c][i] : window.__fake.store[c]))), [coll, id]);
const zone = async (page, title) => {
    await page.locator('#inv-pane-check .inv-zone', { hasText: title }).first().click();
    await page.waitForSelector('#inv-pane-check .inv-tiles');
};
const row = (page, id) => page.locator(`#inv-pane-check .inv-row[data-id="${id}"]`);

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

    // 구역 목록 맨 위: 예비가 필요해요 (주문 필요 먼저)
    const alertRows = await page.locator('.inv-spare-alert-row').allInnerTexts();
    assert.strictEqual(alertRows.length, 2);
    assert.ok(alertRows[0].includes('아보카도 (손질)') && alertRows[0].includes('주문 필요') && alertRows[0].includes('아보카도 (후숙중) 없음'), alertRows[0]);
    assert.ok(alertRows[1].includes('해동 부채살') && alertRows[1].includes('꺼내서 준비') && alertRows[1].includes('부채살 2팩 있음'), alertRows[1]);
    assert.ok((await page.locator('.inv-zone', { hasText: '포케 냉장고' }).innerText()).includes('예비 필요 1'));
    await page.screenshot({ path: path.join(OUT, 'spare-1-list.png') });

    // 포케 냉장고: 타이트 품목에만 예비 칸
    await zone(page, '포케 냉장고');
    await page.selectOption('#inv-checker', 'e2');
    assert.strictEqual(await row(page, 'salad').locator('.inv-spare-box').count(), 0, 'not tight → no spare box');
    assert.ok((await row(page, 'avo').locator('.inv-flag.need').allInnerTexts()).includes('예비 필요'));
    assert.ok((await row(page, 'avo').locator('.inv-spare-box').innerText()).includes('예비 없음'));
    assert.ok((await row(page, 'pasta').locator('.inv-spare-box').innerText()).includes('¼ 이하면 예비 확인'));
    // ½ → ¼ 로 고르면 바로 예비 필요
    await row(page, 'pasta').locator('[data-lv="1"]').click();
    assert.ok((await row(page, 'pasta').locator('.inv-flag.need').allInnerTexts()).includes('예비 필요'));

    // 예비 만듦: 얼마나 · 어디에 · 누가 (점검자와 다른 사람 선택)
    await row(page, 'pasta').locator('[data-act="spare-add"]').click();
    await page.waitForSelector('#inv-spare-form');
    assert.ok(!(await page.locator('#password-modal').isVisible()), 'no admin password for spare');
    assert.ok(await page.locator('#inv-spare-form input[name="by"][value="e2"]').isChecked(), 'checker preselected');
    await page.locator('#inv-spare-form label:has-text("1/3 밧드")').click();
    await page.locator('#inv-spare-form fieldset:has-text("어디에") label:has-text("작업대")').click();
    await page.locator('#inv-spare-form label:has-text("김서연")').click();
    await page.screenshot({ path: path.join(OUT, 'spare-2-make.png') });
    await page.locator('#inv-spare-form button[type="submit"]').click();
    await page.waitForTimeout(200);
    let pasta = await store(page, 'inventory', 'pasta');
    assert.strictEqual(pasta.spares.length, 1);
    assert.deepStrictEqual([pasta.spares[0].amount, pasta.spares[0].place, pasta.spares[0].by], ['1/3 밧드', '작업대', '김서연']);
    assert.deepStrictEqual(pasta.slots.map(s => s.level), [2], 'spare does not touch stock');
    assert.ok(Object.values(await store(page, 'inventoryLogs')).some(l => l.type === 'spare-made' && l.empName === '김서연' && l.itemId === 'pasta'));
    assert.ok((await row(page, 'pasta').locator('.inv-spare-chip').innerText()).includes('1/3 밧드'));
    assert.ok(!(await row(page, 'pasta').locator('.inv-flag.need').allInnerTexts()).includes('예비 필요'), 'spare covers it');
    // 직접 입력
    await row(page, 'avo').locator('[data-act="spare-add"]').click();
    await page.waitForSelector('#inv-spare-form');
    await page.locator('#inv-spare-form label:has-text("직접 입력")').click();
    await page.fill('#inv-spare-form [name="amountCustom"]', '반 통');
    await page.locator('#inv-spare-form button[type="submit"]').click();
    await page.waitForTimeout(200);
    assert.strictEqual((await store(page, 'inventory', 'avo')).spares[0].amount, '반 통');
    await page.waitForTimeout(3300); // 토스트가 사라진 뒤 캡처
    await page.locator('.inv-row[data-id="avo"]').evaluate(e => e.scrollIntoView({ block: 'start' }));
    await page.screenshot({ path: path.join(OUT, 'spare-3-zone.png') });

    // 다 씀 → 지움
    await row(page, 'pasta').locator('[data-act="spare-del"]').click();
    await page.waitForSelector('#confirm-modal', { state: 'visible' });
    await page.locator('#ok-confirm-btn').click();
    await page.waitForTimeout(200);
    pasta = await store(page, 'inventory', 'pasta');
    assert.strictEqual(pasta.spares.length, 0);
    assert.ok(Object.values(await store(page, 'inventoryLogs')).some(l => l.type === 'spare-used' && l.itemId === 'pasta' && l.empName === '박준호'));
    // 설정 버튼은 여전히 없음
    assert.strictEqual(await page.locator('#inv-pane-check [data-act="setup"]').count(), 0);

    // 개수 품목: 펼치면 연결 품목 재고가 보인다
    await page.locator('[data-act="zone-back"]').click();
    await zone(page, '냉장고(하)');
    assert.ok((await row(page, 'thaw').locator('.inv-tile-face').innerText()).includes('예비 필요'));
    await row(page, 'thaw').locator('[data-act="tile"]').click();
    assert.ok((await row(page, 'thaw').locator('.inv-spare-box').innerText()).includes('냉동고(하) 부채살 2팩'));
    await page.locator('[data-act="zone-back"]').click();

    // 주문 탭에도 같은 알림
    await page.locator('.inv-tab[data-tab="order"]').click();
    await page.waitForSelector('#inv-pane-order .inv-spare-alert');
    assert.ok((await page.locator('#inv-pane-order .inv-spare-alert').innerText()).includes('해동 부채살'));
    await page.screenshot({ path: path.join(OUT, 'spare-4-order.png') });

    // 품목 관리: 타이트 관리 켜기 + 기준 + 연결 품목
    await page.locator('.inv-tab[data-tab="manage"]').click();
    await page.waitForSelector('#password-modal', { state: 'visible' });
    await page.fill('#salary-password-input', '1234');
    await page.click('#confirm-password-btn');
    await page.waitForSelector('#inv-manage-body .inv-manage-row');
    await page.locator('.inv-manage-row[data-id="salad"]').click();
    await page.waitForSelector('#inv-edit-form');
    assert.ok(!(await page.locator('#inv-edit-form [name="spareAt"]').isVisible()), 'hidden until tight');
    await page.locator('#inv-edit-form [name="tight"]').check();
    assert.ok(await page.locator('#inv-edit-form [name="spareAt"]').isVisible());
    await page.selectOption('#inv-edit-form [name="spareAt"]', '2');
    await page.selectOption('#inv-edit-form [name="backupId"]', 'ripe');
    await page.waitForTimeout(3300);
    await page.locator('#inv-edit-form .inv-tight').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(OUT, 'spare-5-edit.png') });
    await page.locator('#inv-edit-form button[type="submit"]').click();
    await page.waitForTimeout(200);
    const salad = await store(page, 'inventory', 'salad');
    assert.deepStrictEqual([salad.tight, salad.spareAt, salad.backupId], [true, 2, 'ripe']);
    assert.deepStrictEqual(salad.slots.map(s => s.level), [3], 'slots kept');

    await browser.close();
    server.close();
    const real = errors.filter(e => !/favicon|Failed to load resource|ServiceWorker|updatePresetSelects/i.test(e));
    if (real.length) { console.error('Console errors:\n' + real.join('\n')); process.exit(1); }
    console.log('SPARE E2E OK, screenshots in', OUT);
})().catch(e => { console.error(e); process.exit(1); });
