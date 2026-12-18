const cacheName = 'inspection-v1:' + self.registration.scope;
const page = new URL('./index.html', self.registration.scope).href;
self.addEventListener('install', e => e.waitUntil(caches.open(cacheName).then(cache => cache.add(page))));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || ![page,self.registration.scope].includes(e.request.url)) return;
  e.respondWith(fetch(e.request).catch(() => caches.open(cacheName).then(cache => cache.match(page))));
});
