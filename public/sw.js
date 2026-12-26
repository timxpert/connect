/* Motion Dojo Connect service worker.
   1. Shows message notifications (also from the server: see 3) and opens the right chat when one is tapped.
   2. Keeps photos (profile pictures, posts, chat photos) on the phone after
      they load once, so they show instantly next time and don't use data again.
      Only pictures are kept; pages and data always come fresh.
   4. Keeps Connect itself (the page and its code) on the phone, so it opens
      straight away from what's saved and fetches the newest version in the
      background for next time. */
const PHOTOS = 'cx-photos-v1';
const SHELL = 'cx-shell-v1';
const CODE = 'cx-code-v1';
const MAX_CODE = 300;
const MAX_PHOTOS = 400;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) =>
  e.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => (k.startsWith('cx-photos-') && k !== PHOTOS) || (k.startsWith('cx-shell-') && k !== SHELL) || (k.startsWith('cx-code-') && k !== CODE))
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  ),
);

// Signed links get a new ?query each time; the picture behind them stays the same
const keyOf = (url) => {
  const u = new URL(url);
  const signed = u.pathname.includes('/object/sign/') || u.hostname.endsWith('cloudflarestorage.com');
  return signed ? u.origin + u.pathname : url;
};
const isPhoto = (req) => {
  if (req.method !== 'GET' || req.destination !== 'image') return false;
  const u = new URL(req.url);
  if (u.origin === self.location.origin) return false;
  return /\/storage\/v1\/object\//.test(u.pathname) || /r2\.(dev|cloudflarestorage\.com)$/.test(u.hostname) || /\.(jpe?g|png|webp|avif|gif)$/i.test(u.pathname);
};
async function trim(cache) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - MAX_PHOTOS; i++) await cache.delete(keys[i]);
}
/** A page of Connect itself (not the API, not a file) */
const isPage = (req) => {
  if (req.method !== 'GET' || req.mode !== 'navigate') return false;
  const u = new URL(req.url);
  return u.origin === self.location.origin && !u.pathname.startsWith('/api/') && !/\.[a-z0-9]+$/i.test(u.pathname);
};
/** Connect's code files: their names change with every update, so a saved copy never goes stale */
const isCode = (req) => {
  if (req.method !== 'GET') return false;
  const u = new URL(req.url);
  return u.origin === self.location.origin && u.pathname.startsWith('/_next/static/');
};
async function freshPage(req, key) {
  const res = await fetch(req);
  if (res.ok && res.status === 200 && !res.redirected && (res.headers.get('content-type') || '').includes('text/html')) {
    const cache = await caches.open(SHELL);
    await cache.put(key, res.clone());
  }
  return res;
}
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (isPage(req)) {
    const u = new URL(req.url);
    const key = u.origin + u.pathname;
    e.respondWith(
      (async () => {
        const hit = await (await caches.open(SHELL)).match(key);
        const update = freshPage(req, key);
        if (hit) {
          // open from the saved copy now; the newest version is saved for next time
          e.waitUntil(update.catch(() => {}));
          return hit;
        }
        try {
          return await update;
        } catch {
          const any = await (await caches.open(SHELL)).match(u.origin + '/');
          return any || Response.error();
        }
      })(),
    );
    return;
  }
  if (isCode(req)) {
    e.respondWith(
      (async () => {
        const cache = await caches.open(CODE);
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) {
          cache
            .put(req, res.clone())
            .then(async () => {
              const keys = await cache.keys();
              for (let i = 0; i < keys.length - MAX_CODE; i++) await cache.delete(keys[i]);
            })
            .catch(() => {});
        }
        return res;
      })(),
    );
    return;
  }
  if (!isPhoto(req)) return;
  e.respondWith(
    (async () => {
      const cache = await caches.open(PHOTOS);
      const key = keyOf(e.request.url);
      const hit = await cache.match(key);
      if (hit) return hit;
      try {
        // CORS so the cached copy is readable (and doesn't eat storage the way opaque copies do)
        const res = await fetch(e.request.url, { mode: 'cors', credentials: 'omit' });
        if (res.ok) {
          cache.put(key, res.clone()).then(() => trim(cache)).catch(() => {});
          return res;
        }
      } catch {}
      return fetch(e.request);
    })(),
  );
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  let url = (e.notification.data && e.notification.data.url) || '/';
  // "Reply": open the chat with the message box ready to type in
  if (e.action === 'reply') url += (url.includes('?') ? '&' : '?') + 'reply=1';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) {
          if ('navigate' in c) c.navigate(url).catch(() => {});
          return c.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});

/* 3. Phone notifications from the server when Connect is closed (Web Push).
   Messages from the same chat stack in one notification, like WhatsApp. */
self.addEventListener('push', (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {
    d = { title: 'Motion Dojo Connect', body: e.data ? e.data.text() : '' };
  }
  e.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Shown even while Connect is open, except when that exact chat is on screen
      const target = new URL(d.url || '/', self.location.origin).pathname;
      if (!d.force && !d.call && wins.some((c) => c.visibilityState === 'visible' && c.focused && new URL(c.url).pathname === target)) return;
      // studying (focus mode): the notification still arrives, but quietly
      let studying = false;
      try {
        const r = await (await caches.open('cx-state')).match('/__focus');
        studying = r ? (await r.text()) === '1' : false;
      } catch {}
      const quiet = studying && !d.call;
      const tag = d.tag || 'connect';
      const earlier = await self.registration.getNotifications({ tag });
      const lines = d.call ? [d.body || ''] : [...((earlier[0] && earlier[0].data && earlier[0].data.lines) || []), d.body || ''].slice(-6);
      const body = lines.length > 1 ? lines.join('\n') : lines[0];
      const title = lines.length > 1 ? `${d.title} (${lines.length} messages)` : d.title || 'Motion Dojo Connect';
      await self.registration.showNotification(title, {
        body,
        tag,
        renotify: !quiet,
        silent: quiet,
        vibrate: quiet ? [] : d.call ? [450, 150, 450, 1950, 450, 150, 450, 1950, 450, 150, 450] : [120, 60, 120],
        requireInteraction: Boolean(d.call),
        icon: d.icon || '/assets/icon-192.png',
        // Android shows this small one in white: the Motion Dojo mark
        badge: '/assets/badge-96.png',
        data: { url: d.url || '/', lines },
        // Android web notifications can't take typing inside them, so Reply opens the chat ready to type
        actions: d.call || d.force || d.noReply ? [] : [{ action: 'reply', title: 'Reply' }],
      });
    })(),
  );
});
