// 연대맵 버스 중계 서버 (Cloudflare Worker)
// - 2분마다(새벽 1~5시 제외) 서울시 버스 API에서 서대문03 도착정보·버스위치를 받아 저장해요.
// - 사이트는 /arr 로 최신 도착정보를, /history 로 그날 쌓인 위치 기록을, /days 로 기록이 있는 날짜 목록을 받아가요.
// - 기록은 기한 없이 보관하고, GitHub Actions가 매일 새벽 저장소(history/)에도 백업해요.
// - 인증키(BUS_KEY)는 Cloudflare 설정의 Secret에만 있고, 사이트에는 노출되지 않아요.
// - 매일 06:00, 월요일 00·07·10·13시(한국) 정각에는 GitHub Actions의 menu.yml(학식 수집)도 직접 깨워요
//   (GitHub 예약 실행이 몇 분~수십 분 늦거나 건너뛰는 일이 있어서요).
// 필요설정: Secret BUS_KEY (공공데이터포털 일반 인증키 Decoding), KV 바인딩 이름 BUS
// - 선택: Secret GH_TOKEN (GitHub fine-grained PAT, 권한 Actions: Read and write)
//   넣으면 학식 정각 트리거가 켜지고, 없으면 버스 수집만 조용히 계속해요.
// v62: 제보·체크인(/menu-review · /menu-soldout · /shuttle-checkin · /spot-report)은 D1 바인딩 DB에 영구 저장해요.
//   DB가 없으면 이 네 주소만 503 {ok:false,error:'db_missing'}으로 답하고, 버스·학식 기능은 그대로 돼요.
//   KV(BUS)는 이제 버스 기록 전용이에요.
// v62: Secret ADMIN_KEY — /test · /trigger-menu · /admin/* 는 이 비밀번호가 있어야만 작동해요(?key=… 또는 X-Admin-Key 헤더).

const ROUTES = ["서대문03"];           // 나중에 노선을 늘리려면 여기에 추가
const BASE = "http://ws.bus.go.kr/api/rest";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Content-Type": "application/json; charset=utf-8",
};

const kstNow = () => new Date(Date.now() + 9 * 3600e3);
const kstDay = (d = kstNow()) => d.toISOString().slice(0, 10);

async function call(env, path, params) {
  const q = new URLSearchParams({ serviceKey: env.BUS_KEY, resultType: "json", ...params });
  const r = await fetch(`${BASE}/${path}?${q}`, { headers: { "User-Agent": "yonseimap-bus/1.0" } });
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch (e) { throw new Error(`JSON 아님(${r.status}): ${text.slice(0, 200)}`); }
  const h = j.msgHeader || {};
  if (h.headerCd && h.headerCd !== "0" && h.headerCd !== "4") throw new Error(`API 오류 ${h.headerCd}: ${h.headerMsg}`);
  const list = (j.msgBody && j.msgBody.itemList) || [];
  return Array.isArray(list) ? list : [list];
}

async function routeId(env, name) {
  const k = `rid:${name}`;
  const c = await env.BUS.get(k);
  if (c) return c;
  const list = await call(env, "busRouteInfo/getBusRouteList", { strSrch: name });
  const hit = list.find((x) => x.busRouteNm === name) || list[0];
  if (!hit) throw new Error(`노선을 못 찾았어요: ${name}`);
  await env.BUS.put(k, String(hit.busRouteId));
  return String(hit.busRouteId);
}

