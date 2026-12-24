self.addEventListener('push', e => {
  let d = { title: 'طلبك جاهز — UP النسيم', body: 'تفضّل للكاونتر لاستلام طلبك', url: '/' };
  try { d = { ...d, ...e.data.json() }; } catch (err) {}
  e.waitUntil(self.registration.showNotification(d.title, {
    body: d.body, icon: '/icon-192.png', badge: '/icon-192.png',
    vibrate: [300, 150, 300, 150, 600], tag: 'up-pager-ready', renotify: true,
    data: { url: d.url },
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window' }).then(list => {
    for (const c of list) if ('focus' in c) return c.focus();
    return clients.openWindow(e.notification.data.url || '/');
  }));
});
