# 재고관리 개편 (점검·주문·품목 관리) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 재고 메뉴를 `점검`·`주문`·`품목 관리` 3탭으로 재구성해 직원이 폰으로 빠르게 점검하고, 부족 품목이 주문 목록으로 흘러가게 한다.
**Architecture:** 순수 로직은 `inventory-core.js`(브라우저 전역 `YKInvCore` + Node `module.exports`), 화면/Firestore는 `inventory.js`(IIFE, `db` 전역 사용). app.js는 관리자 비밀번호 모달·직원 목록·폐기 모달만 훅으로 노출하고 기존 재고 표 코드를 제거.
**Tech Stack:** 바닐라 JS, Firebase compat 10.8.1 Firestore, Node `node:test`(로직), Playwright + 가짜 firebase(화면 검증)
**Spec:** docs/superpowers/specs/2026-12-10-inventory-check-order-design.md

## Global Constraints
- 빌드 도구/프레임워크 추가 금지. 운영 Firestore에 테스트 데이터 쓰기 금지(검증은 가짜 firebase로).
- CSS 변경 시 `styles.css?v=` 올림, 새 스크립트도 `?v=` 붙임. 기존 다크 테마 변수(`--primary`, `--danger`, `--success`, `--text-muted`, `--panel-border`) 사용.
- 터치 영역 최소 44px. 사용자 입력은 모두 escape 후 innerHTML.
- 쓰기 시 구버전 호환 필드 `isOrdered`, `status`도 함께 기록.

## Review Focus
1. 점검 중 다른 기기 저장으로 onSnapshot 재렌더 → 세던 숫자/포커스 유지 (draft는 localStorage, 렌더는 draft 우선).
2. 품목명에 `"`/`<`/`'` 포함 → 화면 깨짐·스크립트 실행 없음 (escape 테스트).
3. 미확인 품목은 점검 완료 시 수량·주문상태 미변경 (core 테스트).
4. 구버전 문서(`isOrdered` true, `trackMode` 없음) 정상 표시 (normalizeItem 테스트).
5. 점검 중 품목 삭제 → draft에 남은 id 무시 (computeCheckResult 테스트).

---

### Task 1: inventory-core.js 순수 로직 + 테스트
**Files:** Create `src/main/resources/static/inventory-core.js`, `test/inventory-core.test.js`
**Produces:** `normalizeItem(raw)`, `groupForCheck(items)`→`[{key,title,items}]`(위치 우선, 없으면 분류, 둘 다 없으면 '기타'), `computeCheckResult(items, draft)`→`{updates:[{id,before,after,name}], shortageIds}`(confirmed만, 존재하는 id만, 이미 ordered는 shortage 제외), `freshInfo(item, nowMs)`→`{label, level:'ok'|'warn'|'danger'}|null`, `searchUrls(keyword)`→`{coupang, naver}`, `groupForOrder(items)`→`{needed:[{site,url,items}], ordered:[]}`, `receivePatch(item, qty)`→필드 객체, `escapeHtml(s)`, `toMillis(ts)`.
- [ ] 테스트 작성(위 Review Focus 2~5 포함) → `node --test test/` 실패 확인 → 구현 → 통과 → 커밋

### Task 2: app.js 훅 + 기존 재고 코드 제거
**Files:** Modify `app.js`
- `window.ykRequestAdmin(cb)`(passwordTargetAction `'callback'`), `window.ykGetEmployees()`(퇴사자 제외), `window.archiveDisposal(id)`는 `inventoryData[id].quantity` 사용, 폐기 리셋에 `receivedAt/openedAt:null, orderState:'none'` 추가.
- setViewMode('inventory') → `window.ykInventory && window.ykInventory.show()`.
- 제거: renderInventory/saveAllInventory/saveInventoryItem/updateLocalEdit/recalcInventoryStatus/점검 배너/add-inventory 핸들러.

### Task 3: index.html 골격 + inventory.js 점검 탭
**Files:** Modify `index.html`(재고 뷰 교체, 스크립트 추가), Create `inventory.js`, Modify `styles.css`
- 탭 바, 점검자 선택(localStorage `yk.inv.checker`), 그룹 sticky, [−]/숫자/[+]/[✓], ⚠, 진행률, [개봉], draft(localStorage `yk.inv.draft.<date>`), 완료 batch → `inventory` 수량/주문상태, `inventoryChecks` 1건, 요약 표시. 회차 = 오늘 checks 수 + 1, `settings/inventoryConfig.checksPerDay`.

### Task 4: 주문 탭
- 사이트별 묶음, [사이트 열기]/[쿠팡 검색]/[네이버 검색], [주문함]/[입고](관리자), 입고 모달(수량 필수, 구매처·가격 선택), 수동 추가, 탭 배지, `inventoryLogs` 기록.

### Task 5: 품목 관리 탭
- 관리자 잠금(세션 플래그), 목록/검색, 편집 시트(스펙 5.3 필드), 추가/삭제/폐기/입고, 구분 관리(기존 모달), 위치 관리, 하루 점검 횟수, 폐기 보관함 이동, 최근 점검 기록.

### Task 6: 화면 검증
**Files:** Create `test/e2e/fake-firebase.js`, `test/e2e/inventory.e2e.js`
- gstatic firebase 요청을 가짜로 route, 정적 서버로 index.html. 시나리오: 점검(+/−, ✓, 완료 → 부족 주문 목록), 다른 기기 업데이트 중 draft 유지, 주문함→입고, 품목 추가/편집. 모바일(390px)·PC 스크린샷.
