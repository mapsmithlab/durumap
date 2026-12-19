// 두루맵 오프라인 지원 (v74) · v412용: 버스 도착 알림(푸시)
// - 페이지·JSON: 네트워크 우선, 4초 안에 응답이 없으면 저장본으로 (사람이 몰려 "연결은 됐는데 안 되는" 상황 대비)
// - Leaflet(cdnjs): 저장본 우선
// - OSM 배경 타일: 형이 실제로 본 타일만 저장(최대 1500장). 미리 대량으로 받지 않아요(OSM 타일 이용 정책).
//   저장 안 된 타일은 투명 이미지로 → 배경만 비고 건물·길(data.json 벡터)은 그대로 보여요.
// - 버스·날씨 등 다른 서버 요청은 건드리지 않아요.
const V = 'v74';
const CORE = 'durumap-core-' + V;
const DATA = 'durumap-data';
const TILE = 'durumap-tiles';
const TILE_MAX = 1500;
const LEAFLET = [
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js',
];
// "오프라인 지도 저장" 버튼을 누르면 한꺼번에 받는 파일들
const PACK = [
  './', 'data.json', 'data_songdo.json', 'buildings.json', 'facilities.json', 'spaces.json', 'clubs.json',
  'schedules.json', 'shuttle.json', 'academic.json', 'holidays.json', 'library_closures.json',
  'menu.json', 'dorm.json', 'notices.json',
];
const EMPTY_PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='), c => c.charCodeAt(0));

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CORE).then(c => Promise.all(LEAFLET.concat(['./']).map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('durumap-core-') && k !== CORE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

const key = req => {
  const u = new URL(req.url);
  if (u.origin !== location.origin) return u.href;
  u.search = '';
  if (u.pathname.endsWith('/index.html')) u.pathname = u.pathname.slice(0, -10);
  return u.href;
};

function mark(res) {
  // 저장본에서 꺼냈다는 표시를 붙여서 화면이 "오프라인 저장본"이라고 알려줄 수 있게
  const h = new Headers(res.headers);
  h.set('x-durumap-offline', '1');
  return res.blob().then(b => new Response(b, { status: res.status, statusText: res.statusText, headers: h }));
}

function netFirst(e, cacheName, wait) {
  const req = e.request, k = key(req);
  const net = fetch(req).then(res => {
    if (res.ok) { const cp = res.clone(); e.waitUntil(caches.open(cacheName).then(c => c.put(k, cp)).catch(() => {})); }
    return res;
  });
  const fromCache = () => caches.match(k).then(r => r ? mark(r) : Promise.reject(new Error('no cache')));
  return new Promise((resolve, reject) => {
    let done = false;
    const t = setTimeout(() => { fromCache().then(r => { if (!done) { done = true; resolve(r); } }).catch(() => {}); }, wait);
    net.then(r => { clearTimeout(t); if (!done) { done = true; resolve(r); } })
      .catch(err => { clearTimeout(t); fromCache().then(r => { if (!done) { done = true; resolve(r); } }).catch(() => { if (!done) { done = true; reject(err); } }); });
  });
}

let trimming = false;
function trimTiles() {
  if (trimming) return; trimming = true;
  caches.open(TILE).then(c => c.keys().then(ks => Promise.all(ks.slice(0, Math.max(0, ks.length - TILE_MAX)).map(k => c.delete(k))))).finally(() => { trimming = false; });
}

function tile(e) {
  const req = e.request, k = req.url;
  const empty = () => new Response(EMPTY_PNG, { headers: { 'Content-Type': 'image/png' } });
  const net = fetch(req).then(res => {
    if (res.ok && res.type !== 'opaque') { const cp = res.clone(); e.waitUntil(caches.open(TILE).then(c => c.put(k, cp)).then(trimTiles).catch(() => {})); }
    return res;
  });
  return new Promise(resolve => {
    let done = false;
    const fin = r => { if (!done) { done = true; resolve(r); } };
    const t = setTimeout(() => caches.match(k).then(r => { if (r) fin(r); }), 3000);
    net.then(r => { clearTimeout(t); fin(r); })
      .catch(() => { clearTimeout(t); caches.match(k).then(r => fin(r || empty())); });
  });
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.hostname === 'tile.openstreetmap.org') { e.respondWith(tile(e)); return; }
  if (LEAFLET.includes(u.href)) {
    e.respondWith(caches.match(u.href).then(r => r || fetch(req).then(res => { const cp = res.clone(); caches.open(CORE).then(c => c.put(u.href, cp)); return res; })));
    return;
  }
  if (u.origin !== location.origin) return;
  if (req.mode === 'navigate' || u.pathname.endsWith('/') || /\.(html|json)$/.test(u.pathname)) {
    e.respondWith(netFirst(e, req.mode === 'navigate' ? CORE : DATA, req.mode === 'navigate' ? 3500 : 4000));
  }
});

// 화면에서 보내는 명령: pack(한꺼번에 저장) · status(저장 현황)
self.addEventListener('message', e => {
  const m = e.data || {}, port = e.ports && e.ports[0];
  const reply = x => port && port.postMessage(x);
  if (m.cmd === 'pack') {
    e.waitUntil((async () => {
      const c = await caches.open(DATA), core = await caches.open(CORE);
      let ok = 0, fail = 0;
      for (const p of PACK) {
        const url = new URL(p, self.registration.scope).href;
        try {
          const res = await fetch(url, { cache: 'no-cache' });
          if (!res.ok) throw new Error(res.status);
          await (p === './' ? core : c).put(key(new Request(url)), res);
          ok++;
        } catch (err) { fail++; }
      }
      for (const u of LEAFLET) { try { await core.add(u); } catch (err) { /* 이미 있으면 괜찮아요 */ } }
      reply({ ok, fail, total: PACK.length, at: Date.now() });
    })());
  } else if (m.cmd === 'status') {
    e.waitUntil((async () => {
      const d = await caches.open(DATA), t = await caches.open(TILE), core = await caches.open(CORE);
      const dk = await d.keys(), tk = await t.keys();
      const hasMap = !!(await d.match(new URL('data.json', self.registration.scope).href));
      const hasPage = !!(await core.match(new URL('./', self.registration.scope).href));
      reply({ files: dk.length, tiles: tk.length, hasMap, hasPage, v: V });
    })());
  }
});

// v412: 🔔 버스 도착 알림 — 서버가 내용 없이 「깨우기」만 보내면, 여기서 알림 내용을 받아와 띄워요
const PUSH_API = 'https://yonseimap-bus.mapsmithlab.workers.dev';
self.addEventListener('push', e => {
  e.waitUntil((async () => {
    let m = [];
    try {
      const sub = await self.registration.pushManager.getSubscription();
      if (sub) {
        const h = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sub.endpoint)))).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
        const r = await fetch(PUSH_API + '/push/msg?h=' + h, { cache: 'no-store' });
        m = (await r.json()).m || [];
      }
    } catch (err) {}
    if (!m.length) m = [{ t: '두루맵', b: '버스 도착 알림 시간이에요' }];
    for (const x of m.slice(-2)) await self.registration.showNotification(x.t, { body: x.b, tag: 'bus-' + (x.id || ''), icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', renotify: true });
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => cs.length ? cs[0].focus() : self.clients.openWindow('./')));
});
