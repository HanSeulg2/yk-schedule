// YK Schedule 서비스 워커
// - HTML/JS/CSS: 네트워크 우선 (항상 최신본), 오프라인일 때만 캐시 사용
// - Firestore·Firebase 등 외부 요청: 손대지 않고 그대로 통과
const CACHE_NAME = 'yk-schedule-pwa-v3';
const PRECACHE = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(PRECACHE))
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(names => Promise.all(
      names.filter(name => name !== CACHE_NAME).map(name => caches.delete(name))
    ))
  );
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  const req = event.request;
  // GET이 아니거나 다른 도메인(Firestore, CDN 등)은 브라우저 기본 동작에 맡김
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req)
      .then(response => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(req, copy));
        }
        return response;
      })
      .catch(() =>
        caches.match(req, { ignoreSearch: req.mode === 'navigate' }).then(cached =>
          cached || (req.mode === 'navigate' ? caches.match('/index.html') : Response.error())
        )
      )
  );
});
