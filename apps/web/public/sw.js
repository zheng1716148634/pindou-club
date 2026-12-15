/**
 * 站点 Service Worker。
 *
 * 策略刻意区分两类请求：
 * · 导航（HTML）：网络优先，失败才回落到缓存。之前用 cache-first，
 *   用户拿到的永远是上一次缓存的 HTML 及其指向的旧样式，
 *   表现为「刷新几次样式忽新忽旧」。
 * · /_astro/ 下的资源：带内容哈希，可以放心 cache-first，并后台更新。
 * · 其他请求（含开发服务器的 /src/ 模块）：直接走网络，不进缓存。
 *
 * 改策略时必须同步改 CACHE 版本号，activate 会清掉旧缓存。
 */

const CACHE = 'pindou-club-shell-v3';
// 相对 SW 自身位置解析，兼容 / 与子路径部署
const BASE = new URL('./', self.location.href).pathname;
const PRECACHE = [
  BASE,
  `${BASE}editor/`,
  `${BASE}manifest.webmanifest`,
  `${BASE}favicon.svg`,
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))),
    ).then(() => self.clients.claim()),
  );
});

/** 带哈希的构建产物：可以先给缓存，再后台拉新 */
async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then((res) => {
      if (res.ok) cache.put(request, res.clone());
      return res;
    })
    .catch(() => cached);
  return cached || network;
}

/** 页面导航：网络优先，离线时用缓存兜底 */
async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(request);
    if (res.ok) cache.put(request, res.clone());
    return res;
  } catch {
    return (await cache.match(request)) || (await cache.match(BASE)) || Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.includes('/_astro/')) {
    event.respondWith(cacheFirst(req));
    return;
  }
  if (req.mode === 'navigate') {
    event.respondWith(networkFirst(req));
  }
  // 其余请求（图片、manifest、开发期模块等）不进缓存，交给浏览器默认行为
});
