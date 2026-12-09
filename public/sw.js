'use strict';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', () => {
  // O app é servido pelo próprio servidor; o service worker existe para push.
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }

  const title = data.title || 'Casa em Dia';
  const options = {
    body: data.body || 'Você tem uma novidade no Casa em Dia.',
    icon: data.icon || '/icon-192.png',
    badge: data.badge || '/badge-96.png',
    tag: data.tag || 'casa-em-dia',
    renotify: Boolean(data.tag),
    requireInteraction: data.urgency === 'high',
    data: {
      url: data.url || '/',
      taskId: data.taskId || null,
    },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data && event.notification.data.url
    ? event.notification.data.url
    : '/';

  event.waitUntil((async () => {
    const url = new URL(target, self.location.origin).href;
    const windows = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    });

    for (const client of windows) {
      if (!client.url.startsWith(self.location.origin)) continue;
      await client.focus();
      if ('navigate' in client) {
        try {
          await client.navigate(url);
        } catch {
          /* alguns navegadores não permitem navigate */
        }
      }
      return;
    }

    await self.clients.openWindow(url);
  })());
});
