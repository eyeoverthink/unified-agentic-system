// PWA Service Worker ("The Perch") — offline shell caching & push notification support.
const CACHE_NAME = 'uas-perch-v1';
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/style.css',
  '/app.js',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => {}),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))),
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/') || url.pathname.startsWith('/mcp')) {
    return;
  }
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request)),
  );
});

self.addEventListener('push', (event) => {
  let payload = { title: 'Unified Agentic System', body: 'New agent notification' };
  try {
    if (event.data) payload = event.data.json();
  } catch { /* ignore */ }
  event.waitUntil(
    self.registration.showNotification(payload.title || 'UAS', {
      body: payload.body || '',
      tag: payload.tag || 'uas-push',
    }),
  );
});
