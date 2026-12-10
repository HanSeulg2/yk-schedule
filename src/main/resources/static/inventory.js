// 재고관리: 점검 · 주문 · 품목 관리 탭
// 의존: 전역 db(firebase compat), window.YKInvCore, app.js 훅(ykRequestAdmin, ykGetEmployees, ykConfirm, archiveDisposal, showToast)
document.addEventListener('DOMContentLoaded', () => {
    const C = window.YKInvCore;
    const root = document.getElementById('view-container-inventory');
    if (!C || !root || typeof db === 'undefined') return;

    const esc = C.escapeHtml;
    const FV = firebase.firestore.FieldValue;
    const DRAFT_KEY = 'yk.inv.draft';
    const CHECKER_KEY = 'yk.inv.checker';
    const SNAP = { serverTimestamps: 'estimate' };

    const state = {
        items: [],
        byId: {},
        categories: [],
        config: { checksPerDay: 1, locations: [] },
        todayChecks: [],
        tab: 'check',
        adminUnlocked: false,
        summary: null,
        search: '',
        visible: false,
    };

    const panes = {
        check: document.getElementById('inv-pane-check'),
        order: document.getElementById('inv-pane-order'),
        manage: document.getElementById('inv-pane-manage'),
    };
    const manageBody = document.getElementById('inv-manage-body');
    const orderBadge = document.getElementById('inv-order-badge');
    const modal = document.getElementById('inv-modal');
    const modalContent = document.getElementById('inv-modal-content');

    // ---------- helpers ----------
    const toast = (msg, type) => window.showToast && window.showToast(msg, type);
    const todayStr = () => {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const hhmm = (ts) => {
        const ms = C.toMillis(ts);
        if (ms === null) return '';
        const d = new Date(ms);
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    };
    const mmdd = (ts) => {
        const ms = C.toMillis(ts);
        if (ms === null) return '';
        const d = new Date(ms);
        return `${d.getMonth() + 1}/${d.getDate()}`;
    };
    const won = (n) => (Number(n) || 0).toLocaleString('ko-KR') + '원';
    const confirmBox = (msg, cb, okLabel) => (window.ykConfirm ? window.ykConfirm(msg, cb, okLabel) : (window.confirm(msg) && cb()));

    function requireAdmin(fn) {
        if (state.adminUnlocked) { fn(); return; }
        if (!window.ykRequestAdmin) { fn(); return; }
        window.ykRequestAdmin(() => { state.adminUnlocked = true; fn(); });
    }

    function openModal(html, onMount) {
        modalContent.innerHTML = html;
        modal.style.display = 'flex';
        if (onMount) onMount(modalContent);
    }
    function closeModal() {
        modal.style.display = 'none';
        modalContent.innerHTML = '';
    }
    modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.closest('[data-close]')) closeModal();
    });

    // ---------- draft (점검 중 임시값, 기기에 보관) ----------
    function loadDraft() {
        try {
            const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
            if (d && d.date === todayStr() && d.items) return d;
        } catch (e) { /* ignore */ }
        return { date: todayStr(), items: {} };
    }
    let draft = loadDraft();
    function saveDraft() {
        try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch (e) { /* ignore */ }
    }
    function ensureDraftDate() {
        if (draft.date !== todayStr()) { draft = { date: todayStr(), items: {} }; saveDraft(); }
    }
    function draftQty(item) {
        const e = draft.items[item.id];
        return e ? e.qty : item.quantity;
    }

    // ---------- Firestore listeners ----------
    db.collection('inventory').onSnapshot(snap => {
        const items = [];
        snap.forEach(doc => items.push(C.normalizeItem({ ...doc.data(SNAP), id: doc.id })));
        state.items = items;
        state.byId = {};
        items.forEach(it => { state.byId[it.id] = it; });
        renderSoon();
    }, err => console.error('inventory listen', err));

    db.collection('settings').doc('inventoryCategories').onSnapshot(doc => {
        state.categories = (doc.exists && doc.data().list) || [];
        renderSoon();
    });

    db.collection('settings').doc('inventoryConfig').onSnapshot(doc => {
        const d = doc.exists ? doc.data() : {};
        state.config = {
            checksPerDay: d.checksPerDay === 2 ? 2 : 1,
            locations: Array.isArray(d.locations) ? d.locations : [],
        };
        renderSoon();
    });

    let checksUnsub = null;
    let checksDate = null;
    function listenTodayChecks() {
        const t = todayStr();
        if (checksDate === t && checksUnsub) return;
        if (checksUnsub) checksUnsub();
        checksDate = t;
        checksUnsub = db.collection('inventoryChecks').where('date', '==', t).onSnapshot(snap => {
            const arr = [];
            snap.forEach(doc => arr.push({ id: doc.id, ...doc.data(SNAP) }));
            arr.sort((a, b) => (C.toMillis(a.checkedAt) || 0) - (C.toMillis(b.checkedAt) || 0));
            state.todayChecks = arr;
            renderSoon();
        }, err => console.error('checks listen', err));
    }
    listenTodayChecks();

    // 입력 중에는 다시 그리지 않고, 입력이 끝나면 그린다 (세던 숫자/키보드 유지)
    let pendingRender = false;
    function renderSoon() {
        updateBadge();
        if (!state.visible) return;
        const a = document.activeElement;
        if (a && root.contains(a) && (a.tagName === 'INPUT' || a.tagName === 'SELECT' || a.tagName === 'TEXTAREA')) {
            pendingRender = true;
            return;
        }
        render();
    }
    root.addEventListener('focusout', () => {
        if (!pendingRender) return;
        setTimeout(() => {
            const a = document.activeElement;
            if (a && root.contains(a) && (a.tagName === 'INPUT' || a.tagName === 'SELECT')) return;
            pendingRender = false;
            render();
        }, 0);
    });

    function updateBadge() {
        const n = state.items.filter(i => i.orderState === 'needed').length;
        if (orderBadge) {
            orderBadge.hidden = n === 0;
            orderBadge.textContent = n;
        }
    }

    // ---------- tabs ----------
    root.querySelectorAll('.inv-tab').forEach(btn => {
        btn.addEventListener('click', () => {
            const tab = btn.dataset.tab;
            if (tab === 'manage' && !state.adminUnlocked) {
                requireAdmin(() => switchTab('manage'));
                return;
            }
            switchTab(tab);
        });
    });
    function switchTab(tab) {
        state.tab = tab;
        root.querySelectorAll('.inv-tab').forEach(b => {
            const on = b.dataset.tab === tab;
            b.classList.toggle('active', on);
            b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        Object.entries(panes).forEach(([k, el]) => { el.hidden = k !== tab; });
        render();
    }

    function render() {
        ensureDraftDate();
        listenTodayChecks();
        if (state.tab === 'check') renderCheck();
        else if (state.tab === 'order') renderOrder();
        else renderManage();
    }

    // ================= 점검 =================
    function roundText() {
        const done = state.todayChecks.length;
        const per = state.config.checksPerDay;
        const last = state.todayChecks[done - 1];
        if (!done) return `오늘 점검 0/${per}회`;
        const who = last ? `${hhmm(last.checkedAt)} ${esc(last.checkerName || '')}` : '';
        return `오늘 점검 ${Math.min(done, per)}/${per}회 <span class="inv-muted">마지막 ${who}</span>`;
    }

    function checkerOptions() {
        const emps = window.ykGetEmployees ? window.ykGetEmployees() : [];
        const saved = localStorage.getItem(CHECKER_KEY) || '';
        let html = `<option value="">이름 선택</option>`;
        emps.forEach(e => {
            html += `<option value="${esc(e.id)}"${e.id === saved ? ' selected' : ''}>${esc(e.name)}</option>`;
        });
        return html;
    }

    function rowHtml(it) {
        const e = draft.items[it.id];
        const qty = draftQty(it);
        const confirmed = !!(e && e.confirmed);
        const short = qty < it.threshold;
        const fresh = C.freshInfo(it, Date.now());
        const exp = C.expiryInfo(it, Date.now());
        const expCls = exp && exp.level === 'danger' ? ' is-expiring' : (exp && exp.level === 'warn' ? ' is-expiry-warn' : '');
        const unit = it.unit ? `<span class="inv-unit">${esc(it.unit)}</span>` : '';
        const ordered = it.orderState === 'ordered' ? `<span class="inv-flag ordered">주문함</span>` : '';
        return `
        <div class="inv-row${confirmed ? ' is-confirmed' : ''}${short ? ' is-short' : ''}${expCls}" data-id="${esc(it.id)}">
            <div class="inv-row-main">
                <div class="inv-row-name">${esc(it.name)}${unit}</div>
                <div class="inv-row-meta">
                    <span>기준 ${it.threshold}</span>
                    <span class="inv-flag short">부족</span>
                    ${ordered}
                    ${exp ? `<span class="inv-exp ${exp.level}">${esc(exp.label)}</span>` : ''}
                    ${fresh ? `<span class="inv-fresh ${fresh.level}">${esc(fresh.label)}</span><button class="inv-open-btn" data-act="open">개봉</button>` : ''}
                </div>
            </div>
            <div class="inv-stepper">
                <button type="button" data-act="dec" aria-label="${esc(it.name)} 하나 줄이기">−</button>
                <input type="text" inputmode="numeric" pattern="[0-9]*" value="${qty}" data-act="qty" aria-label="${esc(it.name)} 수량">
                <button type="button" data-act="inc" aria-label="${esc(it.name)} 하나 늘리기">+</button>
            </div>
            <button type="button" class="inv-confirm" data-act="confirm" aria-pressed="${confirmed}" aria-label="${esc(it.name)} 확인">✓</button>
        </div>`;
    }

    function progress() {
        const total = state.items.length;
        const done = state.items.filter(i => draft.items[i.id] && draft.items[i.id].confirmed).length;
        return { total, done };
    }

    function renderCheck() {
        const el = panes.check;
        if (!state.items.length) {
            el.innerHTML = `
                <div class="inv-empty">
                    <p>점검할 품목이 아직 없습니다.</p>
                    <p class="inv-muted">품목 관리에서 매장 물품을 먼저 등록해 주세요.</p>
                    <button class="btn primary" data-act="go-manage">품목 등록하러 가기</button>
                </div>`;
            return;
        }
        const groups = C.groupForCheck(state.items, state.config.locations);
        const p = progress();
        const summary = state.summary ? `
            <div class="inv-summary">
                <div>
                    <strong>점검을 완료했습니다.</strong>
                    <div class="inv-muted">${state.summary.count}개 품목 저장${state.summary.shortage ? `, 부족 ${state.summary.shortage}개를 주문 목록에 올렸습니다.` : ', 부족한 품목은 없습니다.'}</div>
                </div>
                ${state.summary.shortage ? `<button class="btn outline-light" data-act="go-order">주문 목록 보기</button>` : ''}
                <button class="inv-x" data-act="close-summary" aria-label="닫기">×</button>
            </div>` : '';
        el.innerHTML = `
            ${summary}
            <div class="inv-check-head">
                <label class="inv-checker">점검자
                    <select id="inv-checker">${checkerOptions()}</select>
                </label>
                <div class="inv-round">${roundText()}</div>
            </div>
            ${(() => { const n = C.countExpiring(state.items, Date.now()); return n ? `<div class="inv-exp-alert" role="status">유통기한이 지났거나 2일 안에 끝나는 품목이 ${n}개 있습니다. 빨간색으로 표시된 품목을 먼저 확인해 주세요.</div>` : ''; })()}
            <div class="inv-progress" aria-live="polite">
                <div class="inv-progress-track"><div class="inv-progress-bar" style="width:${p.total ? (p.done / p.total) * 100 : 0}%"></div></div>
                <span class="inv-progress-text">${p.done} / ${p.total} 확인</span>
            </div>
            ${groups.map(g => {
                const gDone = g.items.filter(i => draft.items[i.id] && draft.items[i.id].confirmed).length;
                return `
                <div class="inv-group" data-group="${esc(g.key)}">
                    <h4 class="inv-group-head"><span>${esc(g.title)}</span><span class="inv-group-count">${gDone}/${g.items.length}</span></h4>
                    ${g.items.map(rowHtml).join('')}
                </div>`;
            }).join('')}
            <div class="inv-check-foot">
                <span class="inv-foot-note">${p.total - p.done > 0 ? `확인 안 한 품목 ${p.total - p.done}개` : '모두 확인했습니다'}</span>
                <button class="btn primary inv-complete" data-act="complete">점검 완료하기</button>
            </div>`;
    }

    function refreshRow(id) {
        const it = state.byId[id];
        const row = panes.check.querySelector(`.inv-row[data-id="${CSS.escape(id)}"]`);
        if (!it || !row) return;
        const e = draft.items[id];
        const qty = draftQty(it);
        row.classList.toggle('is-confirmed', !!(e && e.confirmed));
        row.classList.toggle('is-short', qty < it.threshold);
        row.querySelector('.inv-confirm').setAttribute('aria-pressed', String(!!(e && e.confirmed)));
        const input = row.querySelector('input[data-act="qty"]');
        if (document.activeElement !== input) input.value = qty;
        // 진행률·그룹 카운트
        const p = progress();
        const bar = panes.check.querySelector('.inv-progress-bar');
        if (bar) bar.style.width = `${p.total ? (p.done / p.total) * 100 : 0}%`;
        const txt = panes.check.querySelector('.inv-progress-text');
        if (txt) txt.textContent = `${p.done} / ${p.total} 확인`;
        const note = panes.check.querySelector('.inv-foot-note');
        if (note) note.textContent = p.total - p.done > 0 ? `확인 안 한 품목 ${p.total - p.done}개` : '모두 확인했습니다';
        const group = row.closest('.inv-group');
        if (group) {
            const ids = Array.from(group.querySelectorAll('.inv-row')).map(r => r.dataset.id);
            const done = ids.filter(x => draft.items[x] && draft.items[x].confirmed).length;
            group.querySelector('.inv-group-count').textContent = `${done}/${ids.length}`;
        }
    }

    function setDraft(id, qty, confirmed) {
        draft.items[id] = { qty: Math.max(0, qty), confirmed };
        saveDraft();
        refreshRow(id);
    }

    panes.check.addEventListener('click', (ev) => {
        const t = ev.target.closest('[data-act]');
        if (!t) return;
        const act = t.dataset.act;
        if (act === 'go-manage') { root.querySelector('.inv-tab[data-tab="manage"]').click(); return; }
        if (act === 'go-order') { state.summary = null; switchTab('order'); return; }
        if (act === 'close-summary') { state.summary = null; renderCheck(); return; }
        if (act === 'complete') { completeCheck(); return; }
        const row = t.closest('.inv-row');
        if (!row) return;
        const id = row.dataset.id;
        const it = state.byId[id];
        if (!it) return;
        const cur = draftQty(it);
        const e = draft.items[id];
        if (act === 'inc') setDraft(id, cur + 1, true);
        else if (act === 'dec') setDraft(id, cur - 1, true);
        else if (act === 'confirm') setDraft(id, cur, !(e && e.confirmed));
        else if (act === 'open') markOpened(it);
    });

    panes.check.addEventListener('input', (ev) => {
        const t = ev.target;
        if (t.dataset.act !== 'qty') return;
        const row = t.closest('.inv-row');
        const digits = t.value.replace(/[^0-9]/g, '');
        if (digits !== t.value) t.value = digits;
        if (digits === '') return;
        setDraft(row.dataset.id, parseInt(digits, 10), true);
    });
    panes.check.addEventListener('focusin', (ev) => {
        if (ev.target.dataset && ev.target.dataset.act === 'qty') ev.target.select();
    });
    panes.check.addEventListener('change', (ev) => {
        if (ev.target.id === 'inv-checker') localStorage.setItem(CHECKER_KEY, ev.target.value);
    });

    async function markOpened(it) {
        try {
            await db.collection('inventory').doc(it.id).set({ openedAt: FV.serverTimestamp(), updatedAt: FV.serverTimestamp() }, { merge: true });
            logEvent(it, 'opened', {});
            toast(`${it.name} 개봉 시각을 기록했습니다.`);
        } catch (e) {
            console.error(e);
            toast('개봉 기록을 저장하지 못했습니다. 인터넷 연결을 확인해 주세요.', 'error');
        }
    }

    function logEvent(it, type, extra) {
        const sel = document.getElementById('inv-checker');
        const empName = sel && sel.selectedIndex > 0 ? sel.options[sel.selectedIndex].text : '';
        db.collection('inventoryLogs').add({
            itemId: it.id, itemName: it.name, type, empName, at: FV.serverTimestamp(), ...extra,
        }).catch(e => console.error('log', e));
    }

    function completeCheck() {
        const sel = document.getElementById('inv-checker');
        if (!sel || !sel.value) {
            toast('점검자 이름을 먼저 선택해 주세요.', 'error');
            if (sel) sel.focus();
            return;
        }
        const result = C.computeCheckResult(state.items, draft.items);
        if (!result.updates.length) {
            toast('확인한 품목이 없습니다. 숫자를 바꾸거나 ✓를 눌러 확인해 주세요.', 'error');
            return;
        }
        const go = () => saveCheck(result, sel.value, sel.options[sel.selectedIndex].text);
        if (result.unconfirmed > 0) {
            confirmBox(`확인하지 않은 품목 ${result.unconfirmed}개는 수량을 바꾸지 않습니다. 점검을 완료할까요?`, go, '점검 완료');
        } else go();
    }

    async function saveCheck(result, empId, empName) {
        const btn = panes.check.querySelector('.inv-complete');
        if (btn) { btn.disabled = true; btn.textContent = '저장 중...'; }
        const shortage = new Set(result.shortageIds);
        const cleared = new Set(result.clearedIds);
        const batch = db.batch();
        const counts = {};
        result.updates.forEach(u => {
            const it = state.byId[u.id];
            let orderState = it.orderState;
            if (shortage.has(u.id)) orderState = 'needed';
            else if (cleared.has(u.id)) orderState = 'none';
            batch.set(db.collection('inventory').doc(u.id), {
                quantity: u.after,
                orderState,
                ...C.legacyFields(orderState, u.after, it.threshold),
                updatedAt: FV.serverTimestamp(),
            }, { merge: true });
            counts[u.id] = { name: u.name, before: u.before, after: u.after };
        });
        const checkRef = db.collection('inventoryChecks').doc();
        batch.set(checkRef, {
            date: todayStr(),
            round: state.todayChecks.length + 1,
            checkerEmpId: empId,
            checkerName: empName,
            checkedAt: FV.serverTimestamp(),
            counts,
            shortageIds: result.shortageIds,
        });
        try {
            await batch.commit();
            draft = { date: todayStr(), items: {} };
            saveDraft();
            state.summary = { count: result.updates.length, shortage: result.shortageIds.length };
            window.scrollTo({ top: 0, behavior: 'smooth' });
            renderCheck();
        } catch (e) {
            console.error(e);
            toast('점검 결과를 저장하지 못했습니다. 세던 숫자는 그대로 있으니 다시 눌러 주세요.', 'error');
            if (btn) { btn.disabled = false; btn.textContent = '점검 완료하기'; }
        }
    }

    // ================= 주문 =================
    function lastPurchaseText(it) {
        const lp = it.lastPurchase;
        if (!lp || (!lp.site && !lp.price)) return '';
        return `<span class="inv-muted">지난번 ${esc(lp.site || '')} ${lp.price ? won(lp.price) : ''}</span>`;
    }

    function renderOrder() {
        const el = panes.order;
        const g = C.groupForOrder(state.items);
        const neededHtml = g.needed.length ? g.needed.map(grp => `
            <div class="inv-group">
                <h4 class="inv-group-head">
                    <span>${esc(grp.title)}</span>
                    ${grp.url ? `<a class="inv-link-btn" href="${esc(grp.url)}" target="_blank" rel="noopener">사이트 열기</a>` : ''}
                </h4>
                ${grp.items.map(it => {
                    const urls = C.searchUrls(it.searchKeyword || it.name);
                    const links = it.purchaseType === 'search'
                        ? `<a class="inv-link-btn" href="${esc(urls.coupang)}" target="_blank" rel="noopener">쿠팡 검색</a>
                           <a class="inv-link-btn" href="${esc(urls.naver)}" target="_blank" rel="noopener">네이버 검색</a>`
                        : (it.purchaseUrl ? `<a class="inv-link-btn" href="${esc(it.purchaseUrl)}" target="_blank" rel="noopener">상품 열기</a>` : '');
                    return `
                    <div class="inv-order-row" data-id="${esc(it.id)}">
                        <div class="inv-row-main">
                            <div class="inv-row-name">${esc(it.name)}</div>
                            <div class="inv-row-meta"><span>현재 ${it.quantity}${esc(it.unit)} / 기준 ${it.threshold}</span>${lastPurchaseText(it)}</div>
                        </div>
                        <div class="inv-order-actions">
                            ${links}
                            <button class="btn primary btn-sm" data-act="ordered">주문함</button>
                            <button class="inv-ghost" data-act="remove">빼기</button>
                        </div>
                    </div>`;
                }).join('')}
            </div>`).join('') : `
            <div class="inv-empty">
                <p>지금 주문할 품목이 없습니다.</p>
                <p class="inv-muted">점검에서 기준보다 적게 남은 품목이 여기에 올라옵니다.</p>
            </div>`;
        const orderedHtml = g.ordered.length ? `
            <div class="inv-group">
                <h4 class="inv-group-head"><span>주문함, 입고 대기</span><span class="inv-group-count">${g.ordered.length}</span></h4>
                ${g.ordered.map(it => `
                    <div class="inv-order-row" data-id="${esc(it.id)}">
                        <div class="inv-row-main">
                            <div class="inv-row-name">${esc(it.name)}</div>
                            <div class="inv-row-meta"><span>${mmdd(it.orderedAt) ? mmdd(it.orderedAt) + ' 주문' : '주문함'}</span><span>현재 ${it.quantity}${esc(it.unit)}</span></div>
                        </div>
                        <div class="inv-order-actions">
                            <button class="btn primary btn-sm" data-act="receive">입고</button>
                            <button class="inv-ghost" data-act="unorder">주문 취소</button>
                        </div>
                    </div>`).join('')}
            </div>` : '';
        el.innerHTML = `
            <div class="inv-order-head">
                <h3>${g.neededCount ? `주문할 품목 ${g.neededCount}개` : '주문 목록'}</h3>
                <button class="inv-ghost" data-act="add-manual">+ 품목 직접 추가</button>
            </div>
            <ol class="inv-howto">
                <li>점검에서 기준 수량보다 적게 센 품목이 여기에 자동으로 올라옵니다.</li>
                <li>[사이트 열기]나 [쿠팡 검색]으로 주문한 뒤 [주문함]을 누릅니다.</li>
                <li>물건이 도착하면 [입고]를 누르고 받은 수량을 입력합니다. 재고에 더해집니다.</li>
            </ol>
            ${neededHtml}
            ${orderedHtml}`;
    }

    async function setOrderState(it, orderState, extra) {
        await db.collection('inventory').doc(it.id).set({
            orderState,
            ...C.legacyFields(orderState, it.quantity, it.threshold),
            updatedAt: FV.serverTimestamp(),
            ...(extra || {}),
        }, { merge: true });
    }

    panes.order.addEventListener('click', (ev) => {
        const t = ev.target.closest('[data-act]');
        if (!t) return;
        const act = t.dataset.act;
        if (act === 'add-manual') { requireAdmin(openManualAdd); return; }
        const row = t.closest('[data-id]');
        const it = row && state.byId[row.dataset.id];
        if (!it) return;
        // 입고 확인은 직원 누구나 (받은 사람 이름을 기록)
        if (act === 'receive') { openReceive(it); return; }
        requireAdmin(async () => {
            try {
                if (act === 'ordered') {
                    await setOrderState(it, 'ordered', { orderedAt: FV.serverTimestamp() });
                    logEvent(it, 'ordered', {});
                    toast(`${it.name}: 주문함으로 옮겼습니다.`);
                } else if (act === 'remove') {
                    await setOrderState(it, 'none');
                } else if (act === 'unorder') {
                    await setOrderState(it, 'needed', { orderedAt: null });
                } else if (act === 'receive') {
                    openReceive(it);
                }
            } catch (e) {
                console.error(e);
                toast('저장하지 못했습니다. 인터넷 연결을 확인해 주세요.', 'error');
            }
        });
    });

    function openManualAdd() {
        const candidates = state.items.filter(i => i.orderState === 'none');
        if (!candidates.length) { toast('주문 목록에 더 올릴 품목이 없습니다.'); return; }
        openModal(`
            <h3 class="inv-modal-title">주문 목록에 품목 추가</h3>
            <div class="form-group"><label>품목</label>
                <select id="inv-manual-item">${candidates.map(i => `<option value="${esc(i.id)}">${esc(i.name)} (현재 ${i.quantity})</option>`).join('')}</select>
            </div>
            <div class="inv-modal-actions">
                <button class="btn outline-light" data-close>취소</button>
                <button class="btn primary" id="inv-manual-save">추가</button>
            </div>`, (m) => {
            m.querySelector('#inv-manual-save').addEventListener('click', async () => {
                const it = state.byId[m.querySelector('#inv-manual-item').value];
                if (!it) return;
                try {
                    await setOrderState(it, 'needed');
                    closeModal();
                    toast(`${it.name}을(를) 주문 목록에 올렸습니다.`);
                } catch (e) {
                    console.error(e);
                    toast('저장하지 못했습니다.', 'error');
                }
            });
        });
    }

    function openReceive(it) {
        const lp = it.lastPurchase || {};
        openModal(`
            <h3 class="inv-modal-title">${esc(it.name)} 입고</h3>
            <p class="inv-muted">받은 수량만큼 현재 수량(${it.quantity}${esc(it.unit)})에 더합니다. 입고 시각은 자동으로 기록됩니다.</p>
            <div class="form-group"><label>받은 사람</label>
                <select id="inv-recv-emp">${checkerOptions()}</select>
            </div>
            <div class="form-group"><label>받은 수량</label>
                <input type="text" inputmode="numeric" pattern="[0-9]*" id="inv-recv-qty" placeholder="예: 5">
            </div>
            ${it.trackMode === 'fresh' ? `<div class="form-group"><label>유통기한 (선택, 비우면 기존 날짜 유지)</label>
                <input type="date" id="inv-recv-exp" value="">
            </div>` : ''}
            <div class="form-group"><label>구매처 (선택)</label>
                <input type="text" id="inv-recv-site" value="${esc(lp.site || it.purchaseSite)}" placeholder="예: 영칼, ○○몰">
            </div>
            <div class="form-group"><label>가격 (선택, 원)</label>
                <input type="text" inputmode="numeric" pattern="[0-9]*" id="inv-recv-price" placeholder="예: 52000">
            </div>
            <div class="inv-modal-actions">
                <button class="btn outline-light" data-close>취소</button>
                <button class="btn primary" id="inv-recv-save">입고 처리</button>
            </div>`, (m) => {
            const qtyEl = m.querySelector('#inv-recv-qty');
            setTimeout(() => qtyEl.focus(), 50);
            m.querySelector('#inv-recv-save').addEventListener('click', async () => {
                const empSel = m.querySelector('#inv-recv-emp');
                if (!empSel.value) { toast('받은 사람 이름을 선택해 주세요.', 'error'); empSel.focus(); return; }
                const empName = empSel.options[empSel.selectedIndex].text;
                localStorage.setItem(CHECKER_KEY, empSel.value);
                const qty = parseInt(qtyEl.value.replace(/[^0-9]/g, ''), 10);
                if (!qty || qty <= 0) { toast('받은 수량을 1 이상 입력해 주세요.', 'error'); qtyEl.focus(); return; }
                const site = m.querySelector('#inv-recv-site').value.trim();
                const price = parseInt(m.querySelector('#inv-recv-price').value.replace(/[^0-9]/g, ''), 10) || 0;
                const patch = { ...C.receivePatch(it, qty), receivedAt: FV.serverTimestamp(), orderedAt: null, updatedAt: FV.serverTimestamp() };
                if (site || price) patch.lastPurchase = { site, price, at: FV.serverTimestamp() };
                const expEl = m.querySelector('#inv-recv-exp');
                if (expEl && expEl.value) patch.expiryDate = expEl.value;
                try {
                    await db.collection('inventory').doc(it.id).set(patch, { merge: true });
                    logEvent(it, 'received', { qty, site, price, empName });
                    closeModal();
                    toast(`${it.name} ${qty}${it.unit || '개'} 입고했습니다.`);
                } catch (e) {
                    console.error(e);
                    toast('입고를 저장하지 못했습니다.', 'error');
                }
            });
        });
    }

    // ================= 품목 관리 =================
    function renderManage() {
        const q = state.search.trim();
        const items = state.items.filter(i => !q || i.name.includes(q) || i.location.includes(q) || i.category.includes(q));
        const groups = C.groupForCheck(items, state.config.locations);
        if (!state.items.length) {
            manageBody.innerHTML = `
                <div class="inv-empty">
                    <p>등록된 품목이 없습니다.</p>
                    <p class="inv-muted">품목 추가를 눌러 소스, 야채, 고기, 용기 등 매장 물품을 등록해 주세요.</p>
                </div>`;
            return;
        }
        manageBody.innerHTML = groups.map(g => `
            <div class="inv-group">
                <h4 class="inv-group-head"><span>${esc(g.title)}</span><span class="inv-group-count">${g.items.length}</span></h4>
                ${g.items.map(it => `
                    <button class="inv-manage-row" data-id="${esc(it.id)}">
                        <span class="inv-row-main">
                            <span class="inv-row-name">${esc(it.name)}</span>
                            <span class="inv-row-meta">
                                ${it.category ? `<span>${esc(it.category)}</span>` : ''}
                                <span>${it.trackMode === 'fresh' ? '신선 관리' : '수량만'}</span>
                                ${(() => { const e = C.expiryInfo(it, Date.now()); return e ? `<span class="inv-exp ${e.level}">${esc(e.label)}</span>` : ''; })()}
                                <span>${it.purchaseType === 'search' ? '최저가 검색' : esc(it.purchaseSite || '구매처 미지정')}</span>
                            </span>
                        </span>
                        <span class="inv-manage-qty">${it.quantity}<span class="inv-muted"> / ${it.threshold}</span></span>
                    </button>`).join('')}
            </div>`).join('') + (items.length ? '' : `<div class="inv-empty"><p>'${esc(q)}'에 맞는 품목이 없습니다.</p></div>`)
            + `<div class="inv-group"><h4 class="inv-group-head"><span>최근 점검 기록</span></h4><div id="inv-recent-checks" class="inv-muted">불러오는 중...</div></div>`;
        loadRecentChecks();
    }

    async function loadRecentChecks() {
        try {
            const snap = await db.collection('inventoryChecks').orderBy('checkedAt', 'desc').limit(10).get();
            const el = document.getElementById('inv-recent-checks');
            if (!el) return;
            const rows = [];
            snap.forEach(doc => {
                const d = doc.data(SNAP);
                rows.push(`<div class="inv-check-log"><span>${esc(d.date || '')} ${hhmm(d.checkedAt)}</span><span>${esc(d.checkerName || '')}</span><span>${Object.keys(d.counts || {}).length}개 확인${(d.shortageIds || []).length ? `, 부족 ${d.shortageIds.length}` : ''}</span></div>`);
            });
            el.innerHTML = rows.length ? rows.join('') : '아직 점검 기록이 없습니다.';
        } catch (e) {
            console.error(e);
            const el = document.getElementById('inv-recent-checks');
            if (el) el.textContent = '점검 기록을 불러오지 못했습니다.';
        }
    }

    document.getElementById('inv-manage-search').addEventListener('input', (e) => {
        state.search = e.target.value;
        renderManage();
        e.target.focus();
    });
    document.getElementById('inv-add-item-btn').addEventListener('click', () => requireAdmin(() => openEditor(null)));
    document.getElementById('inv-settings-btn').addEventListener('click', () => requireAdmin(openSettings));
    manageBody.addEventListener('click', (ev) => {
        const row = ev.target.closest('.inv-manage-row');
        if (row && state.byId[row.dataset.id]) requireAdmin(() => openEditor(state.byId[row.dataset.id]));
    });

    function optionList(list, current, emptyLabel) {
        const opts = [`<option value="">${emptyLabel}</option>`];
        const all = current && !list.includes(current) ? list.concat([current]) : list;
        all.forEach(v => opts.push(`<option value="${esc(v)}"${v === current ? ' selected' : ''}>${esc(v)}</option>`));
        return opts.join('');
    }

    function openEditor(item) {
        const it = item || C.normalizeItem({ name: '' });
        if (!item) it.name = '';
        const isNew = !item;
        openModal(`
            <h3 class="inv-modal-title">${isNew ? '품목 추가' : esc(it.name)}</h3>
            <form id="inv-edit-form" class="inv-form" autocomplete="off">
                <div class="form-group"><label>이름</label><input name="name" value="${esc(it.name)}" required placeholder="예: 양파, 치킨스톡, 배달봉투(중)"></div>
                <div class="inv-form-2">
                    <div class="form-group"><label>분류</label><select name="category">${optionList(state.categories, it.category, '분류 없음')}</select></div>
                    <div class="form-group"><label>보관 위치</label><select name="location">${optionList(state.config.locations, it.location, '위치 없음')}</select></div>
                </div>
                <div class="inv-form-3">
                    <div class="form-group"><label>현재 수량</label><input name="quantity" inputmode="numeric" value="${it.quantity}"></div>
                    <div class="form-group"><label>기준 수량</label><input name="threshold" inputmode="numeric" value="${it.threshold}"></div>
                    <div class="form-group"><label>단위</label><input name="unit" value="${esc(it.unit)}" placeholder="개, 봉, kg"></div>
                </div>
                <p class="inv-hint">현재 수량이 기준 수량보다 적으면 점검 때 주문 목록에 올라갑니다.</p>
                <fieldset class="inv-seg"><legend>관리 방식</legend>
                    <label><input type="radio" name="trackMode" value="count"${it.trackMode === 'count' ? ' checked' : ''}><span>수량만</span></label>
                    <label><input type="radio" name="trackMode" value="fresh"${it.trackMode === 'fresh' ? ' checked' : ''}><span>신선 관리</span></label>
                </fieldset>
                <div class="inv-hint">
                    <b>수량만</b>: 개수만 셉니다. 소스, 용기, 봉투처럼 잘 안 상하는 것.<br>
                    <b>신선 관리</b>: 개수와 함께 유통기한, 개봉일을 관리합니다. 점검 화면에 유통기한과 [개봉] 버튼이 나오고, 유통기한이 2일 안으로 남으면 빨간색으로 강조됩니다. 야채, 고기, 손질한 재료에 쓰세요.
                </div>
                <div class="form-group" data-show="fresh"><label>유통기한 (가장 먼저 상하는 것 기준)</label><input name="expiryDate" type="date" value="${esc(it.expiryDate)}"></div>
                <div class="form-group" data-show="fresh"><label>개봉 후 보관 기한 (일, 선택)</label><input name="shelfLifeDays" inputmode="numeric" value="${it.shelfLifeDays || ''}" placeholder="예: 3"></div>
                <fieldset class="inv-seg"><legend>구매처</legend>
                    <label><input type="radio" name="purchaseType" value="fixed"${it.purchaseType === 'fixed' ? ' checked' : ''}><span>정해진 사이트</span></label>
                    <label><input type="radio" name="purchaseType" value="search"${it.purchaseType === 'search' ? ' checked' : ''}><span>그때그때 최저가</span></label>
                </fieldset>
                <div class="inv-hint">
                    부족할 때 <b>주문 탭</b>에서 쓰입니다.<br>
                    <b>정해진 사이트</b>: 같은 구매처 이름끼리 묶이고, 구매 링크를 넣으면 [사이트 열기] 버튼이 생깁니다. 예: 영칼.<br>
                    <b>그때그때 최저가</b>: [쿠팡 검색] [네이버 검색] 버튼이 생겨 바로 가격을 비교할 수 있습니다. 예: 쌀.
                </div>
                <div class="form-group" data-show="fixed"><label>구매처 이름</label><input name="purchaseSite" value="${esc(it.purchaseSite)}" placeholder="예: 영칼"></div>
                <div class="form-group" data-show="fixed"><label>구매 링크 (선택)</label><input name="purchaseUrl" type="url" value="${esc(it.purchaseUrl)}" placeholder="https://"></div>
                <div class="form-group" data-show="search"><label>검색어 (선택, 비우면 이름으로 검색)</label><input name="searchKeyword" value="${esc(it.searchKeyword)}" placeholder="예: 쌀 20kg"></div>
                <div class="form-group"><label>메모</label><input name="memo" value="${esc(it.memo)}"></div>
                ${isNew ? '' : `<div class="inv-item-actions">
                    <button type="button" class="btn outline-light btn-sm" data-act="receive">입고</button>
                    <button type="button" class="btn outline-light btn-sm" data-act="dispose">폐기</button>
                    <button type="button" class="btn outline-danger btn-sm" data-act="delete">삭제</button>
                </div>
                <div class="inv-item-logs inv-muted" id="inv-item-logs"></div>`}
                <div class="inv-modal-actions">
                    <button type="button" class="btn outline-light" data-close>취소</button>
                    <button type="submit" class="btn primary">${isNew ? '추가' : '저장'}</button>
                </div>
            </form>`, (m) => {
            const form = m.querySelector('#inv-edit-form');
            const syncVisibility = () => {
                const mode = form.elements.trackMode.value;
                const ptype = form.elements.purchaseType.value;
                form.querySelectorAll('[data-show]').forEach(el => {
                    const k = el.dataset.show;
                    el.hidden = !(k === mode || k === ptype);
                });
            };
            form.addEventListener('change', syncVisibility);
            syncVisibility();
            if (isNew) setTimeout(() => form.elements.name.focus(), 50);
            form.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                const name = form.elements.name.value.trim();
                if (!name) { toast('이름을 입력해 주세요.', 'error'); form.elements.name.focus(); return; }
                const num = (v) => Math.max(0, parseInt(String(v).replace(/[^0-9]/g, ''), 10) || 0);
                const quantity = num(form.elements.quantity.value);
                const threshold = num(form.elements.threshold.value);
                const shelf = num(form.elements.shelfLifeDays.value);
                const payload = {
                    name,
                    category: form.elements.category.value,
                    location: form.elements.location.value,
                    unit: form.elements.unit.value.trim(),
                    quantity, threshold,
                    trackMode: form.elements.trackMode.value,
                    shelfLifeDays: shelf > 0 ? shelf : null,
                    purchaseType: form.elements.purchaseType.value,
                    purchaseSite: form.elements.purchaseSite.value.trim(),
                    purchaseUrl: form.elements.purchaseUrl.value.trim(),
                    searchKeyword: form.elements.searchKeyword.value.trim(),
                    memo: form.elements.memo.value.trim(),
                    expiryDate: form.elements.trackMode.value === 'fresh' ? form.elements.expiryDate.value : '',
                    orderState: it.orderState,
                    ...C.legacyFields(it.orderState, quantity, threshold),
                    updatedAt: FV.serverTimestamp(),
                };
                try {
                    if (isNew) {
                        payload.createdAt = FV.serverTimestamp();
                        payload.orderState = 'none';
                        await db.collection('inventory').add(payload);
                        toast(`${name}을(를) 추가했습니다.`);
                    } else {
                        await db.collection('inventory').doc(it.id).set(payload, { merge: true });
                        toast(`${name}을(를) 저장했습니다.`);
                    }
                    closeModal();
                } catch (e) {
                    console.error(e);
                    toast('저장하지 못했습니다. 인터넷 연결을 확인해 주세요.', 'error');
                }
            });
            if (!isNew) {
                form.querySelector('[data-act="receive"]').addEventListener('click', () => openReceive(it));
                form.querySelector('[data-act="dispose"]').addEventListener('click', () => {
                    closeModal();
                    if (window.archiveDisposal) window.archiveDisposal(it.id);
                });
                form.querySelector('[data-act="delete"]').addEventListener('click', () => {
                    closeModal();
                    confirmBox(`'${it.name}' 품목을 삭제할까요? 목록에서 완전히 사라집니다. (점검·입고 기록은 남습니다)`, async () => {
                        try {
                            await db.collection('inventory').doc(it.id).delete();
                            toast(`${it.name}을(를) 삭제했습니다.`);
                        } catch (e) {
                            console.error(e);
                            toast('삭제하지 못했습니다.', 'error');
                        }
                    });
                });
                loadItemLogs(it.id);
            }
        });
    }

    const LOG_LABEL = { opened: '개봉', ordered: '주문함', received: '입고', disposed: '폐기' };
    async function loadItemLogs(itemId) {
        try {
            const snap = await db.collection('inventoryLogs').where('itemId', '==', itemId).limit(30).get();
            const logs = [];
            snap.forEach(doc => logs.push(doc.data(SNAP)));
            logs.sort((a, b) => (C.toMillis(b.at) || 0) - (C.toMillis(a.at) || 0));
            const el = document.getElementById('inv-item-logs');
            if (!el || !logs.length) return;
            el.innerHTML = `<div class="inv-logs-title">최근 기록</div>` + logs.slice(0, 5).map(l =>
                `<div>${mmdd(l.at)} ${hhmm(l.at)} ${LOG_LABEL[l.type] || esc(l.type)}${l.qty ? ` ${l.qty}` : ''}${l.site ? ` ${esc(l.site)}` : ''}${l.price ? ` ${won(l.price)}` : ''}${l.empName ? ` (${esc(l.empName)})` : ''}</div>`
            ).join('');
        } catch (e) { console.error(e); }
    }

    function openSettings() {
        const locs = state.config.locations.slice();
        const draw = () => `
            <h3 class="inv-modal-title">위치·점검 설정</h3>
            <div class="form-group"><label>하루 점검 횟수</label>
                <select id="inv-set-per">
                    <option value="1"${state.config.checksPerDay === 1 ? ' selected' : ''}>1회 (비수기)</option>
                    <option value="2"${state.config.checksPerDay === 2 ? ' selected' : ''}>2회 (성수기)</option>
                </select>
            </div>
            <div class="form-group"><label>보관 위치 (점검 화면에 이 순서로 나옵니다)</label>
                <ul class="inv-loc-list">${locs.map((l, i) => `
                    <li><span>${esc(l)}</span>
                        <span>
                            <button type="button" class="btn text btn-sm" data-up="${i}" aria-label="${esc(l)} 위로"${i === 0 ? ' disabled' : ''}>▲</button>
                            <button type="button" class="btn text btn-sm inv-danger-text" data-del="${i}">삭제</button>
                        </span>
                    </li>`).join('') || '<li class="inv-muted">아직 없습니다. 예: 냉장고, 냉동고, 창고</li>'}
                </ul>
                <div class="inv-inline"><input id="inv-set-loc" placeholder="새 위치 이름"><button type="button" class="btn outline-light" id="inv-set-loc-add">추가</button></div>
            </div>
            <div class="inv-modal-actions">
                <button class="btn outline-light" data-close>취소</button>
                <button class="btn primary" id="inv-set-save">저장</button>
            </div>`;
        const mount = (m) => {
            const addBtn = m.querySelector('#inv-set-loc-add');
            const input = m.querySelector('#inv-set-loc');
            const add = () => {
                const v = input.value.trim();
                if (!v || locs.includes(v)) { input.value = ''; return; }
                locs.push(v);
                rerender();
                setTimeout(() => m.querySelector('#inv-set-loc').focus(), 0);
            };
            addBtn.addEventListener('click', add);
            input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
            m.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', () => { locs.splice(+b.dataset.del, 1); rerender(); }));
            m.querySelectorAll('[data-up]').forEach(b => b.addEventListener('click', () => {
                const i = +b.dataset.up; [locs[i - 1], locs[i]] = [locs[i], locs[i - 1]]; rerender();
            }));
            m.querySelector('#inv-set-save').addEventListener('click', async () => {
                const per = parseInt(m.querySelector('#inv-set-per').value, 10) === 2 ? 2 : 1;
                try {
                    await db.collection('settings').doc('inventoryConfig').set({ checksPerDay: per, locations: locs }, { merge: true });
                    closeModal();
                    toast('설정을 저장했습니다.');
                } catch (e) {
                    console.error(e);
                    toast('설정을 저장하지 못했습니다.', 'error');
                }
            });
        };
        const rerender = () => { const per = modalContent.querySelector('#inv-set-per').value; modalContent.innerHTML = draw(); modalContent.querySelector('#inv-set-per').value = per; mount(modalContent); };
        openModal(draw(), mount);
    }

    // ---------- public ----------
    window.ykInventory = {
        show() {
            state.visible = true;
            if (board) board.classList.add('board--inv');
            render();
        },
    };
    // 다른 화면으로 나가면 렌더 중지
    const board = root.closest('.board');
    const obs = new MutationObserver(() => {
        state.visible = root.style.display !== 'none';
        // 모바일에서 화면 전체 스크롤 시 그룹 제목/완료 버튼이 따라오도록 상위 overflow 해제
        if (board) board.classList.toggle('board--inv', state.visible);
    });
    obs.observe(root, { attributes: true, attributeFilter: ['style'] });
});
