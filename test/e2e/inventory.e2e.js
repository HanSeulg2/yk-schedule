// 실행: node test/e2e/inventory.e2e.js [스크린샷 폴더]
// 정적 서버 + 가짜 Firebase로 재고관리 화면을 검증한다. 운영 Firestore에 접속하지 않는다.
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

const DAY = 86400000;
async function seed(page) {
    await page.evaluate((DAY) => {
        const F = window.__fake; const now = Date.now();
        const ymd = (off) => { const d = new Date(now + off * DAY); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
        F.seed('settings', 'admin', { password: '1234' });
        F.seed('employees', 'e1', { name: '김민지', pin: '0000' });
        F.seed('employees', 'e2', { name: '박준호', pin: '0000' });
        F.seed('settings', 'inventoryCategories', { list: ['야채', '소스', '고기', '용기'] });
        F.seed('settings', 'inventoryConfig', { checksPerDay: 2, locations: ['냉장고', '냉동고', '창고'] });
        const items = [
            ['onion', { name: '양파', category: '야채', location: '냉장고', quantity: 6, threshold: 5, unit: '개', trackMode: 'fresh', receivedAt: new F.Ts(now - DAY), expiryDate: ymd(1) }],
            ['salmon', { name: '손질 연어', category: '고기', location: '냉장고', quantity: 2, threshold: 2, unit: '팩', trackMode: 'fresh', openedAt: new F.Ts(now - 2 * DAY), shelfLifeDays: 3, expiryDate: ymd(3) }],
            ['garlic', { name: '다진마늘', category: '야채', location: '냉장고', quantity: 4, threshold: 3, unit: '통' }],
            ['chicken', { name: '닭가슴살', category: '고기', location: '냉동고', quantity: 12, threshold: 10, unit: '팩', purchaseSite: '영칼', purchaseUrl: 'https://example.com/youngkcal' }],
            ['stock', { name: '치킨스톡', category: '소스', location: '창고', quantity: 3, threshold: 2, purchaseSite: '영칼' }],
            ['rice', { name: '쌀 20kg', category: '', location: '창고', quantity: 2, threshold: 1, purchaseType: 'search', searchKeyword: '쌀 20kg', lastPurchase: { site: '○○몰', price: 52000 } }],
            ['bag', { name: '배달봉투 (중)', category: '용기', location: '', quantity: 150, threshold: 100, isOrdered: true }],
            ['xss', { name: '<b>"테스트"</b> 소스', category: '소스', location: '', quantity: 1, threshold: 0 }],
        ];
        items.forEach(([id, d], i) => F.seed('inventory', id, { ...d, createdAt: new F.Ts(now - (100 - i) * 1000) }));
    }, DAY);
}

const qtyInput = (page, id) => page.locator(`#inv-pane-check .inv-row[data-id="${id}"] input[data-act="qty"]`);
const tile = (page, id) => page.locator(`#inv-pane-check .inv-row[data-id="${id}"] [data-act="tile"]`).click();
const zone = async (page, title) => {
    await page.locator('#inv-pane-check .inv-zone', { hasText: title }).first().click();
    await page.waitForSelector('#inv-pane-check .inv-tiles');
};
const rowBtn = (page, id, act) => page.locator(`#inv-pane-check .inv-row[data-id="${id}"] [data-act="${act}"]`);
const store = (page, coll, id) => page.evaluate(([c, i]) => JSON.parse(JSON.stringify(window.__fake.store[c] && (i ? window.__fake.store[c][i] : window.__fake.store[c]))), [coll, id]);

async function openInventory(page) {
    await page.evaluate(() => document.getElementById('view-inventory-btn').click());
    await page.waitForSelector('#inv-pane-check .inv-zone');
}

(async () => {
    const server = await serve();
    const base = `http://localhost:${server.address().port}/`;
    const browser = await chromium.launch();
    const errors = [];

    async function newPage(viewport, scale) {
        const ctx = await browser.newContext({ viewport, deviceScaleFactor: scale, serviceWorkers: 'block', hasTouch: viewport.width < 800 });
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
        return page;
    }

    // ---------- 모바일 ----------
    const page = await newPage({ width: 390, height: 844 }, 2);
    await openInventory(page);
    await page.waitForTimeout(200);

    // 구역 목록: 위치 순서 > 분류 > 기타
    const zoneNames = await page.locator('#inv-pane-check .inv-zone-name').allInnerTexts();
    assert.deepStrictEqual(zoneNames, ['냉장고', '냉동고', '창고', '소스', '용기']);
    assert.ok((await page.locator('.inv-zone-today h3').innerText()).includes('5곳 중 0곳'));
    assert.ok((await page.locator('.inv-exp-alert').innerText()).includes('1개'));
    assert.ok((await page.locator('.inv-zone', { hasText: '냉장고' }).first().innerText()).includes('유통기한 임박 1'));
    await page.screenshot({ path: path.join(OUT, '1-check-mobile.png') });

    // escape: 이름의 태그가 글자로 보여야 함
    await zone(page, '소스');
    assert.strictEqual(await page.locator('#inv-pane-check b:has-text("테스트")').count(), 0, 'html in item name must be escaped');
    assert.ok((await page.locator('#inv-pane-check').innerText()).includes('<b>"테스트"</b> 소스'));
    await page.locator('[data-act="zone-back"]').click();

    // 냉장고 구역: 타일로 보이고, 줄어든 것만 고친다
    await zone(page, '냉장고');
    assert.deepStrictEqual(await page.locator('.inv-tiles .inv-row').evaluateAll(rs => rs.map(r => r.dataset.id)), ['onion', 'salmon', 'garlic']);
    assert.ok(await page.locator('.inv-row[data-id="onion"]').evaluate(e => e.classList.contains('is-expiring')));
    assert.strictEqual(await page.locator('.inv-row[data-id="onion"] .inv-exp.danger').innerText(), '유통기한 D-1');
    assert.ok(await page.locator('.inv-row[data-id="salmon"]').evaluate(e => e.classList.contains('is-expiry-warn')));
    assert.strictEqual(await page.locator('[data-act="zone-save"]').innerText(), '모두 지난번 그대로 저장');
    // 점검자 없이 저장하면 막힌다
    await page.locator('[data-act="zone-save"]').click();
    assert.strictEqual(await page.evaluate(() => Object.keys(window.__fake.store.inventoryChecks || {}).length), 0, 'checker required');
    await page.selectOption('#inv-checker', 'e2');
    await tile(page, 'onion');
    await rowBtn(page, 'onion', 'dec').click();   // 6 -> 5
    await rowBtn(page, 'onion', 'dec').click();   // 5 -> 4 (기준 5 미만 → 부족)
    assert.ok(await page.locator('.inv-row[data-id="onion"]').evaluate(e => e.classList.contains('is-short') && e.classList.contains('is-open')));
    assert.strictEqual(await page.locator('.inv-row[data-id="onion"] .inv-tile-tag').innerText(), '부족');
    assert.strictEqual(await page.locator('[data-act="zone-save"]').innerText(), '나머지 2개는 그대로 두고 저장');

    // 입력 중 다른 기기에서 저장해도 세던 값 유지
    await qtyInput(page, 'onion').focus();
    await page.evaluate(() => window.__fake.write('inventory', 'onion', { quantity: 99 }));
    await page.waitForTimeout(100);
    assert.strictEqual(await qtyInput(page, 'onion').inputValue(), '4');
    await page.locator('.inv-round').click();
    await page.waitForTimeout(100);
    assert.strictEqual(await page.locator('.inv-row[data-id="onion"] .inv-tile-q b').innerText(), '4', 'draft wins over remote update');
    // 다른 타일을 펼치면 먼저 펼친 타일은 접힌다
    await tile(page, 'salmon');
    assert.strictEqual(await page.locator('.inv-row.is-open').count(), 1);

    // 새로고침해도 임시값 유지
    await page.reload();
    await seed(page);
    await page.evaluate(() => window.__fake.write('inventory', 'onion', { quantity: 99 }));
    await openInventory(page);
    await page.waitForTimeout(200);
    assert.ok((await page.locator('.inv-zone', { hasText: '냉장고' }).first().innerText()).includes('세던 중 1개'));
    await zone(page, '냉장고');
    assert.strictEqual(await page.locator('.inv-row[data-id="onion"] .inv-tile-q b').innerText(), '4');
    assert.strictEqual(await page.locator('#inv-checker').inputValue(), 'e2', 'checker remembered');
    await tile(page, 'salmon');
    await page.screenshot({ path: path.join(OUT, '2-check-in-progress-mobile.png') });

    // 개봉 버튼 → 즉시 저장
    await rowBtn(page, 'salmon', 'open').click();
    await page.waitForTimeout(100);
    const salmon = await store(page, 'inventory', 'salmon');
    assert.ok(salmon.openedAt && salmon.openedAt.ms > Date.now() - 5000, 'openedAt recorded');

    // 구역 저장: 안 건드린 품목은 지난번 수량 그대로
    await page.locator('[data-act="zone-save"]').click();
    await page.waitForSelector('.inv-summary');
    let inv = await store(page, 'inventory');
    assert.strictEqual(inv.onion.quantity, 4);
    assert.strictEqual(inv.onion.orderState, 'needed');
    assert.strictEqual(inv.onion.status, 'danger');
    assert.strictEqual(inv.garlic.quantity, 4);
    assert.strictEqual(inv.garlic.orderState, 'none');
    assert.strictEqual(inv.salmon.quantity, 2, 'untouched keeps quantity');
    assert.strictEqual(inv.chicken.quantity, 12, 'other zone untouched');
    let checks = Object.values(await store(page, 'inventoryChecks'));
    assert.strictEqual(checks.length, 1);
    assert.strictEqual(checks[0].checkerName, '박준호');
    assert.strictEqual(checks[0].zone, 'loc:냉장고');
    assert.strictEqual(checks[0].zoneTitle, '냉장고');
    assert.strictEqual(checks[0].round, 1);
    assert.deepStrictEqual(Object.keys(checks[0].counts).sort(), ['garlic', 'onion', 'salmon']);
    assert.ok((await page.locator('.inv-summary').innerText()).includes('냉장고 점검을 저장했습니다'));
    assert.ok((await page.locator('.inv-zone', { hasText: '냉장고' }).first().innerText()).includes('오늘 1/2회'));

    // 다음 구역으로 바로: 냉동고
    await page.locator('.inv-summary [data-act="zone"]').click();
    await page.waitForSelector('#inv-pane-check .inv-tiles');
    assert.strictEqual(await page.locator('.inv-zone-title').innerText(), '냉동고');
    await tile(page, 'chicken');
    await qtyInput(page, 'chicken').fill('8');      // 직접 입력 (기준 10 미만)
    assert.ok(await page.locator('.inv-row[data-id="chicken"]').evaluate(e => e.classList.contains('is-short')));
    await page.locator('[data-act="zone-save"]').click();
    await page.waitForSelector('.inv-summary');
    inv = await store(page, 'inventory');
    assert.strictEqual(inv.chicken.quantity, 8);
    assert.strictEqual(inv.chicken.orderState, 'needed');
    checks = Object.values(await store(page, 'inventoryChecks'));
    assert.strictEqual(checks.length, 2);
    await page.waitForFunction(() => document.getElementById('inv-order-badge').textContent === '2', null, { timeout: 2000 }).catch(() => {});
    assert.strictEqual(await page.locator('#inv-order-badge').innerText(), '2');
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(OUT, '3-check-done-mobile.png') });

    // 주문 탭
    await page.locator('[data-act="go-order"]').click();
    await page.waitForSelector('#inv-pane-order .inv-order-row');
    const orderHeads = await page.locator('#inv-pane-order .inv-group-head > span:first-child').allInnerTexts();
    assert.deepStrictEqual(orderHeads, ['영칼', '구매처 미지정', '주문함, 입고 대기']);
    assert.strictEqual(await page.locator('.inv-howto li').count(), 3);
    await page.screenshot({ path: path.join(OUT, '4-order-mobile.png') });

    await page.locator('#inv-pane-order .inv-order-row[data-id="chicken"] [data-act="ordered"]').click();
    await page.waitForSelector('#password-modal', { state: 'visible' });
    await page.fill('#salary-password-input', '1234');
    await page.click('#confirm-password-btn');
    await page.waitForTimeout(150);
    assert.strictEqual((await store(page, 'inventory', 'chicken')).orderState, 'ordered');
    await page.locator('#inv-pane-order .inv-order-row[data-id="chicken"] [data-act="receive"]').click();
    await page.waitForSelector('#inv-recv-qty');
    assert.strictEqual(await page.locator('#inv-recv-emp').inputValue(), 'e2', 'receiver defaults to saved name');
    await page.fill('#inv-recv-qty', '10');
    await page.fill('#inv-recv-price', '35000');
    await page.screenshot({ path: path.join(OUT, '5-receive-mobile.png') });
    await page.click('#inv-recv-save');
    await page.waitForTimeout(150);
    const ch = await store(page, 'inventory', 'chicken');
    assert.strictEqual(ch.quantity, 18);
    assert.strictEqual(ch.orderState, 'none');
    assert.strictEqual(ch.lastPurchase.site, '영칼');
    assert.strictEqual(ch.lastPurchase.price, 35000);
    const logs = Object.values(await store(page, 'inventoryLogs')).map(l => l.type).sort();
    assert.deepStrictEqual(logs, ['opened', 'ordered', 'received']);

    // 품목 관리 (이미 잠금 해제)
    await page.locator('.inv-tab[data-tab="manage"]').click();
    await page.waitForSelector('#inv-manage-body .inv-manage-row');
    await page.waitForTimeout(100);
    await page.screenshot({ path: path.join(OUT, '6-manage-mobile.png') });
    await page.locator('.inv-manage-row[data-id="rice"]').click();
    await page.waitForSelector('#inv-edit-form');
    assert.ok(await page.locator('#inv-edit-form [name="searchKeyword"]').isVisible());
    assert.ok(!(await page.locator('#inv-edit-form [name="purchaseSite"]').isVisible()));
    await page.screenshot({ path: path.join(OUT, '7-edit-mobile.png') });
    await page.locator('#inv-modal [data-close]').first().click();

    await page.click('#inv-add-item-btn');
    await page.fill('#inv-edit-form [name="name"]', '대파');
    await page.selectOption('#inv-edit-form [name="location"]', '냉장고');
    await page.fill('#inv-edit-form [name="threshold"]', '3');
    assert.ok(!(await page.locator('#inv-edit-form [name="expiryDate"]').isVisible()));
    await page.locator('#inv-edit-form .inv-seg label:has-text("신선 관리")').click();
    assert.ok(await page.locator('#inv-edit-form [name="expiryDate"]').isVisible());
    await page.fill('#inv-edit-form [name="expiryDate"]', '2030-01-02');
    await page.waitForTimeout(3500); // 토스트가 사라진 뒤 캡처
    await page.locator('#inv-edit-form .inv-seg').first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(OUT, '9-edit-fresh-mobile.png') });
    await page.locator('#inv-edit-form button[type="submit"]').click();
    await page.waitForTimeout(150);
    const added = Object.values(await store(page, 'inventory')).find(i => i.name === '대파');
    assert.ok(added && added.trackMode === 'fresh' && added.location === '냉장고' && added.threshold === 3 && added.orderState === 'none' && added.expiryDate === '2030-01-02');

    // 신선 품목 입고 시 유통기한 갱신
    await page.locator('.inv-manage-row[data-id="onion"]').click();
    await page.waitForSelector('#inv-edit-form');
    await page.locator('#inv-edit-form [data-act="receive"]').click();
    await page.waitForSelector('#inv-recv-exp');
    await page.fill('#inv-recv-qty', '3');
    await page.fill('#inv-recv-exp', '2030-02-03');
    await page.click('#inv-recv-save');
    await page.waitForTimeout(150);
    const on = await store(page, 'inventory', 'onion');
    assert.strictEqual(on.expiryDate, '2030-02-03');
    assert.strictEqual(on.quantity, 7);

    // ---------- PC ----------
    const desk = await newPage({ width: 1280, height: 860 }, 1);
    await openInventory(desk);
    await desk.waitForTimeout(200);
    await desk.screenshot({ path: path.join(OUT, '8-check-desktop.png') });

    // 입고 확인은 비밀번호 없이 직원 누구나
    await desk.locator('.inv-tab[data-tab="order"]').click();
    await desk.locator('#inv-pane-order .inv-order-row[data-id="bag"] [data-act="receive"]').click();
    await desk.waitForSelector('#inv-recv-qty');
    assert.ok(!(await desk.locator('#password-modal').isVisible()), 'receive must not ask admin password');
    await desk.fill('#inv-recv-qty', '50');
    await desk.click('#inv-recv-save');
    await desk.waitForTimeout(100);
    assert.strictEqual((await store(desk, 'inventory', 'bag')).quantity, 150, 'receiver name required');
    await desk.selectOption('#inv-recv-emp', 'e1');
    await desk.click('#inv-recv-save');
    await desk.waitForTimeout(150);
    assert.strictEqual((await store(desk, 'inventory', 'bag')).quantity, 200);
    const recvLog = Object.values(await store(desk, 'inventoryLogs')).find(l => l.type === 'received');
    assert.strictEqual(recvLog.empName, '김민지');

    await browser.close();
    server.close();
    const real = errors.filter(e => !/favicon|Failed to load resource|ServiceWorker|updatePresetSelects/i.test(e));
    if (real.length) { console.error('Console errors:\n' + real.join('\n')); process.exit(1); }
    console.log('E2E OK, screenshots in', OUT);
})().catch(e => { console.error(e); process.exit(1); });
