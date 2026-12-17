const CACHE_NAME = 'aldridge-autos-hub-v36.1';
const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/styles.css?v=36.0',
  '/app.js?v=36.0',
  '/review-workspace.js?v=36.0',
  '/voice-geo-b2b.js?v=36.0',
  '/storefront-menu.js?v=30.0',
  '/sourcing-storefront.js?v=30.0',
  '/vin-aggregator-ui.js?v=30.0',
  '/dvi-portal.js?v=30.0',
  '/wave1-studio.js?v=30.0',
  '/manifest.webmanifest',
  '/assets/aldridge-crest.jpg?v=11',
  '/assets/app-icon.jpg?v=11',
  '/assets/aldridge-shop-hero.jpg?v=11',
  '/assets/aldridge-lot-uhaul.jpg?v=11',
  '/assets/og-banner.jpg?v=11',
  '/assets/oem-parts.jpg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/uploads/') ||
    url.pathname.startsWith('/review-thumbs/') ||
    url.pathname.startsWith('/parts/') ||
    url.pathname === '/rack-em-for-jade' ||
    url.pathname === '/rack-em-for-jade/' ||
    url.pathname === '/privacy-policy' ||
    url.pathname === '/terms-and-conditions' ||
    url.pathname === '/llms.txt' ||
    url.pathname === '/llms-full.txt' ||
    url.pathname === '/agents.md' ||
    url.pathname === '/robots.txt' ||
    url.pathname === '/sitemap.xml' ||
    url.pathname === '/used-oem-auto-parts-tacoma-wa' ||
    url.pathname === '/b2b-wholesale-auto-parts' ||
    url.pathname === '/auto-repair-university-place-wa' ||
    url.pathname === '/uhaul-university-place-wa' ||
    url.pathname.startsWith('/pages/') ||
    url.pathname === '/business-plan' ||
    url.pathname === '/business-plan/'
  ) {
    return;
  }
  const isAppShell =
    event.request.mode === 'navigate' ||
    url.pathname === '/' ||
    url.pathname === '/review' ||
    url.pathname === '/portal' ||
    url.pathname.endsWith('.html') ||
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.css');
  event.respondWith(
    fetch(event.request, isAppShell ? { cache: 'no-store' } : undefined).catch(() => caches.match(event.request))
  );
});

self.addEventListener('push', (event) => {
  let payload = {
    title: "Aldridge Auto's",
    body: 'New shop special, OEM part arrival, or appointment update available!',
    url: '/'
  };
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch (_) {}

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/assets/aldridge-crest.jpg',
      badge: '/assets/aldridge-crest.jpg',
      data: { url: payload.url || '/' }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
