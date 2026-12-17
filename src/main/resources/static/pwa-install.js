/* YK Schedule — "앱으로 설치" 안내
 * - 안드로이드 Chrome/삼성 인터넷/Edge: 설치 버튼 한 번으로 설치 (beforeinstallprompt)
 * - 아이폰 Safari/Chrome: 공유 → 홈 화면에 추가 순서 안내
 * - 카카오톡 등 앱 안 브라우저: 설치가 안 되므로 기본 브라우저로 열기 안내
 * 이미 앱으로 실행 중이면 아무것도 표시하지 않음.
 */
(function () {
    'use strict';

    var DISMISS_KEY = 'ykPwaInstallDismissedAt';
    var DISMISS_DAYS = 14;
    var AUTO_SHOW_DELAY_MS = 2500;

    var ua = navigator.userAgent || '';
    var isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var isAndroid = /Android/i.test(ua);
    var isMobile = isIOS || isAndroid || window.matchMedia('(max-width: 768px)').matches;
    var isKakao = /KAKAOTALK/i.test(ua);
    var isInApp = isKakao || /NAVER\(inapp|Instagram|FBAN|FBAV|Line\/|DaumApps|; wv\)/i.test(ua);
    var isIOSChrome = isIOS && /CriOS/i.test(ua);
    var isIOSOtherBrowser = isIOS && /FxiOS|EdgiOS|Whale/i.test(ua);

    var deferredPrompt = null;
    var sheet = null;

    function isStandalone() {
        return window.matchMedia('(display-mode: standalone)').matches ||
            window.matchMedia('(display-mode: fullscreen)').matches ||
            window.navigator.standalone === true;
    }

    function recentlyDismissed() {
        try {
            var at = parseInt(localStorage.getItem(DISMISS_KEY) || '0', 10);
            return at && (Date.now() - at) < DISMISS_DAYS * 86400000;
        } catch (e) { return false; }
    }

    function rememberDismiss() {
        try { localStorage.setItem(DISMISS_KEY, String(Date.now())); } catch (e) { /* 사생활 보호 모드 */ }
    }

    // 아이폰 공유 아이콘 (네모 + 위쪽 화살표)
    var SHARE_ICON = '<svg class="pwa-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7.5 7.5 12 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 10H6.5A1.5 1.5 0 0 0 5 11.5v8A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5v-8A1.5 1.5 0 0 0 17.5 10H16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
    var ADD_ICON = '<svg class="pwa-glyph" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 8.5v7M8.5 12h7" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
    var MENU_ICON = '<svg class="pwa-glyph" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5.5" r="1.8" fill="currentColor"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/><circle cx="12" cy="18.5" r="1.8" fill="currentColor"/></svg>';

    function steps(items) {
        return '<ol class="pwa-steps">' + items.map(function (t) { return '<li>' + t + '</li>'; }).join('') + '</ol>';
    }

    // 지금 기기·브라우저에 맞는 안내 내용
    function content() {
        var benefit = '주소창과 아래 브라우저 버튼 없이 전체 화면으로 열리고, 홈 화면 아이콘으로 바로 들어옵니다.';

        if (isInApp) {
            var where = isKakao ? '카카오톡' : '이 앱';
            return {
                title: '기본 브라우저에서 열어 주세요',
                body: where + ' 안에서 연 화면은 앱으로 설치할 수 없습니다. ' + (isIOS ? 'Safari' : 'Chrome') + '에서 열면 설치할 수 있어요.',
                steps: isKakao ? '' : steps([
                    '오른쪽 위 ' + MENU_ICON + ' 또는 공유 버튼 누르기',
                    '<b>다른 브라우저로 열기</b> 선택'
                ]),
                primary: (isKakao || isAndroid) ? { label: (isIOS ? 'Safari' : 'Chrome') + '로 열기', action: openExternal } : null
            };
        }

        if (deferredPrompt) {
            return {
                title: 'YK를 앱으로 설치',
                body: benefit,
                steps: '',
                primary: { label: '설치하기', action: promptInstall }
            };
        }

        if (isIOS) {
            var shareWhere = (isIOSChrome || isIOSOtherBrowser) ? '주소창 오른쪽' : '화면 아래';
            return {
                title: '홈 화면에 추가하면 앱처럼 열려요',
                body: benefit,
                steps: steps([
                    shareWhere + ' 공유 버튼 ' + SHARE_ICON + ' 누르기',
                    '목록을 올려서 <b>홈 화면에 추가</b> ' + ADD_ICON + ' 누르기',
                    '오른쪽 위 <b>추가</b> 누르기'
                ]),
                primary: null
            };
        }

        // 안드로이드인데 설치 버튼 이벤트가 아직 없을 때 (이미 거절했거나 다른 브라우저)
        return {
            title: '홈 화면에 추가하면 앱처럼 열려요',
            body: benefit,
            steps: steps([
                '오른쪽 위 메뉴 ' + MENU_ICON + ' 누르기',
                '<b>앱 설치</b> 또는 <b>홈 화면에 추가</b> 누르기',
                '<b>설치</b> 누르기'
            ]),
            primary: null
        };
    }

    function build() {
        sheet = document.createElement('div');
        sheet.className = 'pwa-sheet-overlay';
        sheet.id = 'pwa-install-sheet';
        sheet.hidden = true;
        sheet.innerHTML =
            '<div class="pwa-sheet" role="dialog" aria-modal="true" aria-labelledby="pwa-sheet-title">' +
                '<div class="pwa-sheet-grip" aria-hidden="true"></div>' +
                '<div class="pwa-sheet-head">' +
                    '<img class="pwa-app-icon" src="/icons/icon-192.png" alt="" width="56" height="56">' +
                    '<div><h3 id="pwa-sheet-title"></h3><p class="pwa-sheet-body"></p></div>' +
                '</div>' +
                '<div class="pwa-sheet-steps"></div>' +
                '<div class="pwa-sheet-actions">' +
                    '<button type="button" class="btn outline-light pwa-later">나중에</button>' +
                    '<button type="button" class="btn primary pwa-primary"></button>' +
                '</div>' +
            '</div>';
        document.body.appendChild(sheet);

        sheet.addEventListener('click', function (e) {
            if (e.target === sheet) close(true);
        });
        sheet.querySelector('.pwa-later').addEventListener('click', function () { close(true); });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && sheet && !sheet.hidden) close(true);
        });
    }

    function open(fromUser) {
        if (isStandalone()) return;
        if (!sheet) build();
        var c = content();
        sheet.querySelector('#pwa-sheet-title').textContent = c.title;
        sheet.querySelector('.pwa-sheet-body').textContent = c.body;
        sheet.querySelector('.pwa-sheet-steps').innerHTML = c.steps;
        var primaryBtn = sheet.querySelector('.pwa-primary');
        var laterBtn = sheet.querySelector('.pwa-later');
        if (c.primary) {
            primaryBtn.hidden = false;
            primaryBtn.textContent = c.primary.label;
            primaryBtn.onclick = c.primary.action;
            laterBtn.textContent = '나중에';
        } else {
            primaryBtn.hidden = true;
            laterBtn.textContent = '확인';
        }
        sheet.hidden = false;
        requestAnimationFrame(function () { sheet.classList.add('is-open'); });
        // 자동으로 뜰 때는 포커스 테두리가 생기지 않게, 직접 열었을 때만 버튼에 포커스
        if (fromUser) (c.primary ? primaryBtn : laterBtn).focus({ preventScroll: true });
    }

    function close(dismissed) {
        if (!sheet || sheet.hidden) return;
        if (dismissed) rememberDismiss();
        sheet.classList.remove('is-open');
        setTimeout(function () { sheet.hidden = true; }, 250);
    }

    function promptInstall() {
        if (!deferredPrompt) { open(true); return; }
        var p = deferredPrompt;
        deferredPrompt = null;
        p.prompt();
        p.userChoice.then(function (choice) {
            close(choice && choice.outcome === 'dismissed');
            refreshMenuButton();
        });
    }

    function openExternal() {
        var url = location.origin + '/';
        if (isKakao) {
            location.href = 'kakaotalk://web/openExternal?url=' + encodeURIComponent(url);
        } else if (isAndroid) {
            location.href = 'intent://' + location.host + '/#Intent;scheme=https;package=com.android.chrome;end';
        }
    }

    function refreshMenuButton() {
        var btn = document.getElementById('nav-more-install');
        if (btn) btn.hidden = isStandalone();
    }

    // 크롬 기본 설치 배너 대신 우리 안내를 쓰기 위해 이벤트 보관
    window.addEventListener('beforeinstallprompt', function (e) {
        e.preventDefault();
        deferredPrompt = e;
        if (sheet && !sheet.hidden) open(false); // 이미 단계 안내가 떠 있으면 버튼형으로 교체
    });

    window.addEventListener('appinstalled', function () {
        deferredPrompt = null;
        close(false);
        refreshMenuButton();
        if (typeof window.showToast === 'function') window.showToast('앱으로 설치했어요. 홈 화면의 YK 아이콘으로 열어 주세요.');
    });

    function init() {
        refreshMenuButton();
        var btn = document.getElementById('nav-more-install');
        if (btn) {
            btn.addEventListener('click', function () {
                var more = document.getElementById('mobile-more-menu');
                var bg = document.querySelector('.mobile-bottom-nav .nav-item[data-target="more"]');
                if (more && more.style.display !== 'none' && bg) bg.click(); // 더보기 닫기
                if (deferredPrompt) promptInstall(); else open(true);
            });
        }
        if (isMobile && !isStandalone() && !recentlyDismissed()) {
            setTimeout(function () { if (!isStandalone()) open(false); }, AUTO_SHOW_DELAY_MS);
        }
    }

    window.ykPwaInstall = { open: function () { open(true); }, close: close };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
