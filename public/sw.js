/* Сохранённая копия приложения на телефоне.
   Страница и скрипты всегда берутся с сервера. Только если сеть не ответила за несколько секунд
   (или её нет), открывается последняя сохранённая копия — вместо чёрного экрана.
   Данные (/api/...) сюда не попадают и никогда не сохраняются: они всегда идут с сервера. */
const CACHE = 'gur-shell-2';
const PAGE_WAIT = 4000; // сколько ждём страницу, мс
const FILE_WAIT = 6000; // сколько ждём скрипт или значок, мс
const FILES = ['/new-live.js', '/favicon.svg', '/icon-192.png', '/apple-touch-icon.png'];
// Значки марок (1,4 МБ) меняются только с новым ?v=…: держим копию и больше не скачиваем.
const LOGOS = '/car-logos.js';
let fellBack = 0; // когда последний раз открыли сохранённую страницу

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

// Ответ сети, но не дольше wait; не успела — null (и запрос дальше идёт, чтобы обновить копию).
// key — под каким адресом хранить копию (страница всегда под «/», файлы без ?v=…).
function race(req, wait, keep, key) {
  const net = fetch(req).then(async (res) => {
    if (res.ok && !res.redirected && (await keep(res.clone()))) {
      const c = await caches.open(CACHE);
      await c.put(key, res.clone());
    }
    return res;
  });
  const late = new Promise((r) => setTimeout(() => r(null), wait));
  return { net, first: Promise.race([net.catch(() => null), late]) };
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname === LOGOS) {
    e.respondWith(
      (async () => {
        const saved = await caches.match(req.url);
        if (saved) return saved;
        const res = await fetch(req);
        if (res.ok) {
          const c = await caches.open(CACHE);
          for (const k of await c.keys()) if (new URL(k.url).pathname === LOGOS) await c.delete(k); // старая версия значков
          await c.put(req.url, res.clone());
        }
        return res;
      })()
    );
    return;
  }
  const page = req.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/new.html');
  const file = FILES.includes(url.pathname);
  if (!page && !file) return; // /api, /old, вход, фото — как обычно, без копии

  e.respondWith(
    (async () => {
      // Только что уже открывали копию (например, сервер попросил войти заново) — ждём сеть сколько нужно,
      // чтобы не крутиться по кругу на старой странице.
      if (page && Date.now() - fellBack < 20000) return fetch(req);
      // Сохраняем только страницу приложения, не страницу входа.
      const keep = page ? async (r) => (await r.text()).includes('id="tabbar"') : async () => true;
      const key = page ? '/' : url.pathname;
      const { net, first } = race(req, page ? PAGE_WAIT : FILE_WAIT, keep, key);
      const res = await first;
      if (res) return res;
      const saved = await caches.match(key);
      if (saved) {
        if (page) fellBack = Date.now();
        e.waitUntil(net.catch(() => {}));
        return saved;
      }
      return net; // копии ещё нет — ждём сеть как раньше
    })()
  );
});
