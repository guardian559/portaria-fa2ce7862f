// deixa o sistema abrir mesmo sem internet (os dados já ficam no celular)
const NOME = "sistema-v16";
const ARQ = ["./", "./index.html", "./css/style.css?v=16", "./js/config.js?v=16", "./js/zip.js?v=16", "./js/app.js?v=16", "./img/logo-original.png", "./img/logo-latao.png", "./img/favicon.png"];
self.addEventListener("install", e => { self.skipWaiting(); e.waitUntil(caches.open(NOME).then(c => Promise.all(ARQ.map(a => c.add(a).catch(() => {}))))); });
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(l => Promise.all(l.filter(k => k !== NOME && k.startsWith("sistema-")).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET" || !e.request.url.startsWith(self.location.origin)) return;
  e.respondWith(fetch(e.request).then(r => { const c = r.clone(); if (r.ok) caches.open(NOME).then(x => x.put(e.request, c)); return r; }).catch(() => caches.match(e.request, { ignoreSearch: false }).then(r => r || caches.match("./index.html"))));
});
