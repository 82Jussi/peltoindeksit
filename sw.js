/* Peltoindeksit – service worker: sovelluksen tiedostot välimuistiin (toimii ilman verkkoa käynnistyksessä).
   Satelliittidata, STAC-haut ja karttatiilet haetaan aina verkosta. */
const VERSION = 'peltoindeksit-v10';
const APP = ['./', './index.html', './app.js', './core.js', './shp.js', './lib/jszip.min.js', './manifest.webmanifest',
  './lib/leaflet.js', './lib/leaflet.css', './lib/geotiff.js',
  './lib/images/layers.png', './lib/images/layers-2x.png', './lib/images/marker-icon.png', './lib/images/marker-icon-2x.png', './lib/images/marker-shadow.png',
  './icon-192.png', './icon-512.png', './icon-maskable-512.png', './apple-touch-icon.png', './favicon-32.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(APP)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // ulkoiset: suoraan verkkoon
  // Verkko ensin (päivitykset tulevat heti), välimuisti varalla
  e.respondWith(
    fetch(e.request).then(r => {
      if (r.ok) { const cp = r.clone(); caches.open(VERSION).then(c => c.put(e.request, cp)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
