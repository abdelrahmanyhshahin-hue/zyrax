// ZYRAX build43 migration kill-switch: the game moved from /demo/ to /play/.
// This replacement service worker clears the old caches and unregisters
// itself, so returning /demo/ visitors fall through to the redirect stub
// and land on /play/. Safe to delete this file once migration has settled.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil((async function () {
    try {
      var keys = await caches.keys();
      await Promise.all(keys.map(function (k) { return caches.delete(k); }));
    } catch (err) {}
    try { await self.registration.unregister(); } catch (err) {}
    try {
      var clients = await self.clients.matchAll({ type: 'window' });
      clients.forEach(function (c) { try { c.navigate(c.url); } catch (err) {} });
    } catch (err) {}
  })());
});
