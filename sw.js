self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  // 실시간 관제 데이터는 항상 최신 네트워크 데이터를 우선 사용
  event.respondWith(fetch(event.request));
});
