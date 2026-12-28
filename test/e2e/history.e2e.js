// 실행: node test/e2e/history.e2e.js [스크린샷 폴더]
// 점검 이력: 날짜별 목록, 펼치기(전 → 후), 더 보기, 날짜 고르기. 가짜 Firebase만 쓴다.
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

// 기준 시각을 고정해 자정·연도 경계에 흔들리지 않게 한다
const NOW = new Date(2026, 11, 28, 18, 30).getTime();
async function seed(page) {
    await page.evaluate((now) => {
        const F = window.__fake;
        const DAY = 86400000;
        const ymd = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
        F.seed('settings', 'admin', { password: '1234' });
        F.seed('employees', 'e1', { name: '김민지', pin: '0000' });
        F.seed('employees', 'e2', { name: '박준호', pin: '0000' });
        const zones = ['냉장고(상)', '냉장고(하)', '음료 냉장고', '신선식품', '냉동고(상)', '냉동고(하)', '포케냉장고', '배달 일회용품', '창고'];
        F.seed('settings', 'inventoryConfig', { checksPerDay: 1, locations: zones });
        F.seed('inventory', 'onion', { name: '양파', location: '냉장고(상)', quantity: 4, threshold: 5, unit: '개' });
        F.seed('inventory', 'cabbage', { name: '스리라차 양배추', location: '냉장고(상)', measure: 'level', stage: 'ready', slots: [{ id: 'a', name: '1/2 밧드', level: 2 }, { id: 'b', name: '포케냉장고 1/6 밧드', level: 1 }] });
        F.seed('inventory', 'sauce', { name: '간장 소스', location: '냉장고(상)', quantity: 3, threshold: 1, unit: '통' });
        // 오늘부터 5일치, 하루 9구역 = 45건
        for (let d = 0; d < 5; d++) {
            zones.forEach((z, i) => {
                const at = now - d * DAY - i * 7 * 60000;
                const first = i === 0;
                F.seed('inventoryChecks', `c${d}-${i}`, {
                    date: ymd(at), zone: 'loc:' + z, zoneTitle: z, round: 1, checkerName: d % 2 ? '김민지' : '박준호', checkedAt: new F.Ts(at),
                    counts: first ? {
                        onion: { name: '양파', before: 6, after: 4 },
                        cabbage: { name: '스리라차 양배추', levelsBefore: { a: 4, b: 1 }, levelsAfter: { a: 2, b: 1 } },
                        sauce: { name: '간장 소스', before: 3, after: 3 },
                        gone: { name: '<b>지운 품목</b>', before: 1, after: 2 },
                    } : { ['x' + i]: { name: '품목 ' + i, before: 2, after: 2 } },
                    shortageIds: first ? ['onion'] : [],
                });
            });
        }
        // 구역별 점검 이전의 기록 (구역 없음)
        F.seed('inventoryChecks', 'old', { date: '2026-12-10', round: 1, checkerName: '김민지', checkedAt: new F.Ts(new Date(2026, 11, 10, 21, 5).getTime()), counts: { onion: { name: '양파', before: 8, after: 7 } }, shortageIds: [] });
    }, NOW);
}