async function collect(env) {
  const now = kstNow();
  const h = now.getUTCHours();
  if (h >= 1 && h < 5) return { skipped: "새벽 1~5시는 쉬어요" };
  const day = kstDay(now);
  const key = `day:${day}`;
  const doc = JSON.parse((await env.BUS.get(key)) || "{}");
  doc.routes = doc.routes || {};
  doc.log = doc.log || {};
  const errors = [];
  for (const name of ROUTES) {
    try {
      const rid = await routeId(env, name);
      // 1) 정류장별 도착 예정 (버스도착정보조회)
      const arr = await call(env, "arrive/getArrInfoByRouteAll", { busRouteId: rid });
      doc.routes[name] = {
        rid,
        t: now.toISOString().slice(0, 19) + "+09:00",
        stops: arr.map((x) => ({
          ord: +x.staOrd, ars: x.arsId, st: x.stId, nm: x.stNm, dir: x.dir,
          m1: x.arrmsg1, m2: x.arrmsg2, s1: +x.traTime1 || null, s2: +x.traTime2 || null,
        })),
      };
      // 2) 버스 위치 (버스위치정보조회) → 과거 기록으로 쌓아요: [시각(분), 차량, 구간순번, 정차여부]
      const pos = await call(env, "buspos/getBusPosByRtid", { busRouteId: rid });
      const tmin = now.getUTCHours() * 60 + now.getUTCMinutes();
      (doc.log[name] = doc.log[name] || []).push([tmin, pos.map((p) => [p.vehId, +p.sectOrd, +p.stopFlag])]);
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
    }
  }
  doc.errors = errors;
  await env.BUS.put(key, JSON.stringify(doc)); // 기한 없이 전부 보관 (매일 GitHub에도 백업돼요)
  return { ok: errors.length === 0, errors };
}

// --- 학식(menu.yml) 정각 트리거 -------------------------------------------
// GitHub의 cron은 몇 분~수십 분 늦게 돌거나 아예 건너뛰기도 해서, Worker가 정각에 한 번씩 직접 깨워요.
const MENU_REPO = "mapsmithlab/durumap";
const MENU_WORKFLOW = "menu.yml";

