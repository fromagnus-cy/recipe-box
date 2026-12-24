// H&J's Recipe Box service worker:
// 1) caches the app so it opens offline
// 2) builds shared recipes in the background, so you can leave the app right after sharing
importScripts('ai.js');

const CACHE = 'recipe-box-v6';
const SHELL = ['./', './index.html', './ai.js', './manifest.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
      .then(() => processJobs(notify)) // pick up anything left over
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // never touch API calls
  if (e.request.mode === 'navigate'){
    e.respondWith(
      fetch(e.request).then(r => {
        const copy = r.clone();
        caches.open(CACHE).then(c => c.put('./index.html', copy));
        return r;
      }).catch(() => caches.match('./index.html'))
    );
    return;
  }
  // app files: network first so updates arrive, cache as backup
  e.respondWith(
    fetch(e.request).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; })
      .catch(() => caches.match(e.request))
  );
});

// The app says "there's work to do". waitUntil keeps this worker alive
// to finish it, even if the app is closed right after.
self.addEventListener('message', e => {
  if (e.data && e.data.type === 'kick') e.waitUntil(processJobs(notify));
});

// Background Sync: Android wakes us when the connection comes back
self.addEventListener('sync', e => {
  if (e.tag === 'recipe-jobs') e.waitUntil(processJobs(notify));
});

async function notify(recipe, failedJob){
  // Skip the notification if the app is open and on screen
  const wins = await clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (wins.some(w => w.visibilityState === 'visible')) return;
  if (self.Notification && Notification.permission !== 'granted') return;
  if (recipe){
    await self.registration.showNotification('Recipe ready 🍽️', {
      body: recipe.title, icon: 'icon-192.png', badge: 'icon-192.png', tag: 'rb-' + recipe.id,
      data: { open: recipe.id }
    });
  } else if (failedJob){
    await self.registration.showNotification('Recipe needs a hand', {
      body: failedJob.msg.slice(0, 120), icon: 'icon-192.png', badge: 'icon-192.png', tag: 'rb-job-' + failedJob.id,
      data: { open: '' }
    });
  }
}

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const id = e.notification.data && e.notification.data.open;
  const target = new URL('./' + (id ? '?open=' + encodeURIComponent(id) : ''), self.registration.scope).href;
  e.waitUntil((async () => {
    const wins = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins){
      if ('focus' in w){ await w.focus(); w.postMessage({ type: 'open', recipeId: id }); return; }
    }
    await clients.openWindow(target);
  })());
});