(async () => {
    const server = await serve();
    const browser = await chromium.launch();
    const errors = [];
    async function newPage(viewport, scale) {
        const ctx = await browser.newContext({ viewport, deviceScaleFactor: scale, serviceWorkers: 'block' });
        await ctx.route(/^https?:\/\/(?!localhost)/, route => {
            const u = route.request().url();
            if (u.includes('firebase-app-compat')) return route.fulfill({ contentType: 'application/javascript', body: FAKE });
            return route.fulfill({ contentType: u.endsWith('.css') || u.includes('fonts.googleapis') ? 'text/css' : 'application/javascript', body: '' });
        });
        await ctx.addInitScript(() => { try { localStorage.setItem('ykPwaInstallDismissedAt', String(Date.now())); } catch (e) {} });
        const page = await ctx.newPage();
        await page.clock.setFixedTime(NOW);
        page.on('pageerror', e => errors.push(String(e)));
        await page.goto(`http://localhost:${server.address().port}/`);
        await seed(page);
        await page.evaluate(() => document.getElementById('view-inventory-btn').click());
        await page.waitForSelector('#inv-pane-check .inv-zone');
        return page;
    }
    const historyReads = (page) => page.evaluate(() => window.__fake.reads.filter(r => r.coll === 'inventoryChecks').map(r => r.n));
    const heads = (page) => page.locator('#inv-history .inv-group-head').allInnerTexts().then(a => a.map(t => t.replace(/\s+/g, ' ').trim()));

    const page = await newPage({ width: 390, height: 844 }, 2);
    // 점검 탭(직원)에는 이력이 없고, 품목 관리(관리자 비밀번호)에서만 연다
    assert.ok(!(await page.locator('#inv-history-btn').isVisible()));
    await page.locator('.inv-tab[data-tab="manage"]').click();
    await page.waitForSelector('#password-modal', { state: 'visible' });
    await page.fill('#salary-password-input', '1234');
    await page.click('#confirm-password-btn');
    await page.waitForSelector('#inv-manage-body .inv-manage-row');
    assert.deepStrictEqual(await historyReads(page), [], '이력을 열기 전에는 점검 기록을 읽지 않는다');
    await page.screenshot({ path: path.join(OUT, 'history-0-entry.png') });

    await page.click('#inv-history-btn');
    await page.waitForSelector('.inv-hist-row');
    assert.ok(!(await page.locator('#inv-manage-items').isVisible()));
    assert.strictEqual(await page.locator('.inv-hist-row').count(), 30);
    assert.deepStrictEqual(await heads(page), ['오늘 12월 28일 (월) 9건', '12월 27일 (일) 9건', '12월 26일 (토) 9건', '12월 25일 (금)']);
    const first = page.locator('.inv-hist-row').first();
    const firstText = (await first.innerText()).replace(/\s+/g, ' ');
    ['18:30', '박준호', '냉장고(상), 4개 확인', '3개 바뀜', '부족 1'].forEach(s => assert.ok(firstText.includes(s), `${s} in ${firstText}`));
    await page.screenshot({ path: path.join(OUT, 'history-1-list.png') });

    // 펼치기: 전 → 후, 칸별 남은 양, 지워진 품목, 태그는 글자로
    await first.click();
    assert.strictEqual(await first.getAttribute('aria-expanded'), 'true');
    const lines = (await page.locator('.inv-hist-detail:visible li').allInnerTexts()).map(t => t.replace(/\s+/g, ' ').trim());
    assert.strictEqual(lines.length, 4);
    assert.ok(lines.some(l => l.includes('양파 부족') && /6개 → ?(에서)? ?4개/.test(l)), lines.join('|'));
    assert.ok(lines.some(l => l.includes('1/2 밧드 가득') && l.includes('½') && l.includes('포케냉장고 1/6 밧드 ¼')), lines.join('|'));
    assert.ok(lines.some(l => l.includes('<b>지운 품목</b>')));
    assert.ok(lines[3].includes('간장 소스') && lines[3].includes('3통') && !lines[3].includes('→'));
    await page.screenshot({ path: path.join(OUT, 'history-2-open.png') });

    // 다른 기기에서 수량이 바뀌어도 펼친 이력은 그대로이고 다시 읽지 않는다
    await page.evaluate(() => window.__fake.write('inventory', 'onion', { quantity: 9 }));
    await page.waitForTimeout(100);
    assert.strictEqual(await page.locator('.inv-hist-detail:visible').count(), 1);
    assert.deepStrictEqual(await historyReads(page), [30]);

    // 더 보기: 실패하면 읽은 데까지 남고, 다시 누르면 이어진다
    await page.evaluate(() => { window.__fake.failNextGet = true; });
    await page.locator('[data-act="hist-more"]').click();
    await page.waitForSelector('[data-act="hist-retry"]');
    assert.strictEqual(await page.locator('.inv-hist-row').count(), 30);
    await page.locator('[data-act="hist-retry"]').click();
    await page.waitForFunction(() => document.querySelectorAll('.inv-hist-row').length === 46);
    assert.deepStrictEqual((await heads(page)).slice(3), ['12월 25일 (금) 9건', '12월 24일 (목) 9건', '12월 10일 (목) 1건']);
    assert.strictEqual(await page.locator('[data-act="hist-more"]').count(), 0);
    assert.strictEqual(await page.locator('.inv-hist-detail:visible').count(), 1, '펼친 기록 유지');
    assert.ok((await page.locator('.inv-hist-row').last().innerText()).includes('전체 점검'));

    // 날짜 고르기
    await page.fill('#inv-history-date', '2026-12-27');
    await page.waitForFunction(() => document.querySelectorAll('.inv-hist-row').length === 9);
    assert.deepStrictEqual(await heads(page), ['12월 27일 (일) 9건']);
    assert.strictEqual(await page.locator('.inv-hist-time').first().innerText(), '18:30', '최신순');
    await page.fill('#inv-history-date', '2026-12-01');
    await page.waitForSelector('#inv-history .inv-empty');
    await page.click('#inv-history-all');
    await page.waitForFunction(() => document.querySelectorAll('.inv-hist-row').length === 30);

    // 돌아가기, 탭을 옮겼다 오면 품목 목록부터
    await page.click('#inv-history-back');
    assert.ok(await page.locator('.inv-manage-row').first().isVisible());
    await page.click('#inv-history-btn');
    await page.locator('.inv-tab[data-tab="check"]').click();
    await page.locator('.inv-tab[data-tab="manage"]').click();
    assert.ok(await page.locator('.inv-manage-row').first().isVisible());
    assert.ok(!(await page.locator('#inv-history').isVisible()));

    const small = await newPage({ width: 320, height: 640 }, 1);
    await small.locator('.inv-tab[data-tab="manage"]').click();
    await small.fill('#salary-password-input', '1234');
    await small.click('#confirm-password-btn');
    await small.click('#inv-history-btn');
    await small.locator('.inv-hist-row').first().click();
    assert.ok(await small.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), '좁은 폰에서 가로로 넘치지 않는다');
    await small.screenshot({ path: path.join(OUT, 'history-3-small.png') });

    await browser.close();
    server.close();
    const real = errors.filter(e => !/ServiceWorker/i.test(e));
    if (real.length) { console.error('Page errors:\n' + real.join('\n')); process.exit(1); }
    console.log('History E2E OK, screenshots in', OUT);
})().catch(e => { console.error(e); process.exit(1); });