async function triggerMenu(env) {
  const r = await fetch(`https://api.github.com/repos/${MENU_REPO}/actions/workflows/${MENU_WORKFLOW}/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "yonseimap-worker/1.0",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref: "main" }),
  });
  if (!r.ok) throw new Error(`menu.yml 실행 실패(${r.status}): ${(await r.text()).slice(0, 200)}`);
  return { ok: true, status: r.status }; // GitHub는 성공하면 204 No Content
}

async function triggerMenuIfDue(env) {
  if (!env.GH_TOKEN) return { skipped: "GH_TOKEN 미설정" };
  const now = kstNow();
  const day = now.getUTCDay(); // 0=일 … 1=월
  const h = now.getUTCHours();
  const m = now.getUTCMinutes();
  const due =
    h === 6 || // 매일 06:00
    (day === 1 && (h === 0 || h === 7 || h === 10 || h === 13)); // 월요일 00·07·10·13시
  if (!due || m >= 10) return { skipped: "정각 아님" };
  const slot = `menu-trig:${kstDay(now)}:${h}`; // 정각 한 번만 (2분 틱이 5번 오니까)
  if (await env.BUS.get(slot)) return { skipped: "이미 깨웠어요" };
  await env.BUS.put(slot, "1", { expirationTtl: 7200 });
  try {
    return await triggerMenu(env);
  } catch (e) {
    await env.BUS.delete(slot); // 실패하면 같은 정각 안에서 다음 틱에 한 번 더 시도해요
    throw e;
  }
}

// =====================================================================
// v62 · 제보·체크인 (D1 데이터베이스) — 학식 한줄평/품절, 셔틀 탑승, 건물 제보
// ---------------------------------------------------------------
// v61까지는 KV에 저장했지만, KV 무료 쓰기 한도(하루 1,000회)를 버스 기록(하루 약 600회)과 나눠 쓰다 보니
// 제보가 몰리면 버스 기록까지 멈출 수 있었어요. v62부터 제보는 전부 D1(무료 쓰기 하루 10만 회)에 저장해요.
// - 모든 제보는 기한 없이 영구 보관 (아카이브). 화면에는 최근 것만 보여줘요.
// - D1 바인딩(DB)이 없으면 이 네 주소만 503 {ok:false,error:'db_missing'} → 사이트는 '제보 기능 준비 중'으로 넘어가요.
// - 표(테이블)는 처음 쓸 때 자동으로 만들어져요. 콘솔에서 SQL을 따로 실행할 필요 없어요.
// - IP 주소는 저장하지 않고, 소금 친 해시 앞 12글자만 남겨요(도배 차단·삭제용).
const J = (o, status = 200, cache = "no-store") =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "Cache-Control": cache } });
const ipOf = (req) => req.headers.get("CF-Connecting-IP") || (req.headers.get("X-Forwarded-For") || "").split(",")[0].trim() || "unknown";
const kstStamp = (len = 16) => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, len).replace("T", " ");

function clean(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function okKey(k) { return /^[A-Za-z0-9가-힣ㄱ-ㅎㅏ-ㅣ|._:@+\-]{1,120}$/.test(k); }
const validDay = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ""); if (!m) return false; const mo = +m[2], d = +m[3]; return mo >= 1 && mo <= 12 && d >= 1 && d <= 31; };

async function who(req, env) {
  const salt = env.ADMIN_KEY || "yonseimap";
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + "|" + ipOf(req)));
  return [...new Uint8Array(buf)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, mkey TEXT NOT NULL, vote TEXT NOT NULL, text TEXT, at TEXT NOT NULL, who TEXT, hid INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS reviews_mkey ON reviews(mkey, id)`,
  `CREATE TABLE IF NOT EXISTS soldout (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, mkey TEXT NOT NULL, name TEXT, caf TEXT, at TEXT NOT NULL, who TEXT, hid INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS soldout_day ON soldout(day)`,
  `CREATE TABLE IF NOT EXISTS checkins (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, route TEXT NOT NULL, type TEXT NOT NULL, stop TEXT, at TEXT NOT NULL, who TEXT, hid INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS checkins_day ON checkins(day, route)`,
  `CREATE TABLE IF NOT EXISTS spots (id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT NOT NULL, pid TEXT NOT NULL, kind TEXT NOT NULL, name TEXT, at TEXT NOT NULL, exp INTEGER NOT NULL, who TEXT, hid INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS spots_live ON spots(site, exp)`,
  `CREATE TABLE IF NOT EXISTS ratelimit (k TEXT PRIMARY KEY, n INTEGER NOT NULL)`,
  // v71: 시간표 '담은 수' — 학기·학정번호마다 담은 기기(무작위 uid) 수. 이름·학번 같은 개인정보는 없음
  `CREATE TABLE IF NOT EXISTS carts (sem TEXT NOT NULL, code TEXT NOT NULL, uid TEXT NOT NULL, at TEXT NOT NULL, who TEXT, PRIMARY KEY (sem, code, uid))`,
  `CREATE INDEX IF NOT EXISTS carts_sem ON carts(sem, code)`,
];
let schemaReady = false;
async function db(env) {
  if (!env.DB) return null;
  if (!schemaReady) {
    await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
    schemaReady = true;
  }
  return env.DB;
}

// 같은 사람(해시)당 하루 횟수 제한. 넘으면 false
async function allow(d, w, site, limit) {
  const k = `${site}:${w}:${kstDay()}`;
  const row = await d.prepare(
    `INSERT INTO ratelimit (k, n) VALUES (?1, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1 WHERE n < ?2 RETURNING n`
  ).bind(k, limit).first();
  return !!row;
}
async function readBody(req) {
  const ct = (req.headers.get("content-type") || "").toLowerCase();
  try {
    if (ct.includes("application/json")) return (await req.json()) || {};
    const t = await req.text();
    if (!t) return {};
    if (ct.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(t));
    try { return JSON.parse(t); } catch (e) { return Object.fromEntries(new URLSearchParams(t)); }
  } catch (e) {
    return {};
  }
}
const NO_DB = () => J({ ok: false, error: "db_missing" }, 503);

// ---- 학식 한줄평/좋아요 (영구 보관) ----
const MR_KIND = { good: 1, bad: 1 };
async function reviewSummary(d, keys) {
  const items = {};
  for (const k of keys) items[k] = { good: 0, bad: 0, reviews: [] };
  if (!keys.length) return items;
  const ph = keys.map((_, i) => `?${i + 1}`).join(",");
  const cnt = await d.prepare(
    `SELECT mkey, SUM(vote='good') g, SUM(vote='bad') b FROM reviews WHERE hid=0 AND mkey IN (${ph}) GROUP BY mkey`
  ).bind(...keys).all();
  for (const r of cnt.results || []) Object.assign(items[r.mkey], { good: r.g || 0, bad: r.b || 0 });
  const txt = await d.prepare(
    `SELECT mkey, vote, text, at FROM (SELECT mkey, vote, text, at, ROW_NUMBER() OVER (PARTITION BY mkey ORDER BY id DESC) rn
       FROM reviews WHERE hid=0 AND text IS NOT NULL AND text<>'' AND mkey IN (${ph})) WHERE rn<=8 ORDER BY mkey, rn DESC`
  ).bind(...keys).all();
  for (const r of txt.results || []) items[r.mkey].reviews.push({ v: r.vote, t: r.text, at: r.at });
  return items;
}
async function menuReview(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (req.method === "GET") {
    const keys = [...new Set((url.searchParams.get("keys") || url.searchParams.get("key") || "").split(",").filter(okKey))].slice(0, 40);
    return J({ ok: true, items: await reviewSummary(d, keys) }, 200, "public, max-age=30");
  }
  if (req.method !== "POST") return J({ ok: false, error: "method" }, 405);
  const b = await readBody(req);
  const key = clean(b.key, 120), vote = String(b.vote || "").toLowerCase();
  if (!okKey(key) || !MR_KIND[vote]) return J({ ok: false, error: "key_or_vote" }, 400);
  const w = await who(req, env);
  if (!(await allow(d, w, "mr", 30))) return J({ ok: false, error: "rate_limited" }, 429);
  const text = clean(b.text, 50);
  await d.prepare(`INSERT INTO reviews (mkey, vote, text, at, who) VALUES (?1, ?2, ?3, ?4, ?5)`)
    .bind(key, vote, text || null, kstStamp(), w).run();
  const s = (await reviewSummary(d, [key]))[key];
  return J({ ok: true, key, good: s.good, bad: s.bad, text });
}

// ---- 오늘의 품절 (영구 보관, 화면엔 그날 것만) ----
async function menuSoldout(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const day = url.searchParams.get("day") || kstDay();
  if (!validDay(day)) return J({ ok: false, error: "day" }, 400);
  const list = async () => {
    const r = await d.prepare(`SELECT mkey, name, caf, substr(at, 12, 5) t FROM soldout WHERE day=?1 AND hid=0 ORDER BY id`).bind(day).all();
    const items = {};
    for (const x of r.results || []) items[x.mkey] = { n: x.name || "", caf: x.caf || "", t: x.t };
    return items;
  };
  if (req.method === "GET") return J({ ok: true, day, items: await list() }, 200, "public, max-age=30");
  if (req.method !== "POST") return J({ ok: false, error: "method" }, 405);
  const b = await readBody(req);
  const key = clean(b.key, 120);
  if (!okKey(key)) return J({ ok: false, error: "key" }, 400);
  const w = await who(req, env);
  if (!(await allow(d, w, "ms", 20))) return J({ ok: false, error: "rate_limited" }, 429);
  await d.prepare(`INSERT INTO soldout (day, mkey, name, caf, at, who) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
    .bind(kstDay(), key, clean(b.name, 40), clean(b.caf, 30), kstStamp(), w).run();
  const items = await list();
  return J({ ok: true, day, key, count: Object.keys(items).length });
}

// ---- 셔틀 체크인 (영구 보관, 화면엔 오늘 것만) ----
const SC_KIND = { boarded: "탑승", arrived: "도착", full: "만차" };
async function shuttleCheckin(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const route = clean(url.searchParams.get("route"), 40);
  const day = kstDay();
  const recent = async (r, n) => {
    const q = r
      ? d.prepare(`SELECT type ty, stop st, substr(at, 12, 5) at FROM checkins WHERE day=?1 AND route=?2 AND hid=0 ORDER BY id DESC LIMIT ?3`).bind(day, r, n)
      : d.prepare(`SELECT type ty, stop st, substr(at, 12, 5) at FROM checkins WHERE day=?1 AND hid=0 ORDER BY id DESC LIMIT ?2`).bind(day, n);
    return ((await q.all()).results || []).map((x) => ({ ty: x.ty, st: x.st || "", at: x.at }));
  };
  if (req.method === "GET") return J({ ok: true, day, route, items: await recent(route, 20) }, 200, "public, max-age=20");
  if (req.method !== "POST") return J({ ok: false, error: "method" }, 405);
  const b = await readBody(req);
  const ty = String(b.type || "").toLowerCase();
  if (!SC_KIND[ty]) return J({ ok: false, error: "type" }, 400);
  const r = clean(b.route || route, 40);
  if (!r) return J({ ok: false, error: "route" }, 400);
  const w = await who(req, env);
  if (!(await allow(d, w, "sc", 40))) return J({ ok: false, error: "rate_limited" }, 429);
  await d.prepare(`INSERT INTO checkins (day, route, type, stop, at, who) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
    .bind(day, r, ty, clean(b.stop, 40), kstStamp(), w).run();
  return J({ ok: true, route: r, type: ty, recent: await recent(r, 8) });
}

// ---- 건물·장소 1탭 제보 (영구 보관, 화면엔 유효기간 안의 것만) ----
const SP_TTL = { elevator: 24 * 3600e3, construction: 72 * 3600e3, closed: 24 * 3600e3 };
async function spotReport(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const site = clean(url.searchParams.get("site") || "sinchon", 20) || "sinchon";
  const id = clean(url.searchParams.get("id"), 120);
  const now = Date.now();
  const live = async (pid) => {
    const q = pid
      ? d.prepare(`SELECT pid, kind k, at, exp, name n FROM spots WHERE site=?1 AND pid=?2 AND exp>?3 AND hid=0 ORDER BY id DESC LIMIT 20`).bind(site, pid, now)
      : d.prepare(`SELECT pid, kind k, at, exp, name n FROM spots WHERE site=?1 AND exp>?2 AND hid=0 ORDER BY id DESC LIMIT 600`).bind(site, now);
    return ((await q.all()).results || []).reverse();
  };
  const strip = (x) => ({ k: x.k, at: x.at, exp: x.exp, n: x.n || "" });
  if (req.method === "GET") {
    if (id) {
      if (!okKey(id)) return J({ ok: false, error: "id" }, 400);
      return J({ ok: true, site, id, reports: (await live(id)).map(strip) }, 200, "public, max-age=20");
    }
    const by = new Map();
    for (const x of await live(null)) {
      if (!by.has(x.pid)) by.set(x.pid, []);
      by.get(x.pid).push(strip(x));
    }
    return J({ ok: true, site, items: [...by].slice(-60).map(([i, reports]) => ({ id: i, reports })) }, 200, "public, max-age=20");
  }
  if (req.method !== "POST") return J({ ok: false, error: "method" }, 405);
  const b = await readBody(req);
  const pid = clean(b.id, 120), kind = String(b.kind || "").toLowerCase();
  if (!okKey(pid) || !SP_TTL[kind]) return J({ ok: false, error: "id_or_kind" }, 400);
  const w = await who(req, env);
  if (!(await allow(d, w, "sp", 20))) return J({ ok: false, error: "rate_limited" }, 429);
  await d.prepare(`INSERT INTO spots (site, pid, kind, name, at, exp, who) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`)
    .bind(site, pid, kind, clean(b.name, 40), kstStamp(), now + SP_TTL[kind], w).run();
  return J({ ok: true, site, id: pid, reports: (await live(pid)).map(strip) });
}

// ---- 관리자 전용 (Secret ADMIN_KEY 필요) ----
// ADMIN_KEY를 안 넣으면 /test · /trigger-menu · /admin/* 는 전부 잠겨 있어요.
function isAdmin(req, url, env) {
  const given = req.headers.get("X-Admin-Key") || url.searchParams.get("key") || "";
  if (!env.ADMIN_KEY || given.length !== env.ADMIN_KEY.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ env.ADMIN_KEY.charCodeAt(i);
  return diff === 0;
}
const ADMIN_TABLES = { reviews: 1, soldout: 1, checkins: 1, spots: 1, carts: 1 };

// ---- v71: 시간표 담은 수 ----
// GET  /cart?sem=2027-1            → { ok, sem, counts: { "MEU2650-01-00": 12, ... } }
// POST /cart {sem, uid, codes:[…]} → 이 기기(uid)가 그 학기에 담은 과목 목록을 통째로 바꿔요(빼기도 이걸로)
const SEM_RE = /^\d{4}-[12SW]$/, CODE_RE = /^[A-Z]{2,4}\d{3,5}-\d{2}-\d{2}$/, UID_RE = /^[a-z0-9]{12,40}$/;
async function cart(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (req.method === "GET") {
    const sem = url.searchParams.get("sem") || "";
    if (!SEM_RE.test(sem)) return J({ ok: false, error: "sem" }, 400);
    const r = await d.prepare(`SELECT code, COUNT(*) n FROM carts WHERE sem=?1 GROUP BY code`).bind(sem).all();
    const counts = {};
    for (const x of r.results || []) counts[x.code] = x.n;
    return J({ ok: true, sem, counts }, 200, "public, max-age=60");
  }
  if (req.method !== "POST") return J({ ok: false, error: "method" }, 405);
  const b = await readBody(req);
  const sem = String(b.sem || ""), uid = String(b.uid || "");
  if (!SEM_RE.test(sem) || !UID_RE.test(uid)) return J({ ok: false, error: "sem_or_uid" }, 400);
  const codes = [...new Set((Array.isArray(b.codes) ? b.codes : []).map(String).filter((c) => CODE_RE.test(c)))].slice(0, 40);
  const w = await who(req, env);
  if (!(await allow(d, w, "cart", 300))) return J({ ok: false, error: "rate_limited" }, 429);
  const at = kstStamp();
  await d.batch([
    d.prepare(`DELETE FROM carts WHERE sem=?1 AND uid=?2`).bind(sem, uid),
    ...codes.map((c) => d.prepare(`INSERT OR IGNORE INTO carts (sem, code, uid, at, who) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(sem, c, uid, at, w)),
  ]);
  return J({ ok: true, sem, n: codes.length });
}
async function admin(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const t = url.searchParams.get("table") || "reviews";
  if (!ADMIN_TABLES[t]) return J({ ok: false, error: "table" }, 400);
  if (url.pathname === "/admin/recent") {
    const n = Math.min(+url.searchParams.get("n") || 50, 500);
    const r = await d.prepare(`SELECT * FROM ${t} ORDER BY id DESC LIMIT ?1`).bind(n).all();
    return J({ ok: true, table: t, rows: r.results || [] });
  }
  if (url.pathname === "/admin/hide" || url.pathname === "/admin/unhide") {
    const hid = url.pathname === "/admin/hide" ? 1 : 0;
    const id = +url.searchParams.get("id");
    const w = clean(url.searchParams.get("who"), 12);
    if (id) await d.prepare(`UPDATE ${t} SET hid=?1 WHERE id=?2`).bind(hid, id).run();
    else if (w) await d.prepare(`UPDATE ${t} SET hid=?1 WHERE who=?2`).bind(hid, w).run();
    else return J({ ok: false, error: "id_or_who" }, 400);
    return J({ ok: true, table: t, id: id || null, who: w || null, hid });
  }
  if (url.pathname === "/admin/count") {
    const out = {};
    for (const k of Object.keys(ADMIN_TABLES)) out[k] = (await d.prepare(`SELECT COUNT(*) n FROM ${k}`).first()).n;
    return J({ ok: true, counts: out });
  }
  return J({ ok: false, error: "path" }, 404);
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.allSettled([collect(env), triggerMenuIfDue(env)]));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: { ...CORS, "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key", "Access-Control-Max-Age": "86400" } });
    try {
      if (url.pathname === "/arr") {
        const doc = JSON.parse((await env.BUS.get(`day:${kstDay()}`)) || (await env.BUS.get(`day:${kstDay(new Date(Date.now() + 9 * 3600e3 - 864e5))}`)) || "{}");
        return new Response(JSON.stringify({ routes: doc.routes || {}, errors: doc.errors || [] }), {
          headers: { ...CORS, "Cache-Control": "public, max-age=30" },
        });
      }
      if (url.pathname === "/history") {
        const day = url.searchParams.get("day") || kstDay();
        const doc = JSON.parse((await env.BUS.get(`day:${day}`)) || "{}");
        const stations = {};
        for (const [n, r] of Object.entries(doc.routes || {})) stations[n] = (r.stops || []).map((x) => [x.ord, x.ars, x.nm]);
        return new Response(JSON.stringify({ day, stations, log: doc.log || {} }), {
          headers: { ...CORS, "Cache-Control": "public, max-age=300" },
        });
      }
      if (url.pathname === "/stations") {
        // 서울시 공식 노선 정류장 목록(순서·정류장번호·좌표·회차지점). 7일간 저장해두고 써요 (노선정보조회 1건 사용)
        const name = url.searchParams.get("route") || ROUTES[0];
        const k = `sta:${name}`;
        let v = url.searchParams.get("fresh") ? null : await env.BUS.get(k);
        if (!v) {
          const rid = await routeId(env, name);
          const list = await call(env, "busRouteInfo/getStaionByRoute", { busRouteId: rid });
          v = JSON.stringify({ route: name, rid, t: kstNow().toISOString().slice(0, 16), stations: list.map((x) => ({
            seq: +x.seq, ars: x.arsId, id: x.station, nm: x.stationNm, x: +x.gpsX, y: +x.gpsY,
            dir: x.direction, turn: x.transYn, sect: +x.fullSectDist || null })) });
          await env.BUS.put(k, v, { expirationTtl: 7 * 86400 });
        }
        return new Response(v, { headers: { ...CORS, "Cache-Control": "public, max-age=3600" } });
      }
      if (url.pathname === "/days") {
        const out = [];
        let cursor;
        do {
          const l = await env.BUS.list({ prefix: "day:", cursor });
          out.push(...l.keys.map((k) => k.name.slice(4)));
          cursor = l.list_complete ? null : l.cursor;
        } while (cursor);
        return new Response(JSON.stringify({ days: out.sort() }), { headers: { ...CORS, "Cache-Control": "public, max-age=600" } });
      }
      if (url.pathname === "/test" || url.pathname === "/trigger-menu" || url.pathname.startsWith("/admin/")) {
        if (!isAdmin(req, url, env)) return J({ ok: false, error: "admin_only" }, 403);
        if (url.pathname.startsWith("/admin/")) return await admin(req, env, url);
      }
      if (url.pathname === "/test") {
        // 설치 확인용: 지금 바로 한 번 수집해봐요 (서울시 API 호출 2~3건 사용)
        const r = await collect(env);
        const doc = JSON.parse((await env.BUS.get(`day:${kstDay()}`)) || "{}");
        const s = (doc.routes && doc.routes["서대문03"]) || {};
        return new Response(JSON.stringify({ result: r, sample: (s.stops || []).slice(0, 3) }, null, 1), { headers: CORS });
      }
      if (url.pathname === "/trigger-menu") {
        // GH_TOKEN 넣은 뒤 바로 시험해보는 용도: 학식 수집(menu.yml)을 지금 한 번 실행해요
        if (!env.GH_TOKEN) return new Response(JSON.stringify({ ok: false, error: "GH_TOKEN 미설정" }), { status: 400, headers: CORS });
        try {
          const r = await triggerMenu(env);
          return new Response(JSON.stringify({ ok: true, status: r.status, message: "menu.yml 실행을 요청했어요" }), { headers: CORS });
        } catch (e) {
          return new Response(JSON.stringify({ ok: false, error: e.message }), { status: 502, headers: CORS });
        }
      }
      if (url.pathname === "/menu-review") return await menuReview(req, env, url);
      if (url.pathname === "/menu-soldout") return await menuSoldout(req, env, url);
      if (url.pathname === "/shuttle-checkin") return await shuttleCheckin(req, env, url);
      if (url.pathname === "/spot-report") return await spotReport(req, env, url);
      if (url.pathname === "/cart") return await cart(req, env, url);
      return new Response(JSON.stringify({ hello: "연대맵 버스·제보 중계 서버 v71", paths: ["/arr", "/stations", "/history?day=YYYY-MM-DD", "/days", "/test?key=(관리자)", "/trigger-menu?key=(관리자)", "/admin/recent|hide|unhide|count?key=(관리자)", "/menu-review?key=", "/menu-soldout", "/shuttle-checkin?route=", "/spot-report?site=sinchon&id=", "/cart?sem=2027-1"] }), { headers: CORS });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: CORS });
    }
  },
};
