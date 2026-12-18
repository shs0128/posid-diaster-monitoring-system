const CACHE_NAME = "posid-disaster-v1";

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

// 백그라운드 웹 푸시 수신 처리
self.addEventListener("push", (event) => {
  let data = {
    title: "[PoSID] 자연재난 경보",
    body: "사업장 위기경보 단계가 격상되었습니다. 대시보드를 확인해 주세요.",
    url: "https://shs0128.github.io/posid-diaster-monitoring-system/"
  };

  if (event.data) {
    try {
      data = { ...data, ...event.data.json() };
    } catch {
      data.body = event.data.text();
    }
  }

  const options = {
    body: data.body,
    icon: "./기관%20로고.jpg",
    badge: "./기관%20로고.jpg",
    vibrate: [200, 100, 200],
    requireInteraction: true,
    data: { url: data.url }
  };

  event.waitUntil(self.registration.showNotification(data.title, options));
});

// 푸시 알림 클릭 시 대시보드 열기
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || "https://shs0128.github.io/posid-diaster-monitoring-system/";

  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes("posid-diaster-monitoring-system") && "focus" in client) {
          return client.focus();
        }
      }
      if (clients.openWindow) return clients.openWindow(targetUrl);
    })
  );
});
