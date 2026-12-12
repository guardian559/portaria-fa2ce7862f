// guarda a página e recebe as notificações de nova assinatura
const ARQ = ["./", "./index.html", "./manifest.webmanifest", "./icone-192.png", "./badge-96.png"];
self.addEventListener("install", e => { self.skipWaiting(); e.waitUntil(caches.open("assinatura-v3").then(c => Promise.all(ARQ.map(a => c.add(a).catch(() => {}))))); });
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  if (e.request.url.includes("supabase.co")) return;
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});

self.addEventListener("push", e => {
  let d = {};
  try { d = e.data.json(); } catch (x) {}
  e.waitUntil(self.registration.showNotification(d.titulo || "Assinatura pendente", {
    body: d.texto || "Abra para assinar.",
    icon: "icone-192.png", badge: "badge-96.png", tag: "assinatura", renotify: true,
    requireInteraction: true, vibrate: [300, 150, 300]
  }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(lista => {
    for (const c of lista) if ("focus" in c) return c.focus();
    return self.clients.openWindow("./index.html");
  }));
});
