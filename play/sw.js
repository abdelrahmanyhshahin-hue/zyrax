'use strict';

/* ZYRAX service worker — minimal, network-first.

   Online: always fetch fresh from the network (and refresh the runtime
   cache), so a new game release is never masked by a stale copy.

   Offline: fall back to the last cached copy of the page/assets.

   build69 (2026-12-09): navigation/document requests now fetch with
   cache:"no-store". GitHub Pages serves the game HTML with
   Cache-Control: max-age=600, and a plain fetch() is allowed to answer
   from that HTTP cache — so "network-first" could still serve the
   PREVIOUS build for up to 10 minutes after a deploy (the build67
   post-pack freeze was reported by a player whose browser had not
   picked up the fix yet). no-store removes the stale window for the
   document; everything else keeps the previous behaviour. The cache
   name bump purges the v5 runtime cache on activation. */

var CACHE = 'zyrax-v6';

self.addEventListener('install', function (event) {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (key !== CACHE) return caches.delete(key);
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  if (event.request.method !== 'GET') return;
  var isDocument = event.request.mode === 'navigate' || event.request.destination === 'document';
  var fresh = isDocument ? fetch(event.request, { cache: 'no-store' }) : fetch(event.request);
  event.respondWith(
    fresh.then(function (response) {
      if (response && (response.status === 200 || response.type === 'opaque')) {
        var copy = response.clone();
        caches.open(CACHE).then(function (cache) { cache.put(event.request, copy); });
      }
      return response;
    }).catch(function () {
      return caches.match(event.request, { ignoreSearch: true });
    })
  );
});
