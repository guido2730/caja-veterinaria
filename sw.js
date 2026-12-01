// Primero red (para recibir actualizaciones) y, si no hay internet, lo guardado.
// Solo se cachean los archivos de la app y la librería de acceso; las llamadas a la base nunca.
const CACHE = 'caja-v39';
const FILES = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './icon-maskable.png', './logo-cash.svg', './vendor/supabase-js-2.58.0.js', './cobro-mp.js', './cobro-flujo.js'];
const CDN = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin && !CDN.includes(url.hostname)) return;
  e.respondWith(
    fetch(e.request)
      .then(res => { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return res; })
      // index.html reemplaza solo a una navegación: servido como si fuera un script, el script "carga" y no define nada.
      .catch(() => caches.match(e.request).then(m => m || (e.request.mode === 'navigate' ? caches.match('./index.html') : Response.error())))
  );
});
