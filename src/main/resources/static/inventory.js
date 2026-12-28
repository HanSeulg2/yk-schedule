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
        zone: null,      // 점검 중인 구역 key (null이면 구역 목록)
        openId: null,    // 타일에서 수량을 고치려고 펼친 품목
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
        return e && e.qty !== undefined ? e.qty : item.quantity;
    }
    // 남은 양 품목: 저장된 칸 단계 위에 이 기기에서 고른 단계를 덮어쓴 칸 목록
    function draftSlots(item) {
        const e = draft.items[item.id];
        const lv = (e && e.levels) || {};
        return item.slots.map(sl => (lv[sl.id] === undefined ? sl : { ...sl, level: lv[sl.id] }));
    }
    const isConfirmed = (id) => !!(draft.items[id] && draft.items[id].confirmed);
    const nowTs = () => (firebase.firestore.Timestamp ? firebase.firestore.Timestamp.now() : new Date());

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
        if (history.open) showHistory(false);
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
    // ---------- 구역 ----------
    const zones = () => C.groupForCheck(state.items, state.config.locations);
    function currentZone() {
        if (!state.zone) return null;
        return zones().find(z => z.key === state.zone) || null;
    }
    const zoneDoneCount = (z) => C.zoneChecks(z, state.todayChecks).length;
    const zoneIsDone = (z) => zoneDoneCount(z) >= state.config.checksPerDay;
    function lastZoneCheck(z) {
        const arr = C.zoneChecks(z, state.todayChecks);
        return arr[arr.length - 1] || null;
    }
    function zoneRoundText(z) {
        const done = zoneDoneCount(z);
        const per = state.config.checksPerDay;
        const last = lastZoneCheck(z);
        if (!last) return `오늘 0/${per}회`;
        return `오늘 ${Math.min(done, per)}/${per}회 <span class="inv-muted">마지막 ${hhmm(last.checkedAt)} ${esc(last.checkerName || '')}</span>`;
    }
    function openZone(key) {
        state.zone = key;
        state.openId = null;
        state.summary = null;
        renderCheck();
        window.scrollTo({ top: 0 });
    }
    function closeZone() {
        state.zone = null;
        state.openId = null;
        renderCheck();
        window.scrollTo({ top: 0 });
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

    // ---------- 타이트 관리: 예비 ----------
    // 점검 중에는 이 기기에서 고른 값으로 판단
    function draftView(it) {
        return { ...it, slots: draftSlots(it), quantity: draftQty(it) };
    }
    const SPARE_AT_TEXT = ['없으면', '¼ 이하면', '½ 이하면', '¾ 이하면'];
    function spareBlockHtml(it) {
        const st = C.spareStatus(draftView(it), state.byId);
        if (!st) return '';
        const chips = st.spares.map(sp => `
            <span class="inv-spare-chip"><b>${esc(sp.amount || '예비')}</b>${sp.place ? ` · ${esc(sp.place)}` : ''}${sp.at ? ` · ${esc(mmdd(sp.at))} ${esc(hhmm(sp.at))}` : ''}${sp.by ? ` ${esc(sp.by)}` : ''}<button type="button" data-act="spare-del" data-spare="${esc(sp.id)}" aria-label="${esc(it.name)} 예비 다 씀">✕</button></span>`).join('');
        let status = '';
        if (!st.spares.length) {
            if (st.kind === 'order') status = `<span class="inv-spare-none">예비 없음</span>`;
            else if (!st.low) status = `<span class="inv-muted">${it.measure === 'level' ? SPARE_AT_TEXT[it.spareAt] + ' 예비 확인' : '기준 아래로 줄면 예비 확인'}</span>`;
        }
        const backup = st.backup ? `<span class="inv-spare-backup${st.backup.has ? '' : ' is-empty'}">${esc(st.backup.location ? st.backup.location + ' ' : '')}${esc(st.backup.name)} ${esc(st.backup.text)}</span>` : '';
        return `
            <div class="inv-spare-box">
                <span class="inv-spare-label">예비</span>${chips}${status}${backup}
                <button type="button" class="inv-spare-add" data-act="spare-add">+ 예비 만듦</button>
            </div>`;
    }
    function spareFlag(it) {
        const st = C.spareStatus(draftView(it), state.byId);
        return st && st.need ? `<span class="inv-flag need">예비 필요</span>` : '';
    }

    const MIN_LEVEL_TEXT = ['없으면 준비', '¼ 이하면 준비', '½ 이하면 준비', '¾ 이하면 준비'];
    function levelRowHtml(it) {
        const confirmed = isConfirmed(it.id);
        const slots = draftSlots(it);
        const needing = slots.filter(C.slotNeeds);
        const flag = !needing.length ? '' : (needing.every(sl => sl.spare) ? '여분 없음' : '준비 필요');
        const now = Date.now();
        return `
        <div class="inv-row inv-lvl-row${confirmed ? ' is-confirmed' : ''}${flag ? ' is-short' : ''}" data-id="${esc(it.id)}">
            <div class="inv-lvl-head">
                <div class="inv-row-name">${esc(it.name)}${flag ? `<span class="inv-flag need">${flag}</span>` : ''}${spareFlag(it)}${it.orderState === 'ordered' ? `<span class="inv-flag ordered">주문함</span>` : ''}</div>
                <button type="button" class="inv-confirm" data-act="confirm" aria-pressed="${confirmed}" aria-label="${esc(it.name)} 확인">✓</button>
            </div>
            ${slots.map(sl => {
                const age = C.slotAgeInfo(it, it.slots.find(x => x.id === sl.id), now);
                const label = sl.name || (slots.length > 1 ? '칸' : '남은 양');
                return `
                <div class="inv-slot" data-slot="${esc(sl.id)}">
                    <div class="inv-slot-label">
                        <span class="inv-slot-name">${esc(label)}${sl.spare ? '<span class="inv-spare">여분</span>' : ''}</span>
                        <span class="inv-slot-sub${age ? ' ' + age.level : ''}">${age ? esc(age.label) : MIN_LEVEL_TEXT[sl.minLevel]}</span>
                    </div>
                    <div class="inv-pan" role="radiogroup" aria-label="${esc(it.name)} ${esc(label)} 남은 양">
                        ${C.LEVEL_LABELS.map((t, lv) => `<button type="button" data-act="lvl" data-lv="${lv}" role="radio" aria-checked="${lv === sl.level}" class="${lv < sl.level ? 'is-under' : ''}${lv === sl.level ? ' is-on' : ''}${lv === 0 && sl.level === 0 ? ' is-empty' : ''}">${t}</button>`).join('')}
                    </div>
                </div>`;
            }).join('')}
            ${spareBlockHtml(it)}
        </div>`;
    }

    function rowHtml(it) {
        if (it.measure === 'level') return levelRowHtml(it);
        return tileHtml(it);
    }

    // 구역 안 품목 타일: 평소엔 이름과 수량만, 누르면 펼쳐서 숫자를 고친다
    function tileHtml(it) {
        const e = draft.items[it.id];
        const touched = C.isTouched(e);
        const qty = draftQty(it);
        const short = qty < it.threshold;
        const open = state.openId === it.id;
        const shortLabel = C.isInHouse(it) ? '만들기' : '부족';
        const fresh = C.freshInfo(it, Date.now());
        const exp = C.expiryInfo(it, Date.now());
        const expCls = exp && exp.level === 'danger' ? ' is-expiring' : (exp && exp.level === 'warn' ? ' is-expiry-warn' : '');
        const unit = it.unit ? ` ${esc(it.unit)}` : '';
        let tag = '';
        if (short) tag = `<span class="inv-tile-tag short">${shortLabel}</span>`;
        else if (touched) tag = `<span class="inv-tile-tag fixed">고침</span>`;
        return `
        <div class="inv-row inv-tile${touched ? ' is-touched' : ''}${short ? ' is-short' : ''}${open ? ' is-open' : ''}${expCls}" data-id="${esc(it.id)}">
            <button type="button" class="inv-tile-face" data-act="tile" aria-expanded="${open}">
                <span class="inv-row-name">${esc(it.name)}</span>
                <span class="inv-tile-q"><span class="inv-tile-when">${touched ? '지금' : '지난번'}</span> <b>${qty}</b>${unit} · 기준 ${it.threshold}</span>
                ${exp ? `<span class="inv-exp ${exp.level}">${esc(exp.label)}</span>` : ''}
                ${it.orderState === 'ordered' ? `<span class="inv-flag ordered">주문함</span>` : ''}
                ${it.tight ? (() => { const st = C.spareStatus(draftView(it), state.byId); return st.need ? `<span class="inv-flag need">예비 필요</span>` : (st.spares.length ? `<span class="inv-tile-spare">예비 ${st.spares.length}</span>` : ''); })() : ''}
                ${tag}
            </button>
            ${open ? `
            <div class="inv-tile-edit">
                <div class="inv-row-meta">
                    ${fresh ? `<span class="inv-fresh ${fresh.level}">${esc(fresh.label)}</span><button type="button" class="inv-open-btn" data-act="open">개봉</button>` : ''}
                </div>
                <div class="inv-stepper">
                    <button type="button" data-act="dec" aria-label="${esc(it.name)} 하나 줄이기">−</button>
                    <input type="text" inputmode="numeric" pattern="[0-9]*" value="${qty}" data-act="qty" aria-label="${esc(it.name)} 수량">
                    <button type="button" data-act="inc" aria-label="${esc(it.name)} 하나 늘리기">+</button>
                </div>
            </div>
            ${spareBlockHtml(it)}` : ''}
        </div>`;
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
        const z = currentZone();
        if (z) renderZone(z);
        else { state.zone = null; renderZoneList(); }
    }

    function summaryHtml() {
        const sm = state.summary;
        if (!sm) return '';
        const next = sm.nextKey ? zones().find(z => z.key === sm.nextKey && !zoneIsDone(z)) : null;
        return `
            <div class="inv-summary">
                <div>
                    <strong>${esc(sm.zoneTitle)} 점검을 저장했습니다.</strong>
                    <div class="inv-muted">${sm.count}개 품목${sm.shortage ? `, 부족 ${sm.shortage}개를 주문 목록에 올렸습니다.` : ', 주문할 품목은 없습니다.'}</div>
                </div>
                ${next ? `<button class="btn primary" data-act="zone" data-zone="${esc(next.key)}">다음: ${esc(next.title)} 점검하기</button>` : ''}
                ${sm.shortage ? `<button class="btn outline-light" data-act="go-order">주문 목록 보기</button>` : ''}
                <button class="inv-x" data-act="close-summary" aria-label="닫기">×</button>
            </div>`;
    }

    function spareAlertHtml() {
        const list = C.spareAlerts(state.items, state.byId);
        if (!list.length) return '';
        return `
            <section class="inv-spare-alert" aria-label="예비가 필요한 품목">
                <h4>예비가 필요해요 ${list.length}</h4>
                ${list.map(({ item: it, status: st }) => `
                    <div class="inv-spare-alert-row">
                        <div>
                            <div>${esc(it.name)} <span class="inv-zone-warn">${esc(C.stockText(it))}</span>${it.location ? ` <span class="inv-muted">${esc(it.location)}</span>` : ''}</div>
                            <div class="inv-muted">예비 없음${st.backup ? ` · ${esc(st.backup.location ? st.backup.location + ' ' : '')}${esc(st.backup.name)} ${st.backup.has ? esc(st.backup.text) + ' 있음' : '없음'}` : ''}</div>
                        </div>
                        <span class="inv-spare-tag${st.kind === 'order' ? ' is-order' : ''}">${st.kind === 'order' ? '주문 필요' : '꺼내서 준비'}</span>
                    </div>`).join('')}
            </section>`;
    }

    function renderZoneList() {
        const el = panes.check;
        const zs = zones();
        const done = zs.filter(zoneIsDone);
        const left = zs.filter(z => !zoneIsDone(z)).reduce((n, z) => n + z.items.length, 0);
        const now = Date.now();
        el.innerHTML = `
            ${summaryHtml()}
            ${spareAlertHtml()}
            ${handoverSuggestHtml()}
            ${makeListHtml()}
            <section class="inv-zone-today" aria-live="polite">
                <h3>${done.length === zs.length ? '오늘 점검할 구역을 모두 봤어요' : `오늘 점검할 구역 ${zs.length}곳 중 ${done.length}곳 끝`}</h3>
                <p class="inv-muted">${left ? `남은 품목 ${left}개 · 구역 하나씩 나눠서 해도 돼요` : `하루 ${state.config.checksPerDay}회 기준`}</p>
                <div class="inv-progress-track"><div class="inv-progress-bar" style="width:${zs.length ? (done.length / zs.length) * 100 : 0}%"></div></div>
            </section>
            ${(() => { const n = C.countExpiring(state.items, now); return n ? `<div class="inv-exp-alert" role="status">유통기한이 지났거나 2일 안에 끝나는 품목이 ${n}개 있습니다. 표시된 구역을 먼저 확인해 주세요.</div>` : ''; })()}
            <div class="inv-zones">
                ${zs.map(z => {
                    const isDone = zoneIsDone(z);
                    const last = lastZoneCheck(z);
                    const short = z.items.filter(i => i.orderState === 'needed').length;
                    const expN = C.countExpiring(z.items, now);
                    const touched = z.items.filter(i => C.isTouched(draft.items[i.id])).length;
                    const spareN = z.items.reduce((n, i) => n + i.spares.length, 0);
                    const spareNeed = z.items.filter(i => { const st = C.spareStatus(i, state.byId); return st && st.need; }).length;
                    const per = state.config.checksPerDay;
                    const bits = [`${z.items.length}개`];
                    if (last) bits.push(`${hhmm(last.checkedAt)} ${esc(last.checkerName || '')}`);
                    if (per > 1) bits.push(`오늘 ${Math.min(zoneDoneCount(z), per)}/${per}회`);
                    if (short) bits.push(`<span class="inv-zone-warn">부족 ${short}</span>`);
                    if (expN) bits.push(`<span class="inv-zone-warn">유통기한 임박 ${expN}</span>`);
                    if (spareN) bits.push(`예비 ${spareN}개`);
                    if (spareNeed) bits.push(`<span class="inv-zone-warn">예비 필요 ${spareNeed}</span>`);
                    if (touched && !isDone) bits.push(`<span class="inv-zone-draft">세던 중 ${touched}개</span>`);
                    return `
                    <button type="button" class="inv-zone${isDone ? ' is-done' : ''}" data-act="zone" data-zone="${esc(z.key)}">
                        <span class="inv-zone-main">
                            <span class="inv-zone-name">${esc(z.title)}</span>
                            <span class="inv-zone-sub">${bits.join(' · ')}</span>
                        </span>
                        <span class="inv-zone-go">${isDone ? '완료 ✓' : (touched ? '이어서 하기' : '점검하기')}</span>
                    </button>`;
                }).join('')}
            </div>`;
    }

    function zoneFootText(z) {
        const untouched = z.items.filter(i => !C.isTouched(draft.items[i.id])).length;
        const fixed = z.items.length - untouched;
        return {
            note: fixed ? `고친 품목 ${fixed}개` : '바뀐 것이 없으면 바로 저장해도 돼요',
            btn: untouched && fixed ? `나머지 ${untouched}개는 그대로 두고 저장` : (fixed ? `${z.title} 저장` : '모두 지난번 그대로 저장'),
        };
    }

    function renderZone(z) {
        const el = panes.check;
        const ft = zoneFootText(z);
        el.innerHTML = `
            <div class="inv-zone-top">
                <button type="button" class="inv-back" data-act="zone-back">‹ 구역 목록</button>
                <h3 class="inv-zone-title">${esc(z.title)}</h3>
            </div>
            <div class="inv-check-head">
                <label class="inv-checker">점검자
                    <select id="inv-checker">${checkerOptions()}</select>
                </label>
                <div class="inv-round">${zoneRoundText(z)}</div>
            </div>
            <p class="inv-zone-hint">지난번과 같으면 그냥 두세요. <strong>줄어든 것만 눌러서</strong> 숫자를 고치면 됩니다.</p>
            <div class="inv-tiles">
                ${z.items.map(rowHtml).join('')}
            </div>
            <div class="inv-check-foot">
                <span class="inv-foot-note">${ft.note}</span>
                <button class="btn primary inv-complete" data-act="zone-save">${esc(ft.btn)}</button>
            </div>`;
    }

    function refreshRow(id) {
        const it = state.byId[id];
        const row = panes.check.querySelector(`.inv-row[data-id="${CSS.escape(id)}"]`);
        if (!it || !row) return;
        const a = document.activeElement;
        const focusAct = a && row.contains(a) ? a.dataset.act : null;
        if (focusAct === 'qty') {
            // 직접 입력 중: 다시 그리지 않고 표시만 맞춘다 (키보드 유지)
            const qty = draftQty(it);
            row.classList.add('is-touched');
            row.classList.toggle('is-short', qty < it.threshold);
            const q = row.querySelector('.inv-tile-q b');
            if (q) q.textContent = qty;
            const w = row.querySelector('.inv-tile-when');
            if (w) w.textContent = '지금';
        } else {
            row.insertAdjacentHTML('afterend', rowHtml(it));
            const next = row.nextElementSibling;
            row.remove();
            if (focusAct) { const b = next.querySelector(`[data-act="${focusAct}"]`); if (b) b.focus(); }
        }
        refreshZoneFoot();
    }

    function refreshZoneFoot() {
        const z = currentZone();
        if (!z) return;
        const ft = zoneFootText(z);
        const note = panes.check.querySelector('.inv-foot-note');
        if (note) note.textContent = ft.note;
        const btn = panes.check.querySelector('.inv-complete');
        if (btn && !btn.disabled) btn.textContent = ft.btn;
    }

    function toggleTile(id) {
        const prev = state.openId;
        state.openId = prev === id ? null : id;
        if (prev && prev !== id) refreshRow(prev);
        refreshRow(id);
    }

    function setDraft(id, qty, confirmed) {
        draft.items[id] = { qty: Math.max(0, qty), confirmed };
        saveDraft();
        refreshRow(id);
    }
    function setLevel(id, slotId, lv) {
        const prev = draft.items[id] || {};
        draft.items[id] = { levels: { ...(prev.levels || {}), [slotId]: lv }, confirmed: true };
        saveDraft();
        refreshRow(id);
    }
    function toggleConfirm(it) {
        const e = draft.items[it.id];
        const on = !(e && e.confirmed);
        if (it.measure === 'level') draft.items[it.id] = { levels: (e && e.levels) || {}, confirmed: on };
        else draft.items[it.id] = { qty: draftQty(it), confirmed: on };
        saveDraft();
        refreshRow(it.id);
    }

    // ---------- 지금 만들 것 (저장된 점검 결과 기준) ----------
    function currentEmpName() {
        const sel = document.getElementById('inv-checker');
        if (sel && sel.value) return sel.options[sel.selectedIndex].text;
        const saved = localStorage.getItem(CHECKER_KEY) || '';
        const emp = (window.ykGetEmployees ? window.ykGetEmployees() : []).find(e => e.id === saved);
        return emp ? emp.name : '';
    }

    function entrySub(e) {
        if (e.slotId === '') return `지금 ${esc(e.levelText)}`;
        const where = e.slotName ? `${esc(e.slotName)} · ` : '';
        return `${where}지금 ${esc(e.levelText)}`;
    }
    function miniBar(e) {
        const pct = e.level === null ? 0 : (e.level / C.MAX_LEVEL) * 100;
        return `<span class="inv-mini" aria-hidden="true"><i style="width:${pct}%"></i></span>`;
    }

    function makeListHtml() {
        const list = C.makeList(state.items);
        if (!list.length) return '';
        return `
            <section class="inv-make" aria-label="지금 만들 것">
                <div class="inv-make-head"><strong>지금 만들 것 ${list.length}</strong><span class="inv-muted">마지막 점검 기준</span></div>
                ${list.map(e => `
                    <div class="inv-make-row" data-item="${esc(e.itemId)}" data-slot="${esc(e.slotId)}">
                        ${miniBar(e)}
                        <div class="inv-make-text">
                            <div>${esc(e.name)}${e.spare ? ' 여분' : ''}${e.stage === 'ready' ? '<span class="inv-chip">조리 완료</span>' : ''}</div>
                            <div class="inv-muted">${entrySub(e)}</div>
                        </div>
                        ${e.slotId ? `<button type="button" class="btn outline-light btn-sm" data-act="made">만들었음</button>` : ''}
                    </div>`).join('')}
            </section>`;
    }

    async function markMade(itemId, slotId, opts) {
        const it = state.byId[itemId];
        const empName = (opts && opts.empName) || currentEmpName();
        try {
            if (it && slotId && it.measure === 'level') {
                await db.collection('inventory').doc(it.id).set({
                    slots: C.applyMade(it, slotId, nowTs()), updatedAt: FV.serverTimestamp(),
                }, { merge: true });
                const sl = it.slots.find(x => x.id === slotId);
                logEvent(it, 'made', { slotId, slotName: sl ? sl.name : '', empName });
            }
            await markHandoversMade(itemId, slotId, empName);
            toast(`${it ? C.slotTitle(it, it.slots.find(x => x.id === slotId)) : '재료'}: 만들었음으로 기록했습니다.`);
        } catch (e) {
            console.error(e);
            toast('저장하지 못했습니다. 인터넷 연결을 확인해 주세요.', 'error');
        }
    }

    async function recentHandovers() {
        const snap = await db.collection('handovers').orderBy('createdAt', 'desc').limit(50).get();
        const arr = [];
        snap.forEach(doc => arr.push({ id: doc.id, ...doc.data() }));
        return arr;
    }

    // 확인 안 된 인수인계 중 같은 재료가 있으면 "만들었음" 표시
    async function markHandoversMade(itemId, slotId, empName) {
        const key = C.entryKey({ itemId, slotId });
        const hs = await recentHandovers();
        const jobs = hs.filter(h => (h.makeItems || []).some(e => C.entryKey(e) === key) && !(h.made && h.made[key]))
            .map(h => db.collection('handovers').doc(h.id).set({
                made: { ...(h.made || {}), [key]: { by: empName || '', at: nowTs() } },
            }, { merge: true }));
        await Promise.all(jobs);
    }

    // ---------- 조리 완료 → 인수인계 추천 ----------
    function handoverSuggestHtml() {
        const sug = state.summary && state.summary.handover;
        if (!sug || !sug.length) return '';
        const preview = handoverContent(sug.filter((_, i) => !state.summary.skip[i]), state.summary.checker);
        return `
            <section class="inv-ho" aria-label="인수인계 추천">
                <div class="inv-make-head"><strong>인수인계로 넘길까요?</strong><span class="inv-chip">조리 완료</span></div>
                <p class="inv-muted">다음 근무자가 바로 만들 수 있게 인수인계에 올립니다.</p>
                ${sug.map((e, i) => `
                    <label class="inv-ho-row">
                        <input type="checkbox" data-act="ho-pick" data-i="${i}"${state.summary.skip[i] ? '' : ' checked'}>
                        <span><span>${esc(C.slotTitle({ name: e.name }, e.slotName ? { name: e.slotName } : null))}</span><span class="inv-muted">지금 ${esc(e.levelText)}</span></span>
                    </label>`).join('')}
                <div class="inv-ho-preview">${esc(preview)}</div>
                <div class="inv-ho-actions">
                    <button type="button" class="btn outline-light" data-act="ho-skip">안 넘김</button>
                    <button type="button" class="btn primary" data-act="ho-post">인수인계에 올리기</button>
                </div>
            </section>`;
    }

    function handoverContent(entries, checker) {
        const list = entries.map(e => `- ${C.slotTitle({ name: e.name }, e.slotName ? { name: e.slotName } : null)} (지금 ${e.levelText})`).join('\n');
        return `[재고 점검] 만들어 주세요\n${list}${checker ? `\n(${checker} ${state.summary && state.summary.time ? state.summary.time : ''} 점검)` : ''}`;
    }

    async function postHandover() {
        const sm = state.summary;
        if (!sm || !sm.handover) return;
        const entries = sm.handover.filter((_, i) => !sm.skip[i]);
        if (!entries.length) { toast('넘길 재료를 하나 이상 골라 주세요.', 'error'); return; }
        try {
            await db.collection('handovers').add({
                empId: sm.checkerId,
                empName: sm.checker,
                content: handoverContent(entries, sm.checker),
                source: 'inventoryCheck',
                makeItems: entries.map(e => ({ itemId: e.itemId, slotId: e.slotId || '', name: e.name, slotName: e.slotName || '', levelText: e.levelText, level: e.level })),
                made: {},
                createdAt: FV.serverTimestamp(),
                checkedBy: [],
            });
            sm.handover = null;
            renderCheck();
            toast('인수인계에 올렸습니다.');
        } catch (e) {
            console.error(e);
            toast('인수인계에 올리지 못했습니다. 인터넷 연결을 확인해 주세요.', 'error');
        }
    }

    panes.check.addEventListener('click', (ev) => {
        const t = ev.target.closest('[data-act]');
        if (!t) return;
        const act = t.dataset.act;
        if (act === 'go-manage') { root.querySelector('.inv-tab[data-tab="manage"]').click(); return; }
        if (act === 'go-order') { state.summary = null; switchTab('order'); return; }
        if (act === 'close-summary') { state.summary = null; renderCheck(); return; }
        if (act === 'zone') { openZone(t.dataset.zone); return; }
        if (act === 'zone-back') { closeZone(); return; }
        if (act === 'zone-save') { saveZone(); return; }
        if (act === 'ho-post') { postHandover(); return; }
        if (act === 'ho-skip') { if (state.summary) state.summary.handover = null; renderCheck(); return; }
        if (act === 'ho-pick') {
            if (state.summary) state.summary.skip[+t.dataset.i] = !t.checked;
            const pv = panes.check.querySelector('.inv-ho-preview');
            if (pv && state.summary) pv.textContent = handoverContent(state.summary.handover.filter((_, i) => !state.summary.skip[i]), state.summary.checker);
            return;
        }
        if (act === 'made') {
            const r = t.closest('.inv-make-row');
            if (!currentEmpName()) { toast('점검자 이름을 먼저 선택해 주세요. 누가 만들었는지 기록합니다.', 'error'); const s = document.getElementById('inv-checker'); if (s) s.focus(); return; }
            t.disabled = true;
            markMade(r.dataset.item, r.dataset.slot);
            return;
        }
        const row = t.closest('.inv-row');
        if (!row) return;
        const id = row.dataset.id;
        const it = state.byId[id];
        if (!it) return;
        const cur = draftQty(it);
        if (act === 'lvl') {
            const slot = t.closest('.inv-slot');
            if (slot) setLevel(id, slot.dataset.slot, +t.dataset.lv);
        } else if (act === 'inc') setDraft(id, cur + 1, true);
        else if (act === 'dec') setDraft(id, cur - 1, true);
        else if (act === 'tile') toggleTile(id);
        else if (act === 'spare-add') openSpareSheet(it);
        else if (act === 'spare-del') useSpare(it, t.dataset.spare);
        else if (act === 'confirm') toggleConfirm(it);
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

    // 예비 만듦: 얼마나 · 어디에 · 누가 (점검 화면, 비밀번호 없음. 품목 설정은 바꾸지 않음)
    function openSpareSheet(it) {
        const emps = window.ykGetEmployees ? window.ykGetEmployees() : [];
        const sel = document.getElementById('inv-checker');
        const defEmp = (sel && sel.value) || localStorage.getItem(CHECKER_KEY) || '';
        const amounts = it.measure === 'level' ? ['1/6 밧드', '1/3 밧드', '1/2 밧드'] : [1, 2, 3].map(n => `${n}${it.unit || '개'}`);
        const places = state.config.locations.length ? state.config.locations : (it.location ? [it.location] : []);
        const chip = (name, value, label, on) => `<label><input type="radio" name="${name}" value="${esc(value)}"${on ? ' checked' : ''}><span>${esc(label)}</span></label>`;
        openModal(`
            <h3 class="inv-modal-title">${esc(it.name)} 예비 만들었어요</h3>
            <form id="inv-spare-form" class="inv-form" autocomplete="off">
                <p class="inv-hint">만든 예비는 점검 때 같이 보여요. 다 쓰면 ✕를 눌러 지워 주세요.</p>
                <fieldset class="inv-chips"><legend>얼마나?</legend>
                    ${amounts.map((a, i) => chip('amount', a, a, i === 0)).join('')}
                    ${chip('amount', '__custom__', '직접 입력', false)}
                </fieldset>
                <div class="form-group" data-custom hidden><input name="amountCustom" placeholder="예: 반 통, 2봉"></div>
                ${places.length ? `<fieldset class="inv-chips"><legend>어디에 뒀나요?</legend>
                    ${places.map(pl => chip('place', pl, pl, pl === it.location)).join('')}
                </fieldset>` : ''}
                <fieldset class="inv-chips"><legend>누가 만들었나요?</legend>
                    ${emps.map(e => chip('by', e.id, e.name, e.id === defEmp)).join('')}
                </fieldset>
                <div class="inv-modal-actions">
                    <button type="button" class="btn outline-light" data-close>취소</button>
                    <button type="submit" class="btn primary">예비 저장</button>
                </div>
            </form>`, (m) => {
            const form = m.querySelector('#inv-spare-form');
            const custom = form.querySelector('[data-custom]');
            form.addEventListener('change', () => { custom.hidden = form.elements.amount.value !== '__custom__'; });
            form.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                let amount = form.elements.amount.value;
                if (amount === '__custom__') amount = form.elements.amountCustom.value.trim();
                if (!amount) { toast('얼마나 만들었는지 적어 주세요.', 'error'); return; }
                const byId = form.elements.by ? form.elements.by.value : '';
                const emp = emps.find(e => e.id === byId);
                if (!emp) { toast('누가 만들었는지 골라 주세요.', 'error'); return; }
                const place = form.elements.place ? form.elements.place.value : (it.location || '');
                const sp = { id: C.newSpareId(), amount, place, by: emp.name, byId: emp.id, at: nowTs() };
                const cur = state.byId[it.id] || it;
                try {
                    await db.collection('inventory').doc(it.id).set({ spares: cur.spares.concat([sp]), updatedAt: FV.serverTimestamp() }, { merge: true });
                    db.collection('inventoryLogs').add({ itemId: it.id, itemName: it.name, type: 'spare-made', empName: emp.name, amount, place, at: FV.serverTimestamp() }).catch(e => console.error('log', e));
                    closeModal();
                    toast(`${it.name} 예비 ${amount}을(를) 기록했습니다.`);
                } catch (e) {
                    console.error(e);
                    toast('저장하지 못했습니다. 인터넷 연결을 확인해 주세요.', 'error');
                }
            });
        });
    }

    function useSpare(it, spareId) {
        const cur = state.byId[it.id] || it;
        const sp = cur.spares.find(x => x.id === spareId);
        if (!sp) return;
        confirmBox(`${it.name} 예비 ${sp.amount}을(를) 다 썼나요? 목록에서 지웁니다.`, async () => {
            try {
                const latest = state.byId[it.id] || cur;
                await db.collection('inventory').doc(it.id).set({ spares: latest.spares.filter(x => x.id !== spareId), updatedAt: FV.serverTimestamp() }, { merge: true });
                db.collection('inventoryLogs').add({ itemId: it.id, itemName: it.name, type: 'spare-used', empName: currentEmpName(), amount: sp.amount, place: sp.place, at: FV.serverTimestamp() }).catch(e => console.error('log', e));
                toast(`${it.name} 예비를 다 쓴 것으로 기록했습니다.`);
            } catch (e) {
                console.error(e);
                toast('저장하지 못했습니다. 인터넷 연결을 확인해 주세요.', 'error');
            }
        }, '다 씀');
    }

    function logEvent(it, type, extra) {
        const sel = document.getElementById('inv-checker');
        const empName = sel && sel.selectedIndex > 0 ? sel.options[sel.selectedIndex].text : '';
        db.collection('inventoryLogs').add({
            itemId: it.id, itemName: it.name, type, empName, at: FV.serverTimestamp(), ...extra,
        }).catch(e => console.error('log', e));
    }

    // 구역 저장: 손대지 않은 품목은 지난번 수량 그대로 확인한 것으로 저장
    function saveZone() {
        const z = currentZone();
        if (!z) return;
        const sel = document.getElementById('inv-checker');
        if (!sel || !sel.value) {
            toast('점검자 이름을 먼저 선택해 주세요.', 'error');
            if (sel) sel.focus();
            return;
        }
        const result = C.computeCheckResult(z.items, C.zoneDraft(z.items, draft.items));
        saveCheck(result, sel.value, sel.options[sel.selectedIndex].text, z);
    }

    async function saveCheck(result, empId, empName, zone) {
        const btn = panes.check.querySelector('.inv-complete');
        if (btn) { btn.disabled = true; btn.textContent = '저장 중...'; }
        const shortage = new Set(result.shortageIds);
        const cleared = new Set(result.clearedIds);
        const batch = db.batch();
        const counts = {};
        result.updates.forEach(u => {
            const it = state.byId[u.id];
            if (u.measure === 'level') {
                batch.set(db.collection('inventory').doc(u.id), { slots: u.slots, updatedAt: FV.serverTimestamp() }, { merge: true });
                counts[u.id] = { name: u.name, levelsBefore: u.levelsBefore, levelsAfter: u.levelsAfter };
                return;
            }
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
            zone: zone.key,
            zoneTitle: zone.title,
            round: zoneDoneCount(zone) + 1,
            checkerEmpId: empId,
            checkerName: empName,
            checkedAt: FV.serverTimestamp(),
            counts,
            shortageIds: result.shortageIds,
        });
        try {
            await batch.commit();
            zone.items.forEach(i => { delete draft.items[i.id]; });
            saveDraft();
            const after = state.todayChecks.concat([{ zone: zone.key, counts }]);
            const next = C.nextZone(zones(), after, state.config.checksPerDay, zone.key);
            let handover = null;
            if (result.handoverSuggest.length) {
                try { handover = C.filterNewSuggestions(result.handoverSuggest, await recentHandovers()); } catch (e) { handover = result.handoverSuggest; }
            }
            state.summary = {
                zoneTitle: zone.title, nextKey: next ? next.key : null,
                count: result.updates.length, shortage: result.shortageIds.length,
                handover: handover && handover.length ? handover : null,
                skip: {}, checker: empName, checkerId: empId, time: hhmm({ toMillis: () => Date.now() }),
            };
            state.zone = null;
            state.openId = null;
            window.scrollTo({ top: 0 });
            renderCheck();
        } catch (e) {
            console.error(e);
            toast('점검 결과를 저장하지 못했습니다. 세던 숫자는 그대로 있으니 다시 눌러 주세요.', 'error');
            if (btn) { btn.disabled = false; btn.textContent = zoneFootText(zone).btn; }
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
        const spareAlert = spareAlertHtml();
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
            ${spareAlert}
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
        if (history.open) return; // 이력을 보는 동안에는 품목 목록을 그리지 않는다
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
                                ${it.stage ? `<span>${esc(C.STAGE_LABEL[it.stage])}</span>` : ''}
                                ${it.category ? `<span>${esc(it.category)}</span>` : ''}
                                <span>${it.measure === 'level' ? '남은 양' : (it.trackMode === 'fresh' ? '신선 관리' : '수량만')}</span>
                                ${(() => { const e = C.expiryInfo(it, Date.now()); return e ? `<span class="inv-exp ${e.level}">${esc(e.label)}</span>` : ''; })()}
                                ${C.isInHouse(it) ? '' : `<span>${it.purchaseType === 'search' ? '최저가 검색' : esc(it.purchaseSite || '구매처 미지정')}</span>`}
                            </span>
                        </span>
                        ${it.measure === 'level'
                            ? `<span class="inv-manage-qty inv-manage-lv">${it.slots.map(sl => esc(C.levelLabel(sl.level))).join(' · ')}</span>`
                            : `<span class="inv-manage-qty">${it.quantity}<span class="inv-muted"> / ${it.threshold}</span></span>`}
                    </button>`).join('')}
            </div>`).join('') + (items.length ? '' : `<div class="inv-empty"><p>'${esc(q)}'에 맞는 품목이 없습니다.</p></div>`);
    }

    // ---------- 점검 이력 ----------
    // 비용: 열었을 때만 HISTORY_PAGE건씩 읽는다 (실시간 구독 없음)
    const HISTORY_PAGE = 30;
    const historyEl = document.getElementById('inv-history');
    const historyList = document.getElementById('inv-history-list');
    const historyDate = document.getElementById('inv-history-date');
    const historyAll = document.getElementById('inv-history-all');
    const history = { open: false, docs: [], last: null, more: false, status: 'idle', openIds: new Set(), seq: 0 };

    function showHistory(on) {
        history.open = on;
        history.seq++; // 닫은 뒤 도착한 응답은 버린다
        document.getElementById('inv-manage-items').hidden = on;
        historyEl.hidden = !on;
        if (on) {
            historyDate.value = '';
            historyDate.max = todayStr();
            loadHistory(true);
        } else {
            renderManage();
        }
        window.scrollTo({ top: 0 });
    }

    async function loadHistory(reset) {
        const seq = ++history.seq;
        const date = historyDate.value;
        if (reset) { history.docs = []; history.last = null; history.more = false; history.openIds.clear(); }
        history.status = 'loading';
        historyAll.hidden = !date;
        renderHistory();
        try {
            const col = db.collection('inventoryChecks');
            let q;
            if (date) {
                q = col.where('date', '==', date);
            } else {
                q = col.orderBy('checkedAt', 'desc');
                if (history.last) q = q.startAfter(history.last);
                q = q.limit(HISTORY_PAGE);
            }
            const snap = await q.get();
            if (seq !== history.seq) return;
            const docs = [];
            snap.forEach(doc => docs.push({ id: doc.id, ...doc.data(SNAP) }));
            if (date) docs.sort((a, b) => (C.toMillis(b.checkedAt) || 0) - (C.toMillis(a.checkedAt) || 0));
            history.docs = history.docs.concat(docs);
            history.last = snap.docs[snap.docs.length - 1] || history.last;
            history.more = !date && snap.docs.length === HISTORY_PAGE;
            history.status = 'done';
        } catch (e) {
            if (seq !== history.seq) return;
            console.error(e);
            history.status = 'error';
        }
        renderHistory();
    }

    function historyPartHtml(p) {
        const label = p.label ? `<span class="inv-muted">${esc(p.label)}</span> ` : '';
        if (p.diff === 0 || p.before === null) return `<span class="inv-hist-qty">${label}<b>${esc(p.after)}</b></span>`;
        return `<span class="inv-hist-qty">${label}${esc(p.before)} <span aria-hidden="true">→</span><span class="inv-sr">에서</span> <b class="${p.diff < 0 ? 'is-down' : 'is-up'}">${esc(p.after)}</b></span>`;
    }

    function historyDetailHtml(d) {
        const shortTag = (r) => (r.short ? ' <span class="inv-hist-short">부족</span>' : '');
        const changed = d.changed.map(r => `
            <li><span class="inv-hist-name">${esc(r.name)}${shortTag(r)}</span>
                <span class="inv-hist-qtys">${r.parts.map(historyPartHtml).join('')}</span></li>`).join('');
        const same = d.same.map(r => `
            <li><span class="inv-hist-name">${esc(r.name)}${shortTag(r)}</span>
                <span class="inv-hist-qtys">${r.parts.map(historyPartHtml).join('')}</span></li>`).join('');
        return (changed ? `<h5>수량이 바뀐 품목 ${d.changed.length}개</h5><ul>${changed}</ul>` : '')
            + (same ? `<h5>지난번 그대로 ${d.same.length}개</h5><ul class="is-same">${same}</ul>` : '')
            + (d.total ? '' : '<p class="inv-muted">저장된 품목이 없습니다.</p>');
    }

    function renderHistory() {
        const today = todayStr();
        const groups = C.groupChecksByDate(history.docs);
        let html = groups.map((g, gi) => {
            // 더 불러올 기록이 있으면 마지막 날짜는 건수가 덜 세어졌을 수 있어 표시하지 않는다
            const partial = history.more && gi === groups.length - 1;
            return `
            <section class="inv-group">
                <h4 class="inv-group-head"><span>${g.date === today ? '오늘 ' : ''}${esc(C.dateLabel(g.date, today))}</span>${partial ? '' : `<span class="inv-group-count">${g.checks.length}건</span>`}</h4>
                <div class="inv-hist-day">${g.checks.map(c => {
                    const d = C.checkDetail(c, state.byId);
                    const open = history.openIds.has(c.id);
                    return `
                    <div class="inv-hist-item">
                        <button type="button" class="inv-hist-row" data-check="${esc(c.id)}" aria-expanded="${open}" aria-controls="inv-hist-${esc(c.id)}">
                            <span class="inv-hist-time">${hhmm(c.checkedAt)}</span>
                            <span class="inv-hist-main">
                                <span class="inv-hist-who">${esc(c.checkerName || '이름 없음')}</span>
                                <span class="inv-hist-zone">${esc(d.title)}, ${d.total}개 확인</span>
                            </span>
                            <span class="inv-hist-sum">
                                <span class="${d.changed.length ? 'inv-hist-changed' : 'inv-muted'}">${d.changed.length ? `${d.changed.length}개 바뀜` : '그대로'}</span>
                                ${d.shortage ? `<span class="inv-hist-short">부족 ${d.shortage}</span>` : ''}
                            </span>
                            <span class="inv-hist-chev" aria-hidden="true"></span>
                        </button>
                        <div class="inv-hist-detail" id="inv-hist-${esc(c.id)}"${open ? '' : ' hidden'}>${open ? historyDetailHtml(d) : ''}</div>
                    </div>`;
                }).join('')}</div>
            </section>`;
        }).join('');
        if (history.status === 'loading') {
            html += '<p class="inv-hist-note inv-muted" role="status">불러오는 중...</p>';
        } else if (history.status === 'error') {
            html += `<div class="inv-hist-note"><p>점검 이력을 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.</p><button type="button" class="inv-ghost" data-act="hist-retry">다시 불러오기</button></div>`;
        } else if (!groups.length) {
            html += `<div class="inv-empty"><p>${historyDate.value ? '이 날짜에는 점검 기록이 없습니다.' : '아직 점검 기록이 없습니다.'}</p><p class="inv-muted">${historyDate.value ? '다른 날짜를 고르거나 전체 보기를 눌러 주세요.' : '점검 탭에서 구역을 저장하면 여기에 쌓입니다.'}</p></div>`;
        } else if (history.more) {
            html += '<button type="button" class="inv-ghost inv-hist-more" data-act="hist-more">이전 기록 더 보기</button>';
        }
        historyList.innerHTML = html;
    }

    document.getElementById('inv-history-btn').addEventListener('click', () => requireAdmin(() => showHistory(true)));
    document.getElementById('inv-history-back').addEventListener('click', () => showHistory(false));
    historyDate.addEventListener('change', () => loadHistory(true));
    historyAll.addEventListener('click', () => { historyDate.value = ''; loadHistory(true); });
    historyList.addEventListener('click', (ev) => {
        const act = ev.target.closest('[data-act]');
        if (act) { loadHistory(false); return; } // 더 보기 · 다시 불러오기: 읽은 데까지는 두고 이어서
        const row = ev.target.closest('.inv-hist-row');
        if (!row) return;
        const id = row.dataset.check;
        const check = history.docs.find(c => c.id === id);
        if (!check) return;
        const open = !history.openIds.has(id);
        if (open) history.openIds.add(id); else history.openIds.delete(id);
        row.setAttribute('aria-expanded', String(open));
        const box = row.nextElementSibling;
        box.innerHTML = open ? historyDetailHtml(C.checkDetail(check, state.byId)) : '';
        box.hidden = !open;
    });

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

    // ---------- 재료 구분 · 세는 방식: 고르면서 바로 이해할 수 있게 설명 ----------
    const STAGE_HELP = {
        raw: { sub: '사 오는 그대로', title: '원재료·물류', body: '들어온 그대로의 물건이에요. 예) 연어 물류, 생닭, 양파, 쌀, 용기·포장재', effect: '부족하면 <b>주문 목록</b>에 올라가요.' },
        prep: { sub: '한 번 더 손이 감', title: '준비 재료', body: '손질 중간 단계라 바로 쓰기 전에 한 번 더 손이 가는 것, 다른 재료를 만들 때 쓰는 것이에요. 예) 해동·염지만 한 연어, 소스 베이스, 썰어 둔 채소', effect: '부족하면 주문 대신 점검 탭 <b>지금 만들 것</b>에 올라가요. 지금 근무자가 틈날 때 만들면 돼요.' },
        ready: { sub: '포케에 바로 올림', title: '조리 완료', body: '다 만들어져서 영업 중 포케에 바로 올리는 재료예요. 예) 수비드 닭다리·닭가슴, 조리된 파스타면, 메밀면, 손질 끝난 연어, 스리라차 양배추', effect: '부족하면 <b>지금 만들 것</b>에 올라가고, 점검을 마칠 때 <b>인수인계로 넘길지</b> 물어봐요. 다음 근무자가 바로 만들 수 있게요.' },
        product: { sub: '사서 그대로 씀', title: '완제품', body: '사 와서 손대지 않고 그대로 쓰거나 파는 것이에요. 예) 시판 소스, 음료', effect: '부족하면 <b>주문 목록</b>에 올라가요.' },
    };
    const MEASURE_HELP = {
        count: { sub: '하나씩 셈', body: '팩·봉·개처럼 하나씩 셀 수 있는 것. 점검 때 −/+ 로 숫자를 맞춰요. 현재 수량이 <b>기준 수량보다 적으면</b> 부족이에요 (기준 3이면 2개부터).' },
        level: { sub: '밧드·통에 얼마나', body: '밧드·통에 담아 두어 개수로 세기 어려운 것. 점검 때 <b>없음 · ¼ · ½ · ¾ · 가득</b> 중 한 번 탭해요. 손질 단계나 용기(여분 포함)마다 칸을 만들 수 있어요.' },
    };
    function stageHelpHtml(k) {
        const h = STAGE_HELP[k];
        if (!h) return '<span class="inv-muted">가장 가까운 것을 골라 주세요. 헷갈리면 "영업 중 포케에 바로 올리는가?"로 정해요. 바로 올리면 조리 완료, 한 번 더 손이 가면 준비 재료예요.</span>';
        return `<b>${h.title}</b>: ${esc(h.body)}<br>${h.effect}`;
    }
    function stageField(current) {
        return `<fieldset class="inv-seg inv-seg-4 inv-seg-desc"><legend>재료 구분</legend>
            ${C.STAGES.map(k => `<label><input type="radio" name="stage" value="${k}"${current === k ? ' checked' : ''}><span>${C.STAGE_LABEL[k]}<small>${STAGE_HELP[k].sub}</small></span></label>`).join('')}
        </fieldset>
        <div class="inv-choice-help" data-help="stage">${stageHelpHtml(current)}</div>`;
    }
    function measureField(current) {
        const cur = current === 'level' ? 'level' : 'count';
        return `<fieldset class="inv-seg inv-seg-desc"><legend>세는 방식</legend>
            <label><input type="radio" name="measure" value="count"${cur === 'count' ? ' checked' : ''}><span>개수<small>${MEASURE_HELP.count.sub}</small></span></label>
            <label><input type="radio" name="measure" value="level"${cur === 'level' ? ' checked' : ''}><span>남은 양<small>${MEASURE_HELP.level.sub}</small></span></label>
        </fieldset>
        <div class="inv-choice-help" data-help="measure">${MEASURE_HELP[cur].body}</div>`;
    }
    function wireChoiceHelp(form) {
        form.addEventListener('change', (e) => {
            if (e.target.name === 'stage') form.querySelector('[data-help="stage"]').innerHTML = stageHelpHtml(e.target.value);
            if (e.target.name === 'measure') form.querySelector('[data-help="measure"]').innerHTML = MEASURE_HELP[e.target.value].body;
        });
    }

    // ---------- 보관 위치: 고르거나 그 자리에서 새로 추가 ----------
    const NEW_LOC = '__new__';
    function locationField(current, label) {
        return `<div class="form-group inv-loc-field"><label>${label}</label>
            <select name="location">${optionList(state.config.locations, current, '위치 없음')}<option value="${NEW_LOC}">+ 새 위치 추가</option></select>
            <input name="newLocation" placeholder="예: 토핑 냉장고, 포케 냉장고" hidden aria-label="새 위치 이름">
        </div>`;
    }
    function wireLocationField(form) {
        const sel = form.elements.location;
        const input = form.elements.newLocation;
        if (!sel || !input) return;
        sel.addEventListener('change', () => {
            const on = sel.value === NEW_LOC;
            input.hidden = !on;
            if (on) setTimeout(() => input.focus(), 0);
        });
    }
    // 새 위치면 설정(점검 순서 목록)에도 저장하고 그 이름을 돌려준다
    async function resolveLocation(form) {
        const sel = form.elements.location;
        if (!sel) return '';
        if (sel.value !== NEW_LOC) return sel.value;
        const name = (form.elements.newLocation.value || '').trim();
        if (!name) return '';
        if (!state.config.locations.includes(name)) {
            await db.collection('settings').doc('inventoryConfig').set({
                locations: FV.arrayUnion(name), checksPerDay: state.config.checksPerDay,
            }, { merge: true });
        }
        return name;
    }

    // ---------- 칸 편집 (품목 관리 · 점검 탭 공용) ----------
    function mountSlotEditor(slotBox, addBtn, initial) {
        const slots = initial && initial.length ? initial.map(x => ({ ...x })) : [{ id: C.newSlotId(), name: '', spare: false, minLevel: 1, level: 0, madeAt: null }];
        const read = () => {
            slotBox.querySelectorAll('.inv-slot-edit-row').forEach((row, i) => {
                const sl = slots[i];
                sl.name = row.querySelector('[data-f="name"]').value.trim();
                sl.spare = row.querySelector('[data-f="spare"]').checked;
                sl.minLevel = +row.querySelector('[data-f="min"]').value;
            });
            return slots;
        };
        const draw = () => {
            slotBox.innerHTML = slots.map((sl, i) => `
                <div class="inv-slot-edit-row">
                    <input data-f="name" value="${esc(sl.name)}" placeholder="${i === 0 ? '예: 1/2 밧드 · 냉장고' : '예: 1/6 밧드 · 포케 냉장고'}" aria-label="칸 이름">
                    <label class="inv-spare-toggle"><input type="checkbox" data-f="spare"${sl.spare ? ' checked' : ''}><span>여분</span></label>
                    <select data-f="min" aria-label="준비 기준">${MIN_LEVEL_TEXT.map((t, lv) => `<option value="${lv}"${lv === sl.minLevel ? ' selected' : ''}>${t.replace(' 준비', '')}</option>`).join('')}</select>
                    <button type="button" class="inv-slot-del" data-slot-del="${i}" aria-label="칸 삭제"${slots.length === 1 ? ' disabled' : ''}>×</button>
                </div>`).join('');
        };
        draw();
        addBtn.addEventListener('click', () => {
            read();
            slots.push({ id: C.newSlotId(), name: '', spare: slots.length > 0, minLevel: slots.length > 0 ? 0 : 1, level: 0, madeAt: null });
            draw();
            const inputs = slotBox.querySelectorAll('[data-f="name"]');
            inputs[inputs.length - 1].focus();
        });
        slotBox.addEventListener('click', (e) => {
            const b = e.target.closest('[data-slot-del]');
            if (!b || slots.length === 1) return;
            read();
            slots.splice(+b.dataset.slotDel, 1);
            draw();
        });
        slotBox.addEventListener('change', (e) => {
            // 여분을 켜면 기준을 '없으면'으로 맞춘다
            if (e.target.dataset.f !== 'spare') return;
            const row = e.target.closest('.inv-slot-edit-row');
            row.querySelector('[data-f="min"]').value = e.target.checked ? '0' : '1';
        });
        return { read };
    }
    function slotsValid(slots) {
        if (slots.length > 1 && slots.some(sl => !sl.name)) {
            toast('칸 이름을 모두 입력해 주세요. 예: 해동·염지, 1/2 밧드 · 냉장고', 'error');
            return false;
        }
        return true;
    }
    const slotsPayload = (slots) => slots.map(sl => ({ id: sl.id, name: sl.name, spare: sl.spare, minLevel: sl.minLevel, level: sl.level, madeAt: sl.madeAt || null }));

    // ---------- 점검 탭에서 바로: 남은 양 설정 / 준비 재료 추가 (직원 누구나, 기록 남김) ----------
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
                    ${locationField(it.location, '보관 위치')}
                </div>
                ${stageField(it.stage)}
                ${measureField(it.measure)}
                <div class="form-group" data-show="level"><label>칸 (손질 단계 · 용기)</label>
                    <div class="inv-slot-edit" id="inv-slot-edit"></div>
                    <button type="button" class="btn outline-light btn-sm" id="inv-slot-add">+ 칸 추가</button>
                </div>
                <div class="inv-form-3" data-show="count">
                    <div class="form-group"><label>현재 수량</label><input name="quantity" inputmode="numeric" value="${it.quantity}"></div>
                    <div class="form-group"><label>기준 수량</label><input name="threshold" inputmode="numeric" value="${it.threshold}"></div>
                    <div class="form-group"><label>단위</label><input name="unit" value="${esc(it.unit)}" placeholder="개, 봉, kg"></div>
                </div>
                <p class="inv-hint" data-show="count">현재 수량이 기준 수량보다 적으면 점검 때 주문 목록(만드는 재료는 지금 만들 것)에 올라갑니다.</p>
                <fieldset class="inv-seg" data-show="count"><legend>관리 방식</legend>
                    <label><input type="radio" name="trackMode" value="count"${it.trackMode === 'count' ? ' checked' : ''}><span>수량만</span></label>
                    <label><input type="radio" name="trackMode" value="fresh"${it.trackMode === 'fresh' ? ' checked' : ''}><span>신선 관리</span></label>
                </fieldset>
                <div class="inv-hint" data-show="count">
                    <b>수량만</b>: 개수만 셉니다. 소스, 용기, 봉투처럼 잘 안 상하는 것.<br>
                    <b>신선 관리</b>: 개수와 함께 유통기한, 개봉일을 관리합니다. 점검 화면에 유통기한과 [개봉] 버튼이 나오고, 유통기한이 2일 안으로 남으면 빨간색으로 강조됩니다. 야채, 고기, 손질한 재료에 쓰세요.
                </div>
                <div class="form-group" data-show="fresh"><label>유통기한 (가장 먼저 상하는 것 기준)</label><input name="expiryDate" type="date" value="${esc(it.expiryDate)}"></div>
                <div class="form-group" data-show="fresh level"><label>보관 기한 (개봉·만든 뒤 n일, 선택)</label><input name="shelfLifeDays" inputmode="numeric" value="${it.shelfLifeDays || ''}" placeholder="예: 3"></div>
                <div data-show="buy">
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
                </div>
                <fieldset class="inv-tight">
                    <label class="inv-check-label"><input type="checkbox" name="tight"${it.tight ? ' checked' : ''}><span><b>타이트 관리</b> (금방 상해서 예비를 챙겨야 하는 품목)</span></label>
                    <p class="inv-hint">켜면 점검 화면에 [+ 예비 만듦]이 생기고, 줄었는데 예비가 없으면 점검·주문 탭 맨 위에 "예비가 필요해요"로 뜹니다.</p>
                    <div data-tight>
                        <div class="form-group" data-show="level"><label>예비 확인 기준</label>
                            <select name="spareAt">${SPARE_AT_TEXT.map((t, i) => `<option value="${i}"${i === it.spareAt ? ' selected' : ''}>남은 양 ${t} 예비 필요</option>`).join('')}</select>
                        </div>
                        <p class="inv-hint" data-show="count">개수 품목은 기준 수량보다 적어지면 예비를 확인합니다.</p>
                        <div class="form-group"><label>예비로 볼 다른 품목 (선택)</label>
                            <select name="backupId"><option value="">없음 (직원이 만든 예비만)</option>${state.items.filter(x => x.id !== it.id).slice().sort((a, b) => (a.location || '').localeCompare(b.location || '', 'ko') || a.name.localeCompare(b.name, 'ko')).map(x => `<option value="${esc(x.id)}"${x.id === it.backupId ? ' selected' : ''}>${esc(x.name)}${x.location ? ` · ${esc(x.location)}` : ''}</option>`).join('')}</select>
                            <p class="inv-hint">예: 해동 부채살 ← 냉동고 부채살, 손질 아보카도 ← 후숙 아보카도. 그 품목에 재고가 있으면 "꺼내서 준비", 없으면 "주문 필요"로 알려 줍니다.</p>
                        </div>
                    </div>
                </fieldset>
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
            wireLocationField(form);
            wireChoiceHelp(form);
            const slotEd = mountSlotEditor(form.querySelector('#inv-slot-edit'), form.querySelector('#inv-slot-add'), it.slots);
            const readSlots = slotEd.read;
            const syncVisibility = () => {
                const measure = form.elements.measure.value || 'count';
                const mode = measure === 'level' ? 'level' : form.elements.trackMode.value;
                const ptype = form.elements.purchaseType.value;
                const stage = form.elements.stage.value;
                const buy = stage === 'prep' || stage === 'ready' ? '' : 'buy';
                form.querySelectorAll('[data-show]').forEach(el => {
                    const keys = el.dataset.show.split(' ');
                    el.hidden = !keys.some(k => k === mode || k === ptype || k === measure || k === buy);
                });
                form.querySelector('[data-tight]').hidden = !form.elements.tight.checked;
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
                const measure = form.elements.measure.value === 'level' ? 'level' : 'count';
                const slots = readSlots();
                if (measure === 'level' && !slotsValid(slots)) return;
                const payload = {
                    measure,
                    stage: form.elements.stage.value || '',
                    ...(measure === 'level' ? { slots: slotsPayload(slots) } : {}),
                    name,
                    category: form.elements.category.value,
                    location: await resolveLocation(form),
                    unit: form.elements.unit.value.trim(),
                    quantity, threshold,
                    trackMode: measure === 'level' ? 'count' : form.elements.trackMode.value,
                    shelfLifeDays: shelf > 0 ? shelf : null,
                    purchaseType: form.elements.purchaseType.value,
                    purchaseSite: form.elements.purchaseSite.value.trim(),
                    purchaseUrl: form.elements.purchaseUrl.value.trim(),
                    searchKeyword: form.elements.searchKeyword.value.trim(),
                    memo: form.elements.memo.value.trim(),
                    tight: form.elements.tight.checked,
                    spareAt: parseInt(form.elements.spareAt.value, 10) || 0,
                    backupId: form.elements.tight.checked ? form.elements.backupId.value : '',
                    expiryDate: measure === 'count' && form.elements.trackMode.value === 'fresh' ? form.elements.expiryDate.value : '',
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

    const LOG_LABEL = { setup: '점검 설정 변경', made: '만들었음', opened: '개봉', ordered: '주문함', received: '입고', disposed: '폐기', 'spare-made': '예비 만듦', 'spare-used': '예비 다 씀' };
    async function loadItemLogs(itemId) {
        try {
            const snap = await db.collection('inventoryLogs').where('itemId', '==', itemId).limit(30).get();
            const logs = [];
            snap.forEach(doc => logs.push(doc.data(SNAP)));
            logs.sort((a, b) => (C.toMillis(b.at) || 0) - (C.toMillis(a.at) || 0));
            const el = document.getElementById('inv-item-logs');
            if (!el || !logs.length) return;
            el.innerHTML = `<div class="inv-logs-title">최근 기록</div>` + logs.slice(0, 5).map(l =>
                `<div>${mmdd(l.at)} ${hhmm(l.at)} ${LOG_LABEL[l.type] || esc(l.type)}${l.slotName ? ` ${esc(l.slotName)}` : ''}${l.amount ? ` ${esc(l.amount)}` : ''}${l.qty ? ` ${l.qty}` : ''}${l.site ? ` ${esc(l.site)}` : ''}${l.price ? ` ${won(l.price)}` : ''}${l.empName ? ` (${esc(l.empName)})` : ''}</div>`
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
                // [추가]를 안 누르고 바로 저장해도 입력한 위치를 넣는다
                const typed = m.querySelector('#inv-set-loc').value.trim();
                if (typed && !locs.includes(typed)) locs.push(typed);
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
        // 인수인계 화면의 [만들었음]: 누가 만들었는지 고르고 재고 칸도 가득으로
        made(itemId, slotId) {
            const it = state.byId[itemId];
            const title = it ? C.slotTitle(it, it.slots.find(x => x.id === slotId)) : '재료';
            openModal(`
                <h3 class="inv-modal-title">${esc(title)} 만들었음</h3>
                <p class="inv-muted">${slotId && it && it.measure === 'level' ? '재고의 이 칸이 ‘가득’으로 바뀌고 만든 시각이 기록됩니다.' : '인수인계에 만든 사람이 기록됩니다.'}</p>
                <div class="form-group"><label>만든 사람</label><select id="inv-made-emp">${checkerOptions()}</select></div>
                <div class="inv-modal-actions">
                    <button class="btn outline-light" data-close>취소</button>
                    <button class="btn primary" id="inv-made-save">만들었음</button>
                </div>`, (m) => {
                m.querySelector('#inv-made-save').addEventListener('click', async () => {
                    const sel = m.querySelector('#inv-made-emp');
                    if (!sel.value) { toast('만든 사람 이름을 선택해 주세요.', 'error'); sel.focus(); return; }
                    localStorage.setItem(CHECKER_KEY, sel.value);
                    const empName = sel.options[sel.selectedIndex].text;
                    closeModal();
                    await markMade(itemId, slotId, { empName });
                });
            });
        },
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
