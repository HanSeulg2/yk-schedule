// 재고관리 순수 로직 (브라우저: window.YKInvCore, Node: module.exports)
(function (root) {
    const DAY = 86400000;

    function toMillis(ts) {
        if (!ts) return null;
        if (typeof ts === 'number') return ts;
        if (typeof ts.toMillis === 'function') return ts.toMillis();
        if (ts instanceof Date) return ts.getTime();
        return null;
    }

    function escapeHtml(s) {
        if (s === undefined || s === null) return '';
        return String(s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function normalizeItem(raw) {
        const r = raw || {};
        let orderState = r.orderState;
        if (orderState !== 'none' && orderState !== 'needed' && orderState !== 'ordered') {
            orderState = r.isOrdered ? 'ordered' : 'none';
        }
        return {
            ...r,
            id: r.id,
            name: r.name || '(이름 없음)',
            category: r.category || '',
            location: r.location || '',
            unit: r.unit || '',
            quantity: Number.isFinite(r.quantity) ? r.quantity : (parseInt(r.quantity, 10) || 0),
            threshold: Number.isFinite(r.threshold) ? r.threshold : (parseInt(r.threshold, 10) || 0),
            trackMode: r.trackMode === 'fresh' ? 'fresh' : 'count',
            shelfLifeDays: Number.isFinite(r.shelfLifeDays) && r.shelfLifeDays > 0 ? r.shelfLifeDays : null,
            purchaseType: r.purchaseType === 'search' ? 'search' : 'fixed',
            purchaseSite: r.purchaseSite || '',
            purchaseUrl: r.purchaseUrl || '',
            searchKeyword: r.searchKeyword || '',
            orderState,
            memo: r.memo || '',
            expiryDate: /^\d{4}-\d{2}-\d{2}$/.test(r.expiryDate || '') ? r.expiryDate : '',
            measure: r.measure === 'level' ? 'level' : 'count',
            stage: STAGES.includes(r.stage) ? r.stage : '',
            slots: normalizeSlots(r),
            tight: !!r.tight,
            spareAt: clampInt(r.spareAt, 0, MAX_LEVEL - 1, 1),
            backupId: r.backupId ? String(r.backupId) : '',
            spares: normalizeSpares(r.spares),
        };
    }

    // ---------- 준비 재료 잔량 (measure: 'level') ----------
    const STAGES = ['raw', 'prep', 'ready', 'product'];
    const STAGE_LABEL = { raw: '원재료·물류', prep: '준비 재료', ready: '조리 완료', product: '완제품' };
    const LEVEL_LABELS = ['없음', '¼', '½', '¾', '가득'];
    const MAX_LEVEL = 4;
    const clampInt = (v, lo, hi, dflt) => {
        const n = parseInt(v, 10);
        return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
    };
    let slotSeq = 0;
    function newSlotId() {
        slotSeq++;
        return 's' + Date.now().toString(36) + slotSeq.toString(36) + Math.random().toString(36).slice(2, 5);
    }

    function normalizeSlots(r) {
        const raw = Array.isArray(r.slots) ? r.slots : [];
        const slots = raw.filter(x => x && typeof x === 'object').map((x, i) => {
            const spare = !!x.spare;
            return {
                id: x.id ? String(x.id) : 'slot' + i,
                name: String(x.name || '').trim(),
                spare,
                minLevel: clampInt(x.minLevel, 0, MAX_LEVEL - 1, spare ? 0 : 1),
                level: clampInt(x.level, 0, MAX_LEVEL, 0),
                madeAt: x.madeAt || null,
            };
        });
        if (r.measure === 'level' && !slots.length) {
            slots.push({ id: 'slot0', name: '', spare: false, minLevel: 1, level: 0, madeAt: null });
        }
        return slots;
    }

    function levelLabel(n) { return LEVEL_LABELS[clampInt(n, 0, MAX_LEVEL, 0)]; }
    function isInHouse(it) { return it.stage === 'prep' || it.stage === 'ready'; }
    function slotNeeds(slot) { return slot.level <= slot.minLevel; }
    function slotTitle(it, slot) {
        if (!slot) return it.name;
        return slot.name ? `${it.name} · ${slot.name}` : it.name;
    }

    // 지금 만들어야 하는 것 (칸 단위). 개수 방식의 준비/조리 완료 품목은 기준 미달이면 포함
    function makeEntries(it) {
        const out = [];
        if (it.measure === 'level') {
            it.slots.forEach(sl => {
                if (!slotNeeds(sl)) return;
                out.push({
                    itemId: it.id, slotId: sl.id, name: it.name, slotName: sl.name, spare: sl.spare,
                    level: sl.level, levelText: levelLabel(sl.level), stage: it.stage,
                });
            });
        } else if (isInHouse(it) && it.quantity < it.threshold) {
            out.push({
                itemId: it.id, slotId: '', name: it.name, slotName: '', spare: false,
                level: null, levelText: `${it.quantity}/${it.threshold}`, stage: it.stage,
            });
        }
        return out;
    }
    function makeList(items) {
        const out = [];
        items.slice().sort(byCreated).forEach(it => { out.push(...makeEntries(it)); });
        return out;
    }

    function applyMade(item, slotId, madeAt) {
        return item.slots.map(sl => (sl.id === slotId ? { ...sl, level: MAX_LEVEL, madeAt } : { ...sl }));
    }

    const entryKey = (e) => `${e.itemId}|${e.slotId || ''}`;
    // 아직 아무도 확인하지 않은 인수인계에 (만들었음 처리 안 된 채로) 있는 것은 다시 추천하지 않는다
    function filterNewSuggestions(suggestions, handovers) {
        const open = new Set();
        (handovers || []).forEach(h => {
            if (h.checkedBy && h.checkedBy.length) return;
            const made = h.made || {};
            (h.makeItems || []).forEach(e => { const k = entryKey(e); if (!made[k]) open.add(k); });
        });
        return suggestions.filter(e => !open.has(entryKey(e)));
    }

    function slotAgeInfo(item, slot, nowMs) {
        const made = slot ? toMillis(slot.madeAt) : null;
        if (made === null) return null;
        const n = dayNumber(made, nowMs);
        let level = 'ok';
        if (item.shelfLifeDays) {
            if (n > item.shelfLifeDays) level = 'danger';
            else if (n === item.shelfLifeDays) level = 'warn';
        }
        return { label: `만든 지 ${n}일째`, level };
    }

    function legacyFields(orderState, qty, threshold) {
        if (orderState === 'ordered') return { isOrdered: true, status: 'ordered' };
        if (orderState === 'needed' || qty < threshold) return { isOrdered: false, status: 'danger' };
        return { isOrdered: false, status: 'good' };
    }

    function byCreated(a, b) {
        const ta = toMillis(a.createdAt), tb = toMillis(b.createdAt);
        if (ta !== null && tb !== null && ta !== tb) return ta - tb;
        return String(a.name).localeCompare(String(b.name), 'ko');
    }

    // 점검 화면 그룹: 보관 위치 > 분류 > 기타. 위치 순서는 locations 설정 순서.
    function groupForCheck(items, locations) {
        const locOrder = Array.isArray(locations) ? locations : [];
        const groups = new Map();
        items.forEach(it => {
            let key, title, rank;
            if (it.location) {
                key = 'loc:' + it.location; title = it.location;
                const i = locOrder.indexOf(it.location);
                rank = i >= 0 ? i : 500;
            } else if (it.category) {
                key = 'cat:' + it.category; title = it.category; rank = 1000;
            } else {
                key = 'etc'; title = '기타'; rank = 2000;
            }
            if (!groups.has(key)) groups.set(key, { key, title, rank, items: [] });
            groups.get(key).items.push(it);
        });
        const arr = Array.from(groups.values());
        arr.sort((a, b) => a.rank - b.rank || a.title.localeCompare(b.title, 'ko'));
        arr.forEach(g => g.items.sort(byCreated));
        return arr.map(({ key, title, items }) => ({ key, title, items }));
    }

    // ---------- 타이트 관리: 예비 재고 ----------
    // 직원이 만들어 둔 예비 기록: { id, amount, place, by, at }
    function normalizeSpares(raw) {
        if (!Array.isArray(raw)) return [];
        return raw.filter(x => x && typeof x === 'object').map((x, i) => ({
            id: x.id ? String(x.id) : 'sp' + i,
            amount: String(x.amount || '').trim(),
            place: String(x.place || '').trim(),
            by: String(x.by || '').trim(),
            at: x.at || null,
        }));
    }
    function newSpareId() {
        return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    }
    // 줄어든 상태인가: 남은 양 = 쓰는 칸(여분 칸 제외) 중 가장 적은 것이 기준 단계 이하, 개수 = 기준 미만
    function isLow(it) {
        if (it.measure === 'level') {
            const main = it.slots.filter(sl => !sl.spare);
            const use = main.length ? main : it.slots;
            if (!use.length) return false;
            return Math.min(...use.map(sl => sl.level)) <= it.spareAt;
        }
        return it.quantity < it.threshold;
    }
    function stockText(it) {
        if (it.measure === 'level') {
            const max = it.slots.length ? Math.max(...it.slots.map(sl => sl.level)) : 0;
            return levelLabel(max);
        }
        return `${it.quantity}${it.unit || '개'}`;
    }
    function hasStock(it) {
        return it.measure === 'level' ? it.slots.some(sl => sl.level > 0) : it.quantity > 0;
    }
    // 타이트 품목의 예비 상태. null = 타이트 관리 아님
    // kind: 'ok'(괜찮음) | 'spare'(직원이 만든 예비 있음) | 'backup'(연결 품목에 재고 있음, 꺼내서 준비) | 'order'(예비 없음, 주문 필요)
    function spareStatus(it, byId) {
        if (!it || !it.tight) return null;
        const b = it.backupId && byId ? byId[it.backupId] : null;
        const backup = b && b.id !== it.id ? { id: b.id, name: b.name, location: b.location, text: stockText(b), has: hasStock(b) } : null;
        const low = isLow(it);
        let kind = 'ok';
        if (low) {
            if (it.spares.length) kind = 'spare';
            else if (backup && backup.has) kind = 'backup';
            else kind = 'order';
        }
        return { low, kind, need: kind === 'backup' || kind === 'order', spares: it.spares, backup };
    }
    // 예비가 필요한 타이트 품목 (주문 필요 먼저)
    function spareAlerts(items, byId) {
        const out = [];
        items.slice().sort(byCreated).forEach(it => {
            const st = spareStatus(it, byId);
            if (st && st.need) out.push({ item: it, status: st });
        });
        out.sort((a, b) => (a.status.kind === 'order' ? 0 : 1) - (b.status.kind === 'order' ? 0 : 1));
        return out;
    }

    // ---------- 구역별 점검 ----------
    // 이 기기에서 손댄 품목인지 (숫자를 고쳤거나 남은 양을 골랐거나 ✓를 눌렀음)
    function isTouched(entry) {
        if (!entry) return false;
        if (entry.qty !== undefined) return true;
        if (entry.levels && Object.keys(entry.levels).length) return true;
        return !!entry.confirmed;
    }
    // 구역 저장용 draft: 손대지 않은 품목도 '지난번 그대로'로 확인 처리
    function zoneDraft(zoneItems, draft) {
        const d = draft || {};
        const out = {};
        zoneItems.forEach(it => {
            const e = d[it.id] || {};
            out[it.id] = it.measure === 'level'
                ? { levels: e.levels || {}, confirmed: true }
                : { qty: e.qty !== undefined ? e.qty : it.quantity, confirmed: true };
        });
        return out;
    }
    // 오늘 점검 기록 중 이 구역을 본 것. 예전 전체 점검(zone 없음)은 이 구역 품목을 셌으면 포함
    function zoneChecks(zone, checks) {
        const ids = new Set(zone.items.map(i => i.id));
        return (checks || []).filter(c => (c.zone
            ? c.zone === zone.key
            : Object.keys(c.counts || {}).some(id => ids.has(id))));
    }
    // 다음에 점검할 구역: 지금 구역 뒤에서 먼저 찾고, 없으면 앞에서
    function nextZone(zones, checks, perDay, fromKey) {
        const undone = zones.filter(z => z.key !== fromKey && zoneChecks(z, checks).length < perDay);
        if (!undone.length) return null;
        const idx = zones.findIndex(z => z.key === fromKey);
        return undone.find(z => zones.indexOf(z) > idx) || undone[0];
    }

    // draft: { itemId: { qty:number, confirmed:boolean } | { levels:{slotId:n}, confirmed } }
    function computeCheckResult(items, draft) {
        const d = draft || {};
        const updates = [];
        const shortageIds = [];
        const clearedIds = [];
        const handoverSuggest = [];
        let unconfirmed = 0;
        items.forEach(it => {
            const e = d[it.id];
            if (!e || !e.confirmed) { unconfirmed++; return; }
            if (it.measure === 'level') {
                const lv = e.levels || {};
                const levelsBefore = {}, levelsAfter = {};
                const slots = it.slots.map(sl => {
                    const after = lv[sl.id] === undefined ? sl.level : clampInt(lv[sl.id], 0, MAX_LEVEL, sl.level);
                    levelsBefore[sl.id] = sl.level;
                    levelsAfter[sl.id] = after;
                    return { ...sl, level: after };
                });
                const next = { ...it, slots };
                updates.push({ id: it.id, name: it.name, measure: 'level', slots, levelsBefore, levelsAfter });
                if (it.stage === 'ready') handoverSuggest.push(...makeEntries(next));
                return;
            }
            const after = Math.max(0, parseInt(e.qty, 10) || 0);
            updates.push({ id: it.id, name: it.name, before: it.quantity, after });
            if (isInHouse(it)) {
                if (it.stage === 'ready') handoverSuggest.push(...makeEntries({ ...it, quantity: after }));
                if (it.orderState === 'needed') clearedIds.push(it.id);
                return;
            }
            if (it.orderState === 'ordered') return;
            if (after < it.threshold) shortageIds.push(it.id);
            else if (it.orderState === 'needed') clearedIds.push(it.id);
        });
        return { updates, shortageIds, clearedIds, unconfirmed, handoverSuggest };
    }

    // ---------- 점검 이력 ----------
    // 점검 기록 1건을 화면용으로 정리: 달라진 품목과 그대로인 품목을 나눈다.
    // 품목 이름은 점검 당시 이름을 쓰고, 단위와 칸 이름만 현재 품목에서 가져온다 (지워진 품목이면 생략).
    function checkDetail(check, byId) {
        const c = check || {};
        const short = new Set(c.shortageIds || []);
        const changed = [];
        const same = [];
        Object.entries(c.counts || {}).forEach(([id, v]) => {
            const cnt = v || {};
            const it = byId && byId[id];
            const row = { id, name: cnt.name || (it && it.name) || '(이름 없음)', short: short.has(id), parts: [] };
            if (cnt.levelsAfter) {
                const before = cnt.levelsBefore || {};
                const slotIds = Object.keys(cnt.levelsAfter);
                const order = it ? it.slots.map(sl => sl.id) : [];
                const rank = (sid) => { const i = order.indexOf(sid); return i >= 0 ? i : order.length; };
                slotIds.sort((a, b) => rank(a) - rank(b));
                slotIds.forEach((sid, i) => {
                    const slot = it && it.slots.find(sl => sl.id === sid);
                    const a = cnt.levelsAfter[sid];
                    const b = before[sid];
                    row.parts.push({
                        label: (slot && slot.name) || (slotIds.length > 1 ? `칸 ${i + 1}` : ''),
                        before: b === undefined ? null : levelLabel(b),
                        after: levelLabel(a),
                        diff: b === undefined ? 0 : a - b,
                    });
                });
            } else {
                const unit = (it && it.unit) || '';
                const known = Number.isFinite(cnt.before);
                row.parts.push({
                    label: '',
                    before: known ? `${cnt.before}${unit}` : null,
                    after: `${cnt.after === undefined ? '' : cnt.after}${unit}`,
                    diff: known && Number.isFinite(cnt.after) ? cnt.after - cnt.before : 0,
                });
            }
            (row.parts.some(p => p.diff !== 0) ? changed : same).push(row);
        });
        const byName = (a, b) => a.name.localeCompare(b.name, 'ko');
        changed.sort(byName);
        same.sort(byName);
        return {
            title: c.zoneTitle || '전체 점검',
            changed, same, total: changed.length + same.length, shortage: short.size,
        };
    }

    // 최신순 점검 기록을 날짜별로 묶는다
    function groupChecksByDate(checks) {
        const groups = [];
        (checks || []).forEach(c => {
            const date = c.date || '';
            let g = groups.find(x => x.date === date);
            if (!g) { g = { date, checks: [] }; groups.push(g); }
            g.checks.push(c);
        });
        return groups;
    }

    // '2026-12-28' → '12월 28일 (월)', 올해가 아니면 연도를 붙인다
    function dateLabel(date, today) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || '');
        if (!m) return '날짜 없음';
        const day = '일월화수목금토'[new Date(+m[1], +m[2] - 1, +m[3]).getDay()];
        const text = `${+m[2]}월 ${+m[3]}일 (${day})`;
        return String(today || '').slice(0, 4) === m[1] ? text : `${m[1]}년 ${text}`;
    }

    function startOfDay(ms) {
        const d = new Date(ms);
        d.setHours(0, 0, 0, 0);
        return d.getTime();
    }

    function dayNumber(fromMs, nowMs) {
        return Math.round((startOfDay(nowMs) - startOfDay(fromMs)) / DAY) + 1;
    }

    // 신선 관리 품목의 경과일 표시
    function freshInfo(item, nowMs) {
        if (!item || item.trackMode !== 'fresh') return null;
        const opened = toMillis(item.openedAt);
        if (opened !== null) {
            const n = dayNumber(opened, nowMs);
            let level = 'ok';
            if (item.shelfLifeDays) {
                if (n > item.shelfLifeDays) level = 'danger';
                else if (n === item.shelfLifeDays) level = 'warn';
            }
            return { label: `개봉 ${n}일째`, level };
        }
        const received = toMillis(item.receivedAt);
        if (received !== null) return { label: `입고 ${dayNumber(received, nowMs)}일째`, level: 'ok' };
        return { label: '미개봉', level: 'ok' };
    }

    // 유통기한 임박 기준: 남은 날이 이 값 이하면 빨간색, 그 다음 날은 주황색
    const EXPIRY_DANGER_DAYS = 2;

    function expiryInfo(item, nowMs) {
        if (!item || item.trackMode !== 'fresh' || !item.expiryDate) return null;
        const [y, m, d] = item.expiryDate.split('-').map(Number);
        const exp = new Date(y, m - 1, d).getTime();
        if (!Number.isFinite(exp)) return null;
        const days = Math.round((exp - startOfDay(nowMs)) / DAY);
        let label;
        if (days < 0) label = '유통기한 지남';
        else if (days === 0) label = '유통기한 오늘';
        else if (days <= EXPIRY_DANGER_DAYS + 1) label = `유통기한 D-${days}`;
        else label = `유통기한 ${m}/${d}`;
        const level = days <= EXPIRY_DANGER_DAYS ? 'danger' : (days === EXPIRY_DANGER_DAYS + 1 ? 'warn' : 'ok');
        return { label, level, days };
    }

    function countExpiring(items, nowMs) {
        return items.filter(it => { const e = expiryInfo(it, nowMs); return e && e.level === 'danger'; }).length;
    }

    function searchUrls(keyword) {
        const q = encodeURIComponent(keyword || '');
        return {
            coupang: 'https://www.coupang.com/np/search?q=' + q,
            naver: 'https://search.shopping.naver.com/search/all?query=' + q,
        };
    }

    function groupForOrder(items) {
        const fixed = new Map();
        const search = [];
        const ordered = [];
        let neededCount = 0;
        items.forEach(it => {
            if (it.orderState === 'ordered') { ordered.push(it); return; }
            if (it.orderState !== 'needed') return;
            neededCount++;
            if (it.purchaseType === 'search') { search.push(it); return; }
            const site = it.purchaseSite || '';
            if (!fixed.has(site)) fixed.set(site, { title: site || '구매처 미지정', url: '', items: [], unnamed: !site });
            const g = fixed.get(site);
            g.items.push(it);
            // 구매처 이름이 있는 묶음만 대표 [사이트 열기]를 둔다 (미지정 묶음은 품목별 링크만)
            if (site && !g.url && it.purchaseUrl) g.url = it.purchaseUrl;
        });
        const named = Array.from(fixed.values()).filter(g => !g.unnamed).sort((a, b) => a.title.localeCompare(b.title, 'ko'));
        const unnamed = Array.from(fixed.values()).filter(g => g.unnamed);
        const needed = named.concat(unnamed).map(({ title, url, items }) => ({ title, url, items, type: 'fixed' }));
        if (search.length) needed.push({ title: '그때그때 최저가', url: '', items: search, type: 'search' });
        needed.forEach(g => g.items.sort(byCreated));
        ordered.sort((a, b) => (toMillis(a.orderedAt) || 0) - (toMillis(b.orderedAt) || 0));
        return { needed, ordered, neededCount };
    }

    // 입고 시 변경할 필드 (타임스탬프는 호출 측에서 추가)
    function receivePatch(item, qty) {
        const add = Math.max(0, parseInt(qty, 10) || 0);
        const quantity = item.quantity + add;
        const patch = { quantity, orderState: 'none', ...legacyFields('none', quantity, item.threshold) };
        if (item.trackMode === 'fresh') patch.openedAt = null;
        return patch;
    }

    const api = {
        toMillis, escapeHtml, normalizeItem, legacyFields, groupForCheck,
        computeCheckResult, freshInfo, expiryInfo, countExpiring, searchUrls, groupForOrder, receivePatch,
        STAGES, STAGE_LABEL, LEVEL_LABELS, MAX_LEVEL, levelLabel, isInHouse, slotNeeds, slotTitle,
        makeList, makeEntries, applyMade, filterNewSuggestions, slotAgeInfo, newSlotId, entryKey,
        checkDetail, groupChecksByDate, dateLabel,
        isTouched, zoneDraft, zoneChecks, nextZone,
        normalizeSpares, newSpareId, isLow, stockText, hasStock, spareStatus, spareAlerts,
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.YKInvCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
