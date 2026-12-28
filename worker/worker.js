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

const ROUTES = ["서대문03"];           // 기본값
// v95: 기록할 노선은 Cloudflare 변수 ROUTES로 바꿀 수 있어요 (예: 서대문03,서대문04,M6724).
//   변수가 없으면 서대문03만 기록해요. 공공데이터포털 운영계정 승인(호출 한도 증가) 뒤에 늘리세요.
// v189: 서울시 API로 기록할 노선 기본 목록. 형식: 이름[:번호[:지역[:간격분]]] — 번호가 이름과 같으면 이름만.
//   지역(인천·경기)을 쓰면 같은 번호의 다른 노선과 헷갈리지 않게 그 지역 노선만 골라요. 간격분(기본 2)은 배차가 긴 노선을 4분 등으로.
//   Cloudflare 변수 ROUTES가 있으면 그걸 써요 → 이 목록을 쓰려면 ROUTES 변수를 지우세요.
// v346: 📍 「가상 체크포인트」용 — 셔틀·M6724 쌍둥이 노선은 위치 기록에 좌표도 같이 남겨요(정류장이 없는 공항신도시JC·인천대교 양끝·부천IC 같은 지점을 지난 시각을 좌표로 계산하려고)
const GPS_LOG = new Set(["6011", "6777", "6777-1", "인천303", "인천303-1", "인천320", "인천330", "1300", "1301", "1302", "M6724", "인천M6724", "272", "601"]);   // v360: 인천M6724 = TAGO로 받는 M6724(진짜 GPS — 서울 API는 서울 밖에서 좌표를 동춘역 자리에 고정해서 줘요)
const SEOUL_DEF = "서대문03,서대문04,M6724:M6724::4,9201:9201:인천:4,7612:7612::4,470,742,750A,601,272,710,674,6011:6011::4,143,160,273,271,163,150,130";   // v406: 서울 이용객 상위 간선 7개(143·160·273·271·163·150·130) — 운영자 이용객 순위 기준, 출퇴근 2분·그 밖 4분, 한도 90%면 먼저 쉼(LOWPRI). /rtpick으로 겹침 확인 뒤 정리 예정   // v403: v402의 110A·110B는 뺐어요(A·B 노선 ID가 따로라 호출 두 배 — 이용객·도로 기준으로 다시 고르는 중)   // v268: 신촌캠(연세대앞) 지나는 서울 노선 8개 — 위치 기록만(도착정보 API는 정류장 기록으로 꽉 차서)   // v223: 서울 지선 7612(신촌) 추가
const sRoutesOf = (env) => String((env && env.ROUTES) || SEOUL_DEF).split(",").map((x) => x.trim().split(":")).filter((x) => x[0]).slice(0, 60)   // v240: Workers 유료 — 24 → 60
  .map(([name, no, reg, iv]) => ({ name, no: no || name, reg: reg || "", iv: Math.max(2, +iv || 2) }));
const routesOf = (env) => sRoutesOf(env).map((r) => r.name);
// v364: ⏱ 시간대별 간격 — 「같은 길 정체」용으로만 기록하는 노선(쌍둥이)은 출퇴근(평일 06:30~10:00, 16:00~20:30)엔 2분, 그 밖엔 4분마다. 아낀 호출로 새 노선을 더 넣을 수 있어요
//   시간표·정류장 기록에 쓰는 캠퍼스 노선(6011·272·601 등)은 그대로 2분. 바꾸려면 Cloudflare 변수 OFFPEAK(노선 이름을 쉼표로)
// v469: 신촌 간선 7개(470·742·750A·601·272·710·674)도 출퇴근 밖 4분, 7612는 종일 4분(운영자 결정) — 서울 위치 API가 평일 하루 1만 회를 넘던 것 해결. 서대문03·04는 종일 2분
const OFFPEAK_DEF = "470,742,750A,601,272,710,674,143,160,273,271,163,150,130,6777,6777-1,인천303,인천303-1,인천320,인천330,1300,1301,1302,안성4401,수원M5422,수원7770,수원7800,수원7780,수원5100,용인8100,용인1500-2,용인1151,성남3330,오산5300";   // v396: 경기 경부축 9개도 출퇴근 밖 4분(호출 약 1,700회/일 아껴서 강변북로·올림픽대로 노선에)
// v396: 배차 긴 M6724(약 40분)·9201은 4분 간격(SEOUL_DEF) — 서울 위치 API 약 600회/일 아낌   // v366: 경부 광역 2개는 출퇴근 2분(전엔 하루 종일 4분)
let OFFPEAK_SET = null;
const isPeak = (now = kstNow()) => { const wd = now.getUTCDay(), m = now.getUTCHours() * 60 + now.getUTCMinutes(); return wd >= 1 && wd <= 5 && ((m >= 390 && m < 600) || (m >= 960 && m < 1230)); };
const offIv = (env, name, iv) => { if (!OFFPEAK_SET) OFFPEAK_SET = new Set(String((env && env.OFFPEAK) || OFFPEAK_DEF).split(",").map((x) => x.trim()).filter(Boolean)); return OFFPEAK_SET.has(name) && !isPeak() ? Math.max(4, iv * 2) : iv; };
// 배차가 긴 노선은 간격분마다만 부르고, 지난번에 운행 중인 버스가 0대였으면(첫차 전·막차 뒤) 10분에 한 번만 불러요
async function dueNow(d, name, iv, tmin) {
  const slot = Math.floor(tmin / 2);
  if (slot % Math.max(1, Math.round(iv / 2)) !== 0) return false;
  if (!d) return true;
  const idle = await d.prepare(`SELECT at FROM rtcache WHERE k=?1`).bind("gidle:" + name).first();
  const st = Math.max(1, Math.round(iv / 2));
  return !(idle && slot % (st === 1 ? 5 : st * 3) !== 0);   // v469: 차가 없을 때 다시 보는 간격 — 4분 노선은 20분마다라 첫차를 놓칠 수 있어서 12분마다로(2분 노선은 10분 그대로)
}
// v211: 위치를 못 받아온 시각(분)을 노선·날짜별로 남겨요 — 「버스가 안 옴」과 「기록 실패」를 나중에 구분하려고. 실패할 때만 써서 D1 쓰기는 거의 안 늘어요
async function pfail(d, day, name, tmin) {
  if (!d) return;
  try {
    const k = `pf:${day}:${name}`, row = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(k).first();
    const a = row ? JSON.parse(row.v).t || [] : [];
    if (a.length >= 800 || a.includes(tmin)) return;
    a.push(tmin);
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), JSON.stringify({ t: a })).run();
  } catch (e) {}
}
async function markIdle(d, name, n) {
  if (!d) return;
  if (n) await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind("gidle:" + name).run();
  else await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, '{}') ON CONFLICT(k) DO UPDATE SET at=?2`).bind("gidle:" + name, Date.now()).run();
}
// v188: 도착정보(버스도착 API)는 사이트가 실시간으로 쓰는 노선만 받아요. 나머지 노선은 버스위치만 받아서 호출을 반으로 줄여요.
//   Cloudflare 변수 ARR_ROUTES로 바꿀 수 있어요(기본: 서대문03,서대문04,M6724).
const ARR_DEF = "서대문03,서대문04,M6724,9201,7612";   // v268: 도착정보까지 받는 노선은 이 5개로 고정(새 서울 노선은 위치만 — 서울 버스도착 API 한도 보호)
const arrOf = (env) => new Set((env && env.ARR_ROUTES ? String(env.ARR_ROUTES).split(",") : ARR_DEF.split(",")).map((x) => x.trim()).filter(Boolean));   // v239: 기본 = 서울 API로 기록하는 모든 노선(도착정보 채점)
const BASE = "http://ws.bus.go.kr/api/rest";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Content-Type": "application/json; charset=utf-8",
};

const kstNow = () => new Date(Date.now() + 9 * 3600e3);
const kstDay = (d = kstNow()) => d.toISOString().slice(0, 10);

async function call(env, path, params) {
  const q = new URLSearchParams({ serviceKey: env.BUS_KEY, resultType: "json", ...params });
  const r = await fetch(`${BASE}/${path}?${q}`, { headers: { "User-Agent": "yonseimap-bus/1.0" }, signal: AbortSignal.timeout(8000) });   // s485: 서울 API가 멈추면 끊어요
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch (e) { throw new Error(`JSON 아님(${r.status}): ${text.slice(0, 200)}`); }
  const h = j.msgHeader || {};
  if (h.headerCd && h.headerCd !== "0" && h.headerCd !== "4") throw new Error(`API 오류 ${h.headerCd}: ${h.headerMsg}`);
  const list = (j.msgBody && j.msgBody.itemList) || [];
  return Array.isArray(list) ? list : [list];
}

async function routeId(env, name) {
  const R = sRoutesOf(env).find((r) => r.name === name) || { name, no: name, reg: "" };
  const k = `rid:${name}`;
  const c = await env.BUS.get(k);
  if (c) return c;
  if (await env.BUS.get(`ridfail:${name}`)) throw new Error(`노선을 못 찾았어요: ${name} (6시간 뒤 다시 찾아요)`);
  const list = await call(env, "busRouteInfo/getBusRouteList", { strSrch: R.no });
  let same = list.filter((x) => String(x.busRouteNm) === R.no);   // v402: 정확히 같은 이름이 없으면 「110A고려대」처럼 번호 뒤에 한글이 붙은 이름도 받아요
  if (!same.length) same = list.filter((x) => String(x.busRouteNm).startsWith(R.no) && /^[가-힣]/.test(String(x.busRouteNm).slice(R.no.length)));   // v189: 번호가 정확히 같은 노선만 (예전엔 없으면 엉뚱한 첫 번째 노선을 썼어요)
  const T = { 인천: ["7", "6"], 경기: ["8", "6"] }[R.reg] || [];
  const hit = same.find((x) => T.includes(String(x.routeType))) || same[0];
  if (!hit) {   // v190: 못 찾은 노선은 6시간 동안 다시 안 찾아요(노선정보 API 호출 낭비 방지)
    await env.BUS.put(`ridfail:${name}`, "1", { expirationTtl: 6 * 3600 });
    throw new Error(`노선을 못 찾았어요: ${name} (서울시 API 검색 결과: ${list.slice(0, 6).map((x) => x.busRouteNm).join("·") || "없음"})`);
  }
  if (!hit) throw new Error(`노선을 못 찾았어요: ${name}`);
  await env.BUS.put(k, String(hit.busRouteId));
  return String(hit.busRouteId);
}

// v208: 서울 노선 하루 문서(day:YYYY-MM-DD)는 D1(rtcache)에 2분마다 쓰고, KV에는 1시간에 한 번만 복사해요.
//        KV 무료 쓰기 한도(하루 1,000회)를 2분 틱(하루 약 600회)이 거의 다 써서 경고 메일이 왔어요.
async function dayGet(env, day) {
  const d = await db(env);
  if (d) { try { const r = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("day:" + day).first(); if (r) return JSON.parse(r.v); } catch (e) { } }
  return JSON.parse((await env.BUS.get(`day:${day}`)) || "{}");
}
async function dayPut(env, day, doc, now) {
  const d = await db(env), s = JSON.stringify(doc);
  if (d) {
    await d.prepare(`INSERT OR REPLACE INTO rtcache (k, at, v) VALUES (?1, ?2, ?3)`).bind("day:" + day, Date.now(), s).run();
    const m = now.getUTCMinutes(), h = now.getUTCHours();
    if (!(m < 2 || (h === 0 && m < 6))) return;   // KV 복사는 정각 무렵(하루 약 20회) — /days 목록과 예전 방식 읽기용
  }
  await env.BUS.put(`day:${day}`, s);
}

// ---- v385: 📟 외부 API 호출 수 세기 — 서버가 밖으로 부르는 fetch를 전부 세서(서비스별) 하루치를 D1에 더해요 → /quota
//   키: 서울버스:<서비스>(ws.bus.go.kr) · data:<기관>/<서비스>(apis.data.go.kr) · 서울지하철:<기능> · 그밖엔 호스트. 인증키는 키 이름에 절대 안 들어가요
//   QCAP(Cloudflare 변수, JSON) 예: {"서울버스:buspos":10000,"data:6410000/buslocationservice":10000} → 90% 넘으면 LOWPRI 노선부터 그날 쉬어요(지금은 없음)
const QC = new Map(); let QLF = 0;
// s485: 바깥 서비스가 통째로 멈췄을 때(잇달아 8번 답이 없고 그 사이 성공이 없으면) 15초 동안은 묻지 않고 바로 실패로 — 경기버스 도착·비행기를 20초씩 기다리던 것
//   UPS: 서비스별 [성공, 실패, 걸린 시간 합(ms)] — /upstat 에서 봐요
const UPB = new Map(), UPS = new Map();
function upGo(k, go) {
  const b = UPB.get(k) || { n: 0, until: 0 }; UPB.set(k, b);
  if (b.until > Date.now()) return Promise.reject(new Error("쉬는 중(잇단 시간 초과)"));
  const t = Date.now(), rec = (ok) => { const s = UPS.get(k) || [0, 0, 0]; s[ok ? 0 : 1]++; s[2] += Date.now() - t; UPS.set(k, s); };
  return go().then((r) => { rec(r.status < 500); b.n = 0; return r; }, (e) => { rec(false); if (/timeout|abort/i.test(String(e && (e.name + e.message))) && ++b.n >= 8) { b.until = Date.now() + 15e3; b.n = 5; } throw e; });
}
const qKey = (u) => { try { const x = new URL(String(u)), p = x.pathname.split("/").filter(Boolean);
  if (x.hostname === "ws.bus.go.kr") return "서울버스:" + (p[2] || "");
  if (x.hostname === "apis.data.go.kr") return "data:" + p[0] + "/" + (p[1] || "");
  if (/swopenapi\.seoul\.go\.kr/.test(x.hostname)) { const i = p.indexOf("json"); return "서울지하철:" + (i >= 0 ? p[i + 1] || "" : ""); }
  if (/openapi\.seoul\.go\.kr/.test(x.hostname)) { const i = p.findIndex((z) => z === "json" || z === "xml"); return "서울열린데이터:" + (i >= 0 ? p[i + 1] || "" : ""); }
  return x.hostname; } catch (e) { return "?"; } };
{ const _f = globalThis.fetch.bind(globalThis); globalThis.fetch = function (u, o) { try { const k = qKey(typeof u === "string" ? u : u && u.url); if (!/workers\.dev|github|open-meteo/.test(k)) QC.set(k, (QC.get(k) || 0) + 1);
    if (/^(data:|서울버스:)/.test(k)) return upGo(k, () => _f(u, o)); } catch (e) {} return _f(u, o); }; }
async function qFlush(env, force) {
  if (!QC.size || (!force && Date.now() - QLF < 30e3)) return; QLF = Date.now();
  const d = await db(env); if (!d) return; const day = kstDay(), L = [...QC.entries()]; QC.clear();
  try { await d.batch(L.map(([k, n]) => d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=CAST(CAST(v AS INTEGER) + ?4 AS TEXT)`).bind(`q:${day}:${k}`, Date.now(), String(n), n))); } catch (e) { L.forEach(([k, n]) => QC.set(k, (QC.get(k) || 0) + n)); }
}
const ICQ = "data:6280000/busLocationService";   // v476: 인천 버스위치 API — 한도를 모르니 하루 1만으로 보고 90%에서 멈춰요(운영계정 한도가 더 크면 QCAP에 적기)
const qCap = (env) => { const D = { "서울버스:buspos": 10000, [ICQ]: 10000 }; try { return { ...D, ...JSON.parse(env.QCAP || "{}") }; } catch (e) { return D; } };   // v406: 변수가 없어도 서울 위치 API는 하루 1만으로 보고 90%에서 LOWPRI 노선부터 쉬어요
// 오늘 그 서비스가 한도의 90%를 넘었나(한도를 안 적었으면 늘 false)
async function qOver(env, d, k) { const cap = +qCap(env)[k]; if (!cap || !d) return false; const r = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(`q:${kstDay()}:${k}`).first(); return r ? +r.v + (QC.get(k) || 0) >= cap * 0.9 : false; }
const LOWPRI = /^(143|160|273|271|163|150|130|고양M7412|시흥3500|시흥5602|부천88|용인5600|남양주1003|하남9303|김포M6117)$/;   // v406: 새로 넣은 이용객 상위 7개 — 서울 위치 API 한도 90%면 이 노선부터 그날 쉬어요   // 한도가 차면 먼저 쉴 노선(지금은 없음 — 공항·시외는 「보는 김에 기록」으로)
async function quotaApi(req, env, url) {
  await qFlush(env, true); const d = await db(env); if (!d) return NO_DB();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("day") || "") ? url.searchParams.get("day") : kstDay();
  const rows = (await d.prepare(`SELECT k, v FROM rtcache WHERE k >= ?1 AND k < ?2`).bind(`q:${day}:`, `q:${day};`).all()).results || [], cap = qCap(env);
  const list = rows.map((r) => { const k = r.k.slice(day.length + 3); return { k, n: +r.v, cap: cap[k] || null }; }).sort((a, b) => b.n - a.n);
  const now = kstNow(), mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  return J({ ok: true, day, note: "서버가 오늘 밖으로 부른 횟수(서비스별). est = 이 속도면 하루 끝 예상(새벽 1~5시는 기록을 쉬어서 대충). 한도는 공공데이터포털 마이페이지 → 활용신청 현황의 「일일 트래픽」과 비교", list: list.map((x) => ({ ...x, est: day === kstDay() && mins > 300 ? Math.round(x.n / (mins - 300) * 1200) : null })) }, 200, "no-store");
}
// ---- v385: 👀 「보는 김에 기록」 — 누가 노선 화면을 열어서 서버가 어차피 버스 위치를 받아 왔을 때, 그 위치를 버리지 않고 glog에 남겨요
//   호출은 하나도 안 늘어요(이미 받은 것만). 서울(/line)·경기(/gline)·TAGO 전국(/tline) — 시내·마을·광역·좌석·시외 가리지 않고 그 노선을 누가 볼 때만 쌓여 듬성듬성해요
//   route = "관:<se|gg|tg:도시>:<노선ID>" · v = [[정류장 순번, 차량, 위도, 경도, 정차]] · 같은 위치 묶음은 다시 안 써요(45초 저장분 재사용) · 120일 보관
//   초정밀버스(/kbus)는 지역 전체(최대 1만6천 대)라 한 번에 너무 커서 빼요
const OPPH = new Map();
async function oppLog(d, key, bus, nm) {
  try {
    if (!d || !bus || !bus.length) return;
    const v = bus.slice(0, 200).map((b) => [b.ord != null ? +b.ord : null, String(b.veh || b.no || "").slice(-12), b.y ? +(+b.y).toFixed(5) : null, b.x ? +(+b.x).toFixed(5) : null, b.stop ? 1 : 0]);
    const h = JSON.stringify(v); if (OPPH.get(key) === h) return; OPPH.set(key, h); if (OPPH.size > 3000) OPPH.clear();
    const now = kstNow(), t = now.getUTCHours() * 60 + now.getUTCMinutes();
    await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4)`).bind(kstDay(now), "관:" + key, t, h).run();
    if (nm) await d.prepare(`INSERT OR IGNORE INTO rtcache (k, at, v) VALUES (?1, ?2, ?3)`).bind("oppnm:" + key, Date.now(), String(nm).slice(0, 30)).run();
  } catch (e) {}
}
// GET /opp?day=YYYY-MM-DD → 그날 「보는 김에 기록」된 노선과 기록 수
async function oppApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("day") || "") ? url.searchParams.get("day") : kstDay();
  const rows = (await d.prepare(`SELECT route, COUNT(*) AS n, MIN(t) AS t0, MAX(t) AS t1 FROM glog WHERE day=?1 AND (route>='관:' AND route<'관;') GROUP BY route ORDER BY n DESC LIMIT 500`).bind(day).all()).results || [];
  const nm = new Map(); for (const r of rows.slice(0, 200)) { const x = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("oppnm:" + r.route.slice(2)).first(); if (x) nm.set(r.route, x.v); }
  return J({ ok: true, day, routes: rows.length, snaps: rows.reduce((a, r) => a + r.n, 0), list: rows.map((r) => ({ route: r.route, no: nm.get(r.route) || "", n: r.n, from: r.t0, to: r.t1 })) }, 200, "public, max-age=120");
}
async function collect(env) {
  const now = kstNow();
  const h = now.getUTCHours();
  if (h >= 1 && h < 5) return { skipped: "새벽 1~5시는 쉬어요" };
  const day = kstDay(now);
  const key = `day:${day}`;
  const doc = await dayGet(env, day);
  doc.routes = doc.routes || {};
  doc.log = doc.log || {};
  const errors = [], ARR = arrOf(env), d = await db(env);   // v188: 위치 기록은 D1(glog)에 — KV 하루 문서가 커지지 않게
  const skipLow = await qOver(env, d, "서울버스:buspos").catch(() => false);
  for (const SR of sRoutesOf(env)) {
    const name = SR.name;
    if (skipLow && LOWPRI.test(name)) continue;   // v385: 위치 API 한도 90% → 늦게 넣은 노선부터 그날 쉬어요
    try {
      const rid = await routeId(env, name);
      const tmin = now.getUTCHours() * 60 + now.getUTCMinutes();
      if (!ARR.has(name)) {
        doc.routes[name] = { rid, t: now.toISOString().slice(0, 19) + "+09:00", lite: true };
        if (!(await dueNow(d, name, offIv(env, name, SR.iv), tmin))) continue;
        const pos = await call(env, "buspos/getBusPosByRtid", { busRouteId: rid });
        const v = pos.map((p) => { const a = [p.vehId, +p.sectOrd, +p.stopFlag, p.isFullFlag === "1" ? 0 : -1, CG4[p.congetion] || 0, p.busType === "1" ? 1 : 0];   /* v356: 4번째 = 남은 좌석 — 서울은 만차면 0, 아니면 -1(모름) */ if (GPS_LOG.has(name) && +p.gpsY > 30) a.push(+(+p.gpsY).toFixed(5), +(+p.gpsX).toFixed(5)); return posExtAdd(a, p); });   /* v367: 9번째 = 버리던 값 [구간 안 이동 m, 구간 길이 m, 자료 시각(초), 다음 정류장까지 초, 막차 1] */   // v212: 5번째 값 = 차내 혼잡도(1 여유~4 매우혼잡, 0 모름) · v346: 쌍둥이 노선은 7·8번째에 위도·경도
        await markIdle(d, name, v.length);
        if (d) { if (v.length) await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4)`).bind(day, name, tmin, JSON.stringify(v)).run(); }
        else (doc.log[name] = doc.log[name] || []).push([tmin, v]);
        continue;
      }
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
      // v213: 공식 도착정보(첫 번째 차의 남은 초·차량ID)를 정류장별로 기록 → 나중에 실제 통과와 비교해 「공식 예측이 얼마나 늦게/빨리 말하나」를 채점해요
      if (d) {
        const eta = arr.map((x) => etaExtAdd([+x.staOrd, +x.traTime1 || 0, String(x.vehId1 || "")], x)).filter((x) => x[1] > 0 && x[2] && x[2] !== "0");   // v367: 4번째 = 공식 예측 3종 [지수평활, 칼만, 신경망 초] · 5·6번째 = 두 번째 차 [남은 초, 차량ID]
        if (eta.length) await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4)`).bind(day, name + "#eta", tmin, JSON.stringify(eta)).run().catch(() => {});
      }
      // 2) 버스 위치 (버스위치정보조회) → 과거 기록으로 쌓아요: [시각(분), 차량, 구간순번, 정차여부]
      // v469: 도착정보는 2분마다 그대로 받고, 위치만 노선 간격(M6724·9201·7612 = 4분)을 지켜요 — 전엔 이 갈래에 간격 확인이 없어서 늘 2분마다 불렀어요
      if (offIv(env, name, SR.iv) > 2 && !(await dueNow(d, name, offIv(env, name, SR.iv), tmin))) continue;
      const pos = await call(env, "buspos/getBusPosByRtid", { busRouteId: rid });
      const v = pos.map((p) => { const a = [p.vehId, +p.sectOrd, +p.stopFlag, p.isFullFlag === "1" ? 0 : -1, CG4[p.congetion] || 0, p.busType === "1" ? 1 : 0];   /* v356: 4번째 = 남은 좌석 — 서울은 만차면 0, 아니면 -1(모름) */ if (GPS_LOG.has(name) && +p.gpsY > 30) a.push(+(+p.gpsY).toFixed(5), +(+p.gpsX).toFixed(5)); return posExtAdd(a, p); });   /* v367: 9번째 = 버리던 값 [구간 안 이동 m, 구간 길이 m, 자료 시각(초), 다음 정류장까지 초, 막차 1] */   // v212: 5번째 값 = 차내 혼잡도(1 여유~4 매우혼잡, 0 모름) · v346: 쌍둥이 노선은 7·8번째에 위도·경도
      if (d) { if (v.length) await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4)`).bind(day, name, tmin, JSON.stringify(v)).run(); }
      else (doc.log[name] = doc.log[name] || []).push([tmin, v]);
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
      await pfail(d, day, name, now.getUTCHours() * 60 + now.getUTCMinutes());
    }
  }
  doc.errors = errors;
  await dayPut(env, day, doc, now); // v208: D1에 2분마다, KV엔 1시간에 한 번 (매일 GitHub에도 백업돼요)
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
  `CREATE TABLE IF NOT EXISTS st_poi (id TEXT PRIMARY KEY, q TEXT NOT NULL, gk TEXT NOT NULL, nm TEXT NOT NULL, c1 TEXT, c3 TEXT, fl TEXT, ad TEXT, y REAL NOT NULL, x REAL NOT NULL)`,   // v377: 소상공인시장진흥공단 상가(상권)정보 — 화면 표시·검색용(OSM에 넣지 않아요)
  `CREATE INDEX IF NOT EXISTS st_poi_gk ON st_poi(gk)`,
  `CREATE INDEX IF NOT EXISTS st_poi_q ON st_poi(q)`,
  `CREATE TABLE IF NOT EXISTS wx_fc (src TEXT NOT NULL, pt TEXT NOT NULL, issued TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (src, pt, issued))`,   // v374: 날씨 예보 그 자체(발표 시각별)
  `CREATE TABLE IF NOT EXISTS wx_ob (pt TEXT NOT NULL, ymdh TEXT NOT NULL, t REAL, rn REAL, pty INTEGER, PRIMARY KEY (pt, ymdh))`,   // v374: 기상청 초단기실황(채점용 관측)
  `CREATE TABLE IF NOT EXISTS fl_cur (day TEXT NOT NULL, ap TEXT NOT NULL, io TEXT NOT NULL, flt TEXT NOT NULL, sch INTEGER NOT NULL, est INTEGER, rmk TEXT, gate TEXT, al TEXT, other TEXT, first_t INTEGER, upd_t INTEGER, PRIMARY KEY (day, ap, io, flt, sch))`,   // v372: 항공편 오늘 상태(최신)
  `CREATE TABLE IF NOT EXISTS fl_ev (day TEXT NOT NULL, ap TEXT NOT NULL, io TEXT NOT NULL, flt TEXT NOT NULL, sch INTEGER NOT NULL, t INTEGER NOT NULL, est INTEGER, rmk TEXT, gate TEXT)`,   // v372: 바뀔 때만 한 줄 — 예상 시각·상태가 어떻게 변해 왔나
  `CREATE INDEX IF NOT EXISTS fl_ev_k ON fl_ev(day, flt)`,
  `CREATE TABLE IF NOT EXISTS xb_day (day TEXT NOT NULL, kind TEXT NOT NULL, pair TEXT NOT NULL, h TEXT NOT NULL, n INTEGER, PRIMARY KEY (day, kind, pair))`,   // v369: 고속·시외 시간표 — 날짜별로 어떤 시간표였는지(해시)만
  `CREATE TABLE IF NOT EXISTS xb_tt (h TEXT PRIMARY KEY, kind TEXT, pair TEXT, first_day TEXT, v TEXT NOT NULL)`,   // v369: 시간표 내용은 같은 건 한 번만
  `CREATE TABLE IF NOT EXISTS visits (day TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, k))`,   // s511: 👥 접속 수(숫자만)
  `CREATE TABLE IF NOT EXISTS glog (day TEXT NOT NULL, route TEXT NOT NULL, t INTEGER NOT NULL, v TEXT NOT NULL, PRIMARY KEY (day, route, t))`,
  `CREATE TABLE IF NOT EXISTS arc (route TEXT NOT NULL, day TEXT NOT NULL, n INTEGER, b INTEGER NOT NULL DEFAULT 0, tr INTEGER NOT NULL DEFAULT 0, gone INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (route, day))`,   // s494: 📦 하루치 위치 기록을 R2에 보관했는지. n = 보관한 줄 수(NULL이면 아직) · b = 압축 크기 · tr = 실패 횟수 · gone = D1 원본을 지웠나
  `CREATE INDEX IF NOT EXISTS arc_day ON arc(day)`,
  `CREATE INDEX IF NOT EXISTS arc_todo ON arc(tr, day) WHERE n IS NULL`,
  `CREATE TABLE IF NOT EXISTS trn_day (no TEXT NOT NULL, ymd TEXT NOT NULL, dl INTEGER, v TEXT NOT NULL, PRIMARY KEY (no, ymd))`,   // v473: 🚆 전국 기차 하루 운행 기록(코레일 지난 운행정보). dl = 종착역에 계획보다 몇 분 늦었나
  `CREATE INDEX IF NOT EXISTS trn_day_y ON trn_day(ymd)`,
  `CREATE TABLE IF NOT EXISTS trn_stn (stn TEXT NOT NULL, ymd TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (stn, ymd))`,   // v475: 🚉 같은 기록을 역마다 하루 한 줄로 — [[열차, 도착, 출발, 시발역 계획 출발, 시발, 종착], ...]
  `CREATE TABLE IF NOT EXISTS rs_job (sgg TEXT PRIMARY KEY, st TEXT NOT NULL, page INTEGER NOT NULL DEFAULT 0, total INTEGER, tries INTEGER NOT NULL DEFAULT 0, at INTEGER)`,   // v362: 전국 노선-경유정류장 수집 작업표
  `CREATE TABLE IF NOT EXISTS rs_stop (rte_id TEXT NOT NULL, seq INTEGER NOT NULL, rte_no TEXT, rte_nm TEXT, sttn_id TEXT, sttn_nm TEXT, sgg TEXT, emd TEXT, mns TEXT, PRIMARY KEY (rte_id, seq))`,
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
let schemaReady = false, schemaP = null;
async function db(env) {
  if (!env.DB) return null;
  if (!schemaReady) {   // s485: 깨어날 때마다 표 만들기 27줄을 (동시 요청 수만큼) 돌리던 것 → 표 구성이 바뀌었을 때만, 한 번만
    if (!schemaP) schemaP = (async () => {
      const sig = SCHEMA.length + ":" + SCHEMA.join("").split("").reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7);
      try { const r = await env.DB.prepare(`SELECT v FROM rtcache WHERE k='schema'`).first(); if (r && r.v === sig) { schemaReady = true; return; } } catch (e) {}
      await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
      schemaReady = true;
      try { await env.DB.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('schema', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), sig).run(); } catch (e) {}
    })().finally(() => { schemaP = null; });
    await schemaP;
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

// ======================================================================
// v75: 계정(구글 로그인) · 기기 간 동기화 · 실시간 "지금 어때요" 제보 · 지금 캠퍼스(/now)
// ----------------------------------------------------------------------
// 필요설정(Cloudflare → Worker → Settings → Variables and Secrets)
//  - 변수 GOOGLE_CLIENT_ID : 구글 OAuth 클라이언트 ID (공개돼도 되는 값)
//  - Secret SEOUL_KEY      : 서울 열린데이터광장 "일반 인증키" (실시간 인구·따릉이)
//  - Secret SUBWAY_KEY     : 서울 열린데이터광장 "실시간 지하철 인증키" (없으면 SEOUL_KEY로 시도)
//  - Settings → Runtime → Compatibility date 를 2024-09-02 이후로 (서울 API가 8088 포트라서 필요)
// 개인정보: 구글이 주는 고유번호(sub)는 해시로만 저장해요. 이름·이메일·학번은 받지도, 저장하지도 않아요.
// ======================================================================
const AUTH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (uid TEXT PRIMARY KEY, nick TEXT NOT NULL, created INTEGER NOT NULL, seen INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (th TEXT PRIMARY KEY, uid TEXT NOT NULL, at INTEGER NOT NULL, seen INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS sessions_uid ON sessions(uid)`,
  `CREATE TABLE IF NOT EXISTS userdata (uid TEXT PRIMARY KEY, doc TEXT NOT NULL, upd INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS live (id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT NOT NULL, pid TEXT NOT NULL, name TEXT, kind TEXT NOT NULL, lvl INTEGER NOT NULL, at INTEGER NOT NULL, exp INTEGER NOT NULL, uid TEXT, who TEXT, hid INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS live_site ON live(site, exp)`,
  `CREATE INDEX IF NOT EXISTS live_uid ON live(uid, at)`,
  `CREATE TABLE IF NOT EXISTS live_views (rid INTEGER NOT NULL, w TEXT NOT NULL, PRIMARY KEY (rid, w))`,
  `CREATE TABLE IF NOT EXISTS live_oks (rid INTEGER NOT NULL, uid TEXT NOT NULL, PRIMARY KEY (rid, uid))`,
  `CREATE TABLE IF NOT EXISTS rtcache (k TEXT PRIMARY KEY, at INTEGER NOT NULL, v TEXT NOT NULL)`,
];
SCHEMA.push(...AUTH_SCHEMA);

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const b64uDec = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const b64uEnc = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const kstMonthStart = () => { const k = kstNow(); return Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), 1) - 9 * 3600e3; };

// ---- 구글 ID 토큰 확인 (클라이언트 시크릿 필요 없음: 구글 공개키로 서명만 확인) ----
let JWKS = { at: 0, keys: [] };
async function googleKeys(env) {
  if (env.__TEST_JWKS) return env.__TEST_JWKS;
  if (JWKS.keys.length && Date.now() - JWKS.at < 3600e3) return JWKS.keys;
  const r = await fetch("https://www.googleapis.com/oauth2/v3/certs");
  const j = await r.json();
  JWKS = { at: Date.now(), keys: j.keys || [] };
  return JWKS.keys;
}
async function verifyGoogle(env, token, nonce) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("token_format");
  const head = JSON.parse(new TextDecoder().decode(b64uDec(parts[0])));
  const body = JSON.parse(new TextDecoder().decode(b64uDec(parts[1])));
  if (head.alg !== "RS256") throw new Error("alg");
  let keys = await googleKeys(env), jwk = keys.find((k) => k.kid === head.kid);
  if (!jwk && !env.__TEST_JWKS) { JWKS.at = 0; keys = await googleKeys(env); jwk = keys.find((k) => k.kid === head.kid); }
  if (!jwk) throw new Error("kid");
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64uDec(parts[2]), enc.encode(parts[0] + "." + parts[1]));
  if (!ok) throw new Error("signature");
  if (!["accounts.google.com", "https://accounts.google.com"].includes(body.iss)) throw new Error("iss");
  if (!env.GOOGLE_CLIENT_ID || body.aud !== env.GOOGLE_CLIENT_ID) throw new Error("aud");
  const now = Date.now() / 1000;
  if (!(body.exp > now) || (body.iat && body.iat > now + 300)) throw new Error("expired");
  if (nonce && body.nonce !== nonce) throw new Error("nonce");
  if (!body.sub) throw new Error("sub");
  return body.sub;
}

const NICK_A = ["부지런한", "느긋한", "용감한", "다정한", "재빠른", "꼼꼼한", "씩씩한", "조용한", "명랑한", "든든한", "반짝이는", "졸린"];
const NICK_B = ["독수리", "다람쥐", "수달", "펭귄", "고양이", "강아지", "부엉이", "판다", "여우", "토끼", "고래", "너구리"];
const randNick = () => { const r = crypto.getRandomValues(new Uint16Array(3)); return `${NICK_A[r[0] % NICK_A.length]} ${NICK_B[r[1] % NICK_B.length]} ${100 + (r[2] % 900)}`; };
const NICK_RE = /^[A-Za-z0-9가-힣ㄱ-ㅎㅏ-ㅣ _.\-]{2,14}$/;

async function sessionUser(req, env, d) {
  const m = /^Bearer\s+([A-Za-z0-9_\-]{30,80})$/.exec(req.headers.get("Authorization") || "");
  if (!m) return null;
  const th = await sha("s|" + m[1]);
  const row = await d.prepare(`SELECT s.uid, s.seen, u.nick FROM sessions s JOIN users u ON u.uid = s.uid WHERE s.th = ?1`).bind(th).first();
  if (!row) return null;
  const now = Date.now();
  if (now - row.seen > 180 * 86400e3) { await d.prepare(`DELETE FROM sessions WHERE th=?1`).bind(th).run(); return null; }
  if (now - row.seen > 3600e3) await d.batch([d.prepare(`UPDATE sessions SET seen=?1 WHERE th=?2`).bind(now, th), d.prepare(`UPDATE users SET seen=?1 WHERE uid=?2`).bind(now, row.uid)]);
  return { uid: row.uid, nick: row.nick, th };
}

// ---- 동기화: 키마다 {v: 값, t: 마지막 수정 시각} — 더 최근 쪽이 이겨요 ----
const SYNC_KEYS = ["ym_tt", "ym_cal", "ym_favpl", "ym_favrt", "ym_camp", "ym_wspd", "ym_rmode", "ym_lang", "ym_fav_menu"];
function mergeDoc(a, b) {
  const out = {};
  for (const k of SYNC_KEYS) {
    const x = a && a[k], y = b && b[k];
    const okx = x && typeof x.t === "number", oky = y && typeof y.t === "number";
    if (okx && oky) out[k] = y.t > x.t ? y : x; else if (oky) out[k] = y; else if (okx) out[k] = x;
  }
  return out;
}

// ---- 실시간 제보 ----
const LIVE_KIND = { crowd: 1, line: 1, seat: 1 };
const LIVE_TTL = 30 * 60e3;
async function liveStats(d, uid) {
  const all = await d.prepare(`SELECT COUNT(*) n, COALESCE(SUM(seen),0) helped, COALESCE(SUM(ok),0) oks FROM live WHERE uid=?1`).bind(uid).first();
  const mo = await d.prepare(`SELECT COUNT(*) n, COALESCE(SUM(seen),0) helped, COALESCE(SUM(ok),0) oks FROM live WHERE uid=?1 AND at>=?2`).bind(uid, kstMonthStart()).first();
  return { reports: all.n, helped: all.helped, oks: all.oks, month: { reports: mo.n, helped: mo.helped, oks: mo.oks } };
}
async function liveTop(d, n = 10) {
  const r = await d.prepare(
    `SELECT l.uid, u.nick, COUNT(*) reports, COALESCE(SUM(l.seen),0) helped, COALESCE(SUM(l.ok),0) oks
     FROM live l JOIN users u ON u.uid = l.uid WHERE l.at >= ?1 AND l.hid = 0 GROUP BY l.uid
     ORDER BY (COALESCE(SUM(l.seen),0) + 3 * COALESCE(SUM(l.ok),0)) DESC, reports DESC LIMIT ?2`
  ).bind(kstMonthStart(), n).all();
  return (r.results || []).map((x, i) => ({ rank: i + 1, uid: x.uid, nick: x.nick, reports: x.reports, helped: x.helped, oks: x.oks }));
}
function badgesOf(st, rank) {
  const b = [];
  if (rank === 1) b.push(["king", "👑", "이달의 제보왕"]);
  else if (rank === 2 || rank === 3) b.push(["top3", rank === 2 ? "🥈" : "🥉", `이달의 제보 ${rank}위`]);
  if (st.reports >= 1) b.push(["first", "🌱", "첫 제보"]);
  if (st.reports >= 10) b.push(["r10", "📣", "제보 10회"]);
  if (st.reports >= 50) b.push(["r50", "🔥", "제보 50회"]);
  if (st.helped >= 100) b.push(["h100", "🤝", "100명에게 도움"]);
  if (st.helped >= 1000) b.push(["h1000", "🏅", "1000명에게 도움"]);
  if (st.oks >= 10) b.push(["ok10", "👍", "맞아요 10개"]);
  return b.map(([id, ic, name]) => ({ id, ic, name }));
}

async function account(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const p = url.pathname, now = Date.now();
  if (p === "/auth/config") return J({ ok: true, google: env.GOOGLE_CLIENT_ID || "" }, 200, "public, max-age=300");
  if (p === "/auth/google" && req.method === "POST") {
    const w = await who(req, env);
    if (!(await allow(d, w, "auth", 60))) return J({ ok: false, error: "rate_limited" }, 429);
    const b = await readBody(req);
    let sub;
    try { sub = await verifyGoogle(env, b.id_token, b.nonce); } catch (e) { return J({ ok: false, error: "bad_token", why: String(e.message || e) }, 401); }
    const uid = "g_" + (await sha("google|" + sub)).slice(0, 32);
    const ex = await d.prepare(`SELECT nick FROM users WHERE uid=?1`).bind(uid).first();
    const nick = ex ? ex.nick : randNick();
    const tok = b64uEnc(crypto.getRandomValues(new Uint8Array(32)));
    const th = await sha("s|" + tok);
    await d.batch([
      ex ? d.prepare(`UPDATE users SET seen=?1 WHERE uid=?2`).bind(now, uid) : d.prepare(`INSERT INTO users (uid, nick, created, seen) VALUES (?1, ?2, ?3, ?3)`).bind(uid, nick, now),
      d.prepare(`INSERT INTO sessions (th, uid, at, seen) VALUES (?1, ?2, ?3, ?3)`).bind(th, uid, now),
    ]);
    return J({ ok: true, token: tok, nick, isNew: !ex });
  }
  const me = await sessionUser(req, env, d);
  if (p === "/auth/logout" && req.method === "POST") {
    if (me) await d.prepare(`DELETE FROM sessions WHERE th=?1`).bind(me.th).run();
    return J({ ok: true });
  }
  if (!me) return J({ ok: false, error: "login" }, 401);
  if (p === "/me" && req.method === "GET") {
    const st = await liveStats(d, me.uid), top = await liveTop(d, 50);
    const mine = top.find((x) => x.uid === me.uid);
    const u = await d.prepare(`SELECT created FROM users WHERE uid=?1`).bind(me.uid).first();
    return J({ ok: true, nick: me.nick, since: u ? u.created : null, stats: st, rank: mine ? mine.rank : null, badges: badgesOf(st, mine ? mine.rank : null) });
  }
  if (p === "/me" && req.method === "DELETE") {
    await d.batch([
      d.prepare(`DELETE FROM live_views WHERE rid IN (SELECT id FROM live WHERE uid=?1)`).bind(me.uid),
      d.prepare(`DELETE FROM live_oks WHERE rid IN (SELECT id FROM live WHERE uid=?1) OR uid=?1`).bind(me.uid),
      d.prepare(`DELETE FROM live WHERE uid=?1`).bind(me.uid),
      d.prepare(`DELETE FROM userdata WHERE uid=?1`).bind(me.uid),
      d.prepare(`DELETE FROM sessions WHERE uid=?1`).bind(me.uid),
      d.prepare(`DELETE FROM users WHERE uid=?1`).bind(me.uid),
    ]);
    return J({ ok: true, deleted: true });
  }
  if (p === "/me/nick" && req.method === "POST") {
    const b = await readBody(req), nick = clean(b.nick, 14);
    if (!NICK_RE.test(nick)) return J({ ok: false, error: "nick" }, 400);
    await d.prepare(`UPDATE users SET nick=?1 WHERE uid=?2`).bind(nick, me.uid).run();
    return J({ ok: true, nick });
  }
  if (p === "/me/sync") {
    const row = await d.prepare(`SELECT doc, upd FROM userdata WHERE uid=?1`).bind(me.uid).first();
    let cur = {};
    try { cur = row ? JSON.parse(row.doc) : {}; } catch (e) { cur = {}; }
    if (req.method === "GET") return J({ ok: true, doc: cur, upd: row ? row.upd : 0 });
    if (req.method !== "PUT" && req.method !== "POST") return J({ ok: false, error: "method" }, 405);
    const b = await readBody(req);
    const merged = mergeDoc(cur, b && b.doc);
    const s = JSON.stringify(merged);
    if (s.length > 400000) return J({ ok: false, error: "too_big" }, 413);
    await d.prepare(`INSERT INTO userdata (uid, doc, upd) VALUES (?1, ?2, ?3) ON CONFLICT(uid) DO UPDATE SET doc=?2, upd=?3`).bind(me.uid, s, now).run();
    return J({ ok: true, doc: merged, upd: now });
  }
  return J({ ok: false, error: "path" }, 404);
}

async function liveApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const p = url.pathname, now = Date.now();
  const me = await sessionUser(req, env, d);
  if (p === "/live/top") {
    const top = (await liveTop(d, 10)).map(({ uid, ...x }) => ({ ...x, me: !!(me && me.uid === uid) }));
    return J({ ok: true, month: kstNow().toISOString().slice(0, 7), top });
  }
  if (p === "/live/ok" && req.method === "POST") {
    if (!me) return J({ ok: false, error: "login" }, 401);
    const b = await readBody(req), rid = +b.rid;
    const r = await d.prepare(`SELECT id, uid, at, exp FROM live WHERE id=?1 AND exp>?2 AND hid=0`).bind(rid, now).first();
    if (!r) return J({ ok: false, error: "gone" }, 404);
    if (r.uid === me.uid) return J({ ok: false, error: "self" }, 400);
    const ins = await d.prepare(`INSERT OR IGNORE INTO live_oks (rid, uid) VALUES (?1, ?2)`).bind(rid, me.uid).run();
    if (ins.meta && ins.meta.changes) {
      const exp = Math.min(r.at + 60 * 60e3, Math.max(r.exp, now + 15 * 60e3));
      await d.prepare(`UPDATE live SET ok=ok+1, exp=?1 WHERE id=?2`).bind(exp, rid).run();
    }
    const x = await d.prepare(`SELECT ok, exp FROM live WHERE id=?1`).bind(rid).first();
    return J({ ok: true, rid, oks: x.ok, exp: x.exp });
  }
  if (p !== "/live") return J({ ok: false, error: "path" }, 404);
  const site = url.searchParams.get("site") === "songdo" ? "songdo" : "sinchon";
  if (req.method === "GET") {
    const id = clean(url.searchParams.get("id"), 120);
    if (id && !okKey(id)) return J({ ok: false, error: "id" }, 400);
    const q = id
      ? d.prepare(`SELECT l.id, l.pid, l.name, l.kind, l.lvl, l.at, l.exp, l.ok, l.uid, u.nick FROM live l LEFT JOIN users u ON u.uid=l.uid WHERE l.site=?1 AND l.pid=?2 AND l.exp>?3 AND l.hid=0 ORDER BY l.id DESC LIMIT 10`).bind(site, id, now)
      : d.prepare(`SELECT l.id, l.pid, l.name, l.kind, l.lvl, l.at, l.exp, l.ok, l.uid, u.nick FROM live l LEFT JOIN users u ON u.uid=l.uid WHERE l.site=?1 AND l.exp>?2 AND l.hid=0 ORDER BY l.id DESC LIMIT 80`).bind(site, now);
    const rows = (await q.all()).results || [];
    // "도움됐어요" 집계: 이 제보를 본 사람(로그인 계정 또는 익명 해시) 수. 자기 제보는 안 셈
    const viewer = me ? "u:" + me.uid : "w:" + (await who(req, env));
    const seenNow = rows.filter((x) => !(me && x.uid === me.uid)).map((x) => x.id);
    if (seenNow.length && url.searchParams.get("count") !== "0") {
      await d.batch([
        ...seenNow.map((rid) => d.prepare(`INSERT OR IGNORE INTO live_views (rid, w) VALUES (?1, ?2)`).bind(rid, viewer)),
        d.prepare(`UPDATE live SET seen=(SELECT COUNT(*) FROM live_views v WHERE v.rid=live.id) WHERE id IN (${seenNow.map((_, i) => "?" + (i + 1)).join(",")})`).bind(...seenNow),
      ]);
    }
    let oked = new Set();
    if (me && rows.length) {
      const r = await d.prepare(`SELECT rid FROM live_oks WHERE uid=?1 AND rid IN (${rows.map((_, i) => "?" + (i + 2)).join(",")})`).bind(me.uid, ...rows.map((x) => x.id)).all();
      oked = new Set((r.results || []).map((x) => x.rid));
    }
    const items = rows.map((x) => ({ id: x.id, pid: x.pid, n: x.name || "", kind: x.kind, lvl: x.lvl, at: x.at, exp: x.exp, oks: x.ok, by: x.nick || "", mine: !!(me && me.uid === x.uid), oked: oked.has(x.id) }));
    return J({ ok: true, site, now, items });
  }
  if (req.method !== "POST") return J({ ok: false, error: "method" }, 405);
  if (!me) return J({ ok: false, error: "login" }, 401);
  const b = await readBody(req);
  const pid = clean(b.id, 120), kind = String(b.kind || ""), lvl = +b.lvl;
  if (!okKey(pid) || !LIVE_KIND[kind] || ![1, 2, 3].includes(lvl)) return J({ ok: false, error: "id_or_kind" }, 400);
  if (!(await allow(d, me.uid, "live", 40))) return J({ ok: false, error: "rate_limited" }, 429);
  const w = await who(req, env);
  // 같은 사람이 같은 곳을 10분 안에 다시 누르면 새로 쌓지 않고 고쳐요(도배 방지)
  const prev = await d.prepare(`SELECT id FROM live WHERE uid=?1 AND site=?2 AND pid=?3 AND at>?4 ORDER BY id DESC LIMIT 1`).bind(me.uid, site, pid, now - 10 * 60e3).first();
  let rid;
  if (prev) {
    await d.prepare(`UPDATE live SET kind=?1, lvl=?2, at=?3, exp=?4 WHERE id=?5`).bind(kind, lvl, now, now + LIVE_TTL, prev.id).run();
    rid = prev.id;
  } else {
    const r = await d.prepare(`INSERT INTO live (site, pid, name, kind, lvl, at, exp, uid, who) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) RETURNING id`)
      .bind(site, pid, clean(b.name, 40), kind, lvl, now, now + LIVE_TTL, me.uid, w).first();
    rid = r.id;
  }
  return J({ ok: true, id: rid, exp: now + LIVE_TTL, updated: !!prev });
}

// ---- 지금 캠퍼스: 서울시 실시간 인구·지하철·따릉이 (D1에 잠깐 저장해서 API 호출을 아껴요) ----
const NOW_CFG = {
  areas: ["신촌·이대역"],
  stations: ["신촌", "홍대입구"],
  bike: { s: 37.551, w: 126.925, n: 37.572, e: 126.952, c: [37.5645, 126.9385] },
};
const SUB_LINE = { "1001": "1호선", "1002": "2호선", "1003": "3호선", "1004": "4호선", "1005": "5호선", "1006": "6호선", "1007": "7호선", "1008": "8호선", "1009": "9호선", "1063": "경의중앙선", "1065": "공항철도", "1067": "경춘선", "1075": "수인분당선", "1077": "신분당선", "1092": "우이신설선", "1093": "서해선", "1081": "경강선", "1032": "GTX-A", "1094": "신림선" };
// s485: 저장소(D1)가 밀려 읽기·쓰기가 실패해도, 바깥에서 받은 답은 그대로 돌려줘요(예전엔 받은 답까지 버리고 502를 줬어요)
async function rtPut(d, k, now, v) {
  try { let t; await Promise.race([d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, now, JSON.stringify(v)).run().catch(() => {}), new Promise((q) => { t = setTimeout(q, 2500); })]); clearTimeout(t); } catch (e) {}
}
async function rtCached(d, k, ttl, fn) {
  let row = null; try { row = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(k).first(); } catch (e) {}
  const now = Date.now();
  if (row && now - row.at < ttl) return { ...JSON.parse(row.v), age: Math.round((now - row.at) / 1000) };
  try {
    const v = await fn();
    await rtPut(d, k, now, v);
    return { ...v, age: 0 };
  } catch (e) {
    if (row) return { ...JSON.parse(row.v), age: Math.round((now - row.at) / 1000), stale: true, err: String(e.message || e).slice(0, 120) };
    return { err: String(e.message || e).slice(0, 120) };
  }
}
async function getJson(u, ms) {   // s483: 답이 없으면 끊어요(예전엔 시간제한이 없어서 하나만 멈춰도 묶어서 부른 조회가 다 멈췄어요)
  const r = await fetch(u, { headers: { "User-Agent": "durumap-now/1.0" }, signal: AbortSignal.timeout(ms || 20000) });
  const t = await r.text();
  try { return JSON.parse(t); } catch (e) { throw new Error(`JSON 아님(${r.status}): ${t.slice(0, 80)}`); }
}
function findRows(j, field) {
  const st = [j];
  while (st.length) {
    const x = st.pop();
    if (Array.isArray(x)) { if (x.length && x[0] && typeof x[0] === "object" && field in x[0]) return x; x.forEach((y) => st.push(y)); }
    else if (x && typeof x === "object") Object.values(x).forEach((y) => st.push(y));
  }
  return null;
}
const SEOUL_BASE = (env) => env.SEOUL_BASE || "http://openapi.seoul.go.kr:8088";
async function nowPpltn(env) {
  if (!env.SEOUL_KEY) throw new Error("no_key");
  const out = [];
  for (const a of NOW_CFG.areas) {
    const j = await getJson(`${SEOUL_BASE(env)}/${env.SEOUL_KEY}/json/citydata_ppltn/1/5/${encodeURIComponent(a)}`);
    const rows = findRows(j, "AREA_CONGEST_LVL");
    if (!rows) throw new Error("ppltn_empty " + JSON.stringify(j).slice(0, 80));
    const x = rows[0];
    out.push({
      area: x.AREA_NM || a, lvl: x.AREA_CONGEST_LVL, msg: x.AREA_CONGEST_MSG || "",
      min: +x.AREA_PPLTN_MIN || null, max: +x.AREA_PPLTN_MAX || null, t: x.PPLTN_TIME || "",
      fcst: (Array.isArray(x.FCST_PPLTN) ? x.FCST_PPLTN : []).slice(0, 12).map((f) => ({ t: f.FCST_TIME, lvl: f.FCST_CONGEST_LVL, min: +f.FCST_PPLTN_MIN || null, max: +f.FCST_PPLTN_MAX || null })),
    });
  }
  return { areas: out };
}
// v452: 서울시 도착 정보는 「만든 시각(recptnDt)」 기준 남은 초예요. 받을 때 이미 지난 만큼 빼요(예전엔 안 빼서 실제보다 늦게 나왔어요). 5분 넘게 차이 나면 시계가 안 맞는 것으로 보고 안 빼요
const subLag = (t) => { const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(t || "")); if (!m) return 0; const d = Math.round((Date.now() + 9 * 3600e3 - Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])) / 1000); return d > 0 && d <= 300 ? d : 0; };
// s514: 서울시 실시간 지하철은 하루 1,000번까지예요. 한도를 넘으면 오류가 { status, code, message }로 바깥쪽에 와서(errorMessage 안이 아님) 예전엔 「열차 없음」으로 잘못 읽었어요
//   한도 초과가 오면 15분 쉬었다가 한 번만 다시 물어봐요(모든 화면·기록이 같이). 상태는 rtcache "swq"
let SWQ = { at: 0, until: 0, msg: "" };
const swStale = (r, max) => !!(r && r.err && (r.age == null || r.age > max));   // 못 받아서 옛 답을 돌려줄 때, 너무 오래됐으면 열차를 숨겨요
async function swRest(env) {
  if (Date.now() < SWQ.until) return SWQ.msg;
  if (Date.now() - SWQ.at < 30e3) return "";
  SWQ.at = Date.now();
  try { const d = await db(env), r = d && await d.prepare(`SELECT v FROM rtcache WHERE k='swq'`).first(), o = r && JSON.parse(r.v); if (o && o.until > Date.now()) { SWQ.until = o.until; SWQ.msg = o.msg; return o.msg; } } catch (e) {}
  return "";
}
async function swJson(env, path) {
  const key = env.SUBWAY_KEY || env.SEOUL_KEY; if (!key) throw new Error("no_key");
  const rest = await swRest(env); if (rest) throw new Error(rest);
  const j = await getJson(`http://swopenapi.seoul.go.kr/api/subway/${key}/json/${path}`, 9000);
  const m = (j && j.errorMessage) || j || {}, code = String(m.code || ""), msg = String(m.message || "");
  if (!code || code === "INFO-000" || code === "INFO-200") return j;   // INFO-200 = 해당하는 자료 없음(정말 열차가 없는 때)
  const full = code === "ERROR-337" || /하루|일일|트래픽/.test(msg), e = (full ? "quota " : "") + code + " " + msg.slice(0, 80);
  if (full) { SWQ = { at: Date.now(), until: Date.now() + 15 * 60e3, msg: e }; try { const d = await db(env); if (d) await rtPut(d, "swq", Date.now(), { until: SWQ.until, msg: e }); } catch (x) {} }
  throw new Error(e);
}
async function nowSubway(env, st) {
  const key = env.SUBWAY_KEY || env.SEOUL_KEY;
  if (!key) throw new Error("no_key");
  const j = await swJson(env, `realtimeStationArrival/0/40/${encodeURIComponent(st)}`);
  const rows = findRows(j, "subwayId") || [];
  return {
    st,
    trains: rows.filter((x) => !x.statnNm || x.statnNm === st).map((x) => ({
      lag: subLag(x.recptnDt),
      line: SUB_LINE[x.subwayId] || x.subwayId, dir: x.updnLine || "", to: x.trainLineNm || "", msg: x.arvlMsg2 || "", pos: x.arvlMsg3 || "",
      sec: +x.barvlDt > 0 ? Math.max(1, +x.barvlDt - subLag(x.recptnDt)) : 0, t: x.recptnDt || "", last: x.lstcarAt === "1", kind: x.btrainSttus || "", no: String(x.btrainNo || ""),
    })),
  };
}

// ---- M6724 (송도 국제캠 ↔ 신촌, 인천 광역급행버스) : 국토교통부 TAGO API (공공데이터포털 키 = BUS_KEY) ----
// 공공데이터포털에서 "국토교통부_(TAGO)_버스노선정보", "국토교통부_(TAGO)_버스위치정보" 두 개를 활용신청해야 해요(자동승인).
// 하루 호출 한도(개발계정 보통 1,000회)를 넘지 않게 노선·정류장은 하루 1번, 버스 위치는 90초에 1번만 받아요.
const TAGO = "https://apis.data.go.kr/1613000";
const MBUS = { no: "M6724", city: 23 };
// v182: TAGO(1613000) 주소 바뀜 대응 — 예전 「XxxService/getYyy」가 폐기(GW 12)·없음(404)이면 새 GW 규칙 「Xxx/GetYyy」로 한 번 더 불러요
const tagoNewPath = (p) => { const [a, b] = String(p).split("/"); return `${a.replace(/Service$/, "")}/${(b || "").charAt(0).toUpperCase()}${(b || "").slice(1)}`; };
// s484: 같은 도시·같은 조회가 90초 안에 세 번 멈추면 60초 동안은 묻지 않고 바로 실패로(강남→서울대가 같은 502를 8초씩 두 번 기다리던 것)
const TBRK = new Map();
// s510: 정류장 찾기(좌표)는 도시 번호가 없어서 한 곳이 세 번 늦으면 전국이 1분 동안 멈췄어요 → 약 10km 칸마다 따로 쉬게
async function tagoGet(env, path, q) {
  const g9 = (k) => (q.get ? q.get(k) || "" : ""), bk = path + "|" + (g9("cityCode") || (g9("gpsLati") ? (+g9("gpsLati")).toFixed(1) + "," + (+g9("gpsLong")).toFixed(1) : "")), b0 = TBRK.get(bk); if (b0 && b0.until > Date.now()) throw new Error("쉬는 중(잇단 시간 초과)");
  try { const v = await tagoGet0(env, path, q); TBRK.delete(bk); return v; }
  catch (e) { if (/timeout|abort/i.test(String(e && (e.name + e.message)))) { const n = Date.now(), b = TBRK.get(bk) || { t: [], until: 0 }; b.t = b.t.filter((x) => n - x < 90e3); b.t.push(n); if (b.t.length >= 3) { b.until = n + 60e3; b.t = []; } TBRK.set(bk, b); } throw e; }
}
async function tagoGet0(env, path, q) {
  const one = async (pp) => { const r = await fetch(`${TAGO}/${pp}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${q}`, { headers: { "User-Agent": "durumap-now/1.0" }, signal: AbortSignal.timeout(6000) }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {} return { r, t, j }; };   // v389: 8초 넘게 응답 없으면 끊어요
  let x = await one(path);
  const dead = (x) => x.r.status === 404 || (x.j && x.j.OpenAPI_ServiceResponse && String((x.j.OpenAPI_ServiceResponse.cmmMsgHeader || {}).returnReasonCode) === "12");
  if (dead(x)) { const np = tagoNewPath(path); if (np !== path) { const y = await one(np); if (!dead(y)) x = y; } }
  if (!x.j) throw new Error(`JSON 아님(${x.r.status}): ${x.t.slice(0, 80)}`);
  const g = x.j.OpenAPI_ServiceResponse && x.j.OpenAPI_ServiceResponse.cmmMsgHeader;
  if (g) throw new Error(`GW ${g.returnReasonCode || ""} ${g.errMsg || ""} ${g.returnAuthMsg || ""}`.trim());
  return x.j;
}

async function tago(env, path, params) {
  if (!env.BUS_KEY) throw new Error("no_key");
  const q = new URLSearchParams({ cityCode: String(MBUS.city), _type: "json", numOfRows: "300", pageNo: "1", ...params });
  const j = await tagoGet(env, path, q);
  const h = j && j.response && j.response.header;
  if (h && h.resultCode && h.resultCode !== "00") throw new Error(`TAGO ${h.resultCode} ${h.resultMsg || ""}`);
  const g = j && j.OpenAPI_ServiceResponse && j.OpenAPI_ServiceResponse.cmmMsgHeader;   // v178: 포털 게이트웨이 오류(서비스 폐기·미신청 등)를 빈 목록으로 숨기지 않아요
  if (g) throw new Error(`GW ${g.returnReasonCode || ""} ${g.errMsg || ""} ${g.returnAuthMsg || ""}`.trim());
  const it = j && j.response && j.response.body && j.response.body.items && j.response.body.items.item;
  return Array.isArray(it) ? it : it ? [it] : [];
}
async function mbusRoute(env) {
  const list = await tago(env, "BusRouteInfoInqireService/getRouteNoList", { routeNo: MBUS.no });
  const r = list.find((x) => String(x.routeno).toUpperCase() === MBUS.no) || list[0];
  if (!r) throw new Error("route_not_found");
  const st = (await tago(env, "BusRouteInfoInqireService/getRouteAcctoThrghSttnList", { routeId: r.routeid }))
    .map((x) => ({ id: String(x.nodeid), n: String(x.nodenm || ""), ord: +x.nodeord, la: +x.gpslati, lo: +x.gpslong, ud: x.updowncd }))
    .sort((a, b) => a.ord - b.ord);
  if (!st.length) throw new Error("stops_empty");
  return { id: r.routeid, no: r.routeno, a: r.startnodenm || st[0].n, b: r.endnodenm || st[st.length - 1].n, st };
}
async function nowMbus(env, d) {
  const R = await rtCached(d, "mbus_route", 24 * 3600e3, () => mbusRoute(env));
  if (!R.st) throw new Error(R.err || "route");
  const pos = await rtCached(d, "mbus_pos", 90e3, async () => ({
    bus: (await tago(env, "BusLcInfoInqireService/getRouteAcctoBusLcList", { routeId: R.id }))
      .map((x) => ({ ord: +x.nodeord, n: String(x.nodenm || ""), la: +x.gpslati, lo: +x.gpslong })),
  }));
  const N = R.st.length;
  // 노선에서 "연세"가 들어간 정류장(신촌 쪽: 위도 37.5 이상, 송도 쪽: 그 아래)마다 다가오는 버스를 세요
  const keys = R.st.filter((x) => /연세/.test(x.n) && x.ord < R.st[N - 1].ord).map((k) => {
    const nx = R.st.find((x) => x.ord === k.ord + 1);
    const buses = (pos.bus || []).map((b) => ({ away: k.ord - b.ord, at: b.n, ord: b.ord })).filter((b) => b.away >= 0 && b.away <= Math.max(25, N / 2)).sort((a, b) => a.away - b.away).slice(0, 3);
    return { n: k.n, ord: k.ord, first: k.ord === R.st[0].ord, side: k.la >= 37.5 ? "신촌" : "송도", next: nx ? nx.n : "", buses };
  });
  // v328: 앱이 두루맵 기록(구간 소요·예상시간표)으로 「몇 분 뒤」를 계산하도록 정류장 목록(순번·이름·좌표)과 모든 차 위치(순번)도 같이
  const stn = R.st.map((x) => [x.ord, x.n, Math.round(x.la * 1e5) / 1e5, Math.round(x.lo * 1e5) / 1e5]);
  return { no: R.no, a: R.a, b: R.b, running: (pos.bus || []).length, keys, posAge: pos.age, posErr: pos.err || null, stn, bus: (pos.bus || []).map((b) => b.ord).filter((o) => o > 0) };
}


// ---- v85: 역 편의시설 (서울교통공사 · 1~8호선) — 공공데이터포털 키(BUS_KEY). 역을 열 때만, 역마다 7일 저장 ----
const FAC_OPS = [
  ["wksn/getWksnElvtr", "elev"], ["wksn/getWksnRstrm", "dtoilet"], ["wksn/getWksnWhcllift", "lift"], ["wksn/getWksnWhclCharge", "wcharge"],
  ["facility/getFcRstrm", "toilet"], ["facility/getFcNrsrm", "nurse"], ["facility/getFcAtm", "atm"], ["facility/getFcAtdspnr", "kiosk"],
  ["facility/getFcLsatc", "lost"], ["facility/getFcCstct", "desk"], ["facility/getFcLckr", "locker"], ["facility/getFcEsctr", "esc"],
];
function anyRows(j) {
  const st = [j];
  while (st.length) {
    const x = st.pop();
    if (Array.isArray(x)) { if (x.length && x[0] && typeof x[0] === "object" && "stnNm" in x[0]) return x; x.forEach((y) => st.push(y)); }
    else if (x && typeof x === "object") { if ("stnNm" in x) return [x]; Object.values(x).forEach((y) => st.push(y)); }
  }
  return [];
}
async function stationFac(env, st) {
  if (!env.BUS_KEY) throw new Error("no_key");
  const want = st.replace(/역$/, "");
  const res = await Promise.allSettled(FAC_OPS.map(async ([op, k]) => {
    const q = new URLSearchParams({ dataType: "JSON", pageNo: "1", numOfRows: "200", stnNm: want });
    const j = await getJson(`https://apis.data.go.kr/B553766/${op}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${q}`);
    return anyRows(j).filter((r) => String(r.stnNm || "").replace(/\(.*\)$/, "").replace(/역$/, "") === want)
      .map((r) => { const o = { k }; for (const [a, b] of Object.entries(r)) if (b != null && b !== "" && String(b).length <= 120) o[a] = String(b); return o; });
  }));
  const items = res.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  const fails = res.filter((r) => r.status === "rejected").length;
  if (!items.length && fails === FAC_OPS.length) throw new Error(String((res[0].reason && res[0].reason.message) || "fac"));
  return { items, fails };
}
async function facApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const st = clean(url.searchParams.get("st"), 20);
  if (!st) return J({ ok: false, error: "st" }, 400);
  const r = await rtCached(d, "fac:" + st, 7 * 86400e3, () => stationFac(env, st));
  return J({ ok: !r.err, st, items: r.items || [], err: r.err || null }, 200, "public, max-age=3600");
}

// 응답 어디에 있든 field가 들어 있는 행들을 찾아요(1건이면 객체로 오는 경우까지)
function rowsOf(j, field) {
  const st = [j];
  while (st.length) {
    const x = st.pop();
    if (Array.isArray(x)) { if (x.length && x[0] && typeof x[0] === "object" && field in x[0]) return x; x.forEach((y) => st.push(y)); }
    else if (x && typeof x === "object") { if (field in x) return [x]; Object.values(x).forEach((y) => st.push(y)); }
  }
  return [];
}

// ---- v86: 경기도 버스 (공공데이터포털 경기도_정류소/버스도착/버스노선/버스위치 · BUS_KEY) ----
const GG = "https://apis.data.go.kr/6410000";
async function gg(env, path, params, ms) {
  if (!env.BUS_KEY) throw new Error("no_key");
  const q = new URLSearchParams({ format: "json", ...params });
  const j = await getJson(`${GG}/${path}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${q}`, ms || 9000);   // s485: 20초 → 9초
  const h = j && j.response && j.response.msgHeader;
  if (h && h.resultCode != null && !["0", "00", "4", "04"].includes(String(h.resultCode))) throw new Error(`GG ${h.resultCode} ${h.resultMessage || ""}`);
  return j;
}
const ggMin = (v) => (v === "" || v == null || isNaN(+v) ? null : +v);
// 정류장 화면: 위치(+서울 ARS 번호)로 경기도 정류장을 찾아 경기 버스 도착정보를 붙여요
// s485: 새로 못 받아서 3분 넘게 지난 도착 시각은 비워요(노선 목록은 그대로 — 이미 지나간 버스를 「곧 와요」로 보여주지 않게)
const oldArr = (v, L) => { L = L || v.items || []; return v.stale && v.age > 180 ? L.map((x) => ({ ...x, a: [] })) : L; };
async function ggStopApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const lat = +url.searchParams.get("lat"), lon = +url.searchParams.get("lon"), ars = (url.searchParams.get("ars") || "").replace(/\D/g, ""), nm = clean(url.searchParams.get("name"), 60);
  let sid = (url.searchParams.get("sid") || "").replace(/\D/g, "");
  if (!sid) {
    if (!(lat > 36.8 && lat < 38.4 && lon > 126 && lon < 127.9)) return J({ ok: false, error: "pos" }, 400);
    // v155: 서울 정류장 번호(ars)가 있으면 경기도 정류장도 "같은 번호"일 때만 붙여요. 예전엔 번호가 안 맞으면 "이름이 같은 가장 가까운 정류장"을 붙여서
    // 연대앞.세브란스병원(13821)에 길 건너 연세대앞(13013)의 경기버스(171·700·1000·1200…)가 섞였어요. 번호 없는 경기 정류장만 이름+25m 안으로 허용.
    const f = await rtCached(d, `ggpos2:${lat.toFixed(4)},${lon.toFixed(4)}:${ars}`, 30 * 86400e3, async () => {
      const rows = rowsOf(await gg(env, "busstationservice/v2/getBusStationAroundListv2", { x: lon.toFixed(6), y: lat.toFixed(6) }), "stationId");
      const c = rows.map((x) => ({ id: String(x.stationId), n: String(x.stationName || ""), m: String(x.mobileNo || "").replace(/\D/g, ""), dist: Math.round(+x.distance || Math.hypot((+x.y - lat) * 111000, (+x.x - lon) * 88000)) }));
      const nn = nNm(nm);
      const loose = c.find((x) => ars && x.m && +x.m === +ars) || c.filter((x) => nn && nNm(x.n) === nn).sort((a, b) => a.dist - b.dist)[0] || c.filter((x) => x.dist <= 25).sort((a, b) => a.dist - b.dist)[0] || null;
      let p = null, how = "";
      if (ars) { p = c.find((x) => x.m && +x.m === +ars) || null; how = p ? "ars" : "";
        if (!p) { p = c.filter((x) => !x.m && nn && nNm(x.n) === nn && x.dist <= 25).sort((a, b) => a.dist - b.dist)[0] || null; how = p ? "name25" : ""; } }
      else { p = loose; how = p ? "loose" : ""; }
      return { pick: p, how, loose };
    });
    if (f.err) return J({ ok: false, error: "lookup", why: f.err }, 502);
    if (!f.pick) return J({ ok: true, none: true, items: [], loose: f.loose || null }, 200, "public, max-age=600");
    var GP = { pick: f.pick, how: f.how, loose: f.loose || null };
    sid = f.pick.id;
  }
  const v = await rtCached(d, "ggarr:" + sid, 30e3, async () => ({
    items: rowsOf(await gg(env, "busarrivalservice/v2/getBusArrivalListv2", { stationId: sid }, 3500), "routeId").map((x) => ({
      rid: String(x.routeId), no: String(x.routeName || x.routeId), type: GG_RTYPE[String(x.routeTypeCd || "")] || "경기", dir: String(x.routeDestName || ""), ord: +x.staOrder || null,
      a: [1, 2].map((i) => { const m = ggMin(x["predictTime" + i]), n = ggMin(x["locationNo" + i]); if (m == null && n == null) return null;
        const seat = ggMin(x["remainSeatCnt" + i]), ps = ggMin(x["predictTimeSec" + i]);   // 서버 v234: 경기 API가 초 단위(predictTimeSec)를 주면 그걸로 — 화면 1초 카운트다운이 정확해져요
        return { msg: m == null ? "" : m <= 1 ? "곧 도착" : `${m}분 후`, sec: ps != null && ps >= 0 ? ps : m == null ? null : m * 60, n, plate: String(x["plateNo" + i] || "").slice(-4), low: String(x["lowPlate" + i]) === "1", cg: GGCG[+ggMin(x["crowded" + i])] || "", seat: ggSeat(seat, +ggMin(x["crowded" + i]), GG_RTYPE[String(x.routeTypeCd || "")] || "") }; }).filter(Boolean),
    })),
  }));
  if (v.err && !v.items) return J({ ok: false, error: "arr", why: v.err }, 502);
  return J({ ok: true, sid, items: oldArr(v), age: v.age || 0, ...(typeof GP !== "undefined" && GP ? GP : {}) }, 200, "public, max-age=15");
}

// ===== v158: 🚇 레일포털(KRIC) 열차별 운행시각표 — 수도권 전철을 열차번호(trnNo)로 이어 실제 도착 시각·환승 열차를 맞춰요 =====
// 키: Cloudflare Secret KRIC_KEY. 코드표(운영기관·선·역)는 도시철도 전체노선정보(subwayRouteInfo)로 받아 7일 저장
const KRIC = "https://openapi.kric.go.kr/openapi/trainUseInfo";
const krRows = (o, key) => { const out = []; const walk = (v) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === "object") { if (key in v) out.push(v); else Object.values(v).forEach(walk); } }; walk(o); return out; };
async function kric(env, op, params) {
  if (!env.KRIC_KEY) throw new Error("no_key");
  const q = new URLSearchParams({ format: "json", ...params });
  const r = await fetch(`${KRIC}/${op}?serviceKey=${encodeURIComponent(env.KRIC_KEY)}&${q}`, { headers: { "User-Agent": "durumap-now/1.0" } });
  const t = await r.text();
  try { return JSON.parse(t); } catch (e) { throw new Error("KRIC " + r.status + " " + t.slice(0, 80)); }
}
const KR_LN = ["", "1", "2", "3", "4", "5", "6", "7", "8", "9", "A1", "B1", "D1", "E1", "G1", "I1", "I2", "K1", "K2", "K3", "K4", "K5", "KK", "S1", "SU", "SH", "U1", "UI", "WS", "GJ", "KG", "GA"];
async function krRoutes(env, d) {
  return rtCached(d, "krroute:02", 7 * 86400e3, async () => {   // v169: 02 — 첫 호출이 일부 노선만 줘도 모든 선코드를 다 불러요
    const seen = new Set(), rows = [];
    for (let i = 0; i < KR_LN.length; i += 6) {
      const res = await Promise.all(KR_LN.slice(i, i + 6).map((ln) => kric(env, "subwayRouteInfo", ln ? { mreaWideCd: "01", lnCd: ln } : { mreaWideCd: "01" }).catch(() => null)));
      res.forEach((j) => krRows(j, "stinCd").forEach((x) => { const k = `${x.railOprIsttCd}|${x.lnCd}|${x.stinCd}`; if (seen.has(k)) return; seen.add(k);
        rows.push({ o: String(x.railOprIsttCd || ""), l: String(x.lnCd || ""), s: String(x.stinCd || ""), n: String(x.stinNm || ""), r: String(x.routNm || ""), q: +x.stinConsOrdr || 0 }); }));
    }
    if (!rows.length) throw new Error("no_rows");
    return { rows };
  });
}
// v205: 수도권 밖 노선(대경선 등)도 — 권역(mreaWideCd 02~07)별로 한 번 묻고, 나온 선코드마다 다시 물어 7일 저장.
//  수도권 목록에서 역을 못 찾았을 때만(따로 저장) 불러요. 레일포털 요청 수를 아끼려고 수도권 목록과 나눠 둬요
async function krRoutesR(env, d) {
  return rtCached(d, "krrouteR:01", 7 * 86400e3, async () => {
    const seen = new Set(), rows = [], lns = new Set();
    const take = (j) => krRows(j, "stinCd").forEach((x) => { const k = `${x.railOprIsttCd}|${x.lnCd}|${x.stinCd}`; if (seen.has(k)) return; seen.add(k); lns.add(`${x.mreaWideCd || ""}|${x.lnCd}`);
      rows.push({ o: String(x.railOprIsttCd || ""), l: String(x.lnCd || ""), s: String(x.stinCd || ""), n: String(x.stinNm || ""), r: String(x.routNm || ""), q: +x.stinConsOrdr || 0 }); });
    const areas = ["02", "03", "04", "05", "06", "07"];
    (await Promise.all(areas.map((a) => kric(env, "subwayRouteInfo", { mreaWideCd: a }).catch(() => null)))).forEach(take);
    const more = [...lns].map((x) => x.split("|")).filter(([a, l]) => a && l).slice(0, 30);
    for (let i = 0; i < more.length; i += 6) (await Promise.all(more.slice(i, i + 6).map(([a, l]) => kric(env, "subwayRouteInfo", { mreaWideCd: a, lnCd: l }).catch(() => null)))).forEach(take);
    if (!rows.length) throw new Error("no_rows_r");
    return { rows };
  });
}
// 우리 노선 이름(OSM) → KRIC 노선명에서 찾을 낱말
function krLineKey(ln) {
  const s = String(ln || "");
  const m = /([1-9])\s*호선/.exec(s);
  if (m && !/인천|부산|대구|대전|광주/.test(s)) return { re: new RegExp(`(^|[^0-9])${m[1]}\\s*호선`), not: /인천|부산|대구|대전|광주/ };
  if (/인천.*1\s*호선/.test(s)) return { re: /인천.*1\s*호선|인천\s*1/ };
  if (/인천.*2\s*호선/.test(s)) return { re: /인천.*2\s*호선|인천\s*2/ };
  const K = [["대경|대구권", /대경|대구권/], ["신분당", /신분당/], ["수인|분당", /수인|분당/], ["경의|중앙", /경의|중앙/], ["경춘", /경춘/], ["경강", /경강/], ["서해", /서해/], ["공항", /공항/], ["우이", /우이/], ["신림", /신림/], ["김포", /김포/], ["에버|용인", /에버|용인/], ["의정부", /의정부/], ["GTX|광역급행", /GTX|광역급행/], ["9호선", /9\s*호선/]];
  for (const [k, re] of K) if (new RegExp(k).test(s)) return { re };
  return null;
}
const krTm = (v) => { const t = String(v || "").replace(/\D/g, ""); if (t.length < 4) return null; const h = +t.slice(0, 2), m = +t.slice(2, 4), sec = t.length >= 6 ? +t.slice(4, 6) : 0; return h * 60 + m + sec / 60; };
// v170: 🚪 레일포털 역 정보(단계별로 열어요) — 1단계: 빠른 하차·환승 칸(역사별 인접 계단·승강기 차량번호). 역마다 처음 한 번 받고 30일 저장(레일포털 요청: 하루 1회 이하)
const KINFO = { stair: ["vulnerableUserInfo", "stationStairCarNumber"], elev: ["vulnerableUserInfo", "stationElevatorCarNumber"], plf: ["convenientInfo", "stPlf"] };   // v171: plf — 승강장 번호 ↔ 방향
const krFlat = (o) => { const out = []; const walk = (v) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === "object") { const ks = Object.keys(v); if (ks.length && ks.every((k) => v[k] === null || typeof v[k] !== "object")) out.push(v); else Object.values(v).forEach(walk); } }; walk(o); return out.filter((x) => Object.keys(x).length > 2); };
// v174: 🚻 레일포털 역 편의시설 9종 — 역 화면에서 「편의시설」을 펼칠 때만 불러요. 분기·반기 갱신 자료라 역마다 90일 저장(레일포털 요청: 1일 1회 이하·매크로 금지)
const KFAC = { toilet: ["convenientInfo", "stationToilet"], elev: ["convenientInfo", "stationElevator"], esc: ["convenientInfo", "stationEscalator"], lift: ["vulnerableUserInfo", "stationWheelchairLiftLocation"], nurse: ["convenientInfo", "stationDairyRoom"], locker: ["convenientInfo", "stationLocker"], lost: ["convenientInfo", "stationLostPropertyOffice"], bike: ["convenientInfo", "stationBikeParkingLot"], cnv: ["convenientInfo", "stationCnvFacl"] };
// v175: 🚪 출구별 주변 정보·역 주변 대중교통 — set=gate 로 같은 방식(누를 때만, 90일 저장)
const KGATE = { gate: ["convenientInfo", "stationGateInfo"], pt: ["convenientInfo", "stationEnvironsPublicTransport"], park: ["convenientInfo", "stationEnvironsParkingLot"] };
// v185: 레일포털 나머지 — 교통약자 이동경로(환승·출입구↔승강장·엘리베이터 동선), 혼잡도(서울교통공사), 역 기본 정보·운영기관
const KMOVE = { tmv: ["vulnerableUserInfo", "transferMovement"], tmv2: ["handicapped", "transferMovement"], smv: ["vulnerableUserInfo", "stationMovement"], smv2: ["handicapped", "stationMovement"], elmv: ["trafficWeekInfo", "stinElevatorMovement"], cnv2: ["handicapped", "stationCnvFacl"] };
const KCONG = { cong: ["convenientInfo", "stationCongestion"] };
const KINFO2 = { info: ["convenientInfo", "stationInfo"], org: ["convenientInfo", "trainOperationOrgan"], tt: ["convenientInfo", "stationTimetable"] };
async function kfacApi(req, env, url) {
  const SETN = url.searchParams.get("set") || "fac", SET = { gate: KGATE, move: KMOVE, cong: KCONG, info: KINFO2 }[SETN] || KFAC, LIM = SETN === "fac" ? 60 : 300;
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.KRIC_KEY) return J({ ok: false, error: "no_key" }, 200, "public, max-age=60");
  const st = clean(url.searchParams.get("st"), 40), ln = clean(url.searchParams.get("ln"), 60);
  if (!st) return J({ ok: false, error: "param" }, 400);
  const R = await krRoutes(env, d);
  if (!R.rows) return J({ ok: false, error: "routes", why: R.err }, 200, "public, max-age=60");
  const key = ln ? krLineKey(ln) : null, nn = nNm(st.replace(/역$/, "").replace(/\(.*\)/, ""));
  let same = R.rows.filter((x) => nNm(x.n.replace(/역$/, "").replace(/\(.*\)/, "")) === nn);
  let h = same.find((x) => key && key.re.test(x.r) && !(key.not && key.not.test(x.r))) || (key ? null : same[0]);
  if (!h) { const R2 = await krRoutesR(env, d); if (R2.rows) { same = R2.rows.filter((x) => nNm(x.n.replace(/역$/, "").replace(/\(.*\)/, "")) === nn); h = same.find((x) => key && key.re.test(x.r) && !(key.not && key.not.test(x.r))) || same[0]; } }   // v205
  if (!h) h = R.rows.filter((x) => nNm(x.n.replace(/역$/, "").replace(/\(.*\)/, "")) === nn)[0];
  if (!h) return J({ ok: true, none: true, items: [] }, 200, "public, max-age=3600");
  const items = [], miss = [];
  await Promise.all(Object.entries(SET).map(async ([k, K]) => {
    const v = await rtCached(d, `kfac:${k}:${h.o}|${h.s}`, (k === "tt" ? 7 : 90) * 86400e3, async () => {
      const q = new URLSearchParams({ format: "json", railOprIsttCd: h.o, lnCd: h.l, stinCd: h.s });
      const r = await fetch(`https://openapi.kric.go.kr/openapi/${K[0]}/${K[1]}?serviceKey=${encodeURIComponent(env.KRIC_KEY)}&${q}`, { headers: { "User-Agent": "durumap-now/1.0" } });
      const t = await r.text();
      let j; try { j = JSON.parse(t); } catch (e) { throw new Error("KRIC " + r.status + " " + t.slice(0, 60)); }
      return { rows: krFlat(j).filter((x) => !("resultCode" in x) && !("totalCount" in x)).slice(0, LIM) };
    });
    if (!v.rows) { miss.push(k); return; }
    v.rows.forEach((x) => items.push({ k, ...x }));
  }));
  return J({ ok: true, st, src: "kric", code: `${h.o}/${h.l}/${h.s}`, line: h.r, items, miss }, 200, "public, max-age=3600");
}
async function kinfoApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.KRIC_KEY) return J({ ok: false, error: "no_key" }, 200, "public, max-age=60");
  const op = String(url.searchParams.get("op") || ""), K = KINFO[op];
  const st = clean(url.searchParams.get("st"), 40), ln = clean(url.searchParams.get("ln"), 60);
  if (!K || !st || !ln) return J({ ok: false, error: "param", ops: Object.keys(KINFO) }, 400);
  const R = await krRoutes(env, d);
  if (!R.rows) return J({ ok: false, error: "routes", why: R.err }, 200, "public, max-age=60");
  const key = krLineKey(ln), nn = nNm(st.replace(/역$/, "").replace(/\(.*\)/, ""));
  const h = R.rows.find((x) => nNm(x.n.replace(/역$/, "").replace(/\(.*\)/, "")) === nn && (!key || (key.re.test(x.r) && !(key.not && key.not.test(x.r)))));
  if (!h) return J({ ok: true, none: true, rows: [] }, 200, "public, max-age=60");
  const v = await rtCached(d, `kinfo:${op}:${h.o}|${h.l}|${h.s}`, 30 * 86400e3, async () => {
    if (!env.KRIC_KEY) throw new Error("no_key");
    const q = new URLSearchParams({ format: "json", railOprIsttCd: h.o, lnCd: h.l, stinCd: h.s });
    const r = await fetch(`https://openapi.kric.go.kr/openapi/${K[0]}/${K[1]}?serviceKey=${encodeURIComponent(env.KRIC_KEY)}&${q}`, { headers: { "User-Agent": "durumap-now/1.0" } });
    const t = await r.text();
    let j; try { j = JSON.parse(t); } catch (e) { throw new Error("KRIC " + r.status + " " + t.slice(0, 80)); }
    return { rows: krFlat(j).slice(0, 200) };
  });
  if (!v.rows) return J({ ok: false, error: "kric", why: v.err }, 200, "public, max-age=60");
  return J({ ok: true, st, ln, op, src: `${h.o}/${h.l}/${h.s}`, rows: v.rows }, 200, "public, max-age=3600");
}
// v169: 🔎 레일포털 역 코드표 확인용 — /kst?q=서울 → 그 이름이 들어간 역(운영기관·선코드·역코드·노선명)
async function kstApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.KRIC_KEY) return J({ ok: false, error: "no_key" }, 200);
  const q = nNm(clean(url.searchParams.get("q"), 40).replace(/역$/, ""));
  const R = await krRoutes(env, d);
  if (!R.rows) return J({ ok: false, error: "routes", why: R.err }, 200);
  const lines = [...new Set(R.rows.map((x) => x.r))];
  return J({ ok: true, total: R.rows.length, lines, hit: q ? R.rows.filter((x) => nNm(x.n).includes(q)).slice(0, 40) : [] }, 200);
}
async function kttApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.KRIC_KEY) return J({ ok: false, error: "no_key" }, 200, "public, max-age=3600");
  const st = clean(url.searchParams.get("st"), 40), ln = clean(url.searchParams.get("ln"), 60), day = /^[789]$/.test(url.searchParams.get("day") || "") ? url.searchParams.get("day") : "8";
  if (!st || !ln) return J({ ok: false, error: "param" }, 400);
  const R = await krRoutes(env, d);
  if (!R.rows) return J({ ok: false, error: "routes", why: R.err }, 502);
  const key = krLineKey(ln), nn = nNm(st.replace(/역$/, "").replace(/\(.*\)/, ""));
  const flt = (rows) => rows.filter((x) => nNm(x.n.replace(/역$/, "").replace(/\(.*\)/, "")) === nn && (!key || (key.re.test(x.r) && !(key.not && key.not.test(x.r)))));
  let hit = flt(R.rows);
  if (!hit.length) { const R2 = await krRoutesR(env, d); if (R2.rows) hit = flt(R2.rows); }   // v205: 수도권 밖(대경선 등)
  if (!hit.length) return J({ ok: true, none: true, st, ln, trains: [] }, 200, "public, max-age=60");
  const trains = [], src = [];
  let exN = 0;
  for (const h of hit.slice(0, 3)) {
    const v = await rtCached(d, `ktt:${h.o}|${h.l}|${h.s}|${day}`, 7 * 86400e3, async () => {
      const j = await kric(env, "subwayTimetable", { railOprIsttCd: h.o, dayCd: day, lnCd: h.l, stinCd: h.s });
      return { t: krRows(j, "trnNo").map((x) => ({ no: String(x.trnNo || ""), a: krTm(x.arvTm), d: krTm(x.dptTm) })).filter((x) => x.no && (x.a != null || x.d != null)) };
    });
    if (v.t) { v.t.forEach((x) => trains.push(x)); src.push(`${h.o}/${h.l}/${h.s}`); }
    // v172: 🚄 급행 시각표(subwayTimetableExp)도 같이 — 같은 열차번호면 급행 표시만, 없던 열차면 추가. 7일 저장
    const e = await rtCached(d, `kttx:${h.o}|${h.l}|${h.s}|${day}`, 7 * 86400e3, async () => {
      const j = await kric(env, "subwayTimetableExp", { railOprIsttCd: h.o, dayCd: day, lnCd: h.l, stinCd: h.s });
      return { t: krRows(j, "trnNo").map((x) => ({ no: String(x.trnNo || ""), a: krTm(x.arvTm), d: krTm(x.dptTm), ex: 1 })).filter((x) => x.no && (x.a != null || x.d != null)) };
    });
    if (e.t && e.t.length) { const by = new Map(trains.map((x) => [x.no, x])); e.t.forEach((x) => { const o = by.get(x.no); if (o) o.ex = 1; else { trains.push(x); by.set(x.no, x); } }); exN += e.t.length; }
  }
  return J({ ok: true, st, ln, day, src, ex: exN, trains }, 200, "public, max-age=3600");
}
// 역사별 환승정보(convenientInfo/stationTransferInfo): 그 역·그 노선에서 다른 노선으로 갈아탈 때 걷는 거리(chtnDst, m). 30일 저장
async function kxferApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.KRIC_KEY) return J({ ok: false, error: "no_key" }, 200, "public, max-age=3600");
  const st = clean(url.searchParams.get("st"), 40), ln = clean(url.searchParams.get("ln"), 60);
  if (!st || !ln) return J({ ok: false, error: "param" }, 400);
  const R = await krRoutes(env, d);
  if (!R.rows) return J({ ok: false, error: "routes", why: R.err }, 502);
  const key = krLineKey(ln), nn = nNm(st.replace(/역$/, "").replace(/\(.*\)/, ""));
  const h = R.rows.find((x) => nNm(x.n.replace(/역$/, "").replace(/\(.*\)/, "")) === nn && (!key || (key.re.test(x.r) && !(key.not && key.not.test(x.r)))));
  if (!h) return J({ ok: true, none: true, xs: [] }, 200, "public, max-age=3600");
  const v = await rtCached(d, `kxfer:${h.o}|${h.l}|${h.s}`, 30 * 86400e3, async () => {
    const j = await KRIC_CONV(env, "stationTransferInfo", { railOprIsttCd: h.o, lnCd: h.l, stinCd: h.s });
    const by = new Map();
    krRows(j, "chtnLn").forEach((x) => { const to = String(x.chtnLn || "").trim(), m = parseFloat(String(x.chtnDst || "").replace(/[^\d.]/g, "")); if (!to) return; const o = by.get(to); if (!o || (m > 0 && (!(o.m > 0) || m < o.m))) by.set(to, { to, m: m > 0 ? m : 0 }); });
    return { xs: [...by.values()] };
  });
  return J({ ok: true, st, ln, xs: v.xs || [] }, 200, "public, max-age=3600");
}
async function KRIC_CONV(env, op, params) {
  if (!env.KRIC_KEY) throw new Error("no_key");
  const q = new URLSearchParams({ format: "json", ...params });
  const r = await fetch(`https://openapi.kric.go.kr/openapi/convenientInfo/${op}?serviceKey=${encodeURIComponent(env.KRIC_KEY)}&${q}`, { headers: { "User-Agent": "durumap-now/1.0" } });
  const t = await r.text();
  try { return JSON.parse(t); } catch (e) { throw new Error("KRIC " + r.status + " " + t.slice(0, 80)); }
}
// v160: 🚌 경기도 버스로 전철역까지 — 좌표 근처 경기 정류장(약 200m) + 정류장마다 지나는 노선(경유노선, 7일 저장)
// s481: 저장본이 있으면 오래됐어도 바로 주고, 새로 받는 건 답을 보낸 뒤에 해요(120일 넘은 것만 기다려요). 저장본이 없으면 예전과 같아요
async function swr(d, k, ttl, fn, ctx) {
  let row = null; try { row = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(k).first(); } catch (e) {}
  const age = row ? Date.now() - row.at : Infinity;
  if (row && ctx && age < 120 * 86400e3) {
    if (age >= ttl) ctx.waitUntil(rtCached(d, k, ttl, fn).catch(() => {}));
    return { ...JSON.parse(row.v), age: Math.round(age / 1000) };
  }
  return rtCached(d, k, ttl, fn);
}
async function ggNearApi(req, env, url, ctx) {
  // s480: 처음 가는 동네는 경기도에 25번쯤 물어봐서 앱이 기다리다 포기했어요 → 정한 시간까지 온 것만 먼저 주고(part), 나머지는 뒤에서 마저 저장해 다음 조회부터 바로 나와요
  let part = false;
  const lim = (p, ms) => { try { if (ctx) ctx.waitUntil(p.catch(() => {})); } catch (e) {} let t; return Promise.race([p, new Promise((q) => { t = setTimeout(() => { part = true; q(null); }, ms); })]).finally(() => clearTimeout(t)); };
  const d = await db(env);
  if (!d) return NO_DB();
  const lat = +url.searchParams.get("lat"), lon = +url.searchParams.get("lon");
  if (!(lat > 36.8 && lat < 38.4 && lon > 126 && lon < 127.9)) return J({ ok: false, error: "pos" }, 400);
  // s478: w=1 이면 600m까지 — 경기도 API는 한 지점에서 200m 안만 줘서, 둘레 8곳(약 330m)을 더 물어 합쳐요. 지점마다 30일 저장이라 두 번째부터는 호출이 없어요
  const wide = url.searchParams.get("w") === "1";
  const at1 = (la, lo) => swr(d, `ggnear:${la.toFixed(3)},${lo.toFixed(3)}`, 30 * 86400e3, async () => {
    const rows = rowsOf(await gg(env, "busstationservice/v2/getBusStationAroundListv2", { x: lo.toFixed(6), y: la.toFixed(6) }), "stationId");
    return { stops: rows.map((x) => ({ id: String(x.stationId), n: String(x.stationName || ""), m: String(x.mobileNo || "").replace(/\D/g, ""), y: +x.y, x: +x.x })).filter((x) => x.y && x.x) };
  }, ctx);
  const f0 = at1(lat, lon), t9 = Date.now();
  let f = {};
  if (!wide) f = await f0;
  else {
    const R = 0.003, more = await Promise.all([[1, 0], [-1, 0], [0, 1], [0, -1], [.72, .72], [.72, -.72], [-.72, .72], [-.72, -.72]].map(([p, q]) => lim(at1(+(lat + p * R).toFixed(3), +(lon + q * R * 1.26).toFixed(3)).catch(() => null), 4500)));
    f = { ...((await lim(f0, Math.max(500, 5500 - (Date.now() - t9)))) || {}) };
    const M = new Map((f.stops || []).map((x) => [x.id, x]));
    more.forEach((m) => ((m && m.stops) || []).forEach((x) => { if (!M.has(x.id)) M.set(x.id, x); }));
    if (M.size) f.stops = [...M.values()];
  }
  // s486: 경기도 서버가 답을 안 하면 — 둘레에서 전에 받아 둔 정류장 + 노선망 파일(정류소ID가 같아요)로 이어 가요(화성행궁·동탄2·상동이 통째로 「경로 없음」이 되던 것)
  if (!f.stops) {
    part = true; const M = new Map(), pre = [];
    for (let a = -4; a <= 4; a++) { const la = (lat + a * .001).toFixed(3); pre.push([`ggnear:${la},${(lon - .005).toFixed(3)}`, `ggnear:${la},${(lon + .005).toFixed(3)}~`]); }
    try { const q = await d.prepare(`SELECT v FROM rtcache WHERE ${pre.map((_, i) => `(k>=?${i * 2 + 1} AND k<=?${i * 2 + 2})`).join(" OR ")} LIMIT 60`).bind(...pre.flat()).all(); (q.results || []).forEach((w) => { try { (JSON.parse(w.v).stops || []).forEach((x) => M.set(x.id, x)); } catch (e) {} }); } catch (e) {}
    try { (await netStops()).forEach((x) => { if (x[0].startsWith("GGB") && Math.abs(x[2] - lat) < .006 && Math.abs(x[3] - lon) < .0075 && !M.has(x[0].slice(3))) M.set(x[0].slice(3), { id: x[0].slice(3), n: x[1], m: "", y: x[2], x: x[3] }); }); } catch (e) {}
    if (M.size) f = { stops: [...M.values()] };
  }
  if (!f.stops) return J({ ok: false, error: "lookup", why: f.err || "timeout" }, 502);
  const stops = f.stops.map((x) => ({ ...x, dist: Math.round(Math.hypot((x.y - lat) * 111000, (x.x - lon) * 88200)) })).sort((a, b) => a.dist - b.dist).filter((s) => !wide || s.dist <= 620).slice(0, wide ? 16 : 6);
  await Promise.all(stops.slice(0, wide ? 16 : 5).map(async (s) => {
    const p9 = swr(d, "ggvia:" + s.id, 7 * 86400e3, async () => ({
      r: rowsOf(await gg(env, "busstationservice/v2/getBusStationViaRouteListv2", { stationId: s.id }), "routeId").map((x) => ({ rid: String(x.routeId), no: String(x.routeName || x.routeId), type: String(x.routeTypeName || ""), dest: String(x.routeDestName || "") })),
    }), ctx);
    const v = wide ? await lim(p9, 4500) : await p9;
    if (wide && (!v || !v.r)) part = true;
    s.routes = (v && v.r) || [];
  }));
  return part ? J({ ok: true, stops, part: true }, 200, "no-store") : J({ ok: true, stops }, 200, "public, max-age=3600");
}
// 노선 화면: 경기 노선의 정류장 순서(좌표 포함, 서울 구간까지) + 지금 달리는 버스
async function ggLineApi(req, env, url, ctx) {
  const d = await db(env);
  if (!d) return NO_DB();
  const rid = (url.searchParams.get("rid") || "").replace(/\D/g, "").slice(0, 12);
  if (!rid) return J({ ok: false, error: "rid" }, 400);
  // s481: 길찾기(bus=0)는 노선 모양을 안 써요 → 처음 보는 노선은 정류장 목록(+첫차·막차는 3초까지)만 오면 바로 답하고, 전체는 뒤에서 저장해요
  let P = null;
  const ask = () => P || (P = [
    gg(env, "busrouteservice/v2/getBusRouteStationListv2", { routeId: rid }),
    gg(env, "busrouteservice/v2/getBusRouteInfoItemv2", { routeId: rid }).catch(() => null),
    gg(env, "busrouteservice/v2/getBusRouteLineListv2", { routeId: rid }).catch(() => null),   // v464: 🗺 실제 노선 모양
  ]);
  const mk = (sl, info, jl) => {
    const path = (jl && (rowsOf(jl, "lineSeq") || rowsOf(jl, "x")) || []).slice().sort((p, q) => (+p.lineSeq || 0) - (+q.lineSeq || 0)).map((x) => [+(+(x.y || x.gpsY)).toFixed(5), +(+(x.x || x.gpsX)).toFixed(5)]).filter((x) => x[0] > 30 && x[1] > 120);
    const it = info ? rowsOf(info, "routeName")[0] || {} : {};
    const ext = {}; for (const [k, v] of Object.entries(it)) if (/^(sat|sun|hol|we)/i.test(k) && v !== "" && v != null) ext[k] = v;   // v332: 토·일 배차가 오면 같이
    return { path, region: String(it.regionName || ""), corp: String(it.companyName || ""), pk: +it.peekAlloc || 0, npk: +it.nPeekAlloc || 0, ext,
      no: String(it.routeName || ""), a: String(it.startStationName || ""), b: String(it.endStationName || ""), hw: +it.peekAlloc || +it.nPeekAlloc || 0, hw2: Math.max(+it.peekAlloc || 0, +it.nPeekAlloc || 0), type: String(it.routeTypeName || ""),
      // v166: 첫차·막차(기점 출발 up / 종점 출발 down) — 시외버스처럼 하루 몇 번만 다니는 노선을 막차 뒤에 안내하지 않게
      f1: String(it.upFirstTime || ""), l1: String(it.upLastTime || ""), f2: String(it.downFirstTime || ""), l2: String(it.downLastTime || ""),
      stops: rowsOf(sl, "stationId").map((x) => ({ seq: +x.stationSeq, id: String(x.stationId), n: String(x.stationName || ""), ars: String(x.mobileNo || "").replace(/\D/g, ""), x: +x.x, y: +x.y, turn: String(x.turnYn || "") === "Y" })).sort((p, q) => p.seq - q.seq),
    };
  };
  const full = swr(d, "gglst4:" + rid, 86400e3, async () => mk(...await Promise.all(ask())), ctx);
  let st;
  if (url.searchParams.get("bus") === "0" && ctx) {
    ctx.waitUntil(full.catch(() => {}));
    st = await Promise.race([full, (async () => {
      while (!P) { await new Promise((q) => setTimeout(q, 40)); if (await Promise.race([full.then(() => 1, () => 1), new Promise((q) => setTimeout(q, 0))])) return full; }
      const sl = await P[0].catch(() => null);
      if (!sl) return full;
      let t; const info = await Promise.race([P[1], new Promise((q) => { t = setTimeout(() => q(null), 3000); })]); clearTimeout(t);
      return mk(sl, info, null);
    })()]);
  } else st = await full;
  if (!st.stops) return J({ ok: false, error: "route", why: st.err }, 502);
  let bus = [];
  if (url.searchParams.get("bus") !== "0") {
    const b = await rtCached(d, "ggpos:" + rid, 45e3, async () => ({
      bus: rowsOf(await gg(env, "buslocationservice/v2/getBusLocationListv2", { routeId: rid }), "stationSeq").map((x) => ({ ord: +x.stationSeq, veh: String(x.vehId || x.plateNo || ""), no: String(x.plateNo || "").slice(-4), low: String(x.lowPlate) === "1", seat: ggMin(x.remainSeatCnt), cr: +ggMin(x.crowded) || 0, stop: true })),
    }));
    bus = (b.bus || []).map(({ cr, ...x }) => ({ ...x, cg: GGCG[cr] || "", seat: ggSeat(x.seat, cr, st.type) }));   // v464
    await oppLog(d, "gg:" + rid, bus, st.no);   // v385: 보는 김에 기록
  }
  return J({ ok: true, rid, gg: true, no: st.no, a: st.a, b: st.b, hw: st.hw || 0, hw2: st.hw2 || 0, f1: st.f1 || "", l1: st.l1 || "", f2: st.f2 || "", l2: st.l2 || "", type: st.type || "", info: { region: st.region || "", corp: st.corp || "", pk: st.pk || 0, npk: st.npk || 0, ext: st.ext || {} }, path: st.path || [], stops: st.stops, bus }, 200, "public, max-age=20");
}

// ---- v86: 기차 시간표 (국토교통부 TAGO 열차정보 · BUS_KEY) — 노선 화면에서 "예상 위치"를 누를 때만. 역 목록 7일, 구간 시간표 하루 저장 ----
const TRN = "https://apis.data.go.kr/1613000/TrainInfoService";
async function tagoT(env, op, params) {
  if (!env.BUS_KEY) throw new Error("no_key");
  const q = new URLSearchParams({ _type: "json", numOfRows: "500", pageNo: "1", ...params });
  let last;
  // v104: 예전 주소(TrainInfoService/getX)가 막히면 새 주소(TrainInfo/GetX)로
  for (const path of [`TrainInfoService/${op}`, `TrainInfo/${op[0].toUpperCase()}${op.slice(1)}`]) {
    try {
      const j = await getJson(`${TAGO}/${path}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${q}`, 7000);
      const h = j && j.response && j.response.header;
      if (h && h.resultCode && h.resultCode !== "00") throw new Error(`TAGO ${h.resultCode} ${h.resultMsg || ""}`);
      if (!j || !j.response) throw new Error("TAGO 응답 형식");
      return j;
    } catch (e) { last = e; }
  }
  throw last;
}
const tNm = (s) => String(s || "").replace(/\s|역$|\(.*\)/g, "");
// s483: 🗂 오늘 시간표가 제때 안 오면, 저장해 둔 가장 가까운 날(같은 요일 → 평일끼리·주말끼리)의 시간표를 날짜만 옮겨 써요(est=그 날짜). 40일 넘은 건 안 써요
const ymdT = (y) => Date.UTC(+y.slice(0, 4), +y.slice(4, 6) - 1, +y.slice(6, 8));
async function oldTT(d, pre, ymd, pick) {
  try {
    const L = ((await d.prepare(`SELECT k, v FROM rtcache WHERE k >= ?1 AND k < ?2 ORDER BY k DESC LIMIT 40`).bind(pre, pre + "~").all()).results || []).map((x) => ({ y: x.k.slice(-8), v: x.v })).filter((x) => /^20\d{6}$/.test(x.y) && x.y !== ymd);
    const t = ymdT(ymd), dw = (y) => new Date(ymdT(y)).getUTCDay(), we = (y) => [0, 6].includes(dw(y)) ? 1 : 0;
    const C = L.map((x) => ({ ...x, g: Math.abs(ymdT(x.y) - t) / 86400e3 })).filter((x) => x.g <= 40 && we(x.y) === we(ymd)).sort((a, b) => (dw(a.y) !== dw(ymd)) - (dw(b.y) !== dw(ymd)) || a.g - b.g);
    for (const x of C) { const rows = pick(JSON.parse(x.v)); if (!rows || !rows.length) continue; const mv = (s) => { if (!s || s.length < 12) return s; const n = new Date(ymdT(s.slice(0, 8)) + (t - ymdT(x.y))), p = (v) => String(v).padStart(2, "0"); return `${n.getUTCFullYear()}${p(n.getUTCMonth() + 1)}${p(n.getUTCDate())}${s.slice(8)}`; }; return { est: x.y, rows: rows.map((o) => ({ ...o, dep: mv(o.dep), arr: mv(o.arr) })) }; }
  } catch (e) {}
  return null;
}
const capMs = (ctx) => (p, ms) => { try { if (ctx) ctx.waitUntil(p.catch(() => {})); } catch (e) {} let t; return Promise.race([p.catch((e) => ({ err: String(e && e.message || e).slice(0, 80) })), new Promise((q) => { t = setTimeout(() => q({ err: "slow" }), ms); })]).finally(() => clearTimeout(t)); };
async function trainApi(req, env, url, ctx) {
  const cap = capMs(ctx);
  const d = await db(env);
  if (!d) return NO_DB();
  const pairs = String(url.searchParams.get("p") || "").split(",").map((x) => x.split(">").map((y) => clean(y, 20))).filter((x) => x.length === 2 && x[0] && x[1]).slice(0, 24);
  const wantList = url.searchParams.get("list") === "1";   // v115: 전국 기차역 이름 목록(정차역 후보용)
  if (!pairs.length && !wantList) return J({ ok: false, error: "p" }, 400);
  const k = kstNow(), ymd = (url.searchParams.get("d") || "").replace(/\D/g, "").slice(0, 8) || `${k.getUTCFullYear()}${String(k.getUTCMonth() + 1).padStart(2, "0")}${String(k.getUTCDate()).padStart(2, "0")}`;
  const ST = await swr(d, "tstn2", 7 * 86400e3, async () => {
    const cities = itemsOf(await tagoT(env, "getCtyCodeList", {})).map((x) => String(x.citycode || "")).filter(Boolean);
    const res = await Promise.allSettled(cities.map((c) => tagoT(env, "getCtyAcctoTrainSttnList", { cityCode: c })));
    const map = {};
    res.forEach((r) => { if (r.status === "fulfilled") itemsOf(r.value).forEach((x) => { const n = tNm(x.nodename); if (n && !map[n]) map[n] = String(x.nodeid); }); });
    if (res.some((r) => r.status !== "fulfilled") && Object.keys(map).length < 150) throw new Error("no_station");   // 일부 도시가 빠진 목록을 7일 저장하지 않게
    return { map };
  }, ctx);
  if (!ST.map) return J({ ok: false, error: "stations", why: ST.err }, 502);
  if (wantList) return J({ ok: true, names: Object.keys(ST.map) }, 200, "public, max-age=86400");
  const out = await Promise.all(pairs.map(async ([a, b]) => {
    const ia = ST.map[tNm(a)], ib = ST.map[tNm(b)];
    if (!ia || !ib) return { a, b, miss: true, trains: [] };
    const r = await cap(rtCached(d, `ttr2:${ia}:${ib}:${ymd}`, 20 * 3600e3, async () => ({
      trains: itemsOf(await tagoT(env, "getStrtpntAlocFndTrainInfo", { depPlaceId: ia, arrPlaceId: ib, depPlandTime: ymd }))
        .map((x) => ({ no: String(x.trainno), g: String(x.traingradename || ""), dep: String(x.depplandtime || ""), arr: String(x.arrplandtime || ""), fare: +x.adultcharge || 0 })),
    })), 8000);
    if (!r.trains) { const o = await oldTT(d, `ttr2:${ia}:${ib}:`, ymd, (v) => v.trains); if (o) return { a, b, trains: o.rows.filter((t) => t.dep && t.arr && t.arr > t.dep), est: o.est, err: r.err || null }; }
    // v133: 반대 방향(두 역을 다 지나는 B→A) 열차는 도착이 출발보다 빨라요 — 걸러요
    return { a, b, trains: (r.trains || []).filter((t) => t.dep && t.arr && t.arr > t.dep), err: r.err || null };
  }));
  return J({ ok: true, d: ymd, pairs: out }, 200, out.some((x) => x.err) ? "no-store" : "public, max-age=600");
}


// ---- v101: 🚍 고속·시외버스 시간표 (국토교통부 TAGO 고속버스정보·시외버스정보 · BUS_KEY) ----
// 터미널 목록에는 좌표가 없어서, 출발·도착 지점이 속한 도시(TAGO 정류장 → 도시코드)로 그 도시 터미널을 골라요.
// 터미널 목록 7일, 터미널끼리 시간표 6시간 저장. ?dbg=1 이면 고른 터미널과 원본 한 줄을 같이 보여줘요.
const lk = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k.toLowerCase(), v]));
const itemsOf = (j) => { const b = j && j.response && j.response.body; const it = b && b.items; const x = it && typeof it === "object" ? (it.item !== undefined ? it.item : it) : null; return (Array.isArray(x) ? x : x && typeof x === "object" ? [x] : []).map(lk); };
const XB = { exp: { svc: "ExpBusInfo", list: "GetExpBusTrminlList", tt: "GetStrtpntAlocFndExpbusInfo", nm: "고속" }, sub: { svc: "SuburbsBusInfo", list: "GetSuberbsBusTrminlList", tt: "GetStrtpntAlocFndSuberbsBusInfo", nm: "시외" } };
async function tagoX(env, svc, op, params) {
  const tries = [`${svc}/${op}`, `${svc}Service/${op[0].toLowerCase()}${op.slice(1)}`];   // 새 주소 먼저, 안 되면 예전 주소
  let last;
  for (const p of tries) { try { return await tagoAny(env, p, params); } catch (e) { last = e; if (/no_key/.test(e.message)) break; } }
  throw last;
}
async function xbTerms(env, d, k) {
  return rtCached(d, "xbt1:" + k, 7 * 86400e3, async () => {
    const out = [];
    for (let p = 1; p <= 4; p++) {
      const rows = itemsOf(await tagoX(env, XB[k].svc, XB[k].list, { numOfRows: "500", pageNo: String(p) }));
      rows.forEach((x) => out.push({ id: String(x.terminalid || ""), n: String(x.terminalnm || ""), c: String(x.cityname || "") }));
      if (rows.length < 500) break;
    }
    const t = out.filter((x) => x.id && x.n);
    if (!t.length) throw new Error("no_terminal");
    return { t };
  });
}
const stemOf = (c) => String(c || "").replace(/\s/g, "").replace(/(특별자치시|특별자치도|특별시|광역시)$/, "").replace(/(.{2,})[시군]$/, "$1");
// s492: 국토부 정류장 자료엔 서울이 없어서, 신촌처럼 인천·경기 버스가 서는 서울 정류장은 「인천」으로 잡혀 인천터미널 고속버스를 추천했어요 → 서울 안이면 바로 서울(경계는 앱의 SEO와 같아요)
const SEO = [[37.579,126.765],[37.605,126.8],[37.59,126.832],[37.573,126.87],[37.583,126.882],[37.592,126.89],[37.6,126.903],[37.613,126.903],[37.625,126.905],[37.638,126.908],[37.645,126.925],[37.658,126.95],[37.685,126.985],[37.7,127.015],[37.695,127.05],[37.69,127.085],[37.65,127.095],[37.625,127.112],[37.595,127.115],[37.565,127.112],[37.55,127.115],[37.565,127.15],[37.575,127.18],[37.545,127.183],[37.53,127.15],[37.495,127.16],[37.472,127.135],[37.462,127.125],[37.455,127.1],[37.44,127.07],[37.43,127.05],[37.455,127.03],[37.463,126.989],[37.44,126.965],[37.44,126.93],[37.435,126.902],[37.475,126.88],[37.485,126.855],[37.475,126.825],[37.49,126.818],[37.515,126.828],[37.54,126.822],[37.555,126.79]];
function inSeoulPoly(la, lo) { let f = false; for (let i = 0, j = SEO.length - 1; i < SEO.length; j = i++) { const A = SEO[j], B = SEO[i]; if ((A[0] > la) !== (B[0] > la) && lo < ((B[1] - A[1]) * (la - A[0])) / (B[0] - A[0]) + A[1]) f = !f; } return f; }
// s492: 🌙 새벽에 미리 받아 두기 — 주요 구간의 비행기·고속·시외버스 시간표를 새벽 2시~4시 50분에 조금씩 받아 저장해요(낮에 검색할 때 바깥 API를 기다리지 않게). 실시간 정보는 저장하지 않아요
// 순서는 서울에서 인구가 많은 도시부터: 100만 안팎 → 50만 안팎 → 20만 이상 → 15만 이상 → 그 밖의 관광·환승 도시
const PRE_CITY = ["부산,대구,대전,광주,울산,창원,마산", "청주,전주,천안,김해,포항", "구미,아산,원주,진주,세종,양산,춘천,경산,여수,순천,익산,군산,경주,거제,고현,목포,강릉,충주", "서산,당진,안동,광양", "속초,통영,제천"].map((x) => x.split(","));
const PRE_AIR = [["PUS", "TAE", "KWJ", "USN", "CJU"], ["KPO"], ["RSU", "HIN", "MWX"], [], []];   // 부산·대구·광주·울산·제주 → 포항경주 → 여수·사천·무안
const PRE_JOBS = PRE_CITY.flatMap((C, i) => [...PRE_AIR[i].flatMap((b) => ["GMP", "ICN"].flatMap((a) => [["air", a, b], ["air", b, a]])), ...C.flatMap((c) => ["exp", "sub"].flatMap((k) => [[k, "서울", c], [k, c, "서울"]]))]).concat(["PUS", "TAE", "KWJ", "CJJ", "RSU", "USN"].flatMap((a) => [["air", a, "CJU"], ["air", "CJU", a]]));
// 서로 다른 날 두 번 이상 「차가 없는 짝」으로 확인됐고 차가 있던 날이 없으면 2주 동안은 다시 묻지 않아요(호출 절약 · 한 번 잘못 온 빈 답으로 노선이 숨지 않게 두 번 확인)
async function preBus(env, d, kd, x, y, ymd) {
  const pr = `xbtt:${kd}:${x.id}:${y.id}:`;
  try {
    const L = ((await d.prepare(`SELECT k, v FROM rtcache WHERE k >= ?1 AND k < ?2 ORDER BY k DESC LIMIT 40`).bind(pr, pr + "~").all()).results || []).map((r) => ({ y: r.k.slice(-8), v: JSON.parse(r.v) }));
    const real = L.filter((r) => r.v.r && !r.v.r.length && !r.v.e);
    if (!L.some((r) => r.y === ymd) && real.length >= 2 && !L.some((r) => r.v.r && r.v.r.length) && ymdT(ymd) - ymdT(real[0].y) < 14 * 86400e3) { await rtPut(d, pr + ymd, Date.now(), { raw: null, r: [], e: real[0].y }); return { r: [] }; }
  } catch (e) {}
  return xbttGet(env, d, kd, x, y, ymd);
}
// 정해 둔 구간이 끝나면, 최근 3주 안에 누가 찾은 적 있는 전국의 고속·시외 구간(차가 있는 것만)도 오늘 시간표를 받아 둬요 — 하루 300개까지, 한 번에 6개. 자동으로 받은 것(p)만 남은 구간은 저절로 빠져요
async function preAuto(env, d, k, st, ymd) {
  if (!st.q) {
    const seen = new Map(), cut = Date.now() - 21 * 86400e3;
    for (const r of ((await d.prepare(`SELECT k, at, substr(v, -8) t FROM rtcache WHERE k>='xbtt:' AND k<'xbtt;' AND at > ?1 AND length(v) > 60 ORDER BY at DESC LIMIT 6000`).bind(cut).all()).results || [])) {
      const x = r.k.split(":"), id = x.slice(1, 4).join(":"), o = seen.get(id) || { u: 0, today: 0 };
      if (x[4] === ymd) o.today = 1; if (!/"p":1\}$/.test(r.t)) o.u++; seen.set(id, o);
    }
    st.q = [...seen].filter(([, o]) => o.u && !o.today).sort((a, b) => b[1].u - a[1].u).slice(0, 300).map(([id]) => id); st.an = 0;
  }
  const L = st.q.splice(0, 6); if (!st.q.length) st.auto = 1; await rtPut(d, k, Date.now(), st);
  const R = await Promise.all(L.map(async (id) => { const [kd, a, b] = id.split(":"); const v = await xbttGet(env, d, kd, { id: a, n: "" }, { id: b, n: "" }, ymd); if (v.r) { await rtPut(d, `xbtt:${id}:${ymd}`, Date.now(), { raw: null, r: v.r, p: 1 }); return 1; } return 0; }));
  st.an += R.reduce((a, b) => a + b, 0); await rtPut(d, k, Date.now(), st);
  return st;
}
async function preTick(env, force) {
  const now = kstNow(), m = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (!force && !(m >= 120 && m < 290)) return { skipped: true };
  if (!env.BUS_KEY) return { skipped: "no_key" };
  const d = await db(env); if (!d) return { skipped: "no_db" };
  const ymd = kstDay(now).replace(/-/g, ""), k = "pre:" + ymd, row = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(k).first(), st = row ? JSON.parse(row.v) : { i: 0, ok: 0, err: 0 };
  st.re = st.re || [];
  if (st.i >= PRE_JOBS.length && !st.re.length) return st.auto ? { done: true, ...st } : await preAuto(env, d, k, st, ymd);
  const again = st.i >= PRE_JOBS.length, jobs = again ? st.re.splice(0, 3) : PRE_JOBS.slice(st.i, st.i + 3); if (!again) st.i += jobs.length; await rtPut(d, k, Date.now(), st);   // 먼저 적어 둬요 — 한 묶음이 멈춰도 다음 번에 넘어가게
  for (const job of jobs) {
    const [kd, a, b] = job, e0 = st.err;
    try {
      if (kd === "air") { const j = await (await airApi(new Request("https://x/air"), env, new URL(`https://x/air?dep=${a}&arr=${b}&date=${ymd}`))).json(); if (!j.ok) throw new Error(j.why); st.ok++; continue; }
      const T = await xbTerms(env, d, kd); if (!T.t) throw new Error("terms");
      const ta = xbPick(T.t, a, a === "서울" ? 5 : 3), tb = xbPick(T.t, b, b === "서울" ? 5 : 3), P = ta.flatMap((x) => tb.filter((y) => y.id !== x.id).map((y) => [x, y])).slice(0, 12);
      for (let i = 0; i < P.length; i += 4) (await Promise.all(P.slice(i, i + 4).map(([x, y]) => preBus(env, d, kd, x, y, ymd)))).forEach((v) => { if (v.r) st.ok++; else st.err++; });
    } catch (e) { st.err++; st.last = String(e && e.message || e).slice(0, 80); }
    if (!again && st.err > e0) st.re.push(job);   // 실패한 구간은 맨 뒤에서 한 번 더
  }
  await rtPut(d, k, Date.now(), st);
  if (st.i >= PRE_JOBS.length && !st.re.length) for (const p of ["xbtt:", "air4:", "pre:"]) try { await d.prepare(`DELETE FROM rtcache WHERE (k>=?1 AND k<?2) AND at < ?3`).bind(p, p.slice(0, -1) + ";", Date.now() - 45 * 86400e3).run(); } catch (e) {}
  return st;
}
// s510: 🚍 터미널 위치 예비표(OpenStreetMap 기준) — [도시, 고속·시외 구분(e 고속·s 시외·빈칸 둘 다), 위도, 경도]
const XBP = [["서산", "", 36.78159, 126.45852], ["속초", "s", 38.21101, 128.59093], ["속초", "e", 38.19051, 128.59873], ["홍천", "", 37.68897, 127.87879], ["담양", "", 35.31508, 126.98410], ["공주", "", 36.46870, 127.13444], ["통영", "", 34.88460, 128.41683],
  ["천안", "s", 36.81949, 127.15598], ["천안", "e", 36.81920, 127.15441], ["청주", "e", 36.62693, 127.43049], ["청주", "s", 36.62531, 127.43170], ["청주북부", "", 36.71181, 127.42732], ["아산", "", 36.78476, 127.01597], ["순천", "", 34.94760, 127.49136], ["포항", "s", 36.01344, 129.34965], ["울산", "e", 35.53737, 129.33936], ["마산", "s", 35.23897, 128.58372], ["합덕", "", 36.81023, 126.77553], ["장승포", "", 34.87532, 128.73116], ["유성", "", 36.35551, 127.32953], ["내서", "", 35.25576, 128.51322], ["서대구", "e", 35.89020, 128.56144]];
const xbBase = (name) => String(name || "").split("·")[0].replace(/\(.*?\)|\s/g, "").replace(/(종합|시외|시내|고속|공용|공영|공동|여객|자동차|버스|터미널|정류장|정류소)+$/g, "");
// s512: 🚍 전국 터미널 위치(OpenStreetMap, 사이트의 rail.json에 있는 약 700곳) — 도시 이름 대신 「가까운 터미널」로 골라요. 금왕읍은 무극, 병천면은 천안처럼
const XBO = { p: null, at: 0 }, XB_ALIAS = { "무극": "금왕", "금왕": "무극", "고현": "거제", "거제": "고현", "동송": "철원", "횡계": "대관령" };
function xbOsm() {
  if (!XBO.p || Date.now() - XBO.at > 86400e3) {
    XBO.at = Date.now();
    XBO.p = fetch("https://durumap.com/rail.json", { cf: { cacheTtl: 86400, cacheEverything: true }, signal: AbortSignal.timeout(6000) }).then((r) => { if (!r.ok) throw new Error("rail " + r.status); return r.json(); })
      .then((j) => { const sc = (n) => /종합/.test(n) ? 3 : /시외|고속/.test(n) ? 2 : /터미널/.test(n) ? 1 : 0;
        const L = (j.T || []).filter((t) => !/셔틀|폐쇄|방향|방면|아파트|학교|마을/.test(t[0])).map((t) => [xbBase(t[0]), t[3] === "고속" ? "e" : t[3] === "시외" ? "s" : "", +t[1], +t[2], sc(t[0])]).filter((t) => /^[가-힣]{2,}/.test(t[0]) && t[2] > 33);
        const B = new Map(); for (const t of L) if (!B.has(t[0]) || B.get(t[0])[4] < t[4]) B.set(t[0], t);   // s513: 이름이 같은 먼 곳(경기 안성 · 무주 안성)은 더 큰 터미널 쪽만
        return L.filter((t) => { const b = B.get(t[0]); return Math.hypot((b[2] - t[2]) * 111, (b[3] - t[3]) * 88.5) < 15; }); }).catch((e) => { XBO.p = null; throw e; });
  }
  return XBO.p;
}
async function xbNear(la, lo, km) {   // 이름 → 가장 가까운 거리(km)
  let L = XBP; try { L = (await xbOsm()).concat(XBP); } catch (e) {}
  const M = new Map(); for (const t of L) { const g = Math.hypot((t[2] - la) * 111, (t[3] - lo) * 88.5); if (g > km) continue; for (const n of [t[0], XB_ALIAS[t[0]]]) if (n && !(M.get(n) <= g)) M.set(n, g); } return M;
}
function xbPick2(list, city, near) {   // 가까운 터미널 셋, 다만 그 도시의 큰 터미널이 빠지면 셋째 자리에
  if (city === "서울") return xbPick(list, city, 5);
  const seen = new Set(), L = list.map((t) => { const b = xbBase(t.n), g = near.get(b); return { t, b, g: g != null ? g : city && (b === city || stemOf(t.c) === city) ? 25 : null }; }).filter((x) => x.g != null && !seen.has(x.t.id) && seen.add(x.t.id)).sort((a, b) => a.g - b.g);
  const o = L.slice(0, 3), m = L.find((x) => x.b === city); if (m && !o.includes(m)) o[Math.min(2, o.length)] = m;
  return o.length ? o.map((x) => x.t) : xbPick(list, city, 3);
}
async function xbCity(env, d, la, lo) {
  if (inSeoulPoly(la, lo)) return "서울";
  const c = await xbCity0(env, d, la, lo); if (c) return c;
  if (la > 37.43 && la < 37.70 && lo > 126.80 && lo < 127.18) return "서울";
  // s510: 도시를 못 찾아도 가까운(15km 안) 터미널의 도시로 — 빈 답은 고속·시외버스가 통째로 사라지는 원인이었어요
  const n = XBP.map((x) => [x[0], Math.hypot((x[2] - la) * 111, (x[3] - lo) * 88.5)]).sort((p, q) => p[1] - q[1])[0]; return n[1] < 15 ? n[0] : "";
}
async function xbCity0(env, d, la, lo) {
  const ck = `xbc3:${la.toFixed(3)}:${lo.toFixed(2)}`;
  try { await d.prepare(`DELETE FROM rtcache WHERE k=?1 AND (v LIKE '{"c":""%')`).bind(ck).run(); } catch (e) {}   // s510: 예전에 30일 저장된 「도시 없음」은 버리고 다시 찾아요
  const r = await rtCached(d, ck, 30 * 86400e3, async () => {
    let cc = "";
    // v105: 목록 첫 줄이 아니라 가장 가까운 정류장들(최대 5곳) 중 가장 많은 도시로 — 부산역 근처가 김해로 잡히던 문제
    try {
      const rows = itemsOf(await tagoAny(env, "BusSttnInfoInqireService/getCrdntPrxmtSttnList", { gpsLati: la.toFixed(6), gpsLong: lo.toFixed(6), numOfRows: "30" }))
        .filter((x) => x.citycode).map((x) => ({ c: String(x.citycode), d: Math.hypot((+x.gpslati - la) * 111, (+x.gpslong - lo) * 88) })).sort((p, q) => p.d - q.d).slice(0, 5);
      const cnt = {}; rows.forEach((x, i) => { cnt[x.c] = (cnt[x.c] || 0) + (i === 0 ? 1.5 : 1); });
      cc = Object.keys(cnt).sort((p, q) => cnt[q] - cnt[p])[0] || "";
    } catch (e) {}
    // s483: 정류장 조회가 실패하면 주소(역지오코딩)로 도시를 찾고, 그것도 안 되면 저장하지 않아요(예전엔 빈 값을 30일 저장해서 그 동네는 고속버스가 계속 안 나왔어요)
    const nmOf = async () => { const cs = await rtCached(d, "xbcity", 30 * 86400e3, async () => ({ m: Object.fromEntries(itemsOf(await tagoAny(env, "BusSttnInfoInqireService/getCtyCodeList", {})).map((x) => [String(x.citycode), String(x.cityname || "")])) })); return (cs.m || {})[cc] || ""; };
    const cn = cc ? await nmOf() : ""; if (cn) return { c: cn, cc };
    { try { const g = await (await rgeoApi(new Request("https://x/rgeo"), env, new URL(`https://x/rgeo?lat=${la}&lon=${lo}`))).json(), w = String((g && (g.parcel || g.road)) || "").trim().split(/\s+/); const c = /(특별시|광역시|특별자치시)$/.test(w[0] || "") ? w[0] : /[시군]$/.test(w[1] || "") ? w[1] : ""; if (c) return { c }; } catch (e) {} }
    throw new Error("city");
  });
  return stemOf(r.c);
}
function xbPick(list, stem, max) {
  if (!stem) return [];
  const re = stem === "서울" ? /서울|센트럴시티|상봉/ : new RegExp("^" + stem.replace(/[^가-힣A-Za-z0-9]/g, ""));
  const L = list.filter((t) => re.test(t.n) || (t.c && stemOf(t.c) === stem)); if (stem !== "서울") return L.slice(0, max);
  const rk = (n) => { const i = [/서울경부/, /센트럴/, /^동서울/, /서울남부|남부터미널/, /상봉/].findIndex((r) => r.test(n)); return i < 0 ? 9 : i; };   // s510: 목록 순서대로 넷만 골라 동서울·남부가 빠지던 것 → 큰 터미널부터
  const seen = new Set(); return L.sort((a, b) => rk(a.n) - rk(b.n)).filter((t) => !seen.has(t.id) && seen.add(t.id)).slice(0, max);
}
async function xbttGet(env, d, kd, a, b, ymd) {
  return rtCached(d, `xbtt:${kd}:${a.id}:${b.id}:${ymd}`, 20 * 3600e3, async () => {
      const rows = itemsOf(await tagoX(env, XB[kd].svc, XB[kd].tt, { depTerminalId: a.id, arrTerminalId: b.id, depPlandTime: ymd, numOfRows: "300" }));
      return { raw: rows[0] || null, r: rows.map((x) => ({ k: kd, dep: String(x.depplandtime || "").slice(0, 12), arr: String(x.arrplandtime || "").slice(0, 12), g: String(x.gradenm || ""), fare: +(x.charge || x.adultcharge || 0) || 0, a: String(x.depplacenm || a.n), b: String(x.arrplacenm || b.n) })) };
    });
}
// v477: 🚍 터미널 위치 — 시간표 API엔 좌표가 없어서 브이월드 장소 검색으로 찾아요(90일 저장). 출발지·도착지에서 45km 안의 「터미널·정류장」만
async function xbPos(env, d, name, kd, pts) {
  const base = xbBase(name); if (!base) return null;
  const near = (y, x) => Math.min(...pts.map((p) => Math.hypot((p[0] - y) * 111, (p[1] - x) * 88.5)));
  try { const pf = kd === "exp" ? "e" : "s", al = XB_ALIAS[base], o = (await xbOsm()).filter((x) => (x[0] === base || x[0] === al) && near(x[2], x[3]) < 45).sort((a, b) => ((b[0] === base) - (a[0] === base)) || ((b[1] === pf) - (a[1] === pf)) || near(a[2], a[3]) - near(b[2], b[3]))[0]; if (o) return [+o[2].toFixed(5), +o[3].toFixed(5)]; } catch (e) {}   // s512
  const fx = XBP.filter((x) => x[0] === base && near(x[2], x[3]) < 45).sort((a, b) => (b[1] === (kd === "exp" ? "e" : "s")) - (a[1] === (kd === "exp" ? "e" : "s")))[0]; if (fx) return [fx[2], fx[3]];
  if (!env.VWORLD_KEY) return null;
  const v = await rtCached(d, `xbpos2:${kd}:${base}:${pts[0][0].toFixed(0)}`, 90 * 86400e3, async () => {
    for (const q of (kd === "exp" ? ["고속버스터미널", "종합버스터미널", "공용버스터미널", "시외버스터미널", "버스터미널"] : ["시외버스터미널", "종합버스터미널", "공용버스터미널", "공영버스터미널", "버스터미널", "버스정류장"]).map((s) => base + s)) {
      const j = await (await addrApi(new Request("https://x/addr"), env, new URL("https://x/addr?q=" + encodeURIComponent(q)))).json(); if (!j.ok) throw new Error(j.why || "addr");
      const h = (j.items || []).find((x) => x.t === "p" && /터미널|정류장|정류소/.test(x.n) && !/여객선|화물|주차|택시|약국|식당|편의점|모텔|호텔|사거리/.test(x.n) && x.n.replace(/\s/g, "").includes(base) && near(x.y, x.x) < 45);
      if (h) return { p: [+h.y.toFixed(5), +h.x.toFixed(5)], n: h.n };
    }
    return { p: null };
  });
  if (v.p === null && v.age > 86400) try { await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind(`xbpos2:${kd}:${base}:${pts[0][0].toFixed(0)}`).run(); } catch (e) {}   // s510: 「못 찾음」은 하루만
  return v.p || null;
}
async function interBusApi(req, env, url, ctx) {
  const cap = capMs(ctx);
  const d = await db(env);
  if (!d) return NO_DB();
  const pt = (s) => { const m = /^(3[3-8]\.\d+),(12[4-9]\.\d+|13[01]\.\d+)$/.exec(s || ""); return m ? [+m[1], +m[2]] : null; };
  const A = pt(url.searchParams.get("a")), B = pt(url.searchParams.get("b"));
  if (!A || !B) return J({ ok: false, error: "a,b" }, 400);
  if (!env.BUS_KEY) return J({ ok: false, error: "no_key" }, 200);
  const k = kstNow(), p2 = (n) => String(n).padStart(2, "0");
  const td = `${k.getUTCFullYear()}${p2(k.getUTCMonth() + 1)}${p2(k.getUTCDate())}`, nowHm = p2(k.getUTCHours()) + p2(k.getUTCMinutes());
  // v470: d=YYYYMMDD(오늘~14일 뒤) · t=HHMM — 정한 날짜·시각 뒤의 버스. 없으면 예전처럼 오늘 지금 이후
  const qd = url.searchParams.get("d") || "", qt = url.searchParams.get("t") || "", far = new Date(k.getTime() + 14 * 86400e3), mx = `${far.getUTCFullYear()}${p2(far.getUTCMonth() + 1)}${p2(far.getUTCDate())}`;
  if ((qd && (!/^20\d{6}$/.test(qd) || qd < td || qd > mx)) || (qt && !/^([01]\d|2[0-3])[0-5]\d$/.test(qt))) return J({ ok: false, error: "d,t" }, 400);
  const ymd = qd || td, nowS = ymd + (ymd === td ? (qt > nowHm ? qt : nowHm) : qt || "0000");
  const cty = async (P) => { const c = await cap(xbCity(env, d, ...P), 3000); return typeof c === "string" ? c : ""; };   // s512: 도시 이름이 늦거나 없어도 가까운 터미널로 찾아요
  let [ca, cb, na, nb] = await Promise.all([cty(A), cty(B), xbNear(...A, 28), xbNear(...B, 28)]);
  const ca0 = ca, cb0 = cb, PA = [], PB = [], nn = (M) => ([...M].sort((x, y) => x[1] - y[1])[0] || [""])[0]; ca = ca || nn(na); cb = cb || nn(nb);
  if (!ca || !cb || (ca === cb && url.searchParams.get("local") !== "1")) return J({ ok: true, ca, cb, list: [], why: !ca || !cb ? "city" : "same" });   // v385: 지방(local=1)은 같은 시·군 안 터미널끼리(읍·면 시외버스)도
  const dbg = url.searchParams.get("dbg") === "1", info = { ca, cb }, list = [];
  let part = false, est = false;
  await Promise.all(["exp", "sub"].map(async (kd) => {   // s483: 고속·시외를 동시에, 터미널 쌍마다 시간제한
    const T = await xbTerms(env, d, kd);
    if (!T.t) { info[kd] = "목록 실패: " + (T.err || ""); part = true; return; }
    const ta = xbPick2(T.t, ca, na), tb = xbPick2(T.t, cb, nb); ta.forEach((x) => PA.push(xbBase(x.n))); tb.forEach((x) => PB.push(xbBase(x.n)));
    info[kd] = { n: T.t.length, a: ta.map((x) => x.n + "/" + x.id), b: tb.map((x) => x.n + "/" + x.id) };
    const pairs = ta.flatMap((a) => tb.filter((b) => b.id !== a.id).map((b) => [a, b])).slice(0, 15);
    const res = await Promise.all(pairs.map(async ([a, b]) => { const pr = `xbtt:${kd}:${a.id}:${b.id}:`, h0 = await d.prepare(`SELECT 1 FROM rtcache WHERE k=?1`).bind(pr + ymd).first().catch(() => null), o0 = h0 ? null : await oldTT(d, pr, ymd, (w) => w.r); const v = await cap(preBus(env, d, kd, a, b, ymd), o0 ? 1500 : 9000); if (v.r) return v; if (o0) { est = true; return { r: o0.rows, est: o0.est }; } part = true;   // s492: 최근 같은 요일 시간표가 있으면 1.5초만 기다리고, 오늘 것은 뒤에서 받아 다음부터 써요
      const o = await oldTT(d, `xbtt:${kd}:${a.id}:${b.id}:`, ymd, (w) => w.r); return o ? { r: o.rows, est: o.est, err: v.err } : v; }));
    res.forEach((r, i) => { (r.r || []).forEach((x) => list.push({ ...x, ai: pairs[i][0].id, bi: pairs[i][1].id })); if (dbg) (info[kd].pairs = info[kd].pairs || []).push({ p: pairs[i][0].n + ">" + pairs[i][1].n, n: (r.r || []).length, err: r.err || null, raw: r.raw || null }); });
  }));
  // 같은 차가 여러 터미널(김해·김해장유)을 들르면 한 줄로 합쳐요
  const g = new Map();
  list.filter((x) => x.dep.length >= 12 && x.dep >= nowS).forEach((x) => { const s = x.k + x.dep + x.a + x.g + x.fare; const o = g.get(s);
    if (!o) g.set(s, { ...x, bs: [x.b] }); else { if (!o.bs.includes(x.b)) o.bs.push(x.b); if (x.arr && (!o.arr || x.arr < o.arr)) o.arr = x.arr; } });
  const out = [...g.values()].map((x) => ({ ...x, b: x.bs.join("·"), bs: undefined })).sort((x, y) => (x.dep < y.dep ? -1 : x.dep > y.dep ? 1 : 0)).slice(0, qd ? 120 : 40);
  const pos = {}, nm = new Map(); out.forEach((x) => { nm.set("a" + x.a, [x.a, x.k, A]); String(x.b).split("·").forEach((b) => nm.set("b" + b, [b, x.k, B])); });
  await Promise.all([...nm.values()].slice(0, 10).map(async ([n, kd, pt]) => { try { const p = await cap(xbPos(env, d, n, kd, [pt]), 4000); if (Array.isArray(p)) pos[n] = p; } catch (e) {} }));   // v477
  // s513: 제목은 실제로 목록에 나온 터미널 이름으로(「서울 → 한기대셔틀」 「음성 → 서울」인데 안성 버스가 나오던 것)
  const lab = (c0, c, names, P) => { if (c === "서울") return c; const U = [...new Set(names.flatMap((n) => String(n).split("·")).map(xbBase))].filter(Boolean); return U.length ? U.sort((x, y) => (y === c0) - (x === c0)).slice(0, 2).join("·") : c0 || P[0] || c; };
  ca = lab(ca0, ca, out.map((x) => x.a), PA); cb = lab(cb0, cb, out.map((x) => x.b), PB);
  return J({ ok: true, ca, cb, d: ymd, list: out, pos, ...(part ? { part: true } : {}), ...(est ? { est: true } : {}), ...(dbg ? { info } : {}) }, 200, part || est ? "no-store" : "public, max-age=300");
}

// ---- v93: 인천 버스 보강 — 인천광역시 도착정보(getAllRouteBusArrivalList) + 버스노선(getBusRouteId: 노선 ID→번호, 30일 저장) ----
// TAGO 인천 정류장 ID는 "ICB" + 인천 정류소 ID라서 그대로 바꿔 써요. 혼잡도·막차·저상 정보를 더해요.
const xmlItems = (t, tag) => [...t.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => { const o = {}; for (const x of m[1].matchAll(/<([A-Z_a-z]+)>([^<]*)<\/\1>/g)) o[x[1]] = x[2].trim(); return o; });
const icId = (v) => String(v || "").replace(/^3(?=\d{8}$)/, "1");   // s491: 인천시 API는 1로 시작하는 공식 번호를 써요
async function icRouteNo(env, d, rid) {
  rid = icId(rid);
  const r = await rtCached(d, "icr:" + rid, 30 * 86400e3, async () => {
    const t = await (await fetch(`https://apis.data.go.kr/6280000/busRouteService/getBusRouteId?serviceKey=${encodeURIComponent(env.BUS_KEY)}&pageNo=1&numOfRows=1&routeId=${rid}`, { signal: AbortSignal.timeout(5000) })).text();
    const o = xmlItems(t, "itemList")[0];
    if (!o) throw new Error("ic_route");
    return { no: o.ROUTENO || "", a: o.ORIGIN_BSTOPNM || "", b: o.DEST_BSTOPNM || "", f: o.FBUS_DEPHMS || "", l: o.LBUS_DEPHMS || "", gap: o.MIN_ALLOCGAP && o.MAX_ALLOCGAP ? `${o.MIN_ALLOCGAP}~${o.MAX_ALLOCGAP}` : "" };
  });
  return r.no ? r : null;
}
// s489: GET /icinfo → 인천 노선별 [종류, 배차 짧을 때, 배차 길 때, 첫차, 막차]. 앱에 넣은 인천 노선망 파일(net/ic.json)엔 배차가 없어서, 저장해 둔 인천시·국토부 노선 정보에서 모아요
//   아직 안 받아 둔 노선은 한 번에 90개까지 뒤에서 채워요(노선마다 30일에 한 번이라 357번으로 끝). 30분마다 다시 모아요
async function icInfoApi(env, ctx) {
  const d = await db(env);
  if (!d) return NO_DB();
  const v = await rtCached(d, "icinfo", 30 * 60e3, async () => {
    const t = {}, have = new Set(), hm = (s) => (/^\d{3,6}$/.test(s || "") ? String(s).padStart(4, "0").replace(/^(\d\d)(\d\d).*/, "$1:$2") : "");
    const scan = async (a, b, f) => { let c = a; for (let i = 0; i < 12; i++) { const L = (await d.prepare(`SELECT k, at, v FROM rtcache WHERE k>?1 AND k<?2 ORDER BY k LIMIT 1000`).bind(c, b).all()).results || []; L.forEach((w) => { try { f(w, JSON.parse(w.v)); } catch (e) {} }); if (L.length < 1000) break; c = L[L.length - 1].k; } };
    await scan("tinfo2:23:ICB", "tinfo2:23:ICC", (w, o) => { const I = o.info || {}; t[icId(w.k.slice(13))] = [String(o.type || "").replace(/버스$/, ""), +o.hw || 0, 0, I.f1 || "", I.l1 || ""]; });
    await scan("icr:", "icr;", (w, o) => { const id = icId(w.k.slice(4)); if (!o.no) return; if (Date.now() - w.at < 30 * 86400e3) have.add(id); const p = t[id] || ["", 0, 0, "", ""], g = (String(o.gap || "").match(/\d+/g) || []).map(Number).filter((x) => x > 0 && x < 600); t[id] = [p[0], g[0] || p[1], g[1] || g[0] || p[1], hm(o.f) || p[3], hm(o.l) || p[4]]; });
    await scan("tvia:23:ICB", "tvia:23:ICC", (w, o) => (o.r || []).forEach((x) => { const id = icId(String(x.rid || "").replace(/^ICB/, "")); if (!x.type || !/^\d+$/.test(id)) return; const p = t[id] = t[id] || ["", 0, 0, "", ""]; p[0] = p[0] || String(x.type).replace(/버스$/, ""); }));
    if (env.BUS_KEY && ctx) ctx.waitUntil((async () => {
      const j = await (await fetch("https://durumap.com/net/ic.json", { cf: { cacheTtl: 21600, cacheEverything: true }, signal: AbortSignal.timeout(8000) })).json(), Q = (j.r || []).map((x) => String(x[0])).filter((x) => /^\d+$/.test(x) && !have.has(x)).slice(0, 90);
      let bad = 0; const run = async () => { while (Q.length && bad < 6) { const r = await icRouteNo(env, d, Q.shift()).catch(() => null); if (!r) bad++; } };
      await Promise.all([run(), run(), run(), run()]);
    })().catch(() => {}));
    return { t };
  });
  return J({ ok: !!v.t, t: v.t || {} }, 200, "public, max-age=1800");
}
async function icArrivals(env, d, bstop) {
  bstop = icId(bstop);
  const v = await rtCached(d, "icarr:" + bstop, 30e3, async () => {
    const t = await (await fetch(`https://apis.data.go.kr/6280000/busArrivalService/getAllRouteBusArrivalList?serviceKey=${encodeURIComponent(env.BUS_KEY)}&pageNo=1&numOfRows=100&bstopId=${bstop}`, { signal: AbortSignal.timeout(5000) })).text();
    return { rows: xmlItems(t, "itemList") };
  });
  const rows = v.rows || [];
  const ids = [...new Set(rows.map((x) => x.ROUTEID).filter(Boolean))].slice(0, 30);
  const info = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await icRouteNo(env, d, id).catch(() => null)])));
  const CG = { 1: "여유", 2: "보통", 3: "혼잡", 4: "매우혼잡" }, hm = (s) => (s && s.length >= 3 ? s.padStart(4, "0").replace(/(\d\d)(\d\d)/, "$1:$2") : "");
  const g = new Map();
  rows.forEach((x) => { const I = info[x.ROUTEID]; if (!I) return; const o = g.get(x.ROUTEID) || { rid: "ICB" + x.ROUTEID, no: I.no, type: "인천", dir: I.b || "", first: hm(I.f), last: hm(I.l), gap: I.gap, a: [] };
    o.a.push({ msg: "", sec: +x.ARRIVALESTIMATETIME || null, n: +x.REST_STOP_COUNT || null, plate: String(x.BUS_NUM_PLATE || "").slice(-4), low: x.LOW_TP_CD === "1", cg: CG[x.CONGESTION] || "", last: x.LASTBUSYN === "1", seat: icSeat(x.REMAIND_SEAT, icSeated(I.no)) }); g.set(x.ROUTEID, o); });
  return [...g.values()].map((o) => ({ ...o, a: o.a.sort((p, q) => (p.sec || 1e9) - (q.sec || 1e9)).slice(0, 2) }));
}
// ---- v91: 전국 시내버스 (국토교통부 TAGO 정류소·도착·노선·위치 · BUS_KEY) ----
async function tagoAny(env, path, params, _sw) {
  if (!env.BUS_KEY) throw new Error("no_key");
  const q = new URLSearchParams({ _type: "json", numOfRows: "200", pageNo: "1", ...params });
  const j = await tagoGet(env, path, q);
  const h = j && j.response && j.response.header;
  if (h && h.resultCode && h.resultCode !== "00") throw new Error(`TAGO ${h.resultCode} ${h.resultMsg || ""}`);
  // s491: 인천 정류장·노선 번호는 국토부 자료에서 첫 숫자가 1 또는 3(ICB165000120 · ICB365000120) — 앱은 인천시 공식 번호(1)로 물으니, 비어 있으면 다른 쪽으로 한 번 더
  { const b = j && j.response && j.response.body, k = ["nodeId", "nodeid", "routeId"].find((x) => /^ICB[13]\d{8}$/.test(String((params || {})[x] || "")));
    if (k && !_sw && !(b && b.items && +b.totalCount > 0)) { const v = String(params[k]); return tagoAny(env, path, { ...params, [k]: "ICB" + (v[3] === "1" ? "3" : "1") + v.slice(4) }, 1).catch(() => j); } }
  return j;
}
// ---- v206: 🏝 제주 버스 — 제주 BIS(키 없음) 실시간 도착 + 형이 받은 시간표(jeju_tt.json)로 다음 출발 ----
// ③ bus.jeju.go.kr/api (JSON) 먼저, 안 되면 ② busopen.jeju.go.kr/OpenAPI (XML). 시간표는 durumap.com/jeju_tt.json(6시간 저장)
const JJ_API = "http://bus.jeju.go.kr/api", JJ_BIS = "http://busopen.jeju.go.kr/OpenAPI/service/bis";
const jjXml = (t) => [...t.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => { const o = {}; for (const x of m[1].matchAll(/<(\w+)>([^<]*)<\/\1>/g)) o[x[1]] = x[2].trim(); return o; });
async function jjText(u) { const r = await fetch(u, { headers: { "User-Agent": "durumap/1.0" } }); if (!r.ok) throw new Error("jeju " + r.status); return await r.text(); }
const jjSid = (n) => { const m = /(40[56]\d{6})$/.exec(String(n || "")); return m ? m[1] : ""; };
const jjIn = (c, n) => String(c) === "39" || /^JJB/i.test(String(n || ""));
async function jjRouteMap(d) {   // BIS routeId → 번호·방면 (7일)
  return await rtCached(d, "jjroutes", 7 * 86400e3, async () => {
    const m = {};
    try { const j = JSON.parse(await jjText(`${JJ_API}/searchBusRouteList.do`)); (Array.isArray(j) ? j : findRows(j, "ROUTE_ID") || []).forEach((x) => { m[String(x.ROUTE_ID)] = [String(x.ROUTE_NUM || ""), String(x.ROUTE_SUB_NM || "")]; }); } catch (e) { }
    if (!Object.keys(m).length) jjXml(await jjText(`${JJ_BIS}/Bus`)).forEach((x) => { if (x.useYn !== "N") m[x.routeId] = [x.routeNum || x.routeNm, x.routeSubNm || ""]; });
    if (!Object.keys(m).length) throw new Error("jeju routes empty");
    return { m };
  });
}
async function jjArr(env, d, sid) {
  const v = await rtCached(d, "jjarr:" + sid, 20e3, async () => {
    let rows = [];
    try {
      const j = JSON.parse(await jjText(`${JJ_API}/searchArrivalInfoList.do?station_id=${sid}`));
      rows = (Array.isArray(j) ? j : findRows(j, "ROUTE_ID") || []).map((x) => ({ rid: String(x.ROUTE_ID), no: String(x.ROUTE_NUM || x.ROUTE_ID), dir: String(x.ROUTE_SUB_NM || ""), sec: x.PREDICT_TRAV_TM != null ? +x.PREDICT_TRAV_TM * 60 : null, n: +x.REMAIN_STATION || null, low: x.LOW_PLATE_TP === "Y" }));
    } catch (e) {
      const rm = (await jjRouteMap(d)).m || {};
      rows = jjXml(await jjText(`${JJ_BIS}/BusArrives?station=${sid}`)).map((x) => { const r = rm[x.routeId] || [x.routeId, ""]; return { rid: String(x.routeId), no: r[0], dir: r[1], sec: x.predictTravTm !== "" ? +x.predictTravTm * 60 : null, n: +x.leftStation || null, low: false }; });
    }
    const g = new Map();
    rows.forEach((x) => { const k = x.no + "|" + x.dir; const o = g.get(k) || { rid: x.rid, no: x.no, type: "", dir: x.dir, a: [] }; o.a.push({ msg: "", sec: x.sec, n: x.n, low: x.low }); g.set(k, o); });
    return { items: [...g.values()].map((o) => ({ ...o, a: o.a.sort((p, q) => (p.sec ?? 1e9) - (q.sec ?? 1e9)).slice(0, 2) })) };
  });
  return v.items || [];
}
let JJTT = null, JJTT_AT = 0;
async function jjTT() {
  if (JJTT && Date.now() - JJTT_AT < 6 * 3600e3) return JJTT;
  const r = await fetch("https://durumap.com/jeju_tt.json", { cf: { cacheTtl: 21600, cacheEverything: true } });
  if (!r.ok) throw new Error("jeju_tt " + r.status);
  JJTT = (await r.json()).routes || {}; JJTT_AT = Date.now(); return JJTT;
}
const jjNorm = (s) => String(s || "").replace(/버스터미널/g, "터미널").replace(/\([^)]*\)|\[[^\]]*\]/g, "").replace(/환승정류장|정류장|정류소|\d+$/g, "").replace(/[\s·.,\-]/g, "").replace(/^(제주)?국제공항\d*$/, "공항");   // s493: 시간표의 「공항」 = 정류장 「제주국제공항2」
// 정류장 이름으로 시간표의 다음 출발(최대 2개). 토·일은 휴일표, 평일은 평일표, 'all'은 늘
function jjNext(TT, name, now) {
  const k = jjNorm(name); if (k.length < 2) return {};
  const kst = new Date(now + 9 * 3600e3), wk = kst.getUTCDay(), hol = wk === 0 || wk === 6, nowM = kst.getUTCHours() * 60 + kst.getUTCMinutes();
  const out = {};
  for (const [no, sheets] of Object.entries(TT)) {
    const hasDay = sheets.some((s) => s.day !== "all");
    const ts = [];
    for (const s of sheets) {
      if (hasDay && s.day !== "all" && (s.day === "holiday") !== hol) continue;
      const i = s.stops.findIndex((x) => { const y = jjNorm(x); return y === k || (y.length >= 3 && k.length >= 3 && (y.startsWith(k) || k.startsWith(y))); });
      if (i < 0 || i === s.stops.length - 1) continue;
      for (const t of s.trips) { const v = t[i]; if (!v) continue; let m = +v.slice(0, 2) * 60 + +v.slice(3, 5); const f = t.find(Boolean); if (f && m < 240 && +f.slice(0, 2) >= 18) m += 1440; for (const mm of [m, m + 1440]) if (mm >= nowM && mm - nowM <= 240) ts.push({ m: mm, to: s.stops[s.stops.length - 1] }); }
    }
    // 같은 정류장에 양방향이 섞여 있어서 종점(방면)별로 따로
    const by = new Map(); ts.sort((a, b) => a.m - b.m).forEach((x) => { const a = by.get(x.to) || []; if (!a.some((y) => y.m === x.m)) a.push(x); by.set(x.to, a); });
    for (const [to, a] of by) out[no + "|" + to] = { no, to, t: a.slice(0, 2).map((x) => `${String(Math.floor(x.m / 60) % 24).padStart(2, "0")}:${String(x.m % 60).padStart(2, "0")}`), w: a.slice(0, 2).map((x) => x.m - nowM) };
  }
  return out;
}
const jjNo = (s) => String(s || "").replace(/\s/g, "").replace(/번$/, "").replace(/\(.*$/, "");
async function jjMerge(env, d, n, nm, items) {
  const sid = jjSid(n); let live = [];
  if (sid) { try { live = await jjArr(env, d, sid); } catch (e) { } }
  const has = new Set(items.map((x) => jjNo(x.no)));
  items = items.concat(live.filter((x) => !has.has(jjNo(x.no))));
  if (nm) {
    try {
      const nx = Object.values(jjNext(await jjTT(), nm, Date.now())).sort((a, b) => a.w[0] - b.w[0]);
      const used = new Set();
      items = items.map((x) => { const t = nx.find((y) => y.no === jjNo(x.no)); if (!t) return x; used.add(t); return { ...x, tt: t.t, ttw: t.w, ttto: t.to }; });
      nx.filter((t) => !used.has(t)).slice(0, 20).forEach((t) => items.push({ rid: "", no: t.no, type: "", dir: t.to, a: [], tt: t.t, ttw: t.w, ttto: t.to }));
    } catch (e) { }
  }
  return items;
}
async function jjArrApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const sid = jjSid(url.searchParams.get("st")), nm = clean(url.searchParams.get("nm"), 40);
  if (!sid && !nm) return J({ ok: false, error: "st|nm" }, 400);
  return J({ ok: true, items: await jjMerge(env, d, sid, nm, []) }, 200, "public, max-age=15");
}
async function jjStopsApi(req, env, url) {   // 제주 정류소 전체(ID·이름·좌표) — 길찾기용, 7일 저장
  const d = await db(env); if (!d) return NO_DB();
  const v = await rtCached(d, "jjstops", 7 * 86400e3, async () => {
    const s = jjXml(await jjText(`${JJ_BIS}/Station`)).filter((x) => x.useYn !== "N" && +x.localY > 33 && +x.localX > 126).map((x) => [x.stationId, x.stationNm, +(+x.localY).toFixed(6), +(+x.localX).toFixed(6), x.dirTp && x.dirTp !== "null" ? x.dirTp : ""]);
    if (s.length < 500) throw new Error("jeju stations " + s.length);
    return { s };
  });
  if (!v.s) return J({ ok: false, error: "lookup", why: v.err }, 502);
  return J({ ok: true, n: v.s.length, s: v.s, age: v.age || 0 }, 200, "public, max-age=86400");
}
// ---- v207: 🏝 제주 버스 바로 가는 노선 찾기 — 출발·도착 500m 안 정류장을 함께 지나는 노선(제주 BIS) + 시간표로 출발 시각 ----
// 시간표는 주요 정류장만 적혀 있어서, 노선 정류장(기점부터 거리 ROUTE_DIST)에 시간표 정류장 이름을 맞춰 거리-시각을 이어 그려 타는 정류장 시각을 추정해요
let JJS = null, JJS_AT = 0;
async function jjStops(d) {
  if (JJS && Date.now() - JJS_AT < 6 * 3600e3) return JJS;
  const v = await rtCached(d, "jjstops", 7 * 86400e3, async () => {
    const s = jjXml(await jjText(`${JJ_BIS}/Station`)).filter((x) => x.useYn !== "N" && +x.localY > 33 && +x.localX > 126).map((x) => [x.stationId, x.stationNm, +(+x.localY).toFixed(6), +(+x.localX).toFixed(6), x.dirTp && x.dirTp !== "null" ? x.dirTp : ""]);
    if (s.length < 500) throw new Error("jeju stations " + s.length);
    return { s };
  });
  if (!v.s) throw new Error(v.err || "jeju stations");
  JJS = { s: v.s, m: new Map(v.s.map((x) => [x[0], x])) }; JJS_AT = Date.now(); return JJS;
}
const jjArr0 = (j) => Array.isArray(j) ? j : (findRows(j, "ROUTE_ID") || []);
async function jjViaRoutes(d, sid) {
  const v = await rtCached(d, "jjsr:" + sid, 7 * 86400e3, async () => ({ r: jjArr0(JSON.parse(await jjText(`${JJ_API}/searchRouteByStationList.do?station_id=${sid}`))).map((x) => [String(x.ROUTE_ID), String(x.ROUTE_NUM || ""), String(x.ROUTE_SUB_NM || ""), String(x.DST_NM || "")]) }));
  return v.r || [];
}
async function jjRouteStops(d, rid) {
  const v = await rtCached(d, "jjrs:" + rid, 7 * 86400e3, async () => {
    const r = jjArr0(JSON.parse(await jjText(`${JJ_API}/searchBusRouteStationList.do?route_id=${rid}`))).map((x) => [+x.STATION_ORD, String(x.STATION_ID), String(x.STATION_NM || ""), +x.ROUTE_DIST || 0]).sort((a, b) => a[0] - b[0]);
    if (!r.length) throw new Error("no stops");
    return { r };
  });
  return v.r || [];
}
// 노선 정류장 rs([ord,id,nm,dist]) 기준으로 시간표 출발 시각(분) 추정: 타는 곳 거리 da, 내리는 곳 거리 db
function jjDeps(sheets, rs, da, db, hol) {
  const hasDay = sheets.some((s) => s.day !== "all"), out = [];
  for (const s of sheets) {
    if (hasDay && s.day !== "all" && (s.day === "holiday") !== hol) continue;
    let last = -1; const mp = [];   // 시간표 칸 k → 노선 위 거리 (순서대로만)
    s.stops.forEach((nm, k) => { const kn = jjNorm(nm); if (kn.length < 2) return;
      for (let i = last + 1; i < rs.length; i++) { const y = jjNorm(rs[i][2]); if (y === kn || (y.length >= 3 && kn.length >= 3 && (y.startsWith(kn) || kn.startsWith(y)))) { mp.push([k, rs[i][3]]); last = i; return; } } });
    if (mp.length < 2) continue;
    const lo = mp[0][1], hi = mp[mp.length - 1][1];
    if (da < lo - 3000 || db > hi + 3000) continue;   // 이 시간표가 다루는 구간 밖(반대 방향·다른 계통)
    for (const t of s.trips) {
      const pts = mp.map(([k, dd]) => { const v = t[k]; if (!v) return null; let m = +v.slice(0, 2) * 60 + +v.slice(3, 5); return [dd, m]; }).filter(Boolean);
      if (pts.length < 2) continue;
      for (let i = 1; i < pts.length; i++) if (pts[i][1] < pts[i - 1][1] - 600) pts[i][1] += 1440;   // 자정 넘김
      const at = (x) => { let a = pts[0], b = pts[1]; for (let i = 1; i < pts.length; i++) { a = pts[i - 1]; b = pts[i]; if (x <= b[0]) break; }
        if (b[0] === a[0]) return a[1]; return a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]); };
      if (da < pts[0][0] - 3000 || da > pts[pts.length - 1][0] + 3000) continue;
      const ta = at(da), tb = at(db);
      if (tb > ta) out.push([Math.round(ta), Math.round(tb)]);
    }
  }
  const seen = new Set(); return out.sort((a, b) => a[0] - b[0]).filter((x) => { const k = x[0]; if (seen.has(k)) return false; seen.add(k); return true; });
}
// v283: 🏝 제주 구간 공유표(이름 기준) — 제주 BIS 정류장 ID는 TAGO 번호와 달라서, 제주 기록 노선(TAGO 39)의 최근 45분 실측을
//   「정류장 이름(방향 [동]·[서] 포함) → 다음 정류장 이름」 구간으로 모아요. /jjroute가 「지금 출발」 소요 계산에 빌려 써요. 3분 저장
const jjNmKey = (n) => String(n || "").replace(/\s|[.·]/g, "");
async function corSegJeju(env, d) {
  const now = kstNow(), day = kstDay(now), tmin = now.getUTCHours() * 60 + now.getUTCMinutes();
  return await rtCached(d, "corsegjj", 3 * 60e3, async () => {
    const jj = new Set(troutesOf(env).filter((r) => String(r.city).split("|").includes("39")).map((r) => r.name));
    const ST = new Map();
    for (const r of (await d.prepare(`SELECT k, v FROM rtcache WHERE (k>='trt:' AND k<'trt;')`).all()).results || []) { const nm = r.k.slice(4); if (!jj.has(nm)) continue; let o = null; try { o = JSON.parse(r.v); } catch (e) {} if (o && o.st) ST.set(nm, new Map(o.st.map((x) => [+x[0], jjNmKey(x[2])]))); }
    if (!ST.size) return { seg: {} };
    const ph = [...ST.keys()].map(() => "?").join(",");
    const { results } = await d.prepare(`SELECT route, t, v FROM glog WHERE day=? AND t>=? AND route IN (${ph})`).bind(day, tmin - 45, ...ST.keys()).all();
    const tr = new Map();
    for (const r of results || []) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} for (const x of a) { const k = r.route + "\u0001" + String(x[0]); (tr.get(k) || tr.set(k, []).get(k)).push([r.t, +x[1]]); } }
    const per = new Map();
    for (const [k, pts] of tr) { const M = ST.get(k.split("\u0001")[0]); pts.sort((a, b) => a[0] - b[0]);
      for (let i = 1; i < pts.length; i++) { const [t1, o1] = pts[i - 1], [t2, o2] = pts[i], dt = t2 - t1, dn = o2 - o1; if (dt <= 0 || dt > 8 || dn < 1 || dn > 8) continue;
        for (let o = o1; o < o2; o++) { const a = M.get(o), b = M.get(o + 1); if (!a || !b || a === b) continue; const key = a + ">" + b; (per.get(key) || per.set(key, []).get(key)).push(dt / dn); } } }
    const seg = {}; for (const [k, a] of per) { a.sort((x, y) => x - y); seg[k] = [Math.round(a[a.length >> 1] * 100) / 100, a.length]; }
    return { seg };
  });
}
async function jjRouteApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const n = (k) => +url.searchParams.get(k), sx = n("sx"), sy = n("sy"), ex = n("ex"), ey = n("ey");
  const inJ = (y, x) => y > 33.1 && y < 33.6 && x > 126.1 && x < 127.0;
  if (!inJ(sy, sx) || !inJ(ey, ex)) return J({ ok: false, error: "jeju" }, 400);
  const kst = new Date(Date.now() + 9 * 3600e3);
  const m0 = url.searchParams.has("m") ? n("m") : kst.getUTCHours() * 60 + kst.getUTCMinutes();
  const hol = url.searchParams.has("hol") ? url.searchParams.get("hol") === "1" : [0, 6].includes(kst.getUTCDay());
  let S; try { S = await jjStops(d); } catch (e) { return J({ ok: false, error: "stops", why: String(e.message || e) }, 502); }
  const near = (y, x) => S.s.map((s) => ({ s, dist: Math.hypot((s[2] - y) * 111000, (s[3] - x) * 93000) })).filter((o) => o.dist <= 600).sort((a, b) => a.dist - b.dist).slice(0, 8);
  const A = near(sy, sx), B = near(ey, ex);
  if (!A.length || !B.length) return J({ ok: true, opts: [], why: "no_stop" });
  const vA = await Promise.all(A.map((o) => jjViaRoutes(d, o.s[0]).catch(() => []))), vB = await Promise.all(B.map((o) => jjViaRoutes(d, o.s[0]).catch(() => [])));
  const inB = new Set(vB.flat().map((r) => r[0])), info = new Map();
  vA.flat().forEach((r) => { if (inB.has(r[0])) info.set(r[0], r); });
  const rids = [...info.keys()].slice(0, 16);
  let TT = {}; try { TT = await jjTT(); } catch (e) { }
  const nowM = kst.getUTCHours() * 60 + kst.getUTCMinutes(), all = url.searchParams.get("all") === "1", nearNow = !all && Math.abs(m0 - nowM) <= 30;   // s493: all=1 이면 하루치 출발 시각을 다 줘요(비행기 앞뒤 연결용)
  let COR = {}; if (nearNow) { try { COR = (await corSegJeju(env, d)).seg || {}; } catch (e) { } }   // v283
  const aIds = new Map(A.map((o) => [o.s[0], o])), bIds = new Map(B.map((o) => [o.s[0], o]));
  const opts = [];
  await Promise.all(rids.map(async (rid) => {
    let rs; try { rs = await jjRouteStops(d, rid); } catch (e) { return; }
    let best = null;
    rs.forEach((a, i) => { const oa = aIds.get(a[1]); if (!oa) return;
      for (let j = i + 1; j < rs.length; j++) { const ob = bIds.get(rs[j][1]); if (!ob) continue;
        const dist = rs[j][3] - rs[i][3]; if (dist < 300) continue;
        const ride = dist / 1000 / 24 * 60 + (j - i) * 0.3, wA = oa.dist * 1.3 / 75, wB = ob.dist * 1.3 / 75, t = wA + ride + wB;
        if (!best || t < best.t) best = { i, j, wA, wB, ride, t, dist }; } });
    if (!best) return;
    const r = info.get(rid), no = r[1];
    const deps = jjDeps(TT[no] || [], rs, rs[best.i][3], rs[best.j][3], hol).map(([a, b]) => ({ dep: a, arr: b })).filter((x) => x.dep >= m0 + best.wA - 1).slice(0, all ? 90 : 4);
    const path = rs.slice(best.i, best.j + 1).map((x) => { const p = S.m.get(x[1]); return p ? [p[2], p[3]] : null; }).filter(Boolean);
    let cor = null; { let t = 0, n = 0; const np = best.j - best.i, per = best.ride / Math.max(1, np); for (let k = best.i; k < best.j; k++) { const x = COR[jjNmKey(rs[k][2]) + ">" + jjNmKey(rs[k + 1][2])]; if (x) { t += Math.min(x[0], Math.max(per * 3, 4)); n++; } else t += per; } if (np && n >= np * 0.6) cor = { m: Math.round(t), n, np }; }   // v283: 제주 기록 노선 실측 구간이 60% 넘게 덮이면
    const sa = S.m.get(rs[best.i][1]), sb = S.m.get(rs[best.j][1]);
    opts.push({ rid, no, sub: r[2], to: r[3], on: { id: rs[best.i][1], n: rs[best.i][2], y: sa && sa[2], x: sa && sa[3] }, off: { id: rs[best.j][1], n: rs[best.j][2], y: sb && sb[2], x: sb && sb[3] },
      n: best.j - best.i, km: Math.round(best.dist / 100) / 10, wA: Math.round(best.wA), wB: Math.round(best.wB), ride: cor ? cor.m : Math.round(deps.length ? (deps[0].arr - deps[0].dep) : best.ride), cor, deps, path });
  }));
  // 실시간: 타는 정류장 도착정보에서 같은 번호가 있으면 붙여요
  const onIds = nearNow ? [...new Set(opts.map((o) => o.on.id))].slice(0, 6) : [], live /* s493: 다른 시각을 물었을 땐 지금 실시간을 섞지 않아요 */ = new Map();
  await Promise.all(onIds.map(async (sid) => { try { live.set(sid, await jjArr(env, d, sid)); } catch (e) { } }));
  opts.forEach((o) => { const it = (live.get(o.on.id) || []).find((x) => jjNo(x.no) === jjNo(o.no) && (!x.rid || x.rid === o.rid)) || (live.get(o.on.id) || []).find((x) => jjNo(x.no) === jjNo(o.no)); if (it && it.a && it.a.length && it.a[0].sec != null) o.live = it.a.map((x) => x.sec != null ? Math.round(x.sec / 60) : null).filter((x) => x != null); });
  opts.forEach((o) => { const w = o.live && o.live.length ? o.live.find((x) => x >= o.wA) : null; const dep = w != null ? m0 + w : o.deps.length ? o.deps[0].dep : null; o.dep = dep; o.arr = dep != null ? dep + o.ride + o.wB : null; o.src = w != null ? "live" : o.deps.length ? "tt" : ""; });
  opts.sort((a, b) => (a.arr ?? 1e9) - (b.arr ?? 1e9));
  const seen = new Set();
  return J({ ok: true, m0, hol, opts: opts.filter((o) => { const k = o.no + ">" + o.off.n; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, all ? 14 : 5) }, 200, all ? "public, max-age=3600" : "public, max-age=30");
}
async function tStopApi(req, env, url, ctx) {
  const cap = capMs(ctx);
  const d = await db(env);
  if (!d) return NO_DB();
  const c = (url.searchParams.get("c") || "").replace(/\D/g, ""), n = clean(url.searchParams.get("n"), 30);
  if (!c || !n) return J({ ok: false, error: "c,n" }, 400);
  const icP = /^ICB\d+$/.test(n) && env.BUS_KEY ? cap(icArrivals(env, d, n.slice(3)), 3500) : null;   // s484: 인천시 API를 동시에
  const v = await cap(rtCached(d, `tarr:${c}:${n}`, 30e3, async () => {
    const rows = rowsOf(await tagoAny(env, "ArvlInfoInqireService/getSttnAcctoArvlPrearngeInfoList", { cityCode: c, nodeId: n }), "routeid");
    const g = new Map();
    rows.forEach((x) => { const k = String(x.routeid); const o = g.get(k) || { rid: k, no: String(x.routeno || k), type: String(x.routetp || "").replace(/버스$/, ""), dir: "", a: [] };
      o.a.push({ msg: "", sec: +x.arrtime || null, n: +x.arrprevstationcnt || null, low: /저상/.test(String(x.vehicletp || "")) }); g.set(k, o); });
    return { items: [...g.values()].map((o) => ({ ...o, a: o.a.sort((p, q) => (p.sec || 1e9) - (q.sec || 1e9)).slice(0, 2) })) };
  }), 3500);
  let items = oldArr(v);
  if (/^ICB\d+$/.test(n) && env.BUS_KEY) {
    try {
      const ic = await icP;
      if (Array.isArray(ic) && ic.length) { const has = new Set(ic.map((x) => x.no.replace(/\s/g, ""))); items = ic.concat(items.filter((x) => !has.has(String(x.no).replace(/\s/g, "")))); }
    } catch (e) { /* 인천 API가 안 되면 TAGO만 */ }
  }
  if (jjIn(c, n)) items = await jjMerge(env, d, n, clean(url.searchParams.get("nm"), 40), items);   // v206: 제주
  if (v.err && !items.length) return J({ ok: false, error: "arr", why: v.err }, 502);
  return J({ ok: true, items, age: v.age || 0 }, 200, "public, max-age=15");
}
// v161: 🚌 전국(TAGO) 버스로 전철·기차역까지 — 인천·부산·대구·대전·광주·울산 등. 좌표 근처 정류장 + 정류장마다 지나는 노선(7일 저장)
// ---- v167: ✈️ 국내선 운항 시간표 (국토교통부 TAGO 국내항공운항정보 · BUS_KEY) — 공항끼리 하루 편 목록, 6시간 저장 ----
// v179: ✈️ 국내선 — 국토부 TAGO 항공 API가 폐기돼서(NO_OPENAPI_SERVICE 12) 한국공항공사 「실시간 항공기 운항정보 조회_GW」로 바꿔요.
// depart(출발 공항 기준, 도착공항 필터) + arrival(도착 공항 기준, 출발공항 필터)를 편명으로 이어 출발·도착 예정 시각을 만들어요. D-3~D+6, 인천공항 제외
const KAC = "https://apis.data.go.kr/B551178/flight-status";
const AIR_IATA = { NAARKSS: "GMP", NAARKSI: "ICN", NAARKPC: "CJU", NAARKPK: "PUS", NAARKTN: "TAE", NAARKJJ: "KWJ", NAARKJB: "MWX", NAARKTU: "CJJ", NAARKNY: "YNY", NAARKJY: "RSU", NAARKPU: "USN", NAARKTH: "KPO", NAARKPS: "HIN", NAARKJK: "KUV", NAARKNW: "WJU" };
async function kacGet(env, op, params) {
  if (!env.BUS_KEY) throw new Error("no_key");
  const q = new URLSearchParams({ type: "json", pageNo: "1", numOfRows: "500", line: "D", ...params });
  const r = await fetch(`${KAC}/${op}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${q}`, { headers: { "User-Agent": "durumap-now/1.0" }, signal: AbortSignal.timeout(7000) });   // s485: 20초 → 7초
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch (e) { throw new Error(`KAC ${r.status} ${t.replace(/serviceKey=[^&"'<\s]+/gi, "").slice(0, 80)}`); }
  const g = j && j.OpenAPI_ServiceResponse && j.OpenAPI_ServiceResponse.cmmMsgHeader;
  if (g) throw new Error(`GW ${g.returnReasonCode || ""} ${g.errMsg || ""} ${g.returnAuthMsg || ""}`.trim());
  const h = j && j.response && j.response.header;
  if (h && h.resultCode && h.resultCode !== "00") throw new Error(`KAC ${h.resultCode} ${h.resultMsg || ""}`);
  const rows = itemsOf(j); rows.total = +(j && j.response && j.response.body && j.response.body.totalCount) || rows.length;
  return rows;
}
// v181: 한 번에 많이(500) 달라고 하면 실패해서 100개씩 나눠 받아요(최대 5쪽)
async function kacAll(env, op, params) {
  const out = [];
  for (let p = 1; p <= 5; p++) { const r = await kacGet(env, op, { ...params, numOfRows: "100", pageNo: String(p) }); out.push(...r); if (!r.length || out.length >= r.total) break; }
  return out;
}
async function airApi(req, env, url, ctx) {
  const d = await db(env);
  if (!d) return NO_DB();
  const dep = (url.searchParams.get("dep") || "").replace(/[^A-Z]/g, "").slice(0, 10), arr = (url.searchParams.get("arr") || "").replace(/[^A-Z]/g, "").slice(0, 10), day = (url.searchParams.get("date") || "").replace(/\D/g, "").slice(0, 8);
  const A = AIR_IATA[dep] || (/^[A-Z]{3}$/.test(dep) ? dep : ""), B = AIR_IATA[arr] || (/^[A-Z]{3}$/.test(arr) ? arr : "");
  if (!A || !B || day.length !== 8) return J({ ok: false, error: "param" }, 400);
  if (url.searchParams.get("raw") === "1") {   // 원인 확인용 — 저장 안 하고 첫 두 줄만
    const out = {};
    for (const [op, p] of [["depart", { searchday: day, airport_code: A, arr_airport_code: B }], ["arrival", { searchday: day, airport_code: B, dep_airport_code: A }]]) {
      try { const rows = await kacGet(env, op, { ...p, numOfRows: "3" }); out[op] = { n: rows.length, first: rows.slice(0, 2) }; } catch (e) { out[op] = { error: String(e && e.message || e).slice(0, 160) }; }
    }
    return J({ ok: true, raw: out }, 200, "no-store");
  }
  try {
    // v202: 국토부 TAGO 국내항공운항정보 새 GW(1613000/DmstcFlightNvgInfo) — 항공권 가격(일반석) + 공항공사 자료가 안 될 때 예비 목록
    const NA = (x) => (/^NAARK/.test(x) ? x : Object.keys(AIR_IATA).find((k) => AIR_IATA[k] === x) || "");
    const tagoAir = async () => {
      const ia = NA(dep) || NA(A), ib = NA(arr) || NA(B);
      if (!ia || !ib) return [];
      const j = await tagoGet(env, "DmstcFlightNvgInfo/GetFlightOpratInfoList", new URLSearchParams({ _type: "json", pageNo: "1", numOfRows: "200", depAirportId: ia, arrAirportId: ib, depPlandTime: day }));
      return itemsOf(j);
    };
    const r = await swr(d, `air4:${A}:${B}:${day}`, 30 * 60e3, async () => {   // s492: 저장해 둔 그날 항공편을 먼저 주고 뒤에서 새로 받아요(지연·결항은 아래 airlive로 덧붙여요)
      const [dr0, ar, tg] = await Promise.all([kacAll(env, "depart", { searchday: day, airport_code: A, arr_airport_code: B }).catch((e) => e), kacAll(env, "arrival", { searchday: day, airport_code: B, dep_airport_code: A }).catch(() => []), tagoAir().catch(() => [])]);
      const fareOf = new Map(tg.map((x) => [String(x.vihicleid || "").replace(/\s/g, ""), +x.economycharge || 0]));
      if (dr0 instanceof Error || !Array.isArray(dr0)) {
        if (!tg.length) throw (dr0 instanceof Error ? dr0 : new Error("air"));
        const list = tg.map((x) => ({ no: String(x.vihicleid || "").replace(/\s/g, ""), al: String(x.airlinenm || "").replace(/\s+/g, ""), dep: String(x.depplandtime || ""), arr: String(x.arrplandtime || ""), est: "", st: "", fare: +x.economycharge || 0, a: String(x.depairportnm || ""), b: String(x.arrairportnm || "") }))
          .filter((x) => x.dep.length >= 12 && x.arr.length >= 12).sort((p, q) => p.dep.localeCompare(q.dep));
        return { list, src: "tago" };
      }
      const dr = dr0;
      const am = new Map(); ar.forEach((x) => { const k = String(x.flightid || "").replace(/\s/g, ""); if (k && !am.has(k)) am.set(k, x); });
      const list = [];
      dr.forEach((x) => {
        if (String(x.codeshare || "N") === "Y" || (x.masterflightid && String(x.masterflightid).trim())) return;   // 코드쉐어 중복 빼기
        if (String(x.arrvairportcode || B) !== B) return;
        const st = x.rmkkor == null ? "" : String(x.rmkkor).trim();   // v180: 비어 있으면 null로 와요
        if (/결항/.test(st)) return;
        const no = String(x.flightid || "").replace(/\s/g, ""), a2 = am.get(no);
        const dp = String(x.scheduledatetime || ""), ap = a2 ? String(a2.scheduledatetime || "") : "";
        if (dp.length < 12 || ap.length < 12) return;
        list.push({ no, al: String(x.airline || ""), dep: dp, arr: ap, est: x.estimateddatetime ? String(x.estimateddatetime) : "", st, fare: fareOf.get(no) || 0, a: String(x.depairport || ""), b: String(x.arrairport || "") });
      });
      list.sort((p, q) => p.dep.localeCompare(q.dep));
      return { list };
    }, ctx);
    if (r.err && !r.list) return J({ ok: false, error: "air", why: r.err }, 200, "no-store");
    // v201: 오늘 편이면 한국공항공사 「실시간 항공기 운항정보 검색_GW」(flight-search/info)로 탑승구·지금 예상 출발·상태를 붙여요(5분 저장, 실패해도 그대로)
    let list = r.list || [];
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, "");
    if (day === today && list.length) {
      const lv = await capMs(ctx)(rtCached(d, `airlive:${A}`, 5 * 60e3, async () => {
        if (!env.BUS_KEY) throw new Error("no_key");
        const q = new URLSearchParams({ type: "json", schLineType: "D", schIOType: "O", schAirCode: A, pageNo: "1", numOfRows: "500" });
        const t = await (await fetch(`https://apis.data.go.kr/B551178/flight-search/info?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${q}`, { headers: { "User-Agent": "durumap-now/1.0" } })).text();
        let rows = [];
        try { rows = itemsOf(JSON.parse(t)); } catch (_) {
          rows = [...t.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => { const o = {}; for (const k of ["airFln", "std", "etd", "gate", "rmkKor", "city"]) { const x = new RegExp(`<${k}>([^<]*)</${k}>`).exec(m[1]); o[k] = x ? x[1].trim() : ""; } return o; });
        }
        if (!rows.length) throw new Error("flight_search " + t.replace(/serviceKey=[^&"'<\s]+/gi, "").slice(0, 60));
        return { m: rows.map((x) => [String(x.airFln || x.airfln || "").replace(/\s/g, ""), String(x.city || ""), String(x.etd || ""), String(x.gate || "").trim(), String(x.rmkKor || x.rmkkor || "").trim()]) };
      }), 2500);
      if (lv.m) {
        const M = new Map(lv.m.filter((x) => !x[1] || x[1] === B).map((x) => [x[0], x]));
        list = list.map((f) => {
          const x = M.get(f.no); if (!x) return f;
          const o = { ...f };
          if (x[3]) o.gate = x[3];
          if (/^\d{4}$/.test(x[2]) && !o.est) o.est = day + x[2];
          if (x[4] && !o.st) o.st = x[4];
          return o;
        }).filter((f) => !/결항/.test(f.st || ""));
      }
    }
    return J({ ok: true, src: r.src || "kac", list, stale: !!r.stale }, 200, "public, max-age=300");
  } catch (e) { return J({ ok: false, error: "air", why: String(e && e.message || e).slice(0, 120) }, 200, "no-store"); }
}
// v184: 🚢 국내 여객선 — TAGO 새 GW(1613000/DmstcShipNvgInfo): GetPortList(항구 이름 → nodeId) + GetShipOpratInfoList(출발 항구·날짜 → 운항편)
// /ship?a=목포|목포항&b=제주&date=YYYYMMDD — a: 출발 항구 검색어들(|), b: 도착지 이름에 들어갈 낱말들(|). 항구 목록 30일, 운항편 6시간 저장
// v473: 🚢 한국해양교통안전공단(KOMSA) 연안여객선 — 그날 전국 운항 편(출항 시각·운항 안 하는 사유)과 노선별 기항지. 국토부 운항정보에 없는 섬 항로를 채우고, 안 뜨는 배를 빼는 데 써요
async function dgAll(env, path, q, max = 12) {   // 공공데이터포털 목록을 끝까지(1000줄씩)
  let all = [], total = 0;
  for (let p = 1; p <= max; p++) {
    const r = await fetch(`https://apis.data.go.kr/${path}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&pageNo=${p}&numOfRows=1000&${q}`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { throw new Error("json " + r.status); }
    const F = (o, f) => { const Q = [o]; while (Q.length) { const x = Q.shift(), v = f(x); if (v !== undefined) return v; if (x && typeof x === "object") Object.values(x).forEach((y) => Q.push(y)); } };
    const it = F(j, (x) => (Array.isArray(x) && x.length && x[0] && typeof x[0] === "object" ? x : undefined)) || [];
    const n = F(j, (x) => { if (x && typeof x === "object" && !Array.isArray(x)) { const k = Object.keys(x).find((z) => z.toLowerCase() === "totalcount"); if (k) return +x[k] || 0; } });
    if (n === undefined && !it.length) throw new Error("api " + r.status);
    total = n || it.length; all = all.concat(it); if (!it.length || all.length >= total) break;
  }
  return all;
}
const kmClean = (s) => String(s == null ? "" : s).trim();
// 하루 편성: [출항 HHMM, 배, 출항지, 도착지, 면허항로코드, 운항항로코드, 방향(1 정·2 역), 안 뜨는 사유, 상태, 항로 이름]
async function komsaDay(env, d, day) {
  const today = kstDay(kstNow()).replace(/\D/g, "");
  return rtCached(d, `komsa2:${day}`, day === today ? 10 * 60e3 : 3 * 3600e3, async () => ({ L: (await dgAll(env, "B554035/oprt-schd-info-v2/get-oprt-schd-info-v2", `dataType=JSON&rlvtYmd=${day}`)).map((x) => {
    const st = kmClean(x.nvg_stts_nm), se = kmClean(x.nvg_se_nm), bad = /통제|결항|비운항|미운항|취소|휴항/;
    const why = kmClean(x.nnavi_rsn_nm) || kmClean(x.cntrl_rsn_nm) || kmClean(x.cnls_etc_rsn) || (bad.test(st) ? st : bad.test(se) ? se : "");
    const ran = /운항중|완료|도착/.test(st) ? "" : why;   // v474
    return [kmClean(x.sail_tm).padStart(4, "0"), kmClean(x.psnshp_nm), kmClean(x.oport_nm), kmClean(x.dest_nm), kmClean(x.lcns_seawy_cd), kmClean(x.nvg_seawy_cd), kmClean(x.nvg_drc_cd), ran, st, kmClean(x.nvg_seawy_nm), se, why]; }).filter((x) => /^([01]\d|2[0-3])[0-5]\d$/.test(x[0])) }));
}
async function komsaLines(env, d) {   // {면허|운항: [[순번, 기항지, 정방향 정박, 역방향 정박], ...]}
  return rtCached(d, "komsaline", 7 * 86400e3, async () => { const m = {}; (await dgAll(env, "B554035/oprt-line-info-v2/get-oprt-line-info-v2", "dataType=JSON")).forEach((x) => { const k = kmClean(x.lcns_seawy_cd) + "|" + kmClean(x.nvg_seawy_cd); (m[k] = m[k] || []).push([+x.portcl_sn || 0, kmClean(x.portcl_nm), x.fwd_stp_yn === "N" ? 0 : 1, x.rev_stp_yn === "N" ? 0 : 1]); }); Object.values(m).forEach((L) => L.sort((p, q) => p[0] - q[0])); return { m }; });
}
async function komsaBetween(env, d, As, Bs, day) {
  const D = await komsaDay(env, d, day); if (!D.L) return null;
  const hit = (K, n) => K.some((k) => n.includes(k)), N = await komsaLines(env, d).catch(() => ({})), out = [];
  for (const [t, ship, o, to, lc, nc, dr, why, st, nm] of D.L) {
    if (!hit(As, o)) continue; let mid = 0, end = to;
    if (!hit(Bs, to)) {   // 종점이 아니라 중간에 들르는 섬
      const P = (N.m && N.m[lc + "|" + nc]) || [], Q = dr === "2" ? P.slice().reverse() : P, i = Q.findIndex((x) => hit(As, x[1])), k = Q.findIndex((x, q) => q > i && hit(Bs, x[1]) && x[dr === "2" ? 3 : 2]);
      if (i < 0 || k < 0) continue; mid = Q.slice(i + 1, k).filter((x) => x[dr === "2" ? 3 : 2]).length; end = Q[k][1];
    }
    out.push({ t, ship, a: o, b: end, mid, why, st, nm });
  }
  return out;
}
async function shipApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.BUS_KEY) return J({ ok: false, error: "no_key" }, 200);
  const As = String(url.searchParams.get("a") || "").split("|").map((x) => clean(x, 12)).filter(Boolean).slice(0, 4), Bs = String(url.searchParams.get("b") || "").split("|").map((x) => clean(x, 12)).filter(Boolean).slice(0, 6);
  const day = (url.searchParams.get("date") || "").replace(/\D/g, "").slice(0, 8);
  if (!As.length || !Bs.length || day.length !== 8) return J({ ok: false, error: "param" }, 400);
  try {
    const ids = [];
    for (const a of As) {
      const v = await rtCached(d, `shipport:${a}`, 30 * 86400e3, async () => ({ rows: itemsOf(await tagoGet(env, "DmstcShipNvgInfo/GetPortList", new URLSearchParams({ _type: "json", numOfRows: "50", pageNo: "1", nodeNm: a }))).map((x) => ({ id: String(x.nodeid || ""), n: String(x.nodenm || "") })) }));
      (v.rows || []).filter((x) => x.id && !/도착/.test(x.n) && (x.n === a || x.n.startsWith(a) || x.n.includes(`(${a})`))).slice(0, 3).forEach((x) => { if (!ids.some((y) => y.id === x.id)) ids.push(x); });
    }
    const list = [], KB = komsaBetween(env, d, As, Bs, day).catch(() => null);
    let tErr = null;
    await Promise.all(ids.slice(0, 4).map(async (P) => {
      const v = await rtCached(d, `shipop:${P.id}:${day}`, 6 * 3600e3, async () => ({ rows: itemsOf(await tagoGet(env, "DmstcShipNvgInfo/GetShipOpratInfoList", new URLSearchParams({ _type: "json", numOfRows: "300", pageNo: "1", depNodeId: P.id, depPlandTime: day }))) }));
      if (!v.rows) { tErr = v.err || "ship"; return; }
      v.rows.forEach((x) => { const b = String(x.arrplacenm || ""); if (!Bs.some((k) => b.includes(k))) return;
        list.push({ no: String(x.vihiclenm || ""), dep: String(x.depplandtime || ""), arr: String(x.arrplandtime || ""), fare: +x.charge || 0, a: String(x.depplacenm || P.n), b }); });
    }));
    const seen = new Set(), out = list.filter((x) => x.dep.length >= 12 && x.arr.length >= 12 && !seen.has(x.no + x.dep) && seen.add(x.no + x.dep)).sort((p, q) => p.dep.localeCompare(q.dep));
    // v473: KOMSA와 맞춰요 — 같은 시각 편은 운항 여부를 붙이고, 국토부 자료에 없는 편은 더해요(도착 시각은 앱이 거리로 어림)
    const K = await KB, off = [];
    if (K) K.forEach((x) => { const dep = day + x.t, m = (h) => +h.slice(8, 10) * 60 + +h.slice(10, 12), o = out.find((y) => Math.abs(m(y.dep) - m(dep)) <= 3 && !y.k);
      if (x.why) { off.push({ dep, no: x.ship, a: x.a, b: x.b, why: x.why.slice(0, 40) }); if (o && (!o.no || !x.ship || o.no.replace(/\s/g, "").includes(x.ship.replace(/\s/g, "")) || x.ship.replace(/\s/g, "").includes(o.no.replace(/\s/g, "")))) o.off = 1; return; }
      if (o) { o.k = 1; if (x.st) o.st = x.st; return; }
      out.push({ no: x.ship, dep, arr: "", fare: 0, a: x.a, b: x.b, est: 1, mid: x.mid, st: x.st, k: 1 }); });
    const fin = out.filter((x) => !x.off).sort((p, q) => p.dep.localeCompare(q.dep));
    if (!fin.length && !off.length && tErr && !K) throw new Error(tErr);
    return J({ ok: true, ports: ids, list: fin, off, km: K ? 1 : 0, ...(ids.length || fin.length || off.length ? {} : { none: "port" }) }, 200, "public, max-age=600");
  } catch (e) { return J({ ok: false, error: "ship", why: String(e && e.message || e).slice(0, 120) }, 200, "no-store"); }
}
// v182: 🚢 국내선박운항정보(새 GW 주소 1613000/DmstcShipNvgInfo) — 기능 이름이 공개 페이지에 없어서 후보를 차례로 불러 보고 결과를 보여줘요(원인 확인용, 저장 안 함)
async function shipProbeApi(req, env, url) {
  if (!env.BUS_KEY) return J({ ok: false, error: "no_key" }, 200);
  const nm = clean(url.searchParams.get("nm"), 20) || "통영", dep = clean(url.searchParams.get("dep"), 20), day = (url.searchParams.get("date") || "").replace(/\D/g, "").slice(0, 8);
  const mode = url.searchParams.get("m") || (dep ? "op" : "port");
  const ops = { op: ["GetShipOpratInfoList", "GetShipNvgInfoList", "GetDmstcShipNvgInfoList", "GetShipOprtInfoList", "GetShipRunInfoList", "GetShipOperInfoList", "GetShipInfoList", "GetNvgInfoList", "GetShipList", "GetVsslOpratInfoList", "GetShipSchdulList", "GetShipOpratList", "GetOpratInfoList"],
    term: ["GetTrminlList", "GetShipTrminlList", "GetPsngrShipTrminlList", "GetPsngrTrminlList", "GetPsgrTrminlList", "GetShipTerminalList", "GetTerminalList", "GetPasngrShipTrminlList"],
    kind: ["GetShipKndList", "GetShipKindList", "GetVsslKndList", "GetShipTyList"], port: ["GetPortList"] }[mode] || ["GetPortList"];
  const out = {};
  for (const op of ops) {
    for (const base of ["DmstcShipNvgInfo"]) {
      const q = new URLSearchParams({ _type: "json", numOfRows: "3", pageNo: "1", ...(mode === "op" ? { depNodeId: dep, ...(day ? { depPlandTime: day } : {}) } : mode === "port" ? { nodeNm: nm } : {}) });
      try { const r = await fetch(`${TAGO}/${base}/${op}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${q}`, { headers: { "User-Agent": "durumap-now/1.0" } }); const t = await r.text(); out[`${base}/${op}`] = `${r.status} ${t.replace(/\s+/g, " ").slice(0, 220)}`; if (r.status === 200 && /"items"/.test(t)) return J({ ok: true, hit: `${base}/${op}`, out }, 200, "no-store"); }
      catch (e) { out[`${base}/${op}`] = "ERR " + String(e.message || e).slice(0, 80); }
    }
  }
  return J({ ok: true, hit: null, out }, 200, "no-store");
}
// s482: 🚏 예비 정류장 목록 — 정부 API(TAGO)가 늦거나 끊기면 노선망 자료(durumap.com/net/stops.json, TAGO와 같은 정류장 번호)에서 가까운 곳을 찾아요. 도시 번호가 확실한 광역시만
const NETS = { p: null, at: 0 }, NET_CITY = { ICB: "23", BSB: "21", DGB: "22", KJB: "24", DJB: "25", USB: "26", SJB: "12",
  CJB: "33010", PHB: "37010", GMB: "37050", KUB: "37020", CWB: "38010", JJB: "38030", GHB: "38070", GJB: "38090", YSB: "38100", MPB: "36010", YEB: "36020", SCB: "36030", KYB: "36060", NJB: "36040", JCB: "33030", MYB: "38080", SAB: "38060", ADB: "37040", GCB: "37030" };   // s510: 지방 19곳 추가(여러 시·군이 한 앞글자를 같이 쓰는 곳은 도시를 알 수 없어서 뺐어요)
function netStops() {
  if (!NETS.p || Date.now() - NETS.at > 86400e3) {
    NETS.at = Date.now();
    NETS.p = fetch("https://durumap.com/net/stops.json", { cf: { cacheTtl: 86400, cacheEverything: true }, signal: AbortSignal.timeout(8000) }).then((r) => { if (!r.ok) throw new Error("net " + r.status); return r.json(); })
      .then((L) => L.filter((x) => (NET_CITY[String(x[0]).slice(0, 3)] || /^GGB/.test(x[0])) && x[2] > 30)).catch((e) => { NETS.p = null; throw e; });
  }
  return NETS.p;
}
async function tNearApi(req, env, url, ctx) {
  const d = await db(env);
  if (!d) return NO_DB();
  const lat = +url.searchParams.get("lat"), lon = +url.searchParams.get("lon");
  if (!(lat > 33 && lat < 38.7 && lon > 124.5 && lon < 131.9)) return J({ ok: false, error: "pos" }, 400);
  let part = false;
  const lim = (p, ms) => { try { if (ctx) ctx.waitUntil(p.catch(() => {})); } catch (e) {} let t; return Promise.race([p, new Promise((q) => { t = setTimeout(() => { part = true; q(null); }, ms); })]).finally(() => clearTimeout(t)); };
  const D = (x) => Math.round(Math.hypot((x.y - lat) * 111000, (x.x - lon) * 88200));
  const ask = () => tagoAny(env, "BusSttnInfoInqireService/getCrdntPrxmtSttnList", { gpsLati: lat.toFixed(6), gpsLong: lon.toFixed(6), numOfRows: "30" });
  const f = (await lim(swr(d, `tnear:${lat.toFixed(3)},${lon.toFixed(3)}`, 30 * 86400e3, async () => ({
    stops: rowsOf(await ask().catch(ask), "nodeid")
      .map((x) => ({ id: String(x.nodeid), c: String(x.citycode || ""), n: String(x.nodenm || ""), y: +x.gpslati, x: +x.gpslong })).filter((x) => x.y && x.x && x.c),
  }), ctx), NETS.p && lat > 35 && ((lon < 126.8 && lat > 37.3 && lat < 37.65) || lon > 128.4) ? 1800 : 3500)) || {};
  let list = f.stops, back = 0;
  if (!list) {
    part = true;
    const M = new Map(), ks = [];
    for (let a = -3; a <= 3; a++) for (let b = -3; b <= 3; b++) if (a || b) ks.push(`tnear:${(lat + a * .001).toFixed(3)},${(lon + b * .001).toFixed(3)}`);
    try { const q = await d.prepare(`SELECT v FROM rtcache WHERE k IN (${ks.map((_, i) => "?" + (i + 1)).join(",")})`).bind(...ks).all(); (q.results || []).forEach((w) => { try { (JSON.parse(w.v).stops || []).forEach((x) => M.set(x.id, x)); } catch (e) {} }); } catch (e) {}
    try { (await netStops()).forEach((x) => { if (Math.abs(x[2] - lat) < .006 && Math.abs(x[3] - lon) < .008 && NET_CITY[x[0].slice(0, 3)] && !M.has(x[0])) M.set(x[0], { id: x[0], c: NET_CITY[x[0].slice(0, 3)], n: x[1], y: x[2], x: x[3] }); }); } catch (e) {}
    if (M.size) { list = [...M.values()]; back = 1; }
  }
  if (!list) return J({ ok: false, error: "lookup", why: f.err || "timeout" }, 502);
  const stops = list.map((x) => ({ ...x, dist: D(x) })).filter((x) => x.dist <= 600).sort((a, b) => a.dist - b.dist).slice(0, 12);   // v477: 6 → 12곳(길 건너편·큰길 정류장의 급행·직행이 빠지던 것)
  await Promise.all(stops.map(async (s) => {
    const icP = /^ICB\d+$/.test(s.id) ? lim(icArrivals(env, d, s.id.slice(3)).catch(() => null), 3000) : null;
    const v = await lim(swr(d, `tvia:${s.c}:${s.id}`, 7 * 86400e3, async () => ({
      r: rowsOf(await tagoAny(env, "BusSttnInfoInqireService/getSttnThrghRouteList", { cityCode: s.c, nodeid: s.id }), "routeid").map((x) => ({ rid: String(x.routeid), no: String(x.routeno || x.routeid), type: String(x.routetp || "") })),
    }), ctx), 3000);
    s.routes = (v && v.r) || [];
    if (!s.routes.length && icP) {   // 인천은 인천시 도착 정보에서 지금 다니는 노선이라도
      const ic = await icP;
      if (Array.isArray(ic)) s.routes = ic.map((x) => ({ rid: x.rid, no: String(x.no), type: "" }));
    }
    if (!s.routes.length || !v || !v.r) part = true;
  }));
  return part ? J({ ok: true, stops, part: true, back }, 200, "no-store") : J({ ok: true, stops }, 200, "public, max-age=3600");
}
// v162: 📮 주소·건물 검색 — 브이월드(국토교통부 공간정보 오픈플랫폼) 검색 API. Cloudflare Secret VWORLD_KEY(없으면 조용히 빈 결과)
// type=address(도로명) + type=place(건물·장소 이름). 같은 검색어는 7일 저장. 선택: VWORLD_DOMAIN(키 신청 때 적은 서비스 URL)
// ---- v394: 🗺 역지오코딩 — GET /rgeo?lat=&lon= → {ok, road, parcel, zip}. 브이월드 getAddress(type both), 좌표 약 10m 격자로 30일 저장
async function rgeoApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.VWORLD_KEY) return J({ ok: false, error: "no_key" }, 200, "public, max-age=3600");
  const lat = +url.searchParams.get("lat"), lon = +url.searchParams.get("lon");
  if (!isFinite(lat) || !isFinite(lon) || lat < 32 || lat > 39.5 || lon < 124 || lon > 132.5) return J({ ok: false, error: "range" }, 400);
  const k = `rgeo:${lat.toFixed(4)},${lon.toFixed(4)}`;
  try {
    const v = await rtCached(d, k, 30 * 86400e3, async () => {
      const dom = (env.VWORLD_DOMAIN || "durumap.com").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      const p = new URLSearchParams({ service: "address", request: "getAddress", version: "2.0", crs: "epsg:4326", point: `${lon},${lat}`, type: "both", zipcode: "true", simple: "false", format: "json", errorformat: "json", key: env.VWORLD_KEY, domain: dom });
      let j = null;
      for (const base of ["https://api.vworld.kr", "http://api.vworld.kr"]) { try { const r = await fetch(base + "/req/address?" + p, { headers: { "User-Agent": "Mozilla/5.0 (durumap)", Referer: "https://" + dom + "/" } }); j = JSON.parse(await r.text()); break; } catch (e) {} }
      const res = (j && j.response && j.response.result) || [];
      const pick = (ty) => res.find((x) => x && String(x.type || "").toLowerCase() === ty);
      const rd = pick("road"), pc = pick("parcel");
      if (!rd && !pc) return { road: null, parcel: null, zip: null };
      return { road: rd ? String(rd.text || "") : null, parcel: pc ? String(pc.text || "") : null, zip: String((rd && rd.zipcode) || (pc && pc.zipcode) || "") || null };
    });
    return J({ ok: true, ...v }, 200, "public, max-age=86400");
  } catch (e) { return J({ ok: false, error: "rgeo" }, 200, "public, max-age=300"); }
}

// ---- v395: 🛣 도시고속도로 구간 덮기 점검 — GET /corrprobe[?c=서울:9301,경기:하남:9301,...][&fresh=1]
//   강변북로·올림픽대로(·동부간선도로)를 실제로 달리는 버스를 노선 모양(서울 getRoutePath · 경기 getBusRouteLineListv2)으로 재서, 도로 위를 달리는 km를 보여줘요.
//   기록할 노선을 고르기 전에 검증용(고르는 건 운영자가 승인). 결과 하루 저장 · 도로 모양은 OSM(Overpass) 30일 저장
const CORR_CAND = "서울:6006,서울:6000,서울:6001,서울:6002,서울:6705,서울:6707A,서울:9301,서울:9401,서울:9707,서울:9711,서울:9714,경기:하남:9301,경기:하남:9302,경기:하남:9303,경기:하남:1100,경기:김포:8600,경기:김포:8601,경기:김포:8106,경기:김포:1002,경기:남양주:1100,경기:남양주:1200,경기:남양주:1650,경기:남양주:8002,경기:남양주:M2341,경기:고양:M7106,경기:고양:9700,경기:고양:1200,경기:고양:9714,경기:파주:M7111,경기:파주:9030,경기:구리:1650,경기:포천:3100";
async function corrRoads(d) {   // v404: age·stale·err 떼고 도로 배열만
  const { age, stale, err, ...R } = await corrRoads0(d); if (!Object.values(R).some((w) => Array.isArray(w) && w.length)) throw new Error(err || "overpass"); return R;
}
async function corrRoads0(d) {
  return rtCached(d, "corr:roads", 30 * 86400e3, async () => {
    const q = `[out:json][timeout:60];way["highway"~"^(motorway|trunk)$"]["name"~"강변북로|올림픽대로|동부간선도로"](37.42,126.70,37.70,127.25);out geom;`;
    let j = null;
    for (const u of ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]) { try { const r = await fetch(u, { method: "POST", body: "data=" + encodeURIComponent(q), headers: { "content-type": "application/x-www-form-urlencoded", "User-Agent": "durumap/1.0" } }); if (r.ok) { j = await r.json(); break; } } catch (e) {} }
    if (!j) throw new Error("overpass");
    const roads = { 강변북로: [], 올림픽대로: [], 동부간선도로: [] };
    for (const e of j.elements || []) { const nm = String((e.tags && e.tags.name) || ""); const k = Object.keys(roads).find((x) => nm.includes(x)); if (k && e.geometry) roads[k].push(e.geometry.map((p) => [+p.lat.toFixed(5), +p.lon.toFixed(5)])); }
    return roads;
  });
}
function corrMeasure(path, roads) {
  // path: [[lat,lon],...] → 도로별 「도로에서 60m 안으로 달린 거리(km)」. 120m 격자에 도로 선분을 넣어 빠르게 찾아요
  const G = new Map(), cell = (la, lo) => Math.floor(la / 0.0011) + ":" + Math.floor(lo / 0.0014), kx = 88000, ky = 111000;
  for (const [nm, ways] of Object.entries(roads)) for (const w of ways) for (let i = 1; i < w.length; i++) { const a = w[i - 1], b = w[i], n = Math.max(1, Math.ceil(Math.hypot((b[0] - a[0]) * ky, (b[1] - a[1]) * kx) / 60)); for (let s = 0; s <= n; s++) { const la = a[0] + (b[0] - a[0]) * s / n, lo = a[1] + (b[1] - a[1]) * s / n; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const k = (Math.floor(la / 0.0011) + dy) + ":" + (Math.floor(lo / 0.0014) + dx); if (!G.has(k)) G.set(k, []); G.get(k).push([nm, a, b]); } } }
  const near = (la, lo) => { const L = G.get(cell(la, lo)); if (!L) return null; let best = null; for (const [nm, a, b] of L) { const ax = (a[1] - lo) * kx, ay = (a[0] - la) * ky, bx = (b[1] - lo) * kx, by = (b[0] - la) * ky, dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy; let t = l2 ? -(ax * dx + ay * dy) / l2 : 0; t = Math.max(0, Math.min(1, t)); const dd = Math.hypot(ax + dx * t, ay + dy * t); if (dd < 60 && (!best || dd < best.d)) best = { nm, d: dd }; } return best; };
  const out = {}; let tot = 0;
  for (let i = 1; i < path.length; i++) { const a = path[i - 1], b = path[i], seg = Math.hypot((b[0] - a[0]) * ky, (b[1] - a[1]) * kx); tot += seg; if (seg > 20000) continue; const n = Math.max(1, Math.ceil(seg / 50)); for (let s = 0; s < n; s++) { const f = (s + 0.5) / n, m = near(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f); if (m) out[m.nm] = (out[m.nm] || 0) + seg / n; } }
  for (const k of Object.keys(out)) out[k] = +(out[k] / 1000).toFixed(1);
  return { on: out, km: +(tot / 1000).toFixed(1) };
}
async function corrProbe(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  // v398: &roads=봉담과천로,… 처럼 다른 도로도 재요. c가 없으면 지금 기록 중인 경기 노선 전부(그 도로를 이미 덮는지 확인용)
  const rnames = String(url.searchParams.get("roads") || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 8);
  const defC = rnames.length ? groutesOf(env).map((r) => "경기:" + (r.reg || "") + ":" + r.no).join(",") : CORR_CAND;
  const list = String(url.searchParams.get("c") || defC).split(",").map((x) => x.trim()).filter(Boolean).slice(0, 40);
  const key = "corr:p:" + rnames.join("|") + ":" + list.join(",").slice(0, 300);
  if (url.searchParams.get("fresh") === "1") await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind(key).run().catch(() => {});
  let roads;
  try { roads = rnames.length ? await corrRoadsBy(d, rnames, "37.00,126.60,37.75,127.40") : await corrRoads(d); } catch (e) { return J({ ok: false, error: "roads", why: "OSM 도로 모양을 못 받았어요(Overpass) — 잠시 뒤 다시" }, 200, "no-store"); }
  const rec = new Set([...sRoutesOf(env).map((r) => "서울:" + r.no), ...groutesOf(env).map((r) => "경기:" + (r.reg || "") + ":" + r.no)]);
  const res = await rtCached(d, key, 86400e3, async () => {
    const one = async (c) => {
      const p = c.split(":"), src = p[0], reg = p.length > 2 ? p[1] : "", no = p[p.length - 1];
      try {
        let path = [], rid = "", nm = no;
        if (src === "서울") {
          const L = await call(env, "busRouteInfo/getBusRouteList", { strSrch: no });
          const hit = L.find((x) => String(x.busRouteNm) === no);
          if (!hit) return { c, err: "노선 없음" };
          rid = String(hit.busRouteId);
          path = (await call(env, "busRouteInfo/getRoutePath", { busRouteId: rid })).sort((a, b) => (+a.no || 0) - (+b.no || 0)).map((x) => [+x.gpsY, +x.gpsX]).filter((x) => x[0] > 30 && x[1] > 120);
        } else {
          const L = rowsOf(await gg(env, "busrouteservice/v2/getBusRouteListv2", { keyword: no }), "routeId") || [];
          const same = L.filter((x) => String(x.routeName) === no), hit = same.find((x) => reg && String(x.regionName || "").includes(reg)) || same[0];
          if (!hit) return { c, err: "노선 없음" };
          rid = String(hit.routeId); nm = no + " (" + String(hit.regionName || "") + ")";
          const jl = await gg(env, "busrouteservice/v2/getBusRouteLineListv2", { routeId: rid }), Ln = rowsOf(jl, "lineSeq") || rowsOf(jl, "x") || [];
          path = Ln.sort((a, b) => (+a.lineSeq || 0) - (+b.lineSeq || 0)).map((x) => [+(x.y || x.gpsY), +(x.x || x.gpsX)]).filter((x) => x[0] > 30 && x[1] > 120);
        }
        if (path.length < 2) return { c, nm, rid, err: "노선 모양 없음" };
        const m = corrMeasure(path, roads);
        return { c, nm, rid, ...m };
      } catch (e) { return { c, err: String(e.message || e).replace(/serviceKey=[^&"\s]+/gi, "***").slice(0, 80) }; }
    };
    const out = [];
    for (let i = 0; i < list.length; i += 6) out.push(...(await Promise.all(list.slice(i, i + 6).map(one))));
    return { at: Date.now(), rows: out };
  });
  const rows = (res.rows || []).map((r) => ({ ...r, 기록중: rec.has(r.c) || rec.has(r.c.replace(/^경기:[^:]*:/, "경기::")), 합계km: Object.values(r.on || {}).reduce((a, b) => a + b, 0) })).sort((a, b) => (b.합계km || 0) - (a.합계km || 0));
  const cover = {}; for (const r of rows) if (r.기록중) for (const [k, v] of Object.entries(r.on || {})) cover[k] = Math.max(cover[k] || 0, v);
  const roadKm = Object.fromEntries(Object.entries(roads).map(([k, ws]) => [k, +(ws.reduce((s, w) => { let x = 0; for (let i = 1; i < w.length; i++) x += Math.hypot((w[i][0] - w[i - 1][0]) * 111000, (w[i][1] - w[i - 1][1]) * 88000); return s + x; }, 0) / 2000).toFixed(1)]));
  return J({ ok: true, 안내: "on = 그 도로 위(60m 안)를 달리는 km · 기록중 = 이미 기록하는 노선 · 4분 간격으로 넣으면 노선당 하루 약 285회(서울·경기 위치 API 각 1만 회 안에서)", 도로길이km_대략: roadKm, 지금기록노선이덮는km: cover, rows, at: res.at }, 200, "public, max-age=600");
}

// ---- v396: 🛣 생활권 간선도로 자동 후보 — GET /corrauto?roads=신촌로,성산로,…[&budget=2500][&fresh=1]
//   ① OSM에서 그 이름 도로 모양 ② 400m마다 정류장(서울 getStationByPos 150m) → 서는 노선(getRouteByStation) 모으기 ③ 자주 나온 노선 25개의 실제 노선 모양으로 그 도로를 몇 km 달리는지 재기
//   ④ 아직 안 덮인 도로를 가장 많이 덮는 노선부터 고르기(지금 기록 노선이 덮는 구간은 빼고) · 배차 15분 넘으면 값 낮춤 · 4분 간격 하루 약 300회로 예산 안에서 추천
async function corrRoadsBy(d, names, bbox) {
  const key = "corr:rn:" + names.join("|");
  try { const c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(key).first(); if (c && !Object.values(JSON.parse(c.v)).some((w) => w && w.length)) await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind(key).run(); } catch (e) {}   // v403: 예전에 저장된 빈 도로 결과는 지우고 다시 받아요
  const { age, ...R } = await rtCached(d, key, 30 * 86400e3, async () => {   // v404: rtCached가 붙이는 age(숫자)가 도로 목록에 섞여 「ways is not iterable」 — 떼고 돌려줘요
    const q = `[out:json][timeout:60];way["highway"~"^(motorway|trunk|primary|secondary|tertiary)$"]["name"~"^(${names.join("|")})$"](${bbox});out geom;`;
    let j = null;
    for (const u of ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter", "https://overpass.private.coffee/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]) { try { const r = await fetch(u, { method: "POST", body: "data=" + encodeURIComponent(q), headers: { "content-type": "application/x-www-form-urlencoded", "User-Agent": "durumap/1.0" } }); if (r.ok) { const x = await r.json(); if ((x.elements || []).length) { j = x; break; } }   /* v403: 200인데 빈 결과(시간초과·과부하)면 다음 서버로 — 예전엔 빈 결과를 30일 저장해서 /corrauto가 전부 0 */ } catch (e) {} }
    if (!j) throw new Error("overpass");
    const roads = Object.fromEntries(names.map((n) => [n, []]));
    for (const e of j.elements || []) { const nm = String((e.tags && e.tags.name) || ""); if (roads[nm] && e.geometry) roads[nm].push(e.geometry.map((p) => [+p.lat.toFixed(5), +p.lon.toFixed(5)])); }
    return roads;
  });
  const { stale, err, ...R2 } = R;
  if (!Object.values(R2).some((w) => Array.isArray(w) && w.length)) throw new Error(err || "overpass");
  return R2;
}
// v405: 🧮 /rtpick?nos=143:38955,160:34261,… — OSM 없이 서울 노선 모양(getRoutePath)만으로 「새로 기록할 노선」 비교표
//   번호 뒤 :숫자 = 운영자가 준 하루 이용객(없으면 0). 기존 기록 노선(서울)의 모양을 200m 칸으로 깔고, 후보마다 「아직 안 덮인 km」를 재요
//   점수 = 새로덮는km × (이용객 ÷ 1만) × 배차가중(배차 15분 넘으면 0.6) — 지하철 음영·가로변 여부는 운영자가 표에서 판단
async function rtPick(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const want = String(url.searchParams.get("nos") || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 40).map((x) => { const [no, n] = x.split(":"); return { no: no.trim(), ride: +n || 0 }; });
  if (!want.length) return J({ ok: false, error: "nos", why: "예: /rtpick?nos=143:38955,160:34261,273:33114" });
  const SC = [37.5658, 126.9386];   // 신촌캠(연세대앞)
  const pathOf = async (rid) => rtCached(d, "rpath:" + rid, 7 * 86400e3, async () => ({ p: (await call(env, "busRouteInfo/getRoutePath", { busRouteId: rid })).sort((a, b) => (+a.no || 0) - (+b.no || 0)).map((x) => [+(+x.gpsY).toFixed(5), +(+x.gpsX).toFixed(5)]).filter((x) => x[0] > 30 && x[1] > 120) }));
  const findRid = async (no) => rtCached(d, "rfind:" + no, 7 * 86400e3, async () => { const L = await call(env, "busRouteInfo/getBusRouteList", { strSrch: no }); let h = L.filter((x) => String(x.busRouteNm) === no); if (!h.length) h = L.filter((x) => String(x.busRouteNm).startsWith(no) && /^[가-힣]/.test(String(x.busRouteNm).slice(no.length))); return { list: h.map((x) => ({ rid: String(x.busRouteId), nm: String(x.busRouteNm), type: RT_TYPE[String(x.routeType)] || "", term: +x.term || 0, st: String(x.stStationNm || ""), ed: String(x.edStationNm || "") })) }; });
  const cell = (la, lo) => Math.round(la / 0.0018) + ":" + Math.round(lo / 0.0023);
  const cellsOf = (P) => { const S = new Set(); for (let i = 1; i < P.length; i++) { const a = P[i - 1], b = P[i], n = Math.max(1, Math.ceil(Math.hypot((b[0] - a[0]) * 111000, (b[1] - a[1]) * 88000) / 100)); for (let k = 0; k <= n; k++) S.add(cell(a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n)); } return S; };
  const km = (a, b) => Math.hypot((a[0] - b[0]) * 111, (a[1] - b[1]) * 88);
  // ① 지금 기록 중인 서울 노선 모양 → 덮인 칸
  const covered = new Set(), have = [];
  for (const r of sRoutesOf(env)) { if (r.reg) continue; try { const rid = await routeId(env, r.name); const P = (await pathOf(rid)).p || []; cellsOf(P).forEach((c) => covered.add(c)); have.push(r.name); } catch (e) {} }
  // ② 후보
  const rows = [];
  for (const w of want) {
    try {
      const f = (await findRid(w.no)).list || [];
      if (!f.length) { rows.push({ no: w.no, 이용객: w.ride, 오류: "서울 API에서 못 찾음" }); continue; }
      const ids = f.map((x) => x.rid), S = new Set(); let P0 = [];
      for (const id of ids) { const P = (await pathOf(id)).p || []; if (!P0.length) P0 = P; cellsOf(P).forEach((c) => S.add(c)); }
      let nw = 0; S.forEach((c) => { if (!covered.has(c)) nw++; });
      const term = f[0].term, newKm = +(nw * 0.2).toFixed(1), allKm = +(S.size * 0.2).toFixed(1);
      const near = P0.length ? +Math.min(...P0.map((p) => km(p, SC))).toFixed(1) : null, in5 = +(P0.filter((p) => km(p, SC) <= 5).length / Math.max(1, P0.length) * allKm).toFixed(1);
      rows.push({ no: w.no, 이름: f.map((x) => x.nm).join("·"), 종류: f[0].type, 기점: f[0].st, 종점: f[0].ed, 배차분: term || null, 이용객: w.ride, 길이km: allKm, 새로덮는km: newKm, 새비율: allKm ? Math.round(newKm / allKm * 100) : 0, 신촌최단km: near, 신촌5km안km: in5, 노선ID수: ids.length, 기록중: have.includes(w.no), 점수: +(newKm * (w.ride / 10000) * (term && term > 15 ? 0.6 : 1)).toFixed(1) });
    } catch (e) { rows.push({ no: w.no, 이용객: w.ride, 오류: String(e.message || e).slice(0, 60) }); }
  }
  rows.sort((a, b) => (b.점수 || 0) - (a.점수 || 0));
  return J({ ok: true, 안내: "200m 칸 근사 · 새로덮는km = 지금 기록 중인 서울 노선이 안 지나는 길 · 점수 = 새로덮는km × 이용객(만 명) × 배차가중 · 노선ID수 2 이상이면 호출도 그만큼(A·B처럼)", 기록중서울: have, 덮인칸: covered.size, 후보: rows }, 200, "public, max-age=600");
}
async function corrAuto(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const names = String(url.searchParams.get("roads") || "신촌로,성산로,연희로,양화로,마포대로,통일로,세종대로,의주로").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 12);
  const budget = Math.max(300, Math.min(9000, +url.searchParams.get("budget") || 2400));
  const key = "corr:auto:" + names.join("|");
  if (url.searchParams.get("fresh") === "1") await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind(key).run().catch(() => {});
  try { const c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(key).first(); if (c && !(+JSON.parse(c.v).samples > 0)) await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind(key).run(); } catch (e) {}   // v403: 표본점 0(도로 모양을 못 받은 때)으로 저장된 결과는 다시 계산
  let roads;
  try { roads = await corrRoadsBy(d, names, "37.42,126.76,37.70,127.20"); } catch (e) { return J({ ok: false, error: "roads", why: "OSM 도로 모양을 못 받았어요 — 잠시 뒤 다시" }, 200, "no-store"); }
  const res = await rtCached(d, key, 3 * 86400e3, async () => {
    // ② 도로마다 400m 간격 점 → 근처 정류장 → 노선
    const pts = [];
    for (const [nm, ways] of Object.entries(roads)) for (const w of ways) { let acc = 0; for (let i = 1; i < w.length; i++) { const a = w[i - 1], b = w[i], seg = Math.hypot((b[0] - a[0]) * 111000, (b[1] - a[1]) * 88000); acc += seg; if (acc >= 400) { acc = 0; pts.push([nm, b[0], b[1]]); } } }
    const seenSt = new Set(), cnt = new Map(), meta = new Map();
    const P = pts.length <= 160 ? pts : Array.from({ length: 160 }, (_, i) => pts[Math.floor(i * pts.length / 160)]);   // v403: 도로가 많으면 앞 도로만 보던 걸 → 전체에서 고르게 160점
    for (let i = 0; i < P.length; i += 8) {
      await Promise.all(P.slice(i, i + 8).map(async ([nm, la, lo]) => {
        try {
          const st = await call(env, "stationinfo/getStationByPos", { tmX: String(lo), tmY: String(la), radius: "150" });
          for (const s of st.slice(0, 2)) { const a = String(s.arsId || ""); if (!a || a === "0" || seenSt.has(a)) continue; seenSt.add(a);
            const rs = await call(env, "stationinfo/getRouteByStation", { arsId: a });
            for (const r of rs) { const id = String(r.busRouteId || ""), no = String(r.busRouteNm || ""); if (!id || /^N|심야/.test(no)) continue; cnt.set(id, (cnt.get(id) || 0) + 1); if (!meta.has(id)) meta.set(id, { no, term: +r.term || 0, type: RT_TYPE[r.busRouteType] || "" }); } }
        } catch (e) {}
      }));
    }
    const top = [...cnt.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([id]) => id);
    // v397: 이미 기록하는 서울 노선은 후보에 없어도 모양을 받아 「이미 덮은 구간」으로 먼저 빼요(연세대앞 노선 중복 방지)
    const have = new Set(top.map((id) => (meta.get(id) || {}).no));
    for (const r of sRoutesOf(env)) { if (have.has(r.no)) continue; try { const L = await call(env, "busRouteInfo/getBusRouteList", { strSrch: r.no }); const h = L.find((x) => String(x.busRouteNm) === r.no); if (h) { const id = String(h.busRouteId); if (!meta.has(id)) meta.set(id, { no: r.no, term: +h.term || 0, type: RT_TYPE[h.routeType] || "" }); top.push(id); have.add(r.no); } } catch (e) {} }
    const rows = [];
    for (let i = 0; i < top.length; i += 6) rows.push(...(await Promise.all(top.slice(i, i + 6).map(async (id) => {
      try { const path = (await call(env, "busRouteInfo/getRoutePath", { busRouteId: id })).sort((a, b) => (+a.no || 0) - (+b.no || 0)).map((x) => [+x.gpsY, +x.gpsX]).filter((x) => x[0] > 30 && x[1] > 120);
        return { rid: id, ...meta.get(id), st: cnt.get(id), path: path.length > 1 ? path : null }; } catch (e) { return { rid: id, ...meta.get(id), err: 1 }; }
    }))));
    return { at: Date.now(), samples: P.length, stations: seenSt.size, rows };
  });
  // ③④ 도로 덮기 — 200m 칸 단위
  const cellOf = (la, lo) => Math.round(la / 0.0018) + ":" + Math.round(lo / 0.0023);
  const roadCells = new Map(); for (const [nm, ways] of Object.entries(roads)) for (const w of ways) for (let i = 1; i < w.length; i++) { const a = w[i - 1], b = w[i], n = Math.max(1, Math.ceil(Math.hypot((b[0] - a[0]) * 111000, (b[1] - a[1]) * 88000) / 100)); for (let s = 0; s <= n; s++) { const c = cellOf(a[0] + (b[0] - a[0]) * s / n, a[1] + (b[1] - a[1]) * s / n); if (!roadCells.has(c)) roadCells.set(c, nm); } }
  const cellsOfPath = (path) => { const S = new Set(); for (let i = 1; i < path.length; i++) { const a = path[i - 1], b = path[i], n = Math.max(1, Math.ceil(Math.hypot((b[0] - a[0]) * 111000, (b[1] - a[1]) * 88000) / 100)); for (let s = 0; s <= n; s++) { const c = cellOf(a[0] + (b[0] - a[0]) * s / n, a[1] + (b[1] - a[1]) * s / n); if (roadCells.has(c)) S.add(c); } } return S; };
  const rec = new Set(sRoutesOf(env).map((r) => r.no));
  const R = (res.rows || []).filter((r) => r.path).map((r) => { const S = cellsOfPath(r.path), by = {};   // 기록중 노선 = Cloudflare 변수 ROUTES(없으면 기본 목록) 기준
 S.forEach((c) => { const nm = roadCells.get(c); by[nm] = +(((by[nm] || 0) + 0.2)).toFixed(1); }); return { no: r.no, rid: r.rid, type: r.type, 배차분: r.term || null, 정류장겹침: r.st, 덮는도로km: by, S, 기록중: rec.has(r.no) }; });
  const covered = new Set(); R.filter((r) => r.기록중).forEach((r) => r.S.forEach((c) => covered.add(c)));
  const before = covered.size; let spent = 0; const pick = [];
  for (;;) { let best = null, bv = 0; for (const r of R) { if (r.기록중 || pick.includes(r)) continue; let g = 0; r.S.forEach((c) => { if (!covered.has(c)) g++; }); const w = r.배차분 && r.배차분 > 15 ? 0.6 : 1; if (g * w > bv) { bv = g * w; best = r; } } if (!best || bv < 5 || spent + 300 > budget) break; pick.push(best); best.S.forEach((c) => covered.add(c)); spent += 300; }
  const total = roadCells.size;
  return J({ ok: true, 안내: "덮는도로km는 200m 칸 기준 근사 · 추천은 아직 안 덮인 칸을 많이 덮는 순(배차 15분 넘으면 0.6배) · 4분 간격 하루 약 300회로 계산",
    도로: names, 표본점: res.samples, 정류장: res.stations, 도로칸: total, 지금덮음칸: before, 추천후덮음칸: covered.size, 예산: budget, 추천사용: spent,
    추천: pick.map((r) => ({ no: r.no, type: r.type, 배차분: r.배차분, 덮는도로km: r.덮는도로km })), 이미기록중: R.filter((r) => r.기록중).map((r) => ({ no: r.no, 덮는도로km: r.덮는도로km })), 후보: R.map(({ S, ...x }) => x).sort((a, b) => Object.values(b.덮는도로km).reduce((s, v) => s + v, 0) - Object.values(a.덮는도로km).reduce((s, v) => s + v, 0)), at: res.at }, 200, "public, max-age=600");
}

async function addrApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.VWORLD_KEY) return J({ ok: false, error: "no_key", items: [] }, 200, "public, max-age=3600");
  const q = clean(url.searchParams.get("q"), 60);
  if (!q || q.length < 2) return J({ ok: true, items: [] });
  const v = await rtCached(d, "vw1:" + q, 7 * 86400e3, async () => {
    const one = async (type, extra) => {
      const p = new URLSearchParams({ service: "search", request: "search", version: "2.0", crs: "EPSG:4326", size: "8", page: "1", query: q, type, format: "json", errorformat: "json", key: env.VWORLD_KEY, ...(env.VWORLD_DOMAIN ? { domain: env.VWORLD_DOMAIN } : {}), ...extra });
      // v164: https가 Cloudflare에서 520(연결 실패)이면 http로 다시 — 브이월드는 둘 다 받아요
      const dom = (env.VWORLD_DOMAIN || "durumap.com").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      if (!p.has("domain")) p.set("domain", dom);
      let j = null, errs = [];
      for (const base of ["https://api.vworld.kr", "http://api.vworld.kr"]) {
        try {
          const r0 = await fetch(base + "/req/search?" + p.toString(), { headers: { "User-Agent": "Mozilla/5.0 (durumap)", Referer: "https://" + dom + "/", Accept: "application/json" } });
          const tx = await r0.text();
          try { j = JSON.parse(tx); break; } catch (e) { errs.push(base.slice(0, 5) + " " + r0.status + " " + tx.replace(/\s+/g, " ").slice(0, 60)); }
        } catch (e) { errs.push(base.slice(0, 5) + " " + String(e.message || e).slice(0, 60)); }
      }
      if (!j) throw new Error(errs.join(" | "));
      const r = j && j.response;
      if (!r || r.status === "ERROR") throw new Error("VW " + JSON.stringify((r && r.error) || {}).slice(0, 80));
      return ((r.result && r.result.items) || []).map((x) => ({
        t: type === "place" ? "p" : "a",
        n: String(type === "place" ? x.title || "" : (x.address && (x.address.road || x.address.parcel)) || x.title || ""),
        a: String((x.address && (x.address.road || x.address.parcel)) || ""),
        c: String(x.category || ""),
        y: +((x.point && x.point.y) || 0), x: +((x.point && x.point.x) || 0),
      })).filter((x) => x.n && x.y && x.x);
    };
    let bad = 0, why = "";
    const [a, p] = await Promise.all([one("address", { category: "road" }).catch((e) => { bad++; why = why || String(e.message || e); return []; }), one("place", {}).catch((e) => { bad++; why = why || String(e.message || e); return []; })]);
    if (bad === 2) throw new Error("vworld_fail " + why.slice(0, 160));   // 둘 다 실패면 저장하지 않아요(키 승인 전 빈 결과가 7일 남지 않게)
    return { items: [...p.slice(0, 6), ...a.slice(0, 5)] };
  });
  if (v.err && !v.items) return J({ ok: false, error: "lookup", why: v.err, items: [] }, 200);
  return J({ ok: true, items: v.items || [] }, 200, "public, max-age=3600");
}
async function tLineApi(req, env, url, ctx) {
  const d = await db(env);
  if (!d) return NO_DB();
  { const g = /^GGB(\d{9})$/.exec(url.searchParams.get("rid") || "");   // s484: TAGO의 경기 노선 번호는 GGB+경기도 노선 번호 → 경기도 API(저장본)로 바로. TAGO는 여기서 자주 502였어요
    if (g && url.searchParams.get("bus") === "0") { try { const j = await (await ggLineApi(req, env, new URL(`https://x/gline?rid=${g[1]}&bus=0`), ctx)).json(); if (j && j.ok && j.stops.length) return J({ ok: true, rid: "GGB" + g[1], tago: true, no: clean(url.searchParams.get("no"), 20) || j.no, hw: j.hw || 0, type: j.type || "", info: { a: j.a, b: j.b, f1: j.f1, l1: j.l1, iv: j.hw || 0 }, stops: j.stops.map((x) => ({ ...x, id: "GGB" + x.id })), bus: [] }, 200, "public, max-age=3600"); } catch (e) {} } }
  const c = (url.searchParams.get("c") || "").replace(/\D/g, ""), rid = clean(url.searchParams.get("rid"), 30);
  if (!c || !rid) return J({ ok: false, error: "c,rid" }, 400);
  const p0 = swr(d, `tlst:${c}:${rid}`, 86400e3, async () => ({
    stops: rowsOf(await tagoAny(env, "BusRouteInfoInqireService/getRouteAcctoThrghSttnList", { cityCode: c, routeId: rid, numOfRows: "400" }), "nodeid")
      .map((x) => ({ seq: +x.nodeord, id: String(x.nodeid), n: String(x.nodenm || ""), ars: String(x.nodeno || ""), x: +x.gpslong, y: +x.gpslati, ud: String(x.updowncd || "") })).sort((p, q) => p.seq - q.seq),
  }), ctx);
  try { if (ctx) ctx.waitUntil(p0.catch(() => {})); } catch (e) {}   // s482: 앱이 먼저 포기해도 끝까지 받아 저장해요
  const st = await p0;
  if (!st.stops) return J({ ok: false, error: "route", why: st.err }, 502);
  // v161: 배차간격(분) — 노선정보(intervaltime), 7일 저장
  const inf = await swr(d, `tinfo2:${c}:${rid}`, 7 * 86400e3, async () => { const x = rowsOf(await tagoAny(env, "BusRouteInfoInqireService/getRouteInfoIem", { cityCode: c, routeId: rid }), "routeid")[0] || {}; const t = (v) => { const m = /^(\d{1,2}):?(\d{2})$/.exec(String(v || "").trim()); return m ? m[1].padStart(2, "0") + ":" + m[2] : ""; }; return { hw: +x.intervaltime || 0, type: String(x.routetp || ""), info: { a: String(x.startnodenm || ""), b: String(x.endnodenm || ""), f1: t(x.startvehicletime), l1: t(x.endvehicletime), iv: +x.intervaltime || 0, ivSat: +x.intervalsattime || 0, ivSun: +x.intervalsuntime || 0 } }; }, ctx);   // v332: 기점·종점·첫차·막차·토·일 배차
  if (url.searchParams.get("bus") === "0") return J({ ok: true, rid, tago: true, no: clean(url.searchParams.get("no"), 20), hw: inf.hw || 0, type: inf.type || "", info: inf.info || null, stops: st.stops, bus: [] }, 200, "public, max-age=3600");
  const b = await rtCached(d, `tpos:${c}:${rid}`, 45e3, async () => ({
    bus: rowsOf(await tagoAny(env, "BusLcInfoInqireService/getRouteAcctoBusLcList", { cityCode: c, routeId: rid }), "nodeord")
      .map((x) => ({ ord: +x.nodeord, veh: String(x.vehicleno || ""), no: String(x.vehicleno || "").slice(-4), x: +x.gpslong, y: +x.gpslati, stop: true })),
  }));
  let bus = b.bus || [];
  await oppLog(d, `tg:${c}:${rid}`, bus, clean(url.searchParams.get("no"), 20));   // v385: 보는 김에 기록
  // v93: 인천 노선이면 인천시 버스위치(getBusRouteLocation)로 혼잡도·막차를 차량번호로 맞춰 붙여요
  if (/^ICB\d+$/.test(rid) && env.BUS_KEY && bus.length) {
    const ic = await rtCached(d, "icpos:" + rid, 45e3, async () => {
      const t = await (await fetch(`https://apis.data.go.kr/6280000/busLocationService/getBusRouteLocation?serviceKey=${encodeURIComponent(env.BUS_KEY)}&pageNo=1&numOfRows=100&routeId=${icId(rid.slice(3))}`)).text();
      return { rows: xmlItems(t, "itemList").map((x) => ({ p: String(x.BUS_NUM_PLATE || "").replace(/\s/g, ""), cg: { 1: "여유", 2: "보통", 3: "혼잡", 4: "매우혼잡" }[x.CONGESTION] || "", last: x.LASTBUSYN === "1", low: x.LOW_TP_CD === "1", st: x.REMAIND_SEAT })) };
    }), seated = ggSeatOk(inf.type) || icSeated(url.searchParams.get("no"));
    const m = new Map((ic.rows || []).map((x) => [x.p, x]));
    bus = bus.map((x) => { const r = m.get(String(x.veh).replace(/\s/g, "")); return r ? { ...x, cg: r.cg, low: r.low || x.low, last: r.last, seat: icSeat(r.st, seated) } : x; });
  }
  return J({ ok: true, rid, tago: true, no: clean(url.searchParams.get("no"), 20), hw: inf.hw || 0, type: inf.type || "", info: inf.info || null, stops: st.stops, bus, busErr: b.err || null }, 200, "public, max-age=20");
}

// ---- v91: 지방 지하철 시간표 — 부산(부산교통공사, BUS_KEY) · 대구(대구교통공사, 키 없음). 역·요일별 7일 저장 ----
const DJ_ST = ["판암", "신흥", "대동", "대전", "중앙로", "중구청", "서대전네거리", "오룡", "용문", "탄방", "시청", "정부청사", "갈마", "월평", "갑천", "유성온천", "구암", "현충원", "월드컵경기장", "노은", "지족", "반석"];   // 역번호 101~122
const BS_CODES = { 1: [95, 134], 2: [201, 243], 3: [301, 317], 4: [401, 414] };
const BS_TT = "https://apis.data.go.kr/B551542/trainTime/getTrainTime";
const ltNm = (s) => String(s || "").replace(/\s|역$/g, "").replace(/\(.*\)$/, "");
async function bsMap(env, d, ln) {
  return rtCached(d, "bsmap2:" + ln, 30 * 86400e3, async () => {   // v210: 역 이름표가 일부만 받아진 채 30일 저장되던 문제 — 빠진 역은 한 번 더 받고, 80% 넘게 채워져야 저장
    const [a, b] = BS_CODES[ln] || [];
    if (!a) throw new Error("line");
    const codes = []; for (let c = a; c <= b; c++) codes.push(c);
    const res = await Promise.allSettled(codes.map(async (c) => {
      const j = await getJson(`${BS_TT}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&act=json&numOfRows=1&pageNo=1&day=1&scode=${c}`);
      const r = rowsOf(j, "scode")[0];
      return r ? [String(c), String(r.sname || "")] : null;
    }));
    const map = {}; res.forEach((r) => { if (r.status === "fulfilled" && r.value) map[r.value[0]] = r.value[1]; });
    for (const c of codes) {
      if (map[String(c)]) continue;
      try { const j = await getJson(`${BS_TT}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&act=json&numOfRows=1&pageNo=1&day=1&scode=${c}`); const r = rowsOf(j, "scode")[0]; if (r) map[String(c)] = String(r.sname || ""); } catch (e) {}
    }
    if (!Object.keys(map).length) throw new Error("bs_map_empty");
    if (Object.keys(map).length < codes.length * 0.8) throw new Error(`bs_map_part ${Object.keys(map).length}/${codes.length}`);
    return { map };
  });
}
async function lttApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const op = url.searchParams.get("op"), ln = (url.searchParams.get("ln") || "").replace(/\D/g, ""), st = ltNm(clean(url.searchParams.get("st"), 20));
  const week = ["1", "2", "3"].includes(url.searchParams.get("week")) ? url.searchParams.get("week") : "1";
  if (!st || !ln || !["bs", "dg", "dj", "gj"].includes(op)) return J({ ok: false, error: "params" }, 400);
  const fix = (t) => { const m = /(\d{1,2}):(\d{2})/.exec(t); return m ? m[1].padStart(2, "0") + ":" + m[2] : ""; };
  const srt = (a) => a.filter((x) => x.t).sort((p, q) => (p.t < "04" ? "3" + p.t : p.t).localeCompare(q.t < "04" ? "3" + q.t : q.t));
  const r = await rtCached(d, `ltt:${op}:${ln}:${st}:${week}`, 7 * 86400e3, async () => {
    if (op === "gj") {   // v92: 광주 — 역 이름으로 물어보고, 이름 필터가 안 먹으면(전체가 오면) 전체를 받아 7일 저장
      if (!env.BUS_KEY) throw new Error("no_key");
      const U = (p) => `https://apis.data.go.kr/B551232/grtcTimetable/timetable?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${new URLSearchParams(p)}`;
      const parse = (t) => [...t.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => { const g = (k) => ((new RegExp(`<${k}>([^<]*)</${k}>`).exec(m[1]) || [])[1] || "").trim(); return { st: ltNm(g("subwayName")), day: g("day"), dir: g("direction"), t: g("time"), to: ltNm(g("endName")) }; });
      const total = (t) => +((/<totalCount>(\d+)<\/totalCount>/.exec(t) || [])[1] || 0);
      const get = async (p) => (await fetch(U(p), { headers: { "User-Agent": "durumap-now/1.0" } })).text();
      let rows;
      const t1 = await get({ pageNo: "1", numOfRows: "3000", SUBWAY_NAME: st + "역" });
      const r1 = parse(t1).filter((x) => x.st === st);
      if (total(t1) <= 3000 && r1.length) rows = r1;
      else {
        const A = await rtCached(d, "gjall", 7 * 86400e3, async () => {
          const n = Math.min(20, Math.ceil(total(t1) / 1000) || 12), pages = await Promise.all(Array.from({ length: n }, (_, i) => get({ pageNo: String(i + 1), numOfRows: "1000" })));
          const all = {};
          pages.flatMap(parse).forEach((x) => { (all[x.st] = all[x.st] || []).push(`${x.day}|${x.dir}|${x.t}|${x.to}`); });
          if (!Object.keys(all).length) throw new Error("gj_empty");
          return { all };
        });
        if (!A.all) throw new Error(A.err || "gj");
        rows = (A.all[st] || []).map((x) => { const [day, dir, t, to] = x.split("|"); return { day, dir, t, to }; });
      }
      const want = { 1: /평일/, 2: /토/, 3: /휴|일요|공휴/ }[week];
      const mk = (dr) => srt(rows.filter((x) => want.test(x.day) && x.dir === dr).map((x) => ({ t: fix(x.t.length === 4 ? x.t.slice(0, 2) + ":" + x.t.slice(2) : x.t), to: x.to, from: "", ex: false })));
      const up = mk("1"), down = mk("2");
      if (!up.length && !down.length) throw new Error("gj_station");
      return { up, down };
    }
    if (op === "dj") {   // v92: 대전 — 전 역 시간표를 한 번에 받아(7일 저장) 이 역만 골라요
      const no = DJ_ST.indexOf(st);
      if (no < 0) throw new Error("dj_station");
      const A = await rtCached(d, "djall", 7 * 86400e3, async () => {
        if (!env.BUS_KEY) throw new Error("no_key");
        const t = await (await fetch(`https://apis.data.go.kr/B554695/TimeTableSVC/getAllTimeTable?serviceKey=${encodeURIComponent(env.BUS_KEY)}`, { headers: { "User-Agent": "durumap-now/1.0" } })).text();
        const all = {};
        for (const m of t.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
          const g = (k) => ((new RegExp(`<${k}>([^<]*)</${k}>`).exec(m[1]) || [])[1] || "").trim();
          const key = `${g("stNum")}:${g("dayType")}:${g("drctType")}`, h = +g("tmZone") % 24;
          (all[key] = all[key] || []).push(...g("tmList").split(/\s+/).filter(Boolean).map((x) => { const mm = /^(\d{1,2})(?:\(([^)]+)\))?$/.exec(x); return mm ? `${String(h).padStart(2, "0")}:${mm[1].padStart(2, "0")}${mm[2] ? "|" + mm[2] : ""}` : null; }).filter(Boolean));
        }
        if (!Object.keys(all).length) throw new Error("dj_empty");
        return { all };
      });
      if (!A.all) throw new Error(A.err || "dj");
      const day = week === "1" ? "0" : "1", mk = (dr, def) => srt((A.all[`${101 + no}:${day}:${dr}`] || []).map((x) => { const [t, to] = x.split("|"); return { t, to: to || def, from: "", ex: false }; }));
      return { up: mk("0", "판암"), down: mk("1", "반석") };   // 0 = 판암 방면, 1 = 반석 방면
    }
    if (op === "dg") {
      const type = { 1: "WEEKDAY", 2: "SAT", 3: "HOLIDAY" }[week], dir = {};
      for (const [k, m] of [["up", "UP"], ["down", "DOWN"]]) {
        const q = new URLSearchParams({ STT_NM: st, LINE_CD: ln, SCHEDULE_METH: m, SCHEDULE_TYPE: type });
        const t = await (await fetch(`https://www.dtro.or.kr/open_content_new/ko/OpenApi/stationTime.php?${q}`, { headers: { "User-Agent": "durumap-now/1.0" } })).text();
        const sc = (/<SCHEDULE>([\s\S]*?)<\/SCHEDULE>/.exec(t) || [])[1] || "";
        dir[k] = srt(sc.split(",").map((x) => { x = x.trim(); const to = (/\(([^)]+)\)/.exec(x) || [])[1] || ""; return { t: fix(x), to, from: "", ex: false }; }));
      }
      if (!dir.up.length && !dir.down.length) throw new Error("dg_empty");
      return { up: dir.up, down: dir.down };
    }
    throw new Error("bs_use_tsub");   // v210: 부산교통공사 시각표 API는 역 이름표를 받는 데만 40번씩 불러서 하루 한도(1,000)를 금방 써요 → 부산은 TAGO(/tsub)로 받아요
    if (!env.BUS_KEY) throw new Error("no_key");
    const M = await bsMap(env, d, ln);
    if (!M.map) throw new Error(M.err || "bs_map");
    const code = Object.keys(M.map).find((c) => ltNm(M.map[c]) === st);
    if (!code) throw new Error("bs_station " + Object.values(M.map).slice(0, 6).join(","));
    const j = await getJson(`${BS_TT}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&act=json&numOfRows=1000&pageNo=1&day=${week}&scode=${code}`);
    const rows = rowsOf(j, "arrtime").map((x) => ({ t: fix(x.arrtime), to: M.map[String(x.endcode)] || "", from: "", ex: false, ud: String(x.updown) }));
    return { up: srt(rows.filter((x) => x.ud === "0")), down: srt(rows.filter((x) => x.ud === "1")) };
  });
  if (!r.up) return J({ ok: false, error: "tt", why: r.err }, 502);
  return J({ ok: true, tt: { week, up: r.up, down: r.down } }, 200, "public, max-age=3600");
}

// ---- v93: 부산 도시철도 알림(운행상태·이례상황) — 부산광역시 MetroNoticeService(BUS_KEY). 5분 저장. 알림이 없으면 NODATA(03) ----
async function bsNoticeApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const r = await rtCached(d, "bsnotice", 5 * 60e3, async () => {
    if (!env.BUS_KEY) throw new Error("no_key");
    const t = await (await fetch(`https://apis.data.go.kr/6260000/MetroNoticeService/getMetroNotice?serviceKey=${encodeURIComponent(env.BUS_KEY)}&pageNo=1&numOfRows=20&resultType=json`, { headers: { "User-Agent": "durumap-now/1.0" } })).text();
    if (/NODATA|<resultCode>03</.test(t)) return { items: [] };
    let j; try { j = JSON.parse(t); } catch (e) { throw new Error("bsnotice " + t.slice(0, 60)); }
    const st = [j]; let rows = [];
    while (st.length) { const x = st.pop(); if (Array.isArray(x)) { if (x.length && x[0] && typeof x[0] === "object" && !Array.isArray(x[0])) { rows = x; break; } x.forEach((y) => st.push(y)); } else if (x && typeof x === "object") { if (x.item && !Array.isArray(x.item) && typeof x.item === "object") { rows = [x.item]; break; } Object.values(x).forEach((y) => st.push(y)); } }
    // 칸 이름을 몰라도: 날짜·코드가 아닌 글자 칸을 길이 순으로 골라요
    return { items: rows.slice(0, 10).map((o) => { const v = Object.entries(o).filter(([k, x]) => typeof x === "string" && x.trim() && !/^(\d[\d\-.: ]*|[A-Z0-9_]{1,6})$/.test(x.trim()) && !/code|cd$|no$|id$/i.test(k));
      const dt = Object.entries(o).find(([k, x]) => /dt|date|time|ymd/i.test(k) && x); v.sort((a, b) => a[1].length - b[1].length);
      return { title: (v[0] || [])[1] || "", body: v.slice(1).map((x) => x[1]).join(" · ").slice(0, 300), at: dt ? String(dt[1]) : "" }; }).filter((x) => x.title || x.body) };
  });
  return J({ ok: !r.err, items: r.items || [], err: r.err || null }, 200, "public, max-age=120");
}

// ---- v93: 부산 역 편의시설 — 부산교통공사 publicFacility(BUS_KEY, 역코드). 7일 저장 ----
async function bsFacApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const ln = (url.searchParams.get("ln") || "").replace(/\D/g, ""), st = ltNm(clean(url.searchParams.get("st"), 20));
  if (!ln || !st) return J({ ok: false, error: "params" }, 400);
  const r = await rtCached(d, `bsfac2:${ln}:${st}`, 7 * 86400e3, async () => {
    if (!env.BUS_KEY) throw new Error("no_key");
    const M = await bsMap(env, d, ln);
    if (!M.map) throw new Error(M.err || "bs_map");
    const code = Object.keys(M.map).find((c) => ltNm(M.map[c]) === st);
    if (!code) throw new Error("bs_station");
    const K = encodeURIComponent(env.BUS_KEY);
    // v196: 부산교통공사 역사 정보(B551542/stationInfo) — 역 주소·대표 전화도 같이(실패해도 편의시설은 그대로)
    const [fr, si] = await Promise.allSettled([
      getJson(`https://apis.data.go.kr/B551542/publicFacility/getPublicFacility?serviceKey=${K}&pageNo=1&numOfRows=5&act=json&scode=${code}`),
      getJson(`https://apis.data.go.kr/B551542/stationInfo/getStationInfo?serviceKey=${K}&pageNo=1&numOfRows=5&act=json&scode=${code}`),
    ]);
    if (fr.status !== "fulfilled" && si.status !== "fulfilled") throw fr.reason || new Error("bs_fac");
    const o = (fr.status === "fulfilled" ? rowsOf(fr.value, "scode")[0] : null) || {};
    const inf = (si.status === "fulfilled" ? rowsOf(si.value, "scode")[0] : null) || {};
    const sp = (v) => String(v == null ? "" : v).split(";").map((x) => x.trim());
    const items = [];
    const bl = sp(o.bicycleLocation), be = sp(o.bicycleEa);
    bl.forEach((x, i) => { if (x) items.push({ k: "bike", dtlPstn: [x, be[i]].filter(Boolean).join(" · "), src: "bs" }); });
    const pb = sp(o.parkingBigo), pn = sp(o.parking);
    pn.forEach((x, i) => { if (x) items.push({ k: "park", dtlPstn: [pb[i], x + "면"].filter(Boolean).join(" · "), src: "bs" }); });
    if (o.cabinetS || o.cabinetM || o.cabinetL) items.push({ k: "locker", dtlPstn: [o.cabinetS && "소 " + o.cabinetS, o.cabinetM && "중 " + o.cabinetM, o.cabinetL && "대 " + o.cabinetL, o.cabinetCost].filter(Boolean).join(" · "), src: "bs" });
    if (o.atm || o.atmLocational) items.push({ k: "atm", dtlPstn: [o.atmLocational, o.atmApparatus].filter(Boolean).join(" · ") || String(o.atm), src: "bs" });
    if (inf.saddr) items.unshift({ k: "addr", dtlPstn: String(inf.saddr).trim(), src: "bs" });
    if (inf.stel) items.push({ k: "tel", dtlPstn: String(inf.stel).trim(), src: "bs" });
    return { items };
  });
  return J({ ok: !r.err, st, items: r.items || [], err: r.err || null, src: "bs" }, 200, "public, max-age=3600");
}

// ---- v197: 부산 지하철 역간 소요시간 — 부산교통공사 역간 거리 및 소요시간(B551542/distance, BUS_KEY). 노선별로 모든 역을 한 번씩 물어 90일 저장 ----
//  time=달리는 시간(초), stoppingTime=정차 시간(초). 두루맵 엔진이 노선 평균속도 대신 이 값으로 구간 시간을 계산해요
async function bsDistApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const ln = (url.searchParams.get("ln") || "").replace(/\D/g, "");
  if (!BS_CODES[ln]) return J({ ok: false, error: "ln" }, 400);
  const r = await rtCached(d, `bsdist:${ln}`, 90 * 86400e3, async () => {
    if (!env.BUS_KEY) throw new Error("no_key");
    const [a, b] = BS_CODES[ln], codes = [];
    for (let c = a; c <= b; c++) codes.push(c);
    const K = encodeURIComponent(env.BUS_KEY);
    const res = await Promise.allSettled(codes.map((c) => getJson(`https://apis.data.go.kr/B551542/distance/getDistance?serviceKey=${K}&pageNo=1&numOfRows=20&act=json&scode=${c}`)));
    const seen = new Map();
    let ok = 0;
    res.forEach((x) => {
      if (x.status !== "fulfilled") return;
      const rows = rowsOf(x.value, "startSc");
      if (rows.length) ok++;
      rows.forEach((o) => {
        const A = String(o.startSn || "").trim(), B = String(o.endSn || "").trim(), t = (+o.time || 0) + (+o.stoppingTime || 0);
        if (!A || !B || !(t > 0) || t > 1800) return;
        seen.set(A + ">" + B, [A, B, t, +o.dist || 0, o.exchange === "Y" ? 1 : 0]);
      });
    });
    if (ok < codes.length / 2) throw new Error(`bs_dist_partial ${ok}/${codes.length}`);
    return { e: [...seen.values()] };
  });
  return J({ ok: !r.err, ln, e: r.e || [], err: r.err || null }, 200, "public, max-age=86400");
}

// ---- v198: 대전 1호선 역간 소요시간·거리·요금 — 대전교통공사 TimeDistSVC/getTimeDist01(XML, BUS_KEY). 이웃 역 21구간 + 끝↔끝 1번, 90일 저장 ----
async function djDistApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const r = await rtCached(d, "djdist", 90 * 86400e3, async () => {
    if (!env.BUS_KEY) throw new Error("no_key");
    const K = encodeURIComponent(env.BUS_KEY);
    const tag = (t, k) => { const m = new RegExp(`<${k}>\\s*([^<]*?)\\s*</${k}>`).exec(t); return m ? m[1] : ""; };
    const one = async (a, b) => {
      const t = await (await fetch(`https://apis.data.go.kr/B554695/TimeDistSVC/getTimeDist01?serviceKey=${K}&strstnno=${a}&endstnno=${b}`, { headers: { "User-Agent": "durumap-now/1.0" } })).text();
      const sec = (+tag(t, "min") || 0) * 60 + (+tag(t, "sec") || 0);
      if (!(sec > 0)) throw new Error("dj_dist " + t.slice(0, 60));
      return { sec, km: +tag(t, "distfloat") || 0, fee: +tag(t, "fee") || 0 };
    };
    const pairs = []; for (let i = 0; i + 1 < DJ_ST.length; i++) pairs.push(i);
    const res = await Promise.allSettled(pairs.map((i) => one(101 + i, 102 + i)));
    const e = [];
    res.forEach((x, k) => { if (x.status === "fulfilled") e.push([DJ_ST[pairs[k]], DJ_ST[pairs[k] + 1], x.value.sec, x.value.km]); });
    if (e.length < pairs.length / 2) throw new Error(`dj_dist_partial ${e.length}/${pairs.length}`);
    let fee = null; try { const w = await one(101, 100 + DJ_ST.length); fee = { base: null, whole: w.fee, km: w.km }; } catch (_) {}
    return { e, fee };
  });
  return J({ ok: !r.err, e: r.e || [], fee: r.fee || null, err: r.err || null }, 200, "public, max-age=86400");
}

// ---- v200: 대전 1호선 역 정보·편의시설 — 대전교통공사 StationInfoSVC/getAllStationInfo(XML, BUS_KEY) 한 번에 22역, 30일 저장 ----
async function djFacApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const st = String(clean(url.searchParams.get("st"), 20) || "").replace(/역$/, "");
  if (!st) return J({ ok: false, error: "st" }, 400);
  const all = await rtCached(d, "djall", 30 * 86400e3, async () => {
    if (!env.BUS_KEY) throw new Error("no_key");
    const t = await (await fetch(`https://apis.data.go.kr/B554695/StationInfoSVC/getAllStationInfo?serviceKey=${encodeURIComponent(env.BUS_KEY)}`, { headers: { "User-Agent": "durumap-now/1.0" } })).text();
    const strip = (x) => x.replace(/<\/li>/g, " ").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
    const rows = [...t.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
      const o = {};
      for (const k of ["stationName", "stationAddr", "stationTel", "elevatorFac", "toilet", "bikeStorageYn", "transferParkingYn", "lactationRoomYn", "lostPropertyCenterYn", "wheelchairChargingYn", "wheelchairLiftYn", "stationExit", "stationStruct", "screenDoor", "platform", "stationOrigin"]) {
        const r = new RegExp(`<${k}>([\\s\\S]*?)</${k}>`).exec(m[1]);
        o[k] = r ? strip(r[1]) : "";
      }
      o.n = o.stationName.replace(/역$/, "");
      return o;
    }).filter((o) => o.n);
    if (!rows.length) throw new Error("dj_info " + t.slice(0, 60));
    return { rows };
  });
  if (all.err && !all.rows) return J({ ok: false, st, items: [], err: all.err }, 200, "public, max-age=300");
  const o = (all.rows || []).find((x) => x.n === st);
  if (!o) return J({ ok: true, st, items: [], src: "dj" }, 200, "public, max-age=3600");
  const Y = (v) => v === "Y", items = [], add = (k, v) => { if (v) items.push({ k, dtlPstn: v, src: "dj" }); };
  add("addr", o.stationAddr && "대전 " + o.stationAddr);
  add("elev", o.elevatorFac);
  add("toilet", o.toilet && (/안/.test(o.toilet) ? "개찰구 안" : /바깥|밖/.test(o.toilet) ? "개찰구 밖" : o.toilet));
  add("exit", o.stationExit);
  add("struct", [o.stationStruct, o.platform && "승강장 " + o.platform, o.screenDoor && "스크린도어 " + o.screenDoor].filter(Boolean).join(" · "));
  if (Y(o.bikeStorageYn)) add("bike", "있어요");
  if (Y(o.transferParkingYn)) add("park", "있어요");
  if (Y(o.lactationRoomYn)) add("nurse", "있어요");
  if (Y(o.lostPropertyCenterYn)) add("lost", "있어요");
  if (Y(o.wheelchairChargingYn)) add("wcharge", "있어요");
  if (Y(o.wheelchairLiftYn)) add("lift", "있어요");
  add("tel", o.stationTel);
  add("origin", o.stationOrigin && o.stationOrigin.slice(0, 400));
  return J({ ok: true, st, items, src: "dj", err: all.err || null }, 200, "public, max-age=3600");
}

// ---- v204: 대구 1~3호선 역간 소요시간 — 대구교통공사엔 역간 시간 API가 없어서, 역마다 평일 시간표(대구교통공사 홈페이지 공개 자료)를 받아
//  이웃한 두 역의 "같은 열차가 지나는 시각 차이"로 구간 시간을 구해요. 노선 하나에 역 수만큼(30여 번) 부르고 90일 저장.
//  역 순서는 길찾기 화면이 보내요(st=역1|역2|…). 70% 넘는 역의 시간표를 받은 경우에만 저장해요
async function dgDistApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const ln = (url.searchParams.get("ln") || "").replace(/\D/g, "");
  if (!["1", "2", "3"].includes(ln)) return J({ ok: false, error: "ln" }, 400);
  const names = String(url.searchParams.get("st") || "").split("|").map((x) => ltNm(x).slice(0, 20)).filter(Boolean).slice(0, 45);
  const r = await rtCached(d, `dgdist:${ln}`, 90 * 86400e3, async () => {
    if (names.length < 5) throw new Error("st_list");
    const mins = (x) => { const m = /(\d{1,2}):(\d{2})/.exec(x); if (!m) return null; let v = +m[1] * 60 + +m[2]; if (v < 240) v += 1440; return v; };
    const one = async (st) => {
      const q = new URLSearchParams({ STT_NM: st, LINE_CD: ln, SCHEDULE_METH: "DOWN", SCHEDULE_TYPE: "WEEKDAY" });
      const t = await (await fetch(`https://www.dtro.or.kr/open_content_new/ko/OpenApi/stationTime.php?${q}`, { headers: { "User-Agent": "durumap-now/1.0" } })).text();
      const sc = (/<SCHEDULE>([\s\S]*?)<\/SCHEDULE>/.exec(t) || [])[1] || "";
      return sc.split(",").map((x) => mins(x.trim())).filter((v) => v != null).sort((a, b) => a - b);
    };
    const T = await Promise.all(names.map((n) => one(n).catch(() => [])));
    const got = T.filter((x) => x.length > 10).length;
    if (got < names.length * 0.7) throw new Error(`dg_partial ${got}/${names.length}`);
    const gap = (A, B) => {   // A 다음에 B를 지나는 열차의 시각 차이(분) 평균 — 0~8분 사이만
      const ds = [];
      let j = 0;
      for (const a of A) { while (j < B.length && B[j] < a) j++; if (j < B.length && B[j] - a <= 8) ds.push(B[j] - a); }
      if (ds.length < 10) return null;
      ds.sort((p, q) => p - q);
      const mid = ds.slice(Math.floor(ds.length * 0.1), Math.ceil(ds.length * 0.9));
      return mid.reduce((p, q) => p + q, 0) / mid.length;
    };
    const e = [];
    for (let i = 0; i + 1 < names.length; i++) {
      const A = T[i], B = T[i + 1];
      if (A.length < 10 || B.length < 10) continue;
      const f = gap(A, B), b = gap(B, A);   // 시간표 방향을 몰라서 둘 다 재고 짧은 쪽(진짜 구간 시간)을 써요
      const m = f == null ? b : b == null ? f : Math.min(f, b);
      if (m != null && m >= 0.8 && m <= 8) e.push([names[i], names[i + 1], Math.round(m * 60)]);
    }
    if (e.length < (names.length - 1) * 0.6) throw new Error(`dg_edges ${e.length}`);
    return { e, n: names.length };
  });
  return J({ ok: !r.err, ln, e: r.e || [], err: r.err || null }, 200, "public, max-age=86400");
}

// ---- v94: 🛰 초정밀버스 실시간 위치 (행정안전부·한국지역정보개발원 B551982/rte/rtm_loc_info · BUS_KEY) ----
// 지역(stdgCd) 단위로 차량별 '마지막 보고 위치'가 와요. 옛 기록이 섞여서 최근 5분 안에 보고된 것만 써요. 지역마다 40초 저장.
async function kbusApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const cd = (url.searchParams.get("cd") || "").replace(/\D/g, "").slice(0, 10);
  if (cd.length !== 10) return J({ ok: false, error: "cd" }, 400);
  const K = encodeURIComponent(env.BUS_KEY || "");
  const pages = async (svc, max, key = "rteId") => {   // 크게(5000개) 먼저 물어보고, 서버가 덜 주면 그 크기로 나눠 받아요(최대 max번 호출)
    const get = (p, n) => getJson(`https://apis.data.go.kr/B551982/rte/${svc}?serviceKey=${K}&type=JSON&numOfRows=${n}&pageNo=${p}&stdgCd=${cd}`);
    let j1 = await get(1, 5000).catch(() => null), r1 = rowsOf(j1, key);
    if (!r1.length) { j1 = await get(1, 1000); r1 = rowsOf(j1, key); }   // 5000개를 거절하면 1000개씩
    const tot = +(j1 && j1.body && j1.body.totalCount) || 0, per = Math.max(r1.length, 1000);
    const need = Math.min(max, Math.ceil(tot / per));
    const rest = r1.length >= tot ? [] : await Promise.all(Array.from({ length: Math.max(0, need - 1) }, (_, i) => get(i + 2, per).catch(() => null)));
    return { rows: r1.concat(rest.flatMap((j) => rowsOf(j, key))), tot };
  };
  // 노선 ID → 번호 (울산처럼 위치 정보에 번호가 비어 오는 지역용) · 7일 저장
  const R = await rtCached(d, "kroute:" + cd, 7 * 86400e3, async () => {
    if (!env.BUS_KEY) throw new Error("no_key");
    const { rows } = await pages("mst_info", 5);
    return { m: Object.fromEntries(rows.map((x) => [String(x.rteId), [String(x.rteNo || ""), String(x.rteType || ""), String(x.edpnt || "")]])) };
  });
  const r = await rtCached(d, "kbus:" + cd, 25e3, async () => {
    if (!env.BUS_KEY) throw new Error("no_key");
    const { rows, tot } = await pages("rtm_loc_info", 17, "vhclNo");   // 구미는 1만6천 줄   // 여수처럼 8천 줄 넘는 지역도 있어요
    const k = kstNow(), now = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate(), k.getUTCHours(), k.getUTCMinutes(), k.getUTCSeconds());
    const at = (t) => (/^\d{14}$/.test(t) ? Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10), +t.slice(10, 12), +t.slice(12, 14)) : 0);
    const best = new Map();   // 같은 차가 노선별로 여러 줄 → 가장 최근 것 하나
    rows.forEach((x) => { const b = { v: String(x.vhclNo), no: String(x.rteNo || ""), rid: String(x.rteId || ""), y: +x.lat, x: +x.lot, dir: +x.oprDrct || 0, spd: +x.oprSpd || 0, age: Math.round((now - at(String(x.totDt || ""))) / 1000) };
      if (!b.x || !b.y || b.age < -120 || b.age > 300) return; const o = best.get(b.v); if (!o || b.age < o.age) best.set(b.v, b); });
    return { bus: [...best.values()], total: tot };
  });
  if (r.err && !r.bus) return J({ ok: false, error: "kbus", why: r.err }, 502);
  const M = R.m || {};
  const bus = (r.bus || []).map((b) => { const m = M[b.rid] || []; return { ...b, no: (b.no && b.no.length <= 6 ? b.no : "") || m[0] || "", type: m[1] || "", to: m[2] || "" }; });   // 광양처럼 번호 칸에 긴 코드가 오면 노선 정보 번호를 써요
  return J({ ok: true, cd, bus, total: r.total || 0, age: r.age || 0 }, 200, "public, max-age=20");
}
const CITY_NM = { "21": "부산", "22": "대구", "23": "인천", "24": "광주", "25": "대전", "26": "울산", "12": "세종", "38": "창원", "39": "제주" };
// v95: 정류장 이름·번호 검색 — 서울(정류소정보) + 경기 + 지방(TAGO, 화면 도시). 하루 저장
async function stopSearchApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const q = String(url.searchParams.get("q") || "").replace(/[^0-9A-Za-z가-힣.\-]/g, "").slice(0, 20);
  if (q.length < 2) return J({ ok: true, q, stops: [] });
  const cities = String(url.searchParams.get("c") || "").split(",").map((x) => x.replace(/\D/g, "")).filter(Boolean).slice(0, 3);
  const num = /^\d{5}$/.test(q);
  const jobs = [
    rtCached(d, "ss1:" + q, 86400e3, async () => ({ r: (num ? await call(env, "stationinfo/getStationByUid", { arsId: q }).then((l) => l.slice(0, 1).map((x) => ({ arsId: q, stNm: x.stNm, tmX: x.gpsX, tmY: x.gpsY }))) : await call(env, "stationinfo/getStationByName", { stSrch: q }))
      .filter((x) => x && (x.tmX || x.gpsX)).map((x) => ({ src: "seoul", n: String(x.stNm || ""), ars: String(x.arsId || ""), x: +(x.tmX || x.gpsX), y: +(x.tmY || x.gpsY), reg: "서울" })) })),
    rtCached(d, "ss2:" + q, 86400e3, async () => ({ r: rowsOf(await gg(env, "busstationservice/v2/getBusStationListv2", { keyword: q }), "stationId")
      .map((x) => ({ src: "gg", n: String(x.stationName || ""), ars: String(x.mobileNo || "").replace(/\D/g, ""), id: String(x.stationId), x: +x.x, y: +x.y, reg: String(x.regionName || "경기") })) })),
    ...cities.map((c) => rtCached(d, "ss3:" + c + ":" + q, 86400e3, async () => ({ r: rowsOf(await tagoAny(env, "BusSttnInfoInqireService/getSttnNoList", num ? { cityCode: c, nodeNo: q } : { cityCode: c, nodeNm: q, numOfRows: "60" }), "nodeid")
      .map((x) => ({ src: "tago", city: c, n: String(x.nodenm || ""), ars: String(x.nodeno || ""), id: String(x.nodeid), x: +x.gpslong, y: +x.gpslati, reg: CITY_NM[c] || "" })) }))),
  ];
  const res = await Promise.all(jobs.map((p) => p.catch(() => ({ r: [] }))));
  const seen = new Set(), out = [];
  for (const x of res.flatMap((r) => r.r || [])) {
    if (!x.x || !x.y) continue;
    const k = x.n + "|" + x.x.toFixed(4) + "|" + x.y.toFixed(4);   // 서울·경기에 같은 정류장이 겹치면 하나만
    if (seen.has(k)) continue; seen.add(k); out.push(x);
  }
  return J({ ok: true, q, stops: out.slice(0, 80) }, 200, "public, max-age=3600");
}
// v95: 🚗🚶🚲 전국 자동차·도보·자전거 길찾기 — OpenRouteService(HeiGIT, OSM 기반). Secret ORS_KEY. 같은 길(약 100m 단위)은 하루 저장
// v460: 🚌 GET /busroad?p=위도,경도;위도,경도;… — 정류장을 차례로 지나는 도로 모양(ORS 자동차 길, 한 번에 요청 1회). 서울 밖 버스 구간용, 30일 저장, 하루 BUSROAD_DAILY(기본 500)회
//   정류장 사이가 직선보다 2.2배 넘게 도는 구간(건너편 차로에 붙은 경우)은 그 구간만 직선으로 되돌려요
async function busRoadApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.ORS_KEY) return J({ ok: false, error: "no_key" }, 503);
  const P = String(url.searchParams.get("p") || "").slice(0, 1400).split(";").map((x) => x.split(",").map(Number)).filter((x) => x.length === 2 && x[0] > 32 && x[0] < 40 && x[1] > 123 && x[1] < 133);
  if (P.length < 2 || P.length > 48) return J({ ok: false, error: "p" }, 400);
  const m = (a, b) => Math.hypot((a[0] - b[0]) * 111000, (a[1] - b[1]) * 88000);
  let tot = 0; for (let i = 1; i < P.length; i++) tot += m(P[i - 1], P[i]);
  if (tot > 120000) return J({ ok: false, error: "far" }, 400);
  const hx = [...new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(P.map((x) => x[0].toFixed(4) + "," + x[1].toFixed(4)).join(";"))))].slice(0, 10).map((b) => b.toString(16).padStart(2, "0")).join("");
  const r = await rtCached(d, "busroad:" + hx, 30 * 86400e3, async () => {
    const day = kstDay(), inc = async (ck, cap) => {
      const c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first(), used = c ? +JSON.parse(c.v).n || 0 : 0;
      if (used >= cap) throw new Error("quota");
      await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: used + 1 })).run(); };
    await inc("brcnt:" + day, +env.BUSROAD_DAILY || 500); await inc("orscnt:" + day, +env.ORS_DAILY || 1800);
    const body = JSON.stringify({ coordinates: P.map((x) => [x[1], x[0]]), instructions: true, continue_straight: true, radiuses: P.map(() => 80) });
    let f = null, err = "";
    for (const base of ["https://api.heigit.org/openrouteservice", "https://api.openrouteservice.org"]) {
      const rr = await fetch(`${base}/v2/directions/driving-car/geojson`, { method: "POST", headers: { Authorization: env.ORS_KEY, "Content-Type": "application/json", Accept: "application/geo+json, application/json" }, body });
      const j = await rr.json().catch(() => null);
      if (rr.ok && j && j.features && j.features.length) { f = j.features[0]; break; }
      err = `${rr.status} ${JSON.stringify((j && j.error) || j || "").slice(0, 120)}`;
    }
    if (!f) throw new Error("ors " + err);
    return { line: busRoadFix(P, (f.geometry.coordinates || []).map((c) => [+c[1].toFixed(6), +c[0].toFixed(6)]), (f.properties || {}).way_points || []) };
  });
  if (!r.line) return J({ ok: false, error: /quota/.test(r.err || "") ? "quota" : "ors", why: r.err || "" }, 502);
  return J({ ok: true, line: r.line }, 200, "public, max-age=86400");
}
function busRoadFix(P, C, W) {
  if (W.length !== P.length) throw new Error("way_points");
  const m = (a, b) => Math.hypot((a[0] - b[0]) * 111000, (a[1] - b[1]) * 88000), out = [];
  for (let i = 1; i < P.length; i++) {
    const s = C.slice(W[i - 1], W[i] + 1), st = m(P[i - 1], P[i]); let l = 0; for (let k = 1; k < s.length; k++) l += m(s[k - 1], s[k]);
    const g = s.length > 1 && l <= Math.max(st * 2.2, st + 200) ? s : [P[i - 1], P[i]];
    g.forEach((q) => { const z = out[out.length - 1]; if (!z || z[0] !== q[0] || z[1] !== q[1]) out.push(q); });
  }
  return out;
}
async function orsApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.ORS_KEY) return J({ ok: false, error: "no_key" }, 503);
  const P = { car: "driving-car", foot: "foot-walking", bike: "cycling-regular" }, mode = url.searchParams.get("m") || "car", prof = P[mode];
  const n = (k) => +url.searchParams.get(k), sx = n("sx"), sy = n("sy"), ex = n("ex"), ey = n("ey");
  if (!prof || ![sx, sy, ex, ey].every((v) => v > 30 && v < 135)) return J({ ok: false, error: "param" }, 400);
  // v460: 가까운 도보는 약 10m 칸으로 — 전에는 100m 칸이라 옆 정류장으로 가는 길을 돌려썼어요
  const fx = mode === "foot" && Math.hypot((sy - ey) * 111000, (sx - ex) * 88000) < 1500 ? 4 : 3;
  const k = `ors:${mode}:${sx.toFixed(fx)},${sy.toFixed(fx)}>${ex.toFixed(fx)},${ey.toFixed(fx)}`;
  const r = await rtCached(d, k, 86400e3, async () => {
    const day = kstDay(), ck = "orscnt:" + day, cap = +env.ORS_DAILY || 1800;
    const c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first();
    const used = c ? +JSON.parse(c.v).n || 0 : 0;
    if (used >= cap) throw new Error("quota");
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: used + 1 })).run();
    const body = JSON.stringify({ coordinates: [[sx, sy], [ex, ey]], instructions: true, radiuses: [600, 600] });
    let res = null, lastErr = "";
    for (const base of ["https://api.heigit.org/openrouteservice", "https://api.openrouteservice.org"]) {
      const rr = await fetch(`${base}/v2/directions/${prof}/geojson`, { method: "POST", headers: { Authorization: env.ORS_KEY, "Content-Type": "application/json", Accept: "application/geo+json, application/json" }, body });
      const j = await rr.json().catch(() => null);
      if (rr.ok && j && j.features && j.features.length) { res = j; break; }
      lastErr = `${rr.status} ${JSON.stringify((j && j.error) || j || "").slice(0, 120)}`;
    }
    if (!res) throw new Error("ors " + lastErr);
    const f = res.features[0], pr = f.properties || {}, sm = pr.summary || {}, seg = (pr.segments || [])[0] || {};
    const coords = (f.geometry.coordinates || []).map((c) => [+c[1].toFixed(6), +c[0].toFixed(6)]);
    return { dist: +sm.distance || 0, dur: +sm.duration || 0, line: coords,
      steps: (seg.steps || []).map((x) => ({ t: +x.type, d: +x.distance || 0, s: +x.duration || 0, n: String(x.name || "").replace(/^-$/, ""), w: x.way_points ? x.way_points[0] : 0 })) };
  });
  if (r.err && !r.line) return J({ ok: false, error: /quota/.test(r.err) ? "quota" : "ors", why: r.err }, 502);
  return J({ ok: true, m: mode, dist: r.dist, dur: r.dur, line: r.line, steps: r.steps }, 200, "public, max-age=3600");
}
// v193: 🚌 버스 노선 모양을 정류장 순서대로 도로를 따라 다시 그려요 (노선 모양 좌표가 엉켜 오는 노선용) — ORS 자동차 길, 노선마다 30일 저장
//   /rpath?k=노선키&p=경도,위도;경도,위도;… (최대 80개, 24개씩 나눠 계산)
async function rpathApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.ORS_KEY) return J({ ok: false, error: "no_key" }, 503);
  const key = clean(url.searchParams.get("k"), 80);
  const pts = String(url.searchParams.get("p") || "").split(";").map((x) => x.split(",").map(Number)).filter((x) => x.length === 2 && x[0] > 120 && x[0] < 135 && x[1] > 30 && x[1] < 45).slice(0, 80);
  if (!key || pts.length < 2) return J({ ok: false, error: "param" }, 400);
  const r = await rtCached(d, "rpath3:" + key + ":" + pts.length, 30 * 86400e3, async () => {   // v338: rpath3 = 정류장마다 들어오는 방향(bearing)을 알려줘서 맞는 차로에 붙게(예전 저장분은 안 씀)
    const brg = (a, b) => Math.round((Math.atan2((b[0] - a[0]) * Math.cos(a[1] * Math.PI / 180), b[1] - a[1]) * 180 / Math.PI + 360) % 360);
    const BR = pts.map((p, i) => [brg(i ? pts[i - 1] : p, i ? p : pts[1]), 80]);
    const day = kstDay(), ck = "orscnt:" + day, cap = +env.ORS_DAILY || 1800;
    const chunks = [];
    for (let i = 0; i < pts.length - 1; i += 23) chunks.push({ c: pts.slice(i, i + 24), b: BR.slice(i, i + 24) });
    const c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first();
    const used = c ? +JSON.parse(c.v).n || 0 : 0;
    if (used + chunks.length > cap) throw new Error("quota");
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: used + chunks.length })).run();
    const line = [];
    for (const chk of chunks) {
      const ch = chk.c, body = JSON.stringify({ coordinates: ch, radiuses: ch.map(() => 150), bearings: chk.b });   // v338: continue_straight 대신 정류장마다 들어오는 방향(±80°) — 회차·교차로에서 꺾는 건 되고, 반대 차로에 붙어 유턴하는 건 막아요   // v337: 정류장마다 반대 차로에 붙어 유턴하며 고리 모양으로 꼬이던 것(송도) — 정류장을 지나며 곧게 가게(continue_straight), 붙는 거리 350→150m
      let ok = null, lastErr = "";
      for (const [base, bd] of [["https://api.heigit.org/openrouteservice", body], ["https://api.heigit.org/openrouteservice", JSON.stringify({ coordinates: ch, radiuses: ch.map(() => 200) })], ["https://api.openrouteservice.org", body]]) {   // v338: 방향을 맞추다 길을 못 찾으면 방향 없이 한 번 더
        const rr = await fetch(`${base}/v2/directions/driving-car/geojson`, { method: "POST", headers: { Authorization: env.ORS_KEY, "Content-Type": "application/json", Accept: "application/geo+json, application/json" }, body: bd });
        const j = await rr.json().catch(() => null);
        if (rr.ok && j && j.features && j.features.length) { ok = j; break; }
        lastErr = `${rr.status} ${JSON.stringify((j && j.error) || j || "").slice(0, 100)}`;
      }
      if (!ok) throw new Error("ors " + lastErr);
      const cs = (ok.features[0].geometry.coordinates || []).map((q) => [+q[1].toFixed(5), +q[0].toFixed(5)]);
      line.push(...(line.length ? cs.slice(1) : cs));
    }
    return { line };
  });
  if (!r.line) return J({ ok: false, error: /quota/.test(r.err || "") ? "quota" : "ors", why: r.err || "" }, 502);
  return J({ ok: true, line: r.line }, 200, "public, max-age=86400");
}
// v95: 🧭 전국 대중교통 길찾기 — ODsay LAB(searchPubTransPathT + loadLane). Secret ODSAY_KEY(웹 키, 등록 URI durumap.com).
//   웹 키는 요청 출처(Referer)로 확인하므로 durumap.com에서 온 것처럼 보내요. 같은 출발·도착(약 30m 단위)은 5분 저장.
async function transitApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.ODSAY_KEY) return J({ ok: false, error: "no_key" }, 503);
  const n = (k) => +url.searchParams.get(k);
  const sx = n("sx"), sy = n("sy"), ex = n("ex"), ey = n("ey");
  if (![sx, sy, ex, ey].every((v) => v > 30 && v < 135)) return J({ ok: false, error: "param" }, 400);
  const r3 = (v) => v.toFixed(3);   // 약 100m 단위로 묶어서 같은 길은 저장본을 함께 써요 (무료 요금제는 하루 30번뿐)
  const k = `od2:${r3(sx)},${r3(sy)}>${r3(ex)},${r3(ey)}`;
  const H = { Referer: "https://durumap.com/", Origin: "https://durumap.com" };
  const od = async (path, q) => {
    const r = await fetch(`https://api.odsay.com/v1/api/${path}?${q}&apiKey=${encodeURIComponent(env.ODSAY_KEY)}`, { headers: H });
    const j = await r.json();
    if (j && j.error) throw new Error("odsay " + JSON.stringify(j.error).slice(0, 100));
    return j;
  };
  const r = await rtCached(d, k, 6 * 3600e3, async () => {
    // 하루 호출 한도 지키기 (ODSAY_DAILY, 기본 28번) — 넘으면 오늘은 그만 불러요
    const day = kstDay(), ck = "odcnt:" + day, cap = +env.ODSAY_DAILY || 28;
    const c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first();
    const used = c ? +JSON.parse(c.v).n || 0 : 0;
    if (used >= cap) throw new Error("quota");
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: used + 1 })).run();
    const j = await od("searchPubTransPathT", `SX=${sx}&SY=${sy}&EX=${ex}&EY=${ey}&OPT=0`);
    const res = j.result || {};
    const paths = (res.path || []).slice(0, 4);
    const out = [];
    for (const p of paths) {
      const info = p.info || {};
      let lanes = [];
      if (info.mapObj && env.ODSAY_LANE === "1") {   // 노선 모양(loadLane)은 호출을 더 쓰니까 유료 전환 뒤에만 (변수 ODSAY_LANE=1)
        try { const g = await od("loadLane", `mapObject=0:0@${encodeURIComponent(info.mapObj)}`); lanes = ((g.result && g.result.lane) || []).map((l) => (l.section || []).flatMap((s) => (s.graphPos || []).map((q) => [+(+q.y).toFixed(6), +(+q.x).toFixed(6)]))); } catch (e) { lanes = []; }
      }
      let li = 0;
      const legs = (p.subPath || []).map((sp) => {
        const t = +sp.trafficType, ln = (sp.lane || [])[0] || {};
        const kind = t === 1 ? "sub" : t === 2 ? "bus" : t === 3 ? "walk" : t === 4 ? "train" : t === 5 || t === 6 ? "xbus" : "etc";
        const st = ((sp.passStopList && sp.passStopList.stations) || []).map((x) => ({ n: String(x.stationName || ""), y: +x.y, x: +x.x, ars: String(x.arsID || x.localStationID || "") }));
        const leg = { k: kind, min: +sp.sectionTime || 0, dist: +sp.distance || 0, cnt: +sp.stationCount || 0,
          no: String(ln.busNo || ln.name || ""), bt: +ln.type || 0, sc: +ln.subwayCode || 0, alt: (sp.lane || []).slice(1, 6).map((x) => String(x.busNo || x.name || "")).filter(Boolean),
          a: sp.startName ? { n: String(sp.startName), x: +sp.startX, y: +sp.startY, ars: String(sp.startArsID || "") } : null,
          b: sp.endName ? { n: String(sp.endName), x: +sp.endX, y: +sp.endY } : null, way: String(sp.way || ""), st, sid: +sp.startID || 0, wc: +sp.wayCode || 0 };
        if (kind !== "walk" && lanes[li]) { leg.line = lanes[li]; li++; }
        return leg;
      });
      out.push({ time: +info.totalTime || 0, pay: +info.payment || 0, walk: +info.totalWalk || 0, dist: +info.totalDistance || 0,
        bus: +info.busTransitCount || 0, sub: +info.subwayTransitCount || 0, type: +p.pathType || 0, legs });
    }
    return { paths: out, near: !paths.length && +res.pointDistance < 700 };
  });
  if (r.err && !r.paths) return J({ ok: false, error: /quota/.test(r.err) ? "quota" : "transit", why: r.err }, r.err === "quota" ? 429 : 502);
  return J({ ok: true, paths: r.paths || [], near: !!r.near }, 200, "public, max-age=120");
}
// v102: 길찾기 중 환승역 시간표 — 서울시 시간표에 없는 노선(공항철도·경의중앙·인천1 등)은 ODsay 지하철역 시간표로. 7일 저장, 하루 한도(odcnt) 같이 써요
async function odttApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.ODSAY_KEY) return J({ ok: false, error: "no_key" }, 200);
  const sid = (url.searchParams.get("sid") || "").replace(/\D/g, "").slice(0, 8), wk = (url.searchParams.get("week") || "1").replace(/[^123]/g, "") || "1";
  if (!sid) return J({ ok: false, error: "sid" }, 400);
  const r = await rtCached(d, "odtt:" + sid, 7 * 86400e3, async () => {
    const day = kstDay(), ck = "odcnt:" + day, cap = +env.ODSAY_DAILY || 28;
    const c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first();
    const used = c ? +JSON.parse(c.v).n || 0 : 0;
    if (used >= cap) throw new Error("quota");
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: used + 1 })).run();
    const res = await fetch(`https://api.odsay.com/v1/api/subwayTimeTable?stationID=${sid}&apiKey=${encodeURIComponent(env.ODSAY_KEY)}`, { headers: { Referer: "https://durumap.com/", Origin: "https://durumap.com" } });
    const j = await res.json();
    if (j && j.error) throw new Error("odsay " + JSON.stringify(j.error).slice(0, 100));
    const R0 = j.result || {};
    const side = (o) => { const out = []; ((o && o.time) || []).forEach((h) => { const H = +h.Idx; String(h.list || "").replace(/(\d{1,2})((?:\([^)]*\))*)/g, (m, mm, p) => { const g = [...String(p).matchAll(/\(([^)]*)\)/g)].map((x) => x[1]); out.push({ t: String(H % 24).padStart(2, "0") + ":" + mm.padStart(2, "0"), to: g.filter((x) => !/^급(행)?$/.test(x)).pop() || "", ex: g.some((x) => /^급(행)?$/.test(x)) }); return m; }); }); return out; };
    const pack = (L) => ({ up: side(L && L.up), down: side(L && L.down) });
    const o = { nm: String(R0.stationName || ""), ln: String(R0.laneName || ""), upW: String(R0.upWay || ""), dnW: String(R0.downWay || ""), w1: pack(R0.OrdList), w2: pack(R0.SatList), w3: pack(R0.SunList) };
    if (!o.w1.up.length && !o.w1.down.length) throw new Error("empty");
    return o;
  });
  if (r.err && !r.w1) return J({ ok: false, error: /quota/.test(r.err) ? "quota" : "odtt", why: r.err }, 200);
  const T = r["w" + wk] || r.w1;
  return J({ ok: true, nm: r.nm, ln: r.ln, upW: r.upW, dnW: r.dnW, tt: { up: T.up, down: T.down } }, 200, "public, max-age=3600");
}
// v168: ODsay 역 번호 찾기 — 서울시 시간표에 없는 노선(경의중앙·공항철도 등)을 두루맵 길찾기에서 시간표로 맞추려고. 역 이름별 90일 저장, 하루 한도(odcnt) 같이 써요
// ---- v209: 🚇 국토교통부(TAGO) 지하철정보 — 역 이름으로 역 ID를 찾고(30일 저장) 요일·방향별 시간표를 받아요(7일 저장). 서울시·지방 운영기관 시간표에 없는 역(코레일 구간·지방 도시철도)용 ----
const tsKey = (v) => String(v || "").replace(/수도권|도시철도|광역전철|경전철|전철|\s|·|\(.*?\)|선$|라인$/g, "");   // v233: 「의정부경전철」↔「의정부」, 「김포골드라인」↔「김포골드」
async function tsubApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const st = String(url.searchParams.get("st") || "").replace(/\s*\(.*?\)\s*/g, "").replace(/역$/, "").replace(/[^0-9A-Za-z가-힣·]/g, "").slice(0, 20);   // v232: 「양재시민의숲(매헌)」→「양재시민의숲」(괄호 안을 붙여 「양재시민의숲매헌」으로 찾던 문제)
  const ln = tsKey(clean(url.searchParams.get("ln"), 30)), rg = String(url.searchParams.get("rg") || "");
  const week = ["1", "2", "3"].includes(url.searchParams.get("week")) ? url.searchParams.get("week") : "1";
  if (!st) return J({ ok: false, error: "params" }, 400);
  const L = await rtCached(d, "tsid2:" + st, 30 * 86400e3, async () => {   // v210: 빈 결과는 저장하지 않고, 응답 앞부분을 에러로 보여줘요(칸 이름 확인용 · 키는 안 들어 있어요)
    let j = null;
    for (const q of [...new Set([st, st.replace(/·/g, "."), st.replace(/·/g, ""), st.split("·")[0]])].filter(Boolean)) {   // v233: 「전대·에버랜드」처럼 가운뎃점 역은 「전대.에버랜드」「전대에버랜드」「전대」로도 찾아요
      j = await tagoAny(env, "SubwayInfo/GetKwrdFndSubwaySttnList", { subwayStationName: q, numOfRows: "50" });
      if (rowsOf(j, "subwayStationId").length) break;
    }
    const list = rowsOf(j, "subwayStationId").map((x) => ({ id: String(x.subwayStationId || ""), n: String(x.subwayStationName || x.subwayStationNm || ""), r: String(x.subwayRouteName || x.subwayRouteNm || "") })).filter((x) => x.id);
    if (!list.length) throw new Error("tsid_empty " + JSON.stringify(j).slice(0, 400));
    return { st: list };
  });
  if (!L.st) return J({ ok: false, error: "tsid", why: L.err }, 200);
  const RG = { bs: /부산/, dg: /대구/, dj: /대전/, gj: /광주/ }, other = /부산|대구|대전|광주/;
  const nk = (v) => String(v || "").replace(/역$/, "").replace(/\(.*?\)/g, "").replace(/[·.\s]/g, "");
  let byName = L.st.filter((x) => x.n.replace(/역$/, "") === st || x.n.replace(/역$/, "").replace(/\(.*?\)/g, "") === st);
  if (!byName.length) byName = L.st.filter((x) => nk(x.n) === nk(st) || nk(x.n) === nk(st.split("·")[0]));   // v233
  const byRg = byName.filter((x) => (RG[rg] ? RG[rg].test(x.r) || new RegExp("^MTR" + rg.toUpperCase(), "i").test(x.id) : rg === "cap" ? !other.test(x.r) : true));
  const cand = byRg.length ? byRg : byName;   // v210: 노선 이름에 「부산」이 안 붙어 오는 경우(예: 「1호선」)도 이름으로 찾아요
  const pick = cand.find((x) => { const q = tsKey(x.r); return ln && q && (q === ln || q.endsWith(ln) || ln.endsWith(q) || q.startsWith(ln) || ln.startsWith(q)); }) || (ln ? null : cand[0]);
  if (!pick) return J({ ok: false, error: "tsub_station", lines: cand.map((x) => x.r), found: L.st.slice(0, 12) }, 200);
  const day = { 1: "01", 2: "02", 3: "03" }[week];
  const r = await rtCached(d, `tstt2:${pick.id}:${week}`, 7 * 86400e3, async () => {
    const one = async (ud) => {
      const j = await tagoAny(env, "SubwayInfo/GetSubwaySttnAcctoSchdulList", { subwayStationId: pick.id, dailyTypeCode: day, upDownTypeCode: ud, numOfRows: "1000" });
      const hm = (t) => { const m = /^(\d{2})(\d{2})/.exec(String(t || "").replace(/\D/g, "")); return m ? m[1] + ":" + m[2] : ""; };
      return rowsOf(j, "subwayStationId").map((x) => ({ t: hm(x.depTime || x.arrTime), to: String(x.endSubwayStationNm || x.endSubwayStationName || "").replace(/역$/, ""), from: "", ex: false })).filter((x) => x.t)
        .sort((p, q) => (p.t < "04" ? "3" + p.t : p.t).localeCompare(q.t < "04" ? "3" + q.t : q.t));
    };
    const [up, down] = await Promise.all([one("U"), one("D")]);
    if (!up.length && !down.length) { const j = await tagoAny(env, "SubwayInfo/GetSubwaySttnAcctoSchdulList", { subwayStationId: pick.id, dailyTypeCode: day, upDownTypeCode: "U", numOfRows: "3" }); throw new Error("tsub_empty " + JSON.stringify(j).slice(0, 400)); }
    return { up, down };
  });
  if (!r.up) return J({ ok: false, error: "tstt", why: r.err }, 200);
  const top = (a) => { const c = {}; a.forEach((x) => { const k = x.to.replace(/\(.*?\)/g, ""); if (k) c[k] = (c[k] || 0) + 1; }); return Object.keys(c).sort((p, q) => c[q] - c[p])[0] || ""; };   // v210: 가장 많은 종착역을 방면 이름으로
  return J({ ok: true, line: pick.r, upW: top(r.up), dnW: top(r.down), tt: { week, up: r.up, down: r.down } }, 200, "public, max-age=3600");
}
// ---- v214: 🚗 국가교통정보센터(ITS) 실시간 교통소통정보 — 0.1° 칸(약 9×11km) 단위로 받아 30분 저장, 하루 호출 상한(기본 30회 · 월 1,000회 한도) ----
//   GET /road?t=375_1269 (위도×10_경도×10, 칸 왼쪽 아래 모서리) → {ok, at, s:[[링크ID, 속도km/h, 통행시간초], ...]}
//   링크 위치(좌표)는 매월 배치가 표준노드링크로 만든 파일을 사이트가 따로 읽어요. 키는 Cloudflare Secret ITS_KEY
async function roadApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const t = String(url.searchParams.get("t") || "");
  const m = /^(\d{3})_(\d{4})$/.exec(t);
  if (!m) return J({ ok: false, error: "t" }, 400);
  const y0 = +m[1] / 10, x0 = +m[2] / 10;
  if (y0 < 33 || y0 > 38.7 || x0 < 124.5 || x0 > 131) return J({ ok: false, error: "range" }, 400);
  try { const x = await hwTile(d, t); if (x) return J(x, 200, "public, max-age=300"); } catch (e) {}   // v447: 서울은 15분마다 받아 둔 전체에서
  if (!env.ITS_KEY) return J({ ok: false, error: "no_key" }, 200);
  const k = "road:" + t, ttl = (+env.ROAD_TTL_MIN || 30) * 60e3;
  const old = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(k).first();
  if (old && Date.now() - old.at < ttl) return new Response(old.v, { headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" } });
  const day = kstDay(), ck = "roadcnt:" + day, cap = +env.ROAD_DAILY || 30;
  const c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first();
  const used = c ? +JSON.parse(c.v).n || 0 : 0;
  const stale = (why) => old ? new Response(old.v.replace(/^\{/, `{"stale":${JSON.stringify(why)},`), { headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120" } }) : J({ ok: false, error: why }, 200);
  if (used >= cap) return stale("quota_day");
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: used + 1 })).run();
  try {
    const q = new URLSearchParams({ apiKey: env.ITS_KEY, type: "all", minX: x0.toFixed(6), maxX: (x0 + 0.1).toFixed(6), minY: y0.toFixed(6), maxY: (y0 + 0.1).toFixed(6), getType: "json" });
    const r = await fetch(`https://openapi.its.go.kr:9443/trafficInfo?${q}`, { headers: { Referer: "https://durumap.com/", Origin: "https://durumap.com", "User-Agent": "durumap/1.0" } });
    const txt = await r.text();
    let j; try { j = JSON.parse(txt); } catch (e) { return stale("its " + r.status + " " + txt.split(env.ITS_KEY).join("***").slice(0, 60).replace(/[^\w가-힣 .:-]/g, "")); }
    const hd = j.header || j;
    const code = String(hd.resultCode ?? "");
    if (code && code !== "0") return stale("its " + code + " " + String(hd.resultMsg || "").split(env.ITS_KEY).join("***").slice(0, 60));
    const items = (j.body && (j.body.items || j.body.item)) || j.items || [];
    const arr = Array.isArray(items) ? items : items.item ? [].concat(items.item) : [];
    const sp = arr.map((x) => [String(x.linkId || ""), +x.speed || 0, +(+x.travelTime || 0).toFixed(1)]).filter((x) => x[0] && x[1] > 0);
    const cd = arr.length ? String(arr[0].createdDate || "") : "";
    const out = JSON.stringify({ ok: true, at: Date.now(), cd, t, n: sp.length, s: sp });
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), out).run();
    return new Response(out, { headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" } });
  } catch (e) { return stale("its_fetch " + String(e.message || e).split(env.ITS_KEY).join("***").slice(0, 60)); }
}
// ---- v447: 🛣 서울 전체 도로 소통을 한 번에 받아 두고(15분마다, 05~24시), 도시고속도로는 「평소 속도」도 쌓아요
//   버스가 거의 안 다니는 내부순환로·서부간선 같은 길을 채우려고요. 한 번 호출에 약 3만 링크 → /road의 서울 칸도 여기서 꺼내 줘요(따로 호출 안 함)
//   저장: hwall(지금 속도 전체) · hwset(도시고속도로 링크와 길이) · hwname(링크 → 도로 이름) · hwp:요일종류:30분칸(링크별 [횟수, 1/속도 합])   확인: GET /hw
const HW_BOX = [374, 376, 1267, 1271];   // 0.1° 칸 15개 (위도 37.4~37.7, 경도 126.7~127.2)
const hwIn = (t) => { const [a, o] = t.split("_").map(Number); return a >= HW_BOX[0] && a <= HW_BOX[1] && o >= HW_BOX[2] && o <= HW_BOX[3]; };
const hwPut = (d, k, v) => d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), typeof v === "string" ? v : JSON.stringify(v));
const hwGet = (d, k) => d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(k).first();
function hwParse(txt) {   // 큰 JSON을 통째로 풀지 않고 항목만 하나씩 읽어요 → Map(링크 → [속도, 도로 이름]), 기준 시각
  const m = new Map(), re = /\{[^{}]*"linkId"[^{}]*\}/g; let x, cd = "";
  while ((x = re.exec(txt))) { let o; try { o = JSON.parse(x[0]); } catch (e) { continue; } const v = +o.speed; if (!o.linkId || !(v > 0)) continue; m.set(String(o.linkId), [Math.round(v), String(o.roadName || "").trim()]); if (!cd) cd = String(o.createdDate || ""); }
  return { m, cd };
}
async function hwSet(d) {   // 도시고속도로(등급 102) 링크 → 길이(m). 하루 한 번 사이트의 roads/ 파일에서
  const old = await hwGet(d, "hwset"); if (old && Date.now() - old.at < 864e5) return JSON.parse(old.v);
  const L = {}; let bad = 0; const ts = []; for (let a = HW_BOX[0]; a <= HW_BOX[1]; a++) for (let o = HW_BOX[2]; o <= HW_BOX[3]; o++) ts.push(a + "_" + o);
  await Promise.all(ts.map(async (t) => { try { const j = await (await fetch(`https://durumap.com/roads/${t}.json`, { signal: AbortSignal.timeout(15000) })).json();
    for (const id in j.l) { const [rk, f] = j.l[id]; if (rk !== 2) continue; let len = 0; for (let i = 2; i + 1 < f.length; i += 2) len += Math.hypot(f[i] * 1.11, f[i + 1] * 0.88); L[id] = Math.round(len); } } catch (e) { bad++; } }));
  if (bad || !Object.keys(L).length) { if (old) return JSON.parse(old.v); if (!Object.keys(L).length) return {}; return L; }   // 다 읽었을 때만 저장
  await hwPut(d, "hwset", L).run(); return L;
}
const hwSlot = (ms) => { const t = new Date(ms + 9 * 3600e3); return "hwp:" + dayCat(ms) + ":" + (t.getUTCHours() * 2 + (t.getUTCMinutes() >= 30 ? 1 : 0)); };
async function hwTick(env, force) {
  const now = kstNow(), h = now.getUTCHours(), mi = now.getUTCMinutes(); if (!force && ((h >= 1 && h < 5) || (mi % 15 !== 4 && mi % 15 !== 5) || mi % 2)) return;
  if (!env.ITS_KEY || env.HW_OFF === "1") return; const d = await db(env); if (!d) return;
  const last = await hwGet(d, "hwstat"), S = last ? JSON.parse(last.v) : {}, day = kstDay(); if (S.day !== day) { S.day = day; S.n = 0; S.bad = 0; S.err = ""; }
  if (last && Date.now() - last.at < 8 * 60e3) return; if (S.n >= (+env.HW_DAILY || 100)) return; if (S.wait && Date.now() < S.wait) return;
  S.n++; S.wait = 0; await hwPut(d, "hwstat", S).run();
  try {
    const q = new URLSearchParams({ apiKey: env.ITS_KEY, type: "all", minX: (HW_BOX[2] / 10).toFixed(6), maxX: ((HW_BOX[3] + 1) / 10).toFixed(6), minY: (HW_BOX[0] / 10).toFixed(6), maxY: ((HW_BOX[1] + 1) / 10).toFixed(6), getType: "json" });
    const r = await fetch(`https://openapi.its.go.kr:9443/trafficInfo?${q}`, { headers: { Referer: "https://durumap.com/", Origin: "https://durumap.com", "User-Agent": "durumap/1.0" }, signal: AbortSignal.timeout(25000) });
    const txt = await r.text(), { m, cd } = hwParse(txt); if (m.size < 1000) throw new Error("its " + r.status + " " + m.size + "개 " + txt.slice(0, 80));
    const same = S.cd && S.cd === cd; let all = ""; for (const [id, x] of m) all += (all ? ";" : "") + id + "," + x[0];
    S.cd = cd; S.links = m.size; S.ok = Date.now(); await hwPut(d, "hwall", cd + "|" + all).run();
    if (!same) {   // 같은 시각 자료를 두 번 세지 않아요
      const L = await hwSet(d), k = hwSlot(Date.now()), row = await hwGet(d, k), P = row ? JSON.parse(row.v) : {}, nm = {}; let n = 0;
      for (const id in L) { const x = m.get(id); if (!x) continue; n++; nm[id] = x[1]; const p = P[id] || (P[id] = [0, 0]); if (p[0] >= 60) { p[0] = 30; p[1] = Math.round(p[1] / 2); } p[0]++; p[1] += Math.round(1e5 / x[0]); }
      S.hw = n; const W = [hwPut(d, k, P)]; if (n && S.nmDay !== day) { S.nmDay = day; W.push(hwPut(d, "hwname", nm)); } await d.batch(W);
    }
    S.err = "";
  } catch (e) { S.bad++; S.err = String(e.message || e).split(env.ITS_KEY).join("***").slice(0, 120); if (S.bad >= 3) S.wait = Date.now() + 3600e3; }   // 세 번 넘게 실패한 날은 실패할 때마다 한 시간 쉬어요
  await hwPut(d, "hwstat", S).run();
}
let HWM = null;   // 풀어 둔 전체 속도(같은 서버 안에서 다시 써요)
async function hwAll(d) { const row = HWM && Date.now() - HWM.seen < 60e3 ? null : await hwGet(d, "hwall"); if (row && (!HWM || HWM.at !== row.at)) { const i = row.v.indexOf("|"), m = new Map(); for (const p of row.v.slice(i + 1).split(";")) { const c = p.indexOf(","); m.set(p.slice(0, c), +p.slice(c + 1)); } HWM = { at: row.at, cd: row.v.slice(0, i), m }; } if (HWM) HWM.seen = row ? Date.now() : HWM.seen; return HWM; }
async function hwTile(d, t) {   // 서울 칸이면 받아 둔 전체에서 그 칸 링크만 골라 줘요. 25분보다 오래됐으면 null(예전 방식으로)
  if (!hwIn(t)) return null; const A = await hwAll(d); if (!A || Date.now() - A.at > 25 * 60e3) return null;
  const j = await (await fetch(`https://durumap.com/roads/${t}.json`, { cf: { cacheTtl: 86400, cacheEverything: true }, signal: AbortSignal.timeout(8000) })).json(), s = []; for (const id in j.l) { const v = A.m.get(id); if (v) s.push([id, v, 0]); }
  return s.length ? { ok: true, at: A.at, cd: A.cd, t, n: s.length, s } : null;
}
async function hwApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const [st, L, nr, A] = [await hwGet(d, "hwstat"), await hwSet(d), await hwGet(d, "hwname"), await hwAll(d)], N = nr ? JSON.parse(nr.v) : {}, pr = await hwGet(d, hwSlot(Date.now())), P = pr ? JSON.parse(pr.v) : {}, S = st ? JSON.parse(st.v) : {};
  if (!A) return J({ ok: true, 안내: "아직 첫 기록 전이에요. 4·20·34·50분에 받아요(새벽 1~5시는 쉬어요).", 상태: S }, 200, "no-store");
  const G = {}; for (const id in L) { const v = A.m.get(id); if (!v || L[id] < 1) continue; const g = G[N[id] || "이름 없음"] || (G[N[id] || "이름 없음"] = { n: 0, m: 0, t: 0, um: 0, ut: 0, un: 0, sl: 0 }); g.n++; g.m += L[id]; g.t += L[id] / v; if (v < 30) g.sl += L[id]; const p = P[id]; if (p && p[0]) { g.um += L[id]; g.ut += L[id] * p[1] / 1e5 / p[0]; g.un = Math.max(g.un, p[0]); } }
  return J({ ok: true, 기준: A.cd, 오늘호출: S.n || 0, 오늘실패: S.bad || 0, 오류: S.err || "", 전체링크: A.m.size, 도시고속도로링크: S.hw || 0, 도로: Object.entries(G).sort((a, b) => b[1].m - a[1].m).slice(0, 60).map(([k, g]) => ({ 이름: k, "km(양방향)": Math.round(g.m / 100) / 10, 링크: g.n, 지금속도: Math.round(g.m / g.t), 평소속도: g.um ? Math.round(g.um / g.ut) : null, 쌓인횟수: g.un, "30km/h 아래 km": Math.round(g.sl / 100) / 10 })) }, 200, "public, max-age=60");
}
// ---- v446: 🛣 서울 도시고속도로 소통 자료 비교 — 「서울시 TrafficInfo」와 「국가교통정보센터 한 번 조회」 가운데 어느 쪽으로 기록할지 고르는 점검용
//   GET /hwprobe → 도시고속도로(표준노드링크 등급 102) 링크가 양쪽에서 얼마나 나오는지. 30분 저장, 한 번에 바깥 호출 약 15회
async function hwProbeApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const hide = (t) => [env.ITS_KEY, env.SEOUL_KEY].filter(Boolean).reduce((a, k) => a.split(k).join("***"), String(t || ""));
  const r = await rtCached(d, "hwprobe", 30 * 60e3, async () => {
    const out = {}, tiles = ["374_1268", "375_1268", "375_1269", "375_1270", "375_1271", "376_1270"], hw = [];
    await Promise.all(tiles.map(async (t) => { try { const j = await (await fetch(`https://durumap.com/roads/${t}.json`, { signal: AbortSignal.timeout(15000) })).json(); for (const id in j.l) if (j.l[id][0] === 2) hw.push([t, id]); } catch (e) { (out["못 읽은 칸"] = out["못 읽은 칸"] || []).push(t); } }));
    hw.sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1));
    out["도시고속도로 링크"] = hw.length;
    const its = new Map();
    if (!env.ITS_KEY) out["국가교통정보센터"] = "키 없음"; else try {
      const q = new URLSearchParams({ apiKey: env.ITS_KEY, type: "all", minX: "126.760000", maxX: "127.200000", minY: "37.410000", maxY: "37.710000", getType: "json" }), t0 = Date.now();
      const x = await fetch(`https://openapi.its.go.kr:9443/trafficInfo?${q}`, { headers: { Referer: "https://durumap.com/", Origin: "https://durumap.com", "User-Agent": "durumap/1.0" }, signal: AbortSignal.timeout(25000) }), txt = await x.text();
      let j; try { j = JSON.parse(txt); } catch (e) { throw new Error(x.status + " " + hide(txt).slice(0, 80)); }
      const it = (j.body && (j.body.items || j.body.item)) || j.items || [], arr = Array.isArray(it) ? it : it.item ? [].concat(it.item) : [];
      for (const a of arr) if (a.linkId && +a.speed > 0) its.set(String(a.linkId), +a.speed);
      const hd = j.header || {};
      out["국가교통정보센터"] = { 호출: 1, 받은링크: its.size, "그중 도시고속도로": hw.filter((h) => its.has(h[1])).length, 기준: arr[0] ? String(arr[0].createdDate || "") : "", KB: Math.round(txt.length / 1024), 초: Math.round((Date.now() - t0) / 100) / 10, ...(arr.length ? {} : { 응답: hide((hd.resultCode ?? "") + " " + (hd.resultMsg || "")).slice(0, 80) }) };
    } catch (e) { out["국가교통정보센터"] = "실패: " + hide(e.message || e).slice(0, 120); }
    if (!env.SEOUL_KEY) out["서울시"] = "키 없음"; else {
      const ask = async (path) => { try { const x = await fetch(`${SEOUL_BASE(env)}/${env.SEOUL_KEY}/xml/TrafficInfo/${path}`, { signal: AbortSignal.timeout(10000) }), t = await x.text(), g = (n, z) => { const m = new RegExp(`<${n}>(?:<!\\[CDATA\\[)?([^<\\]]*)`, "i").exec(z); return m ? m[1].trim() : ""; };
        const rows = [...t.matchAll(/<row>([\s\S]*?)<\/row>/gi)].map((m) => [g("link_id", m[1]), +g("prcs_spd", m[1]) || 0]);
        return { rows, code: g("CODE", t), msg: hide(g("MESSAGE", t)).slice(0, 60), total: g("list_total_count", t) }; } catch (e) { return { rows: [], code: "실패", msg: hide(e.message || e).slice(0, 60) }; } };
      const all = await ask("1/1000/"), pick = [], n = Math.min(8, hw.length); for (let i = 0; i < n; i++) pick.push(hw[Math.floor((i + 0.5) * hw.length / n)][1]);
      const one = await Promise.all(pick.map((id) => ask(`1/5/${id}`)));
      out["서울시"] = { "링크 안 넣고 전체 조회": { 받은링크: all.rows.length, 전체: all.total, 응답: all.code + " " + all.msg }, "링크 하나씩": pick.map((id, i) => ({ 링크: id, 서울시속도: one[i].rows[0] ? one[i].rows[0][1] : null, 국가속도: its.get(id) ?? null, ...(one[i].rows[0] ? {} : { 응답: one[i].code + " " + one[i].msg }) })) };
    }
    return out;
  });
  return J({ ok: !r.err, ...r }, 200, "no-store");
}
// v389: 서울시 실시간 돌발(AccInfo) — /event와 연세로 통제 감지가 같이 써요(10분 저장)
function evSeoul(env, d) {
  return env.SEOUL_KEY ? rtCached(d, "ev:seoul", 10 * 60e3, async () => {
    // v221: 서울시 돌발은 XML만 줘요 → <row>를 직접 읽어요
    const r = await fetch(`${SEOUL_BASE(env)}/${env.SEOUL_KEY}/xml/AccInfo/1/500/`);
    const txt = await r.text();
    const code = (/<CODE>([^<]*)<\/CODE>/.exec(txt) || [])[1] || "";
    if (code && code !== "INFO-000" && code !== "INFO-200") throw new Error("seoul " + code + " " + hide(((/<MESSAGE>([^<]*)<\/MESSAGE>/.exec(txt) || [])[1] || "")).slice(0, 60));
    const tag = (b, t) => { const m = new RegExp(`<${t}>([\\s\\S]*?)</${t}>`, "i").exec(b); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&#13;|&#10;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim() : ""; };
    const rows = [...txt.matchAll(/<row>([\s\S]*?)<\/row>/g)].map((m) => m[1]);
    return { ev: rows.map((b) => { const p = tm5181(+tag(b, "grs80tm_x"), +tag(b, "grs80tm_y")), at = tag(b, "acc_type"), dt = tag(b, "acc_dtype"); return { s: "seoul", ty: SEO_ACC[at] || at, dt: /^[0-9A-Z]+$/.test(dt) ? "" : dt, y: p[0], x: p[1], msg: tag(b, "acc_info").replace(/\s+/g, " ").slice(0, 500), road: "", st: tag(b, "occr_date") + tag(b, "occr_time"), en: tag(b, "exp_clr_date") + tag(b, "exp_clr_time") }; }).filter((x) => x.y > 37 && x.y < 38 && x.x > 126.5 && x.x < 127.5) };
  }) : Promise.resolve({ ev: [], err: "no_key" });;
}
// ---- v215: ⚠️ 돌발 정보(사고·공사·통제·기상) — ITS 돌발상황정보(수도권 한 번에, 50분 저장 · 하루 최대 28회) + 서울시 실시간 돌발(AccInfo, 10분 저장)
//   GET /event → {ok, at, ev:[{s:'its'|'seoul', ty:종류, dt:세부, y, x, msg, road, st:시작, en:예상종료}], ...}
const EV_BOX = { minX: 126.3, maxX: 127.9, minY: 36.85, maxY: 38.3 };
function tm5181(x, y) {   // 서울시 돌발 좌표(GRS80 중부원점, 가산 200000/500000) → 위경도
  const a = 6378137, f = 1 / 298.257222101, e2 = f * (2 - f), ep2 = e2 / (1 - e2), k0 = 1, lat0 = 38 * Math.PI / 180, lon0 = 127 * Math.PI / 180;
  const M = (p) => a * ((1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 ** 3 / 256) * p - (3 * e2 / 8 + 3 * e2 * e2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * p) + (15 * e2 * e2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * p) - (35 * e2 ** 3 / 3072) * Math.sin(6 * p));
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2)), mu = (M(lat0) + (y - 500000) / k0) / (a * (1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 ** 3 / 256));
  const p1 = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu) + (21 * e1 * e1 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu) + (151 * e1 ** 3 / 96) * Math.sin(6 * mu) + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);
  const s = Math.sin(p1), c = Math.cos(p1), t = Math.tan(p1), C1 = ep2 * c * c, T1 = t * t, N1 = a / Math.sqrt(1 - e2 * s * s), R1 = a * (1 - e2) / (1 - e2 * s * s) ** 1.5, D = (x - 200000) / (N1 * k0);
  const lat = p1 - (N1 * t / R1) * (D * D / 2 - (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * D ** 4 / 24 + (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * D ** 6 / 720);
  const lon = lon0 + (D - (1 + 2 * T1 + C1) * D ** 3 / 6 + (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * D ** 5 / 120) / c;
  return [+(lat * 180 / Math.PI).toFixed(5), +(lon * 180 / Math.PI).toFixed(5)];
}
// v220: 서울시 돌발 유형 코드(acc_type) → 이름 (세부 유형 acc_dtype은 코드라 안 보여줘요)
const SEO_ACC = { A01: "교통사고", A02: "차량고장", A03: "보행사고", A04: "공사", A05: "낙하물", A06: "버스사고", A07: "지하철사고", A08: "화재", A09: "기상·재난", A10: "집회·행사", A11: "기타", A12: "제보", A13: "단순정보" };
// ---- v236: 🚐 경복궁 셔틀 정체 예측 — 서울 실시간 도시데이터(광화문·덕수궁·경복궁·서촌 도로 소통 단계) + 서울시 돌발(집회·행사·사고·공사)이
//   셔틀 길(동문 → 금화터널 → 독립문 → 사직터널 → 사직로 → 경복궁역) 400m 안에 있는지 보고 「몇 분 여유를 둘지」 계산해요. 5분 저장
//   GET /gbjam → {ok, add, idx, spd, ev:[{ty,msg}], areas:[{a,idx,spd}]}
const GB_PATH = [[37.5662, 126.9460], [37.5690, 126.9555], [37.5728, 126.9590], [37.5730, 126.9620], [37.5745, 126.9660], [37.5755, 126.9690], [37.5762, 126.9709]];
const GB_AREAS = ["광화문·덕수궁", "경복궁", "서촌"];
function gbNear(y, x) {
  const k = (p) => [(p[0] - y) * 111000, (p[1] - x) * 88000];
  for (let i = 1; i < GB_PATH.length; i++) {
    const A = k(GB_PATH[i - 1]), B = k(GB_PATH[i]), vx = B[0] - A[0], vy = B[1] - A[1], L2 = vx * vx + vy * vy || 1;
    const t = Math.max(0, Math.min(1, -(A[0] * vx + A[1] * vy) / L2));
    if (Math.hypot(A[0] + vx * t, A[1] + vy * t) < 400) return true;
  }
  return false;
}
// ---- v340: 🚌 경복궁 셔틀 = 서울 272의 쌍둥이 — 272는 이대부고(동문 바로 앞) ↔ 서울경찰청.경복궁역7번출구(경복궁역사거리) 구간을 왕복 모두 셔틀과 같은 길로 다녀요(전용차로 없음, 사직단 정차 하나만 달라요).
//   그래서 272가 그 구간을 실제로 지난 시간으로 셔틀 정체를 재요: 더할 시간 = 지금 272 소요(최근 60분 통과 중앙값) − 272 막힘 없을 때 소요(지난 14일 하위 10%)
//   (사직단 정차 시간은 두 값에 똑같이 들어 있어서 빼면 사라져요) + 경복궁역사거리 유턴 신호 대기(갈 때만). 최근 60분에 272가 안 지나갔으면 같은 요일·시간대 평소 값
const GB_UT = 1.5;
function gb272Pairs(st, ED = /이대부고/, GB = /서울경찰청|경복궁역/) {
  const ix = (re, from, to) => { for (let i = from; i < Math.min(st.length, to); i++) if (re.test(st[i][2])) return i; return -1; };
  const a = ix(ED, 0, st.length); if (a < 0) return null;
  const b = ix(GB, a + 1, a + 25); if (b < 0) return null;
  // v343: 돌아오는 길 = b 뒤 첫 「시작 쪽」 정류장(dd) 바로 앞의 마지막 「끝 쪽」 정류장(c) — 회차 고리(신촌·광화문)를 빼려고
  const dd = ix(ED, b + 1, st.length); let c = -1; if (dd > 0) for (let i = dd - 1; i > b; i--) if (GB.test(st[i][2])) { c = i; break; }
  return { to: [st[a][0], st[b][0], st[a][2], st[b][2]], from: c >= 0 && dd >= 0 ? [st[c][0], st[dd][0], st[c][2], st[dd][2]] : null };
}
function gbTrips(rows, pr, lim = 70) {   // rows: [{day?, t, v}] → [[dayKey, 끝난 시각(분), 소요(분)]]
  const tr = new Map(), out = [];
  for (const r of rows) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} for (const x of a) { const k = (r.day || "") + "|" + String(x[0]); (tr.get(k) || tr.set(k, []).get(k)).push([r.t, +x[1]]); } }
  const pass = (pts, o) => { for (let i = 1; i < pts.length; i++) { const [t1, o1] = pts[i - 1], [t2, o2] = pts[i]; if (o1 < o && o2 >= o && t2 - t1 <= 8 && o2 - o1 <= 10) return t1 + (o - o1) / (o2 - o1 || 1) * (t2 - t1); if (o2 < o1) continue; } return null; };
  for (const [k, pts] of tr) {
    pts.sort((p, q) => p[0] - q[0]);
    const ta = pass(pts, pr[0]), tb = pass(pts, pr[1]);
    if (ta != null && tb != null && tb > ta + 2 && tb - ta < lim) out.push([k.split("|")[0], Math.round(tb), Math.round((tb - ta) * 10) / 10]);
  }
  return out;
}
// v341: 같은 길 노선 — 272(이대부고 ↔ 경복궁역사거리, 왕복 같은 길·사직단만 정차) + 공항버스 6011(이대후문 → 경복궁역 무정차, 봉원고가 위로)
const GB_PROXY = [["272", /이대부고/, /서울경찰청|경복궁역/], ["6011", /이대후문/, /서울경찰청|경복궁역/]];
// v343: 기록 노선 정류장 목록 — 서울은 서울시 API(7일 저장), 경기·TAGO는 기록하며 저장해 둔 목록(grt:/trt:)
async function recStOf(env, d, name) {
  if (sRoutesOf(env).some((r) => r.name === name)) return sStations(env, name);   // v462: r[0]로 비교해서 서울 노선이 늘 빈 목록이던 것 고침(601·710 시간표, 272·6011 셔틀 보정)
  for (const pre of ["trt:", "grt:"]) { const c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(pre + name).first(); if (c) { let o = null; try { o = JSON.parse(c.v); } catch (e) {} const st = (o && (o.st || (o.v && o.v.st))) || []; if (st.length) return st.map((x) => [+x[0], String(x[1] || ""), String(x[2] || "")]); } }
  return [];
}
async function gb272(env, d, RT = "272", ED = /이대부고/, GBR = /서울경찰청|경복궁역/, pairFn = null, lim = 70, ck = "") {
  return rtCached(d, "gbpx:" + RT + ck, 3 * 60e3, async () => {
    const st = await recStOf(env, d, RT); if (!st.length) throw new Error(RT + " 정류장 목록 없음");
    const P = pairFn ? pairFn(st) : gb272Pairs(st, ED, GBR); if (!P) throw new Error(RT + ": 구간 끝 정류장을 못 찾았어요");
    const now = kstNow(), day = kstDay(now), tmin = now.getUTCHours() * 60 + now.getUTCMinutes(), wk = now.getUTCDay() >= 1 && now.getUTCDay() <= 5;
    const H = await rtCached(d, "gbpxh:" + RT + ck + ":" + day, 86400e3, async () => {   // 지난 14일 통과 기록(하루 한 번)
      const days = []; for (let i = 1; i <= 14; i++) days.push(kstDay(new Date(now.getTime() - i * 86400e3)));
      const res = {};
      for (const [nm, pr] of [["to", P.to], ["from", P.from]]) { if (!pr) continue; const all = [];
        for (const dy of days) { const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(dy, RT).all(); const w = new Date(dy + "T00:00:00Z").getUTCDay(); for (const x of gbTrips((results || []).map((r) => ({ ...r, day: dy })), pr, lim)) all.push([w >= 1 && w <= 5 ? 1 : 0, x[1], x[2]]); }
        res[nm] = all; }
      return res;
    });
    const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 AND t>=?3 ORDER BY t`).bind(day, RT, tmin - (lim > 70 ? 200 : 75)).all();
    const q = (a, p) => { if (!a.length) return null; const s2 = [...a].sort((x, y) => x - y); return s2[Math.min(s2.length - 1, Math.floor((s2.length - 1) * p))]; };
    const one = (nm, pr) => {
      if (!pr) return null;
      const hist = (H[nm] || []), all = hist.map((x) => x[2]), free = q(all, 0.1);
      const typ = q(hist.filter((x) => x[0] === (wk ? 1 : 0) && Math.abs(x[1] - tmin) <= 60).map((x) => x[2]), 0.5);
      const rec = gbTrips(results || [], pr, lim).filter((x) => x[1] >= tmin - (lim > 70 ? 90 : 60)), nowv = q(rec.map((x) => x[2]), 0.5);
      return { 구간: `${pr[2]} → ${pr[3]}`, 지금: nowv, 지금건수: rec.length, 마지막통과: rec.length ? Math.max(...rec.map((x) => x[1])) : null, 평소: typ, 막힘없을때: free, 기록일수: hist.length };
    };
    return { route: RT, to: one("to", P.to), from: one("from", P.from) };
  });
}
// ---- v342: ✈️ 송도 셔틀 = 공항버스 6011의 쌍둥이(공항신도시JC ~ 연세대앞 구간은 송도 셔틀과 완전히 같은 길: 영종 → 공항고속도로 → 영종대교 → 강서 → 상암 → 성산로 → 신촌)
//   6011 정류장 중 영종(공항 쪽) 마지막 정류장 ↔ 연세대앞을 왕복으로 잡아서, 경복궁 셔틀과 같은 방식(지금 − 막힘 없을 때)으로 더할 시간을 구해요
//   to = 신촌 → 송도 방향(6011 공항 가는 길), from = 송도 → 신촌 방향(6011 공항에서 오는 길) · 송도 ~ 인천대교 ~ 공항신도시JC 구간은 아직 쌍둥이가 없어요
function sd6011Pairs(st, ED0) {
  // v347: 송도 셔틀은 연세대앞을 지나 성산로 → 이대후문까지 6011과 같은 길(이대후문 뒤에 6011은 봉원고가 위로, 셔틀은 옆길로 동문) → 끝점을 이대후문으로. 없으면 연세대앞
  if (!ED0 && st.some((x) => /이대후문/.test(x[2]))) return sd6011Pairs(st, /이대후문/);
  const ED = ED0 || /연세대앞|세브란스병원앞/, AP = /공항|운서|영종/, NO = /김포/;
  const isAP = (i) => AP.test(st[i][2]) && !NO.test(st[i][2]);
  let a = -1; for (let i = 0; i < st.length; i++) if (ED.test(st[i][2])) { a = i; break; }
  if (a < 0) return null;
  let b = -1; for (let i = a + 1; i < Math.min(st.length, a + 40); i++) if (isAP(i)) { b = i; break; }
  if (b < 0) return null;
  let dd = -1; for (let i = b + 1; i < st.length; i++) if (ED.test(st[i][2])) { dd = i; break; }
  let c = -1; if (dd > 0) for (let i = dd - 1; i > b; i--) if (isAP(i)) { c = i; break; }
  return { to: [st[a][0], st[b][0], st[a][2], st[b][2]], from: c > 0 ? [st[c][0], st[dd][0], st[c][2], st[dd][2]] : null };
}
// v344: 송도 셔틀 앞 구간 쌍둥이 — 인천 공항버스 6777·6777-1의 이안송도(송도국제도시) ~ 공항신도시JC 구간이 송도 셔틀과 같은 길(인천대교)
//   송도 → 신촌 = 6777(이안송도 → 공항 쪽) + 6011(공항 쪽 → 연세대앞) · 신촌 → 송도 = 6011(연세대앞 → 공항 쪽) + 6777(공항 쪽 → 이안송도)
function diffComb(L0) {   // 노선 여러 개의 「지금 − 막힘 없을 때」를 최근 실측 우선, 지난 대수로 가중
  L0 = L0.filter((o) => o && o.막힘없을때 != null); const live = L0.filter((o) => o.지금 != null), use = live.length ? live : L0.filter((o) => o.평소 != null); if (!use.length) return null;
  let w = 0, sm = 0; for (const o of use) { const ww = live.length ? Math.max(1, o.지금건수) : 1; sm += ((live.length ? o.지금 : o.평소) - o.막힘없을때) * ww; w += ww; }
  return { v: Math.round(sm / w * 10) / 10, live: live.length > 0 };
}
async function sdJamApi(req, env) {
  const d = await db(env);
  if (!d) return NO_DB();
  let g = null; try { g = await gb272(env, d, "6011", null, null, sd6011Pairs, 150, ":sd"); } catch (e) { g = { err: String(e.message || e) }; }
  const G7 = []; for (const rt of ["6777", "6777-1", "인천303", "인천303-1", "인천320", "인천330"]) {   // v364: 실제 기록 이름은 「인천303」처럼 앞에 인천이 붙어요(전엔 이름이 달라 빠져 있었음)   // v345: 인천 303·303-1·320·330도 이안송도 ~ 공항신도시JC 같은 길
    try { const x = await gb272(env, d, rt, /이안송도/, /공항|운서|영종/, null, 90, ":sd"); if (x && !x.err) G7.push(x); } catch (e) {} }
  const ok = g && !g.err;
  const a11 = ok ? diffComb([g.to]) : null, b11 = ok ? diffComb([g.from]) : null, a77 = diffComb(G7.map((x) => x.from)), b77 = diffComb(G7.map((x) => x.to));
  const sum = (p, q) => (p || q) ? Math.max(0, Math.min(60, Math.round((p ? p.v : 0) + (q ? q.v : 0)))) : null;
  return J({ ok: true, add: sum(a11, a77), addB: sum(b11, b77),   // add = 신촌 → 송도, addB = 송도 → 신촌
    부분: { 신촌to송도: { "6011(이대후문→공항)": a11, "6777·303·320·330(공항→이안송도)": a77 }, 송도to신촌: { "6777·303·320·330(이안송도→공항)": b77, "6011(공항→이대후문)": b11 } },
    g6011: ok ? { to: g.to, from: g.from } : { err: g && g.err }, g6777: G7.map((x) => ({ 노선: x.route, 공항방향: x.to, 송도방향: x.from })) }, 200, "public, max-age=120");
}
// ---- v348: 📍 가상 체크포인트 — 정류장이 없는 지점(나들목·분기점·요금소)을 쌍둥이 노선이 지난 시각을 좌표 기록(v346부터)으로 계산해서, 체크포인트 사이 구간 소요를 재요
//   좌표: 개발자가 OpenStreetMap에서 고른 본선 위 지점. GET /cpseg?c=songdo → 구간마다 방향별 「오늘 최근 90분 중앙값 · 지난 14일 막힘 없을 때(하위 10%) · 건수」
const CPS = {
  songdo: { name: "연세대 송도 셔틀 — 송도 ↔ 신촌", routes: ["6777", "6777-1", "인천303", "인천303-1", "인천320", "인천330", "6011"], pts: [
    ["송도IC 입구", 37.401209, 126.655020], ["연수JC 입구", 37.408999, 126.625671], ["인천대교TG", 37.470071, 126.512919], ["공항신도시JC 동단", 37.482215, 126.494194], ["공항신도시JC 북단", 37.490951, 126.492934],
    ["금산IC", 37.510941, 126.523299], ["영종대교 남단", 37.520985, 126.541198], ["한삼IC", 37.539756, 126.566612], ["북인천IC", 37.553400, 126.608811], ["인천공항TG", 37.569830, 126.668093],
    ["노오지JC", 37.571428, 126.746226], ["인천공항IC", 37.583198, 126.788173], ["88JC", 37.583916, 126.815027], ["북로JC", 37.591711, 126.836600], ["남고양IC", 37.582540, 126.852361],
    ["가양대교JC", 37.575104, 126.865300], ["성산대교JC 서단", 37.564570, 126.883603]] },
  m6724: { name: "M6724 — 송도 ↔ 신촌(제2경인·제1순환·경인고속도로·국회대로)", routes: ["M6724", "인천M6724", "1300", "1301", "1302"], pts: [   // v349
    ["동춘역", 37.404801, 126.680243], ["선학역 사거리", 37.423206, 126.699080],   // v350: 송도 시내 정류장 기록과 이어지게 — 동춘역(정류장 두 방향 가운데) · 경원대로
    ["남동IC", 37.430179, 126.711588], ["서창JC", 37.438358, 126.739810], ["장수IC", 37.463410, 126.752727], ["송내IC", 37.487578, 126.747154], ["중동IC", 37.506079, 126.748173],
    ["서운JC", 37.526809, 126.756579], ["부천IC 동단", 37.523942, 126.781234], ["원종역 인근", 37.521295, 126.804867], ["신월IC", 37.525544, 126.834894],
    ["홍익병원앞 교차로(목동역 인근)", 37.529821, 126.863983], ["목동종합운동장", 37.531929, 126.882058], ["경인고속입구 교차로", 37.529887, 126.892929], ["영등포세무서.선유고등학교", 37.534160, 126.896386], ["합정역", 37.549239, 126.913461], ["홍대입구역", 37.556941, 126.923895], ["신촌오거리.현대백화점(중)", 37.555472, 126.935925]] },   // v353: 양화대교 건너 합정역까지   // v351: 끝 — 양화대교·합정·홍대 정류장 기록과 이어지게
};
// v357: 노선별로 지나는 체크포인트 범위(아닌 곳은 직선이 스쳐도 무시) — 6011은 인천대교 쪽, 6777·303 무리는 영종대교 쪽을 안 지나요. 1300·1301·1302는 부천IC부터 같은 길 — v359: 1300도 장수IC~서운JC 제1순환을 지나지만 그 사이 정류장에 서서(M6724는 무정차) 쌍둥이로는 안 써요
CPS.songdo.only = { "6777": [0, 3], "6777-1": [0, 3], "인천303": [0, 3], "인천303-1": [0, 3], "인천320": [0, 3], "인천330": [0, 3], "6011": [4, 16] };
CPS.m6724.only = { "1300": [8, 17], "1301": [8, 17], "1302": [8, 17] };
const cpKm = (p, q) => Math.hypot((p[2] - q[2]) * 88.2, (p[1] - q[1]) * 111);
function cpCross(rows, P, rng) {   // rows: [{day?, t, v}] → Map(차키 → [[체크포인트 번호, 들어온 시각, 나간 시각]…]) — v357
  const tr = new Map(), lo = rng ? rng[0] : 0, hi = rng ? rng[1] : P.length - 1;
  for (const r of rows) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} for (const x of a) { if (!(x[6] > 30)) continue; const k = (r.day || "") + "|" + String(x[0]); (tr.get(k) || tr.set(k, []).get(k)).push([r.t, +x[6], +x[7]]); } }
  const out = new Map();
  for (const [k, S] of tr) {
    S.sort((p, q) => p[0] - q[0]);
    // v358: 좌표가 그대로 멈춰 있으면(서울 API가 서울 밖·고속도로에서 정류장 자리로 고정해서 줘요 — M6724 동춘역~부천IC, 6011 가상정류장) 처음 찍힌 시각만 남겨요.
    //   그러면 「동춘역에 처음 찍힌 시각 → 부천IC에 처음 찍힌 시각」이 한 직선 구간이 되고, 사이 체크포인트는 그 시간 안에서 나눠요. 서울 밖에서 차가 목록에서 잠깐 빠져도(최대 45분) 이어요
    //   다만 다음 좌표가 3km 안이면(시내 정류장에서 진짜로 서 있던 것) 마지막으로 찍힌 시각도 남겨서, 정차·회차 대기가 앞 구간에 섞이지 않게 해요
    const Z = []; for (let i = 0; i < S.length; i++) { const p = S[i], o = Z[Z.length - 1]; if (o && o[1] === p[1] && o[2] === p[2]) { const nx = S.slice(i + 1).find((q) => q[1] !== p[1] || q[2] !== p[2]); if (nx && Math.hypot((nx[2] - p[2]) * 88.2, (nx[1] - p[1]) * 111) <= 3 && (i + 1 === S.length || S[i + 1][1] !== p[1] || S[i + 1][2] !== p[2])) Z.push(p); continue; } Z.push(p); }
    const hits = [];
    for (let i = 1; i < Z.length; i++) {
      const [t1, y1, x1] = Z[i - 1], [t2, y2, x2] = Z[i]; if (t2 - t1 > 45) continue;
      const ax = x1 * 88.2, ay = y1 * 111, bx = x2 * 88.2, by = y2 * 111, dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      if (Math.sqrt(L2) / (Math.max(t2 - t1, 0.5) / 60) > 130) continue;   // v358: 시속 130km보다 빠르게 건너뛴 구간은 믿지 않아요
      const R = Math.min(2, Math.max(0.5, 0.2 * Math.sqrt(L2)));   // v357: 좌표가 가상정류장에 고정돼 크게 건너뛰면(고속도로) 직선이 본선에서 멀어지니 허용 거리를 늘려요 — 범위 밖 체크포인트는 위에서 막아요
      const h = [];
      for (let j = lo; j <= hi; j++) { const px = P[j][2] * 88.2, py = P[j][1] * 111;
        if (L2 < 1e-6) { if (Math.hypot(px - ax, py - ay) < 0.15) h.push([j, t1, false]); continue; }
        const u = ((px - ax) * dx + (py - ay) * dy) / L2; if (u < 0 || u > 1) continue;
        if (Math.hypot(ax + u * dx - px, ay + u * dy - py) > R) continue;
        h.push([j, t1 + u * (t2 - t1), t2 - t1 > 6 || L2 > 64]); }   // 3번째: 긴 직선(6분 넘게·8km 넘게 건너뜀) 위에서 나눈 시각 = 추정
      h.sort((p, q) => p[1] - q[1]); hits.push(...h);
    }
    // v357: 같은 체크포인트가 연달아 잡히면 한 덩어리(들어온 시각·나간 시각) — 신촌 회차처럼 같은 곳을 두 번 지나도 「돌아 나온 시각」부터 다음 구간을 재요
    const L = []; for (const [j, t, e] of hits) { const o = L[L.length - 1]; if (o && o[0] === j) { o[2] = t; o[3] = o[3] && e; } else L.push([j, t, t, e]); }
    if (L.length >= 2) out.set(k, L);
  }
  return out;
}
// v361: 구간 하나하나를 [키, 분, 들어간 시각, 나온 시각]으로 — k="a>b" 실측, "a>b~" 사이 나눔(가운데 1~9곳을 못 잡았을 때 직선거리 비율로 나눈 값)
function cpSegList(C, map, rng) {
  const out = [];
  for (const L of map.values()) for (let i = 1; i < L.length; i++) { const [a, , ta, ea] = L[i - 1], [b, tb, , eb] = L[i], dt = tb - ta, n = Math.abs(a - b), sg = b > a ? 1 : -1;
    if (n < 1 || n > 10 || dt < 0.3 || dt > 60) continue;
    let km = 0; for (let j = a; j !== b; j += sg) km += cpKm(C.pts[j], C.pts[j + sg]); if (km / (dt / 60) > 120 || km / (dt / 60) < 2) continue;   // v357: 시속 120km 넘거나 2km 안 되면 버려요(잘못 잡힘·회차 대기)
    if (rng && (a === rng[0] || b === rng[0] || a === rng[1] || b === rng[1]) && km / (dt / 60) < 10) continue;   // v359: 노선 끝쪽(종점 가까이)에서 시속 10km도 안 나오면 종점 대기가 섞인 것
    if (n === 1 && !ea && !eb) { out.push([a + ">" + b, Math.round(dt * 10) / 10, ta, tb]); continue; }   // v358: 양 끝이 다 실제로 잡힌 시각일 때만 실측
    let tt = ta; for (let j = a; j !== b; j += sg) { const m = dt * cpKm(C.pts[j], C.pts[j + sg]) / km; out.push([j + ">" + (j + sg) + "~", Math.round(m * 10) / 10, tt, tt + m]); tt += m; } }
  return out;
}
const cpMed = (a, p = 0.5) => { if (!a || !a.length) return null; const s2 = [...a].sort((x, y) => x - y); return s2[Math.min(s2.length - 1, Math.floor((s2.length - 1) * p))]; };
// 하루치 구간 목록(모든 쌍둥이 노선) — rows는 그날 glog
// v390: 🌉 송도 셔틀 쌍둥이 자동 찾기 — 이미 2분/4분마다 기록하는 TAGO 노선(인천 시내·광역 등) 중 인천대교·영종대교 위에서 잡힌 노선을 스스로 찾아
//   /cpseg·/sdjam 구간 계산에 넣어요. 추가 API 호출 없음 — 좌표는 송도IC~공항고속도로 권역 안에 있을 때만 남겨요(저장량 최소)
const cpZone = (la, lo) => la > 37.39 && la < 37.60 && lo > 126.47 && lo < 126.70;
const cpBridge = (la, lo) => (la > 37.415 && la < 37.468 && lo > 126.53 && lo < 126.625) ? "b" : (la > 37.522 && la < 37.556 && lo > 126.545 && lo < 126.605) ? "y" : "";
let CPAUTO = null;
async function cpAutoGet(d) { if (CPAUTO && Date.now() - CPAUTO.at < 10 * 60e3) return CPAUTO.v; let v = {}; try { const r = await d.prepare(`SELECT v FROM rtcache WHERE k='cpauto:songdo'`).first(); if (r) v = JSON.parse(r.v) || {}; } catch (e) {} CPAUTO = { at: Date.now(), v }; return v; }
async function cpAutoNote(d, name, pos) {
  let f = ""; for (const a of pos) { const z = cpBridge(+a[6], +a[7]); if (z && !f.includes(z)) f += z; } if (!f) return;
  const v = await cpAutoGet(d), o = v[name] || ""; let n = o; for (const c of f) if (!n.includes(c)) n += c; if (n === o) return;
  v[name] = [...n].sort().join(""); await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('cpauto:songdo', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify(v)).run().catch(() => {});
}
async function cpRoutes(d, C) {   // 고정 노선 + 자동으로 찾은 노선(인천대교만 = 송도IC~공항신도시JC 동단 0~3, 영종대교 = 공항신도시JC 북단~인천공항TG 4~9)
  const only = { ...(C.only || {}) }, rts = [...C.routes]; if (C !== CPS.songdo) return { rts, only };
  for (const [nm, f] of Object.entries(await cpAutoGet(d))) { if (rts.includes(nm)) continue; rts.push(nm); only[nm] = f.includes("b") && f.includes("y") ? [0, 9] : f.includes("b") ? [0, 3] : [4, 9]; }
  return { rts, only };
}
async function cpDayList(d, C, day, tFrom) {
  const { rts, only } = await cpRoutes(d, C), out = [];
  for (const rt of rts) { const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 AND t>=?3 ORDER BY t`).bind(day, rt, tFrom || 0).all(); out.push(...cpSegList(C, cpCross(results || [], C.pts, only[rt]), only[rt])); }
  return out;
}
// v361: 지난 14일 — 구간별 전체 + 「시간대별」(그 구간에 들어간 시각의 시, k@시)
async function cpHist(d, C, cn, day) {
  return await rtCached(d, "cpsh5:" + cn + ":" + day, 86400e3, async () => {
    const all = {}; const base = new Date(day + "T12:00:00Z");
    for (let i = 1; i <= 14; i++) { const dy = kstDay(new Date(base.getTime() + 9 * 3600e3 - i * 86400e3)); for (const [k, m, ta] of await cpDayList(d, C, dy, 0)) { (all[k] || (all[k] = [])).push(m); const hk = k + "@" + Math.floor(ta / 60) % 24; (all[hk] || (all[hk] = [])).push(m); } }
    return { all };
  });
}
const cpWin = (list, t0, t1) => { const W = {}; for (const [k, m, , tb] of list) if (tb >= t0 && tb <= t1) (W[k] || (W[k] = [])).push(m); return W; };
// v361: 시간에 따라 변하는 예측 — 구간마다 「그 구간을 실제로 지날 시각」의 평소 값에, 지금 막힘 정도(지금 ÷ 지금 시각의 평소)를 가까울수록 세게 얹어요(25분마다 약 1/e로 약해짐)
function cpPlan(C, H, W, a, b, start, now) {
  const sg = b > a ? 1 : -1, segs = []; let t = start, naive = 0;
  const prof = (k, m) => { const hb = ((Math.floor(m / 60) % 24) + 24) % 24; for (const kk of [k, k + "~"]) { const x = H[kk + "@" + hb] || []; if (x.length >= 3) return cpMed(x); }
    for (const kk of [k, k + "~"]) { const x = [...(H[kk + "@" + ((hb + 23) % 24)] || []), ...(H[kk + "@" + hb] || []), ...(H[kk + "@" + ((hb + 1) % 24)] || [])]; if (x.length >= 3) return cpMed(x); }
    return null; };
  for (let j = a; j !== b; j += sg) { const k = j + ">" + (j + sg), rk = (j + sg) + ">" + j;
    let R = cpMed(W[k]), Rs = "실측"; if (R == null) { R = cpMed(W[k + "~"]); Rs = "사이 나눔"; } if (R == null) { R = cpMed(W[rk]); Rs = "반대 방향"; }
    const Pt = prof(k, t), Pn = prof(k, now), Pall = cpMed(H[k]) ?? cpMed(H[k + "~"]), fill = Math.round(cpKm(C.pts[j], C.pts[j + sg]) / 70 * 600) / 10;
    const f = Math.exp(-Math.max(0, t - now) / 25); let v, 근거;
    if (R != null && Pt != null && Pn != null) { v = Pt * (1 + (R / Pn - 1) * f); 근거 = `그 시각 평소 × 지금 막힘(${Rs})`; }
    else if (R != null && Pt != null) { v = f * R + (1 - f) * Pt; 근거 = `지금(${Rs})과 그 시각 평소`; }
    else if (R != null) { v = R; 근거 = `지금(${Rs})`; }
    else if (Pt != null) { v = Pt; 근거 = "그 시각 평소"; }
    else if (Pall != null) { v = Pall; 근거 = "하루 전체 평소"; }
    else { v = fill; 근거 = "거리 ÷ 시속 70km"; }
    v = Math.max(0.2, Math.round(v * 10) / 10); naive += R != null ? R : (Pall != null ? Pall : fill);
    segs.push({ 구간: `${C.pts[j][0]} → ${C.pts[j + sg][0]}`, 지날시각: cpHm(t), 예상: v, 근거 }); t += v; }
  return { segs, total: Math.round((t - start) * 10) / 10, naive: Math.round(naive * 10) / 10 };
}
const cpHm = (m) => { m = Math.round(m); return String(Math.floor(m / 60) % 24).padStart(2, "0") + ":" + String(((m % 60) + 60) % 60).padStart(2, "0"); };
async function cpSegApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const cn = String(url.searchParams.get("c") || ""), C = CPS[cn]; if (!C) return J({ ok: false, error: "c", 있는것: Object.keys(CPS) }, 400);
  const now = kstNow(), day = kstDay(now), tmin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const v = await rtCached(d, "cps5:" + cn, 3 * 60e3, async () => {
    const H = await cpHist(d, C, cn, day);
    return { H: H.all || {}, today: cpWin(await cpDayList(d, C, day, tmin - 150), tmin - 90, tmin + 1) };
  });
  const q = cpMed;
  const T0 = v.today || {}, H0 = v.H || {}, out = []; let sumTo = 0, sumFrom = 0;
  for (let i = 0; i < C.pts.length - 1; i++) for (const [a, b] of [[i, i + 1], [i + 1, i]]) { const k = a + ">" + b, rk = b + ">" + a;
    const T = T0[k] || [], Te = T0[k + "~"] || [], Hh = H0[k] || [], He = H0[k + "~"] || [];
    let 지금 = q(T, 0.5), 근거 = T.length ? "실측" : null;
    if (지금 == null && Te.length) { 지금 = q(Te, 0.5); 근거 = "사이 나눔(잡힌 체크포인트 사이 시간을 거리로 나눔)"; }
    if (지금 == null && (T0[rk] || []).length) { 지금 = q(T0[rk], 0.5); 근거 = "반대 방향 값"; }
    if (지금 == null) { 지금 = Math.round(cpKm(C.pts[a], C.pts[b]) / 70 * 600) / 10; 근거 = "거리 ÷ 시속 70km(기록 없음)"; }
    if (b > a) sumTo += 지금; else sumFrom += 지금;
    out.push({ 구간: `${C.pts[a][0]} → ${C.pts[b][0]}`, 방향: b > a ? "신촌 쪽으로" : "송도 쪽으로", 지금, 근거, 지금건수: T.length, 사이나눔건수: Te.length, 막힘없을때: q(Hh.length ? Hh : He, 0.1), 평소: q(Hh.length ? Hh : He, 0.5), 기록수: Hh.length, 사이나눔기록수: He.length }); }
  return J({ ok: true, 이름: C.name, 체크포인트: C.pts.map((p) => p[0]), 합계: { "신촌 쪽으로(분)": Math.round(sumTo * 10) / 10, "송도 쪽으로(분)": Math.round(sumFrom * 10) / 10, 안내: "처음~끝 체크포인트 사이, 지금 값(빈 곳은 근거대로 채움)을 더한 값" }, 구간: out, 안내: "" }, 200, "public, max-age=120");
}
// v361: GET /cpplan?c=songdo&dir=to|from&at=HH:MM(없으면 지금) → 구간마다 「지날 시각」과 예상(분), 합계
async function cpPlanApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const cn = String(url.searchParams.get("c") || ""), C = CPS[cn]; if (!C) return J({ ok: false, error: "c", 있는것: Object.keys(CPS) }, 400);
  const now = kstNow(), day = kstDay(now), tmin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const at = String(url.searchParams.get("at") || ""), mm = /^(\d{1,2}):(\d{2})$/.exec(at), start = mm ? +mm[1] * 60 + +mm[2] : tmin;
  const dir = String(url.searchParams.get("dir") || "to"), N = C.pts.length - 1, a = dir === "from" ? N : 0, b = dir === "from" ? 0 : N;
  const v = await rtCached(d, "cpp1:" + cn, 3 * 60e3, async () => ({ H: (await cpHist(d, C, cn, day)).all || {}, W: cpWin(await cpDayList(d, C, day, tmin - 150), tmin - 90, tmin + 1) }));
  const P = cpPlan(C, v.H, v.W, a, b, start, tmin);
  return J({ ok: true, 이름: C.name, 방향: dir === "from" ? "송도 쪽으로" : "신촌 쪽으로", 출발: cpHm(start), 도착: cpHm(start + P.total), 예상합계: P.total, "지금값만 더한 합계(예전 방식)": P.naive, 구간: P.segs, 안내: "구간마다 그 구간을 실제로 지날 시각의 평소 값(지난 14일, 시간대별)에 지금 막힘 정도를 얹었어요. 지날 시각이 멀수록 지금 값의 영향이 줄어요." }, 200, "public, max-age=120");
}
// v361: 🎯 자동 채점 — GET /cpscore?c=m6724&route=인천M6724&day=YYYY-MM-DD(없으면 어제)
//   그날 그 노선 차가 실제로 체크포인트를 지난 기록을 정답으로 두고, 차가 첫 체크포인트를 지날 때 「그 순간까지의 기록만으로」 예측했다면 몇 분 틀렸을지 다시 돌려봐요.
//   새 방식(시간대별 평소 + 지금) vs 예전 방식(지금 값만 더하기)
async function cpScoreApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const cn = String(url.searchParams.get("c") || ""), C = CPS[cn]; if (!C) return J({ ok: false, error: "c", 있는것: Object.keys(CPS) }, 400);
  const rt = String(url.searchParams.get("route") || C.routes[0]); if (!C.routes.includes(rt)) return J({ ok: false, error: "route", 있는것: C.routes }, 400);
  const now = kstNow(), day = String(url.searchParams.get("day") || kstDay(new Date(now.getTime() - 86400e3)));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return J({ ok: false, error: "day" }, 400);
  const r = await rtCached(d, "cpsc1:" + cn + ":" + rt + ":" + day, day === kstDay(now) ? 10 * 60e3 : 86400e3, async () => {
    const H = (await cpHist(d, C, cn, day)).all || {}, list = await cpDayList(d, C, day, 0), only = C.only || {};
    const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(day, rt).all();
    const trips = [];
    for (const L of cpCross(results || [], C.pts, only[rt]).values()) {   // 한 방향으로 이어진 구간 묶음 = 한 번의 운행
      let run = [L[0]];
      const flush = () => { if (run.length >= 2 && Math.abs(run[run.length - 1][0] - run[0][0]) >= 4) trips.push(run); };
      for (let i = 1; i < L.length; i++) { const p = run[run.length - 1], c = L[i], s1 = Math.sign(c[0] - p[0]), s0 = run.length >= 2 ? Math.sign(run[1][0] - run[0][0]) : s1;
        if (s1 === 0 || s1 !== s0 || c[1] - p[2] > 60) { flush(); run = [c]; } else run.push(c); }
      flush();
    }
    const rows = [];
    for (const T of trips) { const a = T[0][0], b = T[T.length - 1][0], ts = T[0][2], act = T[T.length - 1][1] - ts; if (act < 3 || act > 240) continue;
      const W = cpWin(list, ts - 90, ts), P = cpPlan(C, H, W, a, b, ts, ts);
      rows.push({ 출발: cpHm(ts), 구간: `${C.pts[a][0]} → ${C.pts[b][0]}`, 실제: Math.round(act * 10) / 10, 새방식: P.total, 예전방식: P.naive, 새방식오차: Math.round((P.total - act) * 10) / 10, 예전방식오차: Math.round((P.naive - act) * 10) / 10 }); }
    const mae = (k) => rows.length ? Math.round(rows.reduce((s, x) => s + Math.abs(x[k]), 0) / rows.length * 10) / 10 : null;
    const bias = (k) => rows.length ? Math.round(rows.reduce((s, x) => s + x[k], 0) / rows.length * 10) / 10 : null;
    return { 운행수: rows.length, "새방식 평균오차(분)": mae("새방식오차"), "예전방식 평균오차(분)": mae("예전방식오차"), "새방식 치우침(+면 늦게 잡음)": bias("새방식오차"), "예전방식 치우침": bias("예전방식오차"), 운행: rows };
  });
  return J({ ok: true, 이름: C.name, 노선: rt, 날짜: day, ...r, 안내: "정답 = 그날 그 노선 차가 체크포인트를 실제로 지난 시각. 예측 = 그 차가 첫 체크포인트를 지날 때까지의 기록만 쓴 값. 「사이 나눔」으로 잡힌 시각도 정답에 섞여 있어요." }, 200, "public, max-age=300");
}
// ---- v365: 🛣 도로 링크 속도로 체크포인트 구간 소요 — 국가교통정보센터 실시간 소통(링크별 속도)
//   구간마다 지나는 도로 링크(현장 GPS 기록을 표준노드링크에 맞춰 뽑은 링크ID와 길이)를 저장해 두고, 링크별 지금 속도로 「길이 ÷ 속도」를 더해요.
//   버스 기록이 없는 구간·시간에도 값이 나와요. 15분마다(06~23시) 한 번 받아서 하루치를 남겨, 나중에 버스 실측과 채점해요. GET /cproad?c=songdo
const CPL = { songdo: {"0>1":[2756,3521,[["1640242900",320],["1640242500",154],["1640241100",415],["1640242100",618],["1640238700",672],["1640238702",670],["1640238701",671]]],"1>2":[13523,13442,[["1640316600",985],["1640316603",985],["1640316602",982],["1640316601",981],["1720657000",947],["1720196000",950],["1720191600",949],["1720187600",947],["1720194600",952],["1720196600",953],["1720200700",953],["1720204500",952],["1720208300",953],["1720222400",953]]],"2>3":[2151,2152,[["1720227500",300],["1720227400",525],["1720222100",96],["1720220600",359],["1720216100",871]]],"3>4":[1127,1751,[["1720215000",462],["1720212700",668],["1720239900",393],["1720247800",179],["1720252500",49]]],"4>5":[3591,3629,[["1720379000",687],["1720417800",684],["1720421200",75],["1720429600",286],["1720430200",41],["1720450800",666],["1720497800",667],["1720507900",441],["1720514500",82]]],"5>6":[1929,2177,[["1720548600",396],["1720571800",361],["1720584000",212],["1720588100",75],["1720605700",666],["1720611300",119],["1720635500",347]]],"6>7":[3112,2970,[["1720639500",106],["1720646800",970],["1720648700",971],["1720653800",923]]],"7>8":[3936,4483,[["1720656400",938],["1720656900",887],["1730148800",886],["1730226600",886],["1730314300",885]]],"8>9":[5670,5557,[["1730314400",471],["1730378500",920],["1730451900",921],["1730488800",920],["1730548700",918],["1730597100",920],["1730599500",37],["1730625700",451]]],"9>10":[6932,7152,[["1730636000",517],["1730637400",70],["1730646300",690],["1730647100",686],["1730647000",687],["1670221600",753],["1670221601",53],["1670221602",925],["1670221605",926],["1670221604",923],["1670221603",922]]],"10>11":[4045,4641,[["1670004400",893],["1670005201",356],["1670005202",133],["1670005203",451],["1670005206",167],["1670005207",781],["1670005208",782],["1670005205",194],["1670005204",883]]],"11>12":[2521,2441,[["2320552300",585],["2320552301",582],["1150005601",667],["1150005603",351],["1150005604",256]]],"12>13":[2353,3074,[["1150437100",564],["1150437101",614],["2180373300",567],["2180128200",790],["2180000303",539]]],"13>14":[1821,2124,[["2180000302",507],["2180377301",959],["2180377801",659]]],"14>15":[1392,814,[["2180449000",59],["2180000202",259],["2180000201",223],["1130007400",274]]],"15>16":[1964,2752,[["1130069100",314],["1130006903",463],["1130006902",345],["1130006904",816],["1130006905",816]]],"16>15":[1916,1795,[["1130005804",95],["1130005803",220],["1130007001",500],["1130007003",501],["1130007002",478]]],"15>14":[1436,1303,[["1130007300",104],["2180000101",222],["2180000102",126],["2180438100",185],["2180377901",464],["2180377601",202]]],"14>13":[1685,1993,[["2180377401",959],["2180000402",505],["2180000403",529]]],"13>12":[3575,3606,[["2180001401",254],["2180001402",101],["2180001403",238],["2180032801",252],["2180128100",982],["2180373400",561],["1150437200",610],["1150437201",607]]],"12>11":[2423,2431,[["1150005700",188],["1150005705",353],["1150005704",36],["1150005703",684],["1150005702",585],["1150005706",585]]],"11>10":[4114,5558,[["1670005301",883],["1670005304",194],["1670005305",789],["1670005308",789],["1670005307",163],["1670005306",441],["1670005303",131],["1670005302",349],["1670004400",893],["1670221700",926]]],"10>9":[6866,6180,[["1670221703",926],["1670221704",926],["1670221705",926],["1670221701",386],["1670221706",366],["1670231200",687],["1730647300",687],["1730646400",686],["1730637800",71],["1730636300",520]]],"9>8":[5633,5943,[["1730627100",453],["1730598800",922],["1730549500",928],["1730489500",921],["1730452400",911],["1730379900",921],["1730314900",887]]],"8>7":[4088,4526,[["1730227100",887],["1730148900",886],["1730065800",888],["1720656500",926],["1720653900",939]]],"7>6":[3041,2395,[["1720648800",972],["1720646900",971],["1720639600",105],["1720635600",347]]],"6>5":[1857,1828,[["1720611400",119],["1720605800",666],["1720588200",74],["1720584100",212],["1720572000",361],["1720548900",396]]],"5>4":[3763,3557,[["1720514600",80],["1720508300",977],["1720451500",671],["1720430300",41],["1720429700",289],["1720421100",75],["1720417500",686],["1720377500",686],["1720252400",50]]],"4>3":[1760,4468,[["1720247400",179],["1720239600",624],["1720239500",788],["1720239400",839],["1720205300",708],["1720208100",782],["1720208200",547]]],"3>2":[2084,2921,[["1720215700",871],["1720219900",360],["1720221000",95],["1720224900",522],["1720224800",775],["1720225000",298]]],"2>1":[13409,13466,[["1720222000",954],["1720207900",952],["1720203500",953],["1720200600",953],["1720196500",952],["1720194500",953],["1720186900",953],["1720191500",951],["1720195900",950],["1720200500",951],["1640316500",986],["1640316501",987],["1640316502",986],["1640316503",985]]],"1>0":[2967,2879,[["1640238600",666],["1640238601",666],["1640238602",667],["1640240900",440],["1640242400",104],["1640242800",335]]]} };
async function cpRoadFetch(env, d, cn, force) {
  const C = CPS[cn], M = CPL[cn]; if (!C || !M || !env.ITS_KEY) return null;
  const k = "cpr:" + cn, old = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(k).first();
  if (old && !force && Date.now() - old.at < 10 * 60e3) return JSON.parse(old.v);
  const day = kstDay(), ck = "cprcnt:" + day, cap = +env.CPROAD_DAILY || 90, c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first(), used = c ? +JSON.parse(c.v).n || 0 : 0;
  if (used >= cap) return old ? { ...JSON.parse(old.v), stale: "quota_day" } : null;
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: used + 1 })).run();
  const ys = C.pts.map((p) => p[1]), xs = C.pts.map((p) => p[2]);
  const q = new URLSearchParams({ apiKey: env.ITS_KEY, type: "all", minX: (Math.min(...xs) - 0.02).toFixed(6), maxX: (Math.max(...xs) + 0.02).toFixed(6), minY: (Math.min(...ys) - 0.02).toFixed(6), maxY: (Math.max(...ys) + 0.02).toFixed(6), getType: "json" });
  let j; try { const r = await fetch(`https://openapi.its.go.kr:9443/trafficInfo?${q}`, { headers: { Referer: "https://durumap.com/", Origin: "https://durumap.com", "User-Agent": "durumap/1.0" } }); j = JSON.parse(await r.text()); } catch (e) { return old ? { ...JSON.parse(old.v), stale: "its" } : null; }
  const items = (j.body && (j.body.items || j.body.item)) || j.items || [], arr = Array.isArray(items) ? items : items.item ? [].concat(items.item) : [];
  const sp = new Map(); for (const x of arr) { const v = +x.speed || 0; if (x.linkId && v > 0) sp.set(String(x.linkId), v); }
  const now = kstNow(), tmin = now.getUTCHours() * 60 + now.getUTCMinutes(), seg = {};
  for (const [key, [gm, mm, links]] of Object.entries(M)) { let tt = 0, cov = 0, tot = 0; for (const [lid, len] of links) { tot += len; const v = sp.get(lid); if (v) { tt += len / (v / 3.6); cov += len; } }
    if (cov / Math.max(1, tot) < 0.5) continue; seg[key] = Math.round(tt / cov * gm / 60 * 10) / 10; }   // 속도 있는 링크의 평균 속도로 GPS 구간 길이를 나눔
  const out = { at: Date.now(), t: tmin, n: sp.size, seg };
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), JSON.stringify(out)).run();
  const lk = "cprl:" + cn + ":" + kstDay(now), lr = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(lk).first(), log = lr ? JSON.parse(lr.v) : [];   // 하루치 기록(채점용)
  if (!log.length || log[log.length - 1][0] !== tmin) { log.push([tmin, seg]); await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(lk, Date.now(), JSON.stringify(log)).run(); }
  return out;
}
async function cpRoadTick(env) {   // 짝수 분 트리거에서: 06~23시, 15분마다
  const now = kstNow(), h = now.getUTCHours(), m = now.getUTCMinutes(); if (h < 6 || h >= 23 || m % 15 > 1) return;
  const d = await db(env); if (!d) return; for (const cn of Object.keys(CPL)) { try { await cpRoadFetch(env, d, cn, false); } catch (e) {} }
}
async function cpRoadApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const cn = String(url.searchParams.get("c") || "songdo"), C = CPS[cn]; if (!C || !CPL[cn]) return J({ ok: false, error: "c", 있는것: Object.keys(CPL) }, 400);
  if (!env.ITS_KEY) return J({ ok: false, error: "no_key" }, 200);
  const R = await cpRoadFetch(env, d, cn, false); if (!R) return J({ ok: false, error: "도로 소통을 못 받았어요" }, 200);
  const now = kstNow(), tmin = now.getUTCHours() * 60 + now.getUTCMinutes(), W = cpWin(await cpDayList(d, C, kstDay(now), tmin - 150), tmin - 90, tmin + 1);
  const out = []; let sTo = 0, sFrom = 0;
  for (let i = 0; i < C.pts.length - 1; i++) for (const [a, b] of [[i, i + 1], [i + 1, i]]) { const k = a + ">" + b, v = R.seg[k] ?? null, bus = cpMed(W[k]) ?? cpMed(W[k + "~"]);
    if (v != null) { if (b > a) sTo += v; else sFrom += v; }
    out.push({ 구간: `${C.pts[a][0]} → ${C.pts[b][0]}`, 방향: b > a ? "신촌 쪽으로" : "송도 쪽으로", 도로속도: v, 버스기록: bus, 차이: v != null && bus != null ? Math.round((v - bus) * 10) / 10 : null }); }
  return J({ ok: true, 이름: C.name, 받은시각: cpHm(R.t), 링크수: R.n, ...(R.stale ? { 주의: R.stale } : {}), 합계: { "신촌 쪽으로(분)": Math.round(sTo * 10) / 10, "송도 쪽으로(분)": Math.round(sFrom * 10) / 10 }, 구간: out, 안내: "도로속도 = 국가교통정보센터 링크 속도로 계산(승용차 기준, 정류장 정차 없음). 버스기록 = 같은 길 버스 최근 90분. 비어 있는 구간은 링크 속도가 절반도 안 들어온 곳이에요." }, 200, "public, max-age=120");
}
// ---- v366: 🛣 노선 자체 「경유(미정차)」 지점으로 고속도로 구간 소요 — 경기 API는 좌표가 없지만, 경부고속도로 광역버스는 정류장 목록에
//   오산TG·동탄JC·기흥동탄IC·신갈JC·서울TG·판교IC·양재IC 같은 미정차 지점이 촘촘히 들어 있어서, 차가 그 순번에 닿은 시각이 곧 체크포인트 통과 시각이에요.
//   GET /corr?c=gyeongbu → 지점 사이 구간마다 「지금(최근 90분) · 평소 · 막힘 없을 때(14일)」 분, 노선별 건수
const CORR = { gyeongbu: { name: "경부고속도로 (오산~양재·서초)", routes: ["오산5300", "안성4401", "수원M5422"],
  pts: /^(안성TG|안성JC|남사진위IC|오산TG|오산IC|동탄JC|기흥동탄IC|기흥휴게소|수원신갈IC|신갈JC|죽전|금곡|서울TG|판교IC|금토JC|서울진입|성남진입|청계산입구역|양재IC|서초IC|반포IC)/ } };
function corrPass(rows, st, re) {   // → [{k:"ord>ord", a, b, m:분, t:들어간 시각}]
  const isP = new Map(); for (const x of st) { const nm = String(x[2] || "").replace(/\((경유|미정차)\)$/, ""); if (re.test(nm)) isP.set(+x[0], nm.replace(/\(.*$/, "")); }
  const ords = [...isP.keys()].sort((a, b) => a - b); if (ords.length < 2) return [];
  const tr = new Map();   // 차 → 순번별 처음 닿은 시각
  for (const r of rows) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} for (const x of a) { const k = String(x[0]), o = +x[1]; if (!(o > 0)) continue; let m = tr.get(k); if (!m) tr.set(k, (m = [])); m.push([r.t, o]); } }
  const out = [];
  for (const L of tr.values()) { L.sort((p, q) => p[0] - q[0]); const first = new Map();
    for (let i = 0; i < L.length; i++) { const [t, o] = L[i], prev = i ? L[i - 1] : null; if (prev && o < prev[1]) first.clear();   // 순번이 줄면 새 운행
      const from = prev && o > prev[1] && t - prev[0] <= 6 ? prev[1] + 1 : o, t0 = prev && o > prev[1] && t - prev[0] <= 6 ? prev[0] : t;
      for (let k = from; k <= o; k++) if (!first.has(k)) first.set(k, from === o ? t : t0 + (t - t0) * (k - from + 1) / (o - from + 1)); }   // 한 번에 여러 순번을 건너뛰면 그 사이 시각을 나눠요
    for (let i = 1; i < ords.length; i++) { const a = ords[i - 1], b = ords[i], ta = first.get(a), tb = first.get(b); if (ta == null || tb == null || tb <= ta || tb - ta > 90 || b - a > 6) continue;
      out.push({ k: a + ">" + b, a: isP.get(a), b: isP.get(b), m: Math.round((tb - ta) * 10) / 10, t: ta }); } }
  return out;
}
async function corrApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const cn = String(url.searchParams.get("c") || "gyeongbu"), C = CORR[cn]; if (!C) return J({ ok: false, error: "c", 있는것: Object.keys(CORR) }, 400);
  const now = kstNow(), day = kstDay(now), tmin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const v = await rtCached(d, "corr1:" + cn, 3 * 60e3, async () => {
    const per = {};
    for (const rt of C.routes) { const st = await recStOf(env, d, rt); if (!st.length) { per[rt] = { err: "정류장 목록 없음" }; continue; }
      const H = await rtCached(d, "corrh1:" + cn + ":" + rt + ":" + day, 86400e3, async () => { const all = {}; for (let i = 1; i <= 14; i++) { const dy = kstDay(new Date(now.getTime() - i * 86400e3)); const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(dy, rt).all(); for (const x of corrPass(results || [], st, C.pts)) (all[x.k] || (all[x.k] = { a: x.a, b: x.b, m: [] })).m.push(x.m); } return all; });
      const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 AND t>=?3 ORDER BY t`).bind(day, rt, tmin - 180).all();
      const T = {}; for (const x of corrPass(results || [], st, C.pts)) if (x.t >= tmin - 90) (T[x.k] || (T[x.k] = { a: x.a, b: x.b, m: [] })).m.push(x.m);
      per[rt] = { H, T }; }
    return per;
  });
  const seg = {};   // 지점 이름 쌍으로 노선을 합쳐요
  for (const [rt, o] of Object.entries(v)) { if (o.err) continue; for (const [src, key] of [[o.H, "h"], [o.T, "t"]]) for (const x of Object.values(src || {})) { const nk = x.a + " → " + x.b; const s0 = seg[nk] || (seg[nk] = { h: [], t: [], 노선: new Set() }); s0[key].push(...x.m); s0.노선.add(rt); } }
  const out = Object.entries(seg).map(([k, x]) => ({ 구간: k, 지금: cpMed(x.t), 지금건수: x.t.length, 평소: cpMed(x.h), 막힘없을때: cpMed(x.h, 0.1), 기록수: x.h.length, 노선: [...x.노선] })).sort((p, q) => q.기록수 - p.기록수);
  return J({ ok: true, 이름: C.name, 노선: C.routes, 오류: Object.fromEntries(Object.entries(v).filter(([, o]) => o.err).map(([k, o]) => [k, o.err])), 구간: out, 안내: "노선 정류장 목록의 미정차 경유 지점에 차가 닿은 시각으로 쟀어요(경기 API는 좌표가 없어서). 지금 = 최근 90분, 평소·막힘없을때 = 지난 14일." }, 200, "public, max-age=120");
}
// ---- v343: 🛣 M6724 경인고속도로 쌍둥이 — 인천 1300·1301·1302는 부천IC(경인고속도로)부터 홍대입구역까지 길과 정류장이 M6724와 똑같아요.
//   M6724는 40분 간격이라 그 구간을 최근에 지난 차가 없을 때가 많은데, 세 노선이 그 사이를 메워요. GET /twin?r=M6724 → 노선별·합친 「지금 / 평소 / 막힘 없을 때」(분)
const TWINS = { M6724: { seg: "부천IC → 홍대입구역", routes: ["M6724", "1300", "1301", "1302"], a: /부천IC/, a2: /신월IC|영등포세무서/, b: /홍대입구/ } };   // a2: 부천IC 미정차 지점이 목록에 없는 노선용
async function twinApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const T = TWINS[String(url.searchParams.get("r") || "")]; if (!T) return J({ ok: false, error: "r" }, 400);
  const per = [];
  for (const rt of T.routes) { let x = null; try { x = await gb272(env, d, rt, T.a, T.b, null, 90, ":tw"); } catch (e) {} if ((!x || x.err) && T.a2) { try { x = await gb272(env, d, rt, T.a2, T.b, null, 90, ":tw2"); } catch (e) { x = { err: String(e.message || e) }; } } if (x && !x.err) per.push(x); else per.push({ route: rt, err: (x && x.err) || "없음" }); }
  const ok = per.filter((x) => !x.err);
  const comb = (k) => { const L0 = ok.map((x) => x[k]).filter((o) => o && o.막힘없을때 != null); const live = L0.filter((o) => o.지금 != null); const use = live.length ? live : L0.filter((o) => o.평소 != null); if (!use.length) return null;
    let w = 0, a = 0, f = 0; for (const o of use) { const ww = live.length ? Math.max(1, o.지금건수) : 1; a += (live.length ? o.지금 : o.평소) * ww; f += o.막힘없을때 * ww; w += ww; }
    return { 지금: Math.round(a / w * 10) / 10, 막힘없을때: Math.round(f / w * 10) / 10, 더걸림: Math.round((a - f) / w * 10) / 10, 실측: live.length > 0, 노선: (live.length ? ok.filter((x) => x[k] && x[k].지금 != null) : ok).map((x) => x.route) }; };
  return J({ ok: true, 구간: T.seg, 서울방향: comb("to"), 인천방향: comb("from"), 노선별: per.map((x) => x.err ? { 노선: x.route, 오류: x.err } : { 노선: x.route, 서울방향: x.to, 인천방향: x.from }) }, 200, "public, max-age=120");
}
async function gbJamApi(req, env) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.SEOUL_KEY) return J({ ok: true, add: 10, none: "no_key" }, 200, "public, max-age=300");
  const v = await rtCached(d, "gbjam", 5 * 60e3, async () => {
    const areas = [];
    for (const a of GB_AREAS) {
      try {
        const r = await fetch(`${SEOUL_BASE(env)}/${env.SEOUL_KEY}/json/citydata/1/5/${encodeURIComponent(a)}`);
        const t = await r.text();
        const idx = (/"ROAD_TRAFFIC_IDX"\s*:\s*"([^"]*)"/.exec(t) || [])[1] || "", spd = +((/"ROAD_TRAFFIC_SPD"\s*:\s*"?([\d.]+)/.exec(t) || [])[1] || 0);
        if (idx) areas.push({ a, idx, spd });
      } catch (e) {}
    }
    let ev = [];
    try {
      const r = await fetch(`${SEOUL_BASE(env)}/${env.SEOUL_KEY}/xml/AccInfo/1/500/`);
      const txt = await r.text();
      const tag = (b, t) => { const m = new RegExp(`<${t}>([\\s\\S]*?)</${t}>`, "i").exec(b); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&#13;|&#10;/g, " ").replace(/&amp;/g, "&").trim() : ""; };
      ev = [...txt.matchAll(/<row>([\s\S]*?)<\/row>/g)].map((m) => m[1]).map((b) => { const p = tm5181(+tag(b, "grs80tm_x"), +tag(b, "grs80tm_y")); return { ty: SEO_ACC[tag(b, "acc_type")] || tag(b, "acc_type"), msg: tag(b, "acc_info").slice(0, 100), y: p[0], x: p[1] }; })
        .filter((e) => e.y && e.x && gbNear(e.y, e.x) && !/단순정보|제보|기상/.test(e.ty)).slice(0, 6);
    } catch (e) {}
    return { areas, ev };
  });
  const areas = v.areas || [], ev = v.ev || [];
  const sc = { "원활": 3, "서행": 10, "정체": 18 };
  let add = areas.length ? Math.max(...areas.map((x) => sc[x.idx] ?? 10)) : 10;
  if (ev.some((e) => /집회/.test(e.ty))) add += 10; else if (ev.length) add += 5;
  add = Math.min(30, add);
  let addB = add, src = "area", g = null;
  const G = [];
  for (const [rt, ed, gb] of GB_PROXY) { try { const x = await gb272(env, d, rt, ed, gb); if (x && !x.err) G.push(x); } catch (e) {} }   // v341: 272 + 6011
  g = G.find((x) => x.route === "272") || G[0] || null;
  // 노선마다 「지금 − 막힘 없을 때」(분)를 구하고, 최근 실측이 있는 노선을 먼저(건수로 가중 평균), 없으면 평소 값
  const comb = (k, ut) => { const L0 = G.map((x) => x[k]).filter((o) => o && o.막힘없을때 != null); const live = L0.filter((o) => o.지금 != null); const use = live.length ? live : L0.filter((o) => o.평소 != null); if (!use.length) return null;
    let w = 0, sm = 0; for (const o of use) { const ww = live.length ? Math.max(1, o.지금건수) : 1; sm += ((live.length ? o.지금 : o.평소) - o.막힘없을때) * ww; w += ww; }
    return { v: Math.max(1, Math.min(40, Math.round(sm / w + ut))), live: live.length > 0, n: use.length }; };
  const A1 = comb("to", GB_UT), B1 = comb("from", 0);
  if (A1) { add = A1.v; src = A1.live ? "272" : "272평소"; if (!A1.live && ev.some((e) => /집회/.test(e.ty))) add = Math.min(40, add + 10); }
  addB = B1 ? B1.v : add;
  const worst = areas.slice().sort((p, q) => (sc[q.idx] ?? 0) - (sc[p.idx] ?? 0))[0];
  return J({ ok: true, add, addB, src, g272: g ? { to: g.to, from: g.from } : { err: "no data" }, 같은길: G.map((x) => ({ 노선: x.route, 갈때: x.to, 올때: x.from })), idx: worst ? worst.idx : "", spd: worst ? worst.spd : null, areas, ev: ev.map((e) => ({ ty: e.ty, msg: e.msg })), age: v.age || 0 }, 200, "public, max-age=120");
}
// ---- v330: 🚨 돌발 기록 — /event(ITS 돌발 + 서울시 돌발)를 1시간마다 하루치로 모아요(같은 돌발은 처음·마지막 확인 시각만 고침).
//   통계 화면의 「유난히 막힌 날」에 그날 그 구간 근처 사고·공사·통제 기록을 붙여요. ITS 호출은 /event 50분 저장을 같이 써서 하루 28회 한도 안
//   GET /evlog?day=YYYY-MM-DD → {ok, day, ev:[[종류, 세부, 위도, 경도, 내용, 도로, 처음 확인(분), 마지막 확인(분), its|seoul], ...]}
async function evLogTick(env) {
  const d = await db(env);
  if (!d) return;
  const now = kstNow(), h = now.getUTCHours();
  if (h < 5) return;
  const last = await d.prepare(`SELECT at FROM rtcache WHERE k='evlogat'`).first();
  if (last && Date.now() - last.at < 58 * 60e3) return;
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('evlogat', ?1, '{}') ON CONFLICT(k) DO UPDATE SET at=?1`).bind(Date.now()).run();
  let j = null;
  try { j = await (await eventApi(new Request("https://x/event"), env, new URL("https://x/event"))).json(); } catch (e) { return; }
  if (!j || !j.ok) return;
  const day = kstDay(now), tmin = h * 60 + now.getUTCMinutes(), k = "evlog:" + day;
  const row = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(k).first();
  const M = new Map(); try { (JSON.parse(row ? row.v : "{}").ev || []).forEach((x) => M.set(x[9], x)); } catch (e) {}
  for (const e of j.ev || []) {
    if (!(e.y > 30) || !(e.x > 120)) continue;
    const id = `${e.s}|${e.ty}|${(+e.y).toFixed(3)}|${(+e.x).toFixed(3)}`;
    const o = M.get(id);
    if (o) o[7] = tmin; else if (M.size < 1500) M.set(id, [String(e.ty || "").slice(0, 12), String(e.dt || "").slice(0, 16), +e.y, +e.x, String(e.msg || "").replace(/\s+/g, " ").slice(0, 80), String(e.road || "").slice(0, 24), tmin, tmin, e.s, id]);
  }
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), JSON.stringify({ ev: [...M.values()] })).run();
  await d.prepare(`DELETE FROM rtcache WHERE (k>='evlog:' AND k<'evlog;') AND k < ?1`).bind("evlog:" + kstDay(new Date(now.getTime() - 20 * 86400e3))).run().catch(() => {});
}
async function evLogApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const day = String(url.searchParams.get("day") || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return J({ ok: false, error: "day" }, 400);
  const row = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("evlog:" + day).first();
  let ev = []; try { ev = (JSON.parse(row ? row.v : "{}").ev || []).map((x) => x.slice(0, 9)); } catch (e) {}
  return J({ ok: true, day, ev }, 200, day < kstDay() ? "public, max-age=3600" : "no-store");
}
// ---- v385: 🚧 연세로 통제 감지 — 기록 정류장 연세로.명물거리(13145) 하나로(2분마다, 추가 API 없이 glog를 읽어요)
//   ① 공식: 도착 API의 노선 우회 여부(deTourAt=11)가 켜진 노선이 2개 이상 → 「통제 중」
//   ② 보조: 같은 차가 명물거리 「곧 도착·1번째 전」에 YRO_STUCK분 넘게 머물다 도착 없이 사라진 노선이 20분 안에 2개 이상이고, 정상 통과가 없으면 → 「통제 의심」
//   해제: 두 번 연달아 판정이 「정상」이고 정상 통과가 1대 이상
//   GET /yro → {ok, st:"open"|"closed"|"suspect"|"unknown", since, dt:[우회 노선], sk:[의심 노선], ok:정상 통과 수, at, stops}
const YRO_A = "@13145", YRO_STOPS = ["연세로.명물거리", "연세로.스타광장"];
function yroJudge(rows, tnow, stuckMin) {
  if (!rows.length || tnow - rows[rows.length - 1].t > 6) return { st: "unknown", dt: [], sk: [], ok: 0 };
  const last = rows[rows.length - 1], dt = [...new Set(last.v.filter((r) => r[16] === 1).map((r) => r[0]))];
  const seen = new Map();   // 노선|차 → {a 처음, b 마지막, z 곧도착 봤나}
  for (const { t, v } of rows) for (const r of v) for (const [n, p] of [[r[3], r[4]], [r[6], r[7]]]) {
    if (!p || !(n === 0 || n === 1)) continue;
    const k = r[0] + "|" + p, o = seen.get(k) || { a: t, b: t, z: false, no: r[0] };
    o.b = t; if (n === 0) o.z = true; seen.set(k, o);
  }
  const sk = new Set(); let ok = 0;
  for (const o of seen.values()) {
    if (o.b >= last.t) continue;   // 아직 오는 중
    if (tnow - o.b > 20) continue;
    if (o.b - o.a >= stuckMin && !o.z) sk.add(o.no); else if (o.b - o.a <= 6) ok++;
  }
  const st = dt.length >= 2 ? "closed" : sk.size >= 2 && ok === 0 ? "suspect" : "open";
  return { st, dt, sk: [...sk], ok };
}
async function yroTick(env) {
  const d = await db(env);
  if (!d) return;
  const now = kstNow(), h = now.getUTCHours();
  if (h >= 1 && h < 5) return;
  const day = kstDay(now), tmin = h * 60 + now.getUTCMinutes();
  const res = (await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 AND t>=?3 ORDER BY t`).bind(day, YRO_A, tmin - 26).all()).results || [];
  const rows = []; for (const r of res) { try { rows.push({ t: +r.t, v: JSON.parse(r.v) }); } catch (e) {} }
  const j = yroJudge(rows, tmin, +env.YRO_STUCK || 8);
  const c = await d.prepare(`SELECT v FROM rtcache WHERE k='yro'`).first();
  let o = {}; try { o = c ? JSON.parse(c.v) : {}; } catch (e) {}
  let st = j.st, since = o.since || Date.now(), calm = 0;
  if ((o.st === "closed" || o.st === "suspect") && st === "open") { calm = (o.calm || 0) + 1; if (calm < 2 || j.ok < 1) st = o.st; }
  if (st === "unknown" && o.st && o.st !== "unknown" && Date.now() - (o.at || 0) < 15 * 60e3) st = o.st;
  // v389: 📢 세 번째 근거 — 서울시 실시간 돌발(AccInfo, 10분 저장 · /event와 같이 써요)에 연세로 통제·집회·행사 공지가 있으면 통제로 봐요
  let nt = null; try { const sv = await evSeoul(env, d); const e = (sv.ev || []).find((x) => x.y > 37.5550 && x.y < 37.5605 && x.x > 126.9355 && x.x < 126.9385 && /통제|집회|행사|차\s?없는|시위|축제/.test(`${x.msg} ${x.ty} ${x.dt}`)); if (e) nt = { msg: String(e.msg || "").slice(0, 500), st: e.st || "", en: e.en || "" }; } catch (e) {}
  if (nt && st !== "closed") st = "closed";
  if (st !== o.st) since = Date.now();
  const v = { st, since, dt: j.dt, sk: j.sk, ok: j.ok, calm, at: Date.now(), nt };
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('yro', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify(v)).run();
  if ((st === "closed" || st === "suspect") && st === o.st) {   // v389: 이력이 없을 때(오늘처럼 이력 기능 전부터 통제 중) 지금 사건을 시작 시각부터 넣고, 공지가 새로 생기면 덧붙여요
    const hr0 = await d.prepare(`SELECT v FROM rtcache WHERE k='yroev'`).first().catch(() => null); let E0 = []; try { E0 = hr0 ? JSON.parse(hr0.v) : []; } catch (e) {}
    const l0 = E0[E0.length - 1]; let ch = false;
    if (!l0 || l0.end) { E0.push({ start: o.since || Date.now(), st, dt: j.dt || [], sk: o.sk || j.sk || [], sun: 0, nt: nt ? nt.msg : "", late: 1 }); ch = true; }
    else if (nt && !l0.nt) { l0.nt = nt.msg; l0.ntAt = Date.now(); ch = true; }
    if (ch) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('yroev', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify(E0)).run().catch(() => {});
  }
  if (st !== o.st) {   // 바뀐 순간만 하루 기록(감지 기준 맞추기용)
    const lk = "yrolog:" + day, lr = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(lk).first();
    let L = []; try { L = lr ? JSON.parse(lr.v) : []; } catch (e) {}
    L.push([tmin, st, j.dt, j.sk, j.ok]); if (L.length > 200) L = L.slice(-200);
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(lk, Date.now(), JSON.stringify(L)).run();
    // v389: 📒 통제 사건 이력(영구) — 시작(통제·의심)과 해제를 한 줄로 묶어 쌓아요(포트폴리오·오탐 검증용). 하루 기록(yrolog:)도 이제 지우지 않아요
    const hr = await d.prepare(`SELECT v FROM rtcache WHERE k='yroev'`).first().catch(() => null); let E = []; try { E = hr ? JSON.parse(hr.v) : []; } catch (e) {}
    const last = E[E.length - 1], dow = now.getUTCDay(), sunSched = dow === 0 && tmin >= 540 && tmin < 1320;
    if ((st === "closed" || st === "suspect") && (!last || last.end)) E.push({ start: Date.now(), st, dt: j.dt || [], sk: j.sk || [], sun: sunSched ? 1 : 0, nt: nt ? nt.msg : "" });
    else if ((st === "closed" || st === "suspect") && last && !last.end) { if (st === "closed" && last.st === "suspect") { last.st = "closed"; last.up = Date.now(); } last.dt = [...new Set([...(last.dt || []), ...(j.dt || [])])]; last.sk = [...new Set([...(last.sk || []), ...(j.sk || [])])]; }
    else if (st === "open" && last && !last.end) { last.end = Date.now(); last.min = Math.round((last.end - last.start) / 60e3); }
    if (E.length > 2000) E = E.slice(-2000);
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('yroev', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify(E)).run().catch(() => {});
  }
}
// v389: 📒 /yro?hist=1 — 연세로 통제 감지 이력(사람이 읽는 글). &json=1이면 JSON
async function yroHist(d, url) {
  const r = await d.prepare(`SELECT v FROM rtcache WHERE k='yroev'`).first().catch(() => null); let E = []; try { E = r ? JSON.parse(r.v) : []; } catch (e) {}
  if (url.searchParams.get("json")) return J({ ok: true, events: E }, 200, "no-store");
  const k = (t) => { const x = new Date(t + 9 * 3600e3); return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, "0")}-${String(x.getUTCDate()).padStart(2, "0")}(${"일월화수목금토"[x.getUTCDay()]}) ${String(x.getUTCHours()).padStart(2, "0")}:${String(x.getUTCMinutes()).padStart(2, "0")}`; };
  const done = E.filter((e) => e.end), sun = E.filter((e) => e.sun).length, fast = done.filter((e) => e.min < 20).length;
  const L = [`[연세로 통제 자동 감지 이력] 두루맵 서버 · 기록 ${E.length}건 (일요일 차 없는 거리 시간 ${sun}건 · 그 밖 ${E.length - sun}건 · 20분 안에 풀린 짧은 감지 ${fast}건)`, ""];
  for (const e of E.slice().reverse()) {
    L.push(`■ ${k(e.start)} 감지 · ${e.st === "closed" ? "통제" : "통제 의심"}${e.up ? ` (의심 → 통제 ${k(e.up).slice(-5)})` : ""}${e.sun ? " · 일요일 차 없는 거리 시간" : " · 요일 규칙 밖"}`);
    L.push(`   ${e.end ? `해제 ${k(e.end)} · ${Math.floor(e.min / 60)}시간 ${e.min % 60}분` : "아직 통제 중"}`);
    if (e.nt) L.push(`   📢 서울시 돌발 공지: ${e.nt}${e.ntAt ? ` (공지 확인 ${k(e.ntAt).slice(-5)} — 버스 기록 감지보다 ${Math.round((e.ntAt - e.start) / 60e3)}분 뒤)` : ""}`);
    L.push(`   근거: 공식 「우회 중」 노선 ${(e.dt || []).length}개${(e.dt || []).length ? " (" + e.dt.join("·") + ")" : ""} · 「안 오는 버스」 노선 ${(e.sk || []).length}개${(e.sk || []).length ? " (" + e.sk.join("·") + ")" : ""}`);
  }
  if (!E.length) L.push("아직 기록 없음 — 통제가 시작되면 쌓여요");
  L.push("", "감지: 서울시 돌발 공지(연세로 통제·집회·행사) → 통제 / 공식 우회 표시 2노선 이상 → 통제 / 같은 차가 「곧 도착」에 8분 넘게 머물다 도착 없이 사라진 노선 2개 이상 → 통제 의심 · 해제: 정상 판정 2번 연속 + 실제 통과 1대 이상");
  return new Response(L.join("\n"), { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
}
async function yroApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (url.searchParams.get("hist")) return yroHist(d, url);   // v389: 📒 통제 감지 이력
  const day = url.searchParams.get("day");
  if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) { const r = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("yrolog:" + day).first(); return J({ ok: true, day, log: r ? JSON.parse(r.v) : [] }, 200, "no-store"); }
  const c = await d.prepare(`SELECT v FROM rtcache WHERE k='yro'`).first();
  let o = { st: "unknown" }; try { if (c) o = JSON.parse(c.v); } catch (e) {}
  if (Date.now() - (o.at || 0) > 15 * 60e3) o.st = "unknown";
  return J({ ok: true, ...o, stops: YRO_STOPS }, 200, "public, max-age=60");
}
// ---- v385: 🚪 서울교통공사 빠른하차정보 — 하차역 기준 계단·에스컬레이터·엘리베이터와 가장 가까운 칸-문 번호
//   GET /qe?stn=서울역 → {ok, stn, list:[{ln:"1호선", ud:"상행", to:"시청"(다음 역 방향), door:"9-2", fac:"계단|에스컬레이터|엘리베이터", pos:"시청 방면9-2…"}]}
//   원본 B553766/inout/getFstExit (공공데이터포털 키 BUS_KEY) · 역마다 7일 저장 · 서울교통공사 구간만 있어요
async function qeApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  let stn = String(url.searchParams.get("stn") || "").replace(/[^0-9A-Za-z가-힣().·]/g, "").slice(0, 20);
  if (!stn) return J({ ok: false, error: "stn" }, 400);
  if (!/역$/.test(stn)) stn += "역";
  const v = await rtCached(d, "qe:" + stn, 7 * 86400e3, async () => {
    const out = [];
    for (let pg = 1; pg <= 3; pg++) {
      const q = new URLSearchParams({ pageNo: String(pg), numOfRows: "100", dataType: "JSON", stnNm: stn });
      const r = await fetch(`https://apis.data.go.kr/B553766/inout/getFstExit?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${q}`, { headers: { "User-Agent": "durumap/1.0" } });
      const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { throw new Error("qe " + r.status + " " + t.replace(/serviceKey=[^&"<\s]+/gi, "***").slice(0, 80)); }
      const b = (j.response && j.response.body) || {}, it = (b.items && b.items.item) || [];
      for (const x of [].concat(it)) out.push({ ln: String(x.lineNm || ""), ud: String(x.upbdnbSe || ""), to: String(x.drtnInfo || ""), door: String(x.qckgffVhclDoorNo || ""), fac: String(x.plfmCmgFac || ""), pos: String(x.facPstnNm || "").slice(0, 60) });
      if (out.length >= (+b.totalCount || 0) || ![].concat(it).length) break;
    }
    return { list: out };
  });
  if (v.err && !v.list) return J({ ok: false, error: "qe", why: v.err }, 502);
  return J({ ok: true, stn, list: v.list || [] }, 200, "public, max-age=86400");
}
// ---- v385: 👥 국토부 일반버스·도시철도 이용 O/D(월별) — 출발·도착 동네(법정동) 사이를 한 달 동안 실제로 대중교통(교통카드)으로 오간 사람 수·평균 이동 시간·거리
//   GET /odg?a=위도,경도&b=위도,경도 → {ok, ym, days, a:{nm,cd,gu}, b:{…}, n(한 달), sec(평균 초), m(평균 m), sggN}
//   ① 브이월드 역지오코딩(getAddress)으로 법정동 코드(level4LC, 30일 저장) ② 데이터가 있는 가장 최근 달을 찾아 7일 저장(최대 24달 거슬러)
//   ③ 시군구 쌍(출발 구→도착 구) 한 달치를 받아 동 쌍만 골라요(60일 저장). 원본 1613000/ODUsageforGeneralBusesandUrbanRailways/getMonthlyODUsageforGeneralBusesandUrbanRailways
const ODG = "https://apis.data.go.kr/1613000/ODUsageforGeneralBusesandUrbanRailways/getMonthlyODUsageforGeneralBusesandUrbanRailways";
async function odgCall(env, q) {
  const p = new URLSearchParams({ pageNo: "1", numOfRows: "1000", dataType: "JSON", ...q });
  const r = await fetch(`${ODG}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${p}`, { headers: { "User-Agent": "durumap/1.0" } });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { throw new Error("odg " + r.status + " " + t.replace(/serviceKey=[^&"<\s]+/gi, "***").slice(0, 80)); }
  const R = j.Response || j.response || {}, b = R.body || {}, it = (b.items && b.items.item) || [];
  return { list: [].concat(it), total: +b.totalCount || 0 };
}
async function vwRegion(env, d, lat, lon) {
  const k = `vwr:${lat.toFixed(3)},${lon.toFixed(3)}`;
  return rtCached(d, k, 30 * 86400e3, async () => {
    const dom = (env.VWORLD_DOMAIN || "durumap.com").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    const p = new URLSearchParams({ service: "address", request: "getAddress", version: "2.0", crs: "epsg:4326", point: `${lon},${lat}`, type: "parcel", format: "json", errorformat: "json", key: env.VWORLD_KEY, domain: dom });
    let j = null;
    for (const base of ["https://api.vworld.kr", "http://api.vworld.kr"]) { try { const r = await fetch(base + "/req/address?" + p, { headers: { "User-Agent": "Mozilla/5.0 (durumap)", Referer: "https://" + dom + "/" } }); j = JSON.parse(await r.text()); break; } catch (e) {} }
    const s = j && j.response && j.response.result && j.response.result[0] && j.response.result[0].structure;
    if (!s || !s.level4LC) throw new Error("vw_region");
    return { cd: String(s.level4LC), nm: String(s.level4L || s.level4A || ""), gu: String(s.level2 || "") };
  });
}
async function odgYm(env, d) {
  return rtCached(d, "odg:ym", 7 * 86400e3, async () => {
    const now = kstNow();
    for (let i = 1; i <= 24; i++) {   // 지난달부터 거슬러 올라가며 서대문구→서대문구 한 달치가 있는 달을 찾아요
      const t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)), ym = t.toISOString().slice(0, 7).replace("-", "");
      const r = await odgCall(env, { opr_ym: ym, numOfRows: "1", dptre_ctpv_cd: "11", dptre_sgg_cd: "11410", arvl_ctpv_cd: "11", arvl_sgg_cd: "11410" }).catch(() => null);
      if (r && r.total > 0) return { ym, days: new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate() };
    }
    throw new Error("odg_no_month");
  });
}
async function odgApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.VWORLD_KEY) return J({ ok: false, error: "no_vworld" }, 200);
  const pt = (s) => { const m = /^(-?\d+\.\d+),(-?\d+\.\d+)$/.exec(String(s || "")); return m ? [+m[1], +m[2]] : null; };
  const A = pt(url.searchParams.get("a")), B = pt(url.searchParams.get("b"));
  if (!A || !B) return J({ ok: false, error: "a,b" }, 400);
  const [ra, rb, ymv] = await Promise.all([vwRegion(env, d, A[0], A[1]), vwRegion(env, d, B[0], B[1]), odgYm(env, d)]);
  if (!ra.cd || !rb.cd) return J({ ok: false, error: "region", why: ra.err || rb.err }, 200);
  if (!ymv.ym) return J({ ok: false, error: "month", why: ymv.err }, 200);
  const sa = ra.cd.slice(0, 5), sb = rb.cd.slice(0, 5);
  const v = await rtCached(d, `odg:${ymv.ym}:${sa}:${sb}`, 60 * 86400e3, async () => {
    const rows = [];
    for (let pg = 1; pg <= 20; pg++) {
      const r = await odgCall(env, { opr_ym: ymv.ym, pageNo: String(pg), dptre_ctpv_cd: sa.slice(0, 2), dptre_sgg_cd: sa, arvl_ctpv_cd: sb.slice(0, 2), arvl_sgg_cd: sb });
      for (const x of r.list) rows.push([String(x.dptre_emd_cd || ""), String(x.arvl_emd_cd || ""), +x.trfvlm || 0, +x.pasg_hr_sum || 0, +x.pasg_dstnc_sum || 0]);
      if (rows.length >= r.total || !r.list.length) break;
    }
    return { rows };
  });
  if (!v.rows) return J({ ok: false, error: "od", why: v.err }, 200);
  const hit = v.rows.find((x) => x[0] === ra.cd && x[1] === rb.cd), sggN = v.rows.reduce((a, x) => a + x[2], 0);
  const out = { ok: true, ym: ymv.ym, days: ymv.days, a: { nm: ra.nm, cd: ra.cd, gu: ra.gu }, b: { nm: rb.nm, cd: rb.cd, gu: rb.gu }, sggN, n: hit ? hit[2] : 0 };
  if (hit && hit[2] > 0) { out.sec = Math.round(hit[3] / hit[2]); out.m = Math.round(hit[4] / hit[2]); }
  return J(out, 200, "public, max-age=86400");
}
// ---- v385: 🕐 O/D 15분 단위 — 같은 동네 쌍을 시간대별로(몇 시에 많이 다니고, 그 시간엔 평균 몇 분 걸리나)
//   GET /odq?a=위도,경도&b=위도,경도&d=wd|sat|sun → {ok, ymd, h:[[시, 인원, 평균초]...]} — 최근 달(odg:ym)의 둘째 주 수요일/토요일/일요일 하루치
//   원본 …/getGeneralBusandUrbanRailwaysODUsageby15MinuteIntervals (opr_ymd · 시군구 쌍 · tzon/qtrp 없이 하루 전체) · 60일 저장
async function odqApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.VWORLD_KEY) return J({ ok: false, error: "no_vworld" }, 200);
  const pt = (s) => { const m = /^(-?\d+\.\d+),(-?\d+\.\d+)$/.exec(String(s || "")); return m ? [+m[1], +m[2]] : null; };
  const A = pt(url.searchParams.get("a")), B = pt(url.searchParams.get("b")), dk = ({ sat: 6, sun: 0 })[url.searchParams.get("d")] ?? 3;
  if (!A || !B) return J({ ok: false, error: "a,b" }, 400);
  const [ra, rb, ymv] = await Promise.all([vwRegion(env, d, A[0], A[1]), vwRegion(env, d, B[0], B[1]), odgYm(env, d)]);
  if (!ra.cd || !rb.cd || !ymv.ym) return J({ ok: false, error: "prep", why: ra.err || rb.err || ymv.err }, 200);
  const y = +ymv.ym.slice(0, 4), mo = +ymv.ym.slice(4) - 1; let day = 8; while (new Date(Date.UTC(y, mo, day)).getUTCDay() !== dk) day++;   // 둘째 주 그 요일
  const ymd = ymv.ym + String(day).padStart(2, "0"), sa = ra.cd.slice(0, 5), sb = rb.cd.slice(0, 5);
  const v = await rtCached(d, `odq:${ymd}:${sa}:${sb}`, 60 * 86400e3, async () => {
    const rows = [], u = "https://apis.data.go.kr/1613000/ODUsageforGeneralBusesandUrbanRailways/getGeneralBusandUrbanRailwaysODUsageby15MinuteIntervals";
    for (let pg = 1; pg <= 20; pg++) {
      const p = new URLSearchParams({ pageNo: String(pg), numOfRows: "1000", dataType: "JSON", opr_ymd: ymd, dptre_ctpv_cd: sa.slice(0, 2), dptre_sgg_cd: sa, arvl_ctpv_cd: sb.slice(0, 2), arvl_sgg_cd: sb });
      const r = await fetch(`${u}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${p}`, { headers: { "User-Agent": "durumap/1.0" } });
      const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { throw new Error("odq " + r.status + " " + t.replace(/serviceKey=[^&"<\s]+/gi, "***").slice(0, 80)); }
      const b = ((j.Response || j.response || {}).body) || {}, it = [].concat((b.items && b.items.item) || []);
      for (const x of it) rows.push([String(x.dptre_emd_cd || ""), String(x.arvl_emd_cd || ""), +x.tzon || 0, +x.pasg_nope || 0, +x.avg_pasg_hr || 0]);
      if (rows.length >= (+b.totalCount || 0) || !it.length) break;
    }
    return { rows };
  });
  if (!v.rows) return J({ ok: false, error: "od", why: v.err }, 200);
  const H = new Map();
  for (const [o, de, h, n, sec] of v.rows) { if (o !== ra.cd || de !== rb.cd || !n) continue; const x = H.get(h) || [0, 0]; x[0] += n; x[1] += n * sec; H.set(h, x); }
  const h = [...H.entries()].sort((p, q) => p[0] - q[0]).map(([hh, [n, s2]]) => [hh, n, Math.round(s2 / n)]);
  return J({ ok: true, ymd, h }, 200, "public, max-age=86400");
}
// ---- v385: 🚌 고속·시외버스 O/D(월별) — 도시 사이 길찾기에 「고속·시외버스로 한 달 몇 명이 오가나」
//   GET /odx?a=위도,경도&b=위도,경도 → {ok, ym, per(mo|yr: 석 달 다 비면 지난해 연별), a:{sgg,ctpv,emd}, b, sgg:{exp,itc,rl}, emd:{exp,itc,rl}}
//   원본 1613000/ODUsageforExpressIntercityBusesandUrbanRail/getMonthlyODUsageforExpressIntercityBusesandUrbanRailways
//   항목: expbus_pasg_cnt(고속) itctbus_pasg_cnt(시외) rlrd_pasg_cnt(철도, 뜻 확인 전이라 표시 안 함) · 구 쌍·달마다 60일 저장
async function odxApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.VWORLD_KEY) return J({ ok: false, error: "no_vworld" }, 200);
  const pt = (s) => { const m = /^(-?\d+\.\d+),(-?\d+\.\d+)$/.exec(String(s || "")); return m ? [+m[1], +m[2]] : null; };
  const A = pt(url.searchParams.get("a")), B = pt(url.searchParams.get("b"));
  if (!A || !B) return J({ ok: false, error: "a,b" }, 400);
  const [ra, rb, ymv] = await Promise.all([vwRegion(env, d, A[0], A[1]), vwRegion(env, d, B[0], B[1]), odgYm(env, d)]);
  if (!ra.cd || !rb.cd || !ymv.ym) return J({ ok: false, error: "prep", why: ra.err || rb.err || ymv.err }, 200);
  const sa = ra.cd.slice(0, 5), sb = rb.cd.slice(0, 5);
  if (sa === sb) return J({ ok: false, error: "same_sgg" }, 200);
  const U = "https://apis.data.go.kr/1613000/ODUsageforExpressIntercityBusesandUrbanRail/getMonthlyODUsageforExpressIntercityBusesandUrbanRailways";
  const UY = U.replace("getMonthlyOD", "getAnnualOD");
  const pull = async (base, q) => {
      const rows = [];
      let total = 0;
      for (let pg = 1; pg <= 10; pg++) {
        const p = new URLSearchParams({ pageNo: String(pg), numOfRows: "1000", dataType: "JSON", ...q, dptre_ctpv_cd: sa.slice(0, 2), dptre_sgg_cd: sa, arvl_ctpv_cd: sb.slice(0, 2), arvl_sgg_cd: sb });
        const r = await fetch(`${base}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${p}`, { headers: { "User-Agent": "durumap/1.0" } });
        const tx = await r.text(); let j; try { j = JSON.parse(tx); } catch (e) { throw new Error("odx " + r.status + " " + tx.replace(/serviceKey=[^&"<\s]+/gi, "***").slice(0, 80)); }
        if (j.Error) break;   // {"Error":{"code":"50","message":"NO_DATA_FOUND"}}
        const b = ((j.Response || j.response || {}).body) || {}, it = [].concat((b.items && b.items.item) || []);
        total = +b.totalCount || 0;
        for (const x of it) rows.push([String(x.dptre_emd_cd || ""), String(x.arvl_emd_cd || ""), +x.expbus_pasg_cnt || 0, +x.itctbus_pasg_cnt || 0, +x.rlrd_pasg_cnt || 0, x.dptre_sgg_nm || "", x.arvl_sgg_nm || "", x.dptre_ctpv_nm || "", x.arvl_ctpv_nm || "", x.dptre_emd_nm || "", x.arvl_emd_nm || ""]);
        if (rows.length >= total || !it.length) break;
      }
      return rows.some(r => r[2] + r[3] > 0) ? rows : null;
  };
  const v = await rtCached(d, `odx:${ymv.ym}:${sa}:${sb}`, 60 * 86400e3, async () => {
    const y0 = +ymv.ym.slice(0, 4), m0 = +ymv.ym.slice(4) - 1;
    for (let back = 0; back < 3; back++) {   // 그 달에 고속·시외 기록이 없으면 두 달 더 거슬러 봐요
      const ym = new Date(Date.UTC(y0, m0 - back, 1)).toISOString().slice(0, 7).replace("-", "");
      const rows = await pull(U, { opr_ym: ym });
      if (rows) return { ym, rows };
    }
    for (const yr of [y0 - 1, y0 - 2]) {   // 한 달치로는 너무 적은 구간 → 연별(지난해 한 해)로
      const rows = await pull(UY, { opr_yr: String(yr) });
      if (rows) return { ym: String(yr), per: "yr", rows };
    }
    return { ym: ymv.ym, rows: [] };
  });
  if (!v.rows) return J({ ok: false, error: "od", why: v.err }, 200);
  const S = { exp: 0, itc: 0, rl: 0 }, E = { exp: 0, itc: 0, rl: 0 };
  let an = { ctpv: "", sgg: "", emd: "" }, bn = { ctpv: "", sgg: "", emd: "" };
  for (const r of v.rows) {
    S.exp += r[2]; S.itc += r[3]; S.rl += r[4];
    if (!an.sgg) { an = { ctpv: r[7], sgg: r[5], emd: "" }; bn = { ctpv: r[8], sgg: r[6], emd: "" }; }
    if (r[0] === ra.cd && r[1] === rb.cd) { E.exp += r[2]; E.itc += r[3]; E.rl += r[4]; an.emd = r[9]; bn.emd = r[10]; }
  }
  return J({ ok: true, ym: v.ym, per: v.per || "mo", a: an, b: bn, sgg: S, emd: E, n: v.rows.length }, 200, "public, max-age=86400");
}
// ---- v385: 🛰 고속버스 도착예정(TAGO ExpBusArrInfo/GetExpBusArrPrdtInfo) — 지금 달리는 고속버스의 위치·도착 예정
//   GET /xbarr?ai=NAEK010&bi=NAEK700&a=서울경부&b=부산 (시간표 터미널 ID 끝 세 자리 = 도착정보 터미널 코드로 봐요, 확인 전)
//   → {ok, run:[{dep,prdt,rmn,g,corp,loc,dl}], dl(달리는 차들의 시간표 대비 늦음 중앙값, 분)} · 60초 저장
//   부른 구간은 xbawatch(14일)에 넣어 xbaTick이 4분마다 기록 → /xbstat(실제 도착 통계·공식 예정 채점)
const xbaCode = (id) => (/(\d{3})$/.exec(String(id || "")) || [])[1];
async function xbArrRows(env, d, dc, ac) {
  return rtCached(d, `xba:${dc}:${ac}`, 60e3, async () => {
    const j = await tagoGet(env, "ExpBusArrInfo/GetExpBusArrPrdtInfo", new URLSearchParams({ _type: "json", pageNo: "1", numOfRows: "50", depTmnCd: dc, arrTmnCd: ac }));
    const b = j && j.response && j.response.body, it = b && b.items && (b.items.item !== undefined ? b.items.item : b.items);
    return { rows: [].concat(it && typeof it === "object" ? it : []).map((x) => ({ dep: String(x.depTm || ""), prdt: String(x.arrPrdtTm || ""), rmnS: String(x.rmnTm || ""), g: String(x.busGrdNm || ""), corp: String(x.corpNm || ""), loc: String(x.curLocNm || "") })) };
  });
}
const xbaNow = () => { const k = kstNow(), p2 = (n) => String(n).padStart(2, "0"), dayOf = (t) => `${t.getUTCFullYear()}${p2(t.getUTCMonth() + 1)}${p2(t.getUTCDate())}`;
  return { k, nowM: k.getUTCHours() * 60 + k.getUTCMinutes(), today: dayOf(k), yday: dayOf(new Date(k.getTime() - 86400e3)) }; };
const xbaDepDay = (dep, N) => { const m = /^(\d\d):(\d\d)$/.exec(dep); if (!m) return null; const dm = +m[1] * 60 + +m[2]; return dm <= N.nowM + 30 ? N.today : N.yday; };
const xbaMin = (prdt, day) => { const s = String(prdt).replace(/\D/g, ""); if (s.length < 12) return null; const T = (x) => Date.UTC(+x.slice(0, 4), +x.slice(4, 6) - 1, +x.slice(6, 8), +x.slice(8, 10), +x.slice(10, 12)); return Math.round((T(s) - T(day + "0000")) / 6e4); };
// 기록: xbrec:<dc>:<ac>:<출발일> = {d:{"HH:MM|등급": {g, c(회사), pl(시간표 도착 분), p:[[관측 분, 예정 분]...], f(실제 도착 분), l(마지막 위치)}}}
async function xbaRecord(env, d, ai, bi, rows) {
  const dc = xbaCode(ai), ac = xbaCode(bi), N = xbaNow(), by = new Map();
  rows.forEach((x) => { const day = xbaDepDay(x.dep, N); if (day) (by.get(day) || by.set(day, []).get(day)).push(x); });
  for (const [day, L] of by) {
    const k = `xbrec:${dc}:${ac}:${day}`, r = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(k).first();
    const o = r ? JSON.parse(r.v) : { d: {} };
    let sch = null; try { const t = await xbttGet(env, d, "exp", { id: ai, n: "" }, { id: bi, n: "" }, day); sch = new Map((t.r || []).filter((y) => y.dep.length >= 12 && y.arr.length >= 12).map((y) => [y.dep.slice(8, 10) + ":" + y.dep.slice(10, 12), xbaMin(y.arr, day)])); } catch (e) {}
    const obs = N.k.getUTCHours() * 60 + N.k.getUTCMinutes() + (day === N.today ? 0 : 1440);
    for (const x of L) {
      const key = x.dep + "|" + x.g, e = o.d[key] || (o.d[key] = { g: x.g, c: x.corp, p: [] }), pm = xbaMin(x.prdt, day);
      if (e.pl == null && sch && sch.has(x.dep)) e.pl = sch.get(x.dep);
      if (pm == null) continue;
      if (/완료/.test(x.rmnS)) { if (e.f == null) e.f = Math.min(pm, obs); continue; }
      const last = e.p[e.p.length - 1]; if (!last || last[1] !== pm) e.p.push([obs, pm]); if (e.p.length > 60) e.p.splice(1, 1);
      e.l = x.loc;
    }
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), JSON.stringify(o)).run();
  }
}
async function xbaWatchAdd(d, ai, bi, a, b) {
  const r = await d.prepare(`SELECT v FROM rtcache WHERE k='xbawatch'`).first(), W = r ? JSON.parse(r.v) : {}, key = ai + ">" + bi, now = Date.now();
  if (W[key] && now - W[key].t < 3600e3 && (W[key].a || !a)) return;
  W[key] = { a: a || (W[key] && W[key].a) || "", b: b || (W[key] && W[key].b) || "", t: now };
  for (const [k, v] of Object.entries(W)) if (now - v.t > 14 * 86400e3) delete W[k];
  const keep = Object.entries(W).sort((p, q) => q[1].t - p[1].t).slice(0, 24);
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('xbawatch', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(now, JSON.stringify(Object.fromEntries(keep))).run();
}
// 짝수 분 트리거마다 6구간씩 돌아가며(4분에 한 번꼴) 기록 · 새벽 3~5시는 쉬어요 · 90일 지난 기록은 지워요
async function xbaTick(env) {
  if (!env.BUS_KEY) return; const d = await db(env); if (!d) return;
  const N = xbaNow(), h = N.k.getUTCHours(); if (h >= 3 && h < 5) { if (h === 3 && N.k.getUTCMinutes() < 2) await d.prepare(`DELETE FROM rtcache WHERE (k>='xbrec:' AND k<'xbrec;') AND at < ?1`).bind(Date.now() - 90 * 86400e3).run().catch(() => {}); return; }
  const r = await d.prepare(`SELECT v FROM rtcache WHERE k='xbawatch'`).first(); if (!r) return;
  const keys = Object.keys(JSON.parse(r.v)).sort(); if (!keys.length) return;
  const slot = Math.floor(N.k.getTime() / 120e3), per = 6, start = (slot * per) % keys.length;
  for (let i = 0; i < Math.min(per, keys.length); i++) {
    const [ai, bi] = keys[(start + i) % keys.length].split(">"), dc = xbaCode(ai), ac = xbaCode(bi); if (!dc || !ac) continue;
    try { const v = await xbArrRows(env, d, dc, ac); if (v.rows) await xbaRecord(env, d, ai, bi, v.rows); } catch (e) {}
  }
}
async function xbArrApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.BUS_KEY) return J({ ok: false, error: "no_key" }, 200);
  const ai = String(url.searchParams.get("ai") || ""), bi = String(url.searchParams.get("bi") || "");
  const dc = xbaCode(ai), ac = xbaCode(bi);
  if (!dc || !ac) return J({ ok: false, error: "code" }, 400);
  const v = await xbArrRows(env, d, dc, ac);
  if (!v.rows) return J({ ok: false, error: "arr", why: v.err }, 200);
  try { await xbaWatchAdd(d, ai, bi, String(url.searchParams.get("a") || "").slice(0, 30), String(url.searchParams.get("b") || "").slice(0, 30)); } catch (e) {}
  const N = xbaNow();
  const run = v.rows.map((x) => { const m = /(\d+)\s*시간\s*(\d+)\s*분/.exec(x.rmnS); return { ...x, rmn: /완료/.test(x.rmnS) ? -1 : m ? +m[1] * 60 + +m[2] : null }; }).filter((x) => x.rmn !== -1 && /^\d\d:\d\d$/.test(x.dep));
  // 시간표 대비 늦음: 같은 출발 시각의 시간표 도착(오늘/어제 출발) ↔ 도착 예정
  const sch = new Map();
  for (const day of [...new Set(run.map((x) => xbaDepDay(x.dep, N)))]) { const r = await xbttGet(env, d, "exp", { id: ai, n: "" }, { id: bi, n: "" }, day); (r.r || []).forEach((y) => { if (y.dep.length >= 12 && y.arr.length >= 12) sch.set(day + y.dep.slice(8, 12), xbaMin(y.arr, day)); }); }
  run.forEach((x) => { const day = xbaDepDay(x.dep, N), pl = sch.get(day + x.dep.replace(":", "")), pm = xbaMin(x.prdt, day);
    if (pl != null && pm != null) { const dl = pm - pl; if (dl > -60 && dl < 300) x.dl = dl; } delete x.rmnS; });
  const ds = run.map((x) => x.dl).filter((x) => x != null).sort((a, b) => a - b);
  return J({ ok: true, run, dl: ds.length ? ds[ds.length >> 1] : null }, 200, "public, max-age=60");
}
// GET /xbstat?ai=&bi=&days=56 → {ok, a, b, days:[출발일...], slots:[{dep,g,pl(시간표 소요),n,recs:[[출발일, 실제 소요, 시간표 대비 늦음]]}], acc:[[구간, 평균 오차, 회수]]}
//   acc: 「도착 N분 전에 본 공식 도착예정」이 실제 도착보다 평균 몇 분 빨랐/늦었나(+면 실제가 더 늦게 옴)
//   ?list=1 → 기록 중인 구간 목록(이름 포함)
async function xbStatApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const wr = await d.prepare(`SELECT v FROM rtcache WHERE k='xbawatch'`).first(), W = wr ? JSON.parse(wr.v) : {};
  if (url.searchParams.get("list")) return J({ ok: true, pairs: Object.entries(W).map(([k, v]) => ({ k, a: v.a, b: v.b })) }, 200, "public, max-age=300");
  const ai = String(url.searchParams.get("ai") || ""), bi = String(url.searchParams.get("bi") || ""), dc = xbaCode(ai), ac = xbaCode(bi);
  if (!dc || !ac) return J({ ok: false, error: "code" }, 400);
  const nd = Math.min(90, Math.max(7, +url.searchParams.get("days") || 56)), N = xbaNow();
  const from = kstDay(new Date(N.k.getTime() - nd * 86400e3)).replace(/-/g, "");
  const rows = (await d.prepare(`SELECT k, v FROM rtcache WHERE k >= ?1 AND k <= ?2`).bind(`xbrec:${dc}:${ac}:${from}`, `xbrec:${dc}:${ac}:99999999`).all()).results || [];
  const S = new Map(), B = [[10, "도착 10분 전"], [30, "10~30분 전"], [60, "30분~1시간 전"], [120, "1~2시간 전"], [1e9, "2시간보다 전"]], acc = B.map(() => [0, 0]), days = [];
  for (const r of rows) {
    const day = r.k.split(":")[3]; let o; try { o = JSON.parse(r.v); } catch (e) { continue; } days.push(day);
    for (const [key, e] of Object.entries(o.d || {})) {
      const [dep] = key.split("|"), m = /^(\d\d):(\d\d)$/.exec(dep); if (!m) continue; const dm = +m[1] * 60 + +m[2];
      const s = S.get(key) || S.set(key, { dep, g: e.g, pls: [], recs: [] }).get(key);
      if (e.pl != null) s.pls.push(e.pl - dm);
      if (e.f != null && e.f > dm) { s.recs.push([day, e.f - dm, e.pl != null ? e.f - e.pl : null]);
        (e.p || []).forEach(([ob, pm]) => { const bef = e.f - ob; if (bef < 0) return; const i = B.findIndex(([lim]) => bef < lim); acc[i][0] += e.f - pm; acc[i][1]++; }); }
    }
  }
  const med = (a) => { const b = a.slice().sort((x, y) => x - y); return b.length ? b[b.length >> 1] : null; };
  const slots = [...S.values()].map((s) => ({ dep: s.dep, g: s.g, pl: med(s.pls), n: s.recs.length, recs: s.recs.sort((p, q) => (p[0] < q[0] ? 1 : -1)) })).sort((p, q) => (p.dep < q.dep ? -1 : 1));
  const w = W[ai + ">" + bi] || {};
  return J({ ok: true, a: w.a || "", b: w.b || "", days: [...new Set(days)].sort(), slots, acc: B.map(([, nm], i) => [nm, acc[i][1] ? Math.round(acc[i][0] / acc[i][1] * 10) / 10 : null, acc[i][1]]) }, 200, "public, max-age=300");
}
async function eventApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const hide = (t) => String(t || "").split(env.ITS_KEY || "@@").join("***").split(env.SEOUL_KEY || "@@").join("***");
  const its = env.ITS_KEY ? rtCached(d, "ev:its", (+env.EV_TTL_MIN || 50) * 60e3, async () => {
    const ck = "evcnt:" + kstDay(), c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first(), used = c ? +JSON.parse(c.v).n || 0 : 0;
    if (used >= (+env.EV_DAILY || 28)) throw new Error("quota_day");
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: used + 1 })).run();
    const q = new URLSearchParams({ apiKey: env.ITS_KEY, type: "all", eventType: "all", minX: String(EV_BOX.minX), maxX: String(EV_BOX.maxX), minY: String(EV_BOX.minY), maxY: String(EV_BOX.maxY), getType: "json" });
    const H = { headers: { Referer: "https://durumap.com/", Origin: "https://durumap.com", "User-Agent": "durumap/1.0" } };
    let r = await fetch(`https://openapi.its.go.kr:9443/eventInfo?${q}`, H);
    if (r.status >= 520) r = await fetch(`https://openapi.its.go.kr/eventInfo?${q}`, H);   // v221: 9443 연결이 실패(525 등)하면 기본 포트로 한 번 더
    const txt = await r.text();
    let j; try { j = JSON.parse(txt); } catch (e) { throw new Error("its " + r.status + " " + hide(txt).slice(0, 60)); }
    const hd = j.header || j, code = String(hd.resultCode ?? "");
    if (code && code !== "0") throw new Error("its " + code + " " + hide(hd.resultMsg).slice(0, 60));
    const items = (j.body && (j.body.items || j.body.item)) || j.items || [];
    const arr = Array.isArray(items) ? items : items.item ? [].concat(items.item) : [];
    return { ev: arr.map((x) => ({ s: "its", ty: String(x.eventType || ""), dt: String(x.eventDetailType || ""), y: +(+x.coordY).toFixed(5), x: +(+x.coordX).toFixed(5), msg: String(x.message || "").slice(0, 120), road: String(x.roadName || "").slice(0, 30), dir: String(x.roadDrcType || ""), blk: String(x.lanesBlocked || ""), st: String(x.startDate || ""), en: String(x.endDate || "") })).filter((x) => x.y > 30 && x.x > 120).slice(0, 600) };
  }) : Promise.resolve({ ev: [], err: "no_key" });
  const seo = evSeoul(env, d);
  const [a, b] = await Promise.all([its, seo]);
  return J({ ok: true, at: Date.now(), ev: [...(b.ev || []), ...(a.ev || [])], its: { n: (a.ev || []).length, age: a.age || 0, err: a.err ? hide(a.err) : undefined, stale: a.stale || undefined }, seoul: { n: (b.ev || []).length, age: b.age || 0, err: b.err ? hide(b.err) : undefined } }, 200, a.err || b.err ? "no-store" : "public, max-age=300");   // v222: 실패한 결과는 저장 안 해요
}
// ---- v215: 📣 버스 이용자 제보 — 「만차였어요·안 왔어요·늦게 왔어요·제때 왔어요」 최근 3시간만 노선별로 보관(개인정보 없음)
//   GET /busrep?no=서대문04 → {ok, n:{full,skip,late,ok}, last}   POST /busrep {no, k}
const REP_K = { full: 1, skip: 1, late: 1, ok: 1 };
async function busRepApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const now = Date.now(), H3 = 3 * 3600e3;
  if (req.method === "POST") {
    const b = await readBody(req), no = String(b.no || "").replace(/[^\w가-힣-]/g, "").slice(0, 20), k = String(b.k || "");
    if (!no || !REP_K[k]) return J({ ok: false, error: "bad" }, 400);
    const ip = req.headers.get("CF-Connecting-IP") || "x", ik = "repip:" + (await sha(ip + no)).slice(0, 16);
    const lim = await d.prepare(`SELECT at FROM rtcache WHERE k=?1`).bind(ik).first();
    if (lim && now - lim.at < 60e3) return J({ ok: false, error: "slow" }, 429);
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, '1') ON CONFLICT(k) DO UPDATE SET at=?2`).bind(ik, now).run();
    const row = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("rep:" + no).first();
    const r = (row ? JSON.parse(row.v).r || [] : []).filter((x) => now - x[0] < H3).slice(-79);
    r.push([now, k]);
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind("rep:" + no, now, JSON.stringify({ r })).run();
    return J({ ok: true });
  }
  const no = String(url.searchParams.get("no") || "").replace(/[^\w가-힣-]/g, "").slice(0, 20);
  if (!no) return J({ ok: false, error: "no" }, 400);
  const row = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("rep:" + no).first();
  const r = (row ? JSON.parse(row.v).r || [] : []).filter((x) => now - x[0] < 3600e3);
  const n = { full: 0, skip: 0, late: 0, ok: 0 };
  r.forEach((x) => { n[x[1]] = (n[x[1]] || 0) + 1; });
  return J({ ok: true, n, last: r.length ? Math.round((now - r[r.length - 1][0]) / 60e3) : null }, 200, "public, max-age=30");
}
// ---- v215: 🔔 버스 도착 알림(웹 푸시) — 알림 키(VAPID)는 서버가 처음 한 번 스스로 만들어 KV에만 보관해요(형이 만들거나 붙여넣을 것 없음)
//   GET /push/key → {ok, key}   POST /push/sub {ep, at, title, body} (최대 3시간 뒤까지 · 기기당 5개)   GET /push/msg?h= (알림 내용 꺼내기)
//   푸시에는 내용을 안 싣고(암호화 불필요) 「깨우기」만 보내요 → 휴대폰의 sw.js가 /push/msg로 내용을 받아 띄워요
async function vapid(env) {
  let v = await env.BUS.get("vapid:v1", "json");
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
    v = { priv: await crypto.subtle.exportKey("jwk", kp.privateKey), pub: b64uEnc(pub) };
    await env.BUS.put("vapid:v1", JSON.stringify(v));
  }
  return v;
}
async function vapidAuth(env, ep) {
  const v = await vapid(env), aud = new URL(ep).origin;
  const h = b64uEnc(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" }))), p = b64uEnc(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "https://durumap.com" })));
  const key = await crypto.subtle.importKey("jwk", v.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(h + "." + p)));
  return `vapid t=${h}.${p}.${b64uEnc(sig)}, k=${v.pub}`;
}
const PUSH_OK = /^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9.-]*\.push\.apple\.com|[a-z0-9.-]*\.notify\.windows\.com|[a-z0-9.-]*\.push\.services\.mozilla\.com)\//;
async function pushApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (url.pathname === "/push/key") return J({ ok: true, key: (await vapid(env)).pub }, 200, "public, max-age=3600");
  if (url.pathname === "/push/msg") {
    const h = String(url.searchParams.get("h") || "").replace(/[^a-f0-9]/g, "").slice(0, 32);
    const k = "pushmsg:" + h, row = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(k).first();
    if (row) await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind(k).run();
    return J({ ok: true, m: row ? JSON.parse(row.v).m || [] : [] });
  }
  if (url.pathname === "/push/sub" && req.method === "POST") {
    const b = await readBody(req), ep = String(b.ep || ""), at = +b.at || 0, now = Date.now();
    if (!PUSH_OK.test(ep) || ep.length > 800) return J({ ok: false, error: "ep" }, 400);
    if (!(at > now - 60e3 && at < now + 3 * 3600e3)) return J({ ok: false, error: "at" }, 400);
    const h = (await sha(ep)).slice(0, 32), title = String(b.title || "두루맵").slice(0, 60), body = String(b.body || "").slice(0, 160);
    const row = await d.prepare(`SELECT v FROM rtcache WHERE k='pushq'`).first();
    let q = row ? JSON.parse(row.v).q || [] : [];
    q = q.filter((x) => x.at > now - 600e3);
    if (b.cancel) q = q.filter((x) => !(x.h === h && x.id === String(b.id || "")));
    else {
      if (q.filter((x) => x.h === h).length >= 5) return J({ ok: false, error: "many" }, 429);
      if (q.length >= 400) return J({ ok: false, error: "full" }, 503);
      q.push({ h, ep, at, title, body, id: String(b.id || "").slice(0, 40) });
    }
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('pushq', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(now, JSON.stringify({ q })).run();
    return J({ ok: true, h });
  }
  return J({ ok: false, error: "path" }, 404);
}
async function pushTick(env) {
  const d = await db(env);
  if (!d) return;
  const row = await d.prepare(`SELECT v FROM rtcache WHERE k='pushq'`).first();
  if (!row) return;
  const now = Date.now();
  let q = JSON.parse(row.v).q || [];
  const due = q.filter((x) => x.at <= now + 60e3).slice(0, 8);
  if (!due.length) return;
  for (const x of due) {
    try {
      const k = "pushmsg:" + x.h, old = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(k).first();
      const m = (old ? JSON.parse(old.v).m || [] : []).slice(-4);
      m.push({ t: x.title, b: x.body, id: x.id });
      await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, now, JSON.stringify({ m })).run();
      await fetch(x.ep, { method: "POST", headers: { TTL: "900", Urgency: "high", "Content-Length": "0", Authorization: await vapidAuth(env, x.ep) } });
    } catch (e) { /* 한 건 실패해도 다음 건 */ }
  }
  const sent = new Set(due);
  q = q.filter((x) => !sent.has(x));
  await d.prepare(`UPDATE rtcache SET at=?1, v=?2 WHERE k='pushq'`).bind(now, JSON.stringify({ q })).run();
}
// ---- v217: 🔎 근처 정류장을 지나는 버스 노선 모으기(TAGO) — 「송도에서 어떤 노선을 더 기록할까」 고르기용
//   GET /tnear?lat=37.3815&lon=126.6680&r=800 → {ok, stops:n, routes:[{no, type, a, b, n(지나는 정류장 수)}]} · 7일 저장
async function tnearApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const lat = +url.searchParams.get("lat"), lon = +url.searchParams.get("lon"), r = Math.min(1500, Math.max(200, +url.searchParams.get("r") || 800));
  if (!(lat > 33 && lat < 39 && lon > 124 && lon < 132)) return J({ ok: false, error: "ll" }, 400);
  const v = await rtCached(d, `tnear:${lat.toFixed(4)},${lon.toFixed(4)},${r}`, 7 * 86400e3, async () => {
    const st = (await tago(env, "BusSttnInfoInqireService/getCrdntPrxmtSttnList", { gpsLati: String(lat), gpsLong: String(lon) }))
      .map((x) => ({ id: String(x.nodeid || ""), nm: String(x.nodenm || ""), c: String(x.citycode || "23"), dd: Math.hypot((+x.gpslati - lat) * 111000, (+x.gpslong - lon) * 88000) }))
      .filter((x) => x.id && x.dd <= r).sort((a, b) => a.dd - b.dd).slice(0, 14);
    const R = new Map();
    for (const s of st) {
      const rs = await tago(env, "BusSttnInfoInqireService/getSttnThrghRouteList", { cityCode: s.c, nodeid: s.id });
      rs.forEach((x) => { const no = String(x.routeno || ""); if (!no) return; const o = R.get(no) || { no, type: String(x.routetp || ""), a: String(x.startnodenm || ""), b: String(x.endnodenm || ""), n: 0, st: [] }; o.n++; if (o.st.length < 3) o.st.push(s.nm); R.set(no, o); });
    }
    return { stops: st.length, routes: [...R.values()].sort((a, b) => b.n - a.n) };
  });
  if (v.err && !v.routes) return J({ ok: false, error: "tago", why: v.err }, 502);
  return J({ ok: true, stops: v.stops, routes: v.routes }, 200, "public, max-age=3600");
}
// ---- v218: 기록 노선 → 노선 ID 목록(교통 탭에서 누르면 바로 노선도) ----
//   GET /rids → {ok, r:{이름:{rid, src:'seoul'|'gg'|'tago', city, no}}}
async function ridsApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const r = {};
  await Promise.all(sRoutesOf(env).map(async (R) => { const rid = await env.BUS.get(`rid:${R.name}`); if (rid) r[R.name] = { rid, src: "seoul", no: R.no }; }));
  // v441: 노선이 1,400개가 되면서 정류장 목록까지 통째로 읽으면 10MB쯤이라, 필요한 값(노선ID·도시)만 꺼내요
  await tautoLoad(env, d).catch(() => {});
  const rows = (await d.prepare(`SELECT k, json_extract(v,'$.rid') AS rid, json_extract(v,'$.city') AS city FROM rtcache WHERE ((k >= 'grt:' AND k < 'grt;') OR (k >= 'trt:' AND k < 'trt;')) AND json_valid(v)`).all()).results || [];
  const G = new Map(groutesOf(env).map((x) => [x.name, x])), T = new Map(troutesOf(env).map((x) => [x.name, x]));
  for (const x of rows) {
    const name = x.k.slice(4), v = x;
    if (!v.rid) continue;
    if (x.k.startsWith("grt:") && G.has(name)) r[name] = { rid: v.rid, src: "gg", no: G.get(name).no };
    if (x.k.startsWith("trt:") && T.has(name)) r[name] = { rid: v.rid, src: "tago", city: v.city || T.get(name).city, no: T.get(name).no };
  }
  // v468: tp = 실제 버스 종류(마을·일반·직행좌석 …) — 앱이 번호 모양으로 짐작하지 않게. TAGO에 없어 못 찾은 경기 노선은 경기버스 노선ID로라도 열리게(alt)
  const AL = new Set((await ggAltList(env, d).catch(() => [])).map((x) => x.name));   // s490: 경기도 자료로 기록하는 노선
  const tpR = (await d.prepare(`SELECT k, json_extract(v,'$.tp') AS tp, json_extract(v,'$.rid') AS rid FROM rtcache WHERE ((k >= 'tpl:' AND k < 'tpl;') OR (k >= 'alt:' AND k < 'alt;')) AND json_valid(v)`).all()).results || [];
  for (const x of tpR) { const n = x.k.slice(4); if (x.k.startsWith("alt:") && x.rid && !r[n] && T.has(n)) r[n] = { rid: x.rid, src: "gg", no: T.get(n).no, tp: x.tp || "", alt: 1, rec: AL.has(n) ? 1 : 0 }; }
  for (const x of tpR) { const n = x.k.slice(4); if (x.tp && r[n] && !r[n].tp) r[n].tp = x.tp; }
  // p = 기록 대상인데 아직 노선을 못 찾은 것(새로 넣은 직후이거나, TAGO에 없는 번호) — 앱 목록에 「확인 중」으로
  const p = [...G.values()].map((x) => [x.name, x.no, "gg"]).concat([...T.values()].map((x) => [x.name, x.no, "tago"])).filter((x) => !r[x[0]]);
  return J({ ok: true, r, p }, 200, "public, max-age=120");
}
// ---- v224: 🚏 정류장 단위 기록 — 정류장 하나를 부르면 그 정류장에 서는 모든 노선의 도착 정보가 한 번에 와요(노선별 기록보다 훨씬 싸요)
//   지점(이름:위도:경도)마다 150m 안 정류장(양방향) 최대 2곳 → 2분마다 도착정보를 glog에 route="@정류장번호"로 저장
//   v = [[노선번호, 노선ID, 남은초1, 몇번째전1, 차번호끝4자리1, 남은초2, 몇번째전2, 차번호2, 혼잡1, 만차1], ...]
//   v225: 형식 「이름:위도:경도:간격분:정류장수」 (간격 2 또는 4, 정류장수 기본 2=양방향). 4분 지점은 짝·홀 차례로 반씩 나눠 돌아요
//   Cloudflare 변수 STOPS로 바꿀 수 있어요. STOP_MAX(기본 60, v240) = 전체 정류장 수 상한
//   v226: 정류장 번호로 바로 지정도 돼요 → 「@정류장번호:간격분:이름」 (형이 고른 신촌 정류장)
//   v227: 앞에 g를 붙인 번호(@g22022)는 경기도 정류장 번호 → 경기 버스 도착 API로(서울 API엔 경기 광역버스 실시간이 빠질 때가 있어서 둘 다 기록)
const STOPS_DEF = "@13145:2:연세로.명물거리,@13013:2:연세대앞(중),@g22022:2:연세대앞(중),@13012:2:연세대앞(중),@13114:2:연세대학교앞,@g22058:2:연세대학교앞,@14062:4:신촌오거리.현대백화점(중),@g23034:4:신촌오거리.현대백화점(중),@13021:4:신촌오거리.현대백화점(중),@g22013:4:신촌오거리.현대백화점(중),@13149:4:연희교차로,@13148:4:연희교차로.연희브라운스톤,@13153:4:한성화교중고교.서대문소방서,@13154:4:서대문자연사박물관입구,@14015:4:홍대입구역(중),@g23032:4:홍대입구역(중),@14016:4:홍대입구역(중),@g23031:4:홍대입구역(중),@02004:4:서울역버스환승센터(4번승강장),@02005:2:서울역버스환승센터(5번승강장)(중),@02006:2:서울역버스환승센터(6번승강장)(중),@02007:4:서울역버스환승센터.강우규의거터(7번승강장),@22028:2:사당역(중),@g22028:2:사당역(중),@g22162:2:KCC사옥,@g31002:2:매헌시민의숲.양재꽃시장,@g22296:2:매헌시민의숲.양재꽃시장,@g31008:2:양재역.서초문화예술회관(중),@g22004:2:양재역.서초문화예술회관(중),@g32008:2:논현역(중),@g22014:2:논현역(중),@02002:4:국가인권위.안중근활동터,@02100:4:서울시청,@g24050:2:잠실광역환승센터(지하)";   // v231: 13834(연희브라운스톤)는 서대문03·04만 서서 노선 기록과 겹쳐 뺌 · v228: 연희교차로 · v230: 홍대입구역(중) 양방향(공항철도·경의중앙 환승, 서부권 광역버스 다수) · v229: 한성화교중고교.서대문소방서·서대문자연사박물관입구(기숙사 학생 주말 외출) —(연희동 — 지하철 사각지대라 버스 의존도가 높고, 서문 쪽 학생이 많이 이용)
const stopPtsOf = (env) => String((env && env.STOPS) || STOPS_DEF).split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
  if (x[0] === "@") { const [a, iv, ...n] = x.slice(1).split(":"); return /^(g?\d{5}|t\d{2,5}-\d{3,6})$/.test(a) ? { ars: a, n: n.join(":") || a, iv: +iv >= 4 ? 4 : 2 } : null; }   // v241: @t도시코드-정류장번호 = TAGO(인천·지방) 정류장
  const [n, la, lo, iv, k] = x.split(":"); return n && +la && +lo ? { n, la: +la, lo: +lo, iv: +iv >= 4 ? 4 : 2, k: Math.min(4, Math.max(1, +k || 2)) } : null;
}).filter(Boolean);
async function stopList(env, d) {
  const rows = (await d.prepare(`SELECT k, at, v FROM rtcache WHERE (k>='spt:' AND k<'spt;') OR (k>='gsid:' AND k<'gsid;') OR (k>='tsid:' AND k<'tsid;')`).all()).results || [];
  const C = new Map(rows.map((r) => [r.k, r])), out = [], seen = new Set();
  for (const P of stopPtsOf(env)) {
    if (P.ars && P.ars[0] === "g") {   // v227: 경기 정류장 번호(모바일번호) → 경기 API 정류소ID (30일 저장)
      if (seen.has(P.ars)) continue; seen.add(P.ars);
      const mob = P.ars.slice(1), c = C.get("gsid:" + mob);
      let sid = null;
      if (c && Date.now() - c.at < 30 * 86400e3) { try { sid = JSON.parse(c.v).sid; } catch (e) {} }
      else {
        try {
          const list = rowsOf(await gg(env, "busstationservice/v2/getBusStationListv2", { keyword: mob }), "stationId") || [];
          const nn = (v) => String(v || "").replace(/[\s.·()중]/g, ""), key = nn(P.n).slice(0, 2);   // v247: 번호가 같은 다른 지역 정류장을 잘못 고르지 않게 이름 앞 두 글자도 맞춰 봐요
          const hit = list.find((x) => String(x.mobileNo || "").replace(/\D/g, "") === mob && (!key || nn(x.stationName).includes(key)));
          sid = hit ? String(hit.stationId) : "";
          await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind("gsid:" + mob, Date.now(), JSON.stringify({ sid, nm: hit ? String(hit.stationName || "") : "" })).run();
        } catch (e) { sid = null; }
      }
      if (sid && !seen.has("gs:" + sid)) { seen.add("gs:" + sid); out.push({ ars: P.ars, nm: P.n, pt: P.n, iv: P.iv, src: "gg", sid }); }   // v254: 서울·경기 번호 두 개가 같은 경기 정류장이면 한 번만 불러요
      continue;
    }
    if (P.ars && P.ars[0] === "t") {   // v241: TAGO 정류장 번호(nodeno) → 정류장 ID(nodeid) (30일 저장)
      if (seen.has(P.ars)) continue; seen.add(P.ars);
      const [city, no] = P.ars.slice(1).split("-"), c = C.get("tsid:" + city + "-" + no);
      let sid = null;
      if (c && Date.now() - c.at < 30 * 86400e3) { try { sid = JSON.parse(c.v).sid; } catch (e) {} }
      else {
        try {
          const list = await tago(env, "BusSttnInfoInqireService/getSttnNoList", { cityCode: city, nodeNo: no, numOfRows: "20" });
          const hit = list.find((x) => String(x.nodeno || "").replace(/\D/g, "") === no) || null;
          sid = hit ? String(hit.nodeid) : "";
          await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind("tsid:" + city + "-" + no, Date.now(), JSON.stringify({ sid, nm: hit ? String(hit.nodenm || "") : "" })).run();
        } catch (e) { sid = null; }
      }
      if (sid) out.push({ ars: P.ars, nm: P.n, pt: P.n, iv: P.iv, src: "tg", sid, city });
      continue;
    }
    if (P.ars) { if (!seen.has(P.ars)) { seen.add(P.ars); out.push({ ars: P.ars, nm: P.n, pt: P.n, iv: P.iv }); } continue; }
    let v = null; const c = C.get("spt:" + P.n);
    if (c && Date.now() - c.at < 7 * 86400e3) { try { v = JSON.parse(c.v); } catch (e) {} }
    if (!v) {
      const list = await call(env, "stationinfo/getStationByPos", { tmX: String(P.lo), tmY: String(P.la), radius: "150" });
      const st = list.map((x) => ({ ars: String(x.arsId || ""), nm: String(x.stationNm || ""), dd: +x.dist || 0, y: +(+x.gpsY).toFixed(6), x: +(+x.gpsX).toFixed(6) })).filter((x) => /^\d{5}$/.test(x.ars)).sort((a, b) => a.dd - b.dd).slice(0, 4);
      v = { st };
      await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind("spt:" + P.n, Date.now(), JSON.stringify(v)).run();
    }
    for (const x of (v.st || []).slice(0, P.k)) if (!seen.has(x.ars)) { seen.add(x.ars); out.push({ ...x, pt: P.n, iv: P.iv }); }
  }
  return out.slice(0, Math.max(1, Math.min(100, +env.STOP_MAX || 60)));   // v240: Workers 유료 — 정류장 단위 기록 기본 60곳(최대 100)
}
// v258: 정류장별 노선 지역(서울·경기·인천) 집계 — 도착 API 응답에서 그대로 뽑아요(추가 호출 없음). 1시간에 한 번 합쳐 저장, 14일 안 보이면 빼요
const RG_OF = (src, x, city) => {
  if (src === "tg") return String(city) === "23" ? "인천" : "지방";
  if (src === "gg") { const id = String(x.routeId || ""); return /^1(65|61)/.test(id) ? "인천" : /^1/.test(id) ? "서울" : "경기"; }
  const t = String(x.routeType || ""); return t === "7" ? "인천" : t === "8" ? "경기" : "서울";
};
async function stopMetaSave(d, ars, list) {
  if (!list.length) return;
  const k = "smeta:" + ars, c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(k).first();
  let m = {}; try { m = c ? JSON.parse(c.v) : {}; } catch (e) {}
  const now = Date.now();
  for (const [nm, rg] of list) if (nm) m[nm] = [rg, now];
  for (const nm of Object.keys(m)) if (now - (+m[nm][1] || 0) > 14 * 86400e3) delete m[nm];
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, now, JSON.stringify(m)).run();
}
async function collectStops(env) {
  const now = kstNow(), h = now.getUTCHours();
  if (h >= 1 && h < 5) return { skipped: true };
  const d = await db(env);
  if (!d || !env.BUS_KEY) return { skipped: "no_db" };
  const day = kstDay(now), tmin = h * 60 + now.getUTCMinutes(), errors = [];
  let L = [];
  try { L = await stopList(env, d); } catch (e) { return { err: String(e.message || e).slice(0, 120) }; }
  const slot = Math.floor(tmin / 2);
  L = L.filter((S) => S.iv !== 4 || (slot + (+String(S.ars).replace(/\D/g, "") % 2)) % 2 === 0);   // 4분 지점: 정류장 번호 짝·홀로 차례를 나눠요
  const meta = tmin % 60 < 4;   // v258: 노선 지역 집계는 1시간에 한 번만
  await Promise.all(L.map(async (S) => {
    try {
      if (S.src === "tg") {   // v241: TAGO 도착 API(인천·지방) — 노선마다 가장 가까운 차 1대만 와요. 형식은 서울·경기와 같게 [번호, 노선ID, 남은초1, 몇번째전1, 차번호1, -1, -1, "", 혼잡 0, 좌석 -1]
        const list = await tago(env, "ArvlInfoInqireService/getSttnAcctoArvlPrearngeInfoList", { cityCode: S.city, nodeId: S.sid, numOfRows: "80" });
        const lowT = (v) => /저상/.test(String(v || "")) ? 1 : v ? 0 : -1;   // v356: 저상버스 여부(vehicletp: 저상버스/일반차량) — 11번째 값
        const rows = list.map((x) => [String(x.routeno || ""), String(x.routeid || ""), +x.arrtime || -1, x.arrprevstationcnt != null ? +x.arrprevstationcnt : -1, "", -1, -1, "", 0, -1, lowT(x.vehicletp), -1, 0, -1]).filter((r) => r[0]);
        if (rows.length) await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4)`).bind(day, "@" + S.ars, tmin, JSON.stringify(rows)).run();
        if (meta) await stopMetaSave(d, S.ars, list.map((x) => [String(x.routeno || ""), RG_OF("tg", x, S.city)])).catch(() => {});
        return;
      }
      if (S.src === "gg") {   // v227: 경기 도착 API — [노선번호, 노선ID, 남은초1, 몇번째전1, 차번호1, 남은초2, 몇번째전2, 차번호2, 혼잡1, 남은좌석1(-1 모름)]
        const list = rowsOf(await gg(env, "busarrivalservice/v2/getBusArrivalListv2", { stationId: S.sid }), "routeId") || [];
        const num = (v) => { const n = +v; return v === "" || v == null || isNaN(n) ? -1 : n; };
        const rows = list.map((x) => {
          const a = [1, 2].map((i) => { const ps = num(x["predictTimeSec" + i]), pm = num(x["predictTime" + i]); return [ps >= 0 ? ps : pm >= 0 ? pm * 60 : -1, num(x["locationNo" + i]), String(x["plateNo" + i] || "").slice(-4)]; });
          const lw = (v) => String(v) === "1" ? 1 : v === "" || v == null ? -1 : 0;
          return [String(x.routeName || ""), String(x.routeId || ""), ...a[0], ...a[1], num(x.crowded1) > 0 ? num(x.crowded1) : 0, num(x.remainSeatCnt1), lw(x.lowPlate1), lw(x.lowPlate2), num(x.crowded2) > 0 ? num(x.crowded2) : 0, num(x.remainSeatCnt2)];   // v356: 11~14번째 = 저상1·저상2·혼잡2·남은좌석2
        }).filter((r) => r[0]);
        if (rows.length) await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4)`).bind(day, "@" + S.ars, tmin, JSON.stringify(rows)).run();
        if (meta) await stopMetaSave(d, S.ars, list.map((x) => [String(x.routeName || ""), RG_OF("gg", x)])).catch(() => {});
        return;
      }
      const list = await call(env, "stationinfo/getStationByUid", { arsId: S.ars });
      const rows = list.map((x) => {
        const a = [1, 2].map((i) => { const msg = String(x["arrmsg" + i] || ""), mm = /(\d+)분\s*(\d+)?초?/.exec(msg), n = /\[(\d+)번째 전\]/.exec(msg);
          const sec = +x["traTime" + i] || +x["exps" + i] || (mm ? +mm[1] * 60 + (+mm[2] || 0) : (/곧 도착/.test(msg) ? 0 : -1));
          return [sec, n ? +n[1] : (/곧 도착/.test(msg) ? 0 : -1), (String(x["plainNo" + i] || "").replace(/\D/g, "") || String(x["vehId" + i] || "").replace(/\D/g, "")).slice(-4)]; });   // v375: 번호판이 비어 오면 차량ID 끝 4자리로 (정류장 통계가 0이던 원인)
        const div = x.rerdie_Div1 || x.rerdDiv1;
        const div2 = x.rerdie_Div2 || x.rerdDiv2, lw = (v) => String(v) === "1" ? 1 : v === "" || v == null ? -1 : 0;
        return [String(x.rtNm || x.busRouteAbrv || ""), String(x.busRouteId || ""), ...a[0], ...a[1], div === "4" ? (CG4[String(x.reride_Num1)] || 0) : 0, x.isFullFlag1 === "1" ? 1 : 0, lw(x.busType1), lw(x.busType2), div2 === "4" ? (CG4[String(x.reride_Num2)] || 0) : 0, x.isFullFlag2 === "1" ? 1 : 0, x.isLast1 === "1" ? 1 : 0, [numOr(x.exps1), numOr(x.kals1), numOr(x.neus1)].map((y) => (y == null ? null : Math.round(y))), String(x.deTourAt || "") === "11" ? 1 : 0];   // v385: 17번째 = 노선 우회 여부(deTourAt 11=우회)   // v367: 15번째 = 막차1 · 16번째 = 공식 예측 3종(지수평활·칼만·신경망 초) · v356: 11~14번째 = 저상1·저상2(busType 1=저상)·혼잡2·만차2
      }).filter((r) => r[0]);
      if (rows.length) await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4)`).bind(day, "@" + S.ars, tmin, JSON.stringify(rows)).run();
      if (meta) await stopMetaSave(d, S.ars, list.map((x) => [String(x.rtNm || x.busRouteAbrv || ""), RG_OF("seoul", x)])).catch(() => {});
    } catch (e) { errors.push(`${S.ars}: ${String(e.message || e).slice(0, 100)}`); }
  }));
  if (errors.length) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('serr', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify({ errors })).run().catch(() => {});
  return { n: L.length, errors };
}
// ---- v339: 🔗 경복궁 셔틀 경로(동문 → 경복궁역 1번 출구, 약 2.9km)와 겹치는 두루맵 기록 노선 찾기(읽기 전용)
//   GET /shovl?m=50 → 서울 기록 노선마다 셔틀 경로 50m 안에 연달아 서는 정류장 구간(어디서 어디까지 · 몇 km · 같은 방향/반대 방향)
const GB_CORR = [[37.56622,126.94592],[37.56625,126.94594],[37.56633,126.94596],[37.56637,126.94597],[37.56641,126.94599],[37.56645,126.94603],[37.56648,126.94606],[37.5665,126.94609],[37.56654,126.94616],[37.56659,126.94623],[37.56663,126.94648],[37.56664,126.94654],[37.56665,126.94658],[37.56662,126.94657],[37.56659,126.94657],[37.56657,126.94658],[37.56655,126.94659],[37.56651,126.94662],[37.56646,126.94668],[37.56644,126.94671],[37.56642,126.94674],[37.56641,126.94678],[37.56641,126.94682],[37.56641,126.94686],[37.56642,126.94689],[37.56644,126.94692],[37.5665,126.94697],[37.567,126.94731],[37.56708,126.94737],[37.56714,126.94742],[37.56759,126.94773],[37.5681,126.94802],[37.56835,126.94822],[37.56861,126.94851],[37.56884,126.94891],[37.56983,126.95143],[37.57068,126.95377],[37.57103,126.95481],[37.57112,126.9552],[37.57115,126.95549],[37.57118,126.95579],[37.57117,126.95618],[37.57118,126.95654],[37.57117,126.95738],[37.5712,126.95788],[37.57129,126.95845],[37.57139,126.95883],[37.57148,126.95906],[37.57159,126.95932],[37.57175,126.95963],[37.57201,126.96002],[37.57218,126.96028],[37.5723,126.9605],[37.57236,126.96062],[37.5724,126.96079],[37.57244,126.961],[37.57245,126.96112],[37.57246,126.96126],[37.57244,126.96174],[37.57242,126.96279],[37.5724,126.96339],[37.57241,126.9637],[37.57242,126.96379],[37.57244,126.96388],[37.57246,126.96392],[37.57248,126.96399],[37.57294,126.96461],[37.57348,126.96515],[37.57367,126.96536],[37.5738,126.96553],[37.57388,126.96566],[37.57396,126.9658],[37.57408,126.96618],[37.57422,126.96672],[37.57431,126.96701],[37.57449,126.96739],[37.57457,126.96753],[37.5755,126.9688],[37.57553,126.96884],[37.57555,126.96887],[37.57558,126.9689],[37.57581,126.96927],[37.57586,126.96936],[37.57587,126.96937],[37.57593,126.96955],[37.57596,126.96976],[37.57598,126.97004],[37.57597,126.97035],[37.57597,126.9704],[37.57597,126.97068],[37.57596,126.97114],[37.57595,126.97142],[37.57594,126.97176],[37.5759,126.97223],[37.5759,126.9723],[37.57591,126.97233],[37.57593,126.97235],[37.57595,126.97235],[37.57599,126.97235],[37.57601,126.97234],[37.57602,126.97232],[37.57605,126.97225],[37.57609,126.97193],[37.57611,126.97149],[37.57613,126.97092]];   // [위도, 경도] — shuttle.json 경복궁 셔틀 선 모양에서 동문~경복궁역 부분
async function shOvlApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const M = Math.max(20, Math.min(120, +url.searchParams.get("m") || 50)) / 1000;
  const km = (a, b) => Math.hypot((a[0] - b[0]) * 111, (a[1] - b[1]) * 88);
  const cum = [0]; for (let i = 1; i < GB_CORR.length; i++) cum.push(cum[i - 1] + km(GB_CORR[i - 1], GB_CORR[i]));
  const near = (p) => { let best = [9, 0]; for (let i = 0; i < GB_CORR.length - 1; i++) { const a = GB_CORR[i], b = GB_CORR[i + 1], ax = a[1] * 88, ay = a[0] * 111, bx = b[1] * 88, by = b[0] * 111, px = p[1] * 88, py = p[0] * 111, dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1e-9, t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2)), qx = ax + t * dx, qy = ay + t * dy, dd = Math.hypot(px - qx, py - qy); if (dd < best[0]) best = [dd, cum[i] + t * (cum[i + 1] - cum[i])]; } return best; };
  const out = [], err = [];
  for (const R of sRoutesOf(env)) {
    const name = R[0];
    try {
      const rid = await routeId(env, name);
      const st = await rtCached(d, "lst:" + rid, 86400e3, async () => {
        const list = await call(env, "busRouteInfo/getStaionByRoute", { busRouteId: rid });
        return { no: list[0] ? String(list[0].busRouteNm || "") : "", type: list[0] ? RT_TYPE[list[0].routeType] || "" : "", stops: list.map((x) => ({ n: String(x.stationNm || ""), ars: String(x.arsId || ""), seq: +x.seq, x: +(+x.gpsX).toFixed(6), y: +(+x.gpsY).toFixed(6), dir: x.direction || "", b: hhmm(x.beginTm), l: hhmm(x.lastTm), tr: x.transYn === "Y" })).sort((a, b) => a.seq - b.seq) };
      });
      const S = st.stops || [];
      let run = [];
      const flush = () => { if (run.length >= 2) { const a = run[0], b = run[run.length - 1], len = Math.abs(b.pos - a.pos); if (len >= 0.2) out.push({ 노선: name, 방향: b.pos > a.pos ? "셔틀과 같은 방향(동문→경복궁역)" : "반대 방향(경복궁역→동문)", 구간: `${a.n} → ${b.n}`, 정류장수: run.length, 겹친km: +len.toFixed(2), 셔틀경로위치km: [+Math.min(a.pos, b.pos).toFixed(2), +Math.max(a.pos, b.pos).toFixed(2)], 정류장: run.map((z) => `${z.n}(${z.ars})`) }); } run = []; };
      for (const s of S) { const [dd, pos] = near([s.y, s.x]); if (dd <= M) run.push({ n: s.n, ars: s.ars, pos }); else flush(); }
      flush();
    } catch (e) { err.push(`${name}: ${String(e.message || e).slice(0, 80)}`); }
  }
  out.sort((a, b) => b.겹친km - a.겹친km);
  return J({ ok: true, 셔틀경로km: +cum[cum.length - 1].toFixed(2), 기준m: M * 1000, 겹침: out, 못읽은노선: err }, 200);
}
// ---- v334: 🔎 국토부 「버스노선별 경유정류장」 점검(읽기 전용) — 통합 길찾기 1단계: 지역 전체를 한 번에 받을 수 있는지, 한 페이지 최대 몇 줄인지, 응답 항목 이름 확인
//   GET /rsprobe?ctpv=29&sgg=29140&rte=&ymd=20261220&rows=1000&page=1  (모두 선택) → 총 개수·결과 코드·항목 이름·앞 3줄. 키는 응답에 안 나와요. 하루 40회까지(개발계정 일일 1,000회 보호)
// v472: GET /newapi → 새로 신청한 공공데이터 API 5개를 한 번씩 불러 승인 여부·개수·항목 이름·앞 2줄을 보여줘요. 결과는 3분 저장, 하루 30번까지. 키는 응답에 안 나와요
async function newApiProbe(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  if (!env.BUS_KEY) return J({ ok: false, error: "no_key" }, 200);
  const c0 = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind("newapi").first().catch(() => null);
  if (c0 && Date.now() - c0.at < 3 * 60e3) { try { return J({ ...JSON.parse(c0.v), 저장본: true }, 200, "no-store"); } catch (e) {} }
  const ck = "newapi:" + kstDay(kstNow()), cr = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first().catch(() => null);
  let used = 0; try { used = +(JSON.parse((cr && cr.v) || "{}").n || 0); } catch (e) {}
  if (used >= 30) return J({ ok: false, error: "오늘 점검 30회를 다 썼어요(내일 다시)" }, 200);
  const put = (k, v) => d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), JSON.stringify(v)).run().catch(() => {});
  await put(ck, { n: used + 1 });
  const day = (n) => kstDay(new Date(kstNow().getTime() + n * 86400e3)).replace(/\D/g, ""), K = encodeURIComponent(env.BUS_KEY);
  const scrub = (v) => { let t = String(v == null ? "" : v); for (const k of [env.BUS_KEY, K]) if (k) t = t.split(k).join("***"); return t; };
  const find = (o) => { const S = [o]; while (S.length) { const x = S.shift(); if (Array.isArray(x) && x.length && x[0] && typeof x[0] === "object" && !Array.isArray(x[0])) return x; if (x && typeof x === "object") Object.values(x).forEach((y) => S.push(y)); } return []; };
  const deep = (o, k) => { const S = [o]; while (S.length) { const x = S.shift(); if (x && typeof x === "object") { const kk = Object.keys(x).find((z) => z.toLowerCase() === k); if (kk && typeof x[kk] !== "object") return x[kk]; Object.values(x).forEach((y) => S.push(y)); } } return null; };
  const KM = "B554035/", pg = "pageNo=1&numOfRows=3&dataType=JSON", ymd = String(url.searchParams.get("ymd") || "20260601").replace(/\D/g, "").slice(0, 8);
  const L = [
    ["버스정류장", ["getBusStop", "getBusStopInformation", "getBusStopInfo", "getBusStopList"].map((x) => `1613000/BusStop/${x}?${pg}&opr_ymd=${ymd}&ctpv_cd=29&sgg_cd=29140`)],
    ["여객선 스케줄(오늘)", [`${KM}oprt-schd-info-v2/get-oprt-schd-info-v2?${pg}&rlvtYmd=${day(0)}`]],
    ["여객선 스케줄(내일)", [`${KM}oprt-schd-info-v2/get-oprt-schd-info-v2?${pg}&rlvtYmd=${day(1)}`]],
    ["여객선 운항노선", [`${KM}oprt-line-info-v2/get-oprt-line-info-v2?${pg}`]],
    ["여객선 운항상태", [`${KM}ferry-route-info-v4/get-ferry-route-info-v4?${pg}&rlvtYmd=${day(0)}`, `${KM}ferry-route-info-v4/get-ferry-route-info-v4?${pg}`]],
    ["코레일 운행정보(어제)", [`B551457/run/v2/travelerTrainRunInfo2?pageNo=1&numOfRows=3&returnType=JSON&${encodeURIComponent("cond[run_ymd::EQ]")}=${day(-1)}`]],
    ["코레일 운행계획(오늘)", [`B551457/run/v2/travelerTrainRunPlan2?pageNo=1&numOfRows=3&returnType=JSON&${encodeURIComponent("cond[run_ymd::EQ]")}=${day(0)}`]],
  ];
  const out = {};
  await Promise.all(L.map(async ([nm, U]) => {
    let last = null;
    for (const u of U) {
      const op = u.split("?")[0];
      try {
        const r = await fetch(`https://apis.data.go.kr/${u}&serviceKey=${K}`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15000) }), t = await r.text();
        let j = null; try { j = JSON.parse(t); } catch (e) {}
        const it = j ? find(j) : [], n = j ? deep(j, "totalcount") : null;
        if (it.length) { last = { 결과: "✅ 됨", 기능: op, 총개수: n, 항목: Object.keys(it[0]), 앞2줄: JSON.parse(scrub(JSON.stringify(it.slice(0, 2)))) }; break; }
        const why = scrub(t).replace(/\s+/g, " ").slice(0, 220), F = /not.?registered|access.?denied|forbidden|unauthorized|PERMISSION/i.test(t) || r.status === 401 || r.status === 403;
        if (!last || F || n != null) last = { 결과: F ? "⏳ 승인 전이거나 키가 아직 안 퍼졌어요" : n != null ? "⚪ 불렀지만 0건" : "❌ 안 됨", 기능: op, http: r.status, 응답: why };
      } catch (e) { if (!last) last = { 결과: "❌ 연결 실패", 기능: op, 응답: scrub(e && e.message).slice(0, 120) }; }
    }
    out[nm] = last;
  }));
  const res = { ok: true, 때: kstNow().toISOString().slice(0, 16).replace("T", " "), 요약: Object.fromEntries(L.map(([n]) => [n, out[n].결과])), 자세히: Object.fromEntries(L.map(([n]) => [n, out[n]])) };
  await put("newapi", res);
  return J(res, 200, "no-store");
}
// v473: GET /newapi2 → ① 여객선 출항지·도착지 이름 ② 코레일 시각이 실제인지 계획인지(종착역 도착 − 계획 도착) ③ 도시별 정류소 번호가 채워진 비율. 하루 저장
async function newApi2(req, env, url) {
  const d = await db(env); if (!d) return NO_DB(); if (!env.BUS_KEY) return J({ ok: false, error: "no_key" }, 200);
  const day = (n) => kstDay(new Date(kstNow().getTime() + n * 86400e3)).replace(/\D/g, "");
  const v = await rtCached(d, "newapi2:" + day(0), 86400e3, async () => {
    const out = {}, safe = async (k, f) => { try { out[k] = await f(); } catch (e) { out[k] = "실패: " + String(e && e.message || e).split(env.BUS_KEY).join("***").slice(0, 80); } };
    await safe("여객선", async () => { const D = await komsaDay(env, d, day(0)); if (!D.L) throw new Error(D.err || "?"); const c = {}, w = {}; D.L.forEach((x) => { const k = x[2] + ">" + x[3]; c[k] = (c[k] || 0) + 1; if (x[7]) w[x[7]] = (w[x[7]] || 0) + 1; }); return { 편: D.L.length, 안뜸: w, 상태: [...new Set(D.L.map((x) => x[8]))], 구간: Object.entries(c).map(([k, n]) => k + " " + n).join(", ") }; });
    await safe("코레일", async () => { const y = day(-1), q = `returnType=JSON&${encodeURIComponent("cond[run_ymd::EQ]")}=${y}`, [R, P] = await Promise.all([dgAll(env, "B551457/run/v2/travelerTrainRunInfo2", q, 15), dgAll(env, "B551457/run/v2/travelerTrainRunPlan2", q, 3)]);
      const T = (s) => { const m = /(\d+)-(\d+)-(\d+) (\d+):(\d+)/.exec(s || ""); return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]) / 6e4 : null; }, last = {}; R.forEach((x) => { const o = last[x.trn_no]; if (!o || +x.trn_run_sn > +o.trn_run_sn) last[x.trn_no] = x; });
      const h = {}, ex = []; let n = 0; P.forEach((p) => { const a = last[p.trn_no], u = a && T(a.trn_arvl_dt), w = T(p.trn_plan_arvl_dt); if (u == null || w == null || a.stn_cd !== p.arvl_stn_cd) return; const g = Math.round(u - w); n++; const b = g < 0 ? "일찍" : g === 0 ? "0분" : g <= 2 ? "1~2" : g <= 5 ? "3~5" : g <= 10 ? "6~10" : g <= 20 ? "11~20" : "21+"; h[b] = (h[b] || 0) + 1; if (g > 10 && ex.length < 6) ex.push(`${+p.trn_no} ${p.dptre_stn_nm}>${p.arvl_stn_nm} +${g}`); });
      return { 날: y, 정차줄: R.length, 계획: P.length, 맞춘열차: n, 종착지연: h, 예: ex }; });
    await safe("정류소번호", async () => { const o = {}; await Promise.all([["서울 서대문", "11410"], ["부산진", "26230"], ["대구 중구", "27110"], ["대전 서구", "30170"], ["울산 남구", "31140"], ["수원", "41110"], ["수원 장안", "41111"], ["청주", "43110"], ["천안", "44130"], ["창원", "48120"], ["전주", "52110"], ["목포", "46110"], ["포항", "47110"], ["춘천", "51110"]].map(async ([n, g]) => { try { const L = await dgAll(env, "1613000/BusStop/getBusStop", `dataType=JSON&opr_ymd=20260601&ctpv_cd=${g.slice(0, 2)}&sgg_cd=${g}`, 4), a = L.filter((x) => /\d/.test(x.sttn_ars_no || "")); o[n] = `${a.length}/${L.length}` + (a[0] ? ` 예 ${a[0].sttn_id}=${a[0].sttn_ars_no} ${a[0].sttn_nm}` : ""); } catch (e) { o[n] = "실패"; } })); return o; });
    return { out };
  });
  return J(v.out ? { ok: true, ...v.out } : { ok: false, error: v.err }, 200, "no-store");
}
// v473: 🚆 전국 기차 통계 — 코레일 「열차운행정보」(어제까지, 약 3개월 보관)를 하루치씩 모아요. 어제부터 거꾸로 85일, 20분에 하루치(약 12회 호출)
//   v = [계획 출발, 계획 도착, 시발역, 종착역, [[역, 도착, 출발], ...]] (운행일 0시부터 분). 처음 3일이 모두 계획과 똑같으면(실제 시각이 아니면) 멈춰요
const TRN_BACK = 85, trnMin = (s, y) => { const m = /(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)/.exec(s || ""); return m ? Math.round((Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]) - Date.UTC(+y.slice(0, 4), +y.slice(4, 6) - 1, +y.slice(6, 8))) / 6e4) : null; };
const trnKey = (s) => clean(String(s || "").replace(/[()\s]|역$/g, ""), 12);   // 김천(구미) = 김천구미
async function trnStnPut(d, ymd, L) {   // L = [[no, v], ...]
  const M = new Map(); for (const [no, v] of L) for (const [s, a, p] of v[4]) { const k = trnKey(s); if (k) (M.get(k) || M.set(k, []).get(k)).push([+no, a, p, v[0], v[2], v[3]]); }
  const st = d.prepare(`INSERT OR REPLACE INTO trn_stn (stn, ymd, v) VALUES (?1, ?2, ?3)`), B = [...M].map(([k, x]) => st.bind(k, ymd, JSON.stringify(x)));
  for (let i = 0; i < B.length; i += 100) await d.batch(B.slice(i, i + 100));
}
// v475: GET /trnstn?s=대전 → 그 역에 선 열차마다 날짜별 실제 도착·출발(최근 60일). 시각표가 바뀐 열차는 지금 시각표인 날만
async function trnStnApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const raw = String(url.searchParams.get("s") || ""), K = [...new Set(/\(경기\)/.test(raw) ? [trnKey(raw)] : [trnKey(raw), trnNm(raw)])].filter(Boolean); if (!K.length) return J({ ok: false, error: "s" }, 400);
  const get = async (k) => (await d.prepare(`SELECT ymd, v FROM trn_stn WHERE stn=?1 ORDER BY ymd DESC LIMIT 60`).bind(k).all()).results || [];
  let R = [], nm = null; for (const k of K) { R = await get(k); if (R.length) { nm = k; break; } }
  if (!R.length && K[0] !== "광주") { const x = await d.prepare(`SELECT stn FROM trn_stn WHERE stn LIKE ?1 GROUP BY stn LIMIT 2`).bind(K[0] + "%").all(); if ((x.results || []).length === 1 && K[0].length >= 2) { nm = x.results[0].stn; R = await get(nm); } }
  const T = {}; R.forEach((x, i) => JSON.parse(x.v).forEach(([no, a, p, pd, f, t]) => { const o = T[no] || (T[no] = [f, t, pd, []]); if (o[0] !== f || o[1] !== t || (pd != null && o[2] != null && pd !== o[2])) return; o[3].push(i, a, p); }));
  return J({ ok: true, s: nm, days: R.map((x) => x.ymd), T }, 200, R.length ? "public, max-age=1800" : "no-store");
}
async function trnTick(env) {
  if (!env.BUS_KEY) return; const d = await db(env); if (!d) return;
  const now = kstNow(), dayN = (n) => kstDay(new Date(now.getTime() + n * 86400e3)).replace(/\D/g, "");
  const row = await d.prepare(`SELECT at, v FROM rtcache WHERE k='trnjob'`).first(); let s = {}; try { s = JSON.parse((row && row.v) || "{}"); } catch (e) {}
  if (s.stop || (row && Date.now() - row.at < 19 * 60e3)) return;
  const save = () => d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('trnjob', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify(s)).run();
  s.done = s.done || {}; s.bad = s.bad || {}; const oldest = dayN(-TRN_BACK); for (const o of [s.done, s.bad]) Object.keys(o).forEach((k) => { if (k < oldest) delete o[k]; });
  s.st = s.st || {}; Object.keys(s.st).forEach((k) => { if (k < oldest) delete s.st[k]; });
  const back = Object.keys(s.done).filter((k) => !s.st[k]).sort().reverse().slice(0, 6);   // v475: 이미 모은 날도 역별로 다시 묶기
  if (back.length) { await save(); try { for (const y of back) { const { results } = await d.prepare(`SELECT no, v FROM trn_day WHERE ymd=?1`).bind(y).all(); await trnStnPut(d, y, (results || []).map((x) => [x.no, JSON.parse(x.v)])); s.st[y] = 1; } } catch (e) { s.err = "역별 " + String(e && e.message || e).slice(0, 80); } await save(); }
  let ymd = null; for (let i = 1; i <= TRN_BACK; i++) { const y = dayN(-i); if (s.done[y] || (s.bad[y] || 0) >= (i <= 2 ? 40 : 3)) continue; if (i === 1 && now.getUTCHours() < 4) continue; ymd = y; break; }
  if (!ymd) return; await save();   // 먼저 시각을 남겨서 겹쳐 돌지 않게
  try {
    const q = `returnType=JSON&${encodeURIComponent("cond[run_ymd::EQ]")}=${ymd}`, [R, P] = await Promise.all([dgAll(env, "B551457/run/v2/travelerTrainRunInfo2", q, 20), dgAll(env, "B551457/run/v2/travelerTrainRunPlan2", q, 3)]);
    if (R.length < 1000) throw new Error("rows " + R.length);
    const T = new Map(), PL = new Map(P.map((p) => [String(+p.trn_no), p]));
    R.forEach((x) => { const no = String(+x.trn_no); (T.get(no) || T.set(no, []).get(no)).push(x); });
    const st = d.prepare(`INSERT OR REPLACE INTO trn_day (no, ymd, dl, v) VALUES (?1, ?2, ?3, ?4)`), B = [], SV = []; let n = 0, moved = 0;
    for (const [no, L] of T) {
      L.sort((p, q) => +p.trn_run_sn - +q.trn_run_sn); const p = PL.get(no), last = L[L.length - 1], pd = p ? trnMin(p.trn_plan_dptre_dt, ymd) : null, pa = p ? trnMin(p.trn_plan_arvl_dt, ymd) : null, aa = trnMin(last.trn_arvl_dt, ymd);
      const dl = p && pa != null && aa != null && last.stn_cd === p.arvl_stn_cd ? aa - pa : null; if (dl != null) { n++; if (dl) moved++; }
      const stops = L.filter((x) => x.trn_arvl_dt || x.trn_dptre_dt).map((x) => [String(x.stn_nm || ""), trnMin(x.trn_arvl_dt, ymd), trnMin(x.trn_dptre_dt, ymd)]);
      const v = [pd, pa, (p && p.dptre_stn_nm) || L[0].stn_nm, (p && p.arvl_stn_nm) || last.stn_nm, stops]; SV.push([no, v]); B.push(st.bind(no, ymd, dl, JSON.stringify(v)));
    }
    for (let i = 0; i < B.length; i += 100) await d.batch(B.slice(i, i + 100));
    await trnStnPut(d, ymd, SV);
    s.done[ymd] = [B.length, n, moved]; s.st[ymd] = 1; s.err = null;
    const V = Object.values(s.done); if (V.length >= 3 && V.every((x) => x[1] > 100 && x[2] / x[1] < 0.02)) s.stop = "시각이 계획과 똑같아서 멈췄어요";
  } catch (e) { s.bad[ymd] = (s.bad[ymd] || 0) + 1; s.err = ymd + " " + String(e && e.message || e).split(env.BUS_KEY).join("***").slice(0, 80); }
  await save();
}
// v474: GET /trnlate?q=1@부산,3@동대구 → 그 역에 평소 몇 시 몇 분에 닿는지 [날수, 중앙값, 90%값] (운행일 0시부터 분). 최근 60일 중 지금과 시각표가 같은 날만
async function trnLateApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const Q = String(url.searchParams.get("q") || "").split(",").slice(0, 12).map((x) => x.split("@")).map(([n, s]) => [String(n || "").replace(/\D/g, "").replace(/^0+/, "").slice(0, 5), trnNm(s)]).filter((x) => x[0] && x[1]), out = {};
  const nos = [...new Set(Q.map((x) => x[0]))], rows = {};
  if (nos.length) (await d.batch(nos.map((n) => d.prepare(`SELECT ymd, v FROM trn_day WHERE no=?1 ORDER BY ymd DESC LIMIT 60`).bind(n)))).forEach((r, i) => { rows[nos[i]] = ((r && r.results) || []).map((x) => JSON.parse(x.v)); });
  for (const [n, s] of Q) {
    const L = rows[n] || []; if (!L.length) continue; const now = L[0], A = [];
    L.forEach((v) => { if (v[0] !== now[0] || v[1] !== now[1]) return; const z = v[4].find((y) => trnNm(y[0]) === s); if (z && z[1] != null) A.push(z[1]); });
    if (A.length) { A.sort((a, b) => a - b); out[n + "@" + s] = [A.length, trnQ(A, .5), trnQ(A, .9)]; }
  }
  return J({ ok: true, L: out }, 200, "public, max-age=3600");
}
const trnNm = (s) => clean(String(s || "").replace(/\([^)]*\)|\s|역$/g, ""), 12);
const trnQ = (a, p) => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : null;
// GET /trnstat → 모은 날·전체 지연 분포·자주 늦는 열차 / ?no=1 → 그 열차의 역마다 평소 시각과 늦는 정도
async function shipDayApi(req, env, url) {   // v474: 오늘 배편의 상태 × 운항구분 × 사유 — 사유 칸 뜻을 확인하는 용도
  const d = await db(env); if (!d) return NO_DB();
  const D = await komsaDay(env, d, kstDay(kstNow()).replace(/\D/g, "")); if (!D.L) return J({ ok: false, error: D.err }, 200);
  const c = {}, ex = {}; D.L.forEach((x) => { const k = [x[8] || "-", x[10] || "-", x[11] || "사유 없음"].join(" / "); c[k] = (c[k] || 0) + 1; if (x[11] && (ex[k] || (ex[k] = [])).length < 2) ex[k].push(`${x[0]} ${x[1]} ${x[2]}>${x[3]}`); });
  return J({ ok: true, 때: kstNow().toISOString().slice(11, 16), 편: D.L.length, "상태/구분/사유": c, 예: ex }, 200, "no-store");
}
async function trnStatApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const no = String(url.searchParams.get("no") || "").replace(/\D/g, "").replace(/^0+/, "").slice(0, 5);
  if (no) {
    const { results } = await d.prepare(`SELECT ymd, dl, v FROM trn_day WHERE no=?1 ORDER BY ymd DESC LIMIT 90`).bind(no).all(); if (!results || !results.length) return J({ ok: true, no, n: 0 }, 200, "public, max-age=600");
    const V0 = results.map((x) => ({ y: x.ymd, dl: x.dl, v: JSON.parse(x.v) })), V = V0.filter((x) => x.v[0] === V0[0].v[0] && x.v[1] === V0[0].v[1] && x.v[3] === V0[0].v[3]), D = V.map((x) => x.dl).filter((x) => x != null).sort((a, b) => a - b), S = new Map();
    V.forEach((x) => x.v[4].forEach(([s, a, p], i) => { const o = S.get(s) || S.set(s, { i, a: [], p: [] }).get(s); if (a != null) o.a.push(a); if (p != null) o.p.push(p); }));
    const hm = (m) => m == null ? null : String(Math.floor(m / 60) % 24).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"), Q = (L) => { L.sort((a, b) => a - b); return L.length ? [hm(trnQ(L, .5)), trnQ(L, .9) - trnQ(L, .5), L.length] : null; };
    return J({ ok: true, no, n: V.length, from: V[0].v[2], to: V[0].v[3], days: [V[V.length - 1].y, V[0].y], late: D.length ? { n: D.length, med: trnQ(D, .5), p90: trnQ(D, .9), in5: Math.round(100 * D.filter((x) => x <= 5).length / D.length), max: D[D.length - 1] } : null, stops: [...S].sort((a, b) => a[1].i - b[1].i).map(([s, o]) => ({ s, arr: Q(o.a), dep: Q(o.p) })) }, 200, "public, max-age=1800");
  }
  const job = await d.prepare(`SELECT v FROM rtcache WHERE k='trnjob'`).first(); let s = {}; try { s = JSON.parse((job && job.v) || "{}"); } catch (e) {}
  const nd = Object.keys(s.done || {}).length, v = await rtCached(d, "trnsum:" + nd, 6 * 3600e3, async () => {
    const h = await d.prepare(`SELECT COUNT(*) AS n, SUM(dl<=0) AS a, SUM(dl BETWEEN 1 AND 5) AS b, SUM(dl BETWEEN 6 AND 10) AS c, SUM(dl BETWEEN 11 AND 20) AS e, SUM(dl>20) AS f FROM trn_day WHERE dl IS NOT NULL`).first();
    const { results: w } = await d.prepare(`SELECT no, COUNT(*) AS n, ROUND(AVG(dl),1) AS av, MAX(dl) AS mx, MAX(v) AS v FROM trn_day WHERE dl IS NOT NULL GROUP BY no HAVING COUNT(*)>=?1 ORDER BY av DESC LIMIT 15`).bind(Math.max(1, Math.min(10, Math.floor(nd * .6)))).all();
    return { 분포: h && { 열차: h.n, "제때(0분 이하)": h.a, "1~5분": h.b, "6~10분": h.c, "11~20분": h.e, "21분 이상": h.f }, 자주늦는열차: (w || []).map((x) => { const q = JSON.parse(x.v); return `${x.no} ${q[2]}→${q[3]} 평균 +${x.av}분 (${x.n}일, 최대 ${x.mx}분)`; }) };
  });
  const ds = Object.keys(s.done || {}).sort();
  return J({ ok: true, 모은날: nd, 역별로묶은날: Object.keys(s.st || {}).length, 목표: TRN_BACK, 기간: ds.length ? [ds[0], ds[ds.length - 1]] : null, 멈춤: s.stop || null, 최근오류: s.err || null, 최근며칠: ds.slice(-3).map((y) => y + " 열차 " + s.done[y][0] + " · 비교 " + s.done[y][1] + " · 계획과 다른 열차 " + s.done[y][2]), 분포: v.분포, 자주늦는열차: v.자주늦는열차 }, 200, "no-store");
}
async function rsProbeApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.BUS_KEY) return J({ ok: false, error: "no_key" }, 200);
  const q = (k, re, n) => String(url.searchParams.get(k) || "").replace(re, "").slice(0, n);
  const ctpv = q("ctpv", /\D/g, 2), sgg = q("sgg", /\D/g, 5), rte = q("rte", /[^\w-]/g, 30), ymd = q("ymd", /\D/g, 8);
  const rows = Math.max(1, Math.min(10000, +url.searchParams.get("rows") || 1000)), page = Math.max(1, +url.searchParams.get("page") || 1);
  const day = kstDay(kstNow()), ck = "rsprobe:" + day, cr = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first();
  let used = 0; try { used = +(JSON.parse((cr && cr.v) || "{}").n || 0); } catch (e) {}
  if (used >= 40) return J({ ok: false, error: "오늘 점검 40회를 다 썼어요(내일 다시)" }, 200);
  // v336: scan=1 → 날짜를 한 번에 훑어요(달마다 1일 + 2025.08.01 앞뒤). 한 날짜 = 1회로 셈
  if (url.searchParams.get("scan") === "1") {
    const C = String(url.searchParams.get("ctpv") || "").replace(/\D/g, "").slice(0, 2), G = String(url.searchParams.get("sgg") || "").replace(/\D/g, "").slice(0, 5);
    const ds = ["20250731", "20250801", "20250802", "20250815", "20250901"]; for (let y = 2025, m = 10; y < 2027; m++) { if (m > 12) { m = 1; y++; if (y > 2026) break; } ds.push(`${y}${String(m).padStart(2, "0")}01`); }
    const left = 40 - used, list = ds.slice(0, left), out = {};
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: used + list.length })).run().catch(() => {});
    await Promise.all(list.map(async (ymd) => { const P2 = new URLSearchParams({ pageNo: "1", numOfRows: "1", dataType: "JSON", opr_ymd: ymd }); if (C) P2.set("ctpv_cd", C); if (G) P2.set("sgg_cd", G);
      try { const r = await fetch(`https://apis.data.go.kr/1613000/BusRoutespecificStopInformation/getBusRoutespecificStopInformation?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${P2}`); const t = await r.text(); const m = /"totalCount"\s*:\s*"?(\d+)/.exec(t), e = /"message"\s*:\s*"([^"]+)"/.exec(t); out[ymd] = m ? +m[1] : e ? e[1] : "?"; } catch (e) { out[ymd] = "오류"; } }));
    const keys = Object.keys(out).sort();
    return J({ ok: true, scan: Object.fromEntries(keys.map((k) => [k, out[k]])), 있음: keys.filter((k) => typeof out[k] === "number"), 남은점검: left - list.length }, 200);
  }
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: used + 1 })).run().catch(() => {});
  const P = new URLSearchParams({ pageNo: String(page), numOfRows: String(rows), dataType: "JSON" });
  if (ctpv) P.set("ctpv_cd", ctpv); if (sgg) P.set("sgg_cd", sgg); if (rte) P.set("rte_id", rte); if (ymd) P.set("opr_ymd", ymd);
  const scrub = (v) => { let t = String(v == null ? "" : v); for (const k of [env.BUS_KEY, encodeURIComponent(env.BUS_KEY)]) if (k) t = t.split(k).join("***"); return t; };
  const t0 = Date.now(); let txt = "", st = 0, op = "";
  // v471: api=stop → 「국토교통부_버스정류장」(1613000/BusStop). 상세 기능 이름이 공개 문서에 없어서 후보를 차례로 불러 봐요(첫 성공에서 멈춤)
  const OPS = url.searchParams.get("api") === "stop" ? ["getBusStop", "getBusStopInformation", "getBusStopInfo", "getBusStopList"].map((x) => "BusStop/" + x) : ["BusRoutespecificStopInformation/getBusRoutespecificStopInformation"], tried = {};
  try { for (op of OPS) { const r = await fetch(`https://apis.data.go.kr/1613000/${op}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${P}`, { headers: { Accept: "application/json" } }); st = r.status; txt = await r.text(); tried[op] = st; if (/"totalCount"/i.test(txt)) break; } }
  catch (e) { return J({ ok: false, error: scrub(String(e)).slice(0, 200) }, 200); }
  let j = null; try { j = JSON.parse(txt); } catch (e) {}
  if (!j) return J({ ok: false, http: st, 시도: tried, ms: Date.now() - t0, raw: scrub(txt).slice(0, 600) }, 200);
  const find = (o) => { const S = [o]; while (S.length) { const x = S.shift(); if (Array.isArray(x) && x.length && x[0] && typeof x[0] === "object" && !Array.isArray(x[0])) return x; if (x && typeof x === "object") Object.values(x).forEach((y) => S.push(y)); } return []; };
  const deep = (o, k) => { const S = [o], kl = k.toLowerCase().replace(/_/g, ""); while (S.length) { const x = S.shift(); if (x && typeof x === "object") { const kk = Object.keys(x).find((z) => z.toLowerCase().replace(/_/g, "") === kl); if (kk && typeof x[kk] !== "object") return x[kk]; Object.values(x).forEach((y) => S.push(y)); } } return null; };
  const items = find(j), keys = items.length ? Object.keys(items[0]) : [];
  const rteIds = new Set(items.map((x) => x.rte_id || x.rteId || x.RTE_ID).filter(Boolean));
  return J({ ok: true, http: st, 기능: op, 시도: tried, ms: Date.now() - t0, 요청: { ctpv, sgg, rte, ymd, rows, page }, 결과코드: scrub(deep(j, "resultCode")), 결과메시지: scrub(deep(j, "resultMsg")), 총개수: deep(j, "totalCount"), 이번페이지줄수: items.length, 노선수_이페이지: rteIds.size, 항목이름: keys, 앞3줄: JSON.parse(scrub(JSON.stringify(items.slice(0, 3)))), 남은점검: 40 - used - 1, 원문앞부분: (url.searchParams.get("raw") === "1" || !items.length) ? scrub(txt).slice(0, 1500) : undefined }, 200);
}
// ---- v362: 🗺 통합 길찾기 1단계 — 전국 노선별 경유정류장 수집(국토교통부 BusRoutespecificStopInformation)
//   시군구(255곳, 2026.6.1 기준 행정구역)마다 1,000줄씩 받아 D1 rs_stop에 쌓아요. 하루 500회까지(개발계정 1,000회 중 절반), 짝수 분마다 4회.
//   자료는 2026.6.1까지만 있어서 그날 기준으로 받아요. 좌표는 없어서 다음 단계에서 TAGO·서울·경기 정류장 좌표와 이어 붙여요.
//   한 곳이 0줄이면(일반구 코드 등) 시 코드(끝자리 0)로 한 번 더 시도해요. GET /rscol → 진행 상황
const RS_YMD = "20260601", RS_DAY_CAP = 500, RS_PER_TICK = 4;
const RS_SGG = "11110,11140,11170,11200,11215,11230,11260,11290,11305,11320,11350,11380,11410,11440,11470,11500,11530,11545,11560,11590,11620,11650,11680,11710,11740,26110,26140,26170,26200,26230,26260,26290,26320,26350,26380,26410,26440,26470,26500,26530,26710,27110,27140,27170,27200,27230,27260,27290,27710,27720,28110,28140,28177,28185,28200,28237,28245,28260,28710,28720,29110,29140,29155,29170,29200,30110,30140,30170,30200,30230,31110,31140,31170,31200,31710,36110,41111,41113,41115,41117,41131,41133,41135,41150,41171,41173,41192,41194,41196,41210,41220,41250,41271,41273,41281,41285,41287,41290,41310,41360,41370,41390,41410,41430,41450,41461,41463,41465,41480,41500,41550,41570,41591,41593,41595,41597,41610,41630,41650,41670,41800,41820,41830,43111,43112,43113,43114,43130,43150,43720,43730,43740,43745,43750,43760,43770,43800,44131,44133,44150,44180,44200,44210,44230,44250,44270,44710,44760,44770,44790,44800,44810,44825,46110,46130,46150,46170,46230,46710,46720,46730,46770,46780,46790,46800,46810,46820,46830,46840,46860,46870,46880,46890,46900,46910,47111,47113,47130,47150,47170,47190,47210,47230,47250,47280,47290,47730,47750,47760,47770,47820,47830,47840,47850,47900,47920,47930,47940,48121,48123,48125,48127,48129,48170,48220,48240,48250,48270,48310,48330,48720,48730,48740,48820,48840,48850,48860,48870,48880,48890,50110,50130,51110,51130,51150,51170,51190,51210,51230,51720,51730,51750,51760,51770,51780,51790,51800,51810,51820,51830,52111,52113,52130,52140,52180,52190,52210,52710,52720,52730,52740,52750,52770,52790,52800".split(",");

// ===== v369: 고속·시외버스 시간표 기록 =====================================
// TAGO 고속버스정보·시외버스정보는 실시간 위치·잔여석은 없고 「그날의 배차표(출발·도착 예정, 등급, 요금)」만 줘요.
// 매일 새벽 4시대에 정해 둔 구간들의 오늘 배차표를 받아, 내용이 같으면 해시만 남기고 바뀌면 새 버전을 저장해요 → 시간표 변경 이력
// 호출: 구간 1개 = 하루 1회(+ 터미널 목록은 7일에 한 번 2회). 기본 구간 12개 → 하루 약 12회
//   구간 바꾸기: Cloudflare 변수 XPAIRS = "exp:서울경부>부산;sub:동서울>속초" (exp 고속 · sub 시외, 이름 일부만 써도 돼요)
const XB_DEF = "exp:서울경부>부산;exp:서울경부>대전복합;exp:서울경부>동대구;exp:센트럴시티>광주;exp:센트럴시티>전주;exp:동서울>강릉;exp:동서울>원주;exp:서울경부>천안;exp:동서울>대전복합;sub:동서울>속초;sub:동서울>춘천;sub:동서울>원주";
const XB_SVC = { exp: { list: "ExpBusInfoService/getExpBusTrminlList", tt: "ExpBusInfoService/getStrtpntAlocFndExpbusInfo" }, sub: { list: "SuburbsBusInfoService/getSuberbsBusTrminlList", tt: "SuburbsBusInfoService/getStrtpntAlocFndSuberbsBusInfo" } };
const XB_PER_TICK = 4;
const xbPairs = (env) => String((env && env.XPAIRS) || XB_DEF).split(";").map((x) => x.trim()).filter(Boolean).map((x) => { const m = /^(exp|sub):(.+?)>(.+)$/.exec(x); return m ? { kind: m[1], dep: m[2].trim(), arr: m[3].trim(), key: m[1] + ":" + m[2].trim() + ">" + m[3].trim() } : null; }).filter(Boolean).slice(0, 60);
// v379: 🚌 고속버스 도착정보(TAGO ExpBusArrInfo, 운영계정) — 필드 확인용으로 응답을 그대로 보여줘요(키는 안 보여요). 확인용이라 자주 부르지 마세요.
//  /xarr?op=GetExpBusTmnList&tmnNm=서울   /xarr?op=GetArrTmnFromDepTmn&depTmnCd=...   /xarr?op=GetExpBusArrPrdtInfo&depTmnCd=...&arrTmnCd=...
//  v379: OD도 — /xarr?svc=od&op=getMonthlyODUsageforExpressIntercityBusesandUrbanRailways&... (일별 getDaily…UrbanRail, 연별 getAnnual…UrbanRailways)
const XARR_SVC = { arr: ["ExpBusArrInfo", ["GetExpBusTmnList", "GetArrTmnFromDepTmn", "GetExpBusArrPrdtInfo"]],
  od: ["ODUsageforExpressIntercityBusesandUrbanRail", ["getDailyODUsageforExpressIntercityBusesandUrbanRail", "getMonthlyODUsageforExpressIntercityBusesandUrbanRailways", "getAnnualODUsageforExpressIntercityBusesandUrbanRailways"]],
  god: ["ODUsageforGeneralBusesandUrbanRailways", ["getMonthlyODUsageforGeneralBusesandUrbanRailways", "getDailyODUsageforGeneralBusesandUrbanRailways", "getAnnualODUsageforGeneralBusesandUrbanRailways", "getGeneralBusandUrbanRailwaysODUsageby15MinuteIntervals"]],
  kac: ["https://apis.data.go.kr/B551178/flight-schedule", ["dom", "int"]],
  qe: ["https://apis.data.go.kr/B553766/inout", null],
  sig: ["https://apis.data.go.kr/B551982/rti", ["crsrd_map_info", "tl_drct_info"]] };   // v381: 교통안전 신호등 실시간 정보(교차로 맵 · 신호 잔여시간)   // v379: 서울교통공사 빠른하차정보 — 기능 이름을 아직 몰라서 op를 그대로 받아요(영문자만)   // v379: 한국공항공사 운항 스케줄 GW(김포·김해·제주 등 14곳)   // v379: 일반버스·도시철도 OD(15분 단위 포함)
async function xarrApi(env, url) {
  if (url.searchParams.get("svc") === "tsig") return await tsigRaw(env, url);   // v382: 서울 T-Data 실시간 신호
  const sv = XARR_SVC[url.searchParams.get("svc") || "arr"];
  if (!sv) return J({ ok: false, err: "svc는 arr / od / god / kac / qe / sig 중 하나" }, 400);
  const op = url.searchParams.get("op") || (sv[1] ? sv[1][0] : "");
  if (sv[1] ? !sv[1].includes(op) : !/^[A-Za-z][A-Za-z0-9]{1,60}$/.test(op)) return J({ ok: false, err: sv[1] ? "op는 " + sv[1].join(" / ") + " 중 하나" : "op(영문 기능 이름)가 필요해요" }, 400);
  if (!env.BUS_KEY) return J({ ok: false, err: "no_key" }, 500);
  const q = new URLSearchParams({ _type: "json", numOfRows: "100", pageNo: "1" });
  for (const [k, v] of url.searchParams) if (k !== "op" && k !== "svc" && k !== "find" && !/key/i.test(k) && v.length < 60) q.set(k, v);
  const r = await fetch(`${/^https?:/.test(sv[0]) ? sv[0] : TAGO + "/" + sv[0]}/${op}?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${q}`, { headers: { "User-Agent": "durumap-now/1.0" } });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
  const fd = url.searchParams.get("find");   // v381: 긴 목록에서 이 글자가 들어간 줄만 (예: find=연세)
  if (j && fd) { const hit = []; const walk = (o) => { if (Array.isArray(o)) o.forEach((x) => (x && typeof x === "object" && !Array.isArray(x) && JSON.stringify(x).includes(fd) ? hit.push(x) : walk(x))); else if (o && typeof o === "object") Object.values(o).forEach(walk); }; walk(j); j = { find: fd, n: hit.length, items: hit.slice(0, 50), total: JSON.stringify(j).match(/"totalCount"\s*:\s*"?(\d+)/)?.[1] || null }; }
  const out = { status: r.status, params: Object.fromEntries(q), res: j || t.replace(/serviceKey=[^&"<\s]+/gi, "serviceKey=***").slice(0, 3000) };
  return J({ ok: r.ok, op, ...out });
}

// ===== v382: 🚦 서울 T-Data (실시간) 신호제어기 신호정보 및 잔여시간 현시 정보 — 확인용 원본
//   GET /xarr?svc=tsig&itstId=2459[&sggCd=11410]  (인증키는 Cloudflare 비밀값 TDATA_KEY, 파라미터 이름 apikey)
//   남은 시간 *RmdrCs 단위는 1/10초, 보행 신호는 *PdsgRmdrCs / *PdsgStatNm
async function tsigRaw(env, url) {
  if (!env.TDATA_KEY) return J({ ok: false, err: "Cloudflare에 TDATA_KEY가 없어요" }, 500);
  const q = new URLSearchParams({ type: "json", pageNo: "1", numOfRows: "10" });
  for (const k of ["itstId", "sggCd", "pageNo", "numOfRows"]) { const v = url.searchParams.get(k); if (v && /^[0-9]{1,6}$/.test(v)) q.set(k, v); }
  if (!q.get("itstId")) return J({ ok: false, err: "itstId(교차로 아이디)가 필요해요" }, 400);
  const t0 = Date.now();
  let r, t;
  try { r = await fetch(`https://t-data.seoul.go.kr/apig/apiman-gateway/tapi/v2xSignalPhaseTimingFusionCurrentInfo/1.0?${q}&apikey=${encodeURIComponent(env.TDATA_KEY)}`, { headers: { "User-Agent": "durumap-now/1.0" }, signal: AbortSignal.timeout(15000) }); t = await r.text(); }
  catch (e) { return J({ ok: false, err: "연결 실패: " + String(e && e.message || e).slice(0, 120), ms: Date.now() - t0 }); }
  let j = null; try { j = JSON.parse(t); } catch (e) {}
  return J({ ok: r.ok, status: r.status, ms: Date.now() - t0, params: Object.fromEntries(q), res: j || t.replace(/apikey=[^&"<\s]+/gi, "apikey=***").slice(0, 3000) });
}

// ===== v383: 🚦 횡단보도 신호 실시간 — 서울 T-Data V2X(신호정보+잔여시간 현시)를 교차로 여러 곳 한 번에
//   GET /sig?q=2459.11130,3665.11130  (교차로아이디.시군구코드, 최대 20곳)
//   → {ok, now, list:[{id, t(전송 ms), p:{nt:[상태, 남은 1/10초 | -1(모름)], …}}]}  상태: g 보행 초록 · f 초록 깜빡임 · r 빨강 · x 기타
//   같은 교차로는 3초 동안 Cloudflare 캐시를 같이 써요(여러 사람이 봐도 T-Data 호출은 3초에 한 번)
const SIG_DIRS = ["nt", "et", "st", "wt", "ne", "se", "sw", "nw"];
function sigState(v) { v = String(v || ""); if (/clearance/i.test(v)) return "f"; if (/Movement-Allowed/i.test(v)) return "g"; if (/^stop/i.test(v)) return "r"; return v ? "x" : ""; }
async function sigOne(env, id, sgg) {
  const ck = new Request(`https://sig.cache.durumap/${id}`), cache = caches.default;
  try { const hit = await cache.match(ck); if (hit) return await hit.json(); } catch (e) {}
  // v391: T-Data 호출 한도(429)에 걸리면 10분 동안 아무 신호도 다시 묻지 않아요(한도가 더 빨리 풀리게) — 신호 1개 = 호출 1번이라 캐시도 3초 → 15초(남은 초는 앱이 신호 시각 기준으로 줄여요)
  const lk = new Request("https://sig.cache.durumap/_lim");
  try { const lh = await cache.match(lk); if (lh) { const L = await lh.json(); return { id, err: 1, lim: 1, why: L.why || "429" }; } } catch (e) {}
  // v392: T-Data 신호 API 한도는 하루 1,000회(429 헤더: limit=1000, 자정에 초기화) — 두루맵이 하루 SIG_DAILY(기본 900)회까지만 쓰고 멈춰요. 성공한 신호는 60초 동안 모두가 같이 써요
  { const d = await db(env).catch(() => null); if (d) { const k = "sigcnt:" + kstDay(kstNow()), cap = +env.SIG_DAILY || 900;
      const r0 = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(k).first().catch(() => null), n = r0 ? +r0.v || 0 : 0;
      if (n >= cap) return { id, err: 1, lim: 1, why: `두루맵 하루 신호 호출 ${cap}회를 다 썼어요(서울시 T-Data 하루 1,000회) — 자정에 풀려요` };
      await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), String(n + 1)).run().catch(() => {}); } }
  const q = new URLSearchParams({ type: "json", pageNo: "1", numOfRows: "5", itstId: id }); if (sgg) q.set("sggCd", sgg);
  let o = { id, err: 1 };
  try {
    const r = await fetch(`https://t-data.seoul.go.kr/apig/apiman-gateway/tapi/v2xSignalPhaseTimingFusionCurrentInfo/1.0?${q}&apikey=${encodeURIComponent(env.TDATA_KEY)}`, { headers: { "User-Agent": "durumap-now/1.0" }, signal: AbortSignal.timeout(4000) });
    const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (e) {}
    if (!r.ok || !j) { const hx = ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "retry-after"].map((h) => r.headers.get(h) != null ? h.replace("x-ratelimit-", "") + "=" + r.headers.get(h) : "").filter(Boolean).join(" ");
      o = { id, err: 1, why: (r.status + (hx ? " [" + hx + "] " : " ") + txt.replace(/apikey=[^&"<\s]+/gi, "apikey=***").replace(/\s+/g, " ")).slice(0, 400) };
      if (r.status === 429) { o.lim = 1; const rs = Math.max(600, Math.min(86400, +r.headers.get("x-ratelimit-reset") || 600)); try { await cache.put(lk, new Response(JSON.stringify({ why: o.why, at: Date.now() }), { headers: { "content-type": "application/json", "cache-control": "max-age=" + rs } })); } catch (e) {} }   // v392: 한도가 풀리는 시각(reset초)까지 쉬어요
      throw new Error("bad"); }   // v389: 못 받은 이유를 남겨요(키·한도·점검)
    const x = Array.isArray(j) ? j[0] : (j && (j.data || j.list || j.items)) ? [].concat(j.data || j.list || j.items)[0] : null;
    if (!x) o = { id, p: {}, none: 1 };
    if (x) { const p = {}; for (const d of SIG_DIRS) { const st = sigState(x[d + "PdsgStatNm"]); if (!st) continue; const v = x[d + "PdsgRmdrCs"]; const n = v == null ? -1 : Math.round(+v); p[d] = [st, n >= 36000 || !isFinite(n) || n < 0 ? -1 : n]; }
      o = { id, t: +x.trsmUtcTime || Date.now(), p }; }
  } catch (e) { if (!o.why) o.why = String(e && e.message || e).slice(0, 80); }
  try { await cache.put(ck, new Response(JSON.stringify(o), { headers: { "content-type": "application/json", "cache-control": "max-age=" + (o.err ? 60 : 60) } })); } catch (e) {}
  return o;
}
async function sigApi(env, url) {
  if (!env.TDATA_KEY) return J({ ok: false, err: "no_key" }, 200);
  const q = String(url.searchParams.get("q") || "").split(",").map((s) => s.trim()).filter((s) => /^[0-9]{1,6}(\.[0-9]{5})?$/.test(s)).slice(0, 20);
  if (!q.length) return J({ ok: false, err: "q" }, 400);
  const list = await Promise.all(q.map((s) => { const [id, sgg] = s.split("."); return sigOne(env, id, sgg); }));
  return new Response(JSON.stringify({ ok: true, now: Date.now(), list }), { headers: { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

// ===== v384: 📹 교통 CCTV — 국가교통정보센터(ITS) CCTV 화상자료. 키는 기존 ITS_KEY(같은 계정에 CCTV 서비스 추가)
//   GET /cctv?b=minX,minY,maxX,maxY → {ok, items:[{n 이름, u 영상 주소, x, y, f 형식, k ex|its}]}
//   v433: 월 1,000건 한도 때문에 「전국 목록」을 종류(고속도로 ex · 국도 its)마다 한 번에 받아 0.5° 칸으로 나눠 저장하고 모두가 같이 써요(2시간마다 → 하루 최대 24건).
//     전엔 0.1° 칸마다 따로 받아서(지도 한 번에 최대 8건, 실패도 셈) 하루 28건이 금방 차고 「내일 다시 보여요」만 떴어요
//     전국 조회를 ITS가 거절하면 하루 동안 1° 칸 단위로 받아요. 실패하면 10분 쉬고, 그동안은 저장본(3일 안)을 보여줘요
const CCTV_CAP = (env) => +env.CCTV_DAILY2 || 32;
const cctvPut = (d, k, at, v) => d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, at, v);
async function cctvFetch(env, d, k, area, box) {   // area: "all" 또는 "127_37" → 저장까지. 결과: null(성공) 또는 "cap" | "err" | "bad"
  const now = Date.now(), nk = `cctvn2:${kstDay()}`, cnt = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(nk).first();
  if ((+(cnt && cnt.v) || 0) >= CCTV_CAP(env)) return "cap";
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, '1') ON CONFLICT(k) DO UPDATE SET at=?2, v=CAST(CAST(rtcache.v AS INTEGER)+1 AS TEXT)`).bind(nk, now).run();
  const fail = async (st, why, r) => { await cctvPut(d, "cctverr", now, JSON.stringify({ k, area, st, why: String(why).split(env.ITS_KEY).join("***").replace(/\s+/g, " ").slice(0, 160) })).run().catch(() => {}); return r; };
  const q = new URLSearchParams({ apiKey: env.ITS_KEY, type: k, cctvType: "1", minX: box[0].toFixed(4), maxX: box[2].toFixed(4), minY: box[1].toFixed(4), maxY: box[3].toFixed(4), getType: "json" });
  let txt, st = 0;
  try {
    const r = await fetch(`https://openapi.its.go.kr:9443/cctvInfo?${q}`, { headers: { Referer: "https://durumap.com/", Origin: "https://durumap.com", "User-Agent": "durumap/1.0" }, signal: AbortSignal.timeout(20000) });
    st = r.status; txt = await r.text();
  } catch (e) { return await fail(st, e.message || e, "err"); }
  let j = null; try { j = JSON.parse(txt); } catch (e) {}
  // v389: 정상 응답(response 안에 data)일 때만 믿고 저장 — 키 오류·서비스 미신청·한도 초과 응답을 「없음」으로 저장하지 않아요
  if (!j || !j.response || (j.response.data == null && j.response.datas == null && !("datacount" in j.response))) return await fail(st, txt, "bad");
  const items = [].concat(j.response.data || j.response.datas || []).filter((x) => x && x.cctvurl && +x.coordx && +x.coordy).map((x) => ({ n: String(x.cctvname || "").trim().slice(0, 60), u: String(x.cctvurl), x: +(+x.coordx).toFixed(6), y: +(+x.coordy).toFixed(6), f: String(x.cctvformat || ""), k }));
  if (area === "all" && !items.length) return await fail(st, "전국 0건 " + txt.slice(0, 80), "bad");
  const cell = {}; for (const x of items) { const c = Math.floor(x.x * 2) + "_" + Math.floor(x.y * 2); (cell[c] || (cell[c] = [])).push(x); }
  const S = Object.entries(cell).map(([c, v]) => cctvPut(d, `cctv3:${k}:${area}:${c}`, now, JSON.stringify(v)));
  for (let i = 0; i < S.length; i += 50) await d.batch(S.slice(i, i + 50));
  await cctvPut(d, `cctvA:${k}:${area}`, now, JSON.stringify({ n: items.length })).run();   // 칸을 다 쓴 뒤에 표시(at이 같은 칸만 읽어요)
  return null;
}
async function cctvArea(env, d, k, area, box, cells) {
  const mk = `cctvA:${k}:${area}`, lk = `cctvL:${k}:${area}`, now = Date.now(), ttl = (+env.CCTV_ALL_H || 2) * 3600e3;
  const get = async (key) => await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(key).first();
  let M = await get(mk), why = null;
  if (!M || now - M.at >= ttl) {
    const L = await get(lk), w = L ? L.v : "";   // 받는 중이면 40초, 실패했으면 10분, 전국 조회 거절이면 하루 쉬어요
    if (!L || now - L.at >= (w === "run" ? 40e3 : w === "bad" && area === "all" ? 86400e3 : 600e3)) {
      await cctvPut(d, lk, now, "run").run();
      why = await cctvFetch(env, d, k, area, box);
      if (why) await cctvPut(d, lk, now, why).run(); else { await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind(lk).run(); M = await get(mk); }
    } else why = w === "run" ? "err" : w;
  }
  if (!M || now - M.at > 3 * 86400e3) return { miss: why || "err" };
  const keys = cells.map((c) => `cctv3:${k}:${area}:${c}`);
  const rows = (await d.prepare(`SELECT v FROM rtcache WHERE at=?1 AND k IN (${keys.map((_, i) => "?" + (i + 2)).join(",")})`).bind(M.at, ...keys).all()).results || [];
  return { items: rows.flatMap((r) => { try { return JSON.parse(r.v); } catch (e) { return []; } }) };
}
async function cctvApi(env, url) {
  if (!env.ITS_KEY) return J({ ok: false, error: "no_key" }, 200);
  const d = await db(env); if (!d) return NO_DB();
  const b = String(url.searchParams.get("b") || "").split(",").map(Number);
  if (b.length !== 4 || b.some((v) => !isFinite(v)) || b[2] < b[0] || b[3] < b[1]) return J({ ok: false, error: "b" }, 400);
  const [x0, y0, x1, y1] = b;
  if (x1 - x0 > 0.6 || y1 - y0 > 0.6) return J({ ok: true, items: [], zoom: 1 }, 200, "public, max-age=600");   // 너무 넓으면 확대해 달라고
  const span = (m) => { const o = []; for (let x = Math.floor(x0 * m); x <= Math.floor(x1 * m); x++) for (let y = Math.floor(y0 * m); y <= Math.floor(y1 * m); y++) o.push([x, y]); return o; };
  const cells = span(2).map((c) => c.join("_"));
  const got = await Promise.all(["ex", "its"].map(async (k) => {
    const A = await cctvArea(env, d, k, "all", [124.5, 33, 131, 38.7], cells);
    if (!(A.miss === "bad")) return [A];
    return await Promise.all(span(1).map(([x, y]) => cctvArea(env, d, k, x + "_" + y, [x, y, x + 1, y + 1], cells)));
  }));
  const G = got.flat(), miss = G.filter((g) => g.miss).map((g) => g.miss), seenU = new Set();
  const items = G.flatMap((g) => g.items || []).filter((x) => x.x >= x0 - 0.01 && x.x <= x1 + 0.01 && x.y >= y0 - 0.01 && x.y <= y1 + 0.01).filter((x) => !seenU.has(x.u) && seenU.add(x.u)).slice(0, 200);
  const out = { ok: true, items, src: "국가교통정보센터" };
  if (miss.length) { out.miss = miss.includes("cap") ? "cap" : "err"; out.missN = miss.length; }
  if (url.searchParams.get("dbg") === "1") {
    const rs = (await d.prepare(`SELECT k, at, v FROM rtcache WHERE k='cctverr' OR k=?1 OR (k>='cctvA:' AND k<'cctvA;') OR (k>='cctvL:' AND k<'cctvL;')`).bind(`cctvn2:${kstDay()}`).all()).results || [], e = rs.find((r) => r.k === "cctverr"), c = rs.find((r) => r.k.startsWith("cctvn2"));
    out.dbg = { lastErr: e ? { at: new Date(e.at).toISOString(), ...JSON.parse(e.v) } : null, todayCalls: +(c && c.v) || 0, cap: CCTV_CAP(env), saved: rs.filter((r) => /^cctv[AL]:/.test(r.k)).map((r) => `${r.k} ${new Date(r.at).toISOString()} ${r.v}`) };
  }
  return J(out, 200, miss.length || url.searchParams.get("dbg") ? "no-store" : "public, max-age=300");
}

// ===== v380: 🚍 터미널 출발 시간표 — 국토부 TAGO는 「A→B 한 쌍」씩만 주니까, 주요 도착지 여러 곳을 한꺼번에 물어 합쳐요(운영계정 하루 50만 회)
//   GET /xtterm?n=터미널이름[&exact=1][&peek=1] → {terms:[{k,id,n}], list:[{k,dep,arr,g,fare,to}]}
//   peek=1: 시간표 없이 TAGO 터미널 이름만 찾아요(정류장 화면 버튼용). exact=1: 이름이 정확히 같을 때만
//   빈 도착지는 7일 동안 다시 안 물어요(xbdst2:). 시간표가 있는 쌍은 xbwatch에 넣어 매일 새벽 기록(xbTick)에도 들어가요 → 터미널 통계
const XB_MAJOR = { exp: "서울경부,센트럴시티,동서울,인천,수원,성남,천안,청주,대전복합,유성,세종,공주,전주,군산,익산,광주,목포,여수,순천,동대구,구미,포항,경주,울산,부산,부산서부,해운대,창원,마산,진주,통영,강릉,원주,춘천,속초,동해,삼척,충주,제천,안동,김천,고양,의정부",
  sub: "동서울,서울남부,상봉,인천,수원,성남,의정부,고양,부천,안산,대전복합,청주,천안,세종,전주,광주,대구서부,동대구,부산서부,부산,울산,창원,진주,강릉,속초,춘천,원주,포항,경주,안동,충주,제천,여수,순천,목포,군산,익산,김해,양산" };
const xtNorm = (s) => String(s || "").replace(/\(.*?\)/g, "").replace(/여객자동차|버스|터미널|종합|공용|시외|고속|정류장|정류소|\s|·|\./g, "");
function xtMatch(list, name, exact) {
  const n = xtNorm(name); if (n.length < 2) return [];
  const eq = list.filter((x) => xtNorm(x[1]) === n);
  if (eq.length || exact) return eq.slice(0, 2);
  return list.filter((x) => { const m = xtNorm(x[1]); return m.length >= 2 && (m.includes(n) || n.includes(m)); }).sort((a, b) => Math.abs(xtNorm(a[1]).length - n.length) - Math.abs(xtNorm(b[1]).length - n.length)).slice(0, 1);
}
async function xtTermApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const name = String(url.searchParams.get("n") || "").slice(0, 40), exact = url.searchParams.get("exact") === "1", peek = url.searchParams.get("peek") === "1";
  if (xtNorm(name).length < 2) return J({ ok: false, error: "n" }, 400);
  if (!env.BUS_KEY) return J({ ok: false, error: "no_key" }, 200);
  const now = kstNow(), day = kstDay(now), ymd = day.replace(/-/g, "");
  const terms = [];
  for (const k of ["exp", "sub"]) { try { const L = await xbTerminals(env, d, k); xtMatch(L, name, exact).forEach((t) => terms.push({ k, id: t[0], n: t[1], L })); } catch (e) {} }
  const tOut = terms.map((t) => ({ k: t.k, id: t.id, n: t.n }));
  if (peek || !terms.length) return J({ ok: true, terms: tOut, list: [] }, 200, "public, max-age=3600");
  const ck = `xtt:${ymd}:${terms.map((t) => t.k + t.id).join(",")}`;
  const hit = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(ck).first();
  if (hit && Date.now() - hit.at < 3 * 3600e3) { try { return J({ ok: true, cached: true, ...JSON.parse(hit.v) }, 200, "public, max-age=600"); } catch (e) {} }
  const list = [], watch = [];
  for (const T of terms) {
    const dk = `xbdst2:${T.k}:${T.id}`, dr = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(dk).first();
    const reg = dr ? JSON.parse(dr.v) : { ok: [], no: {} };
    const cand = new Map();
    for (const nm of XB_MAJOR[T.k].split(",")) { const B = xbFind(T.L, nm); if (B && B[0] !== T.id && xtNorm(B[1]) !== xtNorm(T.n)) cand.set(B[0], B); }
    for (const id of reg.ok || []) { const B = T.L.find((x) => x[0] === id); if (B) cand.set(id, B); }
    const todo = [...cand.values()].filter((B) => !(reg.no && reg.no[B[0]] && Date.now() - reg.no[B[0]] < 7 * 86400e3) || (reg.ok || []).includes(B[0])).slice(0, 60);
    const okSet = new Set(reg.ok || []);
    for (let i = 0; i < todo.length; i += 10) {
      await Promise.all(todo.slice(i, i + 10).map(async (B) => {
        try {
          const items = await xbItems(env, XB_SVC[T.k].tt, { depTerminalId: T.id, arrTerminalId: B[0], depPlandTime: ymd });
          const v = items.map((x) => ({ k: T.k, dep: xbHm(x.depPlandTime), arr: xbHm(x.arrPlandTime), g: String(x.gradeNm || ""), fare: +x.charge || 0, to: B[1], from: T.n })).filter((x) => x.dep != null);
          if (v.length) { list.push(...v); okSet.add(B[0]); if (reg.no) delete reg.no[B[0]]; watch.push(`${T.k}:${T.n}>${B[1]}`); }
          else { okSet.delete(B[0]); (reg.no || (reg.no = {}))[B[0]] = Date.now(); }
        } catch (e) {}
      }));
    }
    reg.ok = [...okSet].slice(0, 120);
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(dk, Date.now(), JSON.stringify(reg)).run().catch(() => {});
  }
  if (watch.length) {   // 매일 새벽 기록 대상에 더해요(최대 150쌍, 최근 본 것 우선)
    const wr = await d.prepare(`SELECT v FROM rtcache WHERE k='xbwatch'`).first(); let W = []; try { W = wr ? JSON.parse(wr.v) : []; } catch (e) {}
    W = [...new Set([...watch, ...W])].slice(0, 150);
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('xbwatch', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify(W)).run().catch(() => {});
  }
  list.sort((a, b) => a.dep - b.dep || a.to.localeCompare(b.to));
  const body = { d: ymd, terms: tOut, list };
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify(body)).run().catch(() => {});
  return J({ ok: true, ...body }, 200, "public, max-age=600");
}

async function xbItems(env, path, params) {
  const q = new URLSearchParams({ _type: "json", numOfRows: "1000", pageNo: "1", ...params });
  const j = await tagoGet(env, path, q);
  const h = j && j.response && j.response.header;
  if (h && h.resultCode && h.resultCode !== "00") throw new Error(`TAGO ${h.resultCode} ${h.resultMsg || ""}`);
  const it = j && j.response && j.response.body && j.response.body.items && j.response.body.items.item;
  return Array.isArray(it) ? it : it ? [it] : [];
}
async function xbTerminals(env, d, kind) {
  const k = "xbterm:" + kind, c = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(k).first();
  if (c && Date.now() - c.at < 7 * 86400e3) { try { const v = JSON.parse(c.v); if (v.length) return v; } catch (e) {} }
  const list = (await xbItems(env, XB_SVC[kind].list, {})).map((x) => [String(x.terminalId || ""), String(x.terminalNm || "")]).filter((x) => x[0] && x[1]);
  if (list.length) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), JSON.stringify(list)).run();
  return list;
}
function xbFind(list, name) {
  const nz = (s) => String(s).replace(/[\s()·.]/g, "");
  const n = nz(name), ex = list.find((x) => nz(x[1]) === n);
  if (ex) return ex;
  const c = list.filter((x) => nz(x[1]).includes(n)).sort((a, b) => a[1].length - b[1].length);
  return c[0] || null;
}
const xbHm = (v) => { const t = String(v || "").replace(/\D/g, ""); return t.length >= 12 ? +t.slice(8, 10) * 60 + +t.slice(10, 12) : null; };
async function xbHash(str) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str)); return [...new Uint8Array(b)].slice(0, 8).map((x) => x.toString(16).padStart(2, "0")).join(""); }
async function xbTick(env, force) {
  const now = kstNow(), h = now.getUTCHours();
  if (!force && h !== 4) return { skipped: true };
  if (!env.BUS_KEY) return { skipped: "no_key" };
  const d = await db(env); if (!d) return { skipped: "no_db" };
  const day = kstDay(now), ymd = day.replace(/-/g, "");
  const done = new Set(((await d.prepare(`SELECT kind, pair FROM xb_day WHERE day=?1`).bind(day).all()).results || []).map((r) => r.kind + ":" + r.pair));
  const ek = "xberr:" + day, er = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ek).first();
  const errs = er ? JSON.parse(er.v) : {};
  let WP = []; try { const wr = await d.prepare(`SELECT v FROM rtcache WHERE k='xbwatch'`).first(); WP = (wr ? JSON.parse(wr.v) : []).map((x) => { const m = /^(exp|sub):(.+?)>(.+)$/.exec(x); return m ? { kind: m[1], dep: m[2], arr: m[3], key: m[1] + ":" + m[2] + ">" + m[3] } : null; }).filter(Boolean); } catch (e) {}   // v380: 터미널 화면에서 본 쌍도 기록
  const base = xbPairs(env), seen = new Set(base.map((P) => P.key)), allP = base.concat(WP.filter((P) => !seen.has(P.key)));
  const todo = allP.filter((P) => !done.has(P.key) && (errs[P.key] || 0) < 3).slice(0, XB_PER_TICK);
  const out = [];
  for (const P of todo) {
    try {
      const L = await xbTerminals(env, d, P.kind), A = xbFind(L, P.dep), B = xbFind(L, P.arr);
      if (!A || !B) throw new Error("터미널 못 찾음: " + (!A ? P.dep : P.arr));
      const items = await xbItems(env, XB_SVC[P.kind].tt, { depTerminalId: A[0], arrTerminalId: B[0], depPlandTime: ymd });
      // [출발 분, 도착 분, 등급, 요금] — 출발순
      const v = items.map((x) => [xbHm(x.depPlandTime), xbHm(x.arrPlandTime), String(x.gradeNm || ""), +x.charge || 0]).filter((x) => x[0] != null).sort((a, b) => a[0] - b[0] || a[2].localeCompare(b[2]));
      const body = JSON.stringify({ dep: A[1], arr: B[1], depId: A[0], arrId: B[0], v });
      const hh = await xbHash(body);
      await d.batch([
        d.prepare(`INSERT OR IGNORE INTO xb_tt (h, kind, pair, first_day, v) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(hh, P.kind, P.key.slice(4), day, body),
        d.prepare(`INSERT OR REPLACE INTO xb_day (day, kind, pair, h, n) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(day, P.kind, P.key.slice(4), hh, v.length),
      ]);
      out.push([P.key, v.length]);
    } catch (e) { errs[P.key] = (errs[P.key] || 0) + 1; out.push([P.key, "err " + String(e.message || e).slice(0, 80)]); }
  }
  if (todo.length) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ek, Date.now(), JSON.stringify(errs)).run().catch(() => {});
  return { day, out };
}
// /xbus — 오늘 받은 구간 목록·오류 / /xbus?pair=exp:서울경부>부산 — 그 구간의 시간표 버전과 바뀐 날짜들
async function xbApi(req, env, url) {
  const d = await db(env); if (!d) return J({ ok: false, error: "no_db" }, 500);
  if (url.searchParams.get("run") && url.searchParams.get("key") === env.ADMIN_KEY) return J({ ok: true, ...(await xbTick(env, true)) });   // 관리자: 지금 한 번(4구간씩)
  const pr = String(url.searchParams.get("pair") || "");
  const day = kstDay(kstNow());
  if (!pr) {
    const rows = (await d.prepare(`SELECT day, kind, pair, n FROM xb_day WHERE day >= ?1 ORDER BY day DESC, kind, pair LIMIT 400`).bind(kstDay(new Date(kstNow().getTime() - 6 * 86400e3))).all()).results || [];
    const er = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("xberr:" + day).first();
    let W = []; try { const wr = await d.prepare(`SELECT v FROM rtcache WHERE k='xbwatch'`).first(); W = wr ? JSON.parse(wr.v) : []; } catch (e) {}
    return J({ ok: true, pairs: [...new Set(xbPairs(env).map((P) => P.key).concat(W))], recent: rows, errors_today: er ? JSON.parse(er.v) : {}, note: "매일 4시대에 받아요. pair=로 한 구간의 시간표 변경 이력" }, 200, "public, max-age=300");
  }
  const m = /^(exp|sub):(.+)$/.exec(pr); if (!m) return J({ ok: false, error: "pair=exp:출발>도착" }, 400);
  const days = (await d.prepare(`SELECT day, h, n FROM xb_day WHERE kind=?1 AND pair=?2 ORDER BY day`).bind(m[1], m[2]).all()).results || [];
  const runs = []; for (const r of days) { const L = runs[runs.length - 1]; if (L && L.h === r.h) { L.to = r.day; L.days++; } else runs.push({ from: r.day, to: r.day, h: r.h, n: r.n, days: 1 }); }
  const hs = [...new Set(days.map((r) => r.h))].slice(-20);
  const tt = {}; for (const hh of hs) { const r = await d.prepare(`SELECT first_day, v FROM xb_tt WHERE h=?1`).bind(hh).first(); if (r) { const o = JSON.parse(r.v); tt[hh] = { first_day: r.first_day, dep: o.dep, arr: o.arr, times: o.v.map((x) => [String(Math.floor(x[0] / 60)).padStart(2, "0") + ":" + String(x[0] % 60).padStart(2, "0"), x[1] == null ? null : String(Math.floor(x[1] / 60) % 24).padStart(2, "0") + ":" + String(x[1] % 60).padStart(2, "0"), x[2], x[3]]) }; } }
  return J({ ok: true, pair: pr, runs, versions: tt }, 200, "public, max-age=600");
}

// ===== v370: 전철 열차 위치 기록 (정시성) ===================================
// 노선 전체 열차 위치(realtimePosition)는 1번 부르면 그 노선 열차가 다 와요 → 4분마다 남겨서 열차번호별 「어느 역에 몇 시 도착」을 복원
// 나중에 서울시 역 시간표(열차번호 포함)와 맞추면 열차별 지연 분이 나와요. 기록은 소급이 안 되니 먼저 쌓기부터
// 호출: 노선 1개 × 05~25시(출퇴근 2분·그 밖 4분) ≈ 하루 420회. 상한 SUBREC_DAILY(기본 480) 넘으면 그날은 멈춰요 — 역 화면 실시간 도착과 같은 키를 쓰니까
//   노선 바꾸기: Cloudflare 변수 SUBREC_LINES = "1063,1067" (서울시 subwayId) · 간격 SUBREC_IV(분, 기본 4)
// glog 행: route = "지하철:경의중앙선", v = [[열차번호, 역이름, 상태 0진입·1도착·2출발·3전역출발, 상하행 0상·1하, 종착역, 급행 1·특급 7·0, 막차 1, 자료 시각(하루 초)]]
// v386: 🚄 경의중앙선과 같은 선로(청량리~용문 등)를 쓰는 코레일 기차의 그날 시간표를 날마다 남겨요 — 경의중앙선 지연의 대표 원인이 상위 등급 열차 대피(중랑 등)라서
//   TAGO 열차정보(BUS_KEY) · 하루 8번 호출(청량리↔양평, 상봉↔양평, 용산·서울↔청량리) · kortt2:<날짜> = [[열차번호, 등급, 청량리(또는 상봉) 시각 분, 방향 0=청량리→양평 1=양평→청량리, 기준역]]
//   공개 API로는 기차 「실시간 위치」를 아직 못 찾아서 계획 시간표만 남겨요
const KOR_PAIRS = [["청량리", "양평", 0], ["상봉", "양평", 0], ["양평", "청량리", 1], ["양평", "상봉", 1], ["용산", "청량리", 0], ["서울", "청량리", 0], ["청량리", "용산", 1], ["청량리", "서울", 1]];   // v387: 용산(ITX-청춘)·서울(강릉선 KTX) 기준 — 서빙고 대피
async function korTtStore(env, d, day) {
  const k = "kortt2:" + day; if (await d.prepare(`SELECT 1 FROM rtcache WHERE k=?1`).bind(k).first().catch(() => null)) return "have";
  if (!env.BUS_KEY) return "no_key";
  const ST = await rtCached(d, "tstn2", 7 * 86400e3, async () => {
    const cities = itemsOf(await tagoT(env, "getCtyCodeList", {})).map((x) => String(x.citycode || "")).filter(Boolean);
    const res = await Promise.allSettled(cities.map((c) => tagoT(env, "getCtyAcctoTrainSttnList", { cityCode: c })));
    const map = {}; res.forEach((r) => { if (r.status === "fulfilled") itemsOf(r.value).forEach((x) => { const n = tNm(x.nodename); if (n && !map[n]) map[n] = String(x.nodeid); }); });
    if (!Object.keys(map).length) throw new Error("no_station"); return { map };
  });
  if (!ST.map) return "stations";
  const ymd = day.replace(/-/g, ""), seen = new Map(), hm = (t) => { const x = String(t || ""); return x.length >= 12 ? +x.slice(8, 10) * 60 + +x.slice(10, 12) : null; };
  for (const [a, b, dir] of KOR_PAIRS) {
    const ia = ST.map[a], ib = ST.map[b]; if (!ia || !ib) continue;
    const L = itemsOf(await tagoT(env, "getStrtpntAlocFndTrainInfo", { depPlaceId: ia, arrPlaceId: ib, depPlandTime: ymd }).catch(() => null));
    for (const x of L) { const dep = String(x.depplandtime || ""), arr = String(x.arrplandtime || ""); if (!dep || !arr || arr <= dep) continue;
      const no = String(x.trainno), at = dir === 0 ? hm(dep) : hm(arr), stn = dir === 0 ? a : b; if (at == null) continue;
      const key = no + "|" + dir + "|" + (stn === "용산" || stn === "서울" ? "Y" : "C"), cur = seen.get(key); if (!cur || stn === "청량리" || stn === "용산") seen.set(key, [no, String(x.traingradename || ""), at, dir, stn]); }
  }
  const v = [...seen.values()].sort((p, q) => p[2] - q[2]);
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), JSON.stringify(v)).run();
  return v.length;
}
async function korTtTick(env) {
  const now = kstNow(), tmin = now.getUTCHours() * 60 + now.getUTCMinutes(); if (tmin < 300 || tmin > 330 || tmin % 10) return { skipped: true };   // 05:00~05:30 사이 10분마다(이미 있으면 그냥 넘어가요)
  const d = await db(env); if (!d) return { skipped: "no_db" };
  try { return { kor: await korTtStore(env, d, kstDay(now)) }; } catch (e) { return { err: String(e.message || e).slice(0, 80) }; }
}
// ---- s502: 📅 기차가 많이 다니는 때를 골라 촘촘히 — 대피는 같은 선로의 기차 때문에 생기니까(운영자 아이디어)
//   s503: 출퇴근(06~10시·17~21시)은 늘 2분, 그 밖은 4분이 기본(모두 420번)이고, 남는 횟수(SUBREC_BUDGET 기본 530번까지)를 그날 기차 시간표(kortt2)에서 용산~양평에 기차가 많은 2분 칸부터 나눠 줘요
//   → 하루 총횟수가 새벽에 정해져서 저녁에 한도가 바닥나지 않아요. 시간표가 없는 날은 예전 방식(출퇴근 2분·그 밖 4분)
//   기차마다 이 선로에 있는 때를 어림: 청량리·상봉 기준은 양평까지 35분, 용산·서울 기준은 청량리까지 20분
// s516: 역 실시간 도착과 하루 1,000번을 나눠 쓰니까, 한도가 늘 때까지 하루 종일 4분 간격(약 300번)으로 줄였어요. 한도가 늘면 Cloudflare 변수 SUBREC_FULL = "1" 로 예전(출퇴근 2분 + 기차 많은 때, 530번)으로 돌아가요
const subFull = (env) => String(env.SUBREC_FULL || "") === "1";
let SUBPL = { day: "", s: null };
function subPlan(tt, budget) {
  const c = new Array(1440).fill(0); for (const [, , t, dir, st] of tt) { const w = st === "용산" || st === "서울" ? 20 : 35, a = dir === 0 ? t : t - w; for (let m = Math.max(0, a); m <= Math.min(1439, a + w); m++) c[m]++; }
  const base = [], ex = []; for (let m = 0; m < 1440; m += 2) { const h = m / 60 | 0; if (h >= 1 && h < 5) continue; if (m % 4 === 0 || (h >= 6 && h < 10) || (h >= 17 && h < 21)) base.push(m); else ex.push([m, c[m] + c[m + 1]]); }
  return new Set([...base, ...ex.filter((x) => x[1] >= 1).sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, Math.max(0, budget - base.length)).map((x) => x[0])]);
}
async function subPlanOf(env, day) {
  if (!subFull(env)) return null;
  if (SUBPL.day === day) return SUBPL.s;
  try { const d = await db(env), r = d && await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("kortt2:" + day).first(), tt = r ? JSON.parse(r.v) : null; if (!Array.isArray(tt) || tt.length < 20) return null; SUBPL = { day, s: subPlan(tt, +env.SUBREC_BUDGET || 530) }; return SUBPL.s; } catch (e) { return null; }
}
async function subRecTick(env) {
  const key = env.SUBWAY_KEY || env.SEOUL_KEY; if (!key) return { skipped: "no_key" };
  const now = kstNow(), h = now.getUTCHours(), tmin = h * 60 + now.getUTCMinutes();
  if (h >= 1 && h < 5) return { skipped: true };
  // v388: 출퇴근 시간(06~10시·17~21시)은 2분, 그 밖엔 4분 — 대피(2분 넘게 정차)를 더 잘 잡으려고. 하루 약 420회
  const peak = (h >= 6 && h < 10) || (h >= 17 && h < 21), iv = Math.max(2, peak && subFull(env) ? (+env.SUBREC_IV_PEAK || 2) : (+env.SUBREC_IV || 4)); if (tmin % 2) return { skipped: "iv" };
  const pl = await subPlanOf(env, kstDay(now)); if (pl ? !pl.has(tmin) : tmin % iv !== 0) return { skipped: "iv" };
  const d = await db(env); if (!d) return { skipped: "no_db" };
  if (await swRest(env)) return { skipped: "quota" };   // s514: 한도가 찬 동안은 횟수도 안 세고 쉬어요
  const day = kstDay(now), cap = (subFull(env) ? +env.SUBREC_DAILY || 560 : 320), ck = "subrec:" + day;
  const c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first();
  const st = c ? JSON.parse(c.v) : { n: 0, err: 0 };
  const out = [];
  for (const sid of String(env.SUBREC_LINES || "1063").split(",").map((x) => x.trim()).filter((x) => SUB_LINE[x])) {
    if (st.n >= cap) { out.push([sid, "cap"]); break; }
    st.n++;
    try {
      const nm = SUB_LINE[sid];
      const j = await swJson(env, `realtimePosition/0/300/${encodeURIComponent(nm)}`);
      const rows = findRows(j, "trainNo") || [];
      if (!rows.length && j && j.errorMessage && j.errorMessage.code && j.errorMessage.code !== "INFO-000") throw new Error(j.errorMessage.code + " " + (j.errorMessage.message || ""));
      const v = rows.map((x) => [String(x.trainNo || ""), String(x.statnNm || ""), numOr(x.trainSttus), numOr(x.updnLine), String(x.statnTnm || ""), numOr(x.directAt) || 0, x.lstcarAt === "1" ? 1 : 0, daySec(x.recptnDt)]).filter((x) => x[0] && x[1]);
      if (v.length) await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4)`).bind(day, "지하철:" + nm, tmin, JSON.stringify(v)).run();
      out.push([sid, v.length]);
    } catch (e) { st.err++; st.last = String(e.message || e).slice(0, 100); out.push([sid, "err"]); }
  }
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify(st)).run().catch(() => {});
  return { out };
}
// ---- s498: 청량리까지 오가는 수인분당선(하루 몇 편)만 따로 기록 — 왕십리~청량리에서 경의중앙선과 같은 복선을 써서 청량리·왕십리 대기의 원인이 돼요. 지난 기록은 서울시가 주지 않아 오늘부터 모아요
//   s500: 호출을 가장 적게 — 한 편에 보통 두 번만. ① 왕십리 출발 8분 뒤(청량리에 들어온 때) ② 청량리 출발 1분 뒤. 아직이면 3분 간격으로 두 번까지만 더 봐요. 하루 SBREC_DAILY(기본 40)회까지, 그 밖의 때는 안 불러요
//   시각표(역 시간표에서 확인, 2026.12.28): [왕십리 출발, 청량리 출발] 분. 평일 뒤 4편의 왕십리 출발은 어림(출발 17분 전)이에요
//   glog route = "지하철:수인분당선(청량리)", v = 경의중앙선과 같은 모양 · 상태는 sbrec:<날> {n 호출, a·l {편: [본 횟수, 다음 분, 끝]}}
const SB_RT = "지하철:수인분당선(청량리)", SB_TT = { w: [[453, 472], [569, 593], [617, 632], [699, 713], [740, 755], [860, 877], [943, 960], [1011, 1028], [1148, 1165]], h: [[655, 695], [776, 793], [873, 891], [952, 972], [1013, 1027]] };
async function sbRecTick(env, now) {
  const key = env.SUBWAY_KEY || env.SEOUL_KEY; if (!key || env.SBREC === "0") return { skipped: "off" };
  const day = kstDay(now), tmin = now.getUTCHours() * 60 + now.getUTCMinutes(), wd = new Date(day + "T00:00:00Z").getUTCDay();
  const J0 = []; for (const [w, c] of SB_TT[wd === 0 || wd === 6 || KHOLS.has(day) ? "h" : "w"]) { if (tmin >= w + 8 && tmin <= Math.min(w + 18, c - 1)) J0.push(["a", c]); if (tmin >= c + 1 && tmin <= c + 11) J0.push(["l", c]); }
  if (!J0.length) return { skipped: true };   // 여기까지는 저장소도 안 읽어요
  const d = await db(env); if (!d) return { skipped: "no_db" };
  const ck = "sbrec:" + day, r0 = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first(), o = r0 ? JSON.parse(r0.v) : { n: 0, a: {}, l: {} };
  const job = J0.find(([k, c]) => { const x = o[k][c]; return !x || (!x[2] && x[0] < 3 && tmin >= x[1]); }); if (!job) return { skipped: "done" };
  if (o.n >= (+env.SBREC_DAILY || 40)) return { skipped: "cap" };
  const [k, c] = job, x = o[k][c] || (o[k][c] = [0, 0, 0]); o.n++; x[0]++; x[1] = tmin + 3;
  try {
    const j = await swJson(env, `realtimePosition/0/300/${encodeURIComponent("수인분당선")}`), rows = (findRows(j, "trainNo") || []).filter((q) => q.trainNo);
    const here = rows.find((q) => subNm(q.statnNm) === "청량리" && numOr(q.trainSttus) !== 3), v = [], put = (q, to) => v.push([String(q.trainNo), subNm(q.statnNm), numOr(q.trainSttus), numOr(q.updnLine), to, numOr(q.directAt) || 0, q.lstcarAt === "1" ? 1 : 0, daySec(q.recptnDt)]);
    o.rows = rows.length;
    if (k === "a") { if (here) { put(here, "청량리"); x[2] = 1; } else for (const q of rows) if (subNm(q.statnTnm) === "청량리" && subNm(q.statnNm) === "왕십리") put(q, "청량리"); }
    else if (here) { put(here, "왕십리 방면"); if (numOr(here.trainSttus) === 2) x[2] = 1; }
    else if (rows.length) { x[2] = 1; if (x[0] === 1) v.push(["", "청량리", 2, 0, "왕십리 방면", 0, 0, c * 60]); }   // 1분 뒤 이미 없으면 제때 떠난 것으로 적어요(열차번호는 비워 둬요)
    if (v.length) await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4)`).bind(day, SB_RT, tmin, JSON.stringify(v)).run();
  } catch (e) { o.err = String(e.message || e).slice(0, 100); }
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify(o)).run().catch(() => {});
  return { sb: k, c, n: o.n };
}
// 날짜별 [[열차번호, 1 청량리행·0 청량리발, 왕십리 초|null, 청량리 초|null]] — 청량리행은 도착, 청량리발은 청량리에서 마지막으로 본 때
async function sbDays(d, from) {
  const { results } = await d.prepare(`SELECT day, t, v FROM glog WHERE route=?1 AND day>=?2 ORDER BY day, t`).bind(SB_RT, from).all(), D = {};
  for (const r of results || []) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} const M = D[r.day] || (D[r.day] = new Map()); for (const x of a) { if (x[2] === 3) continue; const to = subNm(x[4]) === "청량리" ? 1 : 0, k = (x[0] || "t" + r.t) + "|" + to, o = M.get(k) || M.set(k, [x[0], to, null, null]).get(k), s = x[7] != null ? x[7] : r.t * 60; if (x[1] === "왕십리" && o[2] == null) o[2] = s; if (x[1] === "청량리" && (o[3] == null || !to)) o[3] = s; } }
  for (const M of Object.values(D)) for (const o of M.values()) if (o[1] && o[2] == null && o[3] != null) o[2] = o[3] - 420;   // 왕십리는 청량리 도착 7분 전으로 어림(시간표의 역 사이 시간)
  return Object.fromEntries(Object.entries(D).map(([k, M]) => [k, [...M.values()].filter((o) => o[2] != null || o[3] != null)]));
}
// /subrec — 오늘 호출 수·오류 / /subrec?line=경의중앙선&day= — 열차번호별 「역 도착 시각」 (상태 1 도착을 처음 본 시각, 없으면 처음 본 시각)
async function subRecApi(req, env, url) {
  const d = await db(env); if (!d) return J({ ok: false, error: "no_db" }, 500);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("day") || "") ? url.searchParams.get("day") : kstDay(kstNow());
  const line = String(url.searchParams.get("line") || "");
  if (!line) {
    const c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("subrec:" + day).first();
    const n = await d.prepare(`SELECT route, COUNT(*) AS n FROM glog WHERE day=?1 AND (route>='지하철:' AND route<'지하철;') GROUP BY route`).bind(day).all();
    return J({ ok: true, day, calls: c ? JSON.parse(c.v) : { n: 0 }, cap: (subFull(env) ? +env.SUBREC_DAILY || 560 : 320), sb: JSON.parse(((await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("sbrec:" + day).first()) || {}).v || "null"), lines: String(env.SUBREC_LINES || "1063").split(",").map((x) => SUB_LINE[x.trim()] || x), snaps: n.results || [] });
  }
  const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(day, "지하철:" + line).all();
  const T = new Map();
  for (const r of results || []) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} for (const x of a) {
    const o = T.get(x[0]) || T.set(x[0], { no: x[0], ud: x[3], to: x[4], ex: x[5], st: {} }).get(x[0]);
    const sec = x[7] != null ? x[7] : r.t * 60, cur = o.st[x[1]];
    if (!cur || (x[2] === 1 && cur[1] !== 1) || (x[2] === cur[1] && sec < cur[0])) o.st[x[1]] = [sec, x[2]];
  } }
  const hm = (s) => String(Math.floor(s / 3600) % 24).padStart(2, "0") + ":" + String(Math.floor(s / 60) % 60).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
  const trains = [...T.values()].map((o) => ({ no: o.no, ud: o.ud === 0 ? "상행" : o.ud === 1 ? "하행" : "", to: o.to, ex: o.ex, st: Object.entries(o.st).sort((a, b) => a[1][0] - b[1][0]).map(([k, v]) => [k, hm(v[0]), v[1] === 1 ? "도착" : v[1] === 2 ? "출발" : v[1] === 0 ? "진입" : "전역출발"]) }));
  return J({ ok: true, day, line, snaps: (results || []).length, trains }, 200, "public, max-age=120");
}

// ---- v385: 📊 전철 정시성 — 4분마다 남긴 열차 위치(glog 「지하철:<노선>」)로 「열차번호별 이 역 도착 시각」을 하루 단위로 요약
//   도착 추정: 상태 1(도착) 그 시각 · 0(진입) +30초 · 2(출발) −30초 · 3(전역 출발) +90초 — 믿을 만한 상태 순(1>0>2>3), 같은 상태면 이른 것
//   0~3시 기록은 다음 날 키에 쌓이니 그날 막차까지 붙여요. 요약은 역마다 rtcache subd:<노선>:<역>:<YYYY-MM-DD> = [[열차번호, 상하행, 도착 초, 종착역, 급행]]
const SUBD_PRI = { 1: 0, 0: 1, 2: 2, 3: 3 }, SUBD_ADJ = { 1: 0, 0: 30, 2: -30, 3: 90 };
// ---- s497: ⏸ 대피 찾기를 새로 — 전에는 「같은 역에서 2분 넘게 보인 열차」를 셌는데, 들어오고 나가는 시간까지 정차로 세서 평범한 정차가 섞이고 4분 간격으로 볼 때의 짧은 대피는 놓쳤어요.
//   이제는 ① 그날 열차들로 역 사이 보통 걸리는 시간을 구하고(방향·급행 따로, 가운뎃값) ② 앞뒤로 확인된 두 역 사이가 보통보다 2분 넘게 더 걸린 곳만 남겨요
//   두 역 사이에 역이 여럿이면: 오래 머문 게 보인 역 → 대피선이 있는 역(운영자 확인: 중랑·서빙고·구리·용산·도농·양정·국수·양수·팔당·운길산·신원·양평·아신·원덕·상봉·망우 · 용문은 대부분 시종착이라 뒤 순위, 덕소는 회차가 많아 뒤 순위 · 용산은 승강장 1·2번에서 기다리는 동안 가운데 선로로 서울행 KTX가 지나가는 걸 현장에서 여러 번 확인 · 도심·양원·회기·응봉·한남·옥수·이촌·오빈은 대피선이 없어 뺌) → 앞 역 순으로 고르고 「위치 추정」 표시(4번째 칸 1)
//   청량리는 앞뒤 복선이 비기를 기다리는 역이라 화면에서 「선로 대기」로 따로 보여요. 청량리인지 중랑인지 모르면 「청량리~중랑」으로 남겨요(중랑으로 몰지 않게)
//   상봉·망우는 한 묶음(상봉 3번 승강장으로 들어가 망우 3번에서 기다려요)
//   s505~506 서쪽(운영자가 역마다 승강장·배선도로 확인): 운정·백마는 급행 대피역, 신촌·수색·능곡·금촌은 가능, 월롱은 드묾(목록에 안 넣음). 일산·파주는 선로가 남아도 승강장을 막아 둬서 불가능
const SUB_KM = "문산-48 파주-43.9 월롱-41.7 금촌-37.6 금릉-35.5 운정-31.4 야당-29.5 탄현-27.4 일산-25.6 풍산-23.9 백마-22.3 곡산-20.7 대곡-18.9 능곡-17.3 행신-15.8 강매-14.9 한국항공대-12.4 수색-9.1 디지털미디어시티-8.5 가좌-6.8 홍대입구-5 서강대-3.6 공덕-2.5 효창공원앞-1.5 용산0 이촌1.1 서빙고2.5 한남4.6 옥수6.1 응봉7.9 왕십리9.1 청량리11.4 회기12.8 중랑14.5 상봉15.4 망우16 양원17.6 구리20.7 도농22.5 양정25.5 덕소27.7 도심29.2 팔당33.2 운길산39.1 양수41 신원45.4 국수48 아신51.9 오빈54.7 양평56.9 원덕62.4 용문66.9 지평70".split(" ").map((t) => { const m = /^(.*?)(-?[\d.]+)$/.exec(t); return [m[1], +m[2]]; });
const SUB_IX = new Map(SUB_KM.map((x, i) => [x[0], i])), SUB_SIDE = ["중랑", "서빙고", "구리", "용산", "도농", "양정", "국수", "양수", "팔당", "운길산", "신원", "양평", "아신", "원덕", "망우", "상봉", "덕소", "용문", "운정", "백마", "신촌", "수색", "능곡", "금촌", "청량리"], SUB_NOSIDE = new Set(["효창공원앞", "공덕", "서강대", "홍대입구", "가좌", "디지털미디어시티", "한국항공대", "강매", "행신", "대곡", "곡산", "풍산", "일산", "탄현", "야당", "금릉", "파주", "도심", "양원", "회기", "응봉", "한남", "옥수", "이촌", "오빈"]), subNm = (n) => String(n || "").replace(/\(.*$/, "").replace(/역$/, "").trim();
//   효창공원앞→용산(용문 쪽): 서울역에서 뒤따라온 KTX를 먼저 보내려고 용산에 들어가기 전에 1분 넘게 멈춰요(운영자가 직접 타서 KTX 통과 영상과 「KTX 신호 대기」 안내방송으로 확인) → 「용산 진입 전」(5번째 칸 1)으로 세고, 여기만 1분부터 남겨요(이 구간이 평소보다 길면 거의 대피예요. 1분 반부터는 그대로 세고, 1분~1분 반은 화면에서 KTX 통과가 확인될 때만 써요)
//   poll: 서울시 자료의 시각이 「상태가 바뀐 때」가 아니라 「확인한 때」로 오면 기다리는 도중에 본 시각이 도착으로 잡혀요 → 그 역 앞뒤를 합쳐서 봐요
// s505: 가좌에서 계통이 갈라져요 — 용산역 경유(홍대입구~효창공원앞 지하 구간, 대피선 없음)와 서울역행(신촌~서울, 신촌에서 KTX 등을 먼저 보내요). 선로도 승강장도 달라서 따로 계산해요
//   서울 쪽으로 가는 서울역행은 기지에서 나온 기차와 합쳐지기 전에 기다려요(운영자가 찾은 배선도): 강매→한국항공대 = KTX(고양기지선), 디지털미디어시티→가좌 = 무궁화·새마을 회송(수색객차출발선) → 「○○ 진입 전」으로 세요
const SUB_PRE_M = { "효창공원앞": "용산" }, SUB_PRE_S = { "강매": "한국항공대", "디지털미디어시티": "가좌" }, SUB_PRE_W = { "행신": "능곡", "대곡": "곡산" };   // 문산 쪽: 행신을 지나 두 계통이, 대곡을 지나 서해선(일산까지 같은 선로)이 합쳐져요
const SUB_KM_S = [...SUB_KM.slice(0, SUB_KM.findIndex((x) => x[0] === "가좌") + 1), ["신촌", -4.2], ["서울", -1.6]], SUB_IX_S = new Map(SUB_KM_S.map((x, i) => [x[0], i])), SUB_CM_S = SUB_IX_S.get("디지털미디어시티");
function subWaits(S, DW, from, to, poll) {
  const sl = new Set(); for (const [no, v] of from) if (/^(신촌|서울)$/.test(subNm(v && v[0]))) sl.add(no); for (const [no, v] of to) if (subNm(v) === "서울") sl.add(no); for (const [nm, m] of S) if (/^(신촌|서울)$/.test(subNm(nm))) for (const no of m.keys()) sl.add(no);
  return { ...subWaitsB(S, DW, from, to, poll, SUB_KM, SUB_IX, (no) => !sl.has(no)), ...(sl.size ? subWaitsB(S, DW, from, to, poll, SUB_KM_S, SUB_IX_S, (no) => sl.has(no)) : {}) };
}
function subWaitsB(S, DW, from, to, poll, KM, IX, use) {
  const N = KM.length, T = new Map(), out = {};
  for (const [nm, m] of S) { const i = IX.get(subNm(nm)); if (i == null) continue; for (const [no, v] of m) { if (!use(no) || v[1] === 3 || (poll && v[1] === 2)) continue; (T.get(no) || T.set(no, { ex: v[4] ? 1 : 0, o: [] }).get(no)).o.push([i, v[0], v[1], nm]); } }
  const G = {};
  for (const [no, t] of T) {
    if (t.o.length < 3) continue; t.o.sort((a, b) => a[1] - b[1]);
    let sg = 0; for (let i = 1; i < t.o.length; i++) sg += Math.sign(t.o[i][0] - t.o[i - 1][0]); if (!sg) continue;
    const e = sg > 0, q = []; for (const x of t.o) { const k = e ? x[0] : N - 1 - x[0], l = q[q.length - 1]; if (l && k <= l[0]) continue; if (l && ((KM[l[3]][0] === "상봉" && KM[x[0]][0] === "망우") || (KM[l[3]][0] === "망우" && KM[x[0]][0] === "상봉"))) continue; q.push([k, x[1], x[2], x[0], x[3]]); }
    const g = G[(e ? "e" : "w") + t.ex] || (G[(e ? "e" : "w") + t.ex] = { e, n: 0, P: [] }); g.n++;
    for (let i = 1; i < q.length; i++) if (q[i][1] - q[i - 1][1] < 2400) g.P.push([q[i - 1], q[i], no, i]);
  }
  const base = {}, sb = KM === SUB_KM_S, PRE_E = sb ? SUB_PRE_S : SUB_PRE_M;
  for (const g of Object.values(G).sort((a, b) => b.n - a.n)) {
    // 서울역행 급행은 몇 편 안 돼서, 디지털미디어시티~서울만 완행의 보통 시간과 견줘요
    const PRE = g.e ? PRE_E : SUB_PRE_W, bs = sb && g.n < 8 ? base[g.e] : null; if (bs) g.P = g.P.filter((p) => Math.min(p[0][3], p[1][3]) >= SUB_CM_S);
    if (sb) g.P = g.P.filter((p) => subNm(p[0][4]) !== subNm((from.get(p[2]) || [""])[0]) || p[0][0] > 0);   // 서울역에서 떠나기 전 대기는 빼요
    if (g.n < 8 && !bs) continue;   // 열차가 너무 적으면 보통 시간을 못 구해요
    const km = (k) => KM[g.e ? k : N - 1 - k][1], r = bs ? bs.r : Array.from({ length: N - 1 }, (_, k) => 35 + Math.abs(km(k + 1) - km(k)) * 55), cov = bs ? bs.cov : r.map(() => []);
    if (!bs) g.P.forEach((p) => { for (let k = p[0][0]; k < p[1][0]; k++) cov[k].push(p); });
    const ex = (p) => { let a = 0; for (let k = p[0][0]; k < p[1][0]; k++) a += r[k]; return a; };
    if (!bs) for (let it = 0; it < 14; it++) for (let k = 0; k < N - 1; k++) { if (cov[k].length < 3) continue; const L = cov[k].map((p) => [(p[1][1] - p[0][1]) / ex(p), 1 / (p[1][0] - p[0][0])]).sort((a, b) => a[0] - b[0]), h = L.reduce((a, x) => a + x[1], 0) / 2; let c = 0, m = 1; for (const x of L) { c += x[1]; if (c >= h) { m = x[0]; break; } } r[k] = Math.min(900, Math.max(40, r[k] * Math.pow(m, 0.6))); }
    if (!bs) base[g.e] = { r, cov };
    const used = new Set(), E = g.P.map((p) => p[1][1] - p[0][1] - ex(p));
    for (let pi = 0; pi < g.P.length; pi++) {
      if (used.has(pi)) continue; const p = g.P[pi], [a, , no] = p, nx = g.P[pi + 1], b2 = poll && nx && nx[2] === no && nx[3] === p[3] + 1 && E[pi] > 25 && E[pi + 1] > 25 && E[pi] + E[pi + 1] >= 120 && E[pi + 1] < 1500; let b = p[1], o = E[pi], only = -1;
      if (b2) { o += E[pi + 1]; only = b[0]; b = nx[1]; used.add(pi + 1); }
      if (o < (g.e && KM[a[3]][0] === "효창공원앞" && KM[b[3]][0] === "용산" ? 60 : 120) || o > 1500) continue;
      const cd = []; for (let k = a[0]; k < b[0] + (b[2] === 2 || (poll && only < 0) ? 1 : 0); k++) { if (only >= 0 && k !== only) continue; const i = g.e ? k : N - 1 - k, nm = KM[i][0]; if ((SUB_NOSIDE.has(nm) && !PRE[nm]) || cov[Math.min(k, N - 2)].length < 3 || nm === subNm(from.get(no) && from.get(no)[0]) || nm === subNm(to.get(no))) continue; const w = k === a[0] ? DW.get(no + "|" + a[4]) : k === p[1][0] ? DW.get(no + "|" + p[1][4]) : null; const pre = PRE[nm] ? 1 : 0; cd.push([k, pre ? PRE[nm] : nm, w && w[1] - w[0] >= 150 ? 1 : 0, pre]); }
      if (!cd.length) continue;
      const seen = cd.find((x) => x[2]), c = seen || cd.filter((x) => SUB_SIDE.includes(x[1])).sort((x, y) => SUB_SIDE.indexOf(x[1]) - SUB_SIDE.indexOf(y[1]))[0] || cd[0], two = new Set(cd.map((x) => (x[1] === "망우" ? "상봉" : x[1])));
      let st = a[1]; for (let k = a[0]; k < c[0]; k++) st += r[k];
      (out[no] || (out[no] = [])).push([c[1] === "상봉" || c[1] === "망우" ? "상봉·망우" : c[1] === "중랑" && !seen && cd.some((x) => x[1] === "청량리") ? "청량리~중랑" : c[1], Math.round(st + (c[3] ? r[c[0]] * 0.6 : 0)), Math.round(o), seen || two.size < 2 ? 0 : 1, c[3], null, g.e ? 1 : 0, sb ? 1 : 0]);   // s507: 7번째 칸 용문·서울 쪽 1/문산 쪽 0 · 8번째 칸 서울역행 계통 1 — 어느 역에서 봐도 노선 전체를 볼 수 있게
    }
  }
  return out;
}
// s506: 🚆 전철끼리 앞지르기 — 기다린 역 앞에서는 뒤에 오던 열차가 그 역 다음부터 앞서가면 그 열차를 먼저 보낸 것이에요(백마의 급행 대피). 이미 모은 위치 기록만 써요 → 대피 6번째 칸 [열차번호, 급행 1/0]
function subOver(S, dv) {
  const T = new Map(); for (const [nm, m] of S) { const i = SUB_IX.get(subNm(nm)); if (i == null) continue; for (const [no, v] of m) { if (v[1] === 3) continue; const o = T.get(no) || T.set(no, { ex: v[4] ? 1 : 0, m: new Map(), a: 1e9, z: 0 }).get(no); o.m.set(i, v[0]); if (v[0] < o.a) o.a = v[0]; if (v[0] > o.z) o.z = v[0]; } }
  for (const o of T.values()) { const L = [...o.m].sort((a, b) => a[1] - b[1]); o.e = L.length > 1 ? Math.sign(L[L.length - 1][0] - L[0][0]) : 0; }
  for (const [no, W] of Object.entries(dv)) { const A = T.get(no); if (!A || !A.e) continue;
    for (const w of W) { const at = String(w[0]).split(/[·~]/).map((n) => SUB_IX.get(n)).filter((i) => i != null); if (w[4] || !at.length) continue;
      const lo = Math.min(...at), hi = Math.max(...at), p0 = A.e > 0 ? lo : hi, p1 = A.e > 0 ? hi : lo; let best = null;
      for (const [bn, B] of T) { if (bn === no || B.e !== A.e || B.a > w[1] + w[2] + 900 || B.z < w[1] - 900) continue;
        let u = null, v = null; for (const [i, t] of A.m) { const b = B.m.get(i); if (b == null) continue; if ((i - p0) * A.e <= 0 && (u == null || (i - u[0]) * A.e > 0)) u = [i, b - t]; if ((i - p1) * A.e > 0 && (v == null || (i - v[0]) * A.e < 0)) v = [i, b - t]; }
        if (!u || !v || u[1] < 20 || v[1] > -20) continue; const g = u[1]; if (!best || g < best[2]) best = [bn, B.ex, g]; }
      if (best) w[5] = [best[0], best[1]]; } }
  return dv;
}
async function subDaySum(d, line, day) {
  const nx = kstDay(new Date(Date.parse(day + "T00:00:00Z") + 86400e3));
  const { results } = await d.prepare(`SELECT day, t, v FROM glog WHERE route=?1 AND (day=?2 OR (day=?3 AND t < 180)) ORDER BY day, t`).bind("지하철:" + line, day, nx).all();
  let rp = 0, ch = 0; const LS = new Map(), S = new Map(), DA = new Map(), DW = new Map();   // 역 → 열차번호 → [초, 상태, 상하행, 종착, 급행] · DW: 열차|역 → [처음 본 초, 마지막 본 초]
  for (const r of results || []) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} const add = r.day === nx ? 86400 : 0; if (!add && r.t < 180) continue;   // 그날 0~3시 기록은 전날 막차 몫
    for (const x of a) { const st = x[2]; if (SUBD_PRI[st] == null) continue; let sec = (x[7] != null ? x[7] : r.t * 60); if (add) { if (sec < 12 * 3600) sec += 86400; } else if (sec < 3 * 3600 && r.t > 1200) sec += 86400;   // 자정 넘어 찍힌 23:59대 자료는 그대로
      const lk = LS.get(x[0]); if (lk && lk[0] === x[1] && lk[1] === st && st < 2) { rp++; if (Math.abs(sec - lk[2]) > 30) ch++; } LS.set(x[0], [x[1], st, sec]);   // s497: 같은 상태로 다시 보였을 때 시각이 바뀌는지
      const nm = String(x[1]).replace(/역$/, ""), m = S.get(nm) || S.set(nm, new Map()).get(nm), cur = m.get(x[0]), v = [sec + SUBD_ADJ[st], st, x[3], x[4], x[5]];
      if (st < 2) { const dk = x[0] + "|" + nm, w = DA.get(dk); if (!w) DA.set(dk, [sec, sec]); else { if (sec < w[0]) w[0] = sec; if (sec > w[1]) w[1] = sec; } }
      if (st !== 3) { const dk = x[0] + "|" + nm, w = DW.get(dk); if (!w) DW.set(dk, [sec, sec]); else { if (sec < w[0]) w[0] = sec; if (sec > w[1]) w[1] = sec; } }   // v387: 이 역에 머문 시간(진입·도착·출발을 본 처음~마지막)
      if (!cur || SUBD_PRI[st] < SUBD_PRI[cur[1]] || (st === cur[1] && v[0] < cur[0])) m.set(x[0], v); } }
  // v386: 계통(그날 이 열차를 처음 본 역 = 기록 시작역 > 종착역) · 중랑 통과 시각(대피 분석용: 앞뒤 청량리·상봉이 KTX 정차역)
  const from = new Map(), jr = new Map();
  for (const [nm, m] of S) for (const [no, v] of m) { const f = from.get(no); if (!f || v[0] < f[1]) from.set(no, [nm, v[0]]); if (nm === "중랑") jr.set(no, v[0]); }
  const out = new Map(); for (const [nm, m] of S) out.set(nm, [...m.entries()].map(([no, v]) => [no, v[2], v[0], v[3], v[4], (from.get(no) || [""])[0], jr.has(no) ? jr.get(no) : null]).sort((p, q) => p[2] - q[2]));
  // v387: ⏸ 대피(추정) — 출발역·종착역이 아닌 역에 2분 넘게 머문 경우. 4분마다 본 기록이라 두 번 연달아 같은 역에서 본 경우만 잡혀요(짧은 대피는 놓쳐요)
  const to = new Map(); for (const [, m] of S) for (const [no, v] of m) if (!to.has(no)) to.set(no, String(v[3] || "").replace(/역$/, ""));
  let dv = {}; if (/경의중앙/.test(line)) dv = subOver(S, subWaits(S, rp >= 3 && ch / rp > 0.5 ? DA : DW, from, to, rp >= 3 && ch / rp > 0.5)); else for (const [dk, w] of DW) { const [no, nm] = dk.split("|"); if (w[1] - w[0] < 120 || nm === (from.get(no) || [""])[0] || nm === to.get(no)) continue; (dv[no] || (dv[no] = [])).push([nm, w[0], w[1] - w[0]]); }
  return { n: (results || []).length, out, dv };
}
async function subDayStore(d, line, day) {
  const r = await subDaySum(d, line, day);
  if (!r.n && ((await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(`subdok3:${line}:${day}`).first()) || {}).v === "1") return 0;   // s497: 원본이 정리된 날은 예전 요약을 그대로 둬요
  if (!r.n) { await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, '0') ON CONFLICT(k) DO UPDATE SET at=?2, v='0'`).bind(`subdok9:${line}:${day}`, Date.now()).run().catch(() => {}); return 0; }   // 기록 없는 날도 표시해 두면 다시 안 뒤져요
  const st = [...r.out.entries()].map(([nm, L]) => d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(`subd3:${line}:${nm}:${day}`, Date.now(), JSON.stringify(L)));
  st.push(d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(`subdv9:${line}:${day}`, Date.now(), JSON.stringify(r.dv || {})));
  st.push(d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, '1') ON CONFLICT(k) DO UPDATE SET at=?2`).bind(`subdok9:${line}:${day}`, Date.now()));
  for (let i = 0; i < st.length; i += 40) await d.batch(st.slice(i, i + 40));
  return r.n;
}
// ---- s496: 🚄 경의중앙선과 같은 선로를 쓰는 코레일 기차의 「실제」 역별 도착·출발 — 코레일 지난 운행정보(trn_stn, 다음 날 새벽에 받아요)에서 이 선로의 역만 모아요
//   GET /subkr?days=28 → {ok, days:[날짜], K:{날짜:[[열차번호, 등급, 시발, 종착, 종착역 지연 분|null, [[역, 도착 분, 출발 분, 시간표 분|null]…]]…]}}
const KRSH = ["서울", "행신", "용산", "옥수", "왕십리", "청량리", "상봉", "망우", "덕소", "양평", "용문", "지평", "석불", "일신", "매곡", "양동", "삼산", "서원주", "만종", "횡성", "둔내"], KRSH_ON = new Set(["행신", "옥수", "왕십리", "청량리", "상봉", "망우", "덕소", "양평", "용문"]);
async function subKrApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const nd = Math.min(42, Math.max(3, +url.searchParams.get("days") || 28)), now = kstNow(), from = [kstDay(new Date(now.getTime() - nd * 86400e3)), "2026-12-22"].sort()[1], fy = from.replace(/-/g, "");
  const V = await rtCached(d, "subkr1:" + from + ":" + kstDay(now) + ":" + (now.getUTCHours() / 3 | 0), 3 * 3600e3, async () => {
    const { results } = await d.prepare(`SELECT stn, ymd, v FROM trn_stn WHERE stn IN (${KRSH.map((_, i) => "?" + (i + 2)).join(",")}) AND ymd>=?1`).bind(fy, ...KRSH).all();
    const GR = {}, PT = {}; for (const x of (await d.prepare(`SELECT k, v FROM rtcache WHERE k>=?1 AND k<'kortt2;'`).bind("kortt2:" + from).all()).results || []) { let a = []; try { a = JSON.parse(x.v); } catch (e) {} for (const [no, g, t, , st] of Array.isArray(a) ? a : []) { GR[+no] = g; PT[x.k.slice(7) + "|" + +no + "|" + st] = t; } }
    const M = new Map(); for (const r of results || []) { const day = r.ymd.slice(0, 4) + "-" + r.ymd.slice(4, 6) + "-" + r.ymd.slice(6); let a = []; try { a = JSON.parse(r.v); } catch (e) {} for (const [no, ar, dp, , f, t] of a) { const k = day + "|" + no, o = M.get(k) || M.set(k, { day, no, f, t, s: [], on: 0 }).get(k); o.s.push([r.stn, ar, dp, PT[k + "|" + r.stn] ?? null]); if (KRSH_ON.has(r.stn)) o.on = 1; } }
    const L = [...M.values()].filter((x) => x.on && x.s.length > 1), nos = [...new Set(L.map((x) => String(x.no)))], DL = {};
    for (let i = 0; i < nos.length; i += 80) { const c = nos.slice(i, i + 80); for (const x of (await d.prepare(`SELECT no, ymd, dl FROM trn_day WHERE ymd>=?1 AND no IN (${c.map((_, j) => "?" + (j + 2)).join(",")})`).bind(fy, ...c).all()).results || []) DL[x.ymd + "|" + x.no] = x.dl; }
    const K = {}; for (const x of L) { x.s.sort((p, q) => (p[1] ?? p[2]) - (q[1] ?? q[2])); (K[x.day] || (K[x.day] = [])).push([x.no, GR[x.no] || "", x.f, x.t, DL[x.day.replace(/-/g, "") + "|" + x.no] ?? null, x.s]); }
    for (const a of Object.values(K)) a.sort((p, q) => (p[5][0][2] ?? p[5][0][1]) - (q[5][0][2] ?? q[5][0][1]));
    return { days: Object.keys(K).sort(), K };
  });
  return J({ ok: !V.err, err: V.err, days: V.days || [], K: V.K || {} }, 200, V.err ? "no-store" : "public, max-age=1800");
}
// GET /subpax?stn=신촌 → 역 시간대별 승차·하차(하루 평균, 지난달) — 서울 열린데이터광장 CardSubwayTime(교통카드). 경의중앙선 열차 혼잡도는 공개된 자료가 없어서 「역이 붐비는 시간」으로 대신해요
async function subPaxApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const stn = String(url.searchParams.get("stn") || "").replace(/역$/, "").slice(0, 20); if (!stn) return J({ ok: false, error: "stn" }, 400);
  const V = await rtCached(d, "subpax1", 5 * 86400e3, async () => {
    if (!env.SEOUL_KEY) throw new Error("no_key"); const now = kstNow(); let why = "";
    for (let b = 1; b <= 4; b++) {
      const m = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - b, 1)), ym = m.toISOString().slice(0, 7), nd = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 0)).getUTCDate();
      const j = await getJson(`${SEOUL_BASE(env)}/${env.SEOUL_KEY}/json/CardSubwayTime/1/1000/${ym.replace("-", "")}`), rows = (j && j.CardSubwayTime && j.CardSubwayTime.row) || [];
      if (!rows.length) { why = JSON.stringify(j).slice(0, 80); continue; }
      const S = {}; for (const r of rows) { const ln = String(r.SBWY_ROUT_LN_NM || r.LINE_NUM || ""); if (!/경의|중앙|경원/.test(ln)) continue; const n = String(r.STTN || r.SUB_STA_NM || "").replace(/\(.*$/, "").replace(/역$/, "").trim(), o = S[n] || (S[n] = [Array(24).fill(0), Array(24).fill(0)]); for (const [k, v] of Object.entries(r)) { const q = /^HR_(\d+)_GET_(ON|OFF)_NOPE$/.exec(k); if (q) o[q[2] === "ON" ? 0 : 1][+q[1] % 24] += (+v || 0) / nd; } }
      for (const o of Object.values(S)) for (const a of o) a.forEach((v, i) => { a[i] = Math.round(v); });
      if (Object.keys(S).length && Object.values(S).some((o) => o[0].some((v) => v))) return { ym, S }; why = "칸 이름이 달라요 " + Object.keys(rows[0]).slice(0, 6).join(",");
    }
    throw new Error("자료 없음 " + why);
  });
  const x = V.S && V.S[stn]; return J({ ok: !!x, ym: V.ym || null, on: x ? x[0] : null, off: x ? x[1] : null, why: x ? undefined : String(V.err || "이 역 자료 없음").split(env.SEOUL_KEY || "\u0000").join("***") }, 200, x ? "public, max-age=86400" : "no-store");
}
// GET /subst?line=경의중앙선&stn=서강대&days=28 → {ok, line, stn, days:[{day, has}], today, rec:{열차번호:[[날짜, 도착 초, 상하행, 종착, 급행]...]}}
// ---- s508: ⏱ 도착 예상 — 같은 열차번호가 지난 같은 요일대에 「지금 있는 역 → 이 역」을 가는 데 실제로 걸린 시간(대피까지 들어 있어요)의 가운뎃값을 더해요. 모아 둔 기록만 써서 서울시를 더 부르지 않아요
//   GET /subeta?stn=서강대&nos=K5033,K5035&days=2026-12-22,… → {ok, now, T:{열차번호:{a 지금 역, at 그 역 도착 초, hold 기다린 초, n 비교한 날, eta, lo, hi, w:[[역, 번, 평균 초]] 오는 길 대피, f:[…] 이 역 다음 대피, m 앞 대피를 센 날}}}
async function subEtaApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const line = "경의중앙선", q = url.searchParams, stn = subNm(q.get("stn")), dig = (n) => String(n || "").replace(/\D/g, "").replace(/^0+/, ""), nos = [...new Set(String(q.get("nos") || "").split(",").map(dig).filter(Boolean))].slice(0, 6), now = kstNow(), today = kstDay(now), ns = now.getUTCHours() * 3600 + now.getUTCMinutes() * 60 + now.getUTCSeconds();
  const days = [...new Set(String(q.get("days") || "").split(",").filter((x) => /^\d{4}-\d\d-\d\d$/.test(x) && x < today))].sort().slice(-10);
  if (!stn || !nos.length) return J({ ok: false, error: "arg" }, 400);
  if (ns < 5 * 3600 || days.length < 2) return J({ ok: true, now: ns, T: {} });
  const ck = new Request(`https://cache.durumap/subeta?s=${encodeURIComponent(stn)}&n=${nos.slice().sort().join(".")}&d=${days.length}&t=${today}`); try { const c = await caches.default.match(ck); if (c) return J({ ...(await c.json()), now: ns }, 200, "public, max-age=20"); } catch (e) {}
  const v = await (async () => {
    const { results } = await d.prepare(`SELECT t, v FROM glog WHERE route=?1 AND day=?2 AND t>=?3 ORDER BY t`).bind("지하철:" + line, today, Math.max(180, Math.floor(ns / 60) - 40)).all();
    const L = new Map(), raw = new Map();   // 열차 → {no, 역, 처음 본 초, 마지막 초}
    for (const r of results || []) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} for (const x of a) { raw.set(subNm(x[1]), String(x[1]).replace(/역$/, "")); const k = dig(x[0]); if (!nos.includes(k) || SUBD_PRI[x[2]] == null || x[2] === 3) continue; const sec = (x[7] != null ? x[7] : r.t * 60) + SUBD_ADJ[x[2]], c = L.get(k); if (!c || c.s !== subNm(x[1])) L.set(k, { no: String(x[0]), s: subNm(x[1]), a: sec, z: r.t * 60 }); else { if (sec < c.a) c.a = sec; c.z = r.t * 60; } } }
    const names = [...new Set([stn, ...[...L.values()].map((c) => c.s)])], H = {}, W = {}, key = (n, day) => `subd3:${line}:${n}:${day}`, ks = [];
    for (const day of days) { for (const n of names) { ks.push(key(n, day)); if (raw.has(n) && raw.get(n) !== n) ks.push(key(raw.get(n), day)); } ks.push(`subdv9:${line}:${day}`); }
    for (let i = 0; i < ks.length; i += 80) { const c = ks.slice(i, i + 80); for (const r of ((await d.prepare(`SELECT k, v FROM rtcache WHERE k IN (${c.map((_, j) => "?" + (j + 1)).join(",")})`).bind(...c).all()).results || [])) { let o = null; try { o = JSON.parse(r.v); } catch (e) { continue; } const day = r.k.slice(-10);
      if (r.k.startsWith("subdv9:")) { const m = W[day] = {}; for (const [no, w] of Object.entries(o || {})) if (nos.includes(dig(no))) m[dig(no)] = w; }
      else { const n = subNm(r.k.slice(6 + line.length + 1, -11)), m = (H[day] || (H[day] = {}))[n] || (H[day][n] = {}); for (const x of o || []) { const k = dig(x[0]); if (nos.includes(k) && m[k] == null) m[k] = x[2]; } } } }
    const T = {}, sum = (M, n) => Object.entries(M).filter(([, x]) => x[0] >= 2 && x[0] >= n * 0.4).map(([s, x]) => [s, x[0], Math.round(x[1] / x[0])]).sort((a, b) => b[1] - a[1] || b[2] - a[2]).slice(0, 3);
    for (const k of nos) { const c = L.get(k), D = [], wa = {}, wf = {}; let m = 0;
      for (const day of days) { const h = H[day]; if (!h || !h[stn] || h[stn][k] == null) continue; const b = h[stn][k], a = c && c.s !== stn && h[c.s] ? h[c.s][k] : null, ok = a != null && b - a > 20 && b - a < 7200; m++; if (ok) D.push(b - a);
        for (const w of (W[day] || {})[k] || []) { if (w[2] < (w[4] ? 90 : 120)) continue; const t = w[1] >= b - 45 ? wf : ok && w[1] >= a - 45 ? wa : null; if (!t) continue; const x = t[w[0]] || (t[w[0]] = [0, 0]); x[0]++; x[1] += w[2]; } }
      if (!m) continue; const o = T[k] = { m, f: sum(wf, m) }; if (!c || D.length < 2) continue;
      D.sort((x, y) => x - y); const md = (D[(D.length - 1) >> 1] + D[D.length >> 1]) / 2, hold = c.z - c.a;
      Object.assign(o, { no: c.no, a: c.s, at: Math.round(c.a), hold: Math.round(hold), n: D.length, eta: Math.round(c.a + md), lo: Math.round(c.a + D[0]), hi: Math.round(c.a + D[D.length - 1]), w: sum(wa, D.length) }); }
    return { ok: true, T };
  })();
  try { await caches.default.put(ck, J(v, 200, "public, max-age=40")); } catch (e) {}
  return J({ ...v, now: ns }, 200, "public, max-age=20");
}
async function subStApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const line = String(url.searchParams.get("line") || "경의중앙선"), stn = String(url.searchParams.get("stn") || "").replace(/역$/, "");
  if (!stn) return J({ ok: false, error: "stn" }, 400);
  const nd = Math.min(42, Math.max(7, +url.searchParams.get("days") || 28)), now = kstNow(), today = kstDay(now), out = {}, days = [], dvOut = {};
  let built = 0;
  const okOf = {};
  for (let i = 1; i <= nd; i++) {   // 최근 날부터 요약이 없으면 만들어요(한 번에 기록 있는 날 3일까지)
    const day = kstDay(new Date(now.getTime() - i * 86400e3)), r = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(`subdok9:${line}:${day}`).first();
    if (r) { okOf[day] = r.v !== "0"; continue; }
    const r3 = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(`subdok3:${line}:${day}`).first(); okOf[day] = !!r3 && r3.v === "1";   // s497: 새로 못 만든 날은 예전 도착 요약만 써요
    if (built >= 4 || (r3 && r3.v === "0")) continue;
    const n = await subDayStore(d, line, day).catch(() => 0); if (n) { built++; okOf[day] = true; }
  }
  for (let i = nd; i >= 1; i--) {
    const day = kstDay(new Date(now.getTime() - i * 86400e3));
    if (!okOf[day]) continue;
    // v495: 서울시 자료는 이름이 겹치는 역에 괄호를 붙여요(「신촌(경의중앙선)」·「양평(중앙선)」) → 같은 노선 안에서는 괄호 앞 이름만 같으면 그 역이에요
    const pk = `subd3:${line}:${stn}`, r = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(`${pk}:${day}`).first() || ((await d.prepare(`SELECT k, v FROM rtcache WHERE k>=?1 AND k<?2`).bind(pk + "(", pk + ")").all()).results || []).find((x) => x.k.endsWith(":" + day)) || null;
    days.push(day);
    const rv = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(`subdv9:${line}:${day}`).first().catch(() => null); if (rv) { try { dvOut[day] = JSON.parse(rv.v); } catch (e) {} }
    if (!r) continue;
    for (const [no, ud, sec, to, ex, fr, jr] of JSON.parse(r.v)) (out[no] || (out[no] = [])).push([day, sec, ud, to, ex, fr || "", jr == null ? null : jr]);
  }
  const t = await subDaySum(d, line, today), sNm = (n) => String(n).replace(/\(.*$/, "").trim(), alt = t.out.has(stn) ? stn : [...t.out.keys()].find((n) => sNm(n) === stn), L = (alt && t.out.get(alt)) || [];   // 오늘(진행 중)은 그때그때
  if (t.n) { days.push(today); dvOut[today] = t.dv || {}; for (const [no, ud, sec, to, ex, fr, jr] of L) (out[no] || (out[no] = [])).push([today, sec, ud, to, ex, fr, jr]); }
  if (/중앙/.test(line)) await korTtStore(env, d, today).catch(() => null);
  // v386: 같은 선로를 쓰는 코레일 기차(KTX·ITX·무궁화) 그날 시간표 — 청량리·상봉 기준
  const kor = {}; if (/중앙/.test(line)) for (const dd of days) { const r = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("kortt2:" + dd).first().catch(() => null); if (r) { try { kor[dd] = JSON.parse(r.v); } catch (e) {} } }
  const near = Object.keys(out).length ? undefined : [...t.out.keys()].filter((n) => n.includes(stn.slice(0, 2)));   // 기록이 하나도 없을 때 비슷한 이름(원인 확인용)
  return J({ ok: true, line, stn, today, days, rec: out, kor, dv: dvOut, dvv: 2, sb: /경의중앙/.test(line) ? await sbDays(d, kstDay(new Date(now.getTime() - nd * 86400e3))).catch(() => ({})) : undefined, near, seen: t.out.size }, 200, "public, max-age=300");
}

// ===== v371: 따릉이 잔여·실시간 인구(예보 포함) 기록 ================================
// 둘 다 「지금 값」만 주고 사라져요. 따릉이 대여 이력·생활인구는 나중에 파일로 나오지만, 대여소별 잔여 대수와 서울시 인구 「예보」는 안 남아요
//   따릉이: 15분마다 캠퍼스 주변 25곳 [대여소ID, 자전거 수, 거치대 수] — /now 화면과 같은 저장분을 같이 써서 호출 절약 (4쪽 × 하루 약 80번)
//   인구: 30분마다 [단계, 최소, 최대, 기준 시각, 예보 [[시각, 단계, 최소, 최대]×12]] → 예보가 맞았는지 나중에 채점
const LVL4 = { "여유": 1, "보통": 2, "약간 붐빔": 3, "붐빔": 4 };
async function nowRecTick(env) {
  if (!env.SEOUL_KEY || env.NOWREC === "0") return { skipped: "off" };
  const now = kstNow(), h = now.getUTCHours(), tmin = h * 60 + now.getUTCMinutes();
  if ((h >= 1 && h < 5) || tmin % 15 !== 0) return { skipped: true };
  const d = await db(env); if (!d) return { skipped: "no_db" };
  const day = kstDay(now), out = {};
  try {
    const b = await rtCached(d, "bike", 3 * 60e3, () => nowBike(env));
    const v = (b.st || []).map((x) => [String(x.id), x.bikes, x.racks]);
    if (v.length) {
      await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4)`).bind(day, "따릉이:신촌", tmin, JSON.stringify(v)).run();
      const mk = "bikemeta:" + day.slice(0, 7), m = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(mk).first();
      const M = m ? JSON.parse(m.v) : {}; let ch = false;
      for (const x of b.st || []) if (!M[x.id]) { M[x.id] = [x.n, x.la, x.lo]; ch = true; }
      if (ch) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(mk, Date.now(), JSON.stringify(M)).run();
    }
    out.bike = v.length;
  } catch (e) { out.bike = "err " + String(e.message || e).slice(0, 80); }
  if (tmin % 30 === 0) {
    try {
      const p = await rtCached(d, "ppltn", 5 * 60e3, () => nowPpltn(env));
      for (const a of p.areas || []) {
        const r = [LVL4[a.lvl] || 0, a.min, a.max, String(a.t || "").slice(-5), (a.fcst || []).map((f) => [String(f.t || "").slice(-5), LVL4[f.lvl] || 0, f.min, f.max])];
        await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4)`).bind(day, "인구:" + a.area, tmin, JSON.stringify(r)).run();
      }
      out.ppltn = (p.areas || []).length;
    } catch (e) { out.ppltn = "err " + String(e.message || e).slice(0, 80); }
  }
  return out;
}
// /nowrec?day= — 따릉이 대여소별 하루 그래프용 값과 인구 기록
async function nowRecApi(req, env, url) {
  const d = await db(env); if (!d) return J({ ok: false, error: "no_db" }, 500);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("day") || "") ? url.searchParams.get("day") : kstDay(kstNow());
  const b = (await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route='따릉이:신촌' ORDER BY t`).bind(day).all()).results || [];
  const m = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("bikemeta:" + day.slice(0, 7)).first();
  const M = m ? JSON.parse(m.v) : {}, S = {};
  for (const r of b) for (const x of JSON.parse(r.v)) (S[x[0]] = S[x[0]] || { n: (M[x[0]] || [])[0] || x[0], racks: x[2], s: [] }).s.push([r.t, x[1]]);
  const pp = (await d.prepare(`SELECT route, t, v FROM glog WHERE day=?1 AND (route>='인구:' AND route<'인구;') ORDER BY t`).bind(day).all()).results || [];
  return J({ ok: true, day, bike_snaps: b.length, bike: S, ppltn: pp.map((r) => ({ area: r.route.slice(3), t: r.t, v: JSON.parse(r.v) })) }, 200, "public, max-age=300");
}

// ===== v372: 항공 운항 기록 (예정 vs 실제, 지연 예고가 어떻게 바뀌었나) ======================
// 인천공항(B551177 여객편 운항현황)과 한국공항공사(국내 공항 운항정보)는 「오늘」 편만 보여주고 지나가면 사라져요.
// 30분마다 받아서 편마다 최신 상태(fl_cur)를 두고, 예상 시각·상태·게이트가 바뀔 때만 fl_ev에 한 줄 남겨요 → 편별 지연, 지연 예고의 변천사, 결항 기록
// 호출: 인천 출발·도착 각 1~2쪽 + 공항공사 1~3쪽 ≈ 30분마다 4~7회, 하루 약 200~280회 (공공데이터포털 키 BUS_KEY, 활용신청 필요)
//   주소가 바뀌면 Cloudflare 변수 FL_ICN_DEP / FL_ICN_ARR / FL_KAC 로 덮어써요 · 끄기 FLREC=0
const FL_ICN_DEP = "https://apis.data.go.kr/B551177/StatusOfPassengerFlightsOdp/getPassengerDeparturesOdp";   // v379: 지금 이름(…Odp) 먼저, 안 되면 예전 이름(…DeOdp)
const FL_ICN_ARR = "https://apis.data.go.kr/B551177/StatusOfPassengerFlightsOdp/getPassengerArrivalsOdp";
const FL_KAC = "http://openapi.airport.co.kr/service/rest/FlightStatusList/getFlightStatusList";
const flPick = (o, ks) => { for (const k of ks) if (o[k] != null && String(o[k]).trim() !== "") return String(o[k]).trim(); return ""; };
const flMin = (v, base) => { const t = String(v || "").replace(/\D/g, ""); if (t.length < 4) return null; const hm = t.slice(-4), m = +hm.slice(0, 2) * 60 + +hm.slice(2, 4); if (t.length >= 12 && base) { const dd = t.slice(0, 8); if (dd > base) return m + 1440; if (dd < base) return m - 1440; } return m; };
// v379: 인천공항 — 새 이름(StatusOfPassengerFlightsOdp/…Odp)과 예전 이름(…DeOdp)을 번갈아 시도해요. from_time·to_time·lang은 활용신청 화면의 요청변수.
async function flGetIcn(env, u) {
  const P = { from_time: "0000", to_time: "2400", lang: "K" };
  const alt = /DeOdp/.test(u) ? u.replace(/FlightsDeOdp/, "FlightsOdp").replace(/DeOdp$/, "Odp") : u.replace(/FlightsOdp/, "FlightsDeOdp").replace(/([a-z])Odp$/, "$1DeOdp");
  try { return await flGet(env, u, P); } catch (e) { if (alt === u) throw e; try { return await flGet(env, alt, P); } catch (e2) { throw new Error(String(e.message || e).slice(0, 60) + " / " + String(e2.message || e2).slice(0, 60)); } }
}
async function flGet(env, u, params) {
  const all = []; let page = 1, total = 0;
  do {
    const q = new URLSearchParams({ serviceKey: env.BUS_KEY, type: "json", _type: "json", numOfRows: "1000", pageNo: String(page), ...params });
    const r = await fetch(`${u}?${q}`, { headers: { "User-Agent": "durumap-now/1.0" } });
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) { throw new Error(`JSON 아님(${r.status}): ${t.slice(0, 120)}`); }
    const g = j.OpenAPI_ServiceResponse && j.OpenAPI_ServiceResponse.cmmMsgHeader; if (g) throw new Error(`GW ${g.returnReasonCode || ""} ${g.returnAuthMsg || g.errMsg || ""}`.trim());
    const h = (j.response && j.response.header) || {}; if (h.resultCode && !/^0+$/.test(String(h.resultCode))) throw new Error(`${h.resultCode} ${h.resultMsg || ""}`);
    const b = (j.response && j.response.body) || {}; let it = b.items && (b.items.item || b.items); it = Array.isArray(it) ? it : it ? [it] : [];
    all.push(...it); total = +b.totalCount || all.length; page++;
  } while (all.length < total && page <= 4);
  return all;
}
async function flRows(env, ymd) {   // → [[ap, io, 편명, 예정분, 예상/실제분, 상태, 게이트, 항공사, 상대 공항]]
  const out = [], err = [];
  for (const [io, u] of [["D", env.FL_ICN_DEP || FL_ICN_DEP], ["A", env.FL_ICN_ARR || FL_ICN_ARR]]) {
    try {
      for (const x of await flGetIcn(env, u)) {
        if (/slave/i.test(flPick(x, ["codeshare"]))) continue;   // 공동운항 편은 실제 운항편(master)만
        const f = flPick(x, ["flightId", "flightid", "flightID"]); const sch = flMin(flPick(x, ["scheduleDateTime", "scheduledatetime"]), ymd); if (!f || sch == null) continue;
        out.push(["ICN", io, f, sch, flMin(flPick(x, ["estimatedDateTime", "estimateddatetime"]), ymd), flPick(x, ["remark"]), flPick(x, ["gatenumber", "gateNumber"]), flPick(x, ["airline"]), flPick(x, ["airportCode", "airport"])]);
      }
    } catch (e) { err.push("ICN" + io + " " + String(e.message || e).slice(0, 80)); }
  }
  try {
    for (const x of await flGet(env, env.FL_KAC || FL_KAC, { schDate: ymd })) {
      const io = /^I$|도착/.test(flPick(x, ["io", "IO"])) ? "A" : "D";
      const f = flPick(x, ["airFln", "flightNum"]), sch = flMin(flPick(x, ["std", "scheduleTime"])); if (!f || sch == null) continue;
      const here = flPick(x, io === "D" ? ["boardingEng", "boardingKor", "airport"] : ["arrivedEng", "arrivedKor", "airport"]);
      const there = flPick(x, io === "D" ? ["arrivedEng", "arrivedKor"] : ["boardingEng", "boardingKor"]);
      out.push(["KAC:" + here.slice(0, 12), io, f, sch, flMin(flPick(x, ["etd", "estimatedTime"])), flPick(x, ["rmkKor", "rmkEng", "rmk"]), flPick(x, ["gate"]), flPick(x, ["airlineKorean", "airlineEnglish"]), there.slice(0, 16)]);
    }
  } catch (e) { err.push("KAC " + String(e.message || e).slice(0, 80)); }
  return { rows: out, err };
}
async function flTick(env, force) {
  if (!env.BUS_KEY || env.FLREC === "0") return { skipped: "off" };
  const now = kstNow(), h = now.getUTCHours(), tmin = h * 60 + now.getUTCMinutes();
  if (!force && (tmin % 30 !== 0 || (h >= 2 && h < 5))) return { skipped: true };
  const d = await db(env); if (!d) return { skipped: "no_db" };
  const day = kstDay(now), ymd = day.replace(/-/g, "");
  const { rows, err } = await flRows(env, ymd);
  const cur = new Map(((await d.prepare(`SELECT ap, io, flt, sch, est, rmk, gate FROM fl_cur WHERE day=?1`).bind(day).all()).results || []).map((r) => [r.ap + "|" + r.io + "|" + r.flt + "|" + r.sch, r]));
  const st = []; let nw = 0, ch = 0;
  for (const r of rows) {
    const k = r[0] + "|" + r[1] + "|" + r[2] + "|" + r[3], c = cur.get(k);
    if (!c) { nw++; st.push(d.prepare(`INSERT OR IGNORE INTO fl_cur (day, ap, io, flt, sch, est, rmk, gate, al, other, first_t, upd_t) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)`).bind(day, r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], tmin)); }
    else if (c.est !== r[4] || (c.rmk || "") !== r[5] || (c.gate || "") !== r[6]) { ch++; st.push(d.prepare(`UPDATE fl_cur SET est=?6, rmk=?7, gate=?8, upd_t=?9 WHERE day=?1 AND ap=?2 AND io=?3 AND flt=?4 AND sch=?5`).bind(day, r[0], r[1], r[2], r[3], r[4], r[5], r[6], tmin)); }
    else continue;
    st.push(d.prepare(`INSERT INTO fl_ev (day, ap, io, flt, sch, t, est, rmk, gate) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`).bind(day, r[0], r[1], r[2], r[3], tmin, r[4], r[5], r[6]));
  }
  for (let i = 0; i < st.length; i += 100) await d.batch(st.slice(i, i + 100));
  const res = { at: tmin, got: rows.length, new: nw, changed: ch, err };
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind("flrec:" + day, Date.now(), JSON.stringify(res)).run().catch(() => {});
  return res;
}
// /flight — 오늘 상태 요약(공항별 편수·지연·결항) · ?flt=KE123 편 하나의 변천사 · ?day= · ?raw=1 응답 원본 앞 2개(필드 확인) · ?run=1&key= 지금 한 번
async function flApi(req, env, url) {
  const d = await db(env); if (!d) return J({ ok: false, error: "no_db" }, 500);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("day") || "") ? url.searchParams.get("day") : kstDay(kstNow());
  if (url.searchParams.get("run") && url.searchParams.get("key") === env.ADMIN_KEY) return J({ ok: true, ...(await flTick(env, true)) });
  if (url.searchParams.get("raw")) {
    const c = caches.default, ck = new Request("https://cache.local/flraw1"); const hit = await c.match(ck); if (hit) return hit;
    const one = async (u, p) => { try { const a = await flGet(env, u, p); return { n: a.length, keys: Object.keys(a[0] || {}), sample: a.slice(0, 2) }; } catch (e) { return { err: String(e.message || e) }; } };
    const ymd = day.replace(/-/g, "");
    const r = J({ ok: true, icn_dep: await flGetIcn(env, env.FL_ICN_DEP || FL_ICN_DEP).then((x) => x.slice(0, 3)).catch((e) => ({ err: String(e.message || e) })), kac: await one(env.FL_KAC || FL_KAC, { schDate: ymd }) }, 200, "public, max-age=600");
    await c.put(ck, r.clone()); return r;
  }
  const hm = (m) => m == null ? null : String(Math.floor(((m % 1440) + 1440) % 1440 / 60)).padStart(2, "0") + ":" + String(((m % 60) + 60) % 60).padStart(2, "0");
  const f = String(url.searchParams.get("flt") || "").toUpperCase().replace(/\s/g, "");
  if (f) {
    const cur = (await d.prepare(`SELECT * FROM fl_cur WHERE day=?1 AND flt=?2`).bind(day, f).all()).results || [];
    const ev = (await d.prepare(`SELECT ap, io, sch, t, est, rmk, gate FROM fl_ev WHERE day=?1 AND flt=?2 ORDER BY t`).bind(day, f).all()).results || [];
    return J({ ok: true, day, flt: f, now: cur.map((r) => ({ ap: r.ap, io: r.io, sch: hm(r.sch), est: hm(r.est), late: r.est != null ? r.est - r.sch : null, rmk: r.rmk, gate: r.gate, al: r.al, other: r.other })), history: ev.map((e) => ({ seen: hm(e.t), est: hm(e.est), rmk: e.rmk, gate: e.gate })) }, 200, "public, max-age=120");
  }
  const sum = (await d.prepare(`SELECT ap, io, COUNT(*) AS n, SUM(CASE WHEN rmk LIKE '%결항%' OR rmk LIKE '%CANCEL%' THEN 1 ELSE 0 END) AS cxl, SUM(CASE WHEN est - sch >= 15 THEN 1 ELSE 0 END) AS late15, ROUND(AVG(CASE WHEN est IS NOT NULL THEN est - sch END), 1) AS avg_late FROM fl_cur WHERE day=?1 GROUP BY ap, io ORDER BY n DESC LIMIT 60`).bind(day).all()).results || [];
  const rc = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("flrec:" + day).first();
  return J({ ok: true, day, last: rc ? JSON.parse(rc.v) : null, airports: sum }, 200, "public, max-age=300");
}

// ===== v373: 도착 예정시각 변천사 ========================================
// /etatrend?route=&ord=&min=40 — 그 정류장(순번)의 공식 도착정보가 최근 N분 동안 어떻게 바뀌었나: [[기록 시각(분), 남은 초, 차량ID]] (첫 번째 차)
//   화면은 같은 차가 이어지는 구간에서 「예정 도착 시각 = 기록 시각 + 남은 초」가 밀리는지·당겨지는지·안정적인지를 보여줘요. 외부 호출 0, 60초 저장
async function etaTrendApi(req, env, url) {
  const d = await db(env); if (!d) return J({ ok: false, error: "no_db" }, 500);
  const rt = String(url.searchParams.get("route") || ""), ord = +url.searchParams.get("ord") || 0, mn = Math.min(90, Math.max(10, +url.searchParams.get("min") || 40));
  if (!ord || !recRoutes(env).some((r) => r.name === rt)) return J({ ok: false, error: "params" }, 400);
  const c = caches.default, ck = new Request(`https://cache.local/etatrend1/${encodeURIComponent(rt)}/${ord}/${mn}`); const hit = await c.match(ck); if (hit) return hit;
  const now = kstNow(), day = kstDay(now), tmin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 AND t>=?3 ORDER BY t`).bind(day, rt + "#eta", tmin - mn).all();
  const pts = [];
  for (const r of results || []) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} const x = a.find((y) => y[0] === ord); if (x) pts.push([r.t, x[1], String(x[2] || "").slice(-6)]); }
  const res = J({ ok: true, route: rt, ord, now: tmin, pts }, 200, "public, max-age=60"); await c.put(ck, res.clone()); return res;
}

// ===== v373: 차량 회차 학습 ===============================================
// 차량마다 「노선 끝(마지막 몇 정류장)에서 마지막으로 보인 시각 → 다음 회차 첫 정류장 쪽(순번 1~3)에서 처음 보인 시각」 = 종점 회차 시간.
// 최근 7일 위치 기록으로 시간대별 회차 시간(중앙값·20%·80%)을 배우고(6시간 저장), 지금 종점에 들어간 차들의 다음 기점 출발 시각을 예측해요.
//   /turn?route= → {N, n, hours:{시:[중앙,하위20,상위80,표본]}, wait:[{end:종점 도착(분), lo, mid, hi, v:차량}], near: 곧 종점 들어갈 차 수,
//     v379: fast:[바로 출발할 때 회차 분], vt:{차량:[바로, 전체]}, ht:{시:[바로, 전체]}}
function turnLearn(days) {   // days: [[t, rows]...] per day → 회차 표본 [[종점 시각, 회차 분]]
  let N = 0; for (const D of days) for (const [, a] of D) for (const x of a) if (x[1] > N) N = x[1];
  const endO = Math.max(3, N - 2), out = [];
  for (const D of days) {
    const V = new Map();
    for (const [t, a] of D) for (const x of a) (V.get(x[0]) || V.set(x[0], []).get(x[0])).push([t, x[1]]);
    for (const [veh, seq] of V.entries()) {
      let lastEnd = null, wait1 = null;   // 기점(순번 1)에 서 있는 동안도 보일 수 있어서, 출발은 「순번 2 이상에서 처음 보인 시각」으로 잡아요
      for (let i = 0; i < seq.length; i++) {
        const [t, o] = seq[i];
        if (o >= endO) { lastEnd = t; wait1 = null; }
        else if (lastEnd != null && o <= 1 && seq[i - 1] && (seq[i - 1][1] >= endO || wait1 != null)) wait1 = t;
        else if (lastEnd != null && o >= 2 && o <= 4 && seq[i - 1] && (seq[i - 1][1] >= endO || wait1 != null)) {
          // v379: 회송·휴식 걸러내기 — 순번 2~4를 지난 뒤 앞쪽(순번 o+4 이내)에 8분 넘게 머물면(예: 서대문04 행복하우스) 「바로 운행」이 아니에요.
          //   그땐 머물던 곳을 떠난 시각까지를 회차 시간으로 잡고 rest=1로 표시해요(정류장에 안 서고 지나가는 회송 차 구분)
          let L = t - lastEnd, rest = 0, k = i + 1, stay = t, so = o;
          for (; k < seq.length && seq[k][0] - t <= 90; k++) {
            const [tk, ok] = seq[k];
            if (ok >= o + 5 || ok >= endO) break;
            if (ok !== so) { so = ok; stay = tk; }
            if (tk - stay >= 8) rest = 1;
          }
          if (rest) { const lv = k < seq.length ? seq[k][0] : null; L = lv != null ? lv - lastEnd : null; }
          if (L != null && L > 0 && L <= 120) out.push([lastEnd, L, String(veh), rest]);
          lastEnd = null; wait1 = null; }
        else { lastEnd = null; wait1 = null; }
      }
    }
  }
  return { N, endO, samples: out };
}
function turnStats(samples) {
  const q = (a, p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
  const H = {}; for (const [t, L] of samples) (H[Math.floor(t / 60) % 24] = H[Math.floor(t / 60) % 24] || []).push(L);
  const hours = {}; for (const [h, a] of Object.entries(H)) { a.sort((x, y) => x - y); hours[h] = [q(a, .5), q(a, .2), q(a, .8), a.length]; }
  const all = samples.map((x) => x[1]).sort((x, y) => x - y), runs = samples.filter((x) => !x[3]).map((x) => x[1]).sort((x, y) => x - y);
  // v379: 🔁 바로 출발(쉬지 않고 다시 나감) 판정 — 가장 빠른 축(하위 15%)+3분 안이면 「바로」. 차량별·시간대별 비율도 배워요(2호선 순환·성수행처럼 차마다 다를 수 있어서)
  const fast = runs.length ? q(runs, .15) + 3 : 0, vt = {}, ht = {}, fl = [];
  for (const [t, L, v, rest] of samples) { const th = !rest && L <= fast ? 1 : 0; if (th) fl.push(L); if (v) { const z = vt[v] || (vt[v] = [0, 0]); z[0] += th; z[1]++; } const h = Math.floor(t / 60) % 24, y = ht[h] || (ht[h] = [0, 0]); y[0] += th; y[1]++; }
  fl.sort((x, y) => x - y);
  return { hours, all: all.length ? [q(all, .5), q(all, .2), q(all, .8), all.length] : null, fast: fl.length ? [q(fl, .5), q(fl, .2), q(fl, .8), fl.length] : null, vt, ht };
}
function turnAt(st, t) {   // 그 시각 앞뒤 1시간을 합쳐 표본 5개 이상이면 그 값, 아니면 전체
  const h = Math.floor(t / 60) % 24, pool = [h, (h + 23) % 24, (h + 1) % 24].map((x) => st.hours[x]).filter(Boolean);
  const own = st.hours[h]; if (own && own[3] >= 5) return own;
  const n = pool.reduce((s, x) => s + x[3], 0); if (n >= 5) { const w = (i) => pool.reduce((s, x) => s + x[i] * x[3], 0) / n; return [w(0), w(1), w(2), n]; }
  return st.all;
}
async function turnApi(req, env, url) {
  const d = await db(env); if (!d) return J({ ok: false, error: "no_db" }, 500);
  const rt = String(url.searchParams.get("route") || "");
  if (!recRoutes(env).some((r) => r.name === rt)) return J({ ok: false, error: "route" }, 400);
  const c = caches.default, ck = new Request(`https://cache.local/turn3/${encodeURIComponent(rt)}`); const hit = await c.match(ck); if (hit) return hit;
  const now = kstNow(), day = kstDay(now), tmin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const lk = "turn3:" + rt, lr = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(lk).first();
  let L = null; if (lr && Date.now() - lr.at < 6 * 3600e3) { try { L = JSON.parse(lr.v); } catch (e) {} }
  if (!L) {
    const days = [];
    for (let i = 1; i <= 7; i++) {
      const dd = kstDay(new Date(now.getTime() - i * 86400e3));
      const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(dd, rt).all();
      if (results && results.length) days.push(results.map((r) => { let a = []; try { a = JSON.parse(r.v); } catch (e) {} return [r.t, a]; }));
    }
    const lt = turnLearn(days); L = { N: lt.N, endO: lt.endO, ...turnStats(lt.samples), days: days.length };
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(lk, Date.now(), JSON.stringify(L)).run().catch(() => {});
  }
  const wait = []; let near = 0;
  if (L.N && L.all) {
    const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 AND t>=?3 ORDER BY t`).bind(day, rt, tmin - 150).all();
    const V = new Map();
    for (const r of results || []) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} for (const x of a) (V.get(x[0]) || V.set(x[0], []).get(x[0])).push([r.t, x[1]]); }
    for (const [veh, seq] of V.entries()) {
      seq.veh = veh;
      let last = seq[seq.length - 1];
      let k = seq.length - 1; while (k >= 0 && seq[k][1] <= 1) k--;   // 끝에 기점(순번 1)에서 대기 중인 기록만 있으면 그 앞의 종점 기록을 써요
      if (k >= 0 && k < seq.length - 1 && seq[k][1] >= L.endO) last = seq[k];
      if (last[1] >= L.endO) {   // 종점 근처에서 마지막으로 보였고 그 뒤로 새 회차에서 안 보임
        const st = turnAt(L, last[0]); if (!st) continue;
        const lo = last[0] + st[1], mid = last[0] + st[0], hi = last[0] + st[2];
        if (tmin > hi + 10) continue;   // 한참 지났는데 안 나왔으면 입고·운행 종료로 봐요
        wait.push({ end: last[0], lo: Math.round(lo), mid: Math.round(mid), hi: Math.round(hi), v: String(seq.veh || "") });
      } else if (last[1] >= L.endO - 5 && tmin - last[0] <= 6) near++;
    }
    wait.sort((a, b) => a.mid - b.mid);
  }
  const res = J({ ok: true, route: rt, now: tmin, N: L.N, n: L.all ? L.all[3] : 0, days: L.days, all: L.all, hours: L.hours, wait, near, fast: L.fast || null, vt: L.vt || {}, ht: L.ht || {} }, 200, "public, max-age=60");
  await c.put(ck, res.clone()); return res;
}

// ===== v374: 날씨 「예보 자체」 기록 =========================================
// 과거 관측은 나중에 다시 받을 수 있지만, 그때 발표된 예보는 안 남아요 → 발표마다 저장해서 「며칠 전 예보가 얼마나 맞았나」「강수확률 60%면 실제로 몇 번 왔나」를 채점
//   기상청 단기예보(하루 8번 발표 · 지점당 1회) + 기상청 초단기실황(매시 관측 · 지점당 1회) + Open-Meteo(6시간마다, 키 없음)
//   기본 지점: 신촌·송도 → 하루 약 (8+24)×2 + 4×2 = 72회. 지점 바꾸기: WXPTS = "이름:nx:ny:위도:경도;…" · 끄기 WXREC=0
//   기상청은 공공데이터포털 「기상청_단기예보 조회서비스」 활용신청 필요(키는 BUS_KEY). 안 되면 Open-Meteo만 쌓여요
const WX_DEF = "신촌:59:127:37.5658:126.9386;송도:55:123:37.3826:126.6567";
const wxPts = (env) => String((env && env.WXPTS) || WX_DEF).split(";").map((x) => x.split(":")).filter((x) => x.length >= 5).map((x) => ({ n: x[0], nx: x[1], ny: x[2], la: +x[3], lo: +x[4] })).slice(0, 8);
async function kmaGet(env, op, p) {
  const q = new URLSearchParams({ serviceKey: env.BUS_KEY, numOfRows: "1000", pageNo: "1", dataType: "JSON", ...p });
  const r = await fetch(`https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/${op}?${q}`, { headers: { "User-Agent": "durumap-now/1.0" } });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) { throw new Error(`JSON 아님(${r.status}): ${t.slice(0, 100)}`); }
  const h = (j.response && j.response.header) || {}; if (h.resultCode && h.resultCode !== "00") throw new Error(`${h.resultCode} ${h.resultMsg || ""}`);
  const it = j.response && j.response.body && j.response.body.items && j.response.body.items.item; return Array.isArray(it) ? it : it ? [it] : [];
}
const wxNum = (v) => { const s = String(v ?? ""); if (/강수없음|적설없음/.test(s)) return 0; if (/미만/.test(s)) return 0.5; const m = /-?\d+(\.\d+)?/.exec(s); return m ? +m[0] : null; };
async function wxTick(env, force) {
  if (env.WXREC === "0") return { skipped: "off" };
  const d = await db(env); if (!d) return { skipped: "no_db" };
  const now = kstNow(), h = now.getUTCHours(), mi = now.getUTCMinutes(), ymd = kstDay(now).replace(/-/g, ""), out = [];
  const done = async (k) => !!(await d.prepare(`SELECT 1 AS x FROM rtcache WHERE k=?1`).bind(k).first());
  const mark = (k) => d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, '{}') ON CONFLICT(k) DO UPDATE SET at=?2`).bind(k, Date.now()).run();
  const tries = async (k) => { const r = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(k + "#n").first(); const n = r ? +JSON.parse(r.v).n || 0 : 0; await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k + "#n", Date.now(), JSON.stringify({ n: n + 1 })).run(); return n; };
  // 1) 기상청 단기예보: 02·05·08·11·14·17·20·23시 발표 → 그 시각 12~50분 사이에 받아요
  if (env.BUS_KEY && (force || ([2, 5, 8, 11, 14, 17, 20, 23].includes(h) && mi >= 12 && mi <= 50))) {
    const bh = force ? [23, 20, 17, 14, 11, 8, 5, 2].find((x) => x <= h || (x === 23 && false)) ?? 2 : h;
    const bt = String(bh).padStart(2, "0") + "00", issued = ymd + bt;
    for (const P of wxPts(env)) {
      const k = `wxdone:kma:${P.n}:${issued}`; if (await done(k)) continue; if ((await tries(k)) >= 6) continue;
      try {
        const it = await kmaGet(env, "getVilageFcst", { base_date: ymd, base_time: bt, nx: P.nx, ny: P.ny });
        const H = {}; for (const x of it) { const key = String(x.fcstDate) + String(x.fcstTime).slice(0, 2); (H[key] = H[key] || {})[x.category] = x.fcstValue; }
        // [예보 대상 시각 YYYYMMDDHH, 기온, 강수확률, 강수형태, 1시간 강수mm, 1시간 신적설cm, 하늘상태]
        const v = Object.keys(H).sort().map((k2) => { const o = H[k2]; return [k2, wxNum(o.TMP), wxNum(o.POP), wxNum(o.PTY), wxNum(o.PCP), wxNum(o.SNO), wxNum(o.SKY)]; });
        if (!v.length) throw new Error("empty");
        await d.prepare(`INSERT OR REPLACE INTO wx_fc (src, pt, issued, v) VALUES ('kma', ?1, ?2, ?3)`).bind(P.n, issued, JSON.stringify(v)).run(); await mark(k); out.push([P.n, "kma", v.length]);
      } catch (e) { out.push([P.n, "kma err " + String(e.message || e).slice(0, 80)]); }
    }
  }
  // 2) 기상청 초단기실황(관측): 매시 정각 자료가 40분쯤 나와요 → 42~58분에 받아요
  if (env.BUS_KEY && (force || (mi >= 42 && mi <= 58))) {
    const bt = String(h).padStart(2, "0") + "00", ymdh = ymd + String(h).padStart(2, "0");
    for (const P of wxPts(env)) {
      const k = `wxdone:ob:${P.n}:${ymdh}`; if (await done(k)) continue; if ((await tries(k)) >= 4) continue;
      try {
        const it = await kmaGet(env, "getUltraSrtNcst", { base_date: ymd, base_time: bt, nx: P.nx, ny: P.ny });
        const o = {}; for (const x of it) o[x.category] = x.obsrValue;
        if (o.T1H == null) throw new Error("empty");
        await d.prepare(`INSERT OR REPLACE INTO wx_ob (pt, ymdh, t, rn, pty) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(P.n, ymdh, wxNum(o.T1H), wxNum(o.RN1), wxNum(o.PTY)).run(); await mark(k); out.push([P.n, "ob"]);
      } catch (e) { out.push([P.n, "ob err " + String(e.message || e).slice(0, 80)]); }
    }
  }
  // 3) Open-Meteo: 01·07·13·19시 30분대 (모델 갱신 뒤)
  if (force || ([1, 7, 13, 19].includes(h) && mi >= 30 && mi <= 50)) {
    const issued = ymd + String(h).padStart(2, "0") + "00";
    for (const P of wxPts(env)) {
      const k = `wxdone:om:${P.n}:${issued}`; if (await done(k)) continue; if ((await tries(k)) >= 4) continue;
      try {
        const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${P.la}&longitude=${P.lo}&hourly=temperature_2m,precipitation_probability,precipitation,snowfall,weather_code&forecast_days=4&timezone=Asia%2FSeoul`);
        const j = await r.json(), H = j.hourly || {}; if (!H.time) throw new Error("empty");
        const v = H.time.map((t, i) => [t.replace(/\D/g, "").slice(0, 10), H.temperature_2m[i], H.precipitation_probability ? H.precipitation_probability[i] : null, H.weather_code[i], H.precipitation[i], H.snowfall[i], null]).filter((x) => x[0] >= issued.slice(0, 10));
        await d.prepare(`INSERT OR REPLACE INTO wx_fc (src, pt, issued, v) VALUES ('om', ?1, ?2, ?3)`).bind(P.n, issued, JSON.stringify(v)).run(); await mark(k); out.push([P.n, "om", v.length]);
      } catch (e) { out.push([P.n, "om err " + String(e.message || e).slice(0, 80)]); }
    }
  }
  if (out.length) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('wxlast', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify({ at: h * 60 + mi, out })).run().catch(() => {});
  return { out };
}
// /wxfc?pt=신촌&date=YYYY-MM-DD — 그 날 매시 관측과, 그 시각을 겨냥했던 예보들(몇 시간 전 발표였나)
// /wxfc?pt=신촌&score=14 — 최근 N일 채점: 발표 후 경과 시간대별 기온 오차, 강수확률 구간별 실제 비 온 비율(기상청·Open-Meteo)
// /wxfc?run=1&key= — 지금 한 번(관리자)
async function wxApi(req, env, url) {
  const d = await db(env); if (!d) return J({ ok: false, error: "no_db" }, 500);
  if (url.searchParams.get("run") && url.searchParams.get("key") === env.ADMIN_KEY) return J({ ok: true, ...(await wxTick(env, true)) });
  const pt = String(url.searchParams.get("pt") || wxPts(env)[0].n);
  const hrs = (a, b) => (Date.UTC(+b.slice(0, 4), +b.slice(4, 6) - 1, +b.slice(6, 8), +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(4, 6) - 1, +a.slice(6, 8), +a.slice(8, 10))) / 3600e3;
  const sc = +url.searchParams.get("score") || 0;
  if (sc) {
    const from = kstDay(new Date(kstNow().getTime() - Math.min(60, sc) * 86400e3)).replace(/-/g, "");
    const ob = new Map(((await d.prepare(`SELECT ymdh, t, rn, pty FROM wx_ob WHERE pt=?1 AND ymdh>=?2`).bind(pt, from + "00").all()).results || []).map((r) => [r.ymdh, r]));
    const fc = (await d.prepare(`SELECT src, issued, v FROM wx_fc WHERE pt=?1 AND issued>=?2`).bind(pt, from + "0000").all()).results || [];
    const S = {};
    for (const f of fc) { let v = []; try { v = JSON.parse(f.v); } catch (e) {} const iss = f.issued.slice(0, 10);
      for (const x of v) { const o = ob.get(x[0]); if (!o) continue; const L = hrs(iss, x[0]); if (L < 0) continue; const lb = L < 24 ? "0-24h" : L < 48 ? "24-48h" : "48h+";
        const s = (S[f.src] = S[f.src] || { t: {}, pop: {} }); if (x[1] != null && o.t != null) { const a = (s.t[lb] = s.t[lb] || [0, 0, 0]); a[0] += Math.abs(x[1] - o.t); a[1] += x[1] - o.t; a[2]++; }
        if (x[2] != null) { const b = Math.min(100, Math.round(x[2] / 10) * 10), a = (s.pop[b] = s.pop[b] || [0, 0]); a[1]++; if ((o.rn || 0) > 0 || (o.pty || 0) > 0) a[0]++; } } }
    const fmt = (s) => ({ temp: Object.fromEntries(Object.entries(s.t).map(([k, a]) => [k, { mae: +(a[0] / a[2]).toFixed(2), bias: +(a[1] / a[2]).toFixed(2), n: a[2] }])), pop: Object.fromEntries(Object.entries(s.pop).sort((a, b) => a[0] - b[0]).map(([k, a]) => [k + "%", { rained: a[0], n: a[1], rate: +(a[0] / a[1]).toFixed(2) }])) });
    return J({ ok: true, pt, days: sc, obs_hours: ob.size, note: "temp: 발표 후 경과시간별 평균 절대오차·치우침(+면 예보가 높음) / pop: 강수확률 구간별 실제로 비·눈이 온 비율 (Open-Meteo 강수확률은 모델값)", kma: S.kma ? fmt(S.kma) : null, om: S.om ? fmt(S.om) : null }, 200, "public, max-age=900");
  }
  const date = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("date") || "") ? url.searchParams.get("date") : kstDay(kstNow());
  const ymd = date.replace(/-/g, "");
  const ob = (await d.prepare(`SELECT ymdh, t, rn, pty FROM wx_ob WHERE pt=?1 AND ymdh LIKE ?2 ORDER BY ymdh`).bind(pt, ymd + "%").all()).results || [];
  const fc = (await d.prepare(`SELECT src, issued, v FROM wx_fc WHERE pt=?1 AND issued>=?2 AND issued<=?3 ORDER BY issued`).bind(pt, kstDay(new Date(Date.parse(date + "T00:00:00Z") - 3 * 86400e3)).replace(/-/g, "") + "0000", ymd + "2359").all()).results || [];
  const hours = {};
  for (let hh = 0; hh < 24; hh++) { const k = ymd + String(hh).padStart(2, "0"); const o = ob.find((r) => r.ymdh === k); hours[String(hh).padStart(2, "0")] = { obs: o ? { t: o.t, rn: o.rn, pty: o.pty } : null, fc: [] }; }
  for (const f of fc) { let v = []; try { v = JSON.parse(f.v); } catch (e) {} for (const x of v) if (String(x[0]).startsWith(ymd)) hours[String(x[0]).slice(8, 10)].fc.push({ src: f.src, issued: f.issued, lead: hrs(f.issued.slice(0, 10), x[0]), t: x[1], pop: x[2], pty: x[3], mm: x[4], sno: x[5] }); }
  const last = await d.prepare(`SELECT v FROM rtcache WHERE k='wxlast'`).first();
  return J({ ok: true, pt, date, points: wxPts(env).map((p) => p.n), last: last ? JSON.parse(last.v) : null, hours }, 200, "public, max-age=600");
}

// ===== v377: 🏪 상가(상권)정보 — 소상공인시장진흥공단(공공데이터포털 파일, 분기 갱신, 공공누리) =====================
// OSM에 가게가 비는 곳(특히 캠퍼스 밖·수도권 밖)을 검색·지도에 「보여주기만」 해요. OSM에 옮겨 넣지 않아요.
//   올리기: GitHub Actions '상가정보 올리기'가 파일을 읽어 POST /storeup (X-Admin-Key) 로 1,000곳씩 → 다 올린 뒤 /storeclean 으로 예전 분기 지우기
//   칸(gk) = 위도·경도 0.02°(약 2km) 격자. 조회 /stores?b=남,서,북,동 (최대 600곳) · 검색 /stores?q=이름&lat=&lng= (주변 약 10km)
const ST_G = 50, stGk = (y, x) => Math.floor(y * ST_G) + "_" + Math.floor(x * ST_G);
async function storeUpApi(req, env, url) {
  if (req.headers.get("X-Admin-Key") !== env.ADMIN_KEY || !env.ADMIN_KEY) return J({ ok: false, error: "auth" }, 403);
  const d = await db(env); if (!d) return NO_DB();
  if (url.pathname === "/storeclean") {   // 지금 분기(q)가 아닌 줄을 5,000개씩 지워요 — 0이 될 때까지 여러 번
    const q = String(url.searchParams.get("q") || ""); if (!/^\d{4}Q\d$/.test(q)) return J({ ok: false, error: "q" }, 400);
    const r = await d.prepare(`DELETE FROM st_poi WHERE rowid IN (SELECT rowid FROM st_poi WHERE q != ?1 LIMIT 5000)`).bind(q).run();
    const left = await d.prepare(`SELECT COUNT(*) AS n FROM st_poi WHERE q != ?1`).bind(q).first();
    if (!left.n) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('stmeta', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify({ q, at: kstDay() })).run();
    return J({ ok: true, deleted: r.meta && r.meta.changes, left: left.n });
  }
  const j = await req.json().catch(() => null); if (!j || !/^\d{4}Q\d$/.test(j.q || "") || !Array.isArray(j.rows)) return J({ ok: false, error: "body" }, 400);
  const st = [];
  for (const r of j.rows.slice(0, 1000)) {   // [id, 이름, 대분류, 소분류, 층, 도로명주소, 위도, 경도]
    const y = +r[6], x = +r[7]; if (!(y > 33 && y < 39 && x > 124 && x < 132) || !r[0] || !r[1]) continue;
    st.push(d.prepare(`INSERT INTO st_poi (id, q, gk, nm, c1, c3, fl, ad, y, x) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT(id) DO UPDATE SET q=?2, gk=?3, nm=?4, c1=?5, c3=?6, fl=?7, ad=?8, y=?9, x=?10`)
      .bind(String(r[0]).slice(0, 30), j.q, stGk(y, x), String(r[1]).slice(0, 80), String(r[2] || "").slice(0, 20), String(r[3] || "").slice(0, 40), String(r[4] || "").slice(0, 10), String(r[5] || "").slice(0, 120), Math.round(y * 1e6) / 1e6, Math.round(x * 1e6) / 1e6));
  }
  for (let i = 0; i < st.length; i += 100) await d.batch(st.slice(i, i + 100));
  return J({ ok: true, n: st.length });
}
async function storesApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const meta = await d.prepare(`SELECT v FROM rtcache WHERE k='stmeta'`).first(), M = meta ? JSON.parse(meta.v) : null;
  const pick = `id, nm, c1, c3, fl, ad, y, x`, rows = (r) => (r.results || []).map((o) => [o.id, o.nm, o.c1, o.c3, o.fl, o.ad, o.y, o.x]);
  const q = String(url.searchParams.get("q") || "").trim().slice(0, 30);
  if (q) {
    if (q.length < 2) return J({ ok: true, meta: M, items: [] });
    const la = +url.searchParams.get("lat"), lo = +url.searchParams.get("lng"); if (!(la > 33 && lo > 124)) return J({ ok: false, error: "near" }, 400);
    const gy = Math.floor(la * ST_G), gx = Math.floor(lo * ST_G), ks = []; for (let a = -3; a <= 3; a++) for (let b = -3; b <= 3; b++) ks.push((gy + a) + "_" + (gx + b));
    const r = await d.prepare(`SELECT ${pick} FROM st_poi WHERE gk IN (${ks.map((_, i) => "?" + (i + 2)).join(",")}) AND nm LIKE ?1 LIMIT 60`).bind("%" + q.replace(/[%_]/g, "") + "%", ...ks).all();
    const it = rows(r).sort((p2, q2) => Math.hypot(p2[6] - la, (p2[7] - lo) * 0.8) - Math.hypot(q2[6] - la, (q2[7] - lo) * 0.8)).slice(0, 20);
    return J({ ok: true, meta: M, items: it }, 200, "public, max-age=600");
  }
  const b = String(url.searchParams.get("b") || "").split(",").map(Number); if (b.length !== 4 || b.some((v) => !isFinite(v))) return J({ ok: false, error: "b" }, 400);
  const [s0, w0, n0, e0] = b; if ((n0 - s0) * (e0 - w0) > 0.0016) return J({ ok: true, meta: M, items: [], tooBig: true });   // 약 4km×4km 넘으면 안 줘요
  const ks = []; for (let a = Math.floor(s0 * ST_G); a <= Math.floor(n0 * ST_G); a++) for (let c = Math.floor(w0 * ST_G); c <= Math.floor(e0 * ST_G); c++) ks.push(a + "_" + c);
  const r = await d.prepare(`SELECT ${pick} FROM st_poi WHERE gk IN (${ks.map((_, i) => "?" + (i + 5)).join(",")}) AND y BETWEEN ?1 AND ?2 AND x BETWEEN ?3 AND ?4 LIMIT 600`).bind(s0, n0, w0, e0, ...ks).all();
  return J({ ok: true, meta: M, items: rows(r) }, 200, "public, max-age=1800");
}

// ===== v378: 🟡 카카오 로컬 키워드 장소 검색 (실시간 중계 · 저장 안 함) ==========================
// 카카오 운영정책: 다른 지도와 함께 써도 되지만 응답을 저장·재사용하면 안 돼요 → 이 서버는 캐시·DB 저장을 하지 않고 그대로 넘겨요(응답 헤더 no-store).
// 카카오 결과로 네이버 등 다른 지도 링크를 만들면 안 돼서, 화면은 카카오맵 링크(place_url)만 써요. 키: Cloudflare Secret KAKAO_REST_KEY
//   GET /kplace?q=검색어&x=경도&y=위도 → {ok, items:[[이름, 업종, 주소, 위도, 경도, 카카오맵 주소]]}. 하루 상한 KPLACE_DAILY(기본 20000)
async function kplaceApi(req, env, url) {
  if (!env.KAKAO_REST_KEY) return J({ ok: false, error: "no_key", items: [] }, 200);
  const q = String(url.searchParams.get("q") || "").trim().slice(0, 40); if (q.length < 2) return J({ ok: true, items: [] });
  const x = +url.searchParams.get("x"), y = +url.searchParams.get("y");
  const d = await db(env);
  if (d) { const ck = "kpcnt:" + kstDay(), c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first(), n = c ? +JSON.parse(c.v).n || 0 : 0;
    if (n >= (+env.KPLACE_DAILY || 20000)) return J({ ok: false, error: "quota", items: [] }, 200);
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: n + 1 })).run().catch(() => {}); }   // 호출 횟수만 세요(결과는 저장 안 함)
  const p = new URLSearchParams({ query: q, size: "10", sort: "accuracy" });
  if (x > 124 && x < 132 && y > 33 && y < 39) { p.set("x", String(x)); p.set("y", String(y)); }
  const r = await fetch("https://dapi.kakao.com/v2/local/search/keyword.json?" + p, { headers: { Authorization: "KakaoAK " + String(env.KAKAO_REST_KEY).trim() } });
  if (!r.ok) return J({ ok: false, error: "kakao_" + r.status, items: [] }, 200);
  const j = await r.json().catch(() => null);
  const items = ((j && j.documents) || []).map((o) => [o.place_name, String(o.category_name || "").split(">").pop().trim(), o.road_address_name || o.address_name || "", +o.y, +o.x, o.place_url || ""]);
  return new Response(JSON.stringify({ ok: true, items }), { headers: { ...CORS, "Cache-Control": "no-store" } });
}
async function rsCollect(env) {
  if (!env.BUS_KEY) return; const d = await db(env); if (!d) return;
  const day = kstDay(kstNow()), ck = "rscol:" + day; let used = 0;
  try { const r = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first(); used = +(JSON.parse((r && r.v) || "{}").n || 0); } catch (e) {}
  if (used >= RS_DAY_CAP) return;
  const c0 = await d.prepare(`SELECT COUNT(*) AS n FROM rs_job`).first();
  if (!c0 || !c0.n) { const st = d.prepare(`INSERT OR IGNORE INTO rs_job (sgg, st, page) VALUES (?1, 'todo', 0)`); for (let i = 0; i < RS_SGG.length; i += 50) await d.batch(RS_SGG.slice(i, i + 50).map((g) => st.bind(g))); }
  const { results: jobs } = await d.prepare(`SELECT sgg, page, tries FROM rs_job WHERE st='todo' OR (st='err' AND tries<3) ORDER BY st DESC, sgg LIMIT ?1`).bind(Math.min(RS_PER_TICK, RS_DAY_CAP - used)).all();
  if (!jobs || !jobs.length) return;
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: used + jobs.length })).run().catch(() => {});
  const find = (o) => { const S = [o]; while (S.length) { const x = S.shift(); if (Array.isArray(x) && x.length && x[0] && typeof x[0] === "object" && !Array.isArray(x[0])) return x; if (x && typeof x === "object") Object.values(x).forEach((y) => S.push(y)); } return []; };
  const deep = (o, k) => { const S = [o], kl = k.toLowerCase(); while (S.length) { const x = S.shift(); if (x && typeof x === "object") { const kk = Object.keys(x).find((z) => z.toLowerCase() === kl); if (kk && typeof x[kk] !== "object") return x[kk]; Object.values(x).forEach((y) => S.push(y)); } } return null; };
  for (const J0 of jobs) {
    const g = J0.sgg, page = (J0.page || 0) + 1;
    const P = new URLSearchParams({ pageNo: String(page), numOfRows: "1000", dataType: "JSON", opr_ymd: RS_YMD, ctpv_cd: g.slice(0, 2), sgg_cd: g });
    try {
      const r = await fetch(`https://apis.data.go.kr/1613000/BusRoutespecificStopInformation/getBusRoutespecificStopInformation?serviceKey=${encodeURIComponent(env.BUS_KEY)}&${P}`, { headers: { Accept: "application/json" } });
      const j = JSON.parse(await r.text()), total = +(deep(j, "totalCount") || 0), items = find(j);
      const st = d.prepare(`INSERT OR REPLACE INTO rs_stop (rte_id, seq, rte_no, rte_nm, sttn_id, sttn_nm, sgg, emd, mns) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`);
      const rows = items.filter((x) => x.rte_id && x.sttn_seq != null).map((x) => st.bind(String(x.rte_id), +x.sttn_seq, String(x.rte_no ?? ""), String(x.rte_nm ?? ""), String(x.sttn_id ?? ""), String(x.sttn_nm ?? ""), String(x.sgg_cd ?? g), String(x.emd_cd ?? ""), String(x.trfc_mns_se_cd ?? "")));
      for (let i = 0; i < rows.length; i += 100) await d.batch(rows.slice(i, i + 100));
      if (!total) { await d.prepare(`UPDATE rs_job SET st='zero', total=0, at=?2 WHERE sgg=?1`).bind(g, Date.now()).run(); if (!g.endsWith("0")) await d.prepare(`INSERT OR IGNORE INTO rs_job (sgg, st, page) VALUES (?1, 'todo', 0)`).bind(g.slice(0, 4) + "0").run(); continue; }
      await d.prepare(`UPDATE rs_job SET st=?2, page=?3, total=?4, at=?5 WHERE sgg=?1`).bind(g, page * 1000 >= total ? "done" : "todo", page, total, Date.now()).run();
    } catch (e) { await d.prepare(`UPDATE rs_job SET st='err', tries=tries+1, at=?2 WHERE sgg=?1`).bind(g, Date.now()).run().catch(() => {}); }
  }
}
async function rsColApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const day = kstDay(kstNow()); let used = 0; try { const r = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("rscol:" + day).first(); used = +(JSON.parse((r && r.v) || "{}").n || 0); } catch (e) {}
  const { results: by } = await d.prepare(`SELECT st, COUNT(*) AS n, SUM(total) AS rows FROM rs_job GROUP BY st`).all();
  const n = await d.prepare(`SELECT COUNT(*) AS rows, COUNT(DISTINCT rte_id) AS routes, COUNT(DISTINCT sttn_id) AS stops FROM rs_stop`).first();
  const { results: errs } = await d.prepare(`SELECT sgg, tries FROM rs_job WHERE st='err' LIMIT 20`).all();
  const { results: smp } = await d.prepare(`SELECT rte_id, rte_no, seq, sttn_id, sttn_nm, sgg FROM rs_stop ORDER BY RANDOM() LIMIT 8`).all();
  return J({ ok: true, 기준일: RS_YMD, 오늘호출: used, 표본: smp || [], 하루한도: RS_DAY_CAP, 작업: Object.fromEntries((by || []).map((x) => [x.st, { 곳: x.n, 줄: x.rows }])), 쌓인줄: n && n.rows, 노선수: n && n.routes, 정류장수: n && n.stops, 오류: errs || [] }, 200, "no-store");
}
// v363: GET /rsdump?after=노선ID&lim=20000 → 노선ID·순번 순서로 rs_stop 내보내기(GitHub Actions가 노선망 파일을 만들 때 씀). 공개 자료라 키 없이
async function rsDumpApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const after = String(url.searchParams.get("after") || ""), lim = Math.max(100, Math.min(20000, +url.searchParams.get("lim") || 20000));
  const { results } = await d.prepare(`SELECT rte_id, seq, rte_no, rte_nm, sttn_id, sttn_nm, sgg, mns FROM rs_stop WHERE rte_id IN (SELECT DISTINCT rte_id FROM rs_stop WHERE rte_id > ?1 ORDER BY rte_id LIMIT ?2) ORDER BY rte_id, seq`).bind(after, Math.max(1, Math.floor(lim / 40))).all();
  const rows = (results || []).map((x) => [x.rte_id, x.seq, x.rte_no, x.rte_nm, x.sttn_id, x.sttn_nm, x.sgg, x.mns]);
  return J({ ok: true, n: rows.length, next: rows.length ? rows[rows.length - 1][0] : null, rows }, 200, "no-store");
}
// ---- v333: 📈 정류장 통계 — 모든 노선을 기록하는 정류장의 최근 N일 도착(차량번호 끝 4자리로 한 대씩) → 노선별 하루 도착 수·실제 배차(중앙값·90%)·평균 대기·첫차/막차, 시간대별 도착 수
//   GET /stopstat?ars=g22162&days=14 → {ok, ars, nm, days, routes:[{no, n, perDay, hw, hw90, wait, first, last, h:{시:[도착 수/일, 배차 중앙값]}}], h:{시: 도착 수/일}}
function stPasses(rows) {
  const best = new Map(), nop = new Map(), out = [];
  const flush = (k, b) => { if (b && b[1] <= 600) out.push([k, Math.round(b[0] * 10) / 10]); };
  for (const r of rows) {
    let a = []; try { a = JSON.parse(r.v); } catch (e) {}
    for (const x of a) {
      const no = String(x[0] || "").replace(/\s/g, "");
      for (const [si, pi] of [[2, 4], [5, 7]]) {
        const sec = +x[si], pl = String(x[pi] || "");
        if (no && si === 2 && !/^\d{4}$/.test(pl) && sec >= 0 && sec <= 1800) {   // v375: 차량 번호가 없는 기록(서울 정류장 옛 기록)은 첫 번째 차의 남은 초가 크게 다시 늘어나는 순간을 「한 대 지나감」으로 봐요
          const k = no + "|?", c = nop.get(k);
          if (c && (sec > c[1] + 150 || r.t - c[2] > 8)) { flush(k + c[2], c); nop.delete(k); }
          const c2 = nop.get(k); if (!c2) nop.set(k, [r.t + sec / 60, sec, r.t]); else { c2[2] = r.t; if (sec <= c2[1]) { c2[0] = r.t + sec / 60; c2[1] = sec; } }
          continue;
        }
        if (!no || !/^\d{4}$/.test(pl) || !(sec >= 0) || sec > 1800) continue;
        const k = no + "|" + pl, est = r.t + sec / 60, b = best.get(k);
        if (b && (r.t - b[2] > 8 || Math.abs(est - b[0]) > 15)) { flush(k, b); best.delete(k); }
        const c = best.get(k);
        if (!c) best.set(k, [est, sec, r.t]); else { c[2] = r.t; if (sec < c[1]) { c[0] = est; c[1] = sec; } }
      }
    }
  }
  for (const [k, b] of best) flush(k, b);
  for (const [k, b] of nop) flush(k + b[2], b);
  return out;
}
// ---- v376: 노선 기록으로 만드는 정류장 통계 — 정류장 단위로는 안 모으지만, 서는 노선이 모두 위치 기록 노선인 곳(연대앞.세브란스병원 등)
//   GET /rstopstat?r=서대문03:5,서대문04:7&days=14&nm= → /stopstat과 같은 모양. 차량별로 순번이 k 앞에서 k 이상으로 넘어간 순간(사이 보간)을 그 정류장 통과로 봐요. 외부 호출 0
function rsPassDay(rows, k) {
  const V = new Map(), out = [];
  for (const r of rows) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} for (const x of a) (V.get(x[0]) || V.set(x[0], []).get(x[0])).push([r.t, +x[1]]); }
  for (const seq of V.values()) {
    for (let i = 1; i < seq.length; i++) {
      const [t1, o1] = seq[i - 1], [t2, o2] = seq[i];
      if (o1 < k && o2 >= k && o2 - o1 <= 8 && t2 - t1 <= 14) out.push(o2 === o1 ? t2 : t1 + (t2 - t1) * (k - o1) / (o2 - o1));
    }
  }
  return out.sort((a, b) => a - b);
}
function stAgg(dayArrs) {   // dayArrs: [{노선: [통과 분...]}...] → /stopstat 모양
  const R = new Map(), H = {}; let used = 0;
  for (const arr of dayArrs) {
    if (!arr || !Object.keys(arr).length) continue; used++;
    for (const [no, L] of Object.entries(arr)) {
      if (!L.length) continue;
      const o = R.get(no) || R.set(no, { n: 0, hw: [], first: [], last: [], hh: {}, hc: {} }).get(no);
      o.n += L.length; o.first.push(L[0]); o.last.push(L[L.length - 1]);
      for (let k = 0; k < L.length; k++) { const h = String(Math.floor(L[k] / 60) % 24); o.hc[h] = (o.hc[h] || 0) + 1; H[h] = (H[h] || 0) + 1; if (k) { const g = L[k] - L[k - 1]; if (g > 0.5 && g <= 120) { o.hw.push(g); (o.hh[h] || (o.hh[h] = [])).push(g); } } }
    }
  }
  const q = (a, p) => { if (!a.length) return null; const s2 = [...a].sort((x, y) => x - y); return Math.round(s2[Math.min(s2.length - 1, Math.floor((s2.length - 1) * p))] * 10) / 10; };
  const hm = (m) => m == null ? "" : `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(Math.round(m % 60)).padStart(2, "0")}`;
  const routes = [...R.entries()].map(([no, o]) => {
    const mean = o.hw.length ? o.hw.reduce((a, b) => a + b, 0) / o.hw.length : 0, m2 = o.hw.length ? o.hw.reduce((a, b) => a + b * b, 0) / o.hw.length : 0;
    const h = {}; for (const k of Object.keys(o.hc)) h[k] = [Math.round(o.hc[k] / Math.max(1, used) * 10) / 10, q(o.hh[k] || [], 0.5)];
    return { no, n: o.n, perDay: Math.round(o.n / Math.max(1, used) * 10) / 10, hw: q(o.hw, 0.5), hw90: q(o.hw, 0.9), wait: mean ? Math.round(m2 / (2 * mean) * 10) / 10 : null, first: hm(q(o.first, 0.5)), last: hm(q(o.last, 0.5)), h };
  }).filter((x) => x.n >= 3).sort((a, b) => b.perDay - a.perDay);
  const Hd = {}; for (const k of Object.keys(H)) Hd[k] = Math.round(H[k] / Math.max(1, used) * 10) / 10;
  return { days: used, routes, h: Hd };
}
async function rStopStatApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const names = new Set(recRoutes(env).map((r) => r.name));
  const RQ = String(url.searchParams.get("r") || "").split(",").map((x) => { const i = x.lastIndexOf(":"); return [x.slice(0, i), +x.slice(i + 1)]; }).filter(([n, k]) => names.has(n) && k > 1).slice(0, 8);
  if (!RQ.length) return J({ ok: false, error: "r" }, 400);
  const days = Math.max(1, Math.min(28, +url.searchParams.get("days") || 14)), now = kstNow(), today = kstDay(now);
  const c = caches.default, ck = new Request("https://cache.local/rstop1/" + encodeURIComponent(RQ.map((x) => x.join(":")).join(",")) + "/" + days); const hit = await c.match(ck); if (hit) return hit;
  const dayArrs = [];
  for (let i = 0; i < days; i++) {
    const day = kstDay(new Date(now.getTime() - i * 86400e3)), arr = {};
    for (const [rn, k] of RQ) {
      const kk = `rsst:${rn}:${k}:${day}`; let L = null;
      if (day < today) { const r0 = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(kk).first(); if (r0) { try { L = JSON.parse(r0.v); } catch (e) {} } }
      if (!L) {
        const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(day, rn).all();
        L = results && results.length ? rsPassDay(results, k).map((x) => Math.round(x * 10) / 10) : [];
        if (day < today) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(kk, Date.now(), JSON.stringify(L)).run().catch(() => {});
      }
      if (L.length) arr[rn.replace(/^인천(?=[\dM])/, "")] = L;
    }
    dayArrs.push(arr);
  }
  const res = J({ ok: true, nm: String(url.searchParams.get("nm") || "").slice(0, 40), src: "route", ...stAgg(dayArrs) }, 200, "public, max-age=600");
  await c.put(ck, res.clone()); return res;
}
// v385: 정류장 기록 하루치 → {노선번호: [도착 분...]} (지난 날은 한 번만 계산해 sstat2:에 저장)
async function stopDayArr(d, ars, day, today) {
  const ck = `sstat2:${ars}:${day}`;
  const c = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(ck).first();
  if (c && (day < today || Date.now() - c.at < 10 * 60e3)) { try { return JSON.parse(c.v); } catch (e) {} }
  const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(day, "@" + ars).all();
  if (!results || !results.length) return null;
  const by = {}; for (const [k, t] of stPasses(results)) { const no = k.split("|")[0]; (by[no] || (by[no] = [])).push(t); }
  for (const no in by) by[no].sort((a, b) => a - b);
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify(by)).run().catch(() => {});
  return by;
}
// ---- v385: 📊 정류장 기록으로 만든 노선별 예상시간표 — 기록 정류장(STOPS)이면 노선 기록이 없어도 「요일별 예상 도착 시각」
//   GET /stoptt?ars=13149&no=7734&days=28 → {ok, cats:{wk|sat|sun:{days, t:[[예상분, 가장 이른, 가장 늦은, 며칠]...]}}}
//   같은 회차 묶기 = 날마다 3분 안 도착끼리(bus_archive.py make_slots와 같은 방식) · 절반 넘는 날에 나온 회차만 · 오늘은 빼요(아직 안 끝나서)
function ttSlotsJs(byday) {
  const med = (a) => { const s2 = [...a].sort((x, y) => x - y), m = s2.length >> 1; return s2.length % 2 ? s2[m] : (s2[m - 1] + s2[m]) / 2; };
  const slots = [];
  for (const ds of Object.keys(byday).sort((a, b) => byday[b].length - byday[a].length)) for (const t of byday[ds]) {
    let best = null;
    for (const sl of slots) { if (ds in sl.d) continue; const df = Math.abs(sl.t - t); if (df <= 3 && (!best || df < Math.abs(best.t - t))) best = sl; }
    if (best) { best.d[ds] = t; best.t = med(Object.values(best.d)); } else slots.push({ t, d: { [ds]: t } });
  }
  const nd = Object.keys(byday).length, need = nd === 1 ? 1 : Math.max(2, Math.ceil(nd / 2));   // v463: 하루뿐이면 그날 시각을 참고용으로
  return slots.map((sl) => { const v = Object.values(sl.d); return [Math.round(med(v) * 10) / 10, Math.min(...v), Math.max(...v), v.length]; }).filter((x) => x[3] >= need).sort((a, b) => a[0] - b[0]);
}
async function stopTTApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const ars = String(url.searchParams.get("ars") || "").replace(/[^\dgt-]/g, "").slice(0, 12), no = String(url.searchParams.get("no") || "").slice(0, 20);
  if (!stopPtsOf(env).some((x) => x.ars === ars) || !no) return J({ ok: false, error: "ars" }, 400);
  const days = Math.max(7, Math.min(42, +url.searchParams.get("days") || 28)), now = kstNow(), today = kstDay(now);
  const cats = { wk: {}, sat: {}, sun: {} };
  for (let i = 1; i <= days; i++) {
    const dd = new Date(now.getTime() - i * 86400e3), day = kstDay(dd);
    const arr = await stopDayArr(d, ars, day, today);
    if (!arr || !Object.keys(arr).length) continue;
    cats[dayCat(Date.parse(day + "T12:00:00+09:00"))][day] = arr[no] || [];   // v463: 평일 공휴일(성탄절 등)은 일요일·공휴일로
  }
  const out = {};
  for (const [c, byday] of Object.entries(cats)) { const n = Object.keys(byday).length; out[c] = { days: n, t: n >= 1 ? ttSlotsJs(byday) : [] }; }
  if (!out.sat.days && out.sun.days) out.sat = { ...out.sun, pool: "sun" };   // v463: 토요일 기록이 없으면 일요일·공휴일 기록으로
  return J({ ok: true, ars, no, cats: out }, 200, "public, max-age=3600");
}
async function stopStatApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const ars = String(url.searchParams.get("ars") || "").replace(/[^\dg]/g, "").slice(0, 8);
  const P = stopPtsOf(env).find((x) => x.ars === ars);
  if (!P) return J({ ok: false, error: "ars" }, 400);
  const days = Math.max(1, Math.min(28, +url.searchParams.get("days") || 14)), now = kstNow(), today = kstDay(now);
  const R = new Map(), H = {}; let used = 0;
  for (let i = 0; i < days; i++) {
    const day = kstDay(new Date(now.getTime() - i * 86400e3));
    const arr = await stopDayArr(d, ars, day, today);
    if (!arr || !Object.keys(arr).length) continue;
    used++;
    for (const [no, L] of Object.entries(arr)) {
      const o = R.get(no) || R.set(no, { n: 0, hw: [], first: [], last: [], hh: {}, hc: {} }).get(no);
      o.n += L.length; o.first.push(L[0]); o.last.push(L[L.length - 1]);
      for (let k = 0; k < L.length; k++) {
        const h = String(Math.floor(L[k] / 60) % 24); o.hc[h] = (o.hc[h] || 0) + 1; H[h] = (H[h] || 0) + 1;
        if (k) { const g = L[k] - L[k - 1]; if (g > 0.5 && g <= 120) { o.hw.push(g); (o.hh[h] || (o.hh[h] = [])).push(g); } }
      }
    }
  }
  const q = (a, p) => { if (!a.length) return null; const s2 = [...a].sort((x, y) => x - y); return Math.round(s2[Math.min(s2.length - 1, Math.floor((s2.length - 1) * p))] * 10) / 10; };
  const hm = (m) => m == null ? "" : `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(Math.round(m % 60)).padStart(2, "0")}`;
  const routes = [...R.entries()].map(([no, o]) => {
    const mean = o.hw.length ? o.hw.reduce((a, b) => a + b, 0) / o.hw.length : 0, m2 = o.hw.length ? o.hw.reduce((a, b) => a + b * b, 0) / o.hw.length : 0;
    const h = {}; for (const k of Object.keys(o.hc)) h[k] = [Math.round(o.hc[k] / Math.max(1, used) * 10) / 10, q(o.hh[k] || [], 0.5)];
    return { no, n: o.n, perDay: Math.round(o.n / Math.max(1, used) * 10) / 10, hw: q(o.hw, 0.5), hw90: q(o.hw, 0.9), wait: mean ? Math.round(m2 / (2 * mean) * 10) / 10 : null, first: hm(q(o.first, 0.5)), last: hm(q(o.last, 0.5)), h };
  }).filter((x) => x.n >= 3).sort((a, b) => b.perDay - a.perDay);
  const Hd = {}; for (const k of Object.keys(H)) Hd[k] = Math.round(H[k] / Math.max(1, used) * 10) / 10;
  return J({ ok: true, ars, nm: P.n, days: used, routes, h: Hd }, 200, "public, max-age=600");
}
// ---- v331: 🔗 거점 정류장 사이 구간 실측(차량번호 매칭) — 모든 노선을 기록하는 정류장 두 곳에서 「같은 노선·같은 차(번호 끝 4자리)」가 지난 시각을 이어
//   노선과 상관없이 그 사이 소요를 얻어요(KCC사옥 → 매헌, 양재 → 논현, 국가인권위 → 서울시청 → 서울역 등). 외부 호출 없음, 정류장 기록(D1)만 읽어요
//   도착 시각 = 그 차가 「첫 번째 차」로 잡힌 기록 중 남은 시간이 가장 짧았던 기록의 (기록 시각 + 남은 초). 지난 날은 하루 단위로 한 번만 계산해 저장
//   GET /stopseg?g=gn|dt|sc&days=7 → {ok, pairs:[{a, an, b, bn, n, med, p10, p90, h:{시:[중앙값, n]}}], days}
const SSEG_G = { gn: /사당|KCC|매헌|양재|논현/, dt: /국가인권위|서울시청|서울역버스환승/, sc: /연세대|신촌오거리|연희|한성화교|자연사|홍대입구/ };
function ssegDay(rowsBy, names) {
  const pass = new Map();   // 정류장 → [[키, 도착분], ...]
  for (const [st, rows] of rowsBy) {
    const best = new Map();   // 키(노선|차4) → 진행 중 [도착 추정, 최소 남은초, 마지막 기록분]
    const out = [];
    const flush = (k, b) => { if (b && b[1] <= 600) out.push([k, Math.round(b[0] * 10) / 10]); };
    for (const r of rows) {
      let a = []; try { a = JSON.parse(r.v); } catch (e) {}
      for (const x of a) {
        const no = String(x[0] || "").replace(/\s/g, "");
        for (const [si, pi] of [[2, 4], [5, 7]]) {
          const sec = +x[si], pl = String(x[pi] || "");
          if (!no || !/^\d{4}$/.test(pl) || !(sec >= 0) || sec > 1800) continue;
          const k = no + "|" + pl, est = r.t + sec / 60, b = best.get(k);
          if (b && (r.t - b[2] > 8 || Math.abs(est - b[0]) > 15)) { flush(k, b); best.delete(k); }
          const c = best.get(k);
          if (!c) best.set(k, [est, sec, r.t]); else { c[2] = r.t; if (sec < c[1]) { c[0] = est; c[1] = sec; } }
        }
      }
    }
    for (const [k, b] of best) flush(k, b);
    pass.set(st, out);
  }
  const res = {};   // "A>B" → {시: [분...]}
  const sts = [...pass.keys()];
  for (const A of sts) for (const B of sts) {
    if (A === B || names.get(A) === names.get(B)) continue;
    const PB = new Map(); for (const [k, t] of pass.get(B)) (PB.get(k) || PB.set(k, []).get(k)).push(t);
    for (const [k, ta] of pass.get(A)) {
      const L = PB.get(k); if (!L) continue;
      let tb = null; for (const t of L) if (t > ta + 0.3 && t - ta <= 60 && (tb == null || t < tb)) tb = t;
      if (tb == null) continue;
      const h = String(Math.floor(ta / 60) % 24), key = A + ">" + B, o = res[key] || (res[key] = {});
      (o[h] || (o[h] = [])).push(Math.round((tb - ta) * 10) / 10);
    }
  }
  return res;
}
async function stopSegApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const g = String(url.searchParams.get("g") || "gn"), re = SSEG_G[g];
  if (!re) return J({ ok: false, error: "g" }, 400);
  const days = Math.max(1, Math.min(14, +url.searchParams.get("days") || 7));
  const pts = stopPtsOf(env).filter((P) => P.ars && re.test(P.n)), names = new Map(pts.map((P) => ["@" + P.ars, P.n]));
  if (pts.length < 2) return J({ ok: true, pairs: [], days: 0 });
  const now = kstNow(), today = kstDay(now), agg = {};
  let used = 0;
  for (let i = 0; i < days; i++) {
    const day = kstDay(new Date(now.getTime() - i * 86400e3)), ck = `sseg:${g}:${day}`;
    let res = null;
    const c = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(ck).first();
    if (c && (day < today || Date.now() - c.at < 10 * 60e3)) { try { res = JSON.parse(c.v); } catch (e) {} }
    if (!res) {
      const rowsBy = new Map();
      for (const P of pts) {
        const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(day, "@" + P.ars).all();
        if (results && results.length) rowsBy.set("@" + P.ars, results);
      }
      if (!rowsBy.size) continue;
      res = ssegDay(rowsBy, names);
      await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify(res)).run().catch(() => {});
    }
    used++;
    for (const [key, H] of Object.entries(res)) { const o = agg[key] || (agg[key] = {}); for (const [h, L] of Object.entries(H)) (o[h] || (o[h] = [])).push(...L); }
  }
  const q = (a, p) => a[Math.min(a.length - 1, Math.floor((a.length - 1) * p))];
  const pairs = Object.entries(agg).map(([key, H]) => {
    const [a, b] = key.split(">"), all = Object.values(H).flat().sort((x, y) => x - y);
    const h = {}; for (const [hh, L] of Object.entries(H)) { L.sort((x, y) => x - y); if (L.length >= 2) h[hh] = [q(L, 0.5), L.length]; }
    return { a: a.slice(1), an: names.get(a), b: b.slice(1), bn: names.get(b), n: all.length, med: q(all, 0.5), p10: q(all, 0.1), p90: q(all, 0.9), h };
  }).filter((x) => x.n >= 5 && x.med <= 45).sort((x, y) => y.n - x.n);
  return J({ ok: true, g, days: used, pairs }, 200, "public, max-age=600");
}
// GET /stoplist → 정류장 단위 기록 목록(백업 봇·사이트용)
async function stopListApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  let out = [];
  try { out = (await stopList(env, d)).map((x) => ({ ars: x.ars, nm: x.nm, src: x.src || "seoul", pt: x.pt, iv: x.iv })); } catch (e) {}
  const e = await d.prepare(`SELECT at, v FROM rtcache WHERE k='serr'`).first();
  // v258: 정류장별 노선 수(서울·경기·인천) — 같은 이름(서울·경기 번호 둘 다 넣은 곳)은 합쳐서 셉니다. 예약·심야·출퇴근 노선도 따로 한 개로 세요
  const mr = (await d.prepare(`SELECT k, v FROM rtcache WHERE (k>='smeta:' AND k<'smeta;')`).all()).results || [], MM = new Map(mr.map((r) => { try { return [r.k.slice(6), JSON.parse(r.v)]; } catch (x) { return [r.k.slice(6), {}]; } }));
  const byNm = new Map();
  for (const x of out) { const m = MM.get(x.ars) || {}, g = byNm.get(x.nm) || { nm: x.nm, ars: [], iv: x.iv, R: {} }; g.ars.push(x.ars); g.iv = Math.min(g.iv, x.iv); for (const [nm, v] of Object.entries(m)) if (!g.R[nm] || g.R[nm] === "서울") g.R[nm] = v[0]; byNm.set(x.nm, g); x.routes = Object.keys(m).length; }
  for (const g of byNm.values()) for (const nm of Object.keys(g.R)) { const m = /^(.*[\d)])([가-힣]{2,3})$/.exec(nm); if (m && !/^(출근|퇴근|예약|심야)$/.test(m[2]) && g.R[m[1]] && g.R[m[1]] === g.R[nm]) delete g.R[m[1]]; }   // v474
  const summary = [...byNm.values()].map((g) => { const c = { 서울: 0, 경기: 0, 인천: 0, 지방: 0 }, L = { 서울: [], 경기: [], 인천: [], 지방: [] }; for (const [nm, rg] of Object.entries(g.R)) { c[rg] = (c[rg] || 0) + 1; (L[rg] = L[rg] || []).push(nm); } for (const k in L) L[k].sort((a, b) => a.localeCompare(b, "ko", { numeric: true })); return { 정류장: g.nm, 번호: g.ars.join(","), 간격분: g.iv, 합계: Object.keys(g.R).length, ...c, 노선: L }; });
  return J({ ok: true, perDay: out.reduce((a, x) => a + (x.iv === 4 ? 300 : 600), 0), summary, stops: out, err: e ? { at: new Date(e.at + 9 * 3600e3).toISOString().slice(0, 16), ...JSON.parse(e.v) } : null }, 200, "public, max-age=300");
}
// ---- v232: 🔎 수도권 민자·경전철 시간표/실시간 전수조사 — /subprobe?g=1~4 (역 4곳씩: 서버 한 번 실행 한도 때문)
//   역마다 ① 서울시 실시간 도착 ② 서울시 시간표 ③ 국토부(TAGO) 지하철 시간표가 되는지 확인해요. ODsay는 하루 한도 때문에 안 불러요
const PROBE = [
  [["신분당선", "1077", "양재시민의숲(매헌)"], ["신분당선", "1077", "판교"], ["우이신설선", "1092", "북한산우이"], ["신림선", "1094", "관악산"]],
  [["김포골드라인", "", "구래"], ["의정부경전철", "", "발곡"], ["용인경전철", "", "전대·에버랜드"], ["인천1호선", "", "인천시청"]],
  [["인천2호선", "", "인천시청"], ["서해선", "1093", "원시"], ["경강선", "1081", "이매"], ["GTX-A", "1032", "동탄"]],
  [["공항철도", "1065", "계양"], ["9호선", "1009", "신논현"], ["수인분당선", "1075", "고색"], ["경춘선", "1067", "가평"]],
];
async function subProbeApi(req, env, url) {
  const g = Math.max(1, Math.min(PROBE.length, +url.searchParams.get("g") || 1)), out = [];
  const call = async (fn, q) => { const u = new URL("https://x/" + "?" + new URLSearchParams(q)); try { return await (await fn(req, env, u)).json(); } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 80) }; } };
  const n = (a) => (a && a.length) || 0;
  for (const [ln, code, st] of PROBE[g - 1]) {
    const o = { 노선: ln, 역: st };
    const rt = await call(subwayApi, { st, line: code });
    o.서울실시간 = rt.trains && rt.trains.length ? `됨 ${rt.trains.length}대` : `없음${rt.rtErr ? " (" + String(rt.rtErr).slice(0, 40) + ")" : ""}`;
    if (code) { const tt = await call(subwayApi, { st, line: code, tt: "1", week: "1" }); o.서울시간표 = tt.tt && (n(tt.tt.up) || n(tt.tt.down)) ? `됨 ${n(tt.tt.up)}/${n(tt.tt.down)}편` : `없음${tt.tt && tt.tt.err ? " (" + String(tt.tt.err).slice(0, 50) + ")" : ""}`; } else o.서울시간표 = "노선 코드 없음";
    const ts = await call(tsubApi, { st, ln, rg: "cap", week: "1" });
    o.TAGO시간표 = ts.ok && ts.tt ? `됨 ${n(ts.tt.up)}/${n(ts.tt.down)}편 (${ts.upW || ""}↔${ts.dnW || ""})` : `없음 (${ts.error || ""}${ts.lines ? " 후보:" + ts.lines.join("·") : ""}${ts.why ? " " + String(ts.why).slice(0, 60) : ""})`;
    out.push(o);
  }
  return J({ ok: true, g, of: PROBE.length, 결과: out }, 200, "no-store");
}
async function odsidApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.ODSAY_KEY) return J({ ok: false, error: "no_key" }, 200);
  const n = String(url.searchParams.get("n") || "").replace(/\s*\(.*?\)\s*/g, "").replace(/역$/, "").replace(/[^0-9A-Za-z가-힣·]/g, "").slice(0, 20);   // v232: 괄호 떼고
  if (!n) return J({ ok: false, error: "n" }, 400);
  const r = await rtCached(d, "odsid:" + n, 90 * 86400e3, async () => {
    const day = kstDay(), ck = "odcnt:" + day, cap = +env.ODSAY_DAILY || 28;
    const c = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first();
    const used = c ? +JSON.parse(c.v).n || 0 : 0;
    if (used >= cap) throw new Error("quota");
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ n: used + 1 })).run();
    const res = await fetch(`https://api.odsay.com/v1/api/searchStation?stationName=${encodeURIComponent(n)}&stationClass=2&apiKey=${encodeURIComponent(env.ODSAY_KEY)}`, { headers: { Referer: "https://durumap.com/", Origin: "https://durumap.com" } });
    const j = await res.json();
    if (j && j.error) throw new Error("odsay " + JSON.stringify(j.error).slice(0, 100));
    const L = ((j.result && j.result.station) || []).map((x) => ({ sid: +x.stationID || 0, n: String(x.stationName || ""), ln: String(x.laneName || ""), x: +x.x || 0, y: +x.y || 0 })).filter((x) => x.sid);
    return { st: L };
  });
  if (r.err && !r.st) return J({ ok: false, error: /quota/.test(r.err) ? "quota" : "odsid", why: r.err }, 200);
  return J({ ok: true, st: r.st || [] }, 200, "public, max-age=86400");
}
// v95: 버스 노선 번호 검색 — 서울(서울시 노선정보) + 경기(경기도 노선) + 지방(TAGO, 화면에 보이는 도시 c=코드 최대 3곳). 하루 저장
async function routeSearchApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const q = String(url.searchParams.get("q") || "").replace(/[^0-9A-Za-z가-힣\-]/g, "").slice(0, 12).toUpperCase();
  if (!q || !/\d/.test(q)) return J({ ok: true, q, routes: [] }, 200, "public, max-age=3600");
  const cities = String(url.searchParams.get("c") || "").split(",").map((x) => x.replace(/\D/g, "")).filter(Boolean).slice(0, 3);
  const nq = q.toUpperCase();
  const pick = (list) => list.filter((r) => r.no && r.no.toUpperCase().includes(nq));
  const jobs = [
    rtCached(d, "rs1:" + nq, 86400e3, async () => ({ r: (await call(env, "busRouteInfo/getBusRouteList", { strSrch: q })).filter((x) => x && x.busRouteId)
      .map((x) => ({ src: "seoul", rid: String(x.busRouteId), no: String(x.busRouteNm || ""), type: RT_TYPE[x.routeType] || "", a: String(x.stStationNm || ""), b: String(x.edStationNm || ""), reg: "서울", f: hhmm(x.firstBusTm), l: hhmm(x.lastBusTm), term: +x.term || 0 })) })),
    rtCached(d, "rs2:" + nq, 86400e3, async () => ({ r: rowsOf(await gg(env, "busrouteservice/v2/getBusRouteListv2", { keyword: q }), "routeId")
      .map((x) => ({ src: "gg", rid: String(x.routeId), no: String(x.routeName || ""), type: String(x.routeTypeName || "").replace(/버스$/, "").replace(/좌석|직행좌석/, "광역"), a: String(x.startStationName || ""), b: String(x.endStationName || ""), reg: String(x.regionName || "경기") })) })),
    ...cities.map((c) => rtCached(d, "rs3:" + c + ":" + nq, 86400e3, async () => ({ r: rowsOf(await tagoAny(env, "BusRouteInfoInqireService/getRouteNoList", { cityCode: c, routeNo: q, numOfRows: "50" }), "routeid")
      .map((x) => ({ src: "tago", city: c, rid: String(x.routeid), no: String(x.routeno || ""), type: String(x.routetp || "").replace(/버스$/, ""), a: String(x.startnodenm || ""), b: String(x.endnodenm || ""), reg: CITY_NM[c] || "", f: hhmm(x.startvehicletime), l: hhmm(x.endvehicletime) })) }))),
  ];
  const res = await Promise.all(jobs.map((p) => p.catch(() => ({ r: [] }))));
  const seen = new Set(), out = [];
  for (const x of res.flatMap((r) => pick(r.r || []))) {
    const k = x.src === "tago" ? x.city + ":" + x.rid : x.src === "gg" ? "g" + x.rid : "s" + x.rid;
    if (seen.has(k)) continue; seen.add(k); out.push(x);
  }
  // 같은 번호가 서울·경기 둘 다 있으면: 경기·인천 버스는 경기도 정보를, 나머지는 서울시 정보를 남겨요
  const ggNo = new Set(out.filter((x) => x.src === "gg").map((x) => x.no)), seNo = new Map(out.filter((x) => x.src === "seoul").map((x) => [x.no, x]));
  const fin = out.filter((x) => x.src === "seoul" ? !(ggNo.has(x.no) && /경기|인천/.test(x.type)) : x.src === "gg" ? !(seNo.has(x.no) && !/경기|인천/.test(seNo.get(x.no).type)) : true);
  out.length = 0; out.push(...fin);
  // 번호가 정확히 같은 것 → 짧은 번호 순
  out.sort((x, y) => (y.no.toUpperCase() === nq) - (x.no.toUpperCase() === nq) || x.no.length - y.no.length || x.no.localeCompare(y.no));
  return J({ ok: true, q, routes: out.slice(0, 30) }, 200, "public, max-age=3600");
}
// v95: 초정밀버스 노선 경유지(따라가기용) — 누가 버스를 누를 때만, 노선별 7일 저장
async function kbusRouteApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const cd = (url.searchParams.get("cd") || "").replace(/\D/g, "").slice(0, 10);
  const rid = (url.searchParams.get("rid") || "").replace(/[^\w-]/g, "").slice(0, 30);
  if (cd.length !== 10 || !rid) return J({ ok: false, error: "param" }, 400);
  const K = encodeURIComponent(env.BUS_KEY || "");
  const r = await rtCached(d, "krs2:" + cd + ":" + rid, 7 * 86400e3, async () => {
    if (!env.BUS_KEY) throw new Error("no_key");
    const get = (p, n, withRid) => getJson(`https://apis.data.go.kr/B551982/rte/ps_info?serviceKey=${K}&type=JSON&numOfRows=${n}&pageNo=${p}&stdgCd=${cd}${withRid ? "&rteId=" + encodeURIComponent(rid) : ""}`);
    let rows = [], tot = 0, code = "", keys = [];
    const scan = async (withRid, n, maxP) => {
      for (let p = 1; p <= maxP; p++) {
        const j = await get(p, n, withRid).catch(() => null);
        code = String((j && j.header && j.header.resultCode) || (j && j.response && j.response.header && j.response.header.resultCode) || code);
        const rr = rowsOf(j, "rteId"); if (!rr.length) break;
        if (!keys.length) keys = Object.keys(rr[0]).slice(0, 20);
        tot = +(j && j.body && j.body.totalCount) || tot;
        rows = rows.concat(rr.filter((x) => String(x.rteId) === rid));
        if (p * n >= tot) break;
      }
    };
    await scan(true, 1000, 2);                 // ① 노선 ID로 바로 물어보기
    if (!rows.length) await scan(false, 5000, 8);   // ② 안 되면 지역 전체를 훑어서 이 노선만 골라내기
    const pick = (x, re, not) => { const k = Object.keys(x).find((k) => re.test(k) && !(not && not.test(k))); return k ? x[k] : ""; };
    // 고양 기준 칸 이름: bstaNm · bstaLat · bstaLot · bstaSn · drcGbnCd(방향)
    const st = rows.map((x) => ({ n: String(pick(x, /Nm$/i, /lclgv|rte/i) || ""), y: +pick(x, /lat$/i), x: +pick(x, /(lot|lon|lng)$/i), s: +pick(x, /(Sn|Seq|Ord|Odr)$/i) || 0, d: String(x.drcGbnCd || "") }))
      .filter((p) => p.y && p.x).sort((a, b) => a.d.localeCompare(b.d) || a.s - b.s);
    if (!st.length) throw new Error(`empty code=${code} tot=${tot} rows=${rows.length} keys=${keys.join("|")}`);   // 빈 결과는 저장하지 않아요
    return { st, keys };
  });
  if (r.err && !r.st) return J({ ok: false, error: "kbusr", why: r.err }, 502);
  return J({ ok: true, cd, rid, stops: r.st || [], keys: r.keys || [] }, 200, "public, max-age=3600");
}
// ---- v83: 지하철역 화면 (실시간 도착 + 시간표) — 누가 역을 열 때만 호출, 시간표는 7일 저장 ----
const SUB_LINENUM = { "1001": /^0?1호선/, "1002": /^0?2호선/, "1003": /^0?3호선/, "1004": /^0?4호선/, "1005": /^0?5호선/, "1006": /^0?6호선/, "1007": /^0?7호선/, "1008": /^0?8호선/, "1009": /^0?9호선/,
  "1063": /경의|중앙/, "1065": /공항/, "1067": /경춘/, "1075": /수인/, "1077": /신분당/, "1092": /우이/, "1093": /서해/, "1081": /경강/, "1094": /신림/ };
// v85: 노선 전체 열차 위치(따라가기용) — 누가 열차를 따라갈 때만, 노선별 20초 저장
async function subwayPos(env, sid) {
  const key = env.SUBWAY_KEY || env.SEOUL_KEY, nm = SUB_LINE[sid];
  if (!key) throw new Error("no_key");
  if (!nm) throw new Error("line");
  const j = await swJson(env, `realtimePosition/0/300/${encodeURIComponent(nm)}`);
  const rows = findRows(j, "trainNo") || [];
  return { trains: rows.map((x) => ({ no: String(x.trainNo || ""), st: x.statnNm || "", sts: String(x.trainSttus ?? ""), ud: String(x.updnLine ?? ""), to: x.statnTnm || "", ex: x.directAt === "1" || x.directAt === "7", last: x.lstcarAt === "1", t: x.recptnDt || "" })) };
}
// v199: 서울교통공사 열차시간표(B553766/schedule/getTrainSch, BUS_KEY) — 서울시 시간표가 실패하거나 비었을 때만 쓰는 예비(1~8호선)
//  지금 유효한 시간표(vldBgngDt~vldEndDt)만, 없으면 가장 최근 것. 임시 시간표(tmprTmtblYn=Y)는 빼요
async function smTT(env, st, line, week) {
  const ln = SUB_LINE[line];
  if (!env.BUS_KEY || !/^[1-8]호선$/.test(ln || "")) throw new Error("sm_line");
  const want = String(st).replace(/역$/, ""), wk = week === "1" ? ["평일"] : week === "2" ? ["토요일", "주말"] : ["공휴일", "휴일", "주말"];
  const K = encodeURIComponent(env.BUS_KEY), nowS = new Date(Date.now() + 9 * 3600e3).toISOString().replace("T", " ").slice(0, 19);
  const dirs = { "1": ["상행", "내선"], "2": ["하행", "외선"] }, out = {};
  for (const io of ["1", "2"]) {
    let rows = [];
    for (const ud of dirs[io]) {
      if (io === "1" && ud === "내선" && ln !== "2호선") continue;
      if (io === "2" && ud === "외선" && ln !== "2호선") continue;
      for (let pg = 1; pg <= 2; pg++) {
        const q = new URLSearchParams({ pageNo: String(pg), numOfRows: "1000", dataType: "JSON", tmprTmtblYn: "N", upbdnbSe: ud, lineNm: ln, stnNm: want });
        const r = rowsOf(await getJson(`https://apis.data.go.kr/B553766/schedule/getTrainSch?serviceKey=${K}&${q}`), "trainno");
        rows.push(...r);
        if (r.length < 1000) break;
      }
      if (rows.length) break;
    }
    rows = rows.filter((x) => String(x.stnNm || "").replace(/역$/, "") === want && wk.includes(String(x.wkndSe || "")));
    const live = rows.filter((x) => (!x.vldBgngDt || x.vldBgngDt <= nowS) && (!x.vldEndDt || x.vldEndDt >= nowS));
    if (!live.length && rows.length) { const last = rows.map((x) => x.vldBgngDt || "").sort().pop(); rows = rows.filter((x) => (x.vldBgngDt || "") === last); } else rows = live;
    out[io] = rows.map((x) => ({ t: String(x.trainDptreTm || x.trainArvlTm || "").slice(0, 5), a: String(x.trainArvlTm || "").slice(0, 5), no: String(x.trainno || "").trim(), to: x.arvlStnNm || "", from: x.dptreStnNm || "", ex: /급행/.test(String(x.trainKnd || "")) }))
      .filter((x) => /^\d\d:\d\d$/.test(x.t) && x.t !== "00:00").sort((a, b) => (a.t < "04" ? "3" + a.t : a.t).localeCompare(b.t < "04" ? "3" + b.t : b.t));
  }
  if (!out["1"].length && !out["2"].length) throw new Error("sm_empty");
  return { code: "sm", week, up: out["1"], down: out["2"], src: "seoulmetro" };
}
// v232: 역 이름에 괄호가 붙은 역(양재시민의숲(매헌), 총신대입구(이수) 등) — 그대로 찾아보고, 실시간·시간표가 비면 괄호를 뗀 이름으로 한 번 더
async function subwayApi(req, env, url) {
  const st0 = String(url.searchParams.get("st") || ""), base = st0.replace(/\s*\(.*?\)\s*/g, "").trim();
  const r1 = await subwayApi0(req, env, url);
  if (!base || base === st0) return r1;
  let j1 = null; try { j1 = await r1.clone().json(); } catch (e) { return r1; }
  const empty = (j) => !j || ((!j.trains || !j.trains.length) && (!j.tt || ((!j.tt.up || !j.tt.up.length) && (!j.tt.down || !j.tt.down.length))));
  if (!empty(j1)) return r1;
  const u2 = new URL(url.toString()); u2.searchParams.set("st", base);
  const r2 = await subwayApi0(req, env, u2);
  try { const j2 = await r2.clone().json(); if (!empty(j2)) return r2; } catch (e) {}
  return r1;
}
async function subwayApi0(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const pos = (url.searchParams.get("pos") || "").replace(/\D/g, "");
  if (pos) { const r = await rtCached(d, "spos:" + pos, 20e3, () => subwayPos(env, pos)); return J({ ok: !r.err, sid: pos, trains: swStale(r, 120) ? [] : r.trains || [], err: r.err || null, age: r.age || 0 }, 200, "public, max-age=10"); }
  const st = clean(url.searchParams.get("st"), 20), line = (url.searchParams.get("line") || "").replace(/\D/g, "");
  if (!st) return J({ ok: false, error: "st" }, 400);
  const out = { ok: true, st, line };
  // s515: 시간표(tt=1)를 물을 때는 실시간을 새로 안 불러요(저장해 둔 60초 안의 답만 붙여요). 예전엔 시간표 조회마다 실시간도 1번씩 써서 하루 1,000번이 바닥났어요
  const ttOnly = url.searchParams.get("tt") === "1" && !!line;
  const rt = await rtCached(d, "subway:" + st, 60e3, () => (ttOnly ? Promise.reject(new Error("tt_only")) : nowSubway(env, st)));
  if (ttOnly && rt.err === "tt_only") { rt.err = null; if (rt.stale) rt.trains = []; }
  out.trains = (swStale(rt, 150) ? [] : rt.trains || []).filter((t) => !line || t.line === (SUB_LINE[line] || line));
  out.rtErr = rt.err || null; out.age = rt.age || 0;
  if (url.searchParams.get("tt") === "1" && line) {
    const k = kstNow(), dow = k.getUTCDay(), week = url.searchParams.get("week") || (dow === 0 ? "3" : dow === 6 ? "2" : "1");
    // v159: 열차번호(TRAIN_NO)·도착시각(ARRIVETIME)도 같이 — 같은 열차를 다른 역 시간표에서 찾아 실제 걸리는 시간을 알 수 있어요(캐시 키 stt2)
    const tt = await rtCached(d, `stt2:${st}:${line}:${week}`, 7 * 86400e3, async () => {
      if (!env.SEOUL_KEY) throw new Error("no_key");
      const info = findRows(await getJson(`${SEOUL_BASE(env)}/${env.SEOUL_KEY}/json/SearchInfoBySubwayNameService/1/10/${encodeURIComponent(st)}`), "STATION_CD") || [];
      const re = SUB_LINENUM[line];
      const s = info.find((x) => re && re.test(String(x.LINE_NUM || ""))) || null;
      if (!s) throw new Error("station_code");
      const dir = {};
      for (const io of ["1", "2"]) {
        const rows = findRows(await getJson(`${SEOUL_BASE(env)}/${env.SEOUL_KEY}/json/SearchSTNTimeTableByIDService/1/600/${s.STATION_CD}/${week}/${io}/`), "LEFTTIME") || [];
        dir[io] = rows.map((x) => ({ t: String(x.LEFTTIME || x.ARRIVETIME || "").slice(0, 5), a: String(x.ARRIVETIME || "").slice(0, 5), no: String(x.TRAIN_NO || "").trim(), to: x.SUBWAYENAME || "", from: x.SUBWAYSNAME || "", ex: x.EXPRESS_YN === "Y" || x.EXPRESS_YN === "D" }))
          .filter((x) => /^\d\d:\d\d$/.test(x.t) && x.t !== "00:00").sort((a, b) => (a.t < "04" ? "3" + a.t : a.t).localeCompare(b.t < "04" ? "3" + b.t : b.t));
      }
      return { code: s.STATION_CD, week, up: dir["1"], down: dir["2"] };
    });
    if (!tt.up || (!tt.up.length && !(tt.down || []).length)) {   // v199: 서울시 시간표가 없으면 서울교통공사 시간표로
      const t2 = await rtCached(d, `stt3:${st}:${line}:${week}`, 7 * 86400e3, () => smTT(env, st, line, week));
      if (t2.up) { out.tt = t2; return J(out, 200, "public, max-age=20"); }
    }
    out.tt = tt.up ? tt : { err: tt.err || "tt" };
  }
  return J(out, 200, "public, max-age=20");
}
async function nowBike(env) {
  if (!env.SEOUL_KEY) throw new Error("no_key");
  const B = NOW_CFG.bike, pages = [[1, 1000], [1001, 2000], [2001, 3000], [3001, 4000]];
  const res = await Promise.allSettled(pages.map(([s, e]) => getJson(`${SEOUL_BASE(env)}/${env.SEOUL_KEY}/json/bikeList/${s}/${e}/`)));
  const rows = res.flatMap((r) => (r.status === "fulfilled" && findRows(r.value, "stationLatitude")) || []);
  if (!rows.length) { const f = res.find((r) => r.status === "rejected"); throw new Error(f ? String(f.reason.message || f.reason) : "bike_empty"); }
  const dist = (la, lo) => Math.round(Math.hypot((la - B.c[0]) * 111000, (lo - B.c[1]) * 88200));
  return {
    st: rows.map((x) => ({ id: x.stationId, n: String(x.stationName || "").replace(/^\d+\.\s*/, ""), la: +x.stationLatitude, lo: +x.stationLongitude, bikes: +x.parkingBikeTotCnt || 0, racks: +x.rackTotCnt || 0 }))
      .filter((x) => x.la >= B.s && x.la <= B.n && x.lo >= B.w && x.lo <= B.e)
      .map((x) => ({ ...x, d: dist(x.la, x.lo) })).sort((a, b) => a.d - b.d).slice(0, 25),
  };
}
// v77: 연세로 교통통제(차 없는 거리 등) — 서울 실시간 도시데이터 '신촌·이대역'의 사고/통제 현황에서 "연세로"가 들어간 것만 골라요.
// TOPIS에 미리 등록된 행사 통제(시작 시각이 미래)도 함께 와서, 일요일이 아닌 날 시행도 미리 알 수 있어요.
async function nowRoad(env) {
  if (!env.SEOUL_KEY) throw new Error("no_key");
  const j = await getJson(`${SEOUL_BASE(env)}/${env.SEOUL_KEY}/json/citydata/1/5/${encodeURIComponent(NOW_CFG.areas[0])}`);
  const rows = findRows(j, "ACDNT_INFO") || [];
  return {
    items: rows.filter((x) => /연세로/.test(String(x.ACDNT_INFO || "") + String(x.ACDNT_DTYPE || ""))).slice(0, 10)
      .map((x) => ({ info: String(x.ACDNT_INFO || "").slice(0, 200), type: x.ACDNT_TYPE || "", dtype: x.ACDNT_DTYPE || "", from: x.ACDNT_OCCR_DT || "", to: x.EXP_CLR_DT || "" })),
  };
}
async function nowApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const want = (url.searchParams.get("p") || "ppltn,subway,bike,mbus").split(",");
  const out = { ok: true, at: Date.now() };
  const jobs = [];
  if (want.includes("ppltn")) jobs.push(rtCached(d, "ppltn", 5 * 60e3, () => nowPpltn(env)).then((v) => (out.ppltn = v)));
  if (want.includes("subway")) jobs.push(Promise.all(NOW_CFG.stations.map((st) => rtCached(d, "subway:" + st, 60e3, () => nowSubway(env, st)).then((v) => ({ ...v, trains: swStale(v, 150) ? undefined : v.trains, st })))).then((v) => (out.subway = { stations: v })));
  if (want.includes("bike")) jobs.push(rtCached(d, "bike", 3 * 60e3, () => nowBike(env)).then((v) => (out.bike = v)));
  if (want.includes("road")) jobs.push(rtCached(d, "road", 10 * 60e3, () => nowRoad(env)).then((v) => (out.road = v)));
  if (want.includes("mbus")) jobs.push(nowMbus(env, d).then((v) => (out.mbus = v)).catch((e) => (out.mbus = { err: String(e.message || e).slice(0, 120) })));
  await Promise.all(jobs);
  return J(out, 200, "public, max-age=20");
}

// ======================================================================
// v76: 정류장 실시간(그 정류장을 지나는 모든 시내·마을·광역버스) · 노선 상세(정류장 목록·버스 위치·경로)
// 미리 노선을 정해 두고 계속 모으는 게 아니라, 누가 정류장/노선을 열 때만 서울시 API를 부르고 D1에 잠깐 저장해요.
// → 노선이 몇 개든 호출 수는 "보는 사람 수"에만 비례해요. (정류장 30초 · 버스 위치 45초 · 정류장 목록 1일 · 경로 7일)
// 공공데이터포털 활용신청 필요(키는 BUS_KEY 그대로): 서울특별시_정류소정보조회, 서울특별시_노선정보조회 (+ 이미 쓰는 버스위치정보조회)
// ======================================================================
// 서버 v234: 경기 버스 노선 유형 코드 → 이름 (정류장 도착 목록 배지를 「경기」 대신 직행좌석·일반·마을 등으로)
// v464: 💺 경기 남은 좌석 — 일반·마을버스는 좌석을 안 세서 0으로 와요(만석이 아님). 좌석제 버스(직행좌석·좌석·광역급행·시외·공항)만 쓰고, 0석인데 혼잡도가 여유·보통이면 모름으로 봐요
const ggSeatOk = (type) => /좌석|광역|시외|고속|공항|리무진|순환/.test(String(type || "")) && !/마을|일반/.test(String(type || ""));   // 순환 = 경기순환버스(좌석제)
const ggSeat = (seat, cr, type) => seat == null || seat < 0 || !ggSeatOk(type) || (seat === 0 && cr === 1) ? null : seat;   // v465: 기록으로 확인 — 광역버스는 0석일 때 혼잡도가 「혼잡」이나 「보통」으로도 와요 → 「여유」일 때만 모름
const icSeat = (v, seated) => { const n = +v; return seated && String(v ?? "").trim() !== "" && n >= 0 && n < 255 ? n : null; };   // v465: 인천(255 = 모름)
const icSeated = (no) => /^(M\d{4}|1\d{3}(-\d)?|9\d{3}|67\d\d(-\d)?|7700)$/.test(String(no || "").replace(/\s/g, ""));
const GGCG = ["", "여유", "보통", "혼잡", "매우혼잡"];
const GG_RTYPE = { "11": "직행좌석", "12": "좌석", "13": "일반", "14": "광역급행", "15": "일반", "16": "순환", "21": "직행좌석", "22": "좌석", "23": "일반", "30": "마을", "41": "고속", "42": "시외", "43": "시외", "51": "공항", "52": "공항", "53": "공항" };
const RT_TYPE = { "1": "공항", "2": "마을", "3": "간선", "4": "지선", "5": "순환", "6": "광역", "7": "인천", "8": "경기", "9": "폐지", "0": "공용" };
const CGN = { "3": "여유", "4": "보통", "5": "혼잡", "6": "매우혼잡" };
const CG4 = { "3": 1, "4": 2, "5": 3, "6": 4 };   // v212: 서울 congetion → 1 여유 · 2 보통 · 3 혼잡 · 4 매우혼잡
// v367: 서울 위치·도착 응답에 들어 있는데 그동안 버리던 값을 같이 남겨요 (추가 호출 0회)
//   위치: [구간 안에서 온 거리 m, 구간 길이 m, 자료 시각(하루 초), 다음 정류장까지 초, 막차 1/0] → 2분 간격 기록을 정류장 사이 어디쯤인지까지 보간
//   도착: 공식 예측 3종(exps·kals·neus)과 두 번째 차 → 「예정 시각이 어떻게 바뀌어 왔나」 변천사
const numOr = (v) => { const n = +v; return Number.isFinite(n) && String(v ?? "").trim() !== "" ? n : null; };
const daySec = (v) => { const t = String(v || "").replace(/\D/g, ""); if (t.length < 6) return null; const h = t.slice(-6); return +h.slice(0, 2) * 3600 + +h.slice(2, 4) * 60 + +h.slice(4, 6); };
function posExtAdd(a, p) {
  const e = [numOr(p.sectDist), numOr(p.fullSectDist), daySec(p.dataTm), numOr(p.nextStTm), p.islastyn === "1" ? 1 : 0];
  if (e.slice(0, 4).every((x) => x == null) && !e[4]) return a;
  while (a.length < 8) a.push(null);   // 7·8번째(위도·경도)가 없으면 빈칸으로 자리만 맞춰요 — /cpseg는 a[6] > 30 일 때만 좌표로 씀
  a.push(e.map((x) => (x == null ? null : Math.round(x))));
  return a;
}
function etaExtAdd(a, x) {
  const k = [numOr(x.exps1), numOr(x.kals1), numOr(x.neus1)];
  const s2 = +x.traTime2 || 0, v2 = String(x.vehId2 || "");
  if (k.some((y) => y != null && y > 0) || (s2 > 0 && v2 && v2 !== "0")) a.push(k.some((y) => y != null && y > 0) ? k : 0);
  if (s2 > 0 && v2 && v2 !== "0") a.push(s2, v2);
  return a;
}
// v367: 경기·TAGO도 응답에 들어 있는 값을 남겨요. 9번째(위치)·4번째(도착) 묶음은 기관마다 뜻이 달라요
//   위치 9번째 — 서울 [구간 m, 구간 길이 m, 자료 시각 초, 다음 정류장까지 초, 막차] / 경기 [null×4, 막차, 상태 0 통과·1 도착·2 출발, 차종 1 소형~4 2층, 태그리스]
//   도착 4번째 — 서울 [지수평활, 칼만, 신경망 초] / 경기 [몇 정류장 전, 상태] / TAGO [몇 정류장 전]
function ggExtAdd(a, x) {
  const st = String(x.stateCd ?? ""), e = [null, null, null, null, String(x.endBus) === "1" ? 1 : 0, /^[012]$/.test(st) ? +st : null, numOr(x.plateType), numOr(x.taglessCd)];
  if (!e[4] && e.slice(5).every((y) => y == null)) return a;
  while (a.length < 8) a.push(null);
  a.push(e); return a;
}
function ggEtaExt(a, x) {
  const loc = numOr(x.locationNo1), st = numOr(x.stateCd1);
  const s2 = +x.predictTimeSec2 || (+x.predictTime2 ? +x.predictTime2 * 60 : 0), v2 = String(x.vehId2 || x.plateNo2 || "");
  if (loc != null || st != null || (s2 > 0 && v2)) a.push(loc != null || st != null ? [loc, st] : 0);
  if (s2 > 0 && v2) a.push(s2, v2);
  return a;
}
const PR_HIDE = /^(plainNo|vehId|plateNo)$/;
async function posRawApi(req, env, url) {   // v367: 서울 위치·도착 응답 원본(앞 2대·앞 2정류장) — 어떤 값이 오는지 확인용. 차량번호는 가려요
  const name = String(url.searchParams.get("route") || "");
  const SR = sRoutesOf(env).find((r) => r.name === name);
  if (!SR) return J({ ok: false, error: "서울 기록 노선 이름을 넣어줘요", routes: sRoutesOf(env).map((r) => r.name) }, 400);
  const c = caches.default, ck = new Request("https://cache.local/posraw1/" + encodeURIComponent(name));
  const hit = await c.match(ck); if (hit) return hit;
  const rid = await routeId(env, name);
  const mask = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, PR_HIDE.test(k) ? (String(v || "").length ? "****" + String(v).slice(-2) : v) : v]));
  const pos = await call(env, "buspos/getBusPosByRtid", { busRouteId: rid });
  const arr = await call(env, "arrive/getArrInfoByRouteAll", { busRouteId: rid }).catch((e) => [{ error: e.message }]);
  const out = { ok: true, route: name, keys_pos: Object.keys(pos[0] || {}), keys_arr: Object.keys(arr[0] || {}), pos: pos.slice(0, 2).map(mask), arr: arr.slice(0, 2).map((o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !/^(plainNo|vehId)/.test(k)))), saved_pos: pos.slice(0, 2).map((p) => posExtAdd([], p)), saved_eta: arr.slice(0, 2).map((x) => etaExtAdd([], x)) };
  const r = J(out, 200, "public, max-age=300"); await c.put(ck, r.clone()); return r;
}
const hhmm = (s) => { s = String(s || ""); if (/^\d{12,14}$/.test(s)) return s.slice(8, 10) + ":" + s.slice(10, 12); const m = /(\d{1,2}):?(\d{2})/.exec(s); return m ? m[1].padStart(2, "0") + ":" + m[2] : ""; };
const nNm = (s) => String(s || "").replace(/[\s.·()\-]/g, "");

// ---- v86: 서울 전역 버스정류장 — 지도를 약 440m 칸으로 나눠, 누가 그 칸을 볼 때 한 번만 받아 30일 저장(정류소정보조회 getStationByPos) ----
const CELL = { la: 0.004, lo: 0.005 };
async function stopsApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const m = /^(\d{4,5})_(\d{5})$/.exec(url.searchParams.get("cell") || "");
  if (!m) return J({ ok: false, error: "cell" }, 400);
  const ci = +m[1], cj = +m[2], la = (ci + 0.5) * CELL.la, lo = (cj + 0.5) * CELL.lo;
  // v93: 서울 API로 찾은 정류장이 없는 칸(인천·경기 등)도 TAGO로 다시 찾아요
  const tagoCell = async () => {
    if (!(la > 33 && la < 38.7 && lo > 124.5 && lo < 131.9)) return J({ ok: true, cell: m[0], stops: [], out: true }, 200, "public, max-age=86400");
    const t = await rtCached(d, "tcell2:" + m[0], 30 * 86400e3, async () => {   // v235: 정류장 번호(nodeno)도 담으려고 캐시 새로
      const rows = rowsOf(await tagoAny(env, "BusSttnInfoInqireService/getCrdntPrxmtSttnList", { gpsLati: la.toFixed(6), gpsLong: lo.toFixed(6), numOfRows: "100" }), "nodeid");
      return { stops: rows.map((x) => ({ a: String(x.nodeno || "").replace(/\D/g, ""), n: String(x.nodenm || ""), x: +x.gpslong, y: +x.gpslati, c: String(x.citycode || ""), id: String(x.nodeid) }))
        .filter((x) => x.x && x.y && Math.floor(x.y / CELL.la) === ci && Math.floor(x.x / CELL.lo) === cj) };
    });
    if (t.err && !t.stops) {   // s486: 못 받으면 노선망 파일의 정류장으로(있는 도시만), 오래 저장하지 않게
      try { const L = (await netStops()).filter((x) => Math.floor(x[2] / CELL.la) === ci && Math.floor(x[3] / CELL.lo) === cj).map((x) => ({ a: "", n: x[1], x: x[3], y: x[2], c: NET_CITY[x[0].slice(0, 3)] || "", id: x[0] })); if (L.length) return J({ ok: true, cell: m[0], stops: L, tago: true, part: true }, 200, "no-store"); } catch (e) {}
      return J({ ok: false, error: "lookup", why: t.err }, 502);
    }
    return J({ ok: true, cell: m[0], stops: t.stops || [], tago: true }, 200, "public, max-age=86400");
  };
  if (!(la > 37.2 && la < 37.9 && lo > 126.5 && lo < 127.45)) return tagoCell();
  const r = await rtCached(d, "cell:" + m[0], 30 * 86400e3, async () => {
    const list = await call(env, "stationinfo/getStationByPos", { tmX: lo.toFixed(6), tmY: la.toFixed(6), radius: "360" });
    return { stops: list.map((x) => ({ a: String(x.arsId || ""), n: String(x.stationNm || ""), x: +x.gpsX, y: +x.gpsY }))
      .filter((x) => x.x && x.y && Math.floor(x.y / CELL.la) === ci && Math.floor(x.x / CELL.lo) === cj) };
  });
  if (r.err && !r.stops) return J({ ok: false, error: "lookup", why: r.err }, 502);
  if (!(r.stops || []).length) return tagoCell();
  return J({ ok: true, cell: m[0], stops: r.stops || [] }, 200, "public, max-age=86400");
}
async function busStopApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  let ars = (url.searchParams.get("ars") || "").replace(/\D/g, "").slice(0, 5);
  const lat = +url.searchParams.get("lat"), lon = +url.searchParams.get("lon"), nm = clean(url.searchParams.get("name"), 60);
  let pickName = "";
  if (!ars) {
    if (!(lat > 33 && lat < 39 && lon > 124 && lon < 132)) return J({ ok: false, error: "pos" }, 400);
    const f = await rtCached(d, `spos:${lat.toFixed(5)},${lon.toFixed(5)}:${nNm(nm)}`, 30 * 86400e3, async () => {
      const list = await call(env, "stationinfo/getStationByPos", { tmX: String(lon), tmY: String(lat), radius: "150" });
      const c = list.map((x) => ({ ars: String(x.arsId || ""), n: String(x.stationNm || ""), dist: +x.dist || 0 })).filter((x) => /^\d{5}$/.test(x.ars)).sort((a, b) => a.dist - b.dist);
      const nn = nNm(nm);
      const byName = c.find((x) => nn && (nNm(x.n).includes(nn) || nn.includes(nNm(x.n))));
      return { pick: byName || c.find((x) => x.dist <= 30) || null };
    });
    if (f.err) return J({ ok: false, error: "lookup", why: f.err }, 502);
    if (!f.pick) return J({ ok: true, none: true, items: [] }, 200, "public, max-age=300");
    ars = f.pick.ars; pickName = f.pick.n;
  }
  const v = await rtCached(d, "sarr:" + ars, 30e3, async () => {
    const list = await call(env, "stationinfo/getStationByUid", { arsId: ars }), nm = kstNow().getUTCHours() * 60 + kstNow().getUTCMinutes(), nightOff = nm >= 420 && nm < 1350;   // 07:00~22:30
    return {
      name: (list[0] && list[0].stNm) || "",
      items: list.map((x) => ({
        rid: String(x.busRouteId || ""), no: String(x.rtNm || x.busRouteAbrv || ""), type: RT_TYPE[x.routeType] || "", dir: x.adirection || "", next: x.nxtStn || "",
        first: hhmm(x.firstTm), last: hhmm(x.lastTm), term: +x.term || null,
        a: [1, 2].map((i) => {
          const msg = String(x["arrmsg" + i] || "");
          const mm = /(\d+)분\s*(\d+)?초?/.exec(msg);
          const sec = +x["traTime" + i] || +x["exps" + i] || (mm ? +mm[1] * 60 + (+mm[2] || 0) : null);
          const n = /\[(\d+)번째 전\]/.exec(msg);
          const div = x["rerdie_Div" + i] || x["rerdDiv" + i];
          if (/^N\d/.test(String(x.rtNm || "")) && nightOff) return { msg: "운행종료", sec: null, n: null, plate: "", low: false, cg: "", full: false, last: false };   // v463: 낮에 심야버스가 「곧 도착」으로 오던 값은 버려요
          return { msg, sec: sec || (/곧 도착/.test(msg) ? 0 : null), n: n ? +n[1] : null, plate: String(x["plainNo" + i] || "").slice(-4), low: x["busType" + i] === "1", cg: div === "4" ? CGN[x["reride_Num" + i]] || "" : "", full: x["isFullFlag" + i] === "1", last: x["isLast" + i] === "1" };
        }),
        dt: String(x.deTourAt || "") === "11" ? 1 : 0,   // v385: 🚧 이 노선 지금 우회 중(서울 공식 값)
      })),
    };
  });
  if (v.err && !v.items) return J({ ok: false, error: "arr", why: v.err }, 502);
  let items = oldArr(v);
  try { items = await lastPass(d, ars, items); } catch (e) {}
  try { items = await nextBus(d, env, ars, items); } catch (e) {}   // v433
  return J({ ok: true, ars, name: v.name || pickName, items, age: v.age || 0, stale: !!v.stale }, 200, "public, max-age=15");
}
// ---- v385: 🌙 막차통과 — 「운행종료」인 노선에 막차가 이 정류장을 지난 시각(HH:MM)을 붙여요(lp)
//   ① 누군가 이 정류장을 열었을 때 막차가 2분 30초 안으로 오고 있었으면 그 시각을 기억(lp:정류장, 서비스일 04시 기준)
//   ② 두루맵 기록 정류장이면 glog에서 막차(15번째 값)가 「곧 도착·1번째 전」이던 마지막 시각으로 채워요 — 추가 API 호출 없음
async function lastPass(d, ars, items) {
  const k = "lp:" + ars;
  const svc = kstDay(new Date(Date.now() + 5 * 3600e3));   // 서비스일(04시 바뀜)
  const r = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(k).first();
  let o = {}; try { o = r ? JSON.parse(r.v) : {}; } catch (e) {}
  if (o.day !== svc) o = { day: svc, m: {} };
  let ch = false;
  for (const it of items) { const a = it.a && it.a[0]; if (a && a.last && a.sec != null && a.sec <= 150) { o.m[it.no] = Math.round((Date.now() + a.sec * 1000) / 60000); ch = true; } }
  const end = (it) => it.a && it.a.length && it.a.every((a) => a.sec == null && /운행종료/.test(a.msg || ""));
  const need = items.filter((it) => end(it) && !o.m[it.no]);
  if (need.length && !o.g) {   // 기록 정류장이면 glog 한 번만 훑어요(서비스일마다 1번)
    o.g = 1; ch = true;
    const days = svc === kstDay() ? [[svc, 4 * 60]] : [[kstDay(), 0], [svc, 20 * 60]];
    const dayMs = (dd) => Date.parse(dd + "T00:00:00+09:00");
    for (const [dd, t0] of days) {
      const rows = (await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 AND t>=?3 ORDER BY t`).bind(dd, "@" + ars, t0).all()).results || [];
      for (const row of rows) { let v; try { v = JSON.parse(row.v); } catch (e) { continue; } for (const x of v) if (x[14] === 1 && x[3] >= 0 && x[3] <= 1) o.m[x[0]] = Math.round(dayMs(dd) / 60000) + +row.t + Math.round(Math.max(0, x[2]) / 60); }
    }
  }
  if (ch) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), JSON.stringify(o)).run().catch(() => {});
  const hm = (m) => { const t = new Date(m * 60000 + 9 * 3600e3); return String(t.getUTCHours()).padStart(2, "0") + ":" + String(t.getUTCMinutes()).padStart(2, "0"); };
  return items.map((it) => (end(it) && o.m[it.no] && o.m[it.no] * 60000 <= Date.now() + 60e3 ? { ...it, lp: hm(o.m[it.no]) } : it));
}
// ---- v433: 🌅 첫차 예상 — 「출발대기 · 운행종료」만 뜨는 노선에 다음 버스 예상 시각을 붙여요(nx:[분, 분], nd: 1이면 내일, ns: rec 기록 · off 첫차)
//   ① 공식 첫차(정류장별 beginTm). 여러 정류장이 같은 시각이면 기점 기준 값이라, 그 구간 첫 정류장부터 정류장당 1.2분을 더해요
//   ② 기록 정류장이면 최근 14일 같은 요일(평일·토·일/공휴일) 도착 시각. 새벽 1~5시는 기록을 쉬어서 05시 뒤 값만 믿어요
const KHOLS = new Set(["2026-12-25","2027-01-01","2027-02-06","2027-02-07","2027-02-08","2027-02-09","2027-03-01","2027-05-05","2027-05-13","2027-06-06","2027-08-15","2027-08-16","2027-09-14","2027-09-15","2027-09-16","2027-10-03","2027-10-04","2027-10-09","2027-10-11","2027-12-25","2027-12-27"]);
const dayCat = (ms) => { const t = new Date(ms + 9 * 3600e3), w = t.getUTCDay(); return w === 0 || KHOLS.has(t.toISOString().slice(0, 10)) ? "sun" : w === 6 ? "sat" : "wk"; };
const hm2m = (v) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || "")); return m ? +m[1] * 60 + +m[2] : null; };
function nextGuess(end, now, off, term, rec) {
  const T = term > 0 && term <= 120 ? term : 0, R = (rec || []).filter((t) => t >= 305), r0 = R[0];
  let first = off, src = "off";
  if (r0 != null && r0 >= 312 && (off == null || (off >= 305 && Math.abs(r0 - off) <= 40))) { first = r0; src = "rec"; }
  const pair = () => {
    let b = src === "rec" ? R[1] : null;
    if (src === "off" && T) { b = first + T >= 305 ? R.find((t) => t >= first + 3 && t <= first + 2.5 * T) : null; if (b == null) b = first + T; }
    return b != null ? [first, b] : [first];
  };
  if (first != null && first >= now) return { nx: pair(), nd: 0, ns: src };
  if (!end) { const n = (rec || []).filter((t) => t >= now && t <= now + 180).slice(0, 2); return n.length ? { nx: n, nd: 0, ns: "rec" } : null; }
  return first != null ? { nx: pair(), nd: 1, ns: src } : null;
}
async function nextBus(d, env, ars, items) {
  const dead = items.filter((it) => it.rid && it.a && it.a.length && it.a.every((a) => a.sec == null) && it.a.some((a) => /출발대기|운행종료/.test(a.msg || "")));
  if (!dead.length) return items;
  const ms = Date.now(), k = kstNow(), now = k.getUTCHours() * 60 + k.getUTCMinutes();
  const recOf = {};
  const recs = async (cat) => {
    if (recOf[cat]) return recOf[cat];
    if (!stopPtsOf(env).some((x) => x.ars === ars)) return (recOf[cat] = {});
    const today = kstDay(k), c = await rtCached(d, `nxr:${ars}:${cat}:${today}`, 24 * 3600e3, async () => {
      const by = {}; let n = 0;
      for (let i = 1; i <= 28 && n < 10; i++) { const t = ms - i * 86400e3; if (dayCat(t) !== cat) continue; const day = kstDay(new Date(t + 9 * 3600e3)), a = await stopDayArr(d, ars, day, today); if (!a || !Object.keys(a).length) continue; n++; for (const no in a) (by[no] || (by[no] = {}))[day] = a[no]; }
      const o = {}; if (n >= 2) for (const no in by) if (Object.keys(by[no]).length >= 2) o[no] = ttSlotsJs(by[no]).map((x) => Math.round(x[0]));
      return { o };
    });
    return (recOf[cat] = c.o || {});
  };
  // 정류장 순서표(하루 저장, 노선 화면과 같은 칸)를 한 번에 읽고, 없는 노선은 한 번에 8개까지만 새로 받아요
  const rids = [...new Set(dead.map((x) => x.rid))].slice(0, 60), L = {};
  const rows = (await d.prepare(`SELECT k, at, v FROM rtcache WHERE k IN (${rids.map((_, i) => "?" + (i + 1)).join(",")})`).bind(...rids.map((r) => "lst:" + r)).all()).results || [];
  for (const r of rows) try { L[r.k.slice(4)] = JSON.parse(r.v); } catch (e) {}
  await Promise.all(rids.filter((r) => !L[r] || !L[r].stops).slice(0, 8).map(async (rid) => { const v = await lineStops(d, env, rid); if (v && v.stops) L[rid] = v; }));
  const offOf = (it) => {
    const st = L[it.rid] && L[it.rid].stops, i = st ? st.findIndex((x) => x.ars === ars) : -1, b = i >= 0 ? hm2m(st[i].b) : null;
    if (b == null) return i >= 0 || !st ? hm2m(it.first) : null;
    let j = i; while (j > 0 && st[j - 1].b === st[i].b) j--;
    return Math.round(b + (i - j) * 1.2);
  };
  const c0 = dayCat(ms), c1 = dayCat(ms + 86400e3), R0 = await recs(c0);
  const out = [];
  for (const it of items) {
    if (!dead.includes(it)) { out.push(it); continue; }
    const end = it.a.every((a) => /운행종료/.test(a.msg || "")), no = String(it.no || "").replace(/\s/g, ""), off = offOf(it);
    let g = nextGuess(end, now, off, it.term, R0[no]);
    if (g && g.nd && c1 !== c0) g = { ...nextGuess(true, -1, off, it.term, (await recs(c1))[no]), nd: 1 };
    out.push(g && g.nx ? { ...it, ...g } : it);
  }
  return out;
}
const lineStops = (d, env, rid) => rtCached(d, "lst:" + rid, 86400e3, async () => {
  const list = await call(env, "busRouteInfo/getStaionByRoute", { busRouteId: rid });
  return {
    no: list[0] ? String(list[0].busRouteNm || "") : "", type: list[0] ? RT_TYPE[list[0].routeType] || "" : "",
    stops: list.map((x) => ({ n: String(x.stationNm || ""), ars: String(x.arsId || ""), seq: +x.seq, x: +(+x.gpsX).toFixed(6), y: +(+x.gpsY).toFixed(6), dir: x.direction || "", b: hhmm(x.beginTm), l: hhmm(x.lastTm), tr: x.transYn === "Y" })).sort((a, b) => a.seq - b.seq),
  };
});
async function busLineApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const rid = (url.searchParams.get("rid") || "").replace(/\D/g, "").slice(0, 12);
  if (!rid) return J({ ok: false, error: "rid" }, 400);
  const st = await lineStops(d, env, rid);
  if (!st.stops) return J({ ok: false, error: "line", why: st.err || "" }, 502);
  // v332: 노선 기본 정보(기점·종점·첫차·막차·배차·운수사) — 노선 화면 머리말용, 하루 저장
  const inf = url.searchParams.get("bus") === "0" ? {} : await rtCached(d, "linf:" + rid, 86400e3, async () => {
    const x = (await call(env, "busRouteInfo/getRouteInfo", { busRouteId: rid }))[0] || {};
    const t = (v) => { const m = /(\d{2})(\d{2})\d{2}$/.exec(String(v || "")); return m ? m[1] + ":" + m[2] : ""; };
    return { a: String(x.stStationNm || ""), b: String(x.edStationNm || ""), f1: t(x.firstBusTm), l1: t(x.lastBusTm), iv: +x.term || 0, corp: String(x.corpNm || "").replace(/\s*\d[\d-]+$/, ""), len: +x.length || 0 };
  }).catch(() => ({}));
  const noPath = url.searchParams.get("nopath") === "1";   // v126: 철도로 잇기(버스로 기차역)는 정류장 순서만 필요해서 노선 모양은 생략
  const [path, bus] = await Promise.all([
    noPath ? Promise.resolve({ pts: [] }) : rtCached(d, "lpath2:" + rid, 7 * 86400e3, async () => ({ pts: (await call(env, "busRouteInfo/getRoutePath", { busRouteId: rid })).filter((x) => +x.gpsY > 30 && +x.gpsX > 120).sort((a, b) => (+a.no || 0) - (+b.no || 0)).map((x) => [+(+x.gpsY).toFixed(5), +(+x.gpsX).toFixed(5)]) })),   // v192: 좌표 순번(no)대로 정렬 — 인천 노선(M6724 등)은 순서가 뒤섞여 와서 지그재그로 그려졌어요
    url.searchParams.get("bus") === "0" ? Promise.resolve({ bus: [] }) : rtCached(d, "lbus:" + rid, 45e3, async () => ({
      bus: (await call(env, "buspos/getBusPosByRtid", { busRouteId: rid })).map((x) => ({ no: String(x.plainNo || "").slice(-4), veh: String(x.vehId || ""), x: +(+x.gpsX || 0).toFixed(6), y: +(+x.gpsY || 0).toFixed(6), ord: +x.sectOrd, stop: x.stopFlag === "1", low: x.busType === "1", cg: CGN[x.congetion] || "", full: x.isFullFlag === "1", last: x.islastyn === "1" })),
    })),
  ]);
  await oppLog(d, "se:" + rid, bus.bus, st.no);   // v385: 보는 김에 기록
  return J({ ok: true, rid, no: st.no, type: st.type, info: inf && !inf.err ? inf : null, stops: st.stops, path: path.pts || [], bus: bus.bus || [], busErr: bus.err || null, age: bus.age || 0 }, 200, "public, max-age=15");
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
// ---- s511: 👥 하루 접속 수 ----
// 누구인지 알 수 있는 것은 받지도 저장하지도 않아요(번호·IP·쿠키 없음). 기기가 「오늘·이번 주·이번 달에 처음 열었는지」를 스스로 판단해서 알려 주면 숫자만 더해요
//   POST /v {d,w,m,n,a} · GET /visits 관리자 화면(ADMIN_KEY는 주소가 아니라 화면에서 넣어요) · GET /visits?json=1 (X-Admin-Key)
const VHIT = { t: 0, m: new Map() };
const weekOf = (day) => { const x = new Date(day + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() - (x.getUTCDay() + 6) % 7); return x.toISOString().slice(0, 10); };
async function visitApi(req, env) {
  if (req.method !== "POST" || !/^https:\/\/(www\.)?durumap\.com$/.test(req.headers.get("Origin") || "")) return J({ ok: false }, 403);
  if (/bot|crawl|spider|headless|lighthouse/i.test(req.headers.get("User-Agent") || "")) return J({ ok: true, skip: 1 });
  const ip = req.headers.get("CF-Connecting-IP") || "", now = Date.now(); if (now - VHIT.t > 60e3) { VHIT.t = now; VHIT.m.clear(); }   // 한 주소에서 1분에 200번까지만(학교 와이파이는 여럿이 한 주소를 써서 넉넉히). 메모리에만 1분 두고 저장하지 않아요
  const c = (VHIT.m.get(ip) || 0) + 1; VHIT.m.set(ip, c); if (c > 200) return J({ ok: false }, 429);
  let b = {}; try { b = JSON.parse((await req.text()).slice(0, 200)) || {}; } catch (e) { return J({ ok: false }, 400); }
  const d = await db(env); if (!d) return NO_DB();
  const k = kstNow(), day = kstDay(k), L = [[day, "open"]];
  if (b.d) L.push([day, "d"], [day, "h" + String(k.getUTCHours()).padStart(2, "0")], [day, "a:" + (["app", "home"].includes(b.a) ? b.a : "web")]);
  if (b.d && b.n) L.push([day, "new"]);
  if (b.w) L.push([weekOf(day), "w"]);
  if (b.m) L.push([day.slice(0, 7), "m"]);
  await d.batch(L.map(([x, y]) => d.prepare(`INSERT INTO visits (day, k, n) VALUES (?1, ?2, 1) ON CONFLICT(day, k) DO UPDATE SET n = n + 1`).bind(x, y)));
  return J({ ok: true });
}
async function visitsApi(req, env, url) {
  if (url.searchParams.get("json") !== "1") return new Response(VISITS_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" } });
  const h = req.headers.get("X-Admin-Key") || "", u = new URL("https://x/"); if (!h || !isAdmin(req, u, env)) return J({ ok: false, error: "auth" }, 403);
  const d = await db(env); if (!d) return NO_DB();
  const k = kstNow(), day = kstDay(k), from = kstDay(new Date(k.getTime() - 89 * 86400e3));
  const { results } = await d.prepare(`SELECT day, k, n FROM visits WHERE day >= ?1 OR length(day) = 7`).bind(from.slice(0, 7)).all(), D = {};
  for (const r of results || []) (D[r.day] = D[r.day] || {})[r.k] = r.n;
  return J({ ok: true, today: day, week: weekOf(day), D });
}
const VISITS_HTML = `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>두루맵 접속 수</title><style>
:root{color-scheme:light dark;--bg:#f4f6fa;--c:#fff;--t:#172033;--s:#5b6576;--l:#e2e8f0;--p:#2857c2}@media(prefers-color-scheme:dark){:root{--bg:#0f1520;--c:#182131;--t:#e8edf6;--s:#9aa6ba;--l:#2a3650;--p:#7ea6ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--t);font:15px/1.5 system-ui,-apple-system,"Noto Sans KR",sans-serif}main{max-width:560px;margin:auto;padding:20px 16px 50px}h1{font-size:19px;margin:0 0 12px}h2{font-size:15px;margin:22px 0 8px}
.k{background:var(--c);border:1px solid var(--l);border-radius:16px;padding:16px}.big{font-size:46px;font-weight:800;line-height:1.1;font-variant-numeric:tabular-nums}.s{color:var(--s);font-size:13px}.g{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:8px}.g .k{padding:11px 12px}.g b{display:block;font-size:21px;font-variant-numeric:tabular-nums}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}td{padding:5px 0;border-bottom:1px solid var(--l);font-size:14px}td:first-child{width:82px;color:var(--s)}td:last-child{width:46px;text-align:right;font-weight:700}i{display:block;height:12px;min-width:2px;border-radius:0 4px 4px 0;background:var(--p)}.t td:first-child{color:var(--t);font-weight:700}
.h{display:flex;align-items:flex-end;gap:2px;height:70px}.h span{flex:1;height:100%;display:flex;align-items:flex-end}.h i{width:100%;height:auto;min-height:2px;border-radius:3px 3px 0 0}.hx{display:flex;justify-content:space-between}input,button{font:inherit;padding:11px 13px;border-radius:11px;border:1px solid var(--l);background:var(--c);color:var(--t)}button{background:var(--p);border:0;color:#fff;font-weight:700}@media(prefers-color-scheme:dark){button{color:#0f1520}}form{display:grid;gap:9px}a{color:var(--p)}#e{color:#dc2626}
</style><main><h1>두루맵 접속 수</h1><div id="r"></div></main><script>
const r=document.getElementById('r'),K='dv_k',W=['일','월','화','수','목','금','토'],f=n=>(n||0).toLocaleString();let key='';try{key=localStorage.getItem(K)||''}catch(e){}
function ask(m){r.innerHTML='<form class="k"><label for="k">관리자 비밀번호(ADMIN_KEY)</label><input id="k" type="password" autocomplete="current-password" required><button>보기</button><span id="e" role="alert"></span><span class="s">이 기기에만 기억해요. 내 휴대폰에서만 넣어 주세요.</span></form>';document.getElementById('e').textContent=m||'';r.querySelector('form').onsubmit=e=>{e.preventDefault();key=document.getElementById('k').value.trim();load()}}
async function load(){if(!key)return ask();r.innerHTML='<p class="s">불러오는 중…</p>';let j,st=0;try{const q=await fetch('/visits?json=1',{headers:{'X-Admin-Key':key}});st=q.status;j=await q.json()}catch(e){}
if(st===403){key='';try{localStorage.removeItem(K)}catch(e){}return ask('비밀번호가 맞지 않아요')}if(!j||!j.ok){r.innerHTML='<p>지금은 불러오지 못했어요.</p><button onclick="load()">다시</button>';return}try{localStorage.setItem(K,key)}catch(e){}
const D=j.D,g=(d,k)=>(D[d]||{})[k]||0,at=n=>{const x=new Date(j.today+'T00:00:00Z');x.setUTCDate(x.getUTCDate()-n);return x.toISOString().slice(0,10)},t=j.today,y=at(1),all=Object.keys(D).filter(d=>d.length===10&&g(d,'open')).sort(),n=Math.min(30,all.length?Math.round((new Date(t)-new Date(all[0]))/864e5)+1:1),L=Array.from({length:n},(_,i)=>at(i)),mx=Math.max(1,...L.map(d=>g(d,'d'))),full=L.slice(1),av=full.length?Math.round(full.slice(0,7).reduce((a,d)=>a+g(d,'d'),0)/Math.min(7,full.length)):null,H=Array.from({length:24},(_,i)=>g(t,'h'+String(i).padStart(2,'0'))),hm=Math.max(1,...H);
r.innerHTML='<div class="k"><span class="s">오늘 접속한 기기</span><div class="big">'+f(g(t,'d'))+'명</div><span class="s">처음 온 기기 '+f(g(t,'new'))+' · 연 횟수 '+f(g(t,'open'))+'번</span></div><div class="g"><div class="k"><span class="s">어제</span><b>'+(L.length>1?f(g(y,'d')):'-')+'</b></div><div class="k"><span class="s">이번 주</span><b>'+f(g(j.week,'w'))+'</b></div><div class="k"><span class="s">이번 달</span><b>'+f(g(t.slice(0,7),'m'))+'</b></div></div><p class="s">오늘 연 곳: 웹 '+f(g(t,'a:web'))+' · 앱 '+f(g(t,'a:app'))+' · 홈 화면 '+f(g(t,'a:home'))+(av!=null?' · 최근 '+Math.min(7,full.length)+'일 평균 '+f(av)+'명':'')+'</p><h2>날짜별</h2><table>'+L.map((d,i)=>'<tr'+(i?'':' class="t"')+'><td>'+(+d.slice(5,7))+'/'+(+d.slice(8))+' ('+W[new Date(d+'T00:00:00Z').getUTCDay()]+')</td><td><i style="width:'+(g(d,'d')/mx*100)+'%"></i></td><td>'+f(g(d,'d'))+'</td></tr>').join('')+'</table><h2>오늘 처음 연 시각</h2><div class="k"><div class="h">'+H.map((v,i)=>'<span title="'+i+'시 '+v+'명"><i style="height:'+(v/hm*100)+'%"></i></span>').join('')+'</div><div class="hx s"><span>0시</span><span>6시</span><span>12시</span><span>18시</span><span>24시</span></div></div><p style="margin-top:18px"><button onclick="load()">새로고침</button></p><p class="s">기기·브라우저 하나를 1명으로 세요. 같은 사람이 폰과 노트북으로 오면 2명이고, 브라우저 기록을 지우면 새로 온 것으로 세요. 자동 프로그램은 빼요.</p><p class="s"><a href="https://durumap.com/?nocount=1">이 브라우저는 세지 않기</a> · <a href="https://durumap.com/?nocount=0">다시 세기</a></p>'}
load();document.addEventListener('visibilitychange',()=>{if(!document.hidden&&key)load()});
</script></html>`;
const ADMIN_TABLES = { reviews: 1, soldout: 1, checkins: 1, spots: 1, carts: 1, live: 1 };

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

// ---- v186: 경기도 광역버스 운행 기록 (경기도_버스위치정보 운영계정 · 하루 10,000회) ----
// 2분마다 노선별 버스 위치 1회 → D1 glog(날짜·노선·분)에 저장. KV는 쓰기 한도(하루 1,000회)가 있어 안 써요.
// 기록할 노선은 Cloudflare 변수 GROUTES로 바꿀 수 있어요. 형식: 이름:번호:지역 (쉼표로 구분). 노선 하나당 하루 약 600회.
const GROUTES_DEF = "고양1000:1000:고양,수원7770:7770:수원,용인8100:8100:용인,성남3330:3330:성남,수원7800:7800:수원,용인1500-2:1500-2:용인,구리1650:1650:구리,수원7780:7780:수원,용인1151:1151:용인,오산5300:5300:오산,수원M5422:M5422:수원:2,수원5100:5100:수원,안성4401:4401:안성:2,포천3100:3100:포천,고양M7412:M7412:고양:4,시흥3500:3500:시흥:4,시흥5602:5602:시흥:4,부천88:88:부천:4,용인5600:5600:용인:4,남양주1003:1003:남양주:4,하남9303:9303:하남:4,김포M6117:M6117:김포:4";   // v267: 포천3100 — 동일로(가로변)·동부간선·강변북로(전용차로 없음) + 강남대로 상행 중앙차로, 양재역스포타임앞 회차   // v266: 안성4401(4분) — 안성IC~반포IC 경부고속도로 버스전용차로 전 구간 + 강남대로   // v265: 수원5100 — KCC·신논현(가로변)→신분당선강남역 회차·래미안·뱅뱅·양재·말죽거리(중앙차로)→매헌(가로변): 차로 바꾸는 손실 측정. 평일 6~15분·운행 9대로 가장 많아 M4403 대신   // v262: 수원M5422(4분) — KCC사옥→강남역 동쪽(홍우빌딩·역삼동) 가로변 루프→매헌   // v261: 오산5300 — 같은 KCC사옥→매헌 구간을 가로변 정류장으로 다녀요(1151 중앙차로와 비교). 같은 길·배차 긴 1311 대신(평일 10~20분)   // v259: 용인1151 — KCC사옥(반포IC 진입) → 강남대로 중앙차로 → 매헌 → 양재IC, 강남 정류장 기록 사이 구간 기준선   // v434: 빈 도로를 바로 채울 8개(강변북로·자유로·서해안·강남순환·경인로·올림픽대로 동쪽·김포한강로) — 4분 간격, 한도 90%면 먼저 쉼(LOWPRI)
const groutesOf = (env) => String((env && env.GROUTES) || GROUTES_DEF).split(",").map((x) => x.trim().split(":")).filter((x) => x[0] && x[1]).slice(0, 40).map(([name, no, reg, iv]) => ({ name, no, reg: reg || "", iv: Math.max(2, +iv || 2) }));
async function gRoute(env, d, R) {
  return rtCached(d, "grt:" + R.name, 7 * 86400e3, async () => {
    const list = rowsOf(await gg(env, "busrouteservice/v2/getBusRouteListv2", { keyword: R.no }), "routeId") || [];
    const same = list.filter((x) => String(x.routeName) === R.no);
    const hit = (R.rid && same.find((x) => String(x.routeId) === R.rid)) || same.find((x) => R.reg && String(x.regionName || "").includes(R.reg)) || same[0];
    if (!hit) throw new Error("노선 못 찾음 " + R.no);
    const rid = String(hit.routeId);
    const st = (rowsOf(await gg(env, "busrouteservice/v2/getBusRouteStationListv2", { routeId: rid }), "stationId") || [])
      .map((x) => [+x.stationSeq, String(x.mobileNo || "").replace(/\D/g, ""), String(x.stationName || ""), String(x.stationId || "")]).sort((a, b) => a[0] - b[0]);   // v239: 4번째 = 정류장 ID(도착정보 채점용)
    if (!st.length) throw new Error("정류장 없음 " + R.no);
    return { rid, reg: String(hit.regionName || ""), st, v: 2 };
  });
}
// ---- v239: 📡 공식 도착정보 채점을 기록하는 모든 노선으로 — 경기·인천(TAGO)은 노선 전체 도착 API가 없어서
//   노선마다 정류장 4곳(노선 15·35·55·75% 지점)을 골라 돌아가며 「정류장 도착정보」를 불러요. 한 번 부르면 그 정류장에 서는 기록 노선이 다 같이 채점돼요.
//   남기는 모양은 서울과 같아요: glog (노선#eta) [정류장순번, 남은 초, 차량ID(TAGO는 없음 → "")]. 새 노선을 추가해도 자동으로 들어가요
// v242: 채점을 꼭 하는 주요 정류장 번호(TAGO nodeno·경기 모바일번호). 노선 위치는 이미 노선 전체를 기록하니, 정류장 단위 기록 대신 여기서 「공식 도착예측 채점」만 해요
const ETA_KEY = new Set(["38651", "38393", "38411", "38489", "39929", "38452", "38397"]);
async function etaStations(env, d, src, n, day, tmin) {
  const Rs = src === "gg" ? groutesOf(env) : troutesOf(env), pre = src === "gg" ? "grt:" : "trt:";
  const rows = (await d.prepare(`SELECT k, v FROM rtcache WHERE k>=?1 AND k<?2`).bind(pre, pre.slice(0, -1) + ";").all()).results || [];
  const info = new Map(rows.map((r) => { try { return [r.k.slice(pre.length), JSON.parse(r.v)]; } catch (e) { return [r.k, null]; } }));
  const pool = new Map(), byRid = new Map();
  for (const R of Rs) {
    const I = info.get(R.name);
    if (!I || !I.rid || !I.st || !I.st.length || I.v !== 2) continue;
    byRid.set(String(I.rid), { R, I });
    const L = I.st.length;
    for (const f of [0.15, 0.35, 0.55, 0.75]) { const x = I.st[Math.min(L - 1, Math.floor(L * f))]; if (x && x[3]) pool.set(x[3], { id: x[3], city: I.city || String(R.city || "23").split("|")[0] }); }
    for (const x of I.st) if (x[3] && ETA_KEY.has(String(x[1]))) pool.set(x[3], { id: x[3], city: I.city || String(R.city || "23").split("|")[0], key: 1 });   // v242: 형이 고른 주요 정류장(송도 등)은 노선과 상관없이 늘 채점
  }
  const P = [...pool.values()].sort((a, b) => ((b.key || 0) - (a.key || 0)) || (a.id < b.id ? -1 : 1));
  if (!P.length) return;
  const ck = "etaptr:" + src, cur = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(ck).first();
  let ptr = cur ? +JSON.parse(cur.v).i || 0 : 0;
  const out = new Map();
  for (let j = 0; j < Math.min(n, P.length); j++) {
    const S = P[ptr % P.length]; ptr++;
    try {
      if (src === "gg") {
        const items = rowsOf(await gg(env, "busarrivalservice/v2/getBusArrivalListv2", { stationId: S.id }), "routeId") || [];
        for (const x of items) {
          const hit = byRid.get(String(x.routeId)); if (!hit) continue;
          const sec = +x.predictTimeSec1 || (+x.predictTime1 ? +x.predictTime1 * 60 : 0), veh = String(x.vehId1 || x.plateNo1 || "");
          let o = +x.staOrder; if (!o) { const st = hit.I.st.find((y) => y[3] === S.id); o = st ? st[0] : 0; }
          if (sec > 0 && o) (out.get(hit.R.name) || out.set(hit.R.name, []).get(hit.R.name)).push(ggEtaExt([o, sec, veh], x));   // v367: 4번째 = [몇 정류장 전, 상태] · 5·6번째 = 두 번째 차
        }
      } else {
        const items = await tago(env, "ArvlInfoInqireService/getSttnAcctoArvlPrearngeInfoList", { cityCode: S.city, nodeId: S.id, numOfRows: "60" });
        for (const x of items) {
          const hit = byRid.get(String(x.routeid)); if (!hit) continue;
          const st = hit.I.st.find((y) => y[3] === S.id), sec = +x.arrtime || 0;
          if (st && sec > 0) (out.get(hit.R.name) || out.set(hit.R.name, []).get(hit.R.name)).push(x.arrprevstationcnt != null && x.arrprevstationcnt !== "" ? [st[0], sec, "", [+x.arrprevstationcnt]] : [st[0], sec, ""]);   // v367: 4번째 = [몇 정류장 전]
        }
      }
    } catch (e) { }
  }
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify({ i: ptr % 100000, n: P.length })).run();
  for (const [name, list] of out) {
    // 같은 분에 이미 남긴 게 있으면 합쳐요(짝수·홀수 분 둘 다 부를 때)
    const ex = await d.prepare(`SELECT v FROM glog WHERE day=?1 AND route=?2 AND t=?3`).bind(day, name + "#eta", tmin).first();
    const v = ex ? JSON.parse(ex.v).concat(list) : list;
    await d.prepare(`INSERT INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(day, route, t) DO UPDATE SET v=?4`).bind(day, name + "#eta", tmin, JSON.stringify(v)).run();
  }
}
// ---- v239: 📋 기록하는 노선 전체 목록(백업 봇이 이걸 보고 노선을 정해요 → 새 노선을 서버에 넣으면 백업·통계·채점이 자동으로 따라와요)
function recRoutes(env) {
  return [...sRoutesOf(env).map((r) => ({ name: r.name, src: "se" })), ...groutesOf(env).map((r) => ({ name: r.name, src: "gg" })), ...troutesOf(env).map((r) => ({ name: r.name, src: "tg" }))];
}
// ---- v461: 🕒 서버가 바로 만드는 예상시간표 — GitHub 봇(stats/)은 노선이 1,800개로 늘어 못 따라와서, 서버에 있는 위치 기록(glog)에서 노선 하나씩 그때그때 만들어요. 외부 호출 없음, 하루 한 번 계산해 저장
//   GET /rectt?route=대전102 → {ok, st:[[순번,번호,이름]], days:{wk,sat,sun}} · GET /rectt?route=대전102&o=12 → 그 정류장 시간표 {cats:{wk,sat,sun:[{e,lo,hi,n,d}]}}
// v476: 떠난 뒤 혼잡도(0~4)·저상(0 모름·1 아님·2 저상)·남은 좌석(0 모름, 1 = 0석 … 최대 61)을 숫자 하나로 묶어요 — 시각 숫자에 얹어 저장해서 자리를 거의 안 먹어요
const rcCode = (x) => (x[4] >= 1 && x[4] <= 4 ? +x[4] : 0) + 5 * (x[5] == null ? 0 : x[5] ? 2 : 1) + 15 * (x[3] != null && +x[3] >= 0 ? Math.min(60, +x[3]) + 1 : 0);
const rcPack = (t, c) => c ? Math.round(t * 10) + c * 1e5 : t, rcOpen = (v) => v >= 1e5 ? [(v % 1e5) / 10, Math.floor(v / 1e5)] : [v, 0];
function rcInfo(rows, C) {   // 회차마다 혼잡도·좌석·저상 요약(봇 통계와 같은 모양)
  for (const x of rows) { const cg = {}, s = {}, lo = [], O = []; for (const [ds, t] of Object.entries(x.d)) { const c = C[ds + "|" + t]; if (!c) continue; const co = c % 5, l = Math.floor(c / 5) % 3, so = Math.floor(c / 15); if (co) { cg[ds] = [0, co]; O.push(co); } if (l) lo.push(l - 1); if (so) s[ds] = so - 1; }
    if (O.length) { x.cg = cg; const n = {}; O.forEach((v) => (n[v] = (n[v] || 0) + 1)); x.cgo = +Object.entries(n).sort((a, b) => b[1] - a[1])[0][0]; }
    const V = Object.values(s).sort((a, b) => a - b); if (V.length) { x.s = s; x.sm = V[V.length >> 1]; x.sp = Math.round(100 * V.filter((v) => v > 0).length / V.length) / 100; }
    if (lo.length) x.lf = Math.round(100 * lo.reduce((a, b) => a + b, 0) / lo.length) / 100; }
  return rows;
}
function rcPass(rows) {   // rows: [{t, v}] 하루치 → [[순번, 분]] — 같은 차가 앞으로 나아간 두 기록 사이를 고르게 나눠 통과 시각을 추정
  const tr = new Map(), out = [], last = new Map();
  for (const r of rows) { let a = r.v; if (typeof a === "string") try { a = JSON.parse(a); } catch (e) { a = null; } if (!Array.isArray(a)) continue; for (const x of a) { const o = +x[1]; if (!(o > 0)) continue; const k = String(x[0]); (tr.get(k) || tr.set(k, []).get(k)).push([+r.t, o, rcCode(x)]); } }
  const put = (k, o, t, c) => { const q = k + "|" + o, p = last.get(q); if (p != null && t - p < 20) return; last.set(q, t); out.push([o, Math.round(t * 10) / 10, c]); };
  for (const [k, P] of tr) { P.sort((p, q) => p[0] - q[0]);
    for (let i = 1; i < P.length; i++) { const [t1, o1] = P[i - 1], [t2, o2] = P[i], dt = t2 - t1, dn = o2 - o1; if (dn <= 0 || dn > 25 || dt <= 0 || dt > 13) continue;
      for (let o = o1 + 1; o <= o2; o++) put(k, o, t1 + dt * (o - o1) / dn, P[i][2]); } }
  return out;
}
function rcSlots(B) {   // {날짜: [분]} → 비슷한 시각(7분 안)끼리 묶은 회차
  const S = [], md = (a) => { const s = [...a].sort((p, q) => p - q), n = s.length; return n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2; };
  for (const ds of Object.keys(B).sort((p, q) => B[q].length - B[p].length)) for (const t of [...B[ds]].sort((p, q) => p - q)) { let b = null; for (const s of S) { if (ds in s.d) continue; const df = Math.abs(s.t - t); if (df <= 7 && (!b || df < Math.abs(b.t - t))) b = s; } if (b) { b.d[ds] = t; b.t = md(Object.values(b.d)); } else S.push({ t, d: { [ds]: t } }); }
  return S.map((s) => { const v = Object.values(s.d); return { e: Math.round(s.t * 10) / 10, lo: Math.min(...v), hi: Math.max(...v), n: v.length, ess: v.length, d: s.d }; }).sort((p, q) => p.e - q.e);
}
// s509: 예상시간표가 아직 비어 있는 까닭 — {k: today 오늘부터 모으는 중 · idle 물어봤지만 다니는 차가 안 잡힘 · drop 차는 있는데 자리를 모름 · nofind 노선을 못 찾음 · queue 차례를 기다림, n 오늘 적은 횟수, t 마지막 분, f·l 첫차·막차, iv 배차, a·b 기점·종점}
async function recWhy(d, env, rt, td) {
  const [g, K] = await Promise.all([d.prepare(`SELECT COUNT(*) AS n, MAX(t) AS t FROM glog WHERE day=?1 AND route=?2`).bind(td, rt).first(), d.prepare(`SELECT k, at, v FROM rtcache WHERE k IN (?1, ?2, ?3, ?4, 'tgdrop')`).bind("tpl:" + rt, "gidle:" + rt, "trt:" + rt, "grt:" + rt).all()]);
  const M = new Map(((K && K.results) || []).map((x) => [x.k, x])), js = (k) => { try { return JSON.parse((M.get(k) || {}).v || "null"); } catch (e) { return null; } }, P = js("tpl:" + rt), dr = (js("tgdrop") || {})[rt], n = (g && g.n) || 0;
  const o = { k: n ? "today" : !M.has("trt:" + rt) && !M.has("grt:" + rt) ? "nofind" : dr ? "drop" : M.has("gidle:" + rt) ? "idle" : "queue", n, t: n ? g.t : null };
  if (P) Object.assign(o, tplNoHr(P) ? {} : { f: P.f, l: P.l }, { iv: P.iv || 0, a: P.a || "", b: P.b || "" });
  return o;
}
async function recTtApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const rt = String(url.searchParams.get("route") || "").slice(0, 60);
  if (!recRoutes(env).some((x) => x.name === rt)) return J({ ok: false, error: "route" }, 400);
  const now = kstNow(), td = kstDay(now);
  const c0 = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind("rectt:" + rt + ":3").first().catch(() => null);   // s509: 기록이 하루도 없던 노선은 12시간이 아니라 30분마다, 날이 바뀌면 바로 다시 세요
  if (c0 && c0.v.length < 60000) try { const o = JSON.parse(c0.v); if (!Object.keys(o.days || {}).length && (o.day !== td || Date.now() - c0.at > 30 * 60e3)) await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind("rectt:" + rt + ":3").run(); } catch (e) {}
  const V = await rtCached(d, "rectt:" + rt + ":3", 12 * 3600e3, async () => {   // v462: 빈 결과가 저장돼 있어서 이름을 바꿈
    const st = await recStOf(env, d, rt), P = {}, days = {}; if (!st.length) throw new Error("정류장 목록 없음");   // v462: 빈 목록은 저장하지 않아요
    for (let i = 14; i >= 1; i--) { const day = kstDay(new Date(now.getTime() - i * 86400e3)), { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(day, rt).all(); if (!results || !results.length) continue;
      const L = rcPass(results); if (!L.length) continue; days[day] = dayCat(Date.parse(day + "T12:00:00+09:00")); for (const [o, t, c] of L) { const a = P[o] || (P[o] = {}); (a[day] || (a[day] = [])).push(rcPack(t, c)); } }
    if (JSON.stringify(P).length > 1.7e6) for (const a of Object.values(P)) for (const k of Object.keys(a)) a[k] = a[k].map((v) => rcOpen(v)[0]);   // 너무 크면 시각만
    return { day: td, st: st.map((x) => [+x[0], String(x[1] || ""), String(x[2] || "")]), days, P };
  });
  const by = { wk: [], sat: [], sun: [] }; for (const [k, c] of Object.entries(V.days || {})) by[c].push(k);
  const o = url.searchParams.get("o");
  if (!(V.st || []).length) return J({ ok: false, error: V.err || "empty", route: rt, why: await recWhy(d, env, rt, td).catch(() => null) }, 200, "no-store");
  if (o == null && !(by.wk.length + by.sat.length + by.sun.length)) return J({ ok: true, route: rt, st: V.st || [], days: by, why: await recWhy(d, env, rt, td).catch(() => null) }, 200, "public, max-age=300");
  if (o == null) return J({ ok: true, route: rt, st: V.st || [], days: by }, 200, "public, max-age=3600");
  const X = (V.P || {})[String(+o)] || {}, cats = {}; for (const c of ["wk", "sat", "sun"]) { const B = {}; const C = {}; for (const k of by[c]) if (X[k]) B[k] = X[k].map((v) => { const [t, q] = rcOpen(v); if (q) C[k + "|" + t] = q; return t; }); cats[c] = rcInfo(rcSlots(B), C); }
  return J({ ok: true, route: rt, ord: +o, station: (V.st || []).find((x) => x[0] === +o) || null, cats }, 200, "public, max-age=3600");
}
// ---- v239: 🚦 실시간 구간 소요 — 오늘 최근 45분 동안 이 노선 버스들이 정류장 사이를 실제로 몇 분에 지났는지(위치 기록으로 계산).
//   길찾기가 과거 기록(같은 시간대 중앙값)과 비교해 「지금 이 구간이 평소보다 막히는지」를 구간마다 알아요. 2분 저장, 외부 호출 없음
async function rtSegApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const rt = String(url.searchParams.get("route") || "");
  if (!recRoutes(env).some((r) => r.name === rt)) return J({ ok: false, error: "route" }, 400);
  const now = kstNow(), day = kstDay(now), tmin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const v = await rtCached(d, "rtseg:" + rt, 2 * 60e3, async () => {
    const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 AND t>=?3 ORDER BY t`).bind(day, rt, tmin - 45).all();
    const tr = new Map();
    for (const r of results || []) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} for (const x of a) { const k = String(x[0]); (tr.get(k) || tr.set(k, []).get(k)).push([r.t, +x[1]]); } }
    const per = {};
    for (const pts of tr.values()) {
      for (let i = 1; i < pts.length; i++) {
        const [t1, o1] = pts[i - 1], [t2, o2] = pts[i], dt = t2 - t1, dn = o2 - o1;
        if (dt <= 0 || dt > 8 || dn < 1 || dn > 8) continue;
        const m = dt / dn;
        for (let k = o1; k < o2; k++) (per[k] || (per[k] = [])).push(m);
      }
    }
    const seg = {};
    for (const [k, a] of Object.entries(per)) { a.sort((x, y) => x - y); seg[k] = [Math.round(a[a.length >> 1] * 100) / 100, a.length]; }
    return { seg, n: tr.size };
  });
  return J({ ok: true, route: rt, seg: v.seg || {}, nveh: v.n || 0, age: v.age || 0 }, 200, "public, max-age=60");
}
// ---- v272: 🔗 구간 공유표 — 기록하는 모든 노선(서울·경기·TAGO)의 최근 45분 위치 기록을 「정류장 A → 정류장 B」 구간으로 쪼개 합쳐요.
//   같은 구간을 지나는 다른 버스(기록 안 하는 노선 포함)도 이 실측을 빌려 써요. 키 = 정류장번호|이름 앞 4글자(번호 없는 미정차 지점은 이름만)
//   같은 구간을 다른 노선이 지나도 정류장 번호가 같아야 합쳐져서, 중앙차로·가로변 정류장은 자동으로 따로 세요. 외부 API 호출 없음(정류장 목록은 저장된 것만), 3분 저장
const corKey = (ars, nm) => { const a = String(ars || "").replace(/\D/g, ""), n = String(nm || "").replace(/[\s.·]/g, ""); return a ? a + "|" + n.slice(0, 4) : "|" + n; };
// ---- s479: 🛣 같은 길 실측 빌려 쓰기 — 기록 노선이 지나간 「정류장·IC·JC·TG → 다음 지점」 소요를 요일·시간대별로 모아, 기록하지 않는 광역버스도 같은 길이면 그 값으로 계산해요
//   예) M5107·5000·M4130 = 오산5300·안성4401(오산~양재) + 용인8100(판교~한남~남대문). GET /expseg?c=wk|sat|sun&h=시&live=1
function expHops(rows) {   // rows [{t, v}] → [[순번, 들어간 분, 다음 순번까지 걸린 분]]
  const tr = new Map(), out = [];
  for (const r of rows) { let a = []; try { a = JSON.parse(r.v); } catch (e) {} if (!Array.isArray(a)) continue; for (const x of a) { const o = +x[1]; if (!(o > 0)) continue; const k = String(x[0]); (tr.get(k) || tr.set(k, []).get(k)).push([+r.t, o]); } }
  for (const P of tr.values()) { P.sort((p, q) => p[0] - q[0]); let first = new Map([[P[0][1], null]]);   // 처음 보인 자리는 언제 닿았는지 몰라서 비워 둬요
    const flush = () => { for (const [o, t] of first) { const u = first.get(o + 1); if (t != null && u != null && u > t && u - t <= 75) out.push([o, t, Math.round((u - t) * 10) / 10]); } };
    for (let i = 1; i < P.length; i++) { const [t1, o1] = P[i - 1], [t2, o2] = P[i], dt = t2 - t1, dn = o2 - o1; if (dn === 0 && dt <= 30) continue;
      if (dn < 0 || dn > 25 || dt > 13) { flush(); first = new Map([[o2, null]]); continue; }
      for (let o = o1 + 1; o <= o2; o++) if (!first.has(o)) first.set(o, t1 + dt * (o - o1) / dn); }
    flush(); }
  return out;
}
// 지점 이름표: 정류장 번호가 있으면 번호+이름 앞 4자, 없으면(IC·JC·TG 경유 지점) 「(경유)·(미정차)」를 뗀 이름
const expKey = (ars, nm) => { const a = String(ars || "").replace(/\D/g, ""); return a ? a + "|" + String(nm || "").replace(/[\s.·]/g, "").slice(0, 4) : "|" + String(nm || "").replace(/\((경유|미정차|미경유|가상|중|광역)\)/g, "").replace(/[\s.·()\-]/g, ""); };
// 기록 노선 전체(1,700개+)의 정류장 표 — 한 덩어리로 저장하면 D1 한 칸 2MB를 넘어서(약 4MB) 못 담아요. 서버 메모리에 30분 들고 있어요
let EXPM = { at: 0, p: null };
// s484: 📦 표 압축본 — 서버가 깨어날 때마다 노선 1,700개를 다시 읽느라 5초씩 걸리던 것. 이름표를 한 번씩만 적고 번호로 가리켜서 몇 조각으로 저장해 두고, 요청 때는 그것만 읽어요(6시간마다 뒤에서 새로 만듦)
const EXPIX = "expix2:";
function expPack(X) {
  const K = [], id = new Map(), nid = (k) => { let v = id.get(k); if (v == null) { v = K.length; id.set(k, v); K.push(k); } return v; }, rk = X.R.map(() => []);
  for (const [k, a] of X.raw) for (const [ri, q] of a) rk[ri].push([q, nid(k)]);
  const rows = X.R.map((x, i) => [x.n, ...x.m, x.s.map((y) => y[0]), x.s.map((y) => nid(y[1])), rk[i].map((y) => y[0]), rk[i].map((y) => y[1])]);
  return { K, rows };
}
function expUnpack(P) {
  const { K, rows } = P, R = [], ix = new Map(), raw = new Map();
  for (const w of rows) { const ri = R.length, s = w[4].map((q, i) => [q, K[w[5][i]]]); R.push({ n: w[0], s, m: [w[1], w[2], w[3]] });
    s.forEach(([, k], q) => { if (k.length > 1) { const a = ix.get(k); if (a) a.push([ri, q]); else ix.set(k, [[ri, q]]); } });
    w[6].forEach((q, i) => { const k = K[w[7][i]], a = raw.get(k); if (a) a.push([ri, q]); else raw.set(k, [[ri, q]]); }); }
  return { R, ix, raw, by: new Map(R.map((x, i) => [x.n, i])) };
}
async function expSave(d, X) {
  const s = JSON.stringify(expPack(X)), N = 450000, n = Math.ceil(s.length / N), at = Date.now(), Q = [];
  for (let i = 0; i < n; i++) Q.push(d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(EXPIX + String(i).padStart(2, "0"), at, n + "|" + s.slice(i * N, (i + 1) * N)).run());
  await Promise.all(Q); return n;
}
async function expLoad(d) {
  const L = (await d.prepare(`SELECT k, at, v FROM rtcache WHERE k>=?1 AND k<?2 ORDER BY k`).bind(EXPIX, EXPIX + "~").all()).results || []; if (!L.length) return null;
  const n = parseInt(L[0].v, 10), P = L.slice(0, n); if (!(n > 0) || P.length < n || P.some((x) => x.at !== P[0].at || parseInt(x.v, 10) !== n)) return null;
  const X = expUnpack(JSON.parse(P.map((x) => x.v.slice(x.v.indexOf("|") + 1)).join(""))); X.at = P[0].at; return X;
}
function expIndex(env, d, fresh) {
  if (!fresh && EXPM.p && Date.now() - EXPM.at < 30 * 60e3) return EXPM.p;
  EXPM = { at: Date.now(), p: (async () => {
    if (!fresh) { try { const X = await expLoad(d); if (X && X.R.length && Date.now() - X.at < 7 * 86400e3) return X; } catch (e) {} }
    const src = new Map(recRoutes(env).map((r) => [r.name, r.src])), TC = new Map(troutesOf(env).map((r) => [r.name, String(r.city || "23").split("|")[0]])), R = [], ix = new Map(), raw = new Map();
    for (const p of ["srt:", "grt:", "trt:"]) { let last = p; for (;;) { const rows = (await d.prepare(`SELECT k, v FROM rtcache WHERE k>?1 AND k<?2 ORDER BY k LIMIT 300`).bind(last, p.slice(0, 3) + ";").all()).results || [];
      for (const x of rows) { const nm = x.k.slice(4); if (!src.has(nm)) continue; let o = null; try { o = JSON.parse(x.v); } catch (e) {} const st = (o && (o.st || (o.v && o.v.st))) || []; if (st.length < 2) continue;
        const ri = R.length, s = st.map((y) => [+y[0], expKey(y[1], y[2])]).sort((a, b) => a[0] - b[0]); R.push({ n: nm, s, m: [src.get(nm), String((o && o.rid) || ""), (o && o.city) || TC.get(nm) || ""] });
        s.forEach(([, k], q) => { if (k.length > 1) (ix.get(k) || ix.set(k, []).get(k)).push([ri, q]); });
        for (const y of st) { const k = corKey(y[1], y[2]); (raw.get(k) || raw.set(k, []).get(k)).push([ri, +y[0]]); } }
      if (rows.length < 300) break; last = rows[rows.length - 1].k; } }
    const X = { R, ix, raw, by: new Map(R.map((x, i) => [x.n, i])), at: Date.now() };
    if (R.length) { try { await expSave(d, X); } catch (e) {} }
    return X;
  })() };
  EXPM.p.then((x) => { if (!x.R.length) EXPM = { at: 0, p: null }; }).catch(() => { EXPM = { at: 0, p: null }; });
  return EXPM.p;
}
const expBand = (h) => h < 6 ? 5 : h < 10 ? h : h < 16 ? h - h % 2 : h < 20 ? h : h - h % 2;   // 출퇴근은 1시간, 낮·밤은 2시간 묶음
// 노선 하나: 어제까지 새 날짜만 읽어 {요일묶음: {순번: {시간대: [날마다 중앙값, 최근 10일]}}}에 더해요
async function expHist(env, d, rt) {
  const now = kstNow(), yst = kstDay(new Date(now.getTime() - 86400e3)), k = "exph2:" + rt, row = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(k).first();
  let o = null; try { o = row && JSON.parse(row.v); } catch (e) {} if (!o || !o.H) o = { last: "", H: {}, n: 0 };
  if (o.last < yst) {
    const days = []; for (let i = 14; i >= 1; i--) { const y = kstDay(new Date(now.getTime() - i * 86400e3)); if (y > o.last) days.push(y); }
    const { results } = await d.prepare(`SELECT day, t, v FROM glog WHERE route=?1 AND day IN (${days.map((_, i) => "?" + (i + 2)).join(",")}) ORDER BY day, t`).bind(rt, ...days).all(), by = new Map();
    for (const x of results || []) (by.get(x.day) || by.set(x.day, []).get(x.day)).push(x);
    for (const [day, rows] of by) { const c = dayCat(Date.parse(day + "T12:00:00+09:00")), C = o.H[c] || (o.H[c] = {}), T = new Map();
      for (const [q, t, m] of expHops(rows)) { const z = q + "|" + expBand(Math.floor(t / 60) % 24); (T.get(z) || T.set(z, []).get(z)).push(m); }
      for (const [z, a] of T) { const [q, b] = z.split("|"), O = C[q] || (C[q] = {}), L = O[b] || (O[b] = []); L.push(cpMed(a)); if (L.length > 10) L.shift(); } if (T.size) o.n++; }
    o.last = yst;
  }
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), JSON.stringify(o)).run();
  try { await expMini(d, rt, o.H); } catch (e) {}
  return o;
}
// s484: 길찾기용 작은 표 — {순번: [시간대 14개의 소요]}를 요일 묶음마다 한 줄로(expAt의 앞뒤 시간대·하루·아무 날 대신 쓰기까지 미리 계산). 노선 60개를 읽어도 가벼워요
async function expMini(d, rt, H) {
  const os = new Set(); Object.values(H || {}).forEach((C) => Object.keys(C).forEach((q) => os.add(q)));
  await Promise.all(["wk", "sat", "sun"].map((c) => { const M = {}; for (const q of os) M[q] = EXP_BD.map((b) => { const e = expAt(H, c, q, b); return e ? Math.round(e[0] * 100) / 100 : null; }); return d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(`exph3:${c}:${rt}`, Date.now(), JSON.stringify(M)).run(); }));
}
const EXP_BD = [5, 6, 7, 8, 9, 10, 12, 14, 16, 17, 18, 19, 20, 22];
const expAt = (H, c, q, h) => {   // 그 시간대 → 앞뒤 시간대 → 그 요일 하루 → 아무 날
  const O = (H[c] || {})[q] || {}, i = EXP_BD.indexOf(expBand(h)), a = O[EXP_BD[i]] || []; if (a.length >= 2) return [cpMed(a), a.length];
  const b = [...a, ...(O[EXP_BD[i - 1]] || []), ...(O[EXP_BD[i + 1]] || [])]; if (b.length >= 2) return [cpMed(b), b.length];
  const e = Object.values(O).flat(); if (e.length >= 2) return [cpMed(e), e.length];
  const g = Object.values(H).flatMap((C) => Object.values(C[q] || {}).flat()); return g.length ? [cpMed(g), g.length] : null;
};
async function expTick(env) {   // 짝수 분마다: 오늘 아직 안 정리한 노선 6개씩 (하루 약 4,300개까지)
  const d = await db(env); if (!d) return; const now = kstNow(); if (now.getUTCHours() === 0 && now.getUTCMinutes() < 10) return;
  let X = await expIndex(env, d); if (Date.now() - (X.at || 0) > 6 * 3600e3) X = await expIndex(env, d, 1); const t0 = Date.parse(kstDay(now) + "T00:00:00+09:00");
  const at = new Map(((await d.prepare(`SELECT k, at FROM rtcache WHERE k>'exph2:' AND k<'exph2;'`).all()).results || []).map((x) => [x.k.slice(6), x.at]));
  const T = X.R.filter((r) => (at.get(r.n) || 0) < t0).sort((p, q) => (at.get(p.n) || 0) - (at.get(q.n) || 0)).slice(0, 6); for (const r of T) { try { await expHist(env, d, r.n); } catch (e) {} }
}
// POST /expseg {l:[[지점,…],…](길찾기 후보 노선들), h, c?, live, rs?:[정류장 키,…]} → 그 길과 겹치는 기록 노선(최대 60개)의 지점별 소요. GET은 진행 상황
async function expSegApi(req, env, url, ctx) {
  const d = await db(env); if (!d) return NO_DB(); const t9 = Date.now(), ms = {};
  const X = await expIndex(env, d), now = kstNow(), day = kstDay(now), tmin = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (req.method !== "POST") { const t0 = Date.parse(day + "T00:00:00+09:00"), S0 = (await d.prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN at>=?1 THEN 1 ELSE 0 END) AS t FROM rtcache WHERE k>'exph2:' AND k<'exph2;'`).bind(t0).first()) || {}; return new Response([`[같은 길 실측 빌려 쓰기]`, `기록 노선 ${X.R.length.toLocaleString()}개 · 지점 ${X.ix.size.toLocaleString()}곳 · 두 노선 넘게 겹치는 지점 ${[...X.ix.values()].filter((a) => new Set(a.map((z) => z[0])).size > 1).length.toLocaleString()}곳`, `구간 소요를 정리한 노선 ${(+S0.n || 0).toLocaleString()}개 (오늘 새로 ${(+S0.t || 0).toLocaleString()}개) · 2분마다 6개씩`].join("\n"), { headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } }); }
  ms.ix = Date.now() - t9; let B = {}; try { B = await req.json(); } catch (e) {} const LN = (Array.isArray(B.l) ? B.l : []).slice(0, 80).map((a) => (Array.isArray(a) ? a : []).slice(0, 220).map((x) => String(x).slice(0, 40)));
  const c = /^(wk|sat|sun)$/.test(B.c || "") ? B.c : dayCat(Date.now()), h = +B.h >= 0 && +B.h < 24 ? Math.floor(+B.h) : now.getUTCHours(), live = !!B.live, out = { ok: true, c, h, live, r: {} };
  if (Array.isArray(B.rs)) { const keys = {}, routes = {}; for (const k of B.rs.slice(0, 4000)) { const a = X.raw.get(String(k)); if (!a) continue; keys[k] = a.map(([ri, q]) => { const r = X.R[ri]; routes[r.n] = r.m; return [r.n, q]; }); } out.keys = keys; out.routes = routes; }
  const cov = new Map();   // 노선 → 덮는 구간들
  LN.forEach((K, li) => { for (let i = 0; i < K.length - 1; i++) { const A = X.ix.get(K[i]); if (!A) continue; for (let j = i + 1; j <= Math.min(i + 6, K.length - 1); j++) { const Bx = X.ix.get(K[j]); if (!Bx) continue; const at = new Map(); for (const [r, q] of Bx) (at.get(r) || at.set(r, []).get(r)).push(q);
    for (const [r, p] of A) { const q = at.get(r); if (q && q.some((z) => z > p && z - p <= j - i + 6)) { (cov.get(r) || cov.set(r, new Set()).get(r)).add(li * 1000 + i); } } } } });
  const pick = [], cnt = new Map(), P = [...cov].sort((a, b) => b[1].size - a[1].size).slice(0, 400);
  while (P.length && pick.length < 60) { let bi = -1, bv = 0; P.forEach(([, s], i) => { let v = 0; for (const x of s) { const n = cnt.get(x) || 0; v += n === 0 ? 4 : n === 1 ? 1 : 0; } if (v > bv) { bv = v; bi = i; } }); if (bi < 0) break; const [r, s] = P.splice(bi, 1)[0]; pick.push(X.R[r]); for (const x of s) cnt.set(x, (cnt.get(x) || 0) + 1); }   // 같은 구간은 두 노선까지, 넓게 덮는 노선부터
  if (!pick.length) return J(out, 200, "no-store");
  const q$ = (n, a) => Array.from({ length: n }, (_, i) => "?" + (i + a)).join(",");
  const bd = EXP_BD.indexOf(expBand(h)), HH = new Map(), bg = (p) => { try { if (ctx) ctx.waitUntil(p.catch(() => {})); } catch (e) {} return p; };
  // s484: 오늘 실측(glog)과 지난 기록을 동시에 읽어요. 실측은 1.5초까지만 기다리고, 늦으면 지난 기록으로
  const liveQ = live ? bg(d.prepare(`SELECT route, t, v FROM glog WHERE day=?1 AND route IN (${q$(pick.length, 3)}) AND t>=?2`).bind(day, tmin - 110, ...pick.map((x) => x.n)).all()) : null;
  ((await d.prepare(`SELECT k, v FROM rtcache WHERE k IN (${q$(pick.length, 1)})`).bind(...pick.map((x) => `exph3:${c}:${x.n}`)).all()).results || []).forEach((x) => { try { HH.set(x.k.slice(7 + c.length), JSON.parse(x.v)); } catch (e) {} });
  const miss = pick.filter((x) => !HH.has(x.n)); ms.hh = Date.now() - t9; ms.miss = miss.length;
  if (miss.length) { const mk = (async () => { const ol = new Map(((await d.prepare(`SELECT k, v FROM rtcache WHERE k IN (${q$(miss.length, 1)})`).bind(...miss.map((x) => "exph2:" + x.n)).all()).results || []).map((x) => [x.k.slice(6), x.v])); await Promise.all(miss.map(async (x, i) => { let H = null; try { H = JSON.parse(ol.get(x.n)).H; } catch (e) {} if (H) { const M = {}; const os = new Set(); Object.values(H).forEach((C) => Object.keys(C).forEach((q) => os.add(q))); for (const q of os) { const e = expAt(H, c, q, h); if (e) { M[q] = []; M[q][bd] = e[0]; } } HH.set(x.n, M); bg(expMini(d, x.n, H)); } else if (i < 8) { try { const o = await expHist(env, d, x.n), M = {}; Object.values(o.H).forEach((C) => Object.keys(C).forEach((q) => { const e = expAt(o.H, c, q, h); if (e) { M[q] = []; M[q][bd] = e[0]; } })); HH.set(x.n, M); } catch (e) {} } })); })();
    let t; await Promise.race([bg(mk), new Promise((q) => { t = setTimeout(q, 1500); })]).catch(() => {}); clearTimeout(t); }
  const T = new Map(); if (live) { let t; const q = (await Promise.race([liveQ, new Promise((z) => { t = setTimeout(() => z(null), 1500); })]).catch(() => null)) || {}, by = new Map(); clearTimeout(t); ms.live = Date.now() - t9; for (const x of q.results || []) (by.get(x.route) || by.set(x.route, []).get(x.route)).push(x);
    for (const [rt, rows] of by) for (const [o, t, m] of expHops(rows)) if (t + m >= tmin - 60) { const k = rt + "|" + o; (T.get(k) || T.set(k, []).get(k)).push(m); } }
  const need = new Set(LN.flat());
  for (const x of pick) { const H = HH.get(x.n) || {}, k = [], m = [], n = []; let any = 0; x.s.forEach(([o, key], i) => { const nx = x.s[i + 1]; let q = null, w = 0; if (nx && nx[0] === o + 1) { const t = T.get(x.n + "|" + o); if (t) { q = cpMed(t); w = -t.length; } else { const e = (H[o] || [])[bd]; if (e != null) { q = e; w = 2; } } } if (q != null) any++; k.push(need.has(key) ? key : ""); m.push(q == null ? null : Math.round(q * 10) / 10); n.push(w); }); if (any) out.r[x.n] = { k, m, n }; }
  out.ms = { ...ms, all: Date.now() - t9 }; return J(out, 200, "no-store");
}
async function corSegApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const now = kstNow(), day = kstDay(now), tmin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const v = await rtCached(d, "corseg2", 3 * 60e3, async () => {
    const names = new Set(recRoutes(env).map((r) => r.name));
    const sr = (await d.prepare(`SELECT k, v FROM rtcache WHERE (k>='srt:' AND k<'srt;') OR (k>='grt:' AND k<'grt;') OR (k>='trt:' AND k<'trt;')`).all()).results || [];
    const ST = new Map();   // 노선 → (순번 → 키)
    for (const r of sr) { const nm = r.k.slice(4); if (!names.has(nm)) continue; let o = null; try { o = JSON.parse(r.v); } catch (e) {} const st = (o && (o.st || (o.v && o.v.st))) || []; if (!st.length) continue; const m = new Map(); for (const x of st) m.set(+x[0], corKey(x[1], x[2])); ST.set(nm, m); }
    for (const r of sRoutesOf(env)) if (!ST.has(r.name)) { try { const st = await sStations(env, r.name); if (st.length) ST.set(r.name, new Map(st.map((x) => [+x[0], corKey(x[1], x[2])]))); } catch (e) {} }   // 서울 노선 정류장 목록(7일 저장, 처음 한 번만 부름)
    const { results } = await d.prepare(`SELECT route, t, v FROM glog WHERE day=?1 AND t>=?2 AND substr(route,1,1)<>'@' AND instr(route,'#')=0`).bind(day, tmin - 85).all();
    const by = new Map();
    for (const r of results || []) if (ST.has(r.route)) (by.get(r.route) || by.set(r.route, []).get(r.route)).push(r);
    const per = new Map();   // s479: 예전엔 순번이 바뀌는 순간의 2~4분만 재서, 한 구간에 오래 머물수록(막힐수록) 짧게 나왔어요. 이제 「그 정류장에 닿은 시각 → 다음 정류장에 닿은 시각」
    for (const [rt, rows] of by) { const M = ST.get(rt); for (const [o, t0, m] of expHops(rows)) { if (t0 + m < tmin - 45) continue; const a = M.get(o), b = M.get(o + 1); if (!a || !b || a === b) continue; const key = a + ">" + b, e = per.get(key) || per.set(key, { m: [], r: new Set() }).get(key); e.m.push(m); e.r.add(rt); } }
    const seg = {};
    for (const [key, e] of per) { e.m.sort((x, y) => x - y); seg[key] = [Math.round(e.m[e.m.length >> 1] * 100) / 100, e.m.length, e.r.size]; }
    const K = Object.keys(seg); if (K.length > 24000) { K.sort((a, b) => seg[b][1] - seg[a][1]); for (const k of K.slice(24000)) delete seg[k]; }   // s479: 2MB를 넘으면 저장이 실패해 빈 표가 나가요 → 많이 지나간 구간부터
    return { seg, nr: ST.size, at: tmin };
  });
  return J({ ok: true, seg: v.seg || {}, routes: v.nr || 0 }, 200, "public, max-age=90");
}
// ---- v281: 🗺 기록 노선 정류장 색인 — 「이 정류장(번호|이름)에 서는 두루맵 기록 노선」을 한 번에. 길찾기가 첫 버스(아무 노선) → 두 번째 버스(기록 노선) 환승 지점을 찾을 때 써요
//   저장된 노선 정류장 목록만 읽어요(외부 호출 없음), 30분 저장
async function recStopsApi(req, env, url) {   // s479: 한 덩어리 저장이 2MB를 넘으면 빈 표가 되던 것 → 메모리 표(expIndex)에서 바로. 새 앱은 POST /expseg {rs}로 필요한 정류장만 받아요
  const d = await db(env); if (!d) return NO_DB();
  const X = await expIndex(env, d), routes = {}, keys = {};
  for (const r of X.R) if (r.m[1]) routes[r.n] = r.m; for (const [k, a] of X.raw) keys[k] = a.map(([ri, q]) => [X.R[ri].n, q]);
  return J({ ok: true, routes, keys }, 200, "public, max-age=900");
}
// ---- v282: 🚏 정류장 기록으로 「다음 차 예상」 — 모든 노선을 기록하는 정류장(/stoplist)에서, 지난 14일 같은 요일 종류(평일/주말)의
//   실제 도착 기록(남은 시간 3분 안으로 들어온 순간 = 통과)을 모아 「m분 이후 첫 차까지 보통 몇 분」을 노선마다 알려 줘요. 길찾기 두 번째 버스용. 외부 호출 없음, 10분 저장
async function stopWaitApi(req, env, url, ctx) {
  const d = await db(env);
  if (!d) return NO_DB();
  const key = String(url.searchParams.get("key") || "").replace(/[^0-9a-z\-]/gi, "").slice(0, 20), m = Math.max(0, Math.min(1500, Math.round(+url.searchParams.get("m") || 0))), wk = url.searchParams.get("wk") === "0" ? 0 : 1;
  if (!key) return J({ ok: false, error: "key" }, 400);
  const v = await swr(d, `swait:${key}:${wk}:${Math.floor(m / 10)}`, 12 * 3600e3, async () => {   // s484: 10분 → 12시간(지난 14일 기록이라 자주 안 바뀌어요)
    const now = kstNow(), from = kstDay(new Date(now.getTime() - 14 * 86400e3)), m0 = Math.floor(m / 10) * 10;
    const { results } = await d.prepare(`SELECT day, t, v FROM glog WHERE route=?1 AND day>=?2 AND t>=?3 AND t<=?4`).bind("@" + key, from, m0 - 5, m0 + 100).all();
    const P = new Map(), RID = new Map();   // 노선 → (날짜 → 통과 시각들)
    for (const r of results || []) {
      const dw = new Date(r.day + "T00:00:00Z").getUTCDay(), isWk = dw >= 1 && dw <= 5 ? 1 : 0; if (isWk !== wk) continue;
      let a = []; try { a = JSON.parse(r.v); } catch (e) {}
      for (const x of a) { const no = String(x[0] || ""), sec = +x[2]; if (!no || !(sec >= 0 && sec <= 180)) continue; if (x[1]) RID.set(no, String(x[1])); const tp = r.t + sec / 60, D = P.get(no) || P.set(no, new Map()).get(no), L = D.get(r.day) || D.set(r.day, []).get(r.day); if (!L.some((y) => Math.abs(y - tp) < 2.5)) L.push(tp); }
    }
    const r = [];
    for (const [no, D] of P) r.push([no, RID.get(no) || "", [...D.values()].map((L) => L.sort((p, q) => p - q).map((y) => Math.round(y * 10) / 10))]);
    return { r };
  }, ctx);
  const src = /^g/.test(key) ? "gg" : /^t/.test(key) ? "tg" : "se", out = [];
  for (const [no, rid, days] of v.r || []) { const w = []; for (const L of days) { const nx = L.find((y) => y >= m); if (nx != null && nx - m <= 90) w.push(nx - m); } if (w.length < 2) continue; w.sort((p, q) => p - q); out.push({ no, rid, wait: Math.round(w[w.length >> 1] * 10) / 10, n: w.length }); }
  out.sort((p, q) => p.wait - q.wait);
  return J({ ok: true, src, routes: out.slice(0, 40) }, 200, "public, max-age=300");
}
// ---- v284: 🚏 정류장별 지나는 노선(서울 정류소정보 API getRouteByStation — 도착정보 API 한도와 따로) · 배차간격 포함, 정류장마다 7일 저장
//   GET /stoproutes?ars=13013,13012,… (한 번에 40곳까지). 버스만 3번 타는 길찾기(환승 2회)가 「중간 버스」를 찾을 때 써요
async function stopRoutesApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  const S = [...new Set(String(url.searchParams.get("ars") || "").split(",").map((x) => x.replace(/\D/g, "")).filter((x) => /^\d{5}$/.test(x)))].slice(0, 40);
  const G = [...new Set(String(url.searchParams.get("gsid") || "").split(",").map((x) => x.replace(/\D/g, "")).filter(Boolean))].slice(0, 40);   // v285: 경기 정류소ID
  const tc = String(url.searchParams.get("tc") || "").replace(/\D/g, ""), T = tc ? [...new Set(String(url.searchParams.get("tn") || "").split(",").map((x) => x.replace(/[^0-9A-Za-z]/g, "")).filter(Boolean))].slice(0, 40) : [];   // v285: TAGO 도시·정류장ID
  if (!S.length && !G.length && !T.length) return J({ ok: false, error: "ars|gsid|tn" }, 400);
  const out = {}, gout = {}, tout = {};
  await Promise.all(S.map(async (a) => {
    const v = await rtCached(d, "srs:" + a, 7 * 86400e3, async () => {
      const list = await call(env, "stationinfo/getRouteByStation", { arsId: a });
      return { r: list.map((x) => [String(x.busRouteId || ""), String(x.busRouteAbrv || x.busRouteNm || ""), RT_TYPE[x.busRouteType] || "", +x.term || 0]).filter((x) => x[0]) };
    });
    out[a] = v.r || [];
  }));
  await Promise.all(G.map(async (g) => {   // 경기도_정류소 조회 · 정류소경유노선(운영 1만 회) — 배차는 사이트가 노선 정보에서
    const v = await rtCached(d, "grs:" + g, 7 * 86400e3, async () => {
      const list = rowsOf(await gg(env, "busstationservice/v2/getBusStationViaRouteListv2", { stationId: g }), "routeId") || [];
      return { r: list.map((x) => [String(x.routeId || ""), String(x.routeName || ""), String(x.routeTypeName || x.routeTypeCd || ""), 0, String(x.regionName || "")]).filter((x) => x[0]) };
    });
    gout[g] = v.r || [];
  }));
  if (T.length) {   // TAGO 정류소별 경유노선 + 노선 배차(getRouteInfoIem intervaltime, 노선마다 7일 저장)
    const iv = async (rid) => (await rtCached(d, `tri:${tc}:${rid}`, 7 * 86400e3, async () => { const L = await tago(env, "BusRouteInfoInqireService/getRouteInfoIem", { cityCode: tc, routeId: rid }); const x = L[0] || {}; return { h: +x.intervaltime || +x.intervalsattime || 0 }; })).h || 0;
    await Promise.all(T.map(async (n) => {
      const v = await rtCached(d, `trs:${tc}:${n}`, 7 * 86400e3, async () => {
        const list = await tago(env, "BusSttnInfoInqireService/getSttnThrghRouteList", { cityCode: tc, nodeid: n, numOfRows: "100" });
        const r = list.map((x) => [String(x.routeid || ""), String(x.routeno || ""), String(x.routetp || "").replace(/버스$/, ""), 0]).filter((x) => x[0]);
        for (const x of r.slice(0, 30)) { try { x[3] = await iv(x[0]); } catch (e) {} }
        return { r };
      });
      tout[n] = v.r || [];
    }));
  }
  return J({ ok: true, st: out, gg: gout, tg: tout, tc }, 200, "public, max-age=3600");
}
// s490: 국토부(TAGO)엔 없고 경기버스정보에만 있는 기록 노선(alt:) — 예전엔 목록에만 있고 위치를 한 번도 못 적었어요 → 경기도 위치 API로 4분마다 기록해요
//   경기도 위치 API는 앱의 실시간 화면도 같이 써서, 하루 GGALT_MAX(기본 2,500)번까지만 부르고 노선도 8개까지. 한도 초과 답이 오면 7일 동안 쉬어요
const GGALT_PRI = ["평택6881"], GGALT_N = 8;
async function ggAltList(env, d) {
  await tautoLoad(env, d).catch(() => {});
  const v = await rtCached(d, "ggaltl", 3600e3, async () => ({ l: ((await d.prepare(`SELECT substr(a.k,5) AS n, json_extract(a.v,'$.rid') AS rid, json_extract(a.v,'$.reg') AS reg FROM rtcache a WHERE a.k>='alt:' AND a.k<'alt;' AND json_valid(a.v) AND json_extract(a.v,'$.rid') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM rtcache t WHERE t.k='trt:'||substr(a.k,5) AND json_valid(t.v) AND json_extract(t.v,'$.rid') IS NOT NULL)`).all()).results || []).map((x) => [x.n, String(x.rid), String(x.reg || "")]) }));
  const T = new Map(troutesOf(env).map((x, i) => [x.name, { ...x, i }])), G = new Set(groutesOf(env).map((x) => x.name)), pr = (n) => { const k = GGALT_PRI.indexOf(n); return k < 0 ? 1e6 + T.get(n).i : k; };
  return (v.l || []).filter((x) => T.has(x[0]) && !G.has(x[0])).sort((a, b) => pr(a[0]) - pr(b[0])).slice(0, GGALT_N).map(([name, rid, reg]) => ({ name, no: T.get(name).no, reg, rid, iv: 4, alt: 1 }));
}
async function collectGG(env) {
  const now = kstNow(), h = now.getUTCHours();
  if (h >= 1 && h < 5) return { skipped: true };
  const d = await db(env);
  if (!d || !env.BUS_KEY) return { skipped: "no_db" };
  const day = kstDay(now), tmin = h * 60 + now.getUTCMinutes(), errors = [];
  const skipLow = await qOver(env, d, "data:6410000/buslocationservice").catch(() => false);
  let alts = [], altN = 0, altU = 0;
  try {
    const off = await d.prepare(`SELECT at FROM rtcache WHERE k='ggaltoff'`).first(), u = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("ggaltq:" + day).first(); altU = +(u && u.v) || 0;
    if (!skipLow && !(off && Date.now() - off.at < 7 * 86400e3) && altU < (+env.GGALT_MAX || 2500)) alts = await ggAltList(env, d);
  } catch (e) { errors.push("alt: " + String(e.message || e).slice(0, 80)); }
  for (const R of groutesOf(env).concat(alts)) {
    if (skipLow && LOWPRI.test(R.name)) continue;   // v385: 경기 위치 API 한도 90% → LOWPRI 노선부터 그날 쉬어요
    try {
      const nf = await d.prepare(`SELECT at FROM rtcache WHERE k=?1`).bind("grtfail:" + R.name).first();
      if (!R.alt && nf && Date.now() - nf.at < 6 * 3600e3) throw new Error("노선 못 찾음(6시간 뒤 다시 시도)");   // s490: alt 노선의 「못 찾음」은 국토부 쪽 표시라 여기선 안 봐요
      if (!(await dueNow(d, R.name, offIv(env, R.name, R.iv), tmin))) continue;
      let info = await gRoute(env, d, R);
      if (info.rid && info.v !== 2) { await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind("grt:" + R.name).run(); info = await gRoute(env, d, R); }   // v239: 정류장 ID 포함으로 새로
      if (!info.rid) { await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, '{}') ON CONFLICT(k) DO UPDATE SET at=?2`).bind("grtfail:" + R.name, Date.now()).run(); throw new Error(info.err || "route"); }
      if (R.alt) altN++;
      const rows = rowsOf(await gg(env, "buslocationservice/v2/getBusLocationListv2", { routeId: info.rid }), "stationSeq") || [];
      // v191: 4번째 값 = 남은 좌석 수(경기 광역·좌석버스만, 모르면 -1) — 「앉을 확률」 통계용. 이미 받는 응답이라 호출은 안 늘어요
      const pos = rows.map((x) => { const sc = ggMin(x.remainSeatCnt), cr = ggMin(x.crowded); return [String(x.vehId || x.plateNo || ""), +x.stationSeq, String(x.stateCd) === "1" ? 1 : 0, sc != null && sc >= 0 && !(+sc === 0 && +cr === 1) ? sc : -1, cr >= 1 && cr <= 4 ? cr : 0, String(x.lowPlate) === "1" ? 1 : 0]; }/* v213: 6번째 값 = 저상버스 1 */).filter((x) => x[0] && x[1] > 0);
      rows.forEach((x, i) => { const a = pos.find((p) => p[0] === String(x.vehId || x.plateNo || "") && p[1] === +x.stationSeq); if (a) ggExtAdd(a, x); });   // v367: 9번째 = [_, _, _, _, 막차, 상태(0 통과·1 도착·2 출발), 차종, 태그리스]   // v212: 5번째 값 = 혼잡도(경기 crowded 1 여유~4 매우혼잡)
      await markIdle(d, R.name, pos.length);
      // 사이트에서 같은 노선 위치를 볼 때 이 값을 그대로 써서 호출을 아껴요(/gline 45초 저장과 같은 모양)
      const bus = rows.map((x) => ({ ord: +x.stationSeq, veh: String(x.vehId || x.plateNo || ""), no: String(x.plateNo || "").slice(-4), low: String(x.lowPlate) === "1", seat: ggMin(x.remainSeatCnt), cr: +ggMin(x.crowded) || 0, stop: true }));
      await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind("ggpos:" + info.rid, Date.now(), JSON.stringify({ bus })).run();
      if (pos.length) await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) VALUES (?1, ?2, ?3, ?4)`).bind(day, R.name, tmin, JSON.stringify(pos)).run();
    } catch (e) { errors.push(`${R.name}: ${String(e.message || e).slice(0, 80)}`); if (!/노선 못 찾음/.test(String(e.message))) await pfail(d, day, R.name, tmin);
      if (R.alt && /LIMIT|GG 22\b|JSON 아님\(429/i.test(String(e.message))) { await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('ggaltoff', ?1, '{}') ON CONFLICT(k) DO UPDATE SET at=?1`).bind(Date.now()).run().catch(() => {}); break; } }
  }
  if (altN) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind("ggaltq:" + day, Date.now(), String(altU + altN)).run().catch(() => {});
  try { await etaStations(env, d, "gg", 2, day, tmin); } catch (e) { errors.push("eta: " + String(e.message || e).slice(0, 80)); }   // v239
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('gerr', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify({ errors })).run().catch(() => {});
  return { ok: !errors.length, errors };
}
// ---- v190: 서울시 API에 없는 인천 노선은 국토교통부 TAGO(인천 cityCode 23)로 기록 ----
// 형식: 이름:번호:도시코드:간격분. TAGO 버스위치는 개발계정(하루 1,000회)일 수 있어 기본 4분 간격. 변수 TROUTES로 바꿀 수 있어요.
const TROUTES_DEF = "인천M6724:M6724@ICB165000381:23:2,M6450:M6450@ICB161000004:23:2,1302:1302@ICB165000421:23:4,7700:7700@ICB165000377:23:2,M6751:M6751@ICB161000015:23:2,M6405:M6405@ICB165000215:23:2,인천320:320:23:2,인천81:81:23:2,인천41:41:23:2,인천42:42:23:2,인천16:16:23:2,인천연수02:연수02:23:2,인천연수03:연수03:23:2,인천급행91:급행91:23:2,인천급행99:급행99@ICB161000008:23:2,인천4:4:23:2,인천6:6:23:2,인천6-1:6-1:23:2,인천9:9:23:2,인천16-1:16-1@ICB165000201:23:2,인천순환43:순환43:23:2,인천4401:4401:23:2,인천4403:4403:23:2,인천303-1:303-1:23:2,1301:1301@ICB165000150:23:2,6777-1:6777-1:23:2,인천303:303:23:2,인천330:330:23:2,인천55:55:23:2,1300:1300@ICB165000149:23:2,3002:3002:23:2,6777:6777:23:2,인천연수01:연수01:23:2,세종B1:B1:12|25:2,부산1224:1224:21|26:2,양산2100:2100:양산:2,양산2300:2300:양산:2,대구726:726:22:2,대구401:401:22:2,대구937:937:22:2,대구724:724:22:2,대구623:623:22:2,부산68:68:21:2,부산81:81:21:2,부산155:155:21:2,부산87:87:21:2,부산16:16:21:2,부산67:67:21:2,대전102:102:25:2,대전311:311:25:2,대전301:301:25:2,대전201:201:25:2,대전105:105:25:2,광주진월07:07:24:2,광주수완03:03:24:2,광주문흥18:18:24:2,광주운림54:54:24:2,광주봉선27:27:24:2,광주봉선37:37:24:2,인천8:8@ICB165000012:23:2,인천45:45:23:2,인천36:36:23:2,인천12:12:23:2,인천511:511:23:2,인천30:30@ICB165000031:23:2,인천2:2:23:2,인천87:87@ICB165000055:23:2,인천103:103:23:2,인천14-1:14-1@ICB165000018:23:2,인천11:11@ICB165000014:23:2,인천80:80@ICB165000054:23:2,인천33:33:23:2,부산31:31:21:2,부산15:15:21:2,부산51:51:21:2,부산126:126:21:2,부산169:169:21:2,부산54:54:21:2,부산110-1:110-1:21:2,부산115-1:115-1:21:2,부산179:179:21:2,부산62:62:21:2,부산33:33:21:2,부산80:80:21:2,부산113:113:21:2,부산23:23:21:2,부산99:99:21:2,부산96:96:21:2,제주201:201:39:2,제주365:365:39:2,제주360:360:39:2,제주202:202:39:2,제주415:415:39:2,제주351:351:39:2,제주325:325:39:2,제주281:281:39:2,제주282:282:39:2,제주101:101:39:2,제주102:102:39:2,제주151:151:39:2,제주315:315:39:2,제주600:600:39:2,제주510:510:39:2,제주520:520:39:2,제주531:531:39:2,대구527:527:22:2,대구425:425:22:2,대구503:503:22:2,대구836:836:22:2,대구814:814:22:2,칠곡250:250@CGB25010:칠곡:2,칠곡250R:250@CGB25020:칠곡:2,경산814:814:경산:2,경산894:894:경산:2,포항207:207:포항:2,포항302:302:포항:2,포항305:305:포항:2,포항216:216:포항:2,포항5000:5000:포항:2,포항900:900:포항:2,울산213:213:울산:2,울산134:134:울산:2,울산115:115:울산:2,울산114:114:울산:2,울산713:713:울산:2,울산142:142:울산:2,울산742:742:울산:2,울산523:523:울산:2,울산513:513:울산:2,울산1715:1715:울산:2,울산5001:5001:울산:2,울산5002:5002:울산:2,창원103:103:창원:2,창원100:100:창원:2,창원5000:5000:창원:2,창원105:105:창원:2,창원113:113:창원:2,창원122:122:창원:2,창원155:155:창원:2,창원27:27:창원:2,창원315:315:창원:2,창원160:160:창원:2,창원220:220:창원:2,창원221:221:창원:2,전주165:165:전주:2,전주119:119:전주:2,전주200:200@JUB305001423:전주:2,전주200R:200@JUB305001424:전주:2,전주2001:2001:전주:2,전주4000:4000:전주:2,전주5001:5001:전주:2,광주28:28:24:2,광주98:98:24:2,광주09:09:24:2,광주26:26:24:2,광주29:29:24:2,광주19:19:24:2,광주22:22:24:2,광주36:36:24:2,광주51:51:24:2,순천77:77:순천:2,순천52:52:순천:2,순천71:71:순천:2,순천14:14:순천:2,여수2:2:여수:2,여수80:80:여수:2,여수777:777:여수:2,광양990:990:광양:2,광양87:87:광양:2,여수3001:3001:여수|순천|광양:2,대전106:106:25:2,대전703:703:25:2,대전314:314:25:2,대전604:604:25:2,대전103:103:25:2,대전605:605:25:2,대전급행2:급행2:25:2,대전108:108:25:2,대전119:119:25:2,대전급행1:급행1:25:2,대전612:612:25:2,대전704:704:25:2,세종B2:B2:12:2,세종601:601:12:2,세종B0:B0:12:2,세종1000:1000:12:2,세종1003:1003:12:2,청주823:823:청주:2,청주502:502:청주:2,청주711:711:청주:2,청주713:713:청주:2,청주814:814:청주:2,청주105:105:청주:2,청주30-1:30-1:청주:2,청주747:747:청주:2,청주500:500:청주:2,청주407:407:청주:2,인천1:1:23:2,인천203:203:23:2,인천34:34:23:2,인천23:23@ICB165000026:23:2,인천62:62:23:2,인천701:701:23:2,인천537:537:23:2,원주34-1:34-1:원주:2,원주16:16:원주:2,원주16-1:16-1:원주:2,원주13:13:원주:2,원주2-1:2-1:원주:2,원주30:30:원주:2,원주111:111:원주:2,원주51:51:원주:2,원주52-1:52-1:원주:2,춘천300:300:춘천:2,춘천200:200:춘천:2,춘천3:3:춘천:2,춘천15:15:춘천:2,춘천11:11:춘천:2,강릉300:300:강릉:2,강릉300-1:300-1:강릉:2,강릉300-2:300-2:강릉:2,강릉223:223:강릉:2,강릉223-1:223-1:강릉:2,강릉206:206:강릉:2,강릉202:202:강릉:2,강릉202-1:202-1:강릉:2,강릉227:227:강릉:2,강릉200:200:강릉:2,강릉시티1:시티1:강릉:2,강릉112:112:강릉:2,진주251:251:진주:2,진주120:120:진주:2,진주130:130:진주:2,진주350:350:진주:2,진주150:150:진주:2,진주151:151:진주:2,진주151-1:151-1:진주:2,진주290:290:진주:2,경주70:70:경주:2,경주50:50:경주:2,경주51:51:경주:2,경주10:10:경주:2,경주11:11:경주:2,경주710:710:경주:2,경주711:711:경주:2,경주600:600:경주:2,경주210:210:경주:2,경주12:12:경주:2,경주203:203:경주:2,경주150:150:경주:2,목포1:1:목포:2,목포2:2:목포:2,목포3:3:목포:2,목포66:66:목포:2,목포66-1:66-1:목포:2,목포77:77:목포:2,목포200:200:목포:2,목포22-1:22-1:목포:2,전주337:337:전주:2,전주1001:1001:전주:2,전주1002:1002:전주:2,익산100:100:익산:2,익산101:101:익산:2,익산108:108:익산:2,익산111:111:익산:2,익산20:20:익산:2,익산41:41:익산:2,군산7:7:군산:2,군산11:11:군산:2,군산21:21:군산:2,군산83:83:군산:2,군산85:85:군산:2,군산99:99:군산:2,구미급행1:급행1:구미:2,구미급행1-1:급행1-1:구미:2,구미급행2:급행2:구미:2,구미140:140:구미:2,구미340:340:구미:2,구미380:380:구미:2,구미960:960:구미:2,구미171:171:구미:2,구미27-3:27-3:구미:2,거제2000:2000:거제:2,거제10:10:거제:2,거제11:11:거제:2,거제120:120:거제:2,거제132:132:거제:2,거제23:23:거제:2,거제40:40:거제:2,거제55:55@GJB9129:거제:2,거제55R:55@GJB423:거제:2,통영100:100:통영:2,통영101:101:통영:2,통영231:231:통영:2,통영301:301:통영:2,통영141:141:통영:2,통영400:400:통영:2,안동212:212:안동:2,안동110:110:안동:2,안동순환1:순환1:안동:2,안동순환1-1:순환1-1:안동:2,안동순환2:순환2:안동:2,안동순환2-1:순환2-1:안동:2,안동급행1:급행1:안동:2,안동210:210:안동:2,충주777:777:충주:2,충주888:888:충주:2,충주112:112:충주:2,충주240:240:충주:2,충주301:301:충주:2,충주119:119@CHB272000338:충주:2,속초1:1:속초:2,속초1-1:1-1:속초:2,속초7:7:속초:2,속초7-1:7-1:속초:2,속초9:9:속초:2,속초9-1:9-1:속초:2,속초55:55:속초:2,속초505:505:속초:2,동해21-1:21-1:동해|삼척|32040:2,동해111:111:동해|32040:2,동해151:151:동해|32040:2,동해152:152:동해|32040:2,삼척104:104:삼척:2,삼척242:242:삼척:2,삼척80:80:삼척:2,제천31:31:제천:2,제천51:51:제천:2,제천21:21:제천:2,제천46:46:제천:2,제천970:970:제천:2,제천160:160:제천:2,서산100:100:서산:2,서산123:123:서산:2,서산900:900:서산:2,서산530:530:서산:2,서산610:610:서산:2,당진251:251:당진:2,당진130:130:당진:2,당진310:310:당진:2,당진순환1:순환1:당진:2,당진순환3:순환3:당진:2,나주160:160:나주:2,나주7002:7002:나주:2,나주999:999:나주:2,나주급행01:급행01@NJB7107:나주:2,양산8:8:양산:2,양산12:12:양산:2,양산52:52:양산:2,김해140:140:김해:2,김해3-1:3-1:김해:2,김해44:44:김해:2,김해220:220:김해:2,경산918:918:경산:2,경산399:399:경산:2,김천11:11:김천:2,김천12:12@GCB47201253:김천:2,구미5000:5000:구미|김천:2,공주102:102:공주:2,공주200:200:공주:2,공주500:500:공주:2,부여701:701:부여|공주:2,영주1:1:영주:2,영주27:27:영주:2,밀양500:500:밀양:2,밀양200:200:밀양:2,대구급행8:급행8:대구:2,대구급행1:급행1:대구:2,대구순환3:순환3:대구:2,대구급행2:급행2:대구:2,대구405:405:대구:2,대구650:650:대구:2,대구719:719:대구:2,대구501:501:대구:2,대구직행2:직행2:대구:2,대구급행9:급행9:대구:2,부산1003:1003:부산:2,부산8:8:부산:2,부산172:172:부산:2,부산181:181:부산:2,부산307:307:부산:2,부산3008:3008:부산:2,부산27:27:부산:2,부산86:86:부산:2,천안400:400:천안:2,천안13:13:천안:2,천안5:5:천안:2,아산970:970:아산:2,아산500:500:아산:2,세종601R:601@SJB293000103:12:2,세종1000R:1000@SJB293000169:12:2,세종1003R:1003@SJB293000342:12:2,부산1224R:1224@USB195000248:26:2,울산134R:134@USB194000100:울산:2,울산742R:742@USB195000213:울산:2,울산523R:523@USB196000435:울산:2,울산513R:513@USB196000422:울산:2,울산5002R:5002@USB196000458:울산:2,전주5001R:5001@JUB305001574:전주:2,전주1001R:1001@JUB305001564:전주:2,전주1002R:1002@JUB305001566:전주:2,순천77R:77@SCB326000156:순천:2,순천52R:52@SCB326000229:순천:2,여수2R:2@YEB325000001:여수:2,여수777R:777@YEB325000146:여수:2,여수3001R:3001@YEB325000292:여수:2,진주251R:251@JJB381025120:진주:2,진주120R:120@JJB381012020:진주:2,진주151-1R:151-1@JJB381115131:진주:2,구미380R:380@GMB38020:구미:2,구미171R:171@GMB17120:구미:2,구미5000R:5000@GMB500020:구미:2,거제10R:10@GJB11:거제:2,거제11R:11@GJB41:거제:2,통영141R:141@TSB383000223:통영:2,통영400R:400@TSB383000266:통영:2,제천970R:970@JCB273000184:제천:2,천안400R:400@CAB285000143:천안:2,천안13R:13@CAB285000011:천안:2,천안5R:5@CAB285000386:천안:2,부산3002:3002:부산:2,부산122:122:부산:2,부산1001:1001:부산:2,대구520:520:대구:2,대구급행10:급행10:대구:2,대구410:410:대구:2,대구649:649:대구:2,칠곡10:10:칠곡:2,문경211:211:문경:2,김천111:111:김천:2,영주33:33:영주:2,사천110:110:사천:2,김해97:97:김해:2,김해21:21:김해:2,정읍171:171:정읍:2,나주161:161:나주:2,보령100:100:보령:2,홍성900:900:34360:2,공주300:300:공주:2,영천1:1:영천:2,영천555:555:영천:2,영천250:250:영천:2,철원2:2:철원:2,철원3:3:철원:2,철원5:5:철원:2,계룡48:48:계룡:2,영암101:101:영암:2,영암109:109:영암:2,영암112:112:영암:2,의성270:270:의성:2,의성130:130:의성:2,성주250:250:성주:2,홍천110:110:홍천:2,홍천220-1:220-1:홍천:2,홍천500-1:500-1:홍천:2,철원1:1:철원:2,철원4:4:철원:2,철원6:6:철원:2,철원13:13:철원:2,계룡2002:2002:계룡:2,계룡302:302:계룡:2,계룡100-1:100-1:계룡:2,계룡45:45:계룡:2,청양600:600:청양:2,태안100:100:태안:2,태안1000:1000:태안:2,태안400:400:태안:2,태안210:210:태안:2,태안300:300:태안:2,김제101:101:김제:2,김제100:100:김제:2,장수1-1:1-1:장수:2,장수1-4:1-4:장수:2,장수2-2:2-2:장수:2,무주77:77:무주:2,무주78:78:무주:2,무주1:1:무주:2,고창141:141:고창:2,고창302:302:고창:2,상주110:110:상주:2,청송281:281:청송:2,청송181:181:청송:2,의령101-1:101-1:의령:2,의령101-3:101-3:의령:2,남해1:1:남해:2,남해101:101:남해:2,산청60:60:산청:2,합천400:400:합천:2,청도1:1:청도:2,울릉2:2:울릉:2,예천77:77:예천:2,봉화53:53:봉화:2,봉화50:50:봉화:2,봉화51:51:봉화:2,홍천150:150:홍천:2,홍천112:112:홍천:2,홍천800:800:홍천:2,진천200:200:진천:2,진천260:260:진천:2,진천250:250:진천:2,진천500:500:진천:2,진천103:103:진천:2,진천550:550:진천:2,금산160:160:금산:2,금산330:330:금산:2,금산760:760:금산:2,금산730:730:금산:2,금산320:320:금산:2,금산900:900:금산:2,금산210:210:금산:2,청양800:800:청양:2,청양300:300:청양:2,청양110:110:청양:2,청양111:111:청양:2,청양112:112:청양:2,태안500:500:태안:2,태안922:922:태안:2,태안9000:9000:태안:2,남원7-1-220:7-1-220:남원:2,남원3-161:3-161:남원:2,남원5-1-540:5-1-540:남원:2,남원4-101:4-101:남원:2,남원3-163:3-163:남원:2,김제5:5:김제:2,김제26:26:김제:2,김제19:19:김제:2,김제11:11:김제:2,김제15:15:김제:2,김제33:33:김제:2,진안진안35:진안35:진안:2,진안진안70:진안70:진안:2,진안진안2:진안2:진안:2,무주2-1:2-1:무주:2,무주2-2:2-2:무주:2,장수2-3:2-3:장수:2,장수1-3:1-3:장수:2,장수2-1:2-1:장수:2,임실오수-임실:오수-임실:임실:2,임실임실-강진-순창:임실-강진-순창:임실:2,임실203:203:임실:2,임실관촌-임실:관촌-임실:임실:2,순창순창-동계-오수:순창-동계-오수:순창:2,순창순창-강진-임실:순창-강진-임실:순창:2,순창순창-대산:순창-대산:순창:2,고창213:213:고창:2,고창206:206:고창:2,장흥셔틀노선:셔틀노선:장흥:2,장흥7-1:7-1:장흥:2,장흥5-4:5-4:장흥:2,장흥10-7:10-7:장흥:2,장흥8-3:8-3:장흥:2,해남702:702:해남:2,해남281:281:해남:2,해남210:210:해남:2,영암117:117:영암:2,영암103:103:영암:2,영암122:122:영암:2,영천2:2:영천:2,영천6:6:영천:2,영천55:55:영천:2,영천자양1:자양1:영천:2,상주250:250:상주:2,상주840:840:상주:2,의성120:120:의성:2,의성121:121:의성:2,청송211:211:청송:2,청송201:201:청송:2,영양160:160:영양:2,영양261:261:영양:2,영양361:361:영양:2,영양110:110:영양:2,영양114:114:영양:2,영덕142:142:영덕:2,영덕307:307:영덕:2,청도2:2:청도:2,청도3:3:청도:2,청도0:0:청도:2,청도5:5:청도:2,청도7:7:청도:2,성주400:400:성주:2,성주2:2:성주:2,성주14:14:성주:2,예천풍양:풍양:예천:2,예천점촌:점촌:예천:2,예천풍산:풍산:예천:2,울진부구-울진(101·103·107·111):부구-울진(101·103·107·111):울진:2,울진덕구-울진(102·103·104):덕구-울진(102·103·104):울진:2,울진기성-평해(205):기성-평해(205):울진:2,울릉1:1:울릉:2,울릉3:3:울릉:2,울릉4:4:울릉:2,울릉11:11:울릉:2,울릉22:22:울릉:2,의령2-10:2-10:의령:2,함안250-10:250-10:함안:2,함안1-22:1-22:함안:2,함안114-11:114-11:함안:2,함안252-20:252-20:함안:2,남해601:601:남해:2,남해501:501:남해:2,남해303:303:남해:2,하동12-1:12-1:하동:2,하동13-3:13-3:하동:2,계룡3002:3002:계룡:2,계룡100:100:계룡:2,부산2:2:부산:2,부산6:6:부산:2,부산10:10:부산:2,부산11:11:부산:2,부산20:20:부산:2,부산24:24:부산:2,부산29:29:부산:2,부산30:30:부산:2,부산41:41:부산:2,부산44:44:부산:2,부산52:52:부산:2,대구급행3:급행3:대구:2,대구급행5:급행5:대구:2,대구156:156:대구:2,대구306:306:대구:2,대구309:309:대구:2,대구349:349:대구:2,대구356:356:대구:2,대구403:403:대구:2,대구509:509:대구:2,대구805:805:대구:2,광주17:17:광주:2,대전급행3:급행3:대전:2,대전급행4:급행4:대전:2,대전511:511:대전:2,대전613:613:대전:2,창원101:101:창원:2,창원102:102:창원:2,청주101:101:청주:2,김해1:1:김해:2,김해8:8:김해:2,부산100:100:부산:2,부산71:71:부산:2,부산200:200:부산:2,부산138:138:부산:2,부산77:77:부산:2,부산105:105:부산:2,부산109:109:부산:2,부산55:55:부산:2,부산129-1:129-1:부산:2,부산131:131:부산:2,부산82:82:부산:2,대구618:618:대구:2,대구706:706:대구:2,대구564:564:대구:2,대구518:518:대구:2,대구급행7:급행7:대구:2,대구653:653:대구:2,대구204:204:대구:2,대구300:300:대구:2,광주01:01:광주:2,광주23:23:광주:2,광주1002:1002:광주:2,광주1003:1003:광주:2,대전603:603:대전:2,대전705:705:대전:2,대전501:501:대전:2,천안12:12:천안:2,천안19:19:천안:2,천안24:24:천안:2,천안100:100:천안:2,천안200:200:천안:2,천안21:21:천안:2,아산990:990:아산:2,아산100:100:아산:2,아산400:400:아산:2,창원150:150:창원:2,청주712:712:청주:2,청주618:618:청주:2,김해58:58:김해:2,포항308(기본):308(기본):포항:2,산청40:40:산청:2,산청51:51:산청:2,합천500:500:합천:2,합천100-1:100-1:합천:2,구례5-1:5-1:구례:2,구례7-4:7-4:구례:2,부여101:101:부여:2,부여604:604:부여:2,문경212:212:문경:2,문경310:310:문경:2,영동700:700:영동:2,영덕143:143:영덕:2,옥천607:607:옥천:2,홍성H277:277@CNB297000003:34360:2,홍성L276:276@CNB297000026:34360:2,부산111:111:부산:2,부산57:57:부산:2,부산148:148:부산:2,부산189-1:189-1:부산:2,부산141:141:부산:2,대구708:708:대구:2,대구순환2:순환2:대구:2,광주45:45:광주:2,광주58:58:광주:2,광주16:16:광주:2,광주47:47:광주:2,대전211:211:대전:2,대전701:701:대전:2,천안14:14:천안:2,천안1:1:천안:2,천안7:7:천안:2,천안81:81:천안:2,천안90:90:천안:2,아산610:610:아산:2,창원6000:6000:창원:2,청주831:831:청주:2,청주851:851:청주:2,김해2-1:2-1:김해:2,포항209:209:포항:2,하동A1:A1:하동:2,밀양100:100:밀양:2,부산169-1:169-1:부산:2,부산101:101:부산:2,부산128-1:128-1:부산:2,대구523:523:대구:2,광주12:12:광주:2,광주15:15:광주:2,천안2:2:천안:2,천안11:11:천안:2,천안20:20:천안:2,아산900:900:아산:2,아산1000:1000:아산:2,아산510:510:아산:2,창원110:110:창원:2,청주832:832:청주:2,청주511:511:청주:2,김해14-1:14-1:김해:2,포항206:206:포항:2,밀양400:400:밀양:2,밀양300:300:밀양:2,산청95:95:산청:2,합천300:300:합천:2,합천900:900:합천:2,구례2-1:2-1:구례:2,부여120:120:부여:2,부여301:301:부여:2,문경급행1:급행1:문경:2,홍성120:120:34360:2,홍성901:901:34360:2,영동103:103:영동:2,영덕305:305:영덕:2,통영672:672:통영:2,홍천31:31:홍천:2,상주930:930:상주:2,해남332:332:해남:2,해남333:333:해남:2,해남369:369:해남:2,정읍123:123:정읍:2,정읍151:151:정읍:2,정읍232:232:정읍:2,의성134:134:의성:2,의성135:135:의성:2,김천85-4:85-4:김천:2,울진거일-평해(105·201·202·203·204):거일-평해(105·201·202·203·204):울진:2,여수100:100:여수:2,여수111:111:여수:2,정읍91:91:정읍:2,봉화58:58:봉화:2,삼척60:60:삼척:2,삼척51-3:51-3:삼척:2,해남322:322:해남:2,해남362:362:해남:2,김천116:116:김천:2,김천885-3:885-3:김천:2,여수103:103:여수:2,여수105:105:여수:2,여수106:106:여수:2,여수109:109:여수:2,여수111-1:111-1:여수:2,여수112:112:여수:2,여수115:115:여수:2,당진510:510:당진:2,통영940:940:통영:2,홍천330-1:330-1:홍천:2,홍천120:120:홍천:2,홍천500:500:홍천:2,상주970:970:상주:2,상주940:940:상주:2,상주960:960:상주:2,상주950:950:상주:2,상주45-1:45-1:상주:2,상주580:580:상주:2,상주910:910:상주:2,해남2:2:해남:2,해남233:233:해남:2,해남359:359:해남:2,정읍151-5:151-5:정읍:2,정읍121:121:정읍:2,정읍211:211:정읍:2,정읍231:231:정읍:2,의성230:230:의성:2,의성140:140:의성:2,의성2:의성2:의성:2,의성511:511:의성:2,의성271-1:271-1:의성:2,김천885-5:885-5:김천:2,울진후포-울진(113):후포-울진(113):울진:2,울진매화역-울진(113):매화역-울진(113):울진:2,울진108:108:울진:2,울진112:112:울진:2,울진110:110:울진:2,울진109:109:울진:2,여수102:102:여수:2,통영676:676:통영:2,광양88:88:광양:2,광양1000:1000:광양:2,광양12:12:광양:2,광양1001:1001:광양:2,광양24:24:광양:2,순천66:66:순천:2,순천23:23:순천:2,순천59:59:순천:2,순천100:100:순천:2,순천101:101:순천:2,순천88:88:순천:2,순천111:111:순천:2,춘천100:100:춘천:2,춘천10:10:춘천:2,춘천12:12:춘천:2,춘천100-1:100-1:춘천:2,춘천400:400:춘천:2,춘천2:2:춘천:2,춘천10-1:10-1:춘천:2,보령503:503:보령:2,보령708:708:보령:2,보령201:201:보령:2,보령201-1:201-1:보령:2,보령301:301:보령:2,보령700:700:보령:2,보령600:600:보령:2,경산남천1:남천1:경산:2,경산818:818:경산:2,경산949:949:경산:2,경산100:100:경산:2,경산100-1:100-1:경산:2,경산990:990:경산:2,경산809:809:경산:2,영주22:22:영주:2,영주2:2:영주:2,영주23:23:영주:2,영주25:25:영주:2,영주26:26:영주:2,영주225:225:영주:2,영주2-1:2-1:영주:2,칠곡360:360@GMB36010:37050:2,칠곡160:160@GMB16010:37050:2,칠곡11-7:11-7:칠곡|37050:2,칠곡12:12:칠곡|37050:2,칠곡12-1:12-1:칠곡|37050:2,칠곡163:163:칠곡|37050:2,사천113:113:사천:2,사천101:101:사천:2,사천105:105:사천:2,사천102:102:사천:2,사천194:194:사천:2,사천230:230:사천:2,사천160:160:사천:2,서산380:380:서산:2,서산510:510:서산:2,서산451:451:서산:2,서산201:201:서산:2,서산670:670:서산:2,양산16:16:양산:2,양산132:132:양산:2,익산3100:3100:익산:2,익산3200:3200:익산:2,군산54:54:군산:2,군산44:44:군산:2,군산42:42:군산:2,군산52:52:군산:2,군산53:53:군산:2,군산86:86:군산:2,군산71:71:군산:2,군산72:72:군산:2,충주77:77:충주:2,충주88:88:충주:2,충주급행1:급행1:충주:2,충주급행2:급행2:충주:2,공주150:150:공주:2,공주600:600:공주:2,공주100:100:공주:2,공주125:125:공주:2,공주130:130:공주:2,공주570:570:공주:2,공주320:320:공주:2,공주310:310:공주:2,공주770:770:공주:2,공주900:900:공주:2,하동A2:A2@TSB394000066:하동:2,예산430-1:430-1:34370:2,예산430-2:430-2:34370:2,예산903:903:34370:2,예산110:110:34370:2,예산420:420:34370:2,예산110-1:110-1:34370:2,횡성10(순환):10(순환)@WJB258002001:32020:2,횡성45(청일):45(청일)@WJB258002013:32020:2,횡성70(둔내):70(둔내)@WJB258002018:32020:2,횡성11(순환):11(순환)@WJB258002002:32020:2,횡성21(구룡사):21(구룡사):32020:2,횡성50(상창봉):50(상창봉):32020:2,영월50:50:32330:2,담양1-1:담양1-1:24:2,담양3-1:담양3-1:24:2,담양311:담양311:24:2,화순217:화순217:24:2,화순218:화순218:24:2,화순218-1:화순218-1:24:2,화순200:화순200:24:2,광양991:991:광양:2,광양11-2:11-2:광양:2,보령102-1:102-1:보령:2,순천20:20:순천:2,순천555:555:순천:2,춘천101:101:춘천:2,춘천101-1:101-1:춘천:2,광양23:23:광양:2,순천69:69:순천:2,춘천13:13:춘천:2,경산911:911:경산:2,영주5:5:영주:2,칠곡31:31:칠곡:2,칠곡20:20:칠곡:2,사천75:75:사천:2,사천72:72:사천:2,서산500:500:서산:2,양산17:17:양산:2,양산56:56:양산:2,익산333:333:익산:2,익산555:555:익산:2,군산25:25:군산:2,군산24:24:군산:2,군산27:27:군산:2,충주121:121:충주:2,공주700:700:공주:2,공주610:610:공주:2,동해313:313:동해|32040:2,동해121:121:동해|32040:2,완주500:500:35010:2,완주33:33:35010:2,완주34:34:35010:2,증평109:109:33010:2,증평111:111:33010:2,횡성2:2:32020:2,영월77:77:32330:2,봉화12:12@TSB371000008:봉화:2,봉화23:23@TSB371000016:봉화:2,봉화28:28@TSB371000009:봉화:2,하동17-3:17-3@TSB394000055:하동:2,신안3004:3004@TSB345000017:신안:2,신안증도1:증도1@TSB345000046:신안:2,봉화22:22@TSB371000031:봉화:2,봉화16:16@TSB371000003:봉화:2,하동12-5:12-5@TSB394000019:하동:2,하동15-1:15-1@TSB394000040:하동:2,보령717:717@CNB287000100:보령:2,보령801:801@CNB287000112:보령:2,영월15:15@TSB259000091:32330:2,영월20:20@TSB259000094:32330:2,진안41:진안41@TSB313000041:진안:2,진안44:진안44@TSB313000044:진안:2,신안증도2:증도2@TSB345000049:신안:2,고흥500:500@TSB332000063:고흥:2,고흥120:120@TSB332000022:고흥:2,고흥13:13@TSB332000021:고흥:2,고흥112:112@TSB332000126:고흥:2,구례6-1:6-1@TSB331000020:구례:2,함양111:111@TSB396000002:함양:2,함양211:211@TSB396000024:함양:2,함양112:112@TSB396000003:함양:2,산청12:12@TSB395000018:산청:2,산청75:75@TSB395000075:산청:2,의령2-50:2-50@TSB389000012:의령:2,의령999:999@TSB389000113:의령:2,단양622:622@TSB282000622:단양:2,옥천521:521@OCB276000082:옥천:2,옥천801:801@OCB276000018:옥천:2,영동634:634@TSB277000075:영동:2,영동510:510@TSB277000043:영동:2,영동121:121@TSB277000009:영동:2,영동420:420@TSB277000037:영동:2,고령606-14:606-14@TSB367000002:고령:2,순창-복흥:순창-복흥@TSB317000014:순창:2,임실운암-관촌:운암-관촌@TSB316000056:임실:2,임실오수-관기:오수-관기@TSB316000001:임실:2,남해402:402@TSB393000007:남해:2,남해804:804@TSB393000053:남해:2,남해406:406@TSB393000058:남해:2,남해802:802@TSB393000049:남해:2,청송561:561@YDB1051:청송:2,청송651:651@YDB1063:청송:2,청송401:401@YDB1036:청송:2,신안3004R:3004@TSB345000007:신안:2,신안증도2R:증도2@TSB345000048:신안:2,봉화24:24:봉화:2,하동6-3:6-3@TSB394000010:하동:2,하동6-2:6-2@TSB394000009:하동:2,보령508:508@CNB287000048:보령:2,보령804:804@CNB287000116:보령:2,보령806-1:806-1@CNB287000119:보령:2,보령806-3:806-3:보령:2,영월201:201@TSB259000033:32330:2,진안100:진안100@TSB313000100:진안:2,진안64:진안64@TSB313000064:진안:2,진안59:진안59:진안:2,진안60:진안60:진안:2,청송400:400@YDB1035:청송:2,청송640:640@YDB1055:청송:2,청송540:540@YDB1050:청송:2,청송541:541:청송:2,청송591:591:청송:2,청송641:641:청송:2,영덕212:212@YDB384:영덕:2,영덕232:232@YDB379:영덕:2,영덕201:201:영덕:2,영덕203:203:영덕:2,영덕202:202:영덕:2,영덕213:213:영덕:2,신안임자하우:임자하우@TSB345000080:신안:2,신안지도봉리:지도봉리@TSB345000065:신안:2,고흥11:11@TSB332000050:고흥:2,고흥632:632:고흥:2,고흥12:12:고흥:2,고흥400:400:고흥:2,고흥100:100:고흥:2,구례4-10:4-10@TSB331000010:구례:2,구례6-3:6-3@TSB331000027:구례:2,구례5-3:5-3:구례:2,구례10-1:10-1:구례:2,구례9-3:9-3:구례:2,함양272:272@TSB396000010:함양:2,함양212:212:함양:2,함양241:241:함양:2,함양291:291:함양:2,함양151:151:함양:2,함양161:161:함양:2,함양141:141:함양:2,산청94:94@TSB395000054:산청:2,의령2-70:2-70@TSB389000023:의령:2,의령888:888@TSB389000068:의령:2,단양304:304:단양:2,단양911:911:단양:2,단양111:111:단양:2,영동635:635@TSB277000076:영동:2,영동511:511:영동:2,영동125:125:영동:2,영동412:412:영동:2,영동414:414:영동:2,순창-구림-쌍치:순창-구림-쌍치@TSB317000076:순창:2,순창-상죽-순창:순창-상죽-순창@TSB317000069:순창:2,순창복흥-순창:복흥-순창:순창:2,순창-복흥-정읍:순창-복흥-정읍:순창:2,순창-향가-순창:순창-향가-순창:순창:2,임실오수-동계:오수-동계@TSB316000088:임실:2,임실-백운-임실:임실-백운-임실:임실:2,임실운암-기암-동곡:운암-기암-동곡:임실:2,임실오수-산서-오수:오수-산서-오수:임실:2,무주3-1:3-1@TSB314000019:무주:2,무주3-4:3-4@TSB314000013:무주:2,남해408:408:남해:2,남해020:020:남해:2,인천574:574@ICB365000119:23:2,인천579:579@ICB365000120:23:2,인천567:567:23:2,인천560:560:23:2,인천586:586@ICB365000126:23:2,인천570:570:23:2,인천557:557:23:2,인천564:564:23:2,인천555:555:23:2,인천571:571:23:2,인천551:551:23:2,인천111-2:111-2@ICB365000180:23:2,인천588:588@ICB365000128:23:2,인천585:585@ICB365000125:23:2,인천582:582:23:2,인천581:581:23:2,인천14:14@ICB365000017:23:2,인천587:587:23:2,인천584:584@ICB365000124:23:2,인천28:28@ICB165000030:23:2,인천533:533:23:2,인천534:534@ICB365000089:23:2,인천536:536:23:2,인천15:15@ICB365000019:23:2,인천532:532@ICB365000513:23:2,인천535:535@ICB365000090:23:2,인천538:538:23:2,인천514-1:514-1@ICB365000076:23:2,인천522:522@ICB365000084:23:2,인천20:20@ICB365000022:23:2,인천540:540:23:2,인천급행95:급행95@ICB367000001:23:2,인천510:510:23:2,인천515:515:23:2,인천518:518@ICB365000080:23:2,인천520:520:23:2,인천516:516:23:2,인천28-1:28-1:23:2,인천65-1:65-1:23:2,인천5-1:5-1@ICB365000006:23:2,인천5:5@ICB165000379:23:2,인천e음31:인천e음31:23:2,인천593:593:23:2,인천702:702:23:2,인천43:43@ICB365000441:23:2,인천506:506@ICB365000071:23:2,인천72:72@ICB365000328:23:2,인천63:63@ICB365000520:23:2,인천24-1:24-1@ICB365000028:23:2,인천8801:8801:23:2,인천75:75@ICB361000014:23:2,인천79:79@ICB365000053:23:2,인천991:991@ICB368000061:23:2,인천17:17@ICB369000028:23:2,인천583:583@ICB365000123:23:2,인천급행97:급행97@ICB361000011:23:2,인천9902:9902:23:2,인천78:78@ICB365000052:23:2,인천521:521@ICB365000083:23:2,인천24:24@ICB365000027:23:2,인천10:10@ICB365000013:23:2,인천82:82@ICB361000005:23:2,인천21:21@ICB365000023:23:2,인천7:7@ICB368000034:23:2,인천302:302@ICB365000067:23:2,인천111:111:23:2,인천2201:2201@ICB368000055:23:2,인천202:202@ICB365000059:23:2,인천e음13:인천e음13:23:2,인천282:282@ICB368000066:23:2,인천3000:3000@ICB369000037:23:2,인천70:70@ICB365000230:23:2,인천800:800@ICB365000313:23:2,인천71:71@ICB369000029:23:2,인천1500:1500@ICB365000152:23:2,인천1000:1000@ICB365000145:23:2,인천1100:1100@ICB165000146:23:2,인천1400:1400@ICB365000151:23:2,인천M6659:M6659@ICB168000059:23:2,인천9500:9500@ICB365000163:23:2,인천35:35@ICB365000034:23:2,인천37:37@ICB165000036:23:2,인천67-1:67-1@ICB165000048:23:2,인천556:556:23:2,인천565:565@ICB165000112:23:2,인천76:76@ICB365000050:23:2,인천3-2:3-2@ICB365000310:23:2,인천22:22@ICB365000025:23:2,인천27:27@ICB365000029:23:2,인천38:38:23:2,인천13:13@ICB365000016:23:2,인천46:46@ICB365000042:23:2,인천65:65:23:2,인천512:512:23:2,인천44:44:23:2,인천47:47@ICB368000033:23:2,인천591:591@ICB365000130:23:2,인천595:595:23:2,인천77:77@ICB361000012:23:2,인천517:517:23:2,인천204:204:23:2,인천205:205@ICB368000003:23:2,인천206:206@ICB365000041:23:2,인천221:221@ICB368000054:23:2,인천790:790@ICB368000010:23:2,인천1101:1101@ICB165000147:23:2,인천1601:1601@ICB165000154:23:2,인천9100:9100@ICB365000160:23:2,인천558:558@ICB165000104:23:2,인천561:561:23:2,인천7701:7701:23:2,인천103-1:103-1@ICB365000216:23:2,인천8901:8901:23:2,인천281:281@ICB368000065:23:2,인천92:92@ICB168000042:23:2,인천9903:9903@ICB374000003:23:2,인천941:941@ICB374000002:23:2,인천e음11:인천e음11:23:2,인천223:223@ICB365000063:23:2,인천307:307:23:2,인천2202:2202:23:2,인천9501:9501@ICB165000164:23:2,인천9802:9802@ICB165000303:23:2,인천M6628:M6628@ICB165000409:23:2,인천M6439:M6439@ICB168000005:23:2,인천2251:2251:23:2,인천5311:5311@ICB369000038:23:2,인천112:112@ICB365000058:23:2,인천526:526@ICB365000382:23:2,인천2-1:2-1@ICB365000238:23:2,인천58:58@ICB365000007:23:2,인천순환83:순환83@ICB366000009:23:2,인천9701:9701@ICB368000052:23:2,인천26:26@ICB366000014:23:2,인천강화18:18@ICB365000473:23:2,인천강화51:51@ICB365000286:23:2,인천60-5:60-5@ICB365000391:23:2,인천강화30:30@ICB365000267:23:2,인천9200:9200@ICB365000161:23:2,인천M6660:M6660@ICB168000060:23:2,인천M6461:M6461@ICB168000057:23:2,인천M6462:M6462@ICB161000029:23:2,인천M6463:M6463@ICB166000024:23:2,인천M6464:M6464@ICB168000067:23:2,인천M6457:M6457@ICB168000049:23:2,인천M6458:M6458@ICB164000007:23:2,인천1200:1200@ICB165000148:23:2,인천9300:9300@ICB165000162:23:2,인천931:931@ICB166000022:23:2,인천6770:6770@ICB165000497:23:2,인천790A:790A@ICB168000028:23:2,인천790B:790B@ICB168000029:23:2,인천117:117@ICB165000412:23:2,인천86:86@ICB168000047:23:2,인천인하대병원행:인하대병원행@ICB170000009:23:2,인천308:308@ICB165000070:23:2,인천e음61:인천e음61@ICB166000007:23:2,인천8A:8A@ICB165000364:23:2,인천N50:N50@ICB165000522:23:2,인천계양1:계양1@ICB365000325:23:2,인천강화901-1:901-1@ICB169000036:23:2,인천강화901-2:901-2@ICB169000034:23:2,고양M7731:M7731@GGB218000158:고양:4,고양M7119:M7119:고양:4,김포M6427:M6427:김포:4,김포9008:9008:김포:4,남양주M2316:M2316@GGB222000105:남양주:4,남양주M2323:M2323@GGB234001476:남양주:4,부천M6467:M6467@GGB210000119:부천:4,부천83:83@GGB212000002:부천:4,성남8109:8109@GGB234001236:성남:4,성남8106:8106@GGB234001237:성남:4,성남333:333@GGB205000002:성남:4,수원M5107:M5107:수원:4,수원9090:9090@GGB200000015:수원:4,시흥M6410:M6410@GGB216000044:시흥:4,시흥5601:5601:시흥:4,시흥3300:3300@GGB224000047:시흥:4,시흥3401:3401@GGB224000071:시흥:4,안산5609:5609@GGB216000046:안산:4,안양M5333:M5333@GGB208000063:안양:4,안양8407:8407@GGB216000045:안양:4,의정부8409:8409@GGB234001246:의정부:4,파주M7111:M7111@GGB229000311:파주:4,파주M7154:M7154:파주:4,화성M4403:M4403:화성:4,화성M4108:M4108:화성:4,화성1002:1002@GGB233000140:화성:4,남양주8002:8002@GGB222000084:남양주:4,남양주23:23@GGB222000013:남양주:4,남양주7007:7007@GGB222000076:남양주:4,남양주76:76@GGB222000181:남양주:4,용인66-4:66-4@GGB228000005:용인:4,용인102:102@GGB206000007:용인:4,용인10:10@GGB228000002:용인:4,용인20:20@GGB228000238:용인:4,용인1117:1117@GGB234000069:용인:4,용인5002B:5002B@GGB228000183:용인:4,수원7000:7000@GGB200000112:수원:4,수원900:900@GGB200000010:수원:4,수원8472:8472@GGB233000272:수원:4,수원8450:8450@GGB200000328:수원:4,성남9407:9407@GGB204000024:성남:4,경기광주1113-1:1113-1@GGB234000011:31250:4,경기광주500-2:500-2@GGB234000075:31250:4,경기광주1113-2:1113-2@GGB234001516:31250:4,경기광주3201:3201@GGB234001694:31250:4,포천138-5:138-5@GGB236000061:포천:4,포천1386:1386@GGB236000063:포천:4,포천3600:3600@GGB236000190:포천:4,화성330:330@GGB233000005:화성:4,화성400:400@GGB200000008:화성:4,안성37:37@GGB231000094:안성:4,안성70:70@GGB231000006:안성:4,김포88:88@GGB232000029:김포:4,김포388:388@GGB232000067:김포:4,김포G6004:G6004@GGB232000117:김포:4,김포81-1:81-1@GGB232000065:김포:4,김포7000:7000@GGB232000151:김포:4,김포90:90@GGB232000056:김포:4,김포60-3:60-3@GGB232000025:김포:4,이천3401:3401@GGB230000184:이천:4,이천114:114@GGB234000039:이천:4,이천G2100:G2100@GGB230000179:이천:4,파주G7426:G7426@GGB229000111:파주:4,파주92:92@GGB229000042:파주:4,파주3400:3400@GGB218000117:파주:4,파주2200:2200@GGB229000288:파주:4,파주9710:9710@GGB229000023:파주:4,파주600:600@GGB229000067:파주:4,양주8906:8906@GGB235000103:양주:4,양주1407:1407@GGB235000131:양주:4,가평1330-2:1330-2@GGB239000110:가평:4,고양85:85@GGB218000001:고양:4,고양799:799@GGB229000071:고양:4,고양850:850@GGB229000063:고양:4,고양66:66@GGB229000018:고양:4,고양730:730@GGB218000116:고양:4,고양96:96@GGB232000003:고양:4,의정부1108:1108@GGB207000135:의정부:4,오산202:202@GGB223000100:오산:4,광명3001:3001@GGB213000015:광명:4,광명G9633:G9633@GGB208000066:광명:4,광명8507:8507@GGB213000024:광명:4,연천39-2:39-2@GGB238000005:연천:4,부천75:75@GGB210000038:부천:4,안산61:61@GGB217000006:안산:4,안산123:123@GGB216000007:안산:4,동두천53:53@GGB215000070:동두천:4,과천6:6@GGB220000012:과천:4,의왕G3900:G3900@GGB226000022:의왕:4,하남9301:9301@GGB234000309:하남:4,고양1500:1500@GGB218000010:고양:4,구리1115-6:1115-6@GGB234000031:구리:4,남양주1670:1670@GGB222000046:남양주:4,의정부G6100:G6100@GGB207000102:의정부:4,고양3800:3800@GGB218000151:고양:4,구리G1690:G1690@GGB221000035:구리:4,하남9302:9302@GGB227000016:하남:4,양주1101:1101@GGB235000115:양주:4,양평G9311:G9311@GGB240000174:양평:4,포천3700:3700@GGB236000264:포천:4,남양주11:11@GGB236000050:남양주:4,고양1001:1001@GGB218000007:고양:4,파주30:30@GGB229000010:파주:4,파주058A:058A@GGB241438006:파주:4,파주374:374@GGB229000312:파주:4,김포3000-1:3000-1@GGB232000138:김포:4,김포2:2@GGB232000028:김포:4,김포60:60@GGB232000017:김포:4,남양주1001:1001@GGB222000107:남양주:4,남양주9:9@GGB222000009:남양주:4,남양주1100:1100@GGB222000074:남양주:4,의정부G6000:G6000@GGB207000099:의정부:4,의정부10-2:10-2@GGB207000085:의정부:4,의정부72-1:72-1@GGB207000002:의정부:4,의정부1205:1205@GGB207000109:의정부:4,양주1304:1304@GGB235000118:양주:4,양주1100:1100@GGB235000085:양주:4,포천3006:3006@GGB236000222:포천:4,포천3200:3200@GGB236000149:포천:4,구리95:95@GGB222000052:구리:4,가평7000:7000@GGB239000139:가평:4,연천G2001:G2001@GGB238000048:연천:4,용인1113:1113@GGB234000042:용인:4,용인4105:4105@GGB228000465:용인:4,용인22-1:22-1@GGB228000013:용인:4,성남300:300@GGB206000003:성남:4,성남3500:3500@GGB234000051:성남:4,성남9607:9607@GGB204000065:성남:4,성남9800:9800@GGB204000156:성남:4,경기광주500-1:500-1@GGB234000079:31250:4,경기광주G3202:G3202@GGB234001695:31250:4,경기광주3302:3302@GGB234001736:31250:4,하남3000:3000@GGB227000038:하남:4,하남38:38@GGB227000004:하남:4,여주929:929@GGB237000112:여주:4,여주921:921@GGB237000113:여주:4,양평2301:2301@GGB240000219:양평:4,안성770:770@GGB231000145:안성:4,화성8156:8156@GGB233000258:화성:4,화성7790:7790@GGB200000149:화성:4,화성1010:1010@GGB233000476:화성:4,화성3102:3102@GGB216000061:화성:4,화성1004:1004@GGB233000004:화성:4,화성1008:1008@GGB233000125:화성:4,수원8800:8800@GGB200000205:수원:4,수원3003:3003@GGB200000108:수원:4,수원9100:9100@GGB200000337:수원:4,안산3103:3103@GGB216000107:안산:4,안산3101:3101@GGB216000043:안산:4,시흥3400:3400@GGB224000050:시흥:4,시흥3301:3301@GGB224000057:시흥:4,부천G8808:G8808@GGB210000108:부천:4,부천700:700@GGB210000039:부천:4,안양917:917@GGB208000026:안양:4,오산5104:5104@GGB223000150:오산:4,군포6501:6501@GGB234001163:군포:4,군포3030:3030@GGB208000027:군포:4,평택5503:5503@GGB214000276:평택:4,평택6800:6800@GGB228000411:평택:4,평택5401:5401@GGB234001742:평택:4,평택6801:6801@GGB234001739:평택:4,평택1502:1502@GGB214000001:평택:4,평택98:98@GGB214000053:평택:4,평택80:80@GGB214000052:평택:4,평택1150:1150@GGB214000022:평택:4,평택1522:1522@GGB214000006:평택:4,평택1220:1220:평택:4,평택1452:1452:평택:4,평택1731:1731:평택:4,평택1215:1215:평택:4,평택1371:1371:평택:4,평택810:810:평택:4,평택873:873:평택:4,평택1311:1311:평택:4,평택1199:1199:평택:4,평택1000:1000:평택:4,평택6881:6881:평택:4,경기광주720-2:720-2@GGB234000026:31250:4,성남51:51@GGB204000021:성남:4,광명12:12@GGB213000004:광명:4,성남220:220@GGB204000022:성남:4,안산77:77@GGB217000004:안산:4,안산52:52@GGB217000003:안산:4,안산62:62@GGB216000016:안산:4,안양51:51@GGB208000017:안양:4,수원62-1:62-1@GGB200000078:수원:4,성남3-1:3-1:성남:4,남양주165:165@GGB222000028:남양주:4,안양3:3:안양:4,부천70-2:70-2@GGB210000012:부천:4,성남57:57@GGB204000005:성남:4,고양11:11@GGB219000001:고양:4,김포81:81@GGB232000009:김포:4,경기광주65:65@GGB234000038:31250:4,광명1:1:광명:4,성남33:33:성남:4,수원92-1:92-1@GGB200000029:수원:4,부천50:50@GGB210000001:부천:4,부천10:10@GGB212000003:부천:4,광명101:101@GGB213000016:광명:4,용인66:66@GGB228000001:용인:4,하남112-5:112-5@GGB227000005:하남:4,광명27:27@GGB213000003:광명:4,부천12-1:12-1:부천:4,의정부1-1:1-1@GGB207000009:의정부:4,오산8:8@GGB223000099:오산:4,고양95:95@GGB232000004:고양:4,화성11:11:화성:4,수원19:19@GGB200000266:수원:4,광명2:2@GGB213000017:광명:4,수원13:13@GGB200000037:수원:4,안양10:10@GGB208000025:안양:4,의정부7:7@GGB207000021:의정부:4,부천5:5@GGB210000014:부천:4,수원13-4:13-4@GGB200000185:수원:4,안양8:8@GGB208000028:안양:4,안양8-1:8-1@GGB208000010:안양:4,안양11-5:11-5@GGB208000005:안양:4,수원300:300@GGB200000006:수원:4,수원35:35@GGB200000148:수원:4,안양11-3:11-3@GGB208000006:안양:4,안양88:88@GGB208000012:안양:4,수원3:3@GGB200000095:수원:4,남양주M2341:M2341:남양주:4,남양주1006:1006@GGB222000192:남양주:4,수원M5115:M5115:수원:4,수원M5443:M5443@GGB200000325:수원:4,용인1101:1101@GGB234000879:용인:4,부천19:19@GGB210000064:부천:4,안양5-1:5-1@GGB241250001:안양:4,성남50:50@GGB204000012:성남:4,성남3-2:3-2@GGB241215001:성남:4,의왕03:03@GGB241392001:의왕:4,부천52:52@GGB210000009:부천:4,안양6-2:6-2@GGB241252002:안양:4,성남3-3:3-3@GGB241220001:성남:4,부천56-1:56-1@GGB210000049:부천:4,안양7:7@GGB241247001:안양:4,수원301:301@GGB200000028:수원:4,성남330:330@GGB204000039:성남:4,부천23-2:23-2@GGB210000033:부천:4,부천23:23@GGB210000060:부천:4,안양11-2:11-2@GGB208000004:안양:4,부천98:98@GGB210000075:부천:4,성남55:55@GGB204000017:성남:4,수원13-1:13-1@GGB200000069:수원:4,부천53:53@GGB210000006:부천:4,성남350:350@GGB204000044:성남:4,군포10:10@GGB241381002:군포:4,용인1:1@GGB241420001:용인:4,성남33-1:33-1:성남:4,부천60-1:60-1@GGB210000057:부천:4,경기광주700-2:700-2@GGB234000021:31250:4,부천70-3:70-3@GGB210000036:부천:4,성남250:250:성남:4,안양15:15@GGB208000001:안양:4,안양9-3:9-3@GGB208000020:안양:4,수원88:88@GGB200000107:수원:4,화성73:73@GGB223000058:화성:4,부천60:60@GGB210000043:부천:4,수원92:92@GGB200000025:수원:4,성남315:315@GGB204000073:성남:4,안양1-2:1-2@GGB208000021:안양:4,고양88A:88A@GGB218000018:고양:4,수원112:112@GGB200000049:수원:4,성남76:76@GGB241225005:성남:4,안양10-1:10-1@GGB241254001:안양:4,부천66:66@GGB210000061:부천:4,광명11-2:11-2@GGB213000011:광명:4,안산125:125@GGB216000006:안산:4,수원21:21:수원:4,수원98:98@GGB200000085:수원:4,성남720-1A:720-1A:성남:4,안양15-2:15-2@GGB208000002:안양:4,고양81:81@GGB218000134:고양:4,수원7-1:7-1:수원:4,용인15-2:15-2@GGB241419009:용인:4,광명17:17@GGB213000005:광명:4,용인810:810@GGB241332001:용인:4,고양88B:88B:고양:4,시흥23:23@GGB224000003:시흥:4,안산99-1:99-1:안산:4,수원30-1:30-1@GGB200000265:수원:4,군포5:5@GGB241381001:군포:4,광명11-1:11-1@GGB213000007:광명:4,성남380:380@GGB204000079:성남:4,양주31:31@GGB207000053:양주:4,광명22:22@GGB213000010:광명:4,경기광주17:17@GGB234000012:31250:4,김포841:841@GGB232000014:김포:4,남양주202:202@GGB222000004:남양주:4,구리2:2:구리:4,안양22:22@GGB208000029:안양:4,성남87:87:성남:4,광명01:광명01:광명:4,하남87:87@GGB227000036:하남:4,안양2:2:안양:4,성남60:60@GGB204000013:성남:4,수원13-5:13-5:수원:4,부천95:95@GGB212000005:부천:4,군포30:30@GGB225000009:군포:4,안산30-2:30-2@GGB224000014:안산:4,고양057:057:고양:4,용인15:15:용인:4,성남240:240@GGB204000032:성남:4,고양075A:075A:고양:4,의정부35:35@GGB238000001:의정부:4,부천16:16@GGB212000006:부천:4,고양83:83@GGB218000135:고양:4,성남77:77@GGB241221003:성남:4,남양주707:707:남양주:4,수원11-1:11-1:수원:4,성남8-1:8-1:성남:4,부천71:71@GGB210000037:부천:4,군포31:31@GGB225000006:군포:4,성남6:6@GGB204000004:성남:4,양주81:81@GGB235000094:양주:4,안산101:101@GGB217000002:안산:4,시흥63:63@GGB224000010:시흥:4,부천56:56@GGB210000007:부천:4,경기광주520:520:31250:4,성남19:19:성남:4,안양06:06:안양:4,수원61:61:수원:4,고양053:053:고양:4,양주80:80@GGB235000019:양주:4,의정부36:36:의정부:4,남양주65:65:남양주:4,안양5:5@GGB208000016:안양:4,안양6:6@GGB208000013:안양:4,안양9:9@GGB208000019:안양:4,화성27:27@GGB241324002:화성:4,화성5-2:5-2@GGB200000237:화성:4,경기광주720-1:720-1@GGB234000024:31250:4,포천72-3:72-3@GGB236000052:포천:4,부천6-2:6-2@GGB210000046:부천:4,오산9:9@GGB223000105:오산:4,하남31:31@GGB227000017:하남:4,파주90:90@GGB229000038:파주:4,용인55:55@GGB228000286:용인:4,이천111:111@GGB234000078:이천:4,과천7:7@GGB220000024:과천:4,안성5-5:5-5@GGB231000105:안성:4,용인24:24@GGB241428004:용인:4,고양99:99@GGB218000148:고양:4,고양999:999@GGB218000111:고양:4,구리92:92@GGB234000058:구리:4,의정부8:8@GGB207000035:의정부:4,시흥33:33@GGB224000062:시흥:4,시흥27:27@GGB224000060:시흥:4,안산38:38@GGB216000020:안산:4,의정부5:5@GGB207000034:의정부:4,고양100:100@GGB218000133:고양:4,양주82:82@GGB235000021:양주:4,시흥31:31@GGB224000004:시흥:4,수원5:5:수원:4,성남32:32:성남:4,수원1:1:수원:4,수원83-1:83-1:수원:4,고양056:056:고양:4,성남340:340@GGB204000040:성남:4,부천59:59@GGB210000042:부천:4,하남35:35@GGB227000043:하남:4,안양20:20@GGB208000014:안양:4,파주078:078:파주:4,안산55:55@GGB216000011:안산:4,수원42:42:수원:4,부천20:20@GGB210000062:부천:4,수원80:80:수원:4,부천50-1:50-1:부천:4,용인10-5:10-5@GGB228000008:용인:4,부천59-1:59-1:부천:4,안양5-2:5-2@GGB208000015:안양:4,화성11-2:11-2@GGB241323002:화성:4,수원99-2:99-2:수원:4,군포2:2@GGB241384001:군포:4,구리5:5:구리:4,안양80:80:안양:4,성남103:103@GGB204000060:성남:4,남양주1-4:1-4@GGB222000032:남양주:4,군포3-1:3-1:군포:4,수원20-2:20-2:수원:4,안양1-1:1-1@GGB208000024:안양:4,성남390:390@GGB204000051:성남:4,고양98:98@GGB218000149:고양:4,구리6-1:6-1:구리:4,성남310:310@GGB204000163:성남:4,남양주55:55@GGB222000023:남양주:4,하남30-3:30-3@GGB227000006:하남:4,안산80A:80A@GGB216000081:안산:4,양주118:118@GGB235000020:양주:4,부천70:70@GGB210000034:부천:4,용인31:31@GGB241424005:용인:4,남양주땡큐85:땡큐85:남양주:4,경기광주31-3:31-3@GGB234000057:31250:4,경기광주13-2:13-2@GGB234000082:31250:4,경기광주431:431@GGB234000213:31250:4,의정부133:133@GGB207000026:의정부:4,의정부1-8:1-8@GGB207000101:의정부:4,의정부203:203@GGB241236003:의정부:4,의정부360:360@GGB207000103:의정부:4,하남30-5:30-5@GGB227000001:하남:4,하남1:1@GGB241411001:하남:4,화성15-1:15-1@GGB200000152:화성:4,화성116-3:116-3@GGB233000133:화성:4,양주37:양주37@GGB229000032:양주:4,양주3-2:3-2@GGB241446019:양주:4,파주10:10@GGB229000101:파주:4,파주567:567@GGB229000285:파주:4,파주900:900@GGB229000286:파주:4,광명102:102@GGB213000027:광명:4,수원99:99@GGB200000144:수원:4,구리93:93@GGB222000026:구리:4,의왕10:10@GGB241395002:의왕:4,의왕06:06@GGB241402001:의왕:4,의왕12:12@GGB241401002:의왕:4,포천62:62@GGB236000044:포천:4,포천72:72@GGB236000048:포천:4,안양60:60@GGB208000018:안양:4,안양8-2:8-2@GGB208000011:안양:4,화성708:708@GGB223000056:화성:4,화성H1:H1@GGB233000415:화성:4,화성H2:H2@GGB233000416:화성:4,화성207:207@GGB233000448:화성:4,화성1007:1007@GGB234000015:화성:4,화성1009:1009@GGB234000310:화성:4,화성8155:8155@GGB233000139:화성:4,화성G8157:G8157@GGB233000329:화성:4,화성G1003:G1003@GGB233000328:화성:4,화성5101:5101@GGB233000441:화성:4,화성400A:400A@GGB233000377:화성:4,화성712:712@GGB233000128:화성:4,화성340-1:340-1:화성:4,화성H120A:H120A:화성:4,화성203:203:화성:4,화성17:17@GGB241324001:화성:4,화성13A:13A@GGB241323009:화성:4,화성19:19@GGB241317002:화성:4,화성31-1:31-1@GGB241488003:화성:4,화성35-2:35-2@GGB241491004:화성:4,화성22-6:22-6@GGB241459001:화성:4,화성80:80@GGB241244031:화성:4,화성13-2:13-2@GGB241485040:화성:4,화성22-5:22-5@GGB241244016:화성:4,화성22-4:22-4@GGB241244015:화성:4,화성20-5:20-5@GGB241244013:화성:4,부천6:6@GGB210000019:부천:4,부천8:8@GGB210000024:부천:4,군포6:6@GGB241382003:군포:4,남양주10-5:10-5@GGB234000028:남양주:4,수원34:34@GGB233000011:수원:4,수원9:9@GGB200000103:수원:4,안성380:380@GGB231000118:안성:4,파주80:80@GGB229000283:파주:4,양주77:77@GGB235000004:양주:4";   // v409: 기록 0곳 시군 조사(다른 AI 조사, 12/24) — [대기] 영천 1·555·250 + [1순위 보류] 철원 2·3·5 · 계룡 48 · 영암 101·109·112 · 의성 270·130 · 성주 250(TAGO에서 안 잡히면 /tauto 오류에 떠요 → 그때 빼기). 이름을 자동 선정과 같은 「도시+번호」로 해서 겹치면 하나만 기록;   // v408: 운영자 후보 정리(12/24) [대기]·[여유] 19개 — 부산 3002·122·1001 · 대구 520·급행10·410·649 · 칠곡 10 · 문경 211 · 김천 111 · 영주 33 · 사천 110 · 김해 97·21 · 정읍 171 · 나주 161 · 보령 100 · 홍성 900 · 공주 300 ([보류]·[제외]는 안 넣음, 칠곡 250은 이미 양방향 기록 중);   // v326: 경산 803 뺌 · v325: 천안 400·13·5 · 아산 970·500   // v324: 제주 정리 302·303·316·331·332·370·453·465·466·532·800 뺌 · v323: 부산 1003·8·172·181·307·3008·27·86   // v322: 대구 급행8·급행1·순환3·급행2·405·650·719·501·직행2·급행9   // v321: 영주 1·27 · 밀양 500·200   // v320: 공주 102·200·500 · 부여 701   // v319: 김천 11·12 · 구미 5000   // v318: 경산 918·399·803   // v317: 양산 8·12·52 · 김해 140·3-1·44·220   // v316: 나주 160·7002·999·급행01   // v315: 서산 100·123·900·530·610 · 당진 251·130·310·순환1·순환3   // v314: 제천 31·51·21·46·970·160   // v313: 동해·삼척 21-1 · 동해 111·151·152 · 삼척 104·242·80   // v312: 속초 1·1-1·7·7-1·9·9-1·55·505   // v311: 충주 777·888·112·240·301·119   // v310: 안동 212·110·순환1·순환1-1·순환2·순환2-1·급행1·210   // v309: 거제 2000·10·11·120·132·23·40·55 · 통영 100·101·231·301·141·400   // v308: 구미 급행1·급행1-1·급행2·140·340·380·960·171·27-3   // v307: 전주 337·1001·1002 · 익산 100·101·108·111·20·41 · 군산 7·11·21·83·85·99   // v306: 목포 1·2·3·66·66-1·77·200·22-1   // v305: 경주 70·50·51·10·11·710·711·600·210·12·203·150   // v304: 진주 251·120·130·350·150·151·151-1·290   // v303: 강릉 300·300-1·300-2·223·223-1·206·202·202-1·227·200·시티1·112   // v302: 춘천 300·200·3·15·11   // v301: 원주 34-1·16·16-1·13·2-1·30·111·51·52-1   // v299: 인천 시내 1·203·34·23·62·701·537   // v298: 청주 823·502·711·713·814·105·30-1·747·500·407   // v297: 세종 B2·601·B0·1000·1003   // v295: 대전 최종 16개(B1 포함) — 106·703·314·604·103·605·급행2·108·119·급행1 추가   // v294: 여수·순천·광양 10개(순천 77·52·71·14 · 여수 2·80·777 · 광양 990·87 · 광역급행 올타 3001)   // v293: 광주 최종 15개(07·03·18·54·27·37은 기존 이름 그대로) — 좌석02 뺌, 28·98·09·26·29·19·22·36·51 추가(번호만 → 「문흥18」처럼 앞에 지명 붙은 노선을 번호로 찾아요)   // v292: 전주 165·119·200·2001·4000·5001   // v290: 창원 103·100·5000·105·113·122·155·27·315·160·220·221   // v289: 울산 213·134·115·114·713·142·742·523·513·1715·5001·5002   // v288: 칠곡 250 · 경산 814·894 · 포항 207·302·305 (v291: 120·121 빼고 216·5000·900) (도시는 이름으로 → TAGO 코드 자동)   // v286: 대구 527·425·503·836·814   // v280: 제주공항 경유 일상 노선 303·316·331·332·370·453·465·466 + 서귀포 시내 510·520·531·532   // v279: 제주공항 경유 — 급행 101·102·151, 간선 315, 공항리무진 600·800   // v278: 제주 이용 상위 노선 201·365·360·202·415·351·325·302 + 281·282   // v277: 부산 시내버스 31·15·51·126·169·54·110-1·115-1·179·62·33·80·113·23·99·96   // v276: 인천 시내버스 8·45·36·12·511·30·2·87·103·14-1·11·80·33   // v275: 광주 진월07·수완03·문흥18·운림54·봉선27·봉선37   // v274: 대전 102·311·301·201·105   // v273: 대구 726·401·937·724·623 · 부산 68·81·155·87·16·67   // v271: 부산-울산 1224 · 양산 2100·2300 · 광주 좌석02   // v270: 대전·세종 BRT B1(대전역 ↔ 세종 ↔ 오송역) — 전국 광역버스 이용 1위   // v238: 송도센트럴파크 정류장 연수01 추가   // v237: 해양경찰청 일대(송도 상권) 정류장 노선 추가 — 303·330·55·1300·3002·6777   // v219: 송도 국제캠 주변 정류장 인천 노선 전부(형이 카카오맵 정류장 화면으로 확인한 목록)   // v216: 송도(국제캠) ↔ 서울 광역 M6751·M6405 · v217: 송도 시내버스 320·81·41·42·16(연세대 국제캠 안내 노선)   // v194: TAGO 운영계정(하루 50만 회) 승인 → M6450·7700은 2분, 배차 긴 1302는 4분   // v410: 기록 0곳 시군 2·3차 조사(GPT·Gemini, 12/24) 교차 반영 38개 — 홍천:110,220-1,500-1 · 철원:1,4,6,13 · 계룡:2002,302,100-1,45 · 청양:600 · 태안:100,1000,400,210,300 · 김제:101,100 · 장수:1-1,1-4,2-2 · 무주:77,78,1 · 고창:141,302 · 상주:110 · 청송:281,181 · 의령:101-1,101-3 · 남해:1,101 · 산청:60 · 합천:400 · 청도:1 · 울릉:2 (하루 6회 이하·문자 이름 노선은 뺌, TAGO에서 안 잡히면 /tauto 오류 → 빼기)   // v411: 제미나이 보완 조사 — 예천 77 · 봉화 53·50·51(Claude 조사와도 일치). 예천은 2027-01-01 개편 뒤 번호 재확인   // v412: 4·5차 조사(GPT 보완 + TS 통합BIS 시간표 API로 하루 횟수를 센 조사, 12/24 밤) 반영 111개 — 36개 시군 중 산청·합천 빼고 전부 3개 이상. 문자 이름(오수-임실·풍양 등)도 TAGO 표기 그대로. 안 잡히면 /tauto 오류 → 빼기   // v413: 대도시 7만 명당 1개 보강(제미나이 조사 12/24) 31개 — 부산 2·6·10·11·20·24·29·30·41·44·52 · 대구 급행3·급행5·156·306·309·349·356·403·509·805 · 광주 17 · 대전 급행3·급행4·511·613 · 창원 101·102 · 청주 101 · 김해 1·8 (광주 07·18·27·37은 진월07·문흥18·봉선27·봉선37로 이미 기록 중이라 뺌, 천안·아산·포항·청주412는 기종점 근거가 없어 보류)   // v414: GPT 추가 조사(12/24 밤) 55개 — 부산:100,71,200,138,77,105,109,55,129-1,131,82 · 대구:618,706,564,518,급행7,653,204,300 · 광주:01,23,1002,1003 · 대전:603,705,501 · 천안:12,19,24,100,200,21 · 아산:990,100,400 · 창원:150 · 청주:712,618 · 김해:58 · 포항:308(기본) · 산청:40,51 · 합천:500,100-1 · 구례:5-1,7-4 · 부여:101,604 · 문경:212,310 · 영동:700 · 영덕:143 · 옥천:607 · 홍성:H277,L276 (하동 A2는 자율주행 실증 가능성, 밀양 600은 1/1 개편 뒤라 보류)   // v415: 운영자 지정 추가 26개 — 부산:111,57,148,189-1,141 · 대구:708,순환2 · 광주:45,58,16,47 · 대전:211,701 · 천안:14,1,7,81,90 · 아산:610 · 창원:6000 · 청주:831,851 · 김해:2-1 · 포항:209 · 하동:A1 · 밀양:100 · 광주 기존 6개는 이름(기록 열쇠)은 그대로 두고 찾는 번호만 개편 뒤 번호(07·03·18·54·27·37)로 · 대구 894는 경산894와 같은 노선이라 뺌 · 옥천 607은 옥천 도시코드로만(v414)   // v416: 운영자 「지금 다 넣어」 — 같은 조사의 [여유]·[보류]까지 30개(이미 있는 번호는 건너뜀). 못 찾는 번호는 서버가 건너뛰고 /tgprobe?report=1에 떠요   // v417: 넓은 지역·쪼개진 생활권 조사(GPT, 12/25) 16개 — 통영 672(도산) + [보류]까지: 홍천 31(두촌) · 상주 930(화령) · 삼척 43-1(도계) · 해남 332·333·369(화원·우수영) · 정읍 123·151·232(신태인·칠보, 1/1 개편 뒤 재확인) · 의성 134·135(금성) · 김천 85-4(지례·대덕) · 울진 거일-평해(후포) · 여수 100·111(돌산)   // v418: 같은 조사(제미나이, 12/25) 17개 — 정읍 91(신태인·칠보) + [보류]: 봉화 58(석포) · 삼척 60(도계·환선굴)·51-3(풍곡·호산) · 해남 322·362(우수영) · 김천 116·885-3(대덕) · 여수 103·105·106·109·111-1·112·115(돌산, 2027 상반기 개편) · 당진 510(합덕) · 통영 940(도산). 하루 1회짜리(홍천 172·173, 봉화 21-1)는 뺌   // v419: 피클 조사(TS 통합BIS 시간표로 하루 횟수 확인, 12/25 0시) 31개 — 홍천 330-1·120·500 · 상주 970·940·960·950·45-1·580·910 · 해남 2·233·359 · 정읍 151-5·121·211·231 · 의성 230·140·의성2·511·271-1 · 김천 885-5 · 울진 후포-울진(113)·매화역-울진(113)·108·112·110·109 · 여수 102 · 통영 676 / 홍성은 TAGO에서 이름으로 안 찾아져 도시코드 34360으로 바꿈 / 삼척 43-1은 학생 전용이라 뺌   // v420: 홍성 H277·L276은 홍주여객 방면 표기 — TAGO 번호는 277(CNB297000003)·276(CNB297000026)이라 번호@노선ID로 고정(피클 확인)   // v421: 피클 4차 조사(빈약한 시 16곳 + 0개 군, 12/25 새벽) 105개 — 광양·순천·춘천·보령·경산·영주·칠곡·사천·서산·양산·익산·군산·충주·공주·하동 + 새 지역 예산(34370)·횡성(32020)·영월(32330)·담양·화순(광주 24 산하). 칠곡 360·160은 구미(37050) 등록이라 그 코드로   // v422: 제미나이 조사(12/25 새벽) 겹치지 않는 7개 — 광양 991(하루 52회)·11-2 · 보령 102-1 · 순천 20·555 · 춘천 101·101-1   // v423: GPT 4차 조사(12/25 새벽) 겹치지 않는 29개 + 동해 도시코드 32040 보강(TAGO 기반 자료에 32040으로 나옴 — 이름으로 못 찾으면 코드로) · 완주 500·33·34는 전주(35010) · 증평 109·111은 청주(33010) · 횡성 2는 원주·횡성(32020) 코드로. 하루 1~2회짜리(보령 402·500, 서산 220, 하동 122, 영광 예시 노선)는 뺌   // v424: 농어촌 완화 기준(하루 3회 이상, 빈 읍·면 채우기) 첫 반영 6개(GPT, 12/25) — 봉화 12(명호·재산)·23(물야)·28(상운) · 하동 17-3 · 신안 3004(지도·임자)·증도1(증도), 노선ID로 고정   // v426: 다른 Claude 채팅방 조사(TS 통합BIS operCnt로 노선ID별 하루 횟수, 12/25 새벽) 41개 — 빈 읍·면 51곳 채우기, 전부 노선ID 고정. 봉화·함양·옥천·임실·남해는 이걸로 읍·면 전부 덮음(조사 기준)   // v427: 피클 5차(농어촌 빈 읍·면, TS 통합BIS operCnt·행정동 경계 대조, 12/25 새벽) 69개 + 신안 증도1 노선ID를 TSB345000046으로 바로잡음(두 조사 일치), 3004·증도2 반대 방향 추가. 삼척 33은 자체 BIS(42201021)라 TAGO로 못 받아 보류   // v428: 인천 시내·광역 80개(다른 Claude 채팅방 조사, 12/25 새벽) — 부평·계양·남동·미추홀·서구·영종·강화 생활권 + 서울·경기로 가는 광역(1000·1100·1400·1500·9500·9902·8801·M6659 등). TAGO 인천(23)이라 서울·경기 API 한도를 안 씀 + 제미나이 조사에서만 나온 38개(검증 안 됨, 번호가 없으면 /tgprobe?report에 못 찾음으로 뜸) + GPT 조사 21개(2026 신규 7701·8901·9903·941·2202, 영종 2251·강화 5311 등) // v429: 피클 조사(인천 BIS·승차 통계 확인) — 새 13개 추가 + 이미 넣은 68개 노선ID 고정 // v430: 인천 → 서울 광역 12개(M6457·M6458·M6461~M6464·M6660·1200·1800·9300·9510·931) 추가, 9201은 서울 쪽에서 이미 기록 중이라 뺌 // v431: 인천시 정류장 파일 전수 대조 — 서울·경기로 넘어가는 신규 10개 추가, 노선ID 42개 고정, 공식 자료에 없는 14개 뺌 // v432: 피클 363개 전수 대조 — 계양1·강화 901-1·901-2 추가, 941·5311 노선ID 고정 // v434: 경기 45개를 TAGO(GGB 노선ID)로 — 경기 API 한도(하루 1만)를 안 써요. 비어 있던 도로 위주 // v435: 경기 130개(다른 Claude 채팅방 조사, 노선ID 고정) — 국도·간선·지하철 먼 생활권까지. 경기 광주는 광주광역시와 안 섞이게 도시코드 31250 · 이름 「경기광주…」 // v436: 경기 23개 추가(GPT 조사, 노선ID 고정) · 같은 구간을 달리는 M버스 6개 뺌(TAGO 한도 아끼기) // v437: 경기는 피클의 150개 최적화 조사(도로 겹침 계산)를 기준으로 정리 — 두 곳 이상이 뽑은 노선은 남기고 한 곳만 뽑은 노선은 뺌 // v438: 경기 6개 추가 // v442: 경기 3개 교체(하루 2~3회 다니는 노선 → 자주 다니는 노선) // v443: 경기 7개 추가(생활권을 잇는 시내 노선) // v444: 경기 4개 추가(이용객 통계 기준)
// v393: 노선 420개라 기본 상한 400 → 450(최대 600)
// v399: 기본 상한 450 → 900(최대 1200, 변수 TROUTE_MAX) · 지방 시군 자동 선정 노선(TAUTO)을 뒤에 붙여요
let TAUTO = [], TAUTO_AT = 0, TG_CAP = 0;   // v401: TG_CAP = 호출 예산으로 계산한 상한(/tgplan)
const troutesOf = (env) => { const base = String((env && env.TROUTES) || TROUTES_DEF).split(",").map((x) => x.trim().split(":")).filter((x) => x[0] && x[1])
  .map(([name, no, city, iv]) => { const [n0, pin] = String(no).split("@"); return { name, no: n0, pin: pin || "", city: city || "23", iv: Math.max(2, +iv || 4) }; });   // v389: 「번호@노선ID」로 계통 고정
  const nm = new Set(base.map((r) => r.name)), all = base.concat(TAUTO.filter((r) => !nm.has(r.name)));
  return all.slice(0, Math.max(tgMax(env), base.length)); };   // v439: 고정 노선은 상한 때문에 통째로 빠지지 않게(모자라면 tgTurn이 돌아가며 쉬게 해요)
const tgMax = (env) => Math.max(1, Math.min(2000, +(env && env.TROUTE_MAX) || TG_CAP || 1600));   // v428: 인천 139개 추가로 고정 노선 1,206개 → 1400 → 1600   // v421: 고정 노선이 900개를 넘어 기본 상한 1200 → 1400(자동 선정 자리 확보)   // v407: 기본 900 → 1200(오늘 TAGO 호출이 한도의 5%뿐 — 한도 근처면 collectTG가 알아서 감속)
// v288: TAGO 도시 코드를 이름으로도(「칠곡」「포항」) — getCtyCodeList(30일 저장)에서 찾아요. 숫자면 그대로
async function tCityCode(env, d, v) {
  const s = String(v || "").trim(); if (/^\d+$/.test(s)) return s;
  const L = (await rtCached(d, "tcity", 30 * 86400e3, async () => ({ c: (await tago(env, "BusRouteInfoInqireService/getCtyCodeList", {})).map((x) => [String(x.citycode || ""), String(x.cityname || "")]) }))).c || [];
  const n = s.replace(/(특별|광역)?(시|군)$/, ""), hit = L.find((x) => x[1].replace(/(특별|광역)?(시|군)$/, "") === n) || L.find((x) => x[1].includes(n));
  return hit ? hit[0] : "";
}
// v327: 🔎 /tgprobe — TAGO 기록 노선 점검(읽기 전용). 번호가 같은 노선 ID를 전부 보여주고, 지금 기록 중인 ID가 어느 것인지 표시해요.
//   /tgprobe?city=칠곡&no=250,10 · /tgprobe?city=천안 (그 도시 기록 노선 전부, 5개씩 &page=2…) · &json=1이면 JSON
//   기록 대상(TROUTES)·기록 데이터는 바꾸지 않아요. 같은 도시·번호는 10분 저장. 호출은 한 번에 60회, 하루 5,000회까지(v437: 3,000 → 5,000)(수집 한도 보호). API 키는 응답에 안 나와요.
async function tgProbeApi(req, env, url) {
  const d = await db(env);
  if (!d) return NO_DB();
  if (!env.BUS_KEY) return J({ ok: false, error: "no_key" }, 200);
  const cityQ = String(url.searchParams.get("city") || "").trim(), page = Math.max(1, +url.searchParams.get("page") || 1);
  if (!cityQ) return J({ ok: false, error: "city 필요 (예: /tgprobe?city=칠곡&no=250,10)" }, 400);
  const scrub = (v) => { let s = String(v == null ? "" : v); for (const k of [env.BUS_KEY, encodeURIComponent(env.BUS_KEY)]) if (k) s = s.split(k).join("***"); return s; };
  const now = kstNow(), h = now.getUTCHours(), day = kstDay(now);
  const city = await tCityCode(env, d, cityQ);
  if (!city) return J({ ok: false, error: `도시 코드 없음: ${cityQ}` }, 200);
  const recAll = troutesOf(env), cityRe = (R) => String(R.city || "").split("|").includes(cityQ) || String(R.city || "").split("|").includes(city);
  const mine = recAll.filter(cityRe);
  let nos = String(url.searchParams.get("no") || "").split(",").map((x) => x.trim()).filter(Boolean);
  const all = !nos.length;
  if (all) nos = [...new Set(mine.map((R) => R.no))];
  const PG = 5, pages = Math.max(1, Math.ceil(nos.length / PG));   // v389: 한 쪽 5개(무료 요금제는 한 번에 외부 호출 50개까지)
  nos = nos.slice((page - 1) * PG, page * PG);
  const trt = new Map(((await d.prepare(`SELECT k, v FROM rtcache WHERE (k>='trt:' AND k<'trt;')`).all()).results || []).map((r) => { let o = null; try { o = JSON.parse(r.v); } catch (e) {} return [r.k.slice(4), o]; }));
  const cntK = "tgprobe:" + day, cntRow = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(cntK).first();
  let used = 0; try { used = +(JSON.parse(cntRow && cntRow.v || "{}").n || 0); } catch (e) {}
  let calls = 0;
  const call = async (path, params) => { if (calls >= 45 || used + calls >= (url.searchParams.get("_scan") ? 9000 : 5000)) throw new Error("점검 호출 한도(한 번 45회·하루 5,000회) — &no=번호 로 나눠 다시"); calls++; return tago(env, path, { cityCode: city, ...params }); };
  const out = [];
  for (const no of nos) {
    const ck = `tgp:${city}:${no}`, cached = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(ck).first();
    let o = null;
    if (cached && Date.now() - cached.at < 10 * 60e3) { try { o = JSON.parse(cached.v); o.저장분전 = Math.round((Date.now() - cached.at) / 60e3); } catch (e) { o = null; } }
    if (!o) {
      o = { 번호: no, ids: [] };
      try {
        const list = await call("BusRouteInfoInqireService/getRouteNoList", { routeNo: no });
        const U = (v) => String(v || "").toUpperCase().replace(/\s/g, "");
        const exact = list.filter((x) => U(x.routeno) === U(no)), near = list.filter((x) => U(x.routeno) !== U(no));
        o.같은번호 = exact.length; o.비슷한번호 = near.slice(0, 8).map((x) => `${x.routeno}(${x.routeid})`);
        for (const x of exact.slice(0, 10)) await (async () => {   // v389: ID는 차례로(TAGO 「가용한 세션 없음」 99 방지)
          const it = { id: String(x.routeid), 번호: String(x.routeno), 종류: String(x.routetp || ""), 기점: String(x.startnodenm || ""), 종점: String(x.endnodenm || ""), 첫차: String(x.startvehicletime || ""), 막차: String(x.endvehicletime || "") };
          try { const b = await call("BusLcInfoInqireService/getRouteAcctoBusLcList", { routeId: it.id }); it.운행차량 = b.filter((v) => v.vehicleno).length; } catch (e) { it.운행차량 = null; it.위치오류 = scrub(e.message || e).slice(0, 80); }
          try { const st = await call("BusRouteInfoInqireService/getRouteAcctoThrghSttnList", { routeId: it.id }); const ud = new Set(st.map((s) => String(s.updowncd))); it.정류장수 = st.length; it.방향 = ud.has("0") && ud.has("1") ? "양방향" : ud.size === 1 ? "한방향" : "모름"; if (st.length) { const so = [...st].sort((a, b) => +a.nodeord - +b.nodeord); it.첫정류장 = String(so[0].nodenm || ""); it.끝정류장 = String(so[so.length - 1].nodenm || ""); } } catch (e) { it.정류장오류 = scrub(e.message || e).slice(0, 80); }
          try {   // v329: 배차·운행 시간 → 하루 운행 횟수(추정). TAGO에 배차가 없으면 「확인 못 함」
            const ri = (await call("BusRouteInfoInqireService/getRouteInfoIem", { routeId: it.id }))[0] || {};
            const hm = (v) => { const m = /^(\d{1,2}):?(\d{2})$/.exec(String(v || "").replace(/\s/g, "")); return m ? +m[1] * 60 + +m[2] : null; };
            const a = hm(ri.startvehicletime || it.첫차), b = hm(ri.endvehicletime || it.막차), iv = +ri.intervaltime || 0;
            it.배차 = iv || null; it.토배차 = +ri.intervalsattime || null; it.일배차 = +ri.intervalsuntime || null;
            if (a != null && b != null && !it.첫차) { it.첫차 = String(ri.startvehicletime); it.막차 = String(ri.endvehicletime); }
            it.하루운행 = a != null && b != null && iv > 0 ? Math.floor(((b - a + 1440) % 1440) / iv) + 1 : null;
          } catch (e) { it.하루운행 = null; }
          o.ids.push(it);
        })();
        o.ids.sort((a, b) => a.id < b.id ? -1 : 1);
        if (exact.length > 10) o.생략 = exact.length - 10;
      } catch (e) { o.오류 = scrub(e.message || e).slice(0, 120); }
      if (!o.오류) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(ck, Date.now(), JSON.stringify(o)).run();
    }
    // 지금 기록 중인 ID (서버 저장분 trt:<이름>)
    const recs = mine.filter((R) => R.no === no).map((R) => { const t = trt.get(R.name); return { 이름: R.name, id: t && t.rid ? String(t.rid) : "", 도시: t && t.city || "" }; });
    o.기록중 = recs.length ? recs : "미등록(조회만)";
    const recIds = new Set(recs.map((r) => r.id).filter(Boolean));
    for (const it of o.ids) it.기록 = recIds.has(it.id);
    // 판정 (낮 시간 결과로만 확정)
    const ids = o.ids, rec = ids.filter((x) => x.기록), night = h < 6 || h >= 23;
    let g = "", why = "";
    if (o.오류 || !ids.length) { g = "D"; why = o.오류 ? "조회 실패" : "같은 번호 노선 없음"; }
    else if (recs.length && !rec.length) { g = recIds.size ? "C" : "D"; why = recIds.size ? "기록 중인 ID가 같은 번호 목록에 없음" : "아직 기록 ID 없음(서버가 노선을 못 찾았거나 첫 수집 전)"; }
    else if (rec.length && rec.every((x) => x.운행차량 === 0) && !night) { g = "D"; why = "기록 중인 ID에 지금 차량 0대"; }
    else if (ids.length === 1) { g = ids[0].방향 === "한방향" ? "B" : "A"; why = ids[0].방향 === "한방향" ? "ID 1개인데 한방향만 — 반대 방향 ID가 다른 번호로 있을 수 있음" : "ID 1개 · " + ids[0].방향; }
    else {
      const pair = ids.length === 2 && ids[0].방향 === "한방향" && ids[1].방향 === "한방향";
      if (pair) { g = "B"; why = "방향별로 ID 2개 — " + (recs.length ? "한쪽만 기록 중" : "미등록"); }
      else { g = "C"; why = `같은 번호 계통 ${ids.length}개 — 본선이 아닌 ID일 수 있음`; }
    }
    if (!recs.length && g !== "D") why += " (미등록)";
    o.판정 = g; o.이유 = why + (night ? " · ⚠ 밤 시간이라 차량 0대가 정상일 수 있어요(낮에 다시)" : "");
    out.push(o);
  }
  if (calls) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(cntK, Date.now(), JSON.stringify({ n: used + calls })).run();
  const head = { ok: true, 도시: cityQ, 도시코드: city, 시각: `${day} ${String(h).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`, 쪽: `${page}/${pages}`, 이번호출: calls, 오늘점검호출: used + calls };
  if (url.searchParams.get("json")) return J({ ...head, routes: out }, 200);
  const L = [`[TAGO 노선 점검] ${cityQ}(${city}) · ${head.시각} · ${head.쪽}쪽 · 이번 호출 ${calls} · 오늘 점검 호출 ${used + calls}/5000`, ""];
  for (const o of out) {
    L.push(`■ ${o.번호} → 판정 ${o.판정}: ${o.이유}${o.저장분전 != null ? ` (${o.저장분전}분 전 조회)` : ""}`);
    L.push(`  기록 중: ${Array.isArray(o.기록중) ? o.기록중.map((r) => `${r.이름}=${r.id || "(없음)"}`).join(", ") : o.기록중}`);
    if (o.오류) L.push(`  오류: ${o.오류}`);
    const need = o.ids.length ? (o.ids.every((x) => x.방향 === "양방향") ? 1 : o.ids.filter((x) => x.방향 !== "양방향").length >= 2 ? 2 : o.ids.length) : 0;
    if (o.ids.length) L.push(`  양방향 기록에 필요한 ID: ${o.ids.length === 1 && o.ids[0].방향 === "한방향" ? "1개로는 한 방향만(반대 방향 ID 확인 필요)" : need + "개"}${o.ids.length > 2 ? " (계통 " + o.ids.length + "개 — 본선 고르기 필요)" : ""}`);
    for (const it of o.ids) L.push(`  ${it.기록 ? "▶" : "·"} ${it.id} [${it.번호}${it.종류 ? " " + it.종류 : ""}] ${it.기점}→${it.종점} | 차량 ${it.운행차량 == null ? "?" : it.운행차량}대 | 하루 ${it.하루운행 == null ? "확인 못 함" : "약 " + it.하루운행 + "회(배차 " + it.배차 + "분 기준 추정)"}${it.첫차 ? " | " + it.첫차 + "~" + (it.막차 || "") : ""} | ${it.방향 || "?"} 정류장 ${it.정류장수 == null ? "?" : it.정류장수}개 (${it.첫정류장 || ""}…${it.끝정류장 || ""})${it.위치오류 ? " | 위치오류 " + it.위치오류 : ""}${it.정류장오류 ? " | 정류장오류 " + it.정류장오류 : ""}`);
    if (o.생략) L.push(`  …같은 번호 ${o.생략}개 더 있음`);
    if (o.비슷한번호 && o.비슷한번호.length) L.push(`  비슷한 번호: ${o.비슷한번호.join(", ")}`);
    L.push("");
  }
  if (page < pages) L.push(`다음 쪽: /tgprobe?city=${encodeURIComponent(cityQ)}&page=${page + 1}`);
  L.push("판정: A 문제 없음 · B 방향별 ID 중 한쪽만 · C 계통 여러 개(본선 아닐 수 있음) · D 조회 실패/차량 없음 · ▶ = 지금 기록 중인 ID");
  return new Response(scrub(L.join("\n")), { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
}
// ===== v389: 🔎 전국 TAGO 기록 노선 자동 점검 — 낮(09~20시) 짝수 분마다 도시·쪽(5개씩)을 하나씩 /tgprobe로 점검해 저장(tgpr:)하고,
//   /tgprobe?report=1 에서 문제 있는 노선(B·C·D)만 모아 보여줘요. 한 바퀴(약 100쪽 · 3시간 남짓) 돈 뒤 7일 동안 쉬어요. &restart=1이면 처음부터 다시
function tgpPages(env) { const m = new Map(); for (const R of troutesOf(env)) for (const c of String(R.city || "23").split("|")) { if (!m.has(c)) m.set(c, new Set()); m.get(c).add(R.no); }
  const out = []; for (const [c, S] of m) for (let p = 1; p <= Math.max(1, Math.ceil(S.size / 5)); p++) out.push([c, p]); return out; }
async function tgpScanTick(env) {
  const now = kstNow(), h = now.getUTCHours(); if (h < 9 || h >= 20 || !env.BUS_KEY) return { skipped: true };
  const d = await db(env); if (!d) return { skipped: "no_db" };
  const P = tgpPages(env), r = await d.prepare(`SELECT v FROM rtcache WHERE k='tgpscan'`).first().catch(() => null); let st = null; try { st = r && JSON.parse(r.v); } catch (e) {}
  if (st && st.i >= P.length && Date.now() - (st.done || 0) < 7 * 864e5) return { skipped: "done" };
  if (!st || st.i >= P.length) st = { i: 0, n: P.length, start: Date.now() };
  const [c, pg] = P[st.i];
  try { const res = await tgProbeApi(null, env, new URL(`https://x/tgprobe?city=${encodeURIComponent(c)}&page=${pg}&json=1&_scan=1`)); const j = await res.json();
    if (j && j.routes) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(`tgpr:${c}:${pg}`, Date.now(), JSON.stringify({ city: c, code: j.도시코드, routes: j.routes.map((o) => ({ no: o.번호, g: o.판정, why: o.이유, rec: o.기록중, near: o.비슷한번호, ids: (o.ids || []).map((x) => ({ id: x.id, tp: x.종류, a: x.기점, b: x.종점, n: x.운행차량, dir: x.방향, st: x.정류장수, rec: x.기록, err: x.위치오류 || x.정류장오류 || "" })) })) })).run();
  } catch (e) {}
  st.i++; if (st.i >= P.length) st.done = Date.now();
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('tgpscan', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify(st)).run();
  return { tgp: `${st.i}/${P.length}` };
}
async function tgpReport(env, url) {
  const d = await db(env); if (!d) return NO_DB();
  if (url.searchParams.get("restart")) await d.prepare(`DELETE FROM rtcache WHERE k='tgpscan'`).run();
  const r = await d.prepare(`SELECT v FROM rtcache WHERE k='tgpscan'`).first().catch(() => null); let st = null; try { st = r && JSON.parse(r.v); } catch (e) {}
  const rows = ((await d.prepare(`SELECT at, v FROM rtcache WHERE (k>='tgpr:' AND k<'tgpr;')`).all()).results || []).map((x) => { try { return { at: x.at, ...JSON.parse(x.v) }; } catch (e) { return null; } }).filter(Boolean);
  const all = rows.flatMap((p) => p.routes.map((o) => ({ ...o, city: p.city, at: p.at })));
  const cnt = { A: 0, B: 0, C: 0, D: 0 }; all.forEach((o) => cnt[o.g] = (cnt[o.g] || 0) + 1);
  const P = tgpPages(env), L = [`[전국 TAGO 기록 노선 자동 점검] 진행 ${st ? Math.min(st.i, P.length) : 0}/${P.length}쪽${st && st.done ? " · 완료" : " · 진행 중(낮 09~20시, 2분마다 1쪽)"} · 점검한 노선 ${all.length}개`,
    `문제 없음(A) ${cnt.A} · 한쪽 방향만(B) ${cnt.B} · 계통 여러 개(C) ${cnt.C} · 조회 실패/차량 없음(D) ${cnt.D}`, ""];
  const fmt = (x) => `${x.rec ? "▶" : "·"} ${x.id} [${x.tp || ""}] ${x.a}→${x.b} | 차 ${x.n == null ? "?" : x.n}대 | ${x.dir || "?"} ${x.st || "?"}정류장${x.err ? " | " + x.err.slice(0, 40) : ""}`;
  for (const g of ["D", "B", "C"]) {
    const G = all.filter((o) => o.g === g); if (!G.length) continue;
    L.push(`===== ${g === "D" ? "D 조회 실패·차량 없음 (먼저 볼 것)" : g === "B" ? "B 한쪽 방향만 기록 중 — 반대 방향 추가 후보" : "C 같은 번호 계통 여러 개 — 본선 맞는지 확인"} (${G.length}) =====`);
    for (const o of G) {
      const recNm = Array.isArray(o.rec) ? o.rec.map((r) => `${r.이름}=${r.id || "(없음)"}`).join(", ") : String(o.rec || "");
      L.push(`■ ${o.city} ${o.no} — ${o.why} | 기록: ${recNm}`);
      for (const x of o.ids.slice(0, 8)) L.push("   " + fmt(x));
      if (g === "B" && Array.isArray(o.rec) && o.rec.length === 1) { const other = o.ids.find((x) => !x.rec && x.dir === "한방향"); if (other) L.push(`   → 추가 제안: ${o.rec[0].이름}R:${o.no}@${other.id}:${o.city}:2`); }
    }
    L.push("");
  }
  L.push("▶ = 지금 기록 중 · 추가 제안 줄을 그대로 개발자에게 보내면 기록 노선에 넣어요 · 밤엔 차량 0대가 정상일 수 있어요 · &restart=1 처음부터 다시 점검");
  return new Response(L.join("\n"), { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
}
// ===== v425: 🗺 /cov — 비수도권 읍·면 중 두루맵 기록 버스가 닿는 비율 =====
//   ① 전국 읍·면 목록: 브이월드 데이터 API(LT_C_ADEMD_INFO, 이름이 읍·면으로 끝나는 것) — 서울(11)·인천(28)·경기(41) 빼고, 30일 저장
//   ② 기록 노선(TAGO 고정 + 자동 선정)의 정류장 좌표: getRouteAcctoThrghSttnList — 노선마다 한 번, 14일 저장(한 차례 15개)
//   ③ 정류장을 약 2km 칸으로 묶고, 칸마다 정류장 하나를 브이월드 주소 변환(getAddress)으로 읍·면 이름으로(한 차례 40칸, 결과는 계속 저장)
//   낮밤 상관없이 짝수 분마다 조금씩 — /cov 에서 진행률과 시군별 「닿는 읍·면 / 전체」, 빈 읍·면 목록을 봐요
const COV_CELL = 0.02, covKey = (la, lo) => `${Math.round(la / COV_CELL)}:${Math.round(lo / COV_CELL)}`;
const covNorm = (s) => String(s || "").trim().split(/\s+/).slice(1).join(" ");   // 시도 이름(강원도·강원특별자치도 등 표기 차이)을 떼고 「시군구 읍면」으로 맞춰요
async function covList(env, d) {
  return rtCached(d, "cv:list", 30 * 86400e3, async () => {
    if (!env.VWORLD_KEY) throw new Error("VWORLD_KEY 없음");
    const out = new Map();
    for (const suf of ["읍", "면"]) for (let page = 1; page <= 6; page++) {
      const q = new URLSearchParams({ service: "data", request: "GetFeature", data: "LT_C_ADEMD_INFO", key: env.VWORLD_KEY, format: "json", geometry: "false", attribute: "true", size: "1000", page: String(page), crs: "EPSG:4326", attrFilter: `emd_kor_nm:like:${suf}`, ...(env.VWORLD_DOMAIN ? { domain: env.VWORLD_DOMAIN } : {}) });
      const j = await (await fetch("https://api.vworld.kr/req/data?" + q, { headers: { "User-Agent": "durumap/1.0" } })).json();
      const fs = (((j.response || {}).result || {}).featureCollection || {}).features || [];
      for (const f of fs) { const a = f.properties || {}, cd = String(a.emd_cd || ""), nm = String(a.full_nm || ""); if (!cd || !/[읍면]$/.test(nm) || /^(11|28|41)/.test(cd)) continue; out.set(cd, nm); }
      const pg = ((j.response || {}).page || {}); if (!fs.length || +pg.current >= +pg.total) break;
    }
    if (out.size < 300) throw new Error("읍·면 목록이 너무 적어요(" + out.size + ")");
    return { list: [...out.entries()] };
  });
}
async function covTick(env) {
  const d = await db(env); if (!d || env.COV === "0") return { skipped: true };
  const L = await covList(env, d).catch((e) => ({ err: String(e.message || e) }));
  await tautoLoad(env, d).catch(() => {});
  const R = troutesOf(env).filter((r) => String(r.city).split("|")[0] !== "23");
  const have = new Set(((await d.prepare(`SELECT k FROM rtcache WHERE (k>='cvst:' AND k<'cvst;')`).all()).results || []).map((x) => x.k.slice(5)));
  let n = 0;
  for (const r of R) { if (n >= 15) break; if (have.has(r.name)) continue; n++;
    try { const t = await tRoute(env, d, r); if (!t || !t.rid) throw new Error((t && t.err) || "노선 못 찾음");
      const st = await tago(env, "BusRouteInfoInqireService/getRouteAcctoThrghSttnList", { cityCode: t.city, routeId: t.rid, numOfRows: "500" });
      const cells = {}; for (const x of st) { const la = +x.gpslati, lo = +x.gpslong; if (!(la > 32 && lo > 124)) continue; const k = covKey(la, lo); if (!cells[k]) cells[k] = [+la.toFixed(5), +lo.toFixed(5)]; }
      await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind("cvst:" + r.name, Date.now(), JSON.stringify({ c: cells, n: st.length })).run();
    } catch (e) { await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind("cvst:" + r.name, Date.now(), JSON.stringify({ c: {}, err: String(e.message || e).slice(0, 80) })).run().catch(() => {}); }
  }
  if (!env.VWORLD_KEY) return { routes: n };
  const rows = ((await d.prepare(`SELECT v FROM rtcache WHERE (k>='cvst:' AND k<'cvst;')`).all()).results || []);
  const want = new Map(); for (const x of rows) { try { const c = JSON.parse(x.v).c || {}; for (const k in c) if (!want.has(k)) want.set(k, c[k]); } catch (e) {} }
  const done = new Set(((await d.prepare(`SELECT k FROM rtcache WHERE (k>='cvg:' AND k<'cvg;')`).all()).results || []).map((x) => x.k.slice(4)));
  let g = 0;
  for (const [k, [la, lo]] of want) { if (g >= 40) break; if (done.has(k)) continue; g++;
    let nm = "-";
    try { const q = new URLSearchParams({ service: "address", request: "getAddress", version: "2.0", crs: "EPSG:4326", point: `${lo},${la}`, type: "PARCEL", format: "json", key: env.VWORLD_KEY, ...(env.VWORLD_DOMAIN ? { domain: env.VWORLD_DOMAIN } : {}) });
      const j = await (await fetch("https://api.vworld.kr/req/address?" + q, { headers: { "User-Agent": "durumap/1.0" } })).json();
      const st = (((j.response || {}).result || [])[0] || {}).structure || {}; if (st.level4L) nm = `${st.level1 || ""} ${st.level2 || ""} ${st.level4L}`.replace(/\s+/g, " ").trim();
    } catch (e) { continue; }
    await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind("cvg:" + k, Date.now(), nm).run().catch(() => {});
  }
  return { routes: n, geocoded: g, list: L.err || (L.list || []).length };
}
async function covApi(env, url) {
  const d = await db(env); if (!d) return NO_DB();
  if (url.searchParams.get("run") && url.searchParams.get("key") === env.ADMIN_KEY) await covTick(env);
  const L = await covList(env, d).catch((e) => ({ err: String(e.message || e) }));
  const R = troutesOf(env).filter((r) => String(r.city).split("|")[0] !== "23");
  const st = ((await d.prepare(`SELECT k, v FROM rtcache WHERE (k>='cvst:' AND k<'cvst;')`).all()).results || []).map((x) => { try { return [x.k.slice(5), JSON.parse(x.v)]; } catch (e) { return null; } }).filter(Boolean);
  const geo = new Map(((await d.prepare(`SELECT k, v FROM rtcache WHERE (k>='cvg:' AND k<'cvg;')`).all()).results || []).map((x) => [x.k.slice(4), x.v]));
  const cells = new Set(); let bad = []; for (const [nm, o] of st) { if (o.err) bad.push(`${nm}(${o.err})`); for (const k in (o.c || {})) cells.add(k); }
  const hit = new Set(); let geoDone = 0; for (const k of cells) { const v = geo.get(k); if (v == null) continue; geoDone++; if (v !== "-") hit.add(covNorm(v)); }
  const all = (L.list || []).map(([cd, nm]) => [cd, nm, covNorm(nm)]);
  const SD = { "26": "부산", "27": "대구", "29": "광주", "30": "대전", "31": "울산", "36": "세종", "42": "강원", "51": "강원", "43": "충북", "44": "충남", "45": "전북", "52": "전북", "46": "전남", "47": "경북", "48": "경남", "50": "제주" };
  const by = new Map(); for (const [cd, nm, k] of all) { const sg = k.split(" ").slice(0, -1).join(" ") || (SD[cd.slice(0, 2)] || "기타"); const o = by.get(sg) || { sd: SD[cd.slice(0, 2)] || cd.slice(0, 2), sg, n: 0, h: 0, empty: [] }; o.n++; if (hit.has(k)) o.h++; else o.empty.push(k.split(" ").pop()); by.set(sg, o); }
  const tot = all.length, cov = all.filter((x) => hit.has(x[2])).length;
  const rows = [...by.values()].sort((a, b) => a.h / a.n - b.h / b.n || b.n - a.n);
  if (url.searchParams.get("json")) return J({ ok: true, total: tot, covered: cov, pct: tot ? +(cov / tot * 100).toFixed(1) : null, routes: { all: R.length, done: st.length, err: bad.length }, cells: { all: cells.size, done: geoDone }, by: rows });
  const Lx = [`[두루맵 비수도권 읍·면 커버리지] 동 지역·서울·인천·경기 제외 · 섬(연륙 여부)은 따로 안 뺐어요`,
    L.err ? `읍·면 목록: 못 받음 — ${L.err}` : `닿는 읍·면: ${cov.toLocaleString()} / ${tot.toLocaleString()}곳 = ${tot ? (cov / tot * 100).toFixed(1) : "?"}%`,
    `진행: 노선 정류장 ${st.length}/${R.length}개(못 찾음 ${bad.length}) · 주소 변환 ${geoDone}/${cells.size}칸 — 다 끝나야 정확해요(짝수 분마다 노선 15개·주소 40칸씩)`, ""];
  for (const o of rows) Lx.push(`${o.sg} ${o.h}/${o.n} (${o.n ? Math.round(o.h / o.n * 100) : 0}%)${o.empty.length ? " · 빈 곳: " + o.empty.join(", ") : ""}`);
  if (bad.length) Lx.push("", "정류장을 못 받은 노선: " + bad.slice(0, 80).join(" / "));
  return new Response(Lx.join("\n"), { headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}
// v431: 인천 노선ID는 자료마다 첫 숫자만 달라요(ICB165000120 · ICB365000120) — 첫 숫자를 빼고 비교
const tPinKey = (v) => String(v || "").replace(/^ICB\d(?=\d{8}$)/, "ICB");
// v468: TAGO 목록에 없는 경기 노선(새로 바뀐 마을버스 등) → 경기버스 노선 목록에서 찾아 노선ID·종류를 14일 저장(alt:이름). 못 찾으면 3일 뒤 다시
async function ggAlt(env, d, R) {
  const k = "alt:" + R.name, ex = await d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(k).first().catch(() => null);
  if (ex) { try { const o = JSON.parse(ex.v); if (Date.now() - ex.at < (o.rid ? 14 : 3) * 864e5) return o.rid ? o : null; } catch (e) {} }
  const list = rowsOf(await gg(env, "busrouteservice/v2/getBusRouteListv2", { keyword: R.no }), "routeId") || [];
  const pin = String(R.pin || "").replace(/\D/g, ""), city = String(R.city || "").split("|")[0], up = (x) => String(x || "").toUpperCase().replace(/\s/g, "");
  const same = list.filter((x) => up(x.routeName) === up(R.no)).sort((a, b) => +b.routeId - +a.routeId);   // 같은 번호가 여럿이면 새 노선ID 먼저
  const hit = (pin && list.find((x) => String(x.routeId) === pin)) || same.find((x) => String(x.regionName || "").startsWith(city)) || same.find((x) => String(x.regionName || "").includes(city));
  const o = hit ? { rid: String(hit.routeId), tp: String(hit.routeTypeName || ""), reg: String(hit.regionName || "") } : {};
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), JSON.stringify(o)).run();
  return hit ? o : null;
}
async function tRoute(env, d, R) {
  return rtCached(d, "trt:" + R.name, 7 * 86400e3, async () => {
    // v219: 「순환41」「급행91」처럼 앞에 붙는 말이 TAGO에는 없을 수 있어요 → 붙인 말 없이 다시 찾고, 번호가 같은 것으로 맞춰요
    const strip = (v) => String(v || "").toUpperCase().replace(/\s/g, "").replace(/^(순환|급행|직행|좌석|간선|지선|광역|바로타|BRT)/, "").replace(/^0+(?=\d)/, "");   // v270: 세종 「바로타B1」 · 광주 「좌석02」=「좌석2」
    const why = [];   // v270: 도시 코드를 「26|21」처럼 여러 개 주면 차례로 찾아요(부산-울산처럼 어느 도시 BIS에 있는지 모를 때)
    for (const city0 of String(R.city || "23").split("|")) { const city = await tCityCode(env, d, city0); if (!city) { why.push(`${city0}: 도시 코드 없음`); continue; }
      let list = await tago(env, "BusRouteInfoInqireService/getRouteNoList", { cityCode: city, routeNo: R.no });
      if (!list.some((x) => strip(x.routeno) === strip(R.no)) && strip(R.no) !== R.no.toUpperCase()) list = list.concat(await tago(env, "BusRouteInfoInqireService/getRouteNoList", { cityCode: city, routeNo: strip(R.no) }));
      const nz = (v) => String(v || "").replace(/\s/g, "").replace(/^[가-힣]+/, "").replace(/^0+(?=\d)/, "");   // v293: 광주 「진월07」 = 번호 07
      if (/^[가-힣]+\d/.test(R.no) && !list.some((x) => String(x.routeno).toUpperCase() === R.no.toUpperCase())) list = list.concat(await tago(env, "BusRouteInfoInqireService/getRouteNoList", { cityCode: city, routeNo: String(R.no).replace(/^[가-힣]+/, "") }));   // v414: 광주 10/31 개편으로 지명이 빠짐(진월07 → 07) — 지명 뗀 번호로도 찾아요
      const hit = (R.pin && (list.find((x) => String(x.routeid) === R.pin) || list.find((x) => tPinKey(x.routeid) === tPinKey(R.pin)))) || list.find((x) => String(x.routeno).toUpperCase() === R.no.toUpperCase()) || list.find((x) => strip(x.routeno) === strip(R.no)) || (/^\d+$/.test(R.no) ? list.find((x) => /^[가-힣]+\d/.test(String(x.routeno)) && nz(x.routeno) === nz(R.no)) : null) || (/^[가-힣]+\d/.test(R.no) ? list.find((x) => /^\d/.test(String(x.routeno)) && nz(x.routeno) === nz(R.no)) : null) || list.find((x) => { const m = /\(([^()]+)\)\s*$/.exec(String(x.routeno)); return m && m[1].toUpperCase() === R.no.toUpperCase(); });   // v415: 창원 「BRT급행(6000)」「BRT일반(5000)」처럼 괄호 안 번호도 같은 번호로
      if (!hit) { why.push(`${city}: ${list.slice(0, 6).map((x) => x.routeno).join("·") || "없음"}`); continue; }
      const st = (await tago(env, "BusRouteInfoInqireService/getRouteAcctoThrghSttnList", { cityCode: city, routeId: hit.routeid }))
        .map((x) => [+x.nodeord, String(x.nodeno || "").replace(/\D/g, ""), String(x.nodenm || ""), String(x.nodeid || "")]).sort((a, b) => a[0] - b[0]);   // v239: 4번째 = 정류장 ID(도착정보 채점용)
      if (!st.length) throw new Error("정류장 없음 " + R.no);
      return { rid: String(hit.routeid), reg: "TAGO " + city, city, st, v: 2 };
    }
    // v468: 경기 노선이면 경기버스에서 찾은 노선ID로 TAGO에 한 번 더 물어봐요(목록에만 없고 위치는 주는 경우)
    if (GG_CITY.has(String(R.city || "").split("|")[0])) {
      const o = await ggAlt(env, d, R).catch(() => null);
      if (o) { const city = await tCityCode(env, d, String(R.city).split("|")[0]), rid = "GGB" + o.rid;
        const st = (await tago(env, "BusRouteInfoInqireService/getRouteAcctoThrghSttnList", { cityCode: city, routeId: rid }).catch(() => []))
          .map((x) => [+x.nodeord, String(x.nodeno || "").replace(/\D/g, ""), String(x.nodenm || ""), String(x.nodeid || "")]).sort((a, b) => a[0] - b[0]);
        if (st.length) return { rid, reg: "TAGO " + city, city, st, v: 2 };
        why.push("경기버스에는 있음 " + o.rid); }
    }
    throw new Error(`TAGO 노선 못 찾음 ${R.no} (${why.join(" / ")})`);
  });
}
// v217: TAGO(인천 등) 기록 — 노선이 많아져도 D1 조회가 노선 수만큼 늘지 않게, 상태(노선 정보·쉬는 중·못 찾음)를 한 번에 읽어요.
//   Cloudflare에 홀수 분 트리거(1-59/2 * * * *)를 추가하면 TAGO는 거기서만 돌아요(짝수 분 서울·경기와 한도를 나눠 씀).
//   홀수 분 트리거가 10분 넘게 안 돌면 짝수 분에서 대신 돌아요.
// v400: 호출 간격을 「추정 배차」로 — 배차 ≈ 정류장 수 × 1.2분 ÷ 지금 운행 차 대수 → 5분 이내 2분 · 6분 이상 4분(상한) · 차 없음 10분
// v399: 최대한 많이 기록하기 — ① 배차 적은 노선은 4분 간격, 많은 노선은 2분 ② 4분 노선은 이름으로 짝·홀 차례를 나눠 고르게
//   ③ 8개씩 동시에 불러 2분 안에 끝내요 ④ D1 쓰기는 묶어서(batch) ⑤ 하루 TAGO 호출을 세서(tgc:날짜) 한도(기본 47만)에 가까우면 남은 시간에 맞춰 줄여요
const TG_HW = 5, TG_SPS = 1.2, tgHash = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
const tgTurn = (due, n, slot) => { if (n >= due.length || n <= 0) return due.slice(0, Math.max(0, n)); const at = (Math.floor(slot / 2) * n) % due.length; return due.slice(at).concat(due.slice(0, at)).slice(0, n); };
// v456: 배차 30분 이상인 노선은 6분마다 — 공식 배차가 길어도 실제로 차가 자주 잡히면(추정 20분 미만) 그대로 4분, 송도 셔틀 쌍둥이도 그대로
const tgSlow = (name, ofc, est) => !GPS_LOG.has(name) && (ofc > 0 ? ofc >= 30 && !(est > 0 && est < 20) : est >= 30);
function icMerge(pos, rows, seated) {   // 위치 배열 [차량, 순번, 정차, 좌석, 혼잡도, 저상, …]의 4~6번째를 인천시 값으로 채워요
  const pl = (s) => String(s || "").replace(/\s/g, ""), M = new Map(rows.map((x) => [pl(x.BUS_NUM_PLATE), x])); let n = 0;
  for (const a of pos) { const x = M.get(pl(a[0])); if (!x) continue; const s = icSeat(x.REMAIND_SEAT, seated), c = +x.CONGESTION; a[3] = s == null ? -1 : s; a[4] = c >= 1 && c <= 4 ? c : 0; a[5] = x.LOW_TP_CD === "1" ? 1 : 0; n++; }
  return n;
}
// v476: GET /reccheck → 기록 중인 모든 노선의 최근 기록 한 장씩을 보고 혼잡도·좌석·저상 값이 있는지 전수조사 + 서울시가 혼잡도 칸에 실제로 주는 값. 10분 저장
async function recCheckApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB(); const day = kstDay();
  const v = await rtCached(d, "reccheck:" + day, 10 * 60e3, async () => {
    const { results } = await d.prepare(`SELECT g.route, g.v FROM glog g JOIN (SELECT route, MAX(t) AS t FROM glog WHERE day=?1 AND route NOT LIKE '%#%' AND route NOT LIKE '관:%' GROUP BY route) m ON g.day=?1 AND g.route=m.route AND g.t=m.t`).bind(day).all();
    const V = new Map((results || []).map((x) => { let p = []; try { p = JSON.parse(x.v); } catch (e) {} return [x.route, { n: p.length, 혼잡: p.filter((a) => a[4] > 0).length, 좌석: p.filter((a) => a[3] != null && a[3] >= 0).length, 저상: p.filter((a) => a[5] != null).length }]; }));
    const T = troutesOf(env), GGN = /^(수원|성남|고양|용인|부천|안산|안양|남양주|화성|평택|의정부|시흥|파주|김포|광명|군포|오산|이천|양주|안성|구리|포천|의왕|하남|여주|동두천|과천|가평|양평|연천|312\d\d|313\d\d)$/;
    const grp = { "서울시 API": sRoutesOf(env), "경기도 API": groutesOf(env), "인천(국토부+인천시)": T.filter((R) => String(R.city) === "23"), "경기(국토부)": T.filter((R) => GGN.test(String(R.city))), "그 밖 지방(국토부)": T.filter((R) => String(R.city) !== "23" && !GGN.test(String(R.city))) };
    const out = {}; for (const [k, L] of Object.entries(grp)) { const has = L.filter((R) => V.has(R.name)), q = (f) => has.filter((R) => V.get(R.name)[f] > 0); out[k] = { 노선: L.length, "오늘 기록 있음": has.length, 혼잡도: q("혼잡").length, 좌석: q("좌석").length, 저상: q("저상").length, ...(L.length < 60 ? { "혼잡도 없는 노선": has.filter((R) => !V.get(R.name).혼잡).map((R) => R.name).join(", ") } : {}), "기록 없는 노선": L.filter((R) => !V.has(R.name)).slice(0, 80).map((R) => R.name).join(", ") }; }
    const raw = {}; for (const n of ["서대문03", "서대문04", "M6724", "9201", "6011"]) { try { const c = {}; (await call(env, "buspos/getBusPosByRtid", { busRouteId: await routeId(env, n) })).forEach((x) => { const z = String(x.congetion ?? "없음"); c[z] = (c[z] || 0) + 1; }); raw[n] = c; } catch (e) { raw[n] = "실패"; } }
    return { 노선묶음: out, "서울시가 준 혼잡도 원래 값(3 여유·4 보통·5 혼잡·6 매우혼잡)": raw, "인천시 API 오늘 한도 도달": await qOver(env, d, ICQ) };
  });
  return J({ ok: true, 때: kstNow().toISOString().slice(0, 16).replace("T", " "), ...v }, 200, "no-store");
}
async function collectTG(env, mode) {
  const now = kstNow(), h = now.getUTCHours();
  if (h >= 1 && h < 5) return { skipped: true };
  const d = await db(env);
  if (!d || !env.BUS_KEY) return { skipped: "no_db" };
  await tautoLoad(env, d, true).catch(() => {});
  const day = kstDay(now), tmin = h * 60 + now.getUTCMinutes(), errors = [];
  const rows = (await d.prepare(`SELECT k, at, v FROM rtcache WHERE k='tgodd' OR k='tgh' OR k=?1 OR (k>='tpl:' AND k<'tpl;') OR k='tgat' OR k='tgrun' OR (k>='gidle:' AND k<'gidle;') OR (k>='grtfail:' AND k<'grtfail;')`).bind("tgc:" + day).all()).results || [];
  // s518: 노선 정보는 정류장 목록(노선당 수 KB × 1,800개)을 통째로 읽지 않고 필요한 값만 — 메모리 한도(128MB) 보호
  const TI = new Map(((await d.prepare(`SELECT k, at, json_extract(v,'$.rid') AS rid, json_extract(v,'$.city') AS city, json_extract(v,'$.v') AS v, json_array_length(v,'$.st') AS sn FROM rtcache WHERE k>='trt:' AND k<'trt;' AND json_valid(v)`).all()).results || []).map((r) => [r.k.slice(4), r]));
  const S = new Map(rows.map((r) => [r.k, r]));
  if (mode === "odd") await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('tgodd', ?1, '{}') ON CONFLICT(k) DO UPDATE SET at=?1`).bind(Date.now()).run();
  else { const hb = S.get("tgodd"); if (hb && Date.now() - hb.at < 10 * 60e3) return { skipped: "odd" }; }
  let TGN = {}; try { TGN = JSON.parse((S.get("tgh") || {}).v || "{}"); } catch (e) {}   // 노선별 추정 배차(분)
  const used = +((S.get("tgc:" + day) || {}).v || 0) || 0, LIMIT = +env.TG_DAILY || 470000, CAP = Math.min(2000, +env.TG_RUN || 1100);
  const minLeft = tmin >= 300 ? 24 * 60 - tmin + 60 : Math.max(2, 60 - tmin), allow = Math.max(0, Math.min(CAP, Math.floor((LIMIT - used) / Math.max(1, minLeft / 2))));
  const slot = Math.floor(tmin / 2), due = [];
  // s518: 🕳 기록이 목록 뒤쪽일수록 빠지던 문제 — 다 부른 뒤 한꺼번에 저장해서 도중에 끊기면 뒤쪽이 날아갔고, 바깥 서비스 차단기(s485)에 걸리면 남은 노선이 한꺼번에 실패로 넘어갔어요
  //   ① 쉬는 중이면 실패로 치지 않고 맨 뒤로 돌려 다시 ② 노선마다 마지막으로 물어본 때(tgat)를 적어 두고 오래 밀린 노선부터 ③ 40개마다 바로 저장 ④ 110초 안에 끝내고 남으면 다음 차례 ⑤ 적는 시각은 시작한 때가 아니라 실제로 받은 때
  const T00 = Date.now(), DEAD = T00 + (+env.TG_SEC || 110) * 1000, nowAbs = Math.floor((T00 + 9 * 3600e3) / 60e3); let AT = {}; try { AT = JSON.parse((S.get("tgat") || {}).v || "{}"); } catch (e) {}
  // v476: 💺 인천 노선 — TAGO 위치에는 혼잡도·좌석·저상이 없어서, 인천시 버스위치를 차량번호로 맞춰 함께 적어요. 캠퍼스 노선(목록 앞 31개)은 4분마다, 나머지는 한도(QCAP)가 6만 이상일 때만
  let icStop = await qOver(env, d, ICQ).catch(() => true); const icAll = +qCap(env)[ICQ] >= 60000;
  const icCore = new Set(troutesOf(env).filter((R) => String(R.city) === "23").slice(0, 31).map((R) => R.name));
  for (const R of troutesOf(env)) {
    const nf = S.get("grtfail:" + R.name);
    if (nf && Date.now() - nf.at < 6 * 3600e3) continue;
    let P = null; try { const pr = S.get("tpl:" + R.name); P = pr && JSON.parse(pr.v); } catch (e) {}
    if (P && !tplOn(P, tmin)) continue;   // v401: 첫차 10분 전 ~ 막차 + 한 바퀴 밖은 아예 안 불러요
    const ofc = P ? tplIv(P, now) : 0, hw = ofc > 0 ? ofc : TGN[R.name], low = hw == null ? !!R.auto : hw > TG_HW;   // v401: 공식 배차(TAGO) 먼저, 없으면 추정 배차 · 5분 이내 → 2분, 6분 이상 → 4분
    const slow = tgSlow(R.name, ofc, TGN[R.name]), k = Math.max(1, Math.round(offIv(env, R.name, slow ? 6 : low ? Math.max(4, R.iv) : R.iv) / 2)), off = tgHash(R.name);   // v456: 배차 30분 이상은 6분마다
    const idle = S.has("gidle:" + R.name);
    const step = (idle ? 5 : k) * 2, age = nowAbs - (AT[R.name] || 0);
    if ((slot + off) % (idle ? 5 : k) !== 0 && age < step + 2) continue;   // s518: 제 차례를 놓쳤으면 다음 바퀴에 바로   // v456: 차가 없던 노선은 간격과 상관없이 꼭 10분마다(예전엔 두 조건이 겹쳐 20분마다라 첫차를 놓칠 수 있었어요)
    due.push({ R, idle, w: icCore.has(R.name) ? 1e9 : Math.min(99, age / step) + (off % 97) / 1e4, n: 0 });
  }
  // v439: 이번에 다 못 부르면 늘 목록 뒤쪽(경기·자동 선정)만 빠지던 것 → 시작 자리를 돌려가며 모두 고르게 쉬어요
  due.sort((a, b) => b.w - a.w);   // s518: 캠퍼스 노선 → 오래 밀린 노선 차례(예전 tgTurn 대신)
  const todo = due.slice(), W = [], G = [], NEWN = {}, DROP = {};
  let calls = 0, look = 0, pf = 0, i = 0, okN = 0, carN = 0, saved = 0, again = 0;
  // 바퀴 기록(최근 20번) — [시작(분), 차례 노선, 답 받음, 저장, 초, 끝까지 돌았나, 다시 물음, 미룸]. 저장할 때마다 고쳐 써서, 도중에 끊긴 바퀴는 「끝까지 돌았나」가 0으로 남아요 → /tgrec
  let RUN = []; try { RUN = JSON.parse((S.get("tgrun") || {}).v || "[]"); } catch (e) {} const me = [nowAbs, due.length, 0, 0, 0, 0, 0, 0]; RUN = RUN.slice(-19).concat([me]);
  const mark = async (end) => { me[2] = okN; me[3] = saved; me[4] = Math.round((Date.now() - T00) / 1000); me[5] = end ? 1 : 0; me[6] = again; me[7] = Math.max(0, todo.length - i);
    await d.batch([["tgat", AT], ["tgrun", RUN]].map(([k, v]) => d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind(k, Date.now(), JSON.stringify(v)))).catch(() => {}); };
  await mark(0); let mk = 0;
  const saveG = async (min) => { while (G.length > min) { const L = G.splice(0, 40); for (let k = 0; k < 3; k++) { try {   // 한 번의 질의로 40개를 함께 저장
    await d.prepare(`INSERT OR IGNORE INTO glog (day, route, t, v) SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]'), json_extract(value,'$[3]') FROM json_each(?1)`).bind(JSON.stringify(L)).run(); saved += L.length; break; } catch (e) { if (k === 2) errors.push("save: " + String(e.message || e).slice(0, 80)); else await new Promise((r) => setTimeout(r, 400 * (k + 1))); } } } };
  const one = async ({ R, idle }) => {
    let info = null; const c = TI.get(R.name);
    if (c && Date.now() - c.at < 7 * 86400e3) info = { rid: c.rid || "", city: c.city || "", v: c.v, sn: c.sn || 0, err: c.rid ? "" : "노선 못 찾음(저장)" };
    if (info && info.rid && info.v !== 2) { if (look >= 40) return; await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind("trt:" + R.name).run(); info = null; }   // v239: 정류장 ID 없는 옛 저장 → 새로
    if (!info || !info.rid) { if (look >= 40) return; look++; info = await tRoute(env, d, R); calls += 3; }   // 처음 보는 노선은 한 번에 40개까지(나머지는 다음 차례)
    if (!info.rid) { W.push(d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, '{}') ON CONFLICT(k) DO UPDATE SET at=?2`).bind("grtfail:" + R.name, Date.now())); throw new Error(info.err || "route"); }
    const list = await tago(env, "BusLcInfoInqireService/getRouteAcctoBusLcList", { cityCode: info.city || String(R.city).split("|")[0], routeId: info.rid }); calls++; okN++;
    const kn = new Date(Date.now() + 9 * 3600e3), gDay = kstDay(kn), gT = kn.getUTCHours() * 60 + kn.getUTCMinutes(); AT[R.name] = Math.floor(kn.getTime() / 60e3);
    if (!info.st && list.some((x) => !(+x.nodeord > 0))) { const f = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("trt:" + R.name).first().catch(() => null); try { info.st = JSON.parse(f.v).st; } catch (e) {} }
    const idOrd = new Map(); for (const q of info.st || []) if (q[3] && !idOrd.has(q[3])) idOrd.set(q[3], q[0]);   // s509: 정류장 순번(nodeord)이 비어 오는 지역은 정류장 ID로 순번을 찾아요
    const ordOf = (x) => +x.nodeord > 0 ? +x.nodeord : idOrd.get(String(x.nodeid || "")) || 0;
    const pos = list.map((x) => { const a = [String(x.vehicleno || ""), ordOf(x), 0]; if ((GPS_LOG.has(R.name) || cpZone(+x.gpslati, +x.gpslong)) && +x.gpslati > 30) a.push(-1, 0, null, +(+x.gpslati).toFixed(5), +(+x.gpslong).toFixed(5)); return a; }).filter((x) => x[0] && x[1] > 0);   // v346: 쌍둥이 노선은 7·8번째에 위도·경도
    if (pos.length && /^ICB\d+$/.test(info.rid) && !icStop && (icAll || icCore.has(R.name)) && (slot + tgHash(R.name)) % 2 === 0) {
      try {
        const t = await (await fetch(`https://apis.data.go.kr/6280000/busLocationService/getBusRouteLocation?serviceKey=${encodeURIComponent(env.BUS_KEY)}&pageNo=1&numOfRows=100&routeId=${icId(info.rid.slice(3))}`, { signal: AbortSignal.timeout(8000) })).text();
        if (/LIMITED_NUMBER|<resultCode>22</.test(t)) icStop = true;
        icMerge(pos, xmlItems(t, "itemList"), icSeated(R.no));
      } catch (e) {}
    }
    if (pos.length) NEWN[R.name] = Math.round(((info.st || []).length || info.sn || 40) * TG_SPS / pos.length * 10) / 10;   // 추정 배차(분) — 차 없을 땐 지난 값 유지
    if (list.length && !pos.length) DROP[R.name] = [list.length, list[0].vehicleno ? 1 : 0, list[0].nodeord ? 1 : 0, list[0].nodeid ? 1 : 0, tmin]; else if (pos.length) DROP[R.name] = 0;   // s509: 차는 왔는데 적지 못한 노선(까닭 확인용)
    if (pos.length && idle) W.push(d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind("gidle:" + R.name));
    if (!pos.length && !idle) W.push(d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, '{}') ON CONFLICT(k) DO UPDATE SET at=?2`).bind("gidle:" + R.name, Date.now()));
    if (pos.length) { carN++; G.push([gDay, R.name, gT, JSON.stringify(pos)]); if (G.length >= 40) await saveG(39); }
    if (okN - mk >= 100) { mk = okN; await mark(0); }
    if (pos.length && !GPS_LOG.has(R.name) && pos.some((a) => a.length > 6)) await cpAutoNote(d, R.name, pos);   // v390: 다리 위에서 잡힌 노선 → 송도 셔틀 쌍둥이 자동 등록
  };
  const run = async () => { while (i < todo.length && calls < allow && Date.now() < DEAD) { const x = todo[i++]; try { await one(x); } catch (e) {
    if (/쉬는 중/.test(String(e.message))) { again++; if (x.n++ < 6) todo.push(x); await new Promise((r) => setTimeout(r, 1500)); continue; }   // 차단기가 풀릴 때까지 기다렸다가 다시
    if (/timeout|abort/i.test(String(e && (e.name + e.message))) && x.n++ < 1) { calls++; todo.push(x); continue; }   // 한 번 늦은 노선은 뒤에 한 번 더
    AT[x.R.name] = Math.floor((Date.now() + 9 * 3600e3) / 60e3); errors.push(`${x.R.name}: ${String(e.message || e).slice(0, 120)}`); if (!/노선 못 찾음/.test(String(e.message)) && pf++ < 30) await pfail(d, day, x.R.name, tmin).catch(() => {}); } } };
  await Promise.all(Array.from({ length: Math.min(6, todo.length || 1) }, run));   // s518: 8 → 6. 동시에 기다릴 수 있는 연결이 6개라, 줄 서 있는 동안 시간 초과로 세던 것
  await saveG(0); const tgMs = Date.now() - T00, late = todo.length - i;
  for (let j = 0; j < W.length; j += 50) { try { await d.batch(W.slice(j, j + 50)); } catch (e) { errors.push("batch: " + String(e.message || e).slice(0, 80)); } }
  try { const left = Date.now() > DEAD ? 0 : Math.min(60, allow - calls); /* v240: 채점 정류장 한 번에 60곳까지 */ if (left > 0) { await etaStations(env, d, "tg", left, day, tmin); calls += left; } } catch (e) { errors.push("eta: " + String(e.message || e).slice(0, 80)); }   // v239: 공식 도착정보 채점용(정류장 단위)
  if (Object.keys(DROP).length) try { const o = await d.prepare(`SELECT v FROM rtcache WHERE k='tgdrop'`).first(), m = o ? JSON.parse(o.v) : {}; let ch = 0; for (const [k, v] of Object.entries(DROP)) { if (v) { if (!m[k]) ch = 1; m[k] = v; } else if (m[k]) { delete m[k]; ch = 1; } } if (ch) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('tgdrop', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify(m)).run(); } catch (e) {}
  const live = new Set(troutesOf(env).map((r) => r.name)); for (const k of Object.keys(TGN)) if (!live.has(k)) delete TGN[k]; for (const k of Object.keys(AT)) if (!live.has(k)) delete AT[k]; Object.assign(TGN, NEWN);
  await d.batch([
    d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('tgh', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify(TGN)),
    d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=CAST(CAST(v AS INTEGER) + ?3 AS TEXT)`).bind("tgc:" + day, Date.now(), String(calls)),
    d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('terr', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify({ errors: errors.slice(0, 80), mode: mode || "even", at: tmin, due: due.length, done: okN, allow, calls, used, car: carN, saved, again, late, sec: Math.round(tgMs / 1000) })),
  ]).catch(() => {});
  await mark(1);
  return { ok: !errors.length, errors: errors.length, due: due.length, calls, okN, saved, again, late };
}
// ===== v401: 📊 TAGO 기록 노선 계획(/tgplan) — 노선마다 공식 배차(평일·토·일)·첫차·막차·정류장 수·노선 길이(정류장 좌표로)를 14일 저장(tpl:이름)하고,
//   ① 호출 간격(배차 5분 이내 2분, 그 외 4분) ② 운행 시간 밖은 호출 안 함 ③ 그걸로 하루 호출을 계산해 「한도 안에서 몇 개까지」(tgcap)를 정해요
// v450: 첫차·막차를 못 받은 노선은 「모름」으로 — 예전엔 빈 값이 00:00이 돼서 자정 무렵에만 부르고 낮 기록이 통째로 빠졌어요(399개)
const tplNoHr = (P) => !P || P.f == null || P.l == null || (P.f === 0 && P.l === 0) || (P.f !== P.l && Math.min((P.l - P.f + 1440) % 1440, (P.f - P.l + 1440) % 1440) <= 10);   // 첫차와 막차가 10분 안으로 붙은 것도 믿을 수 없어요(익산 순환)
const tplMin = (v) => { if (v == null || !/\d/.test(String(v))) return null; const m = /^(\d{1,2}):?(\d{2})$/.exec(String(v).trim().padStart(4, "0")); return m ? (+m[1] % 24) * 60 + +m[2] : null; };
const tplIv = (P, now) => { const w = (now || kstNow()).getUTCDay(); return (w === 0 ? P.ivu : w === 6 ? P.ivs : 0) || P.iv || P.ivs || P.ivu || 0; };
const tplDur = (P) => Math.round((P.st || 40) * TG_SPS);
function tplOn(P, tmin) {
  if (tplNoHr(P)) return true;   // v450: 모르면 늘 부르고, 차가 없으면 10분에 한 번으로 줄어요
  const a = (P.f - 10 + 1440) % 1440, b = (P.l + tplDur(P)) % 1440, inW = (t) => (a <= b ? t >= a && t <= b : t >= a || t <= b);
  return (P.l + tplDur(P) - P.f >= 1430) || inW(tmin);
}
function tplCalls(P, hwEst, name) {   // 하루 예상 호출(평일) — 운행 시간 ÷ 간격 + 운행 시간 안 빈 시간은 10분에 1번이라 무시
  const iv = (P && P.iv) || hwEst || 0, step = iv > 0 && iv <= TG_HW ? 2 : tgSlow(name || "", (P && P.iv) || 0, hwEst) ? 6 : 4;
  let mins = 20 * 60; if (!tplNoHr(P)) { mins = ((P.l + tplDur(P)) - (P.f - 10) + 1440) % 1440 || 1440; mins = Math.min(mins, 20 * 60); }
  return { step, calls: Math.round(mins / step), mins };
}
async function tplOne(env, d, R, info) {
  const city = info.city || String(R.city).split("|")[0], rid = info.rid;
  const x = (await tago(env, "BusRouteInfoInqireService/getRouteInfoIem", { cityCode: city, routeId: rid }).catch(() => []))[0] || {};
  const S = await tago(env, "BusRouteInfoInqireService/getRouteAcctoThrghSttnList", { cityCode: city, routeId: rid }).catch(() => []);
  const pts = S.map((o) => [+o.nodeord, +o.gpslati, +o.gpslong]).filter((o) => o[1] > 30).sort((a, b) => a[0] - b[0]); let km = 0;
  for (let i = 1; i < pts.length; i++) { const dy = (pts[i][1] - pts[i - 1][1]) * 111.0, dx = (pts[i][2] - pts[i - 1][2]) * 88.5; km += Math.hypot(dx, dy); }
  const P = { rid, city, tp: String(x.routetp || ""), a: String(x.startnodenm || ""), b: String(x.endnodenm || ""), f: tplMin(x.startvehicletime), l: tplMin(x.endvehicletime), hv: 2, iv: +x.intervaltime || 0, ivs: +x.intervalsattime || 0, ivu: +x.intervalsuntime || 0, st: S.length || (info.st || []).length, km: Math.round(km * 1.15 * 10) / 10 };   // 정류장 사이 직선 × 1.15 ≈ 도로 길이
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind("tpl:" + R.name, tplNoHr(P) ? Date.now() - 13 * 864e5 : Date.now(), JSON.stringify(P)).run();   // v450: 운행 시간을 못 받았으면 14일이 아니라 내일 다시
  return P;
}
async function tplTick(env, force) {   // 낮 05~24시 짝수 분마다 40개씩 채워요(노선당 TAGO 2회 · 14일마다 다시)
  const h = kstNow().getUTCHours(); if (!force && h >= 1 && h < 5) return { skipped: true };
  const d = await db(env); if (!d || !env.BUS_KEY) return { skipped: "no_db" };
  await tautoLoad(env, d);
  const rows = (await d.prepare(`SELECT k, CASE WHEN v LIKE '%"f":0,"l":0,"iv"%' THEN 0 ELSE at END AS at FROM rtcache WHERE (k>='tpl:' AND k<'tpl;') OR (k>='trt:' AND k<'trt;')`).all()).results || [], T = new Map(rows.map((r) => [r.k, r.at]));   // v450: 예전 00:00 저장분은 바로 다시 받아요
  const todo = troutesOf(env).filter((R) => T.has("trt:" + R.name) && !(Date.now() - (T.get("tpl:" + R.name) || 0) < 14 * 864e5)).slice(0, force ? 60 : 40);
  let i = 0, n = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { while (i < todo.length) { const R = todo[i++]; try { const t = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("trt:" + R.name).first(); const info = t && JSON.parse(t.v); if (info && info.rid) { await tplOne(env, d, R, info); n++; } } catch (e) {} } }));
  if (!todo.length || force) await tgCapCalc(env, d).catch(() => {});
  return { tpl: n, left: Math.max(0, troutesOf(env).length - (rows.filter((r) => r.k.startsWith("tpl:")).length + n)) };
}
async function tgPlanRows(env, d) {
  const R0 = troutesOf(env), rows = (await d.prepare(`SELECT k, v FROM rtcache WHERE (k>='tpl:' AND k<'tpl;') OR k='tgh'`).all()).results || [], M = new Map(rows.map((r) => [r.k, r.v]));
  let H = {}; try { H = JSON.parse(M.get("tgh") || "{}"); } catch (e) {}
  return R0.map((R) => { let P = null; try { P = JSON.parse(M.get("tpl:" + R.name) || "null"); } catch (e) {} const c = tplCalls(P, H[R.name], R.name); return { R, P, est: H[R.name] ?? null, ...c }; });
}
async function tgCapCalc(env, d) {   // 예산 = 하루 한도 − 채점용(하루 약 3.6만) − 여유 3% → 지금 노선 호출을 빼고 남은 걸 「새 지방 노선 평균 호출」로 나눠요
  const L = await tgPlanRows(env, d), known = L.filter((x) => x.P), LIMIT = +env.TG_DAILY || 470000, ETA = 36000, budget = Math.floor(LIMIT * 0.97) - ETA;
  const used = L.reduce((a, x) => a + x.calls, 0), auto = known.filter((x) => x.R.auto), avgNew = Math.max(150, Math.round((auto.length ? auto : known).reduce((a, x) => a + x.calls, 0) / Math.max(1, (auto.length ? auto : known).length)) || 260);
  const perRun = L.reduce((a, x) => a + 2 / x.step, 0), runCap = Math.min(2000, +env.TG_RUN || 1100) - 60;   // 2분 한 바퀴에 부를 수 있는 양
  const byBudget = L.length + Math.floor(Math.max(0, budget - used) / avgNew), byRun = L.length + Math.floor(Math.max(0, runCap - perRun) * 2);
  const cap = known.length < L.length * 0.9 ? Math.max(1400, L.length) : Math.max(L.length, Math.min(2000, byBudget, byRun));   // 자료가 90% 넘게 모이기 전엔 900 유지
  const o = { cap, now: L.length, known: known.length, used, budget, avgNew, perRun: Math.round(perRun), byBudget, byRun, at: Date.now() };
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('tgcap', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify(o)).run();
  TG_CAP = cap; return o;
}
// v450: 📋 오늘 실제로 기록이 쌓인 노선 확인 — GET /tgrec (글자표, 10분 저장). TAGO를 새로 부르지 않고 저장된 기록만 세요
async function tgRecApi(env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const day = kstDay(), r = await rtCached(d, "tgrec:" + day, 10 * 60e3, async () => {
    const G = (await d.prepare(`SELECT route, COUNT(*) AS n, MAX(t) AS t FROM glog WHERE day=?1 GROUP BY route`).bind(day).all()).results || [];
    const K = (await d.prepare(`SELECT k, at FROM rtcache WHERE (k>='gidle:' AND k<'gidle;') OR (k>='grtfail:' AND k<'grtfail;') OR (k>='trt:' AND k<'trt;')`).all()).results || [];
    const e = await d.prepare(`SELECT at, v FROM rtcache WHERE k='terr'`).first(), ru = await d.prepare(`SELECT v FROM rtcache WHERE k='tgrun'`).first();
    return { ru: ru ? JSON.parse(ru.v) : [], g: G.map((x) => [x.route, x.n, x.t]), k: K.filter((x) => !x.k.startsWith("grtfail:") || Date.now() - x.at < 6 * 3600e3).map((x) => x.k), e: e ? (({ at, ...o }) => ({ ...o, at_min: at }))(JSON.parse(e.v)) : null };   // v451: 6시간 지난 「못 찾음」 표시는 옛것이라 빼요
  });
  if (r.err) return J({ ok: false, error: r.err }, 200);
  const M = new Map(r.g.map((x) => [x[0], x])), K = new Set(r.k), A = new Map(), gg = (R) => /^31/.test(String(R.city)) || GG_CITY.has(String(R.city).split("|")[0]);
  const all = troutesOf(env).map((R) => ({ R, x: M.get(R.name), z: gg(R) ? "경기" : /^23$/.test(String(R.city)) ? "인천" : "그 외" }));
  for (const o of all) { const a = A.get(o.z) || A.set(o.z, { n: 0, ok: 0, no: [] }).get(o.z); a.n++; if (o.x) a.ok++; else a.no.push(o.R.name + (K.has("grtfail:" + o.R.name) ? "(노선 못 찾음)" : !K.has("trt:" + o.R.name) ? "(찾는 중)" : K.has("gidle:" + o.R.name) ? "" : "(아직 못 받음)")); }
  const hm = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"), out = [`[오늘 기록이 쌓인 노선] ${day} · 저장 ${r.age || 0}초 전`, "표시가 없는 노선은 불러 봤지만 아직 다니는 차가 안 잡힌 거예요. 「아직 못 받음」은 아직 부르지 않았거나 부를 때 오류가 난 거예요.", ""];
  if (r.e) { const T = {}; for (const x of r.e.errors || []) { const w = String(x).replace(/^[^:]*:\s*/, "").slice(0, 60); T[w] = (T[w] || 0) + 1; } out.push(`마지막 받기: ${kstNow().toISOString().slice(0, 10)} ${hm(r.e.at_min || 0)}`, `  부를 차례 ${r.e.due ?? "?"}개 · 실제로 부른 노선 ${r.e.done ?? "?"}개 · 이번에 쓸 수 있는 호출 ${r.e.allow ?? "?"}회 · 쓴 호출 ${r.e.calls ?? "?"}회 · 오늘 누적 ${Number(r.e.used || 0).toLocaleString()}회`, `  차가 있던 노선 ${r.e.car ?? "?"}개 · 저장 ${r.e.saved ?? "?"}개 · 쉬었다 다시 물은 횟수 ${r.e.again ?? "?"} · 다음으로 미룬 노선 ${r.e.late ?? "?"}개 · 걸린 시간 ${r.e.sec ?? "?"}초`, `  오류: ${Object.entries(T).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ${v}건`).join(" / ") || "없음"}`, ""); }
  if ((r.ru || []).length) out.push("■ 최근 바퀴(시작 · 차례 → 답 받음 → 저장 · 걸린 시간)", ...r.ru.map((x) => `  ${hm(x[0] % 1440)} · ${x[1]} → ${x[2]} → ${x[3]} · ${x[4]}초${x[5] ? "" : " · 도중에 끊김(또는 도는 중)"}${x[6] ? ` · 쉬었다 다시 ${x[6]}` : ""}${x[7] ? ` · 미룸 ${x[7]}` : ""}`), "");
  { const o = await d.prepare(`SELECT v FROM rtcache WHERE k='tgdrop'`).first().catch(() => null), m = o ? JSON.parse(o.v) : {}, L = Object.entries(m); out.push(`■ 차는 왔는데 자리를 몰라 못 적은 노선: ${L.length}개`, `  ${L.map(([k, v]) => `${k}(차 ${v[0]}대·번호 ${v[1] ? "있음" : "없음"}·순번 ${v[2] ? "있음" : "없음"}·정류장ID ${v[3] ? "있음" : "없음"})`).join(", ") || "-"}`, ""); }
  for (const [z, a] of A) out.push(`■ ${z}: ${a.n}개 중 ${a.ok}개 기록 있음`, `  아직 없음(${a.no.length}): ${a.no.join(", ") || "-"}`, "");
  const q = String(url.searchParams.get("no") || "").split(",").map((v) => v.trim()).filter(Boolean); for (const n of q) { const x = M.get(n); out.push(`${n}: ${x ? `오늘 ${x[1]}번 · 마지막 ${hm(x[2])}` : "오늘 기록 없음"}`); }
  return new Response(out.join("\n"), { headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}
const GG_CITY = new Set("수원 성남 의정부 안양 부천 광명 평택 동두천 안산 고양 과천 구리 남양주 오산 시흥 군포 의왕 하남 용인 파주 이천 안성 김포 화성 양주 포천 여주 연천 가평 양평".split(" "));
// ---- s491: 🔎 /recaudit — 기록 노선 전수조사. 노선마다 ① 노선을 찾았는지 ② 지난 3일·오늘 실제로 적힌 횟수 ③ 배차·운행 시간으로 본 예상 횟수와 비교. 외부 호출 없음(10분 저장)
//   &json=1 전체 표 · 기본은 문제 있는 노선만 글로
async function recAuditApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  await tautoLoad(env, d).catch(() => {});
  const now = kstNow(), D = [3, 2, 1, 0].map((i) => kstDay(new Date(now.getTime() - i * 86400e3))), tmin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const cnt = await Promise.all(D.map((day, i) => rtCached(d, "raud:" + day + (i < 3 ? ":f" : ""), i < 3 ? 6 * 3600e3 : 10 * 60e3, async () => ({ c: Object.fromEntries(((await d.prepare(`SELECT route, COUNT(*) n, MIN(t) a, MAX(t) b FROM glog WHERE day=?1 AND route<'@' OR day=?1 AND route>'@~' GROUP BY route`).bind(day).all()).results || []).map((r) => [r.route, [r.n, r.a, r.b]])) }))));
  const inf = new Map(((await d.prepare(`SELECT k, json_extract(v,'$.rid') AS rid, json_array_length(v,'$.st') AS st FROM rtcache WHERE ((k>='grt:' AND k<'grt;') OR (k>='trt:' AND k<'trt;') OR (k>='alt:' AND k<'alt;')) AND json_valid(v)`).all()).results || []).map((x) => [x.k, x]));
  const plan = new Map((await tgPlanRows(env, d)).map((x) => [x.R.name, x])), AL = new Set((await ggAltList(env, d).catch(() => [])).map((x) => x.name)), byRid = new Map(), out = [];
  for (const R of recRoutes(env)) {
    const pl = plan.get(R.name), I = inf.get((R.src === "gg" ? "grt:" : "trt:") + R.name) || {}, al = inf.get("alt:" + R.name) || {}, n = cnt.map((c) => ((c.c || {})[R.name] || [0])[0]), last = cnt.map((c) => (c.c || {})[R.name]).filter(Boolean).pop();
    const P = pl && pl.P, iv = P ? P.iv || P.ivs || P.ivu || 0 : 0, calls = pl ? pl.calls : 300, full = n.slice(0, 3), best = Math.max(...full);
    let s = "ok";
    if (R.src !== "se" && !I.rid) s = al.rid ? (AL.has(R.name) ? "gg_on" : "gg_off") : "nofind";
    else if (!full.some((x) => x) && !n[3]) s = "none";
    else if (!full.some((x) => x)) s = "new";
    else if (!full[2]) s = "stop";
    else if (best < 6) s = "few";
    else if (iv > 0 && iv <= 30 && best < calls * 0.3) s = "low";
    if (I.rid) { const k = String(I.rid); byRid.set(k, (byRid.get(k) || []).concat(R.name)); }
    out.push({ name: R.name, src: R.src, auto: pl && pl.R.auto ? 1 : 0, s, rid: I.rid || al.rid || "", st: I.st || 0, n, iv, calls, f: P ? P.f : null, l: P ? P.l : null, last: last ? last[2] : null });
  }
  const dup = [...byRid.entries()].filter(([, a]) => a.length > 1);
  if (url.searchParams.get("json")) return J({ ok: true, days: D, at: tmin, routes: out, dup }, 200, "public, max-age=300");
  const by = (k) => out.filter((x) => x.s === k), N = (L, f) => L.map((x) => x.name + (f ? f(x) : "")).join(", ") || "없음", nn = (x) => `(${x.n.join("/")}${x.iv ? "·배차" + x.iv : ""})`;
  const T = [`[기록 노선 전수조사] ${D[3]} ${String(tmin / 60 | 0).padStart(2, "0")}:${String(tmin % 60).padStart(2, "0")} `, `전체 ${out.length}개 = 정상 ${by("ok").length} · 문제 ${out.length - by("ok").length}`, `괄호 안 숫자: 적힌 횟수 ${D.map((x) => x.slice(5)).join(" / ")}(오늘은 진행 중)`, "",
    `1. 노선을 못 찾음 ${by("nofind").length}: ${N(by("nofind"))}`, "", `2. 경기도에만 있음 · 지금 기록 중 ${by("gg_on").length}: ${N(by("gg_on"), nn)}`, "", `3. 경기도에만 있음 · 기록 안 함 ${by("gg_off").length}: ${N(by("gg_off"))}`, "",
    `4. 노선은 찾았는데 4일 동안 0번 ${by("none").length}: ${N(by("none"), (x) => x.iv ? "(배차" + x.iv + ")" : "")}`, "", `5. 어제 끊김 ${by("stop").length}: ${N(by("stop"), nn)}`, "", `6. 거의 안 적힘(하루 최대 6번 미만) ${by("few").length}: ${N(by("few"), nn)}`, "",
    `7. 예상의 30% 미만 ${by("low").length}: ${N(by("low"), nn)}`, "", `8. 오늘 처음 적힘 ${by("new").length}: ${N(by("new"), nn)}`, "", `9. 이름은 다른데 같은 노선 ${dup.length}: ${dup.map(([, a]) => a.join("=")).join(", ") || "없음"}`, "", `전체 표: /recaudit?json=1`];
  return new Response(T.join("\n"), { headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}
async function tgPlanApi(env, url) {
  const d = await db(env); if (!d) return NO_DB();
  if (url.searchParams.get("run") && url.searchParams.get("key") === env.ADMIN_KEY) await tplTick(env, true);
  const L = await tgPlanRows(env, d), cap = await tgCapCalc(env, d), hm = (m) => m == null ? "?" : `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  if (url.searchParams.get("csv")) return new Response("\ufeff이름,도시,종류,기점,종점,정류장,길이km,첫차,막차,배차평일,배차토,배차일,추정배차,호출간격분,하루호출\n" + L.map((x) => { const P = x.P || {}; return [x.R.name, x.R.auto || x.R.city, P.tp || "", P.a || "", P.b || "", P.st ?? "", P.km ?? "", hm(P.f), hm(P.l), P.iv || "", P.ivs || "", P.ivu || "", x.est ?? "", x.step, x.calls].map((v) => `"${String(v).replace(/"/g, "'")}"`).join(","); }).join("\n"), { headers: { ...CORS, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=tgplan.csv" } });
  const med = (a) => { a = a.filter((v) => v > 0).sort((p, q) => p - q); return a.length ? a[Math.floor(a.length / 2)] : "?"; };
  const G = new Map(); for (const x of L) { const c = x.R.auto ? String(x.R.auto) : String(x.R.name).replace(/[A-Z]?[\d-]+R?$|(급행|순환|직행|좌석|연수|진월|수완|문흥|운림|봉선|시티)[\d-]*R?$/, "") || "?"; if (!G.has(c)) G.set(c, []); G.get(c).push(x); }
  const s2 = L.filter((x) => x.step === 2).length, s6 = L.filter((x) => x.step === 6).length;
  const out = [`[TAGO 기록 노선 계획] 노선 ${L.length}개 · 자료 모음 ${cap.known}/${L.length} (낮에 2분마다 40개씩, 다 모이면 숫자가 정확해져요)`,
    `호출 간격: 2분 ${s2}개(배차 5분 이내) · 6분 ${s6}개(배차 30분 이상) · 4분 ${L.length - s2 - s6}개 · 운행 시간 밖은 호출 안 함`,
    `하루 예상 호출: ${cap.used.toLocaleString()}회 + 채점 약 36,000회 / 예산 ${cap.budget.toLocaleString()}회(한도 ${(+env.TG_DAILY || 470000).toLocaleString()}의 97% − 채점)`,
    `2분 한 바퀴 예상 ${cap.perRun}회 / 한 바퀴 상한 ${Math.min(2000, +env.TG_RUN || 1100) - 60}회`,
    `→ 기록 가능 노선 수: ${cap.cap}개 (예산 기준 ${cap.byBudget} · 한 바퀴 기준 ${cap.byRun} 중 작은 것) · 새 지방 노선 평균 하루 ${cap.avgNew}회`,
    `→ 지금보다 ${Math.max(0, cap.cap - L.length)}개 더 넣을 수 있어요${env.TROUTE_MAX ? ` (단, 변수 TROUTE_MAX=${env.TROUTE_MAX}가 우선이에요 — 지우면 이 값으로)` : ""}`, "",
    "도시 | 노선 | 정류장(중앙) | 길이km(중앙) | 평일 배차(중앙) | 2분/4분/6분 | 하루 호출"];
  for (const [c, A] of [...G.entries()].sort((a, b) => b[1].length - a[1].length)) out.push(`${c} | ${A.length} | ${med(A.map((x) => (x.P || {}).st || 0))} | ${med(A.map((x) => (x.P || {}).km || 0))} | ${med(A.map((x) => (x.P || {}).iv || x.est || 0))}분 | ${A.filter((x) => x.step === 2).length}/${A.filter((x) => x.step === 4).length}/${A.filter((x) => x.step === 6).length} | ${A.reduce((a, x) => a + x.calls, 0).toLocaleString()}`);
  out.push("", "노선별 전체 표(엑셀): /tgplan?csv=1");
  return new Response(out.join("\n"), { headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}
// ===== v399: 🗺 지방 시군 자동 선정(TAUTO) — 아직 기록 안 하는 TAGO 도시(경기·이미 하는 도시 빼고)를 낮 07~22시에 2분마다 2곳씩 훑어,
//   그 도시 전체 노선의 「지금 다니는 차 대수」를 세서 많은 순으로 몇 개(도시 수로 나눠 2~6개)를 골라 기록 대상에 붙여요.
//   한 번 고른 노선은 바뀌지 않아요(기록이 이어지게). /tauto 에서 진행·고른 노선을 봐요. 변수 TAUTO=0이면 꺼요.
let TAUTO_P = null;   // s485: 동시에 온 요청은 한 번만 읽어요
async function tautoLoad(env, d, force) {
  if (!force && Date.now() - TAUTO_AT < 10 * 60e3) return;
  if (force) return tautoLoad0(env, d);
  if (!TAUTO_P) TAUTO_P = tautoLoad0(env, d).finally(() => { TAUTO_P = null; });
  return TAUTO_P;
}
async function tautoLoad0(env, d) {
  d = d || (await db(env)); if (!d) return;
  const rows = ((await d.prepare(`SELECT v FROM rtcache WHERE (k>='tauto:' AND k<'tauto;')`).all()).results || []).map((x) => { try { return JSON.parse(x.v); } catch (e) { return null; } }).filter(Boolean);
  TAUTO = env.TAUTO === "0" ? [] : rows.flatMap((c) => (c.picks || []).map(([name, no, rid]) => ({ name, no, pin: rid, city: c.code, iv: 2, auto: c.sn || 1 }))); TAUTO_AT = Date.now();
  try { const c = await d.prepare(`SELECT v FROM rtcache WHERE k='tgcap'`).first(); if (c) TG_CAP = +JSON.parse(c.v).cap || 0; } catch (e) {}
}
const tShort = (n) => String(n || "").replace(/(특별자치|특별|광역)?(시|군)$/, "");
async function tautoCities(env, d) {
  const L = (await rtCached(d, "tcity", 30 * 86400e3, async () => ({ c: (await tago(env, "BusRouteInfoInqireService/getCtyCodeList", {})).map((x) => [String(x.citycode || ""), String(x.cityname || "")]) }))).c || [];
  const base = String(env.TROUTES || TROUTES_DEF).split(",").map((x) => x.split(":")[2] || "23").flatMap((c) => c.split("|")), have = new Set();
  for (const c of base) { if (/^\d+$/.test(c)) { have.add(c); continue; } const hit = L.find((x) => tShort(x[1]) === tShort(c)) || L.find((x) => x[1].includes(c)); if (hit) have.add(hit[0]); }
  return L.filter(([c]) => c && !have.has(c) && !/^31/.test(c) && c !== "11");   // 31xxx = 경기(경기 API로 따로), 11 = 서울
}
async function tautoCity(env, d, code, cname, n) {
  const ex = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("tauto:" + code).first().catch(() => null);
  if (ex) { try { const o = JSON.parse(ex.v), pk = o.picks || [];   // v401: 상한이 늘면 저장해 둔 순위(rank)에서 더 붙여요 — 이미 고른 노선은 그대로
      if (pk.length >= n) return { skip: 1 };
      if (pk.length && o.rank) { const used = new Set(pk.map((p) => p[0])), have = new Set(pk.map((p) => p[2])); for (const r of o.rank) { if (pk.length >= n) break; if (have.has(r[1]) || r[2] < 1) continue; let nm = o.sn + r[0]; if (used.has(nm)) nm += "R"; if (used.has(nm)) continue; used.add(nm); pk.push([nm, r[0], r[1], r[2], r[3]]); }
        o.picks = pk; o.n = n; await d.prepare(`UPDATE rtcache SET at=?2, v=?3 WHERE k=?1`).bind("tauto:" + code, Date.now(), JSON.stringify(o)).run(); return { topup: pk.length, calls: 0 }; } } catch (e) {} }
  let list = await tago(env, "BusRouteInfoInqireService/getRouteNoList", { cityCode: code, numOfRows: "1000" }).catch(() => []), calls = 1;
  if (!list.length) { const m = new Map(); for (const q of "1234567890") { calls++; for (const x of await tago(env, "BusRouteInfoInqireService/getRouteNoList", { cityCode: code, routeNo: q, numOfRows: "500" }).catch(() => [])) m.set(String(x.routeid), x); } list = [...m.values()]; }
  list = list.filter((x) => x.routeid && x.routeno).slice(0, 320);
  const cnt = new Map(); let i = 0;
  await Promise.all(Array.from({ length: 8 }, async () => { while (i < list.length) { const x = list[i++]; try { cnt.set(String(x.routeid), (await tago(env, "BusLcInfoInqireService/getRouteAcctoBusLcList", { cityCode: code, routeId: x.routeid })).length); } catch (e) { cnt.set(String(x.routeid), -1); } calls++; } }));
  const tpr = (t) => /간선|급행|좌석|직행|광역|BRT/.test(t || "") ? 0 : /지선|일반/.test(t || "") ? 1 : 2;
  const rk = list.map((x) => ({ no: String(x.routeno).replace(/\s/g, ""), rid: String(x.routeid), n: cnt.get(String(x.routeid)) || 0, tp: String(x.routetp || "") })).sort((a, b) => b.n - a.n || tpr(a.tp) - tpr(b.tp));
  const sn = tShort(cname), used = new Set(), picks = [];
  for (const o of rk) { if (picks.length >= n || o.n < 1) break; let nm = sn + o.no; if (used.has(nm)) nm += "R"; if (used.has(nm)) continue; used.add(nm); picks.push([nm, o.no, o.rid, o.n, o.tp]); }
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at=?2, v=?3`).bind("tauto:" + code, Date.now(), JSON.stringify({ code, name: cname, sn, at: Date.now(), n, routes: list.length, picks, top: rk.slice(0, 12).map((o) => [o.no, o.n, o.tp]), rank: rk.filter((o) => o.n >= 1).slice(0, 40).map((o) => [o.no, o.rid, o.n, o.tp]) })).run();
  return { picks: picks.length, calls };
}
async function tautoTick(env, force) {
  const h = kstNow().getUTCHours(); if (!force && (h < 7 || h >= 22)) return { skipped: true };
  if (env.TAUTO === "0" || !env.BUS_KEY) return { skipped: "off" };
  const d = await db(env); if (!d) return { skipped: "no_db" };
  const r = await d.prepare(`SELECT v FROM rtcache WHERE k='tautost'`).first().catch(() => null); let st = null; try { st = r && JSON.parse(r.v); } catch (e) {}
  await tautoLoad(env, d);
  const nOf = (cn) => Math.max(2, Math.min(+env.TAUTO_N || 30, Math.floor(Math.max(0, tgMax(env) - String(env.TROUTES || TROUTES_DEF).split(",").length) / Math.max(1, cn))));   // v401: 도시당 개수 = (상한 − 고정 노선) ÷ 도시 수 (2~30)
  if (st && st.i >= st.c.length && nOf(st.c.length) > st.n) { st.i = 0; st.n = nOf(st.c.length); st.done = 0; }   // 상한이 늘면 한 바퀴 더(이미 고른 건 그대로, 순위에서 덧붙이기)
  if (st && st.i >= st.c.length && Date.now() - (st.done || 0) < 14 * 864e5) {   // v407: 한 바퀴 끝났어도 「약한 도시」는 낮(09~18시)에 다시 훑어요
    // 약한 도시 = 고른 노선이 없거나(밤에 훑어서 다니는 차 0대) · 고른 노선이 다 1대뿐이고 저녁·밤(19시~08시)에 훑은 곳 — 20시간 지난 것만
    if (h < 9 || h >= 18) return { skipped: "done" };
    const C = ((await d.prepare(`SELECT k, at, v FROM rtcache WHERE (k>='tauto:' AND k<'tauto;')`).all()).results || []).map((x) => { try { return { k: x.k, at: x.at, o: JSON.parse(x.v) }; } catch (e) { return null; } }).filter(Boolean);
    const hOf = (t) => new Date(t + 9 * 3600e3).getUTCHours();
    const weak = C.filter((c) => Date.now() - c.at > 20 * 3600e3 && c.o.routes > 0 && (!(c.o.picks || []).length || ((c.o.picks || []).every((p) => (+p[3] || 0) <= 1) && (hOf(c.o.at || c.at) >= 19 || hOf(c.o.at || c.at) < 8))));
    if (!weak.length) return { skipped: "done" };
    const out = [];
    for (const c of weak.slice(0, 3)) { try { await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind(c.k).run(); const o = await tautoCity(env, d, c.o.code, c.o.name, st.n); out.push(`${c.o.name}:${o.picks}`); } catch (e) { out.push(`${c.o.name}:오류`); } }
    TAUTO_AT = 0; return { rescan: out, left: weak.length - out.length };
  }
  if (!st || st.i >= st.c.length) { const c = await tautoCities(env, d); st = { c, i: 0, n: nOf(c.length), start: Date.now(), calls: 0, err: [] }; }
  for (let k = 0; k < 3 && st.i < st.c.length; k++) { const [code, name] = st.c[st.i]; try { const o = await tautoCity(env, d, code, name, st.n); st.calls += o.calls || 0; } catch (e) { st.err = (st.err || []).concat(`${name}: ${String(e.message || e).slice(0, 60)}`).slice(-30); } st.i++; }
  if (st.i >= st.c.length) st.done = Date.now();
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('tautost', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), JSON.stringify(st)).run();
  TAUTO_AT = 0; return { tauto: `${st.i}/${st.c.length}` };
}
async function tautoApi(env, url) {
  const d = await db(env); if (!d) return NO_DB();
  if (url.searchParams.get("run") && url.searchParams.get("key") === env.ADMIN_KEY) { const o = await tautoTick(env, true); if (url.searchParams.get("json")) return J(o); }
  const st = await d.prepare(`SELECT v FROM rtcache WHERE k='tautost'`).first().then((r) => r && JSON.parse(r.v)).catch(() => null);
  const C = ((await d.prepare(`SELECT v FROM rtcache WHERE (k>='tauto:' AND k<'tauto;')`).all()).results || []).map((x) => { try { return JSON.parse(x.v); } catch (e) { return null; } }).filter(Boolean).sort((a, b) => a.code.localeCompare(b.code));
  if (url.searchParams.get("list")) return J({ ok: true, routes: C.flatMap((c) => (c.picks || []).map((p) => ({ name: p[0], no: p[1], city: c.sn, code: c.code }))) }, 200, "public, max-age=600");
  const day = kstDay(), row = (k) => d.prepare(`SELECT at, v FROM rtcache WHERE k=?1`).bind(k).first().catch(() => null);
  const [tc, te, od, th] = await Promise.all([row("tgc:" + day), row("terr"), row("tgodd"), row("tgh")]); let terr = {}, H = {}; try { terr = JSON.parse(te.v); } catch (e) {} try { H = JSON.parse(th.v); } catch (e) {}
  const hv = Object.values(H), b2 = hv.filter((x) => x <= TG_HW).length, b4 = hv.length - b2;
  const base = String(env.TROUTES || TROUTES_DEF).split(",").length, auto = C.reduce((a, c) => a + (c.picks || []).length, 0), tot = troutesOf(env).length;
  const L = [`[지방 시군 자동 선정] ${st ? `${Math.min(st.i, st.c.length)}/${st.c.length}곳 훑음${st.done ? " · 완료" : " · 진행 중(07~22시, 2분마다 3곳)"} · 도시당 최대 ${st.n}개` : "아직 시작 전(07~22시 짝수 분에 시작)"}`,
    `기록 노선: 고정 ${base} + 자동 ${auto} = ${tot}개(상한 ${tgMax(env)} — 호출 예산으로 자동 계산, /tgplan)`,
    `오늘 TAGO 호출(기록분): ${tc ? (+tc.v).toLocaleString() : 0}회 / 하루 한도 ${(+env.TG_DAILY || 470000).toLocaleString()}회(운영계정 50만)`,
    `지난 차례: 대상 ${terr.due ?? "?"} · 처리 ${terr.done ?? "?"} · 호출 ${terr.calls ?? "?"} · 이번 허용 ${terr.allow ?? "?"} · 오류 ${(terr.errors || []).length}`,
    `호출 간격(추정 배차 기준): 2분 ${b2}개(배차 ${TG_HW}분 이내) · 4분 ${b4}개 · 아직 모름 ${Math.max(0, tot - hv.length)}개`,
    `홀수 분 트리거: ${od && Date.now() - od.at < 10 * 60e3 ? "작동 중" : "안 보임(짝수 분에서 같이 돌아요)"}`, ""];
  for (const c of C) L.push(`${c.sn}(${c.code}) 노선 ${c.routes}개 중 → ${(c.picks || []).map((p) => `${p[1]}(${p[3]}대)`).join(" · ") || "고를 노선 없음(지금 다니는 차 없음 → 다음 바퀴에 다시)"}`);
  if (st && st.err && st.err.length) L.push("", "오류: " + st.err.join(" / "));
  return new Response(L.join("\n"), { headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}
// v195: D1 버스 기록 정리 — 30일 지난 날짜는 GitHub 백업(history/<노선>/<날짜>.json(.gz))이 있는 걸 확인한 뒤에만 지워요.
//   새벽 1~5시(수집 쉬는 시간)에 2분마다 최대 12개(날짜·노선)씩. 백업이 없으면 안 지우고 남겨둬요.
// ---- s494: 📦 전 노선 영구 보관 — 지난 날짜의 위치 기록(glog)을 노선·날짜마다 압축 파일 하나로 R2(바인딩 이름 ARC)에 넣어요
//   GitHub 봇은 53개 노선만 백업해서, 나머지 1,700여 개는 D1에만 있었어요(30일 뒤에도 백업이 없어 못 지우고 계속 쌓이는 상태).
//   · 매일 한 번 그날 기록한 노선 목록을 arc 표에 적고, 2분마다 몇십 개씩 옮겨요. 새벽 1~5시(수집 쉬는 시간)에 많이, 낮에는 밀린 것만 조금
//   · 원본 그대로(좌석·혼잡도 포함) 보관하고, 바깥에는 정류장별 통과 시각만 줘요(차량번호는 안 내보내요). R2가 없으면 아무것도 안 지우고 기다려요
const ARC_FROM = "2026-12-13";
const arcKey = (route, day) => `glog/${day.slice(0, 7)}/${day}/${encodeURIComponent(route)}.json.gz`;
const dayAdd = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 86400e3).toISOString().slice(0, 10);
async function arcInit(d, now) {   // 아직 목록을 안 만든 가장 오래된 날 하루
  const r = await d.prepare(`SELECT v FROM rtcache WHERE k='arc:last'`).first(), day = r ? dayAdd(r.v, 1) : ARC_FROM, yd = kstDay(new Date(now.getTime() - 86400e3));
  if (day > yd || (day === yd && now.getUTCHours() < 1)) return null;
  await d.prepare(`INSERT OR IGNORE INTO arc (route, day) SELECT DISTINCT route, day FROM glog WHERE day=?1`).bind(day).run();
  await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('arc:last', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), day).run();
  return day;
}
async function arcOne(env, d, route, day) {
  const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(day, route).all(), rows = results || [];
  if (!rows.length) { await d.prepare(`UPDATE arc SET n=0 WHERE route=?1 AND day=?2`).bind(route, day).run(); return 0; }
  const st = /^(@|관:|지하철:|따릉이:|인구:)/.test(route) ? [] : await recStOf(env, d, route.replace(/#eta$/, "")).catch(() => []);
  const txt = `{"v":1,"day":${JSON.stringify(day)},"route":${JSON.stringify(route)},"st":${JSON.stringify(st)},"log":[${rows.map((r) => "[" + r.t + "," + r.v + "]").join(",")}]}`;
  const buf = await new Response(new Blob([txt]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const o = await env.ARC.put(arcKey(route, day), buf, { httpMetadata: { contentType: "application/gzip" }, customMetadata: { n: String(rows.length) } });
  if (!o || o.size !== buf.byteLength) throw new Error("R2 저장 확인 실패");
  await d.prepare(`UPDATE arc SET n=?3, b=?4, tr=0 WHERE route=?1 AND day=?2`).bind(route, day, rows.length, buf.byteLength).run();
  return buf.byteLength;
}
async function arcTick(env) {
  const d = await db(env); if (!d) return { skipped: "no_db" };
  const now = kstNow(), h = now.getUTCHours();
  await arcInit(d, now);
  if (!env.ARC) return { skipped: "no_r2" };
  const { results } = await d.prepare(`SELECT route, day FROM arc WHERE n IS NULL AND tr < 20 ORDER BY tr, day LIMIT ?1`).bind(h >= 1 && h < 5 ? 60 : 16).all();
  const Q = (results || []).slice(), t0 = Date.now(); let ok = 0, bad = 0, err = "";
  await Promise.all([0, 1, 2, 3, 4, 5].map(async () => { while (Q.length && Date.now() - t0 < 60e3) { const x = Q.shift(); try { await arcOne(env, d, x.route, x.day); ok++; } catch (e) { bad++; err = String(e && e.message || e).slice(0, 120); await d.prepare(`UPDATE arc SET tr=tr+1 WHERE route=?1 AND day=?2`).bind(x.route, x.day).run().catch(() => {}); } } }));
  if (bad) await d.prepare(`INSERT INTO rtcache (k, at, v) VALUES ('arc:err', ?1, ?2) ON CONFLICT(k) DO UPDATE SET at=?1, v=?2`).bind(Date.now(), err).run().catch(() => {});
  return { ok, bad };
}
// D1 원본 정리(R2가 있을 때) — R2에 그 파일이 있고 줄 수가 같을 때만 지워요. 보통 30일, D1이 커지면 21일·16일까지 당겨요(예상시간표는 최근 14일만 써요)
async function pruneArc(env, d, now) {
  const sz = +(((await d.prepare(`SELECT 1`).all()).meta || {}).size_after || 0), keepD = sz > 8e9 ? 16 : sz > 6.5e9 ? 21 : 30, cut = kstDay(new Date(now.getTime() - keepD * 86400e3)), td = kstDay(now);
  const { results } = await d.prepare(`SELECT route, day, n FROM arc WHERE day < ?1 AND n > 0 AND gone=0 AND NOT (route>='관:' AND route<'관;') ORDER BY day LIMIT 60`).bind(cut).all();
  let del = 0, keep = 0;
  for (const r of results || []) {
    try {
      if (/^@/.test(r.route)) await stopDayArr(d, r.route.slice(1), r.day, td);
      if (/^지하철:/.test(r.route)) { const ln = r.route.slice(4); if (!(await d.prepare(`SELECT 1 FROM rtcache WHERE k=?1`).bind(`subdok9:${ln}:${r.day}`).first())) await subDayStore(d, ln, r.day); }
      const o = await env.ARC.head(arcKey(r.route, r.day)), c = await d.prepare(`SELECT COUNT(*) AS n FROM glog WHERE day=?1 AND route=?2`).bind(r.day, r.route).first();
      if (!o || +((o.customMetadata || {}).n) !== c.n) { await d.prepare(`UPDATE arc SET n=NULL WHERE route=?1 AND day=?2`).bind(r.route, r.day).run(); keep++; continue; }   // 다르면 다시 보관
      await d.prepare(`DELETE FROM glog WHERE day=?1 AND route=?2`).bind(r.day, r.route).run();
      await d.prepare(`UPDATE arc SET gone=1 WHERE route=?1 AND day=?2`).bind(r.route, r.day).run(); del++;
    } catch (e) { keep++; }
  }
  return { del, keep, keepD };
}
async function arcRows(env, d, route, day) {   // 그날 기록 — D1에 있으면 D1, 지웠으면 R2
  const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(day, route).all();
  if (results && results.length) return { rows: results, st: null };
  const o = env.ARC && await env.ARC.get(arcKey(route, day)); if (!o) return null;
  const j = JSON.parse(await new Response(o.body.pipeThrough(new DecompressionStream("gzip"))).text());
  return { rows: j.log.map(([t, v]) => ({ t, v })), st: j.st };
}
// GET /recday?route=대전102 → 기록이 있는 날짜 전부 · &day=2026-12-20&o=12(&a=정류장번호&n=이름) → 그날 그 정류장을 지난 시각 [[분, 혼잡도, 남은 좌석]]
async function recDayApi(req, env, url) {
  const d = await db(env); if (!d) return NO_DB();
  const q = url.searchParams, rt = String(q.get("route") || "").slice(0, 60), day = q.get("day"), td = kstDay();
  if (!rt || /^(@|관:|지하철:|따릉이:|인구:)|#/.test(rt)) return J({ ok: false, error: "route" }, 400);
  if (!day) { const { results } = await d.prepare(`SELECT day FROM arc WHERE route=?1 AND (n IS NULL OR n>0) ORDER BY day`).bind(rt).all(); return J({ ok: true, route: rt, days: (results || []).map((x) => x.day) }, 200, "public, max-age=1800"); }
  if (!validDay(day) || day < ARC_FROM || day >= td) return J({ ok: false, error: "day" }, 400);
  const X = await arcRows(env, d, rt, day); if (!X) return J({ ok: false, error: "none" }, 200, "public, max-age=600");
  const st = X.st && X.st.length ? X.st : await recStOf(env, d, rt).catch(() => []), a = String(q.get("a") || ""), nn = (v) => String(v || "").replace(/[\s.·()]/g, ""), n = nn(q.get("n")); let o = +q.get("o") || 0;
  const same = (x) => x && ((a && String(x[1]) === a) || (n && nn(x[2]) === n)), at = st.find((x) => +x[0] === o);
  if (st.length && (a || n) && !same(at)) { const c = st.filter(same).sort((p, r) => Math.abs(p[0] - o) - Math.abs(r[0] - o))[0]; if (!c) return J({ ok: true, route: rt, day, o: null, t: [] }, 200, "public, max-age=86400"); o = +c[0]; }   // 그 뒤로 노선이 바뀌어 순번이 달라졌으면 같은 정류장을 찾아요
  const t = rcPass(X.rows).filter((x) => x[0] === o).sort((p, r) => p[1] - r[1]).map(([, m, c]) => { const so = Math.floor(c / 15); return [m, c % 5, so ? so - 1 : null]; });
  return J({ ok: true, route: rt, day, o, t }, 200, "public, max-age=86400");
}
// GET /arcstat — 보관이 어디까지 됐는지(글). 외부 호출 없음, 5분 저장
async function arcStatApi(env) {
  const d = await db(env); if (!d) return NO_DB();
  const V = await rtCached(d, "arc:stat", 5 * 60e3, async () => {
    const r = await d.prepare(`SELECT day, COUNT(*) AS tot, SUM(n IS NOT NULL) AS done, SUM(b) AS b, SUM(n) AS n, SUM(gone) AS gone, SUM(route NOT LIKE '@%' AND route NOT LIKE '%#eta' AND route NOT LIKE '%:%') AS bus, SUM(tr>=20) AS fail FROM arc GROUP BY day ORDER BY day`).all();
    const e = await d.prepare(`SELECT at, v FROM rtcache WHERE k='arc:err'`).first(), l = await d.prepare(`SELECT v FROM rtcache WHERE k='arc:last'`).first();
    return { D: r.results || [], size: (r.meta || {}).size_after || 0, err: e ? [e.at, e.v] : null, last: l ? l.v : null };
  });
  const mb = (b) => (b / 1e6).toFixed(b < 1e7 ? 1 : 0) + "MB", S = (k) => V.D.reduce((a, x) => a + (+x[k] || 0), 0), full = V.D.filter((x) => x.done === x.tot && x.b > 0), avg = full.length ? full.reduce((a, x) => a + x.b, 0) / full.length : 0;
  const L = ["[버스 기록 영구 보관]", env.ARC ? "R2 연결: 됨" : "R2 연결: 안 됨 — Cloudflare에서 R2 버킷을 만들고 이 Worker에 이름 ARC로 연결해 주세요. 그때까지 기록은 지우지 않고 D1에 그대로 둬요", `목록을 만든 날: ${V.last || "아직"}까지`, `D1(지금 저장소) 크기: ${V.size ? mb(V.size) : "모름"} / 한도 10,000MB`, `보관: ${S("done").toLocaleString()} / ${S("tot").toLocaleString()}개 파일 · ${mb(S("b"))}`,
    avg ? `하루 평균 ${mb(avg)} → 1년 약 ${(avg * 365 / 1e9).toFixed(1)}GB` : "", V.err ? `마지막 오류: ${new Date(V.err[0] + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ")} ${V.err[1]}` : "오류 없음", "", "날짜 | 버스 노선 | 보관/전체 | 크기 | D1에서 정리함"];
  for (const x of V.D.slice(-60).reverse()) L.push(`${x.day} | ${x.bus} | ${x.done}/${x.tot}${x.fail ? " (실패 " + x.fail + ")" : ""} | ${mb(x.b || 0)} | ${x.gone}`);
  return new Response(L.filter((x, i) => x || i > 5).join("\n"), { headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}
async function pruneOld(env) {
  const now = kstNow(), h = now.getUTCHours();
  if (!(h >= 1 && h < 5)) return { skipped: true };
  const d = await db(env);
  if (!d) return { skipped: "no_db" };
  const cut = kstDay(new Date(now.getTime() - 30 * 86400e3));
  try { await d.prepare(`DELETE FROM rtcache WHERE (k>='day:' AND k<'day;') AND k < ?1`).bind("day:" + cut).run(); } catch (e) { }
  try { await d.prepare(`DELETE FROM rtcache WHERE (k>='pf:' AND k<'pf;') AND k < ?1`).bind("pf:" + cut).run(); } catch (e) { }
  try { await d.prepare(`DELETE FROM rtcache WHERE (k>='q:' AND k<'q;') AND k < ?1`).bind("q:" + cut).run(); } catch (e) { }
  try { await d.prepare(`DELETE FROM rtcache WHERE (k>='tgc:' AND k<'tgc;') AND k < ?1`).bind("tgc:" + cut).run(); } catch (e) { }   // v399
  try { await d.prepare(`DELETE FROM rtcache WHERE (k>='rectt:' AND k<'rectt;') AND at < ?1`).bind(Date.now() - 2 * 86400e3).run(); } catch (e) { }   // v461
  try { const c2 = kstDay(new Date(now.getTime() - 90 * 86400e3)); for (const x of ((await d.prepare(`SELECT k FROM rtcache WHERE (k>='sstat2:' AND k<'sstat2;') LIMIT 400`).all()).results || [])) if (x.k.slice(-10) < c2) await d.prepare(`DELETE FROM rtcache WHERE k=?1`).bind(x.k).run(); } catch (e) { }   // v385: 정류장 하루 요약은 90일   // v211: 기록 실패 표시도 30일 뒤 정리(그 전에 GitHub 백업에 들어가요)   // v208: KV에 1시간마다 복사본이 있어요
  try { await d.prepare(`DELETE FROM glog WHERE (route>='관:' AND route<'관;') AND day < ?1`).bind(kstDay(new Date(now.getTime() - 120 * 86400e3))).run(); } catch (e) { }   // v385: 보는 김에 기록은 120일
  if (env.ARC) return await pruneArc(env, d, now);   // s494: R2에 보관한 것만 지워요
  const { results } = await d.prepare(`SELECT DISTINCT day, route FROM glog WHERE day < ?1 AND route NOT LIKE '관:%' LIMIT 12`).bind(cut).all();
  let del = 0, keep = 0;
  for (const r of results || []) {
    if (/^@/.test(r.route)) {   // v385: 정류장 기록은 GitHub 백업이 없어요 → 하루 요약(sstat2: 노선별 도착 분)을 먼저 만들어 두고 원본만 지워요(예전엔 영영 안 지워져 정리가 막힐 뻔)
      const ars = r.route.slice(1);
      try { await stopDayArr(d, ars, r.day, kstDay()); } catch (e) { keep++; continue; }
      await d.prepare(`DELETE FROM glog WHERE day=?1 AND route=?2`).bind(r.day, r.route).run(); del++; continue;
    }
    if (/^지하철:/.test(r.route)) {   // v385: 전철 위치 기록도 GitHub 백업이 없어요 → 역별 하루 요약(subd:)을 만든 뒤 원본만 지워요
      try { const ln = r.route.slice(4); if (!(await d.prepare(`SELECT 1 FROM rtcache WHERE k=?1`).bind(`subdok9:${ln}:${r.day}`).first())) await subDayStore(d, ln, r.day); } catch (e) { keep++; continue; }
      await d.prepare(`DELETE FROM glog WHERE day=?1 AND route=?2`).bind(r.day, r.route).run(); del++; continue;
    }
    const eta = /#eta$/.test(r.route), rn = r.route.replace(/#eta$/, "");   // v213: 공식 도착정보 기록은 history/<노선>/eta/<날짜>.json.gz 백업을 확인
    const base = `https://raw.githubusercontent.com/${MENU_REPO}/main/history/${encodeURIComponent(rn)}/${eta ? "eta/" : ""}${r.day}.json`;
    let ok = false;
    for (const u of [base + ".gz", base]) {
      try { const x = await fetch(u, { method: "HEAD" }); if (x.ok) { ok = true; break; } } catch (e) {}
    }
    if (ok) { await d.prepare(`DELETE FROM glog WHERE day=?1 AND route=?2`).bind(r.day, r.route).run(); del++; } else keep++;
  }
  return { del, keep };
}
// /history?day=&route=고양1000 — D1 기록을 문자열 그대로 이어붙여서(JSON을 다시 풀지 않아 CPU 절약) 돌려줘요
async function gHistory(env, day, R, stations0, kvLog) {
  const d = await db(env);
  if (!d) return null;
  let stations = stations0;
  if (!stations) { const st = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("grt:" + R.name).first(); stations = st ? (JSON.parse(st.v).st || []) : []; }
  const { results } = await d.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(day, R.name).all();
  const parts = (kvLog && kvLog.length ? [JSON.stringify(kvLog).slice(1, -1)] : []).concat((results || []).map((r) => "[" + r.t + "," + r.v + "]"));
  const pf = await d.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind(`pf:${day}:${R.name}`).first().catch(() => null);   // v211: 기록 실패 시각
  const fail = pf ? JSON.parse(pf.v).t || [] : [];
  return `{"day":${JSON.stringify(day)},"stations":{${JSON.stringify(R.name)}:${JSON.stringify(stations)}},"log":{${JSON.stringify(R.name)}:[${parts.join(",")}]},"fail":{${JSON.stringify(R.name)}:${JSON.stringify(fail)}}}`;
}
// v188: 서울시 API 노선의 정류장 목록(순번·정류장번호·이름) — 도착정보를 안 받는 노선용. 7일 저장
async function sStations(env, name) {
  const d = await db(env);
  if (!d) return [];
  const v = await rtCached(d, "srt:" + name, 7 * 86400e3, async () => {
    const rid = await routeId(env, name);
    const list = await call(env, "busRouteInfo/getStaionByRoute", { busRouteId: rid });
    return { rid, st: list.map((x) => [+x.seq, String(x.arsId || ""), String(x.stationNm || "")]).sort((a, b) => a[0] - b[0]) };
  });
  return v.st || [];
}

// ---- s517: 🔒 다른 사이트가 두루맵 서버를 가져다 쓰지 못하게 ----
//   브라우저는 다른 주소의 사이트에서 부를 때 Origin을 꼭 붙여요 → 두루맵(durumap.com)이 아니면 403. Origin이 없는 요청(주소창에서 직접 열기, GitHub 봇, 같은 주소의 GET)은 그대로 받아요
//   작정하고 Origin을 꾸며 보내는 것까지 막지는 못해요. 시험용 주소를 더 열려면 Cloudflare 변수 ORIGINS="https://a.b,https://c.d"
const OKO = /^https:\/\/(www\.)?durumap\.com$/;
const okOrigin = (o, env) => OKO.test(o) || String((env && env.ORIGINS) || "").split(",").some((x) => x.trim() && x.trim() === o);
export default {
  async scheduled(event, env, ctx) {
    if (event.cron === "1-59/2 * * * *" || event.cron === env.TG_CRON) { ctx.waitUntil(collectTG(env, "odd")); return; }   // v217: 홀수 분 트리거 = TAGO 전용
    try { await tautoLoad(env); } catch (e) {}   // v399: 자동 선정 노선도 다른 기록(정류장·채점)에서 보이게
    ctx.waitUntil(Promise.allSettled([collect(env), collectGG(env), collectTG(env, "even"), collectStops(env), rsCollect(env), trnTick(env), expTick(env), cpRoadTick(env), hwTick(env), tautoTick(env), tplTick(env), covTick(env), xbTick(env), xbaTick(env), preTick(env), qFlush(env, true), subRecTick(env), sbRecTick(env, kstNow()), korTtTick(env), tgpScanTick(env), nowRecTick(env), flTick(env), wxTick(env), arcTick(env), pruneOld(env), triggerMenuIfDue(env), pushTick(env), evLogTick(env), yroTick(env)]).then(() => qFlush(env, true)));   // v385: 연세로 통제 감지   // v330: 돌발 기록
  },
  async fetch(req, env, ctx) {
    const o = req.headers.get("Origin"), self = new URL(req.url).origin;
    if (o && o !== self && !okOrigin(o, env)) return new Response('{"ok":false,"error":"origin"}', { status: 403, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", Vary: "Origin" } });
    const r = await mainFetch(req, env, ctx);
    if (!r || r.webSocket || !r.headers.has("Access-Control-Allow-Origin")) return r;
    const q = new Response(r.body, r);   // 저장된 답은 고칠 수 없어서 새로 감싸요
    q.headers.set("Access-Control-Allow-Origin", o && o !== self ? o : "https://durumap.com"); q.headers.append("Vary", "Origin");
    return q;
  },
};
async function mainFetch(req, env, ctx) {
    if (ctx) try { ctx.waitUntil(qFlush(env)); } catch (e) {}
    try { await tautoLoad(env); } catch (e) {}   // v399: 자동 선정 노선도 /history 등에서 보이게(10분 저장)   // v385: 호출 수 세기(30초에 한 번 D1에 더해요)
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: { ...CORS, "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key, Authorization", "Access-Control-Max-Age": "86400" } });
    try {
      if (url.pathname === "/arr") {
        let doc = await dayGet(env, kstDay());
        if (!doc.routes) doc = await dayGet(env, kstDay(new Date(Date.now() + 9 * 3600e3 - 864e5)));
        return new Response(JSON.stringify({ routes: doc.routes || {}, errors: doc.errors || [] }), {
          headers: { ...CORS, "Cache-Control": "public, max-age=30" },
        });
      }
      if (url.pathname === "/history") {
        const day = url.searchParams.get("day") || kstDay();
        const gR = groutesOf(env).find((r) => r.name === url.searchParams.get("route"));
        const tR = troutesOf(env).find((r) => r.name === url.searchParams.get("route"));
        if (tR) {
          const dd = await db(env), sv = dd && (await dd.prepare(`SELECT v FROM rtcache WHERE k=?1`).bind("trt:" + tR.name).first());
          const body = await gHistory(env, day, tR, sv ? JSON.parse(sv.v).st || [] : []);
          if (body) return new Response(body, { headers: { ...CORS, "Cache-Control": "public, max-age=300" } });
        }
        if (/^@(g?\d{5}|t\d{2,5}-\d{3,6})$/.test(url.searchParams.get("route") || "")) {   // v224: 정류장 단위 기록 (v241: TAGO 정류장 @t도시-번호)
          const body = await gHistory(env, day, { name: url.searchParams.get("route") }, []);
          if (body) return new Response(body, { headers: { ...CORS, "Cache-Control": "public, max-age=300" } });
        }
        if (gR) {
          const body = await gHistory(env, day, gR);
          if (body) return new Response(body, { headers: { ...CORS, "Cache-Control": "public, max-age=300" } });
        }
        const doc = await dayGet(env, day);
        const sName = url.searchParams.get("route");
        if (sName && routesOf(env).includes(sName)) {   // v188: 서울 노선 하나만 — KV(예전 기록) + D1(새 기록) 이어붙이기
          const r0 = (doc.routes || {})[sName];
          const st = r0 && r0.stops && r0.stops.length ? r0.stops.map((x) => [x.ord, x.ars, x.nm]) : await sStations(env, sName);
          const body = await gHistory(env, day, { name: sName }, st, (doc.log || {})[sName]);
          if (body) return new Response(body, { headers: { ...CORS, "Cache-Control": "public, max-age=300" } });
        }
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
        const doc = await dayGet(env, kstDay());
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
      if (url.pathname.startsWith("/auth/") || url.pathname === "/me" || url.pathname.startsWith("/me/")) return await account(req, env, url);
      if (url.pathname === "/live" || url.pathname.startsWith("/live/")) return await liveApi(req, env, url);
      if (url.pathname === "/now") return await nowApi(req, env, url);
      if (url.pathname === "/subway") return await subwayApi(req, env, url);
      if (url.pathname === "/stfac") return await facApi(req, env, url);
      if (url.pathname === "/prestat") { const d = await db(env), r = d && await d.prepare(`SELECT k, at, v FROM rtcache WHERE k>='pre:' AND k<'pre;' ORDER BY k DESC LIMIT 3`).all(); return J({ ok: true, total: PRE_JOBS.length, days: ((r && r.results) || []).map((x) => ({ day: x.k.slice(4), ...((v) => ({ ...v, q: (v.q || []).length }))(JSON.parse(x.v)) })) }, 200, "no-store"); }   // s492: 새벽에 미리 받은 시간표 진행
      if (url.pathname === "/upstat") return J({ ok: true, up: Object.fromEntries([...UPS].map(([k, s]) => [k, { ok: s[0], fail: s[1], avgMs: Math.round(s[2] / Math.max(1, s[0] + s[1])), rest: (UPB.get(k) || {}).until > Date.now() }])) });   // s485: 이 서버가 깨어난 뒤 바깥 서비스별 성공·실패·평균 시간(외부 호출 없음)
      if (url.pathname === "/stops") return await stopsApi(req, env, url);
      if (url.pathname === "/gstop") return await ggStopApi(req, env, url);
      if (url.pathname === "/ggtypes") {   // s487: 경기버스 종류(직행좌석·좌석·일반…) — 공식 파일엔 종류가 없어서, 지금까지 받아 둔 정류장별 노선에서 모아 줘요(외부 호출 없음, 하루 저장)
        const d = await db(env); if (!d) return NO_DB();
        const v = await rtCached(d, "ggtypes", 86400e3, async () => { const t = {}; let a = "ggvia:"; for (let i = 0; i < 12; i++) { const q = await d.prepare(`SELECT k, v FROM rtcache WHERE k>?1 AND k<'ggvia;' ORDER BY k LIMIT 1000`).bind(a).all(), L = q.results || []; L.forEach((w) => { try { (JSON.parse(w.v).r || []).forEach((x) => { if (x.rid && x.type) t[x.rid] = x.type; }); } catch (e) {} }); if (L.length < 1000) break; a = L[L.length - 1].k; } return { t }; });
        return J({ ok: !!v.t, t: v.t || {} }, 200, "public, max-age=43200");
      }
      if (url.pathname === "/icinfo") return await icInfoApi(env, ctx);
      if (url.pathname === "/gnear") return await ggNearApi(req, env, url, ctx);
      if (url.pathname === "/v") return await visitApi(req, env);
      if (url.pathname === "/visits") return await visitsApi(req, env, url);
      if (url.pathname === "/tnear") return await tNearApi(req, env, url, ctx);
      if (url.pathname === "/addr") return await addrApi(req, env, url);
      if (url.pathname === "/rgeo") return await rgeoApi(req, env, url);
      if (url.pathname === "/corrprobe") return await corrProbe(req, env, url);
      if (url.pathname === "/cov") return await covApi(env, url);   // v425: 비수도권 읍·면 커버리지
      if (url.pathname === "/rtpick") return await rtPick(req, env, url);   // v405: 이용객 순위 + 노선 모양으로 새 기록 노선 비교(OSM 없이)
      if (url.pathname === "/corrauto") return await corrAuto(req, env, url);   // v396: 생활권 간선도로 자동 후보·추천   // v395: 강변북로·올림픽대로 달리는 버스 점검   // v394: 🗺 지도에서 선택 — 가운데 핀 좌표 → 도로명·지번·우편번호
      if (url.pathname === "/air") return await airApi(req, env, url, ctx);
      if (url.pathname === "/shipprobe") return await shipProbeApi(req, env, url);
      if (url.pathname === "/ship") return await shipApi(req, env, url);
      // v165: 브이월드는 해외(Cloudflare) 접속을 막아서, 브라우저가 직접 부르도록 키를 건네줘요(브이월드 키는 등록 도메인 durumap.com에서만 작동)
      if (url.pathname === "/vwcfg") return J({ ok: !!env.VWORLD_KEY, k: env.VWORLD_KEY || "", d: (env.VWORLD_DOMAIN || "durumap.com").replace(/^https?:\/\//, "").replace(/\/.*$/, "") }, 200, "public, max-age=3600");
      if (url.pathname === "/ktt") return await kttApi(req, env, url);
      if (url.pathname === "/kxfer") return await kxferApi(req, env, url);
      if (url.pathname === "/tstop") return await tStopApi(req, env, url, ctx);
      if (url.pathname === "/jjarr") return await jjArrApi(req, env, url);
      if (url.pathname === "/jjstops") return await jjStopsApi(req, env, url);
      if (url.pathname === "/jjroute") return await jjRouteApi(req, env, url);
      if (url.pathname === "/tline") return await tLineApi(req, env, url, ctx);
      if (url.pathname === "/ltt") return await lttApi(req, env, url);
      if (url.pathname === "/bsnotice") return await bsNoticeApi(req, env, url);
      if (url.pathname === "/bsfac") return await bsFacApi(req, env, url);
      if (url.pathname === "/bsdist") return await bsDistApi(req, env, url);
      if (url.pathname === "/djdist") return await djDistApi(req, env, url);
      if (url.pathname === "/djfac") return await djFacApi(req, env, url);
      if (url.pathname === "/dgdist") return await dgDistApi(req, env, url);
      if (url.pathname === "/kbus") return await kbusApi(req, env, url);
      if (url.pathname === "/kbusr") return await kbusRouteApi(req, env, url);
      if (url.pathname === "/rsearch") return await routeSearchApi(req, env, url);
      if (url.pathname === "/ssearch") return await stopSearchApi(req, env, url);
      if (url.pathname === "/transit") return await transitApi(req, env, url);
      if (url.pathname === "/ors") return await orsApi(req, env, url);
      if (url.pathname === "/busroad") return await busRoadApi(req, env, url);
      if (url.pathname === "/gline") return await ggLineApi(req, env, url, ctx);
      if (url.pathname === "/rpath") return await rpathApi(req, env, url);
      if (url.pathname === "/gerr") {   // v186: 경기 광역버스 기록 상태(노선·오늘 기록 수·최근 오류)
        const d = await db(env);
        if (!d) return NO_DB();
        const day = kstDay(), out = [];
        const ARR = arrOf(env);
        // v219: 노선이 많아져도 DB 조회 3번으로 — 오늘 노선별 기록 수, 노선 정보(경기·TAGO)를 한 번에
        const CN = new Map((((await d.prepare(`SELECT route, COUNT(*) n, MAX(t) t FROM glog WHERE day=?1 GROUP BY route`).bind(day).all()).results) || []).map((r) => [r.route, r]));
        const INF = new Map((((await d.prepare(`SELECT k, v FROM rtcache WHERE (k>='grt:' AND k<'grt;') OR (k>='trt:' AND k<'trt;')`).all()).results) || []).map((r) => { let v = {}; try { v = JSON.parse(r.v); } catch (e) {} return [r.k, v]; }));
        const hm2 = (c) => c && c.t != null ? `${String(Math.floor(c.t / 60)).padStart(2, "0")}:${String(c.t % 60).padStart(2, "0")}` : null;
        for (const name of routesOf(env)) {
          const c = CN.get(name), SR = sRoutesOf(env).find((r) => r.name === name) || {};
          out.push({ name, api: "서울", arr: ARR.has(name), every: offIv(env, name, SR.iv || 2) + "분", today: c ? c.n : 0, last: hm2(c) });
        }
        const kv = await dayGet(env, day);
        for (const R of groutesOf(env)) {
          const c = CN.get(R.name), iv = INF.get("grt:" + R.name) || {};
          out.push({ name: R.name, api: "경기", every: R.iv + "분", rid: iv.rid || null, reg: iv.reg || "", stops: (iv.st || []).length, today: c ? c.n : 0, last: hm2(c) });
        }
        for (const R of troutesOf(env)) {
          const c = CN.get(R.name), iv = INF.get("trt:" + R.name) || {};
          out.push({ name: R.name, api: "TAGO", every: R.iv + "분", rid: iv.rid || null, stops: (iv.st || []).length, today: c ? c.n : 0, last: hm2(c) });
        }
        const te = await d.prepare(`SELECT at, v FROM rtcache WHERE k='terr'`).first();
        const e = await d.prepare(`SELECT at, v FROM rtcache WHERE k='gerr'`).first();
        return J({ ok: true, day, routes: out, seoulErr: kv.errors || [], tagoErr: te ? JSON.parse(te.v).errors || [] : [], tagoRun: te ? { mode: JSON.parse(te.v).mode || "", min: JSON.parse(te.v).at } : null, lastErr: e ? { at: new Date(e.at + 9 * 3600e3).toISOString().slice(0, 16), ...JSON.parse(e.v) } : null });
      }
      if (url.pathname === "/train") return await trainApi(req, env, url, ctx);
      if (url.pathname === "/ibus") return await interBusApi(req, env, url, ctx);
      if (url.pathname === "/xbarr") return await xbArrApi(req, env, url);
      if (url.pathname === "/xbstat") return await xbStatApi(req, env, url);
      if (url.pathname === "/quota") return await quotaApi(req, env, url);
      if (url.pathname === "/opp") return await oppApi(req, env, url);   // v385: 보는 김에 기록   // v385: 외부 API 호출 수
      if (url.pathname === "/odtt") return await odttApi(req, env, url);
      if (url.pathname === "/odsid") return await odsidApi(req, env, url);
      if (url.pathname === "/tsub") return await tsubApi(req, env, url);
      if (url.pathname === "/road") return await roadApi(req, env, url);
      if (url.pathname === "/hw") return await hwApi(req, env, url);   // v447
      if (url.pathname === "/hwprobe") return await hwProbeApi(req, env, url);   // v446
      if (url.pathname === "/event") return await eventApi(req, env, url);
      if (url.pathname === "/yro") return await yroApi(req, env, url);
      if (url.pathname === "/qe") return await qeApi(req, env, url);
      if (url.pathname === "/odg") return await odgApi(req, env, url);
      if (url.pathname === "/odq") return await odqApi(req, env, url);
      if (url.pathname === "/odx") return await odxApi(req, env, url);
      if (url.pathname === "/evlog") return await evLogApi(req, env, url);   // v330
      if (url.pathname === "/gbjam") return await gbJamApi(req, env);
      if (url.pathname === "/sdjam") return await sdJamApi(req, env);   // v342: 송도 셔틀 정체(6011)
      if (url.pathname === "/twin") return await twinApi(req, env, url);
      if (url.pathname === "/cpseg") return await cpSegApi(req, env, url);
      if (url.pathname === "/kplace") return await kplaceApi(req, env, url);   // v378: 카카오 장소 검색(저장 안 함)
      if (url.pathname === "/stores") return await storesApi(req, env, url);   // v377: 상가정보
      if ((url.pathname === "/storeup" || url.pathname === "/storeclean") && req.method === "POST") return await storeUpApi(req, env, url);
      if (url.pathname === "/rstopstat") return await rStopStatApi(req, env, url);   // v376: 노선 기록으로 만드는 정류장 통계
      if (url.pathname === "/wxfc") return await wxApi(req, env, url);   // v374: 날씨 예보 기록·채점
      if (url.pathname === "/etatrend") return await etaTrendApi(req, env, url);   // v373: 도착 예정시각 변천사
      if (url.pathname === "/turn") return await turnApi(req, env, url);   // v373: 차량 회차 학습
      if (url.pathname === "/flight") return await flApi(req, env, url);   // v372: 항공 운항 기록
      if (url.pathname === "/nowrec") return await nowRecApi(req, env, url);   // v371: 따릉이·인구 기록
      if (url.pathname === "/subrec") return await subRecApi(req, env, url);
      if (url.pathname === "/subkr") return await subKrApi(req, env, url);   // s496
      if (url.pathname === "/subpax") return await subPaxApi(req, env, url);   // s496
      if (url.pathname === "/subeta") return await subEtaApi(req, env, url);   // s508: 경의중앙선 도착 예상(대피 포함)
      if (url.pathname === "/subst") return await subStApi(req, env, url);   // v385: 전철 정시성 기록·분석   // v370: 전철 열차 위치 기록
      if (url.pathname === "/xbus") return await xbApi(req, env, url);
      if (url.pathname === "/xtterm") return await xtTermApi(req, env, url);   // v380: 터미널 출발 시간표   // v369: 고속·시외 시간표 이력
      if (url.pathname === "/cctv") return await cctvApi(env, url);   // v384: 📹 교통 CCTV
      if (url.pathname === "/sig") return await sigApi(env, url);   // v383: 🚦 횡단보도 신호 실시간
      if (url.pathname === "/xarr") return await xarrApi(env, url);   // v379: 고속버스 도착정보(확인용 원본)
      if (url.pathname === "/posraw") return await posRawApi(req, env, url);   // v367: 서울 응답 원본 확인
      if (url.pathname === "/corr") return await corrApi(req, env, url);   // v366: 경부고속도로 광역버스 미정차 지점 구간 소요
      if (url.pathname === "/cproad") return await cpRoadApi(req, env, url);   // v365: 도로 링크 속도 구간 소요
      if (url.pathname === "/rsdump") return await rsDumpApi(req, env, url);   // v363: 노선망 내보내기
      if (url.pathname === "/rscol") return await rsColApi(req, env, url);   // v362: 전국 경유정류장 수집 진행
      if (url.pathname === "/cpplan") return await cpPlanApi(req, env, url);   // v361: 시간에 따라 변하는 구간 예측
      if (url.pathname === "/cpscore") return await cpScoreApi(req, env, url);   // v361: 자동 채점   // v348: 가상 체크포인트 구간   // v343: 같은 길 노선(M6724 ↔ 1300·1301·1302)
      if (url.pathname === "/busrep") return await busRepApi(req, env, url);
      if (url.pathname.startsWith("/push/")) return await pushApi(req, env, url);
      if (url.pathname === "/tnear") return await tnearApi(req, env, url);
      if (url.pathname === "/rids") return await ridsApi(req, env, url);
      if (url.pathname === "/subprobe") return await subProbeApi(req, env, url);
      if (url.pathname === "/stoplist") return await stopListApi(req, env, url);
      if (url.pathname === "/stoptt") return await stopTTApi(req, env, url);
      if (url.pathname === "/stopseg") return await stopSegApi(req, env, url);
      if (url.pathname === "/stopstat") return await stopStatApi(req, env, url);   // v333: 정류장 통계
      if (url.pathname === "/newapi") return await newApiProbe(req, env, url);   // v472: 새로 신청한 API 점검
      if (url.pathname === "/reccheck") return await recCheckApi(req, env, url);   // v476
      if (url.pathname === "/trnstn") return await trnStnApi(req, env, url);   // v475: 기차역별 도착·출발 기록
      if (url.pathname === "/trnlate") return await trnLateApi(req, env, url);   // v474
      if (url.pathname === "/shipday") return await shipDayApi(req, env, url);   // v474
      if (url.pathname === "/trnstat") return await trnStatApi(req, env, url);   // v473: 전국 기차 통계
      if (url.pathname === "/newapi2") return await newApi2(req, env, url);   // v473
      if (url.pathname === "/rsprobe") return await rsProbeApi(req, env, url);   // v334: 경유정류장 점검
      if (url.pathname === "/shovl") return await shOvlApi(req, env, url);   // v339: 경복궁 셔틀과 겹치는 기록 노선   // v331: 거점 정류장 사이 차량번호 매칭 구간
      if (url.pathname === "/stoproutes") return await stopRoutesApi(req, env, url);   // v284
      if (url.pathname === "/stopwait") return await stopWaitApi(req, env, url, ctx);   // v282
      if (url.pathname === "/recday") return await recDayApi(req, env, url);   // s494
      if (url.pathname === "/arcstat") return await arcStatApi(env);   // s494
      if (url.pathname === "/rectt") return await recTtApi(req, env, url);   // v461
      if (url.pathname === "/recstops") return await recStopsApi(req, env, url);   // v281
      if (url.pathname === "/tgprobe" && url.searchParams.get("report")) return await tgpReport(env, url);   // v389: 전국 기록 노선 자동 점검 보고서
      if (url.pathname === "/tgrec") return await tgRecApi(env, url);   // v450
      if (url.pathname === "/recaudit") return await recAuditApi(req, env, url);   // s491
      if (url.pathname === "/tgplan") return await tgPlanApi(env, url);   // v401: TAGO 기록 노선 배차·길이·정류장·호출 계획
      if (url.pathname === "/tauto") return await tautoApi(env, url);   // v399: 지방 시군 자동 선정 현황
      if (url.pathname === "/tgprobe") return await tgProbeApi(req, env, url);   // v327: TAGO 노선 점검(읽기 전용)
      if (url.pathname === "/expseg") return await expSegApi(req, env, url, ctx);   // s479
      if (url.pathname === "/corseg") return await corSegApi(req, env, url);   // v272
      if (url.pathname === "/recroutes") return J({ ok: true, routes: recRoutes(env) }, 200, "public, max-age=600");   // v239
      if (url.pathname === "/rtseg") return await rtSegApi(req, env, url);   // v239
      if (url.pathname === "/etalog") {   // v213: 공식 도착정보 기록(하루·노선) — GitHub 백업용
        const dd = await db(env), day = String(url.searchParams.get("day") || ""), rt = String(url.searchParams.get("route") || "");
        if (!dd || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !recRoutes(env).some((r) => r.name === rt)) return J({ ok: false, error: "params" }, 400);   // v239: 서울만 → 기록하는 모든 노선
        const { results } = await dd.prepare(`SELECT t, v FROM glog WHERE day=?1 AND route=?2 ORDER BY t`).bind(day, rt + "#eta").all();
        return new Response(`{"ok":true,"day":${JSON.stringify(day)},"route":${JSON.stringify(rt)},"eta":[${(results || []).map((r) => "[" + r.t + "," + r.v + "]").join(",")}]}`, { headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" } });
      }
      if (url.pathname === "/kst") return await kstApi(req, env, url);
      if (url.pathname === "/kinfo") return await kinfoApi(req, env, url);
      if (url.pathname === "/kfac") return await kfacApi(req, env, url);
      if (url.pathname === "/stop") return await busStopApi(req, env, url);
      if (url.pathname === "/line") return await busLineApi(req, env, url);
      return new Response(JSON.stringify({ hello: "두루맵 버스·제보·계정·철도 서버 v518", paths: ["/arr", "/stations", "/history?day=YYYY-MM-DD", "/history?day=&route=고양1000", "/gerr", "/days", "/test?key=(관리자)", "/trigger-menu?key=(관리자)", "/admin/recent|hide|unhide|count?key=(관리자)", "/menu-review?key=", "/menu-soldout", "/shuttle-checkin?route=", "/spot-report?site=sinchon&id=", "/cart?sem=2027-1", "/auth/config", "/auth/google", "/me", "/me/sync", "/live?site=sinchon", "/live/top", "/now", "/stop?ars=13821", "/line?rid=…", "/gnear?lat=&lon=", "/tnear?lat=&lon=", "/addr?q=","/rgeo?lat=&lon=","/corrprobe","/corrprobe?roads=봉담과천로","/corrauto?roads=신촌로,성산로", "/rtpick?nos=143:38955,160:34261", "/cov", "/odsid?n=", "/tsub?st=&ln=&rg=&week=", "/etalog?day=&route=", "/road?t=375_1269", "/event", "/busrep?no=", "/push/key", "/tnear?lat=&lon=", "/stoplist", "/cpseg?c=songdo", "/cpplan?c=songdo&dir=to&at=17:30", "/cpscore?c=m6724&route=인천M6724", "/rscol", "/cproad?c=songdo", "/corr?c=gyeongbu", "/posraw?route=6011", "/xbus", "/xbus?pair=exp:서울경부>부산", "/xtterm?n=동서울", "/xarr?op=GetExpBusTmnList&tmnNm=서울", "/xarr?svc=tsig&itstId=2459", "/sig?q=3665.11130,2459.11130", "/cctv?b=126.90,37.52,126.99,37.58", "/yro", "/qe?stn=서울역", "/odg?a=37.5658,126.9386&b=37.5551,126.9368", "/odq?a=37.5658,126.9386&b=37.5551,126.9368&d=wd", "/odx?a=37.5658,126.9386&b=36.3505,127.4378", "/xbarr?ai=NAEK010&bi=NAEK700", "/xbstat?ai=NAEK010&bi=NAEK700", "/subst?line=경의중앙선&stn=서강대", "/quota", "/opp", "/stoptt?ars=13149&no=7734", "/subrec", "/subrec?line=경의중앙선", "/nowrec", "/flight", "/flight?raw=1", "/flight?flt=KE123", "/etatrend?route=6011&ord=10", "/turn?route=6011", "/wxfc?pt=신촌", "/wxfc?pt=신촌&score=14"] }), { headers: CORS });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: CORS });
    }
}
