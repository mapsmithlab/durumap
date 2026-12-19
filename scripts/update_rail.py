"""(v428용) v85: 전국 철도(지하철·전철·경전철·기차) 역과 노선을 OSM에서 받아 rail.json을 만듭니다.

- 노선: OSM의 노선 관계(type=route, route=subway/light_rail/train/monorail/tram)
- 역: railway=station/halt 노드 + 노선 관계의 정차 지점(stop)
- 같은 이름의 역이 400m 안에 여러 개면(환승역) 하나로 묶어요. 예) 홍대입구 = 2호선 + 경의중앙선 + 공항철도
- 선형은 '역과 역 사이 구간' 단위로 한 번만 저장해요(여러 노선이 같은 선로를 지나도 중복 없음). 그래서 파일이 작아요.
- 수도권 전철은 서울시 실시간 API의 노선 번호(sid, 예: 1002 = 2호선)를 붙여 둬요. 실시간 도착·열차 따라가기에 써요.
- 받기 실패나 결과가 이상하게 작으면 기존 rail.json을 그대로 둡니다.
- 사용법: python scripts/update_rail.py --out rail.json   (테스트: --src 저장해 둔 overpass.json)
"""
import argparse, json, math, os, re, sys, time, urllib.parse, urllib.request

SERVERS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
UA = "durumap-rail-bot/1.0 (+https://github.com/mapsmithlab/durumap; weekly)"
# v86: 한 번에 받으면 서버가 거절(502/504)해서, ① 노선 목록(선형 없이) ② 선로 선형 ③ 정차 지점을 작게 나눠 받아요.
Q_RELS = """[out:json][timeout:180];
area["ISO3166-1"="KR"][admin_level=2]->.kr;
rel[type=route][route~"^(subway|light_rail|train|monorail|tram)$"](area.kr)->.r;
.r out body;
rel(br.r)[type=route_master];
out tags;"""
Q_STATIONS = """[out:json][timeout:180];
area["ISO3166-1"="KR"][admin_level=2]->.kr;
(
  nwr[railway~"^(station|halt)$"](area.kr);
  nwr[public_transport=station][train=yes](area.kr);
);
out center tags;"""   # v389: 역을 점(node)이 아니라 면(건물·구역)으로 그린 곳(예: 큰 KTX 역)도 역으로 잡아요
WAY_BATCH, NODE_BATCH = 1500, 3000

# 서울시 실시간 지하철 API 노선 번호. 위에서부터 먼저 맞는 것.
SID = [
    ("1077", r"신분당"), ("1075", r"수인|분당선"), ("1092", r"우이신설"), ("1093", r"서해선"), ("1081", r"경강선"),
    ("1032", r"GTX"), ("1065", r"공항철도|AREX"), ("1063", r"경의|중앙선"), ("1067", r"경춘"), ("1094", r"신림선"),
]
LOCAL = r"인천|부산|대구|대전|광주|김포|의정부|용인|에버라인|김해|동해선|우이|신림"
SID_COLOR = {"1001": "#0052a4", "1002": "#00a84d", "1003": "#ef7c1c", "1004": "#00a5de", "1005": "#996cac", "1006": "#cd7c2f",
             "1007": "#747f00", "1008": "#e6186c", "1009": "#bdb092", "1063": "#77c4a3", "1065": "#0090d2", "1067": "#0c8e72",
             "1075": "#fabe00", "1077": "#d4003b", "1092": "#b0ce18", "1093": "#8fc31f", "1081": "#003da5", "1032": "#9a6292", "1094": "#6789ca"}


# v185: 🚧 공사 중 선로·역 — 노선(relation)이 아직 없어도 OSM에 railway=construction으로 그려진 선로는 가져와서
# 두루맵 "🚧 미개통 노선" 버튼으로 점선 표시해요(길찾기에는 안 써요). 실패해도 나머지는 그대로 진행
Q_CONS = """[out:json][timeout:180];
area["ISO3166-1"="KR"][admin_level=2]->.kr;
(
  way[railway=construction][construction~"^(rail|subway|light_rail|monorail|narrow_gauge|tram)$"](area.kr);
  way[railway=construction][!construction](area.kr);
  way["construction:railway"~"^(rail|subway|light_rail|monorail|narrow_gauge|tram)$"](area.kr);
  way[railway=tram](area.kr);
);
out geom;
(
  node[railway=construction][construction~"^(station|halt)$"](area.kr);
  node["construction:railway"~"^(station|halt)$"](area.kr);
  node[railway~"^(station|halt)$"][construction](area.kr);
);
out;"""

# v208: 🚍 전국 버스터미널(OSM amenity=bus_station, 이름 있는 것) — 길찾기 검색에 터미널도 뜨게
Q_TERM = """[out:json][timeout:180];
area["ISO3166-1"="KR"][admin_level=2]->.kr;
nwr[amenity=bus_station][name](area.kr);
out center tags;"""


def build_terms(els):
    out, seen = [], set()
    for e in els:
        t = e.get("tags", {})
        n = (t.get("name") or "").strip()
        la = e.get("lat") or (e.get("center") or {}).get("lat")
        lo = e.get("lon") or (e.get("center") or {}).get("lon")
        if not n or la is None or lo is None:
            continue
        if re.search(r"차고지|공영차고|회차지|기점$|종점$", n) and not re.search(r"터미널", n):
            continue
        k = (n, round(la, 3), round(lo, 3))
        if k in seen:
            continue
        seen.add(k)
        kind = "고속" if re.search(r"고속", n) else "시외" if re.search(r"시외|공용|종합", n) else ""
        out.append([n, round(la, 5), round(lo, 5), kind])
    return out

# v210: 📍 전국 장소(검색용, places.json — 처음 교외 검색할 때만 받아요). 종류별로 따로 받아서 하나가 실패해도 나머지는 저장, 실패한 종류는 예전 값 유지
#  a4/a6/a7/a8 = 시도·시군구·구·읍면동, u = 대학교, ap = 공항, fe = 여객선터미널, rs = 휴게소, h = 병원, gv = 시청·구청·군청·도청
KR = 'area["ISO3166-1"="KR"][admin_level=2]->.kr;'
PQ = {
    "adm": KR + 'rel[boundary=administrative][admin_level~"^(4|6|7|8)$"][name](area.kr);out center tags;',
    "uni": KR + 'nwr[amenity~"^(university|college)$"][name](area.kr);out center tags;',
    "trn": KR + '(nwr[aeroway=aerodrome][iata][name](area.kr);nwr[amenity=ferry_terminal][name](area.kr);nwr[highway=services][name](area.kr););out center tags;',
    "hos": KR + 'nwr[amenity=hospital][name](area.kr);out center tags;',
    "gov": KR + 'nwr[amenity=townhall][name](area.kr);out center tags;',
    # v364: 공공시설(경찰서·소방서·우체국·도서관·보건소), 대형마트·백화점, 경기장·공연장, 지명(동네·상권·섬·산·해수욕장)
    "pub": KR + '(nwr[amenity~"^(police|fire_station|post_office|library)$"][name](area.kr);nwr[amenity~"^(clinic|hospital|doctors)$"][name~"보건소$"](area.kr););out center tags;',
    "mkt": KR + '(nwr[shop~"^(department_store|mall)$"][name](area.kr);nwr[shop=supermarket][name~"이마트|홈플러스|롯데마트|코스트코|트레이더스|하나로마트"](area.kr););out center tags;',
    "stad": KR + '(nwr[leisure=stadium][name](area.kr);nwr[amenity~"^(arts_centre|theatre|concert_hall)$"][name](area.kr););out center tags;',
    "loc": KR + '(node[place~"^(suburb|quarter|neighbourhood|locality|island|islet)$"][name](area.kr);way[place~"^(island|islet)$"][name](area.kr);rel[place~"^(island|islet)$"][name](area.kr);node[natural=peak][name](area.kr);nwr[natural=beach][name](area.kr););out center tags;',
}
# v364: 덩치 큰 것(아파트 단지·학교)은 places_x.json 따로 — 검색할 때만 받아요
PQX = {
    "apt": KR + 'way[landuse=residential][name](area.kr);rel[landuse=residential][name](area.kr);out center tags;',
    "sch": KR + 'nwr[amenity=school][name](area.kr);out center tags;',
}


def _pt(e):
    la = e.get("lat") or (e.get("center") or {}).get("lat")
    lo = e.get("lon") or (e.get("center") or {}).get("lon")
    return la, lo


def build_places(kind, els):
    out = []
    for e in els:
        t = e.get("tags", {})
        n = (t.get("name") or "").strip()
        la, lo = _pt(e)
        if not n or la is None or lo is None:
            continue
        k = None
        if kind == "adm":
            k = "a" + str(t.get("admin_level", ""))
        elif kind == "uni":
            if re.search(r"캠퍼스|대학|University|College|KAIST|POSTECH|UNIST|DGIST|GIST", n):
                k = "u"
        elif kind == "trn":
            k = "ap" if t.get("aeroway") == "aerodrome" else "fe" if t.get("amenity") == "ferry_terminal" else "rs"
            if k == "rs" and not re.search(r"휴게소", n):
                continue
        elif kind == "hos":
            if re.search(r"요양|한방|한의|치과|동물|정신|재활", n) or not re.search(r"(병원|의료원)$", n):
                continue
            k = "h"
        elif kind == "gov":
            if re.search(r"(시청|구청|군청|도청)(\s*별관|\s*제\d청사)?$", n):
                k = "gv"
            elif re.search(r"(행정복지센터|주민센터|읍사무소|면사무소|동사무소)$", n):
                k = "cv"
            else:
                continue
        elif kind == "pub":
            a = t.get("amenity", "")
            if a == "police" and re.search(r"경찰서$", n):
                k = "pl"
            elif a == "fire_station" and re.search(r"소방서$", n):
                k = "fs"
            elif a == "post_office" and re.search(r"우체국$", n) and not re.search(r"취급", n):
                k = "po"
            elif a == "library" and re.search(r"도서관$", n) and not re.search(r"작은|새마을|학교", n):
                k = "lb"
            elif re.search(r"보건소$", n):
                k = "hc"
            else:
                continue
        elif kind == "mkt":
            k = "mk"
        elif kind == "stad":
            if t.get("leisure") == "stadium":
                if not re.search(r"경기장|구장|스타디움|체육관|파크|돔|Stadium|Park|Dome", n):
                    continue
                k = "st"
            else:
                if not re.search(r"아트센터|예술의전당|문화예술회관|아트홀|극장|공연장|콘서트홀|세종문화회관|예술회관", n):
                    continue
                k = "ac"
        elif kind == "loc":
            pl = t.get("place", "")
            if pl in ("island", "islet"):
                k = "is"
            elif pl:
                if re.search(r"^\d|아파트|단지|\d+동$", n):
                    continue
                k = "pc"
            elif t.get("natural") == "peak":
                try:
                    ele = float(re.sub(r"[^0-9.]", "", t.get("ele", "")) or 0)
                except ValueError:
                    ele = 0
                if ele < 300 and not t.get("wikidata"):
                    continue
                k = "pk"
            elif t.get("natural") == "beach":
                if not re.search(r"해수욕장|해변|해안", n):
                    continue
                k = "bc"
        elif kind == "apt":
            if re.search(r"^\d+동$|^제?\d+단지$|^[A-Z]?\d+$", n) or len(n) < 2:
                continue
            k = "apt"
        elif kind == "sch":
            if not re.search(r"(초등학교|중학교|고등학교|학교)$", n) or re.search(r"대학교$|대학$", n):
                continue
            k = "sc"
        if k:
            out.append([n, round(la, 5), round(lo, 5), k])
    return out


def fetch_places():
    got = {}
    for kind, q in list(PQ.items()) + list(PQX.items()):
        try:
            time.sleep(5)
            got[kind] = build_places(kind, overpass("[out:json][timeout:180];" + q, f"⑦ 장소 {kind}"))
            print(f"장소 {kind} {len(got[kind])}곳", flush=True)
        except Exception as e:
            print(f"⑦ 장소 {kind}은 건너뛰어요(예전 값 유지) — {e}", file=sys.stderr, flush=True)
    return got


def write_places(path, got):
    KMAP = {"adm": ("a4", "a6", "a7", "a8"), "uni": ("u",), "trn": ("ap", "fe", "rs"), "hos": ("h",), "gov": ("gv", "cv"),
            "pub": ("pl", "fs", "po", "lb", "hc"), "mkt": ("mk",), "stad": ("st", "ac"), "loc": ("pc", "is", "pk", "bc")}
    old = []
    try:
        old = json.load(open(path, encoding="utf-8")).get("P", [])
    except Exception:
        pass
    P = []
    for kind, ks in KMAP.items():
        P += got[kind] if kind in got else [x for x in old if x[3] in ks]
    if not P:
        return
    # 읍면동·구 이름 옆에 가장 가까운 시군구를 붙여요(전국에 같은 이름 동이 많아서: 중앙동 · 부산 중구)
    up = [x for x in P if x[3] in ("a6", "a7")]
    for x in P:
        if x[3] in ("a8", "a7", "cv", "pc", "po", "lb", "pl", "fs", "hc") and up and len(x) < 5:
            best = min((u for u in up if u is not x), key=lambda u: (u[1] - x[1]) ** 2 + ((u[2] - x[2]) * 0.8) ** 2, default=None)
            if best:
                x.append(best[0])
    seen, Q = set(), []
    for x in P:
        key = (x[0], round(x[1], 2), round(x[2], 2))
        if key in seen:
            continue
        seen.add(key)
        Q.append(x)
    s = json.dumps({"v": 1, "t": time.strftime("%Y-%m-%d"), "P": Q}, ensure_ascii=False, separators=(",", ":"))
    open(path, "w", encoding="utf-8").write(s)
    print(f"{path} 저장 · {len(Q)}곳 · {len(s)//1024} KB", flush=True)
    write_places_x(os.path.join(os.path.dirname(os.path.abspath(path)), "places_x.json"), got, up)


def write_places_x(path, got, up):
    """v364: 아파트 단지(apt)·학교(sc) — 덩치가 커서 따로. 실패한 종류는 예전 값 유지"""
    KX = {"apt": ("apt",), "sch": ("sc",)}
    old = []
    try:
        old = json.load(open(path, encoding="utf-8")).get("P", [])
    except Exception:
        pass
    P = []
    for kind, ks in KX.items():
        P += got[kind] if kind in got else [x for x in old if x[3] in ks]
    if not P:
        return
    # 가까운 시군구를 붙여요 (같은 이름 단지·학교가 전국에 많아서) — 격자로 빠르게
    grid = {}
    for u in up:
        grid.setdefault((round(u[1] * 4), round(u[2] * 4)), []).append(u)
    for x in P:
        if len(x) >= 5:
            continue
        gx, gy = round(x[1] * 4), round(x[2] * 4)
        cand = [u for dx in (-1, 0, 1) for dy in (-1, 0, 1) for u in grid.get((gx + dx, gy + dy), [])]
        if cand:
            best = min(cand, key=lambda u: (u[1] - x[1]) ** 2 + ((u[2] - x[2]) * 0.8) ** 2)
            x.append(best[0])
    seen, Q = set(), []
    for x in P:
        key = (x[0], round(x[1], 3), round(x[2], 3))
        if key in seen:
            continue
        seen.add(key)
        Q.append(x)
    s = json.dumps({"v": 1, "t": time.strftime("%Y-%m-%d"), "P": Q}, ensure_ascii=False, separators=(",", ":"))
    open(path, "w", encoding="utf-8").write(s)
    print(f"{path} 저장 · {len(Q)}곳 · {len(s)//1024} KB", flush=True)


def overpass(q, what):
    body = urllib.parse.urlencode({"data": q}).encode()
    last = None
    for i in range(8):
        url = SERVERS[i % len(SERVERS)]
        try:
            req = urllib.request.Request(url, data=body, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=200) as r:
                raw = r.read()
            d = json.loads(raw)
            if d.get("remark") and "error" in d["remark"].lower():
                raise RuntimeError("remark: " + d["remark"][:200])
            print(f"  {what}: {url.split('/')[2]} 성공 · {len(raw)//1024} KB · {len(d.get('elements', []))}개", flush=True)
            return d.get("elements", [])
        except Exception as e:  # noqa: BLE001
            last = e
            print(f"  {what}: {url.split('/')[2]} 실패 — {e}", file=sys.stderr, flush=True)
            time.sleep(20 if i < 4 else 60)
    raise RuntimeError(f"{what} 받기 실패: {last}")


def fetch():
    els = overpass(Q_RELS, "① 노선 목록")
    rels = [e for e in els if e["type"] == "relation" and e.get("tags", {}).get("type") == "route"]
    if len(rels) < 30:
        raise RuntimeError(f"노선이 너무 적어요({len(rels)}개)")
    time.sleep(5)
    for e in overpass(Q_STATIONS, "② 역"):
        if e["type"] != "node" and "center" in e:   # v389: 면으로 그린 역은 가운데 점을 역 위치로
            e = {"type": "node", "id": -e["id"] if e["type"] == "way" else -10**12 - e["id"], "lat": e["center"]["lat"], "lon": e["center"]["lon"], "tags": dict(e.get("tags", {}), railway=e.get("tags", {}).get("railway") or "station")}
        els.append(e)
    way_ids = sorted({m["ref"] for r in rels for m in r.get("members", []) if m["type"] == "way" and m.get("role", "") in ("", "forward", "backward", "route", "main")})
    node_ids = sorted({m["ref"] for r in rels for m in r.get("members", []) if m["type"] == "node"})
    print(f"선로 {len(way_ids)}개 · 정차 지점 {len(node_ids)}개를 나눠서 받아요", flush=True)
    geo, nodes = {}, {}
    for k in range(0, len(way_ids), WAY_BATCH):
        time.sleep(3)
        ids = ",".join(map(str, way_ids[k:k + WAY_BATCH]))
        for w in overpass(f"[out:json][timeout:180];way(id:{ids});out geom;", f"③ 선로 {k//WAY_BATCH+1}/{(len(way_ids)-1)//WAY_BATCH+1}"):
            if w["type"] == "way":
                geo[w["id"]] = w.get("geometry", [])
    for k in range(0, len(node_ids), NODE_BATCH):
        time.sleep(3)
        ids = ",".join(map(str, node_ids[k:k + NODE_BATCH]))
        for n in overpass(f"[out:json][timeout:180];node(id:{ids});out;", f"④ 정차 지점 {k//NODE_BATCH+1}/{(len(node_ids)-1)//NODE_BATCH+1}"):
            if n["type"] == "node":
                nodes[n["id"]] = n
    # 한 번에 받았을 때(out geom)와 같은 모양으로 맞춰요
    for r in rels:
        for m in r.get("members", []):
            if m["type"] == "way" and m["ref"] in geo:
                m["geometry"] = geo[m["ref"]]
            elif m["type"] == "node" and m["ref"] in nodes:
                m["lat"], m["lon"] = nodes[m["ref"]]["lat"], nodes[m["ref"]]["lon"]
    els += [{"type": "node", "id": n["id"], "tags": n.get("tags", {})} for n in nodes.values()]
    cons = None
    try:
        time.sleep(5)
        cons = build_cons(overpass(Q_CONS, "⑤ 공사 중 선로·역"))
        print(f"공사 중 선로 {len(cons['w'])}개 · 역 {len(cons['s'])}개", flush=True)
    except Exception as e:
        print(f"⑤ 공사 중 선로는 건너뛰어요 — {e}", file=sys.stderr, flush=True)
    terms = None
    try:
        time.sleep(5)
        terms = build_terms(overpass(Q_TERM, "⑥ 버스터미널"))
        print(f"버스터미널 {len(terms)}곳", flush=True)
    except Exception as e:
        print(f"⑥ 버스터미널은 건너뛰어요 — {e}", file=sys.stderr, flush=True)
    return {"elements": els, "cons": cons, "terms": terms}


def build_cons(els):
    """공사 중 선로(way)를 이름별로 모아 단순화하고, 공사 중 역(node)의 이름·위치를 모아요"""
    W, S = [], []
    for e in els:
        t = e.get("tags", {})
        nm = t.get("name:ko") or t.get("name") or t.get("construction:name") or t.get("ref") or ""
        if e["type"] == "way" and t.get("railway") == "tram":
            # v389: 노면전차(트램) 선로는 개통·미개통 상관없이 함께 가져와요(노선 관계가 없어도 지도에 보이게). 이름 없는 위례 구간은 위례선으로
            g0 = (e.get("geometry") or [{}])[0] or {}
            if not nm:
                nm = "위례선" if 37.44 < g0.get("lat", 0) < 37.50 and 127.10 < g0.get("lon", 0) < 127.17 else "트램"
            t = dict(t, construction="tram")
        if e["type"] == "way" and t.get("railway") in ("rail", "subway", "light_rail", "monorail", "narrow_gauge") and "construction:railway" in t:
            continue   # v391: 이미 운행 중인 선로에 옛 공사 태그(construction:railway)만 남은 것은 빼요
        od = re.match(r"(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?", t.get("opening_date", "") or "")
        if od:
            import datetime as _dt
            try:
                odd = _dt.date(int(od.group(1)), int(od.group(2) or 12), int(od.group(3) or 28))
            except ValueError:
                odd = None
            if odd and odd + _dt.timedelta(days=183) <= _dt.date.today():
                continue   # v391: 개통일(opening_date)이 이미 지난 건 공사 중이 아니에요 · v428: 단, 지난 지 반년이 안 됐으면 개통이 미뤄졌을 수 있어 남겨요(GTX-A 서울역~수서처럼)
        if e["type"] == "way":
            g = [(p["lat"], p["lon"]) for p in e.get("geometry", []) if p]
            if len(g) < 2 or plen(g) < 150:   # 승강장 조각 같은 아주 짧은 건 빼요
                continue
            W.append({"n": nm, "c": t.get("construction") or t.get("construction:railway", ""), "col": t.get("colour", ""), "g": [[round(x, 5), round(y, 5)] for x, y in dp(g, 0.00015)]})
        elif e["type"] == "node" and "lat" in e:
            n2 = t.get("name:ko") or t.get("name") or ""
            if n2:
                S.append([norm(n2), round(e["lat"], 5), round(e["lon"], 5)])
    return {"w": W, "s": S}


def norm(n):
    n = re.sub(r"\s*\((?:[^)]*?(?:호선|선|방면|승강장|역|Line|line)[^)]*)\)\s*$", "", n or "")
    n = re.sub(r"\s*\d+\s*(?:번\s*)?(?:승강장|플랫폼)$", "", n)
    n = n.strip()
    if len(n) > 2 and n.endswith("역"):
        n = n[:-1]
    return n


def dist(a, b):
    return math.hypot((a[0] - b[0]) * 111000, (a[1] - b[1]) * 88000)


def plen(pts):
    return sum(dist(pts[i - 1], pts[i]) for i in range(1, len(pts)))


def dp(pts, eps):
    if len(pts) < 3:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    st = [(0, len(pts) - 1)]
    while st:
        i, j = st.pop()
        a, b = pts[i], pts[j]
        dx, dy = b[1] - a[1], b[0] - a[0]
        L = math.hypot(dx, dy) or 1e-12
        bi, bd = -1, 0
        for k in range(i + 1, j):
            p = pts[k]
            d = abs(dy * (p[1] - a[1]) - dx * (p[0] - a[0])) / L
            if d > bd:
                bi, bd = k, d
        if bd > eps:
            keep[bi] = True
            st += [(i, bi), (bi, j)]
    return [p for p, k in zip(pts, keep) if k]


def chain(ways):
    """노선 관계의 선로(way)들을 이어 붙여 하나 이상의 선(조각)으로 만들어요."""
    pieces, cur, nw = [], [], 0
    near = lambda a, b: dist(a, b) < 30
    for g in ways:
        if len(g) < 2:
            continue
        if not cur:
            cur, nw = list(g), 1
            continue
        nw += 1
        if near(cur[-1], g[0]):
            cur += g[1:]
        elif near(cur[-1], g[-1]):
            cur += g[::-1][1:]
        elif nw == 2 and near(cur[0], g[0]):
            cur = cur[::-1] + g[1:]
        elif nw == 2 and near(cur[0], g[-1]):
            cur = cur[::-1] + g[::-1][1:]
        else:
            pieces.append(cur)
            cur, nw = list(g), 1
    if cur:
        pieces.append(cur)
    return pieces


def nearest_idx(piece, p):
    bi, bd = 0, 1e18
    for i, q in enumerate(piece):
        d = (q[0] - p[0]) ** 2 + ((q[1] - p[1]) * 0.79) ** 2
        if d < bd:
            bi, bd = i, d
    return bi, math.sqrt(bd) * 111000


def build(d):
    els = d.get("elements", [])
    rels = [e for e in els if e["type"] == "relation" and e.get("tags", {}).get("type") == "route"]
    masters = [e for e in els if e["type"] == "relation" and e.get("tags", {}).get("type") == "route_master"]
    ntags = {e["id"]: e.get("tags", {}) for e in els if e["type"] == "node"}
    stations = [e for e in els if e["type"] == "node" and (e.get("tags", {}).get("railway") in ("station", "halt") or (e.get("tags", {}).get("public_transport") == "station" and e.get("tags", {}).get("train") == "yes")) and "lat" in e]
    print(f"노선 관계 {len(rels)}, 노선 묶음 {len(masters)}, 역 노드 {len(stations)}", flush=True)
    master_of = {}
    for m in masters:
        for mem in m.get("members", []):
            if mem["type"] == "relation":
                master_of[mem["ref"]] = m

    # --- 역 묶음(같은 이름, 400m 안) ---
    S = []  # [name, lat, lon, set(lines)]
    def find_st(name, p, rad):
        best, bd = None, rad
        for i, s in enumerate(S):
            if s[0] == name:
                dd = dist((s[1], s[2]), p)
                if dd < bd:
                    best, bd = i, dd
        return best
    for e in stations:
        t = e["tags"]
        n = norm(t.get("name:ko") or t.get("name") or "")
        if not n:
            continue
        p = (e["lat"], e["lon"])
        # v395: 지하철·경전철·트램 역이 아닌 「기차역」인지 — 노선 관계가 없어도 지도에 남겨요(포항·경주처럼 노선이 빠진 KTX 역)
        trn = t.get("railway") in ("station", "halt") and t.get("station") not in ("subway", "light_rail", "monorail", "tram") and t.get("subway") != "yes" and t.get("light_rail") != "yes" and t.get("usage") != "industrial" and t.get("railway:traffic_mode") != "freight"
        i = find_st(n, p, 400)
        if i is None:
            S.append([n, p[0], p[1], set(), 1, trn])
        else:  # 평균 위치
            S[i][5] = S[i][5] or trn
            s = S[i]
            s[1] = (s[1] * s[4] + p[0]) / (s[4] + 1)
            s[2] = (s[2] * s[4] + p[1]) / (s[4] + 1)
            s[4] += 1

    LINES, SEG = {}, {}
    deferred = []
    DIAG = []   # v389: 어떤 노선이 왜 빠졌는지 로그로 남겨요(전수 점검용)

    def one(r, infer=False):
        t = r.get("tags", {})
        m = master_of.get(r["id"])
        mt = m.get("tags", {}) if m else {}
        nm = mt.get("name:ko") or mt.get("name") or t.get("name:ko") or t.get("name") or t.get("ref") or ""
        nm = re.sub(r"\s*[:(（].*$", "", nm).strip()
        nm = re.sub(r"\s*(상행|하행|내선|외선|방면).*$", "", nm).strip() or nm
        if not nm:
            return
        key = f"m{m['id']}" if m else "n" + re.sub(r"\s+", "", nm)
        route = t.get("route")
        net = (t.get("network") or "") + " " + (mt.get("network") or "")
        full = f"{nm} {t.get('name','')} {t.get('ref','')}"
        sid = None
        if route != "train" or re.search(r"수도권|서울|Seoul", net):
            for s_, rx in SID:
                if re.search(rx, full):
                    sid = s_
                    break
            if not sid and not re.search(LOCAL, full):
                mm = re.search(r"(?<!\d)([1-9])\s*호선", full)
                if mm and (re.search(r"수도권|서울|Seoul", net) or route == "subway"):
                    sid = "100" + mm.group(1)
        kind = "hsr" if re.search(r"KTX|SRT", full) else route
        # v90: 대경선·동해선(부산-울산) 같은 광역전철은 route=train이어도 전철로 묶어요
        if kind == "train" and (re.search(r"대경선|동해선|광역|전철|도시철도|경전철|GTX", full + " " + net) or t.get("service") in ("commuter", "suburban")) \
                and not re.search(r"무궁화|ITX|KTX|새마을|누리로|SRT|관광|화물", full):
            kind = "metro"
        col = mt.get("colour") or t.get("colour") or SID_COLOR.get(sid or "") or {"hsr": "#1d4ed8", "train": "#64748b"}.get(kind, "#475569")
        mems = r.get("members", [])
        ways = [[(g["lat"], g["lon"]) for g in mem.get("geometry", []) if g] for mem in mems
                if mem["type"] == "way" and mem.get("role", "") in ("", "forward", "backward", "route", "main")]
        stops = [mem for mem in mems if mem["type"] == "node" and mem.get("role", "").startswith("stop") and "lat" in mem]
        if len(stops) < 2:
            stops = [mem for mem in mems if mem["type"] == "node" and mem.get("role", "").startswith("platform") and "lat" in mem]
        if len(stops) < 2:
            # v215: 정차역(stop)이 빠진 노선(예: KTX 강릉선)은 버리지 않고, 다른 노선을 다 넣은 뒤 선로 옆(150m) 기차역으로 정차역을 추정해요
            if not infer:
                if ways:
                    deferred.append(r)
                else:
                    DIAG.append(f"빠짐: {nm} ({route}) · 정차역도 선로도 없음")
                return
        seq = [] if len(stops) >= 2 else infer_seq(ways)
        for mem in (stops if len(stops) >= 2 else []):
            tg = ntags.get(mem["ref"], {})
            n = norm(tg.get("name:ko") or tg.get("name") or "")
            p = (mem["lat"], mem["lon"])
            i = find_st(n, p, 1500) if n else None
            if i is None:  # 이름이 없거나 역 노드가 없으면 가장 가까운 역 → 없으면 새로 만들어요
                bi, bd = None, (300 if n else 800)   # v389: 이름 없는 정차 지점은 큰 기차역(승강장이 길어 역 점과 멀어요)을 생각해 800m까지
                for k, s in enumerate(S):
                    dd = dist((s[1], s[2]), p)
                    if dd < bd:
                        bi, bd = k, dd
                i = bi
                if i is None:
                    if not n:
                        continue
                    S.append([n, p[0], p[1], set(), 1])
                    i = len(S) - 1
            if seq and seq[-1] == i:
                continue
            seq.append(i)
        # v389: 정차역을 거의 못 맞춘 노선(이름 없는 정차 지점 등)은 버리지 말고 선로 옆 역으로 추정해요
        if not infer and len(stops) >= 2 and ways and (len(seq) < 2 or len(seq) < len(stops) * 0.4):
            deferred.append(r)
            DIAG.append(f"추정으로 넘김: {nm} · 정차 {len(stops)} 중 {len(seq)}개만 맞춤")
            return
        if infer and len(stops) >= 2:
            seq2 = infer_seq(ways, set(seq))
            if len(seq2) > len(seq):
                seq = seq2
        if len(seq) < 2:
            DIAG.append(f"빠짐: {nm} ({route}) · 정차 {len(stops)} · 선로 {len(ways)} · 맞춘 역 {len(seq)}")
            return
        L = LINES.setdefault(key, {"n": nm, "c": col, "k": kind, "q": []})
        if sid:
            L["sid"] = sid
        if seq not in L["q"] and seq[::-1] not in L["q"]:
            L["q"].append(seq)
        pieces = chain(ways)
        for a, b in zip(seq, seq[1:]):
            k = f"{min(a,b)}-{max(a,b)}"
            if k in SEG:
                continue
            pa, pb = (S[a][1], S[a][2]), (S[b][1], S[b][2])
            geo = None
            for pc in pieces:
                ia, da = nearest_idx(pc, pa)
                ib, db = nearest_idx(pc, pb)
                if da < 600 and db < 600 and ia != ib:
                    g = pc[ia:ib + 1] if ia < ib else pc[ib:ia + 1][::-1]
                    # v136: 순환선(처음=끝)은 반대 방향으로 도는 쪽이 더 짧을 수 있어요(2호선 충정로–시청)
                    if len(pc) > 3 and dist(pc[0], pc[-1]) < 50:
                        alt = (pc[ia:] + pc[1:ib + 1]) if ia > ib else (pc[ia::-1] + pc[-2:ib - 1 if ib > 0 else None:-1])
                        if alt and plen(alt) < plen(g):
                            g = alt
                    cand = [pa] + g + [pb]
                    # 직선거리보다 터무니없이 길면 잘못 자른 것 → 다른 조각을 찾아보고, 없으면 직선
                    if plen(cand) > dist(pa, pb) * 2.5 + 500:
                        continue
                    geo = cand
                    break
            if geo is None:
                geo = [pa, pb]
            if a > b:
                geo = geo[::-1]
            SEG[k] = [[round(x, 5), round(y, 5)] for x, y in dp(geo, 0.00012)]
        for i in seq:
            S[i][3].add(key)

    def infer_seq(ways, must=()):
        pieces = chain(ways)
        trainish = {k for k, v in LINES.items() if v["k"] in ("train", "hsr")}
        hits = []
        for pi, pc in enumerate(pieces):
            if len(pc) < 2:
                continue
            la0, la1 = min(q[0] for q in pc) - 0.01, max(q[0] for q in pc) + 0.01
            lo0, lo1 = min(q[1] for q in pc) - 0.01, max(q[1] for q in pc) + 0.01
            for e in stations:
                if not (la0 <= e["lat"] <= la1 and lo0 <= e["lon"] <= lo1):
                    continue
                n = norm(e["tags"].get("name:ko") or e["tags"].get("name") or "")
                if not n or e["tags"].get("station") in ("subway", "light_rail", "monorail"):
                    continue
                si = find_st(n, (e["lat"], e["lon"]), 400)
                if si is None:
                    continue
                if si not in must and S[si][3] and not (S[si][3] & trainish):   # 전철 전용 역(회기 등)은 빼요(정차역 목록에서 맞춘 역은 그대로)
                    continue
                ix, dd = nearest_idx(pc, (e["lat"], e["lon"]))
                if dd < 250:   # v389: 큰 역은 역 점이 선로에서 조금 떨어져 있어요
                    hits.append((pi, ix, si))
        hits.sort()
        seq = []
        for _, _, si in hits:
            if si not in seq:
                seq.append(si)
        return seq

    for r in rels:
        one(r)
    for r in deferred:
        one(r, True)
    if deferred:
        print(f"정차역 없는 노선 {len(deferred)}개는 선로 옆 역으로 추정", flush=True)
    for x in DIAG:
        print("  · " + x, flush=True)
    print(f"노선 관계 {len(rels)}개 → 지도 노선 {len(LINES)}개 (빠진 것 {sum(1 for x in DIAG if x.startswith('빠짐'))}개)", flush=True)

    # 노선이 지나지 않는 역은 빼고, 번호를 다시 매겨요
    used = [i for i, s in enumerate(S) if s[3] or (len(s) > 5 and s[5])]
    # v397: 전국 운행 중인 기차역 전수 점검(2026.12 노선도 기준, 광역·도시철도 전용역 제외) — OSM에서 역을 못 찾으면 노선별로 로그에 남겨요
    TRAIN_LIST = {
        "경부선": "서울 용산 영등포 안양 수원 오산 서정리 평택 성환 천안 전의 조치원 부강 신탄진 대전 옥천 이원 지탄 심천 각계 영동 황간 추풍령 김천 구미 약목 왜관 신동 대구 동대구 경산 남성현 청도 상동 밀양 삼랑진 원동 물금 화명 구포 사상 부산",
        "고속선": "행신 광명 천안아산 오송 김천구미 서대구 경주 울산 수서 동탄 평택지제 공주",
        "호남선": "서대전 계룡 연산 논산 강경 함열 익산 김제 신태인 정읍 백양사 장성 광주송정 나주 다시 함평 무안 몽탄 일로 임성리 목포 극락강 광주",
        "목포보성선": "영암 해남 강진 장동 전남장흥 신보성 보성",
        "경전선": "서광주 효천 화순 능주 이양 명봉 득량 예당 조성 벌교 순천 광양 진상 하동 횡천 북천 완사 진주 반성 군북 함안 중리 마산 창원 창원중앙 진례 진영 한림정",
        "전라선": "삼례 전주 임실 오수 남원 곡성 구례구 여천 여수엑스포",
        "장항선": "아산 온양온천 신창 도고온천 신례원 예산 삽교 홍성 광천 청소 대천 웅천 판교 서천 장항 군산 대야",
        "서해선": "합덕 인주 안중 향남 화성시청 서화성",
        "충북선": "청주 청주공항 오근장 증평 음성 주덕 충주 삼탄 봉양 제천",
        "중부내륙선": "부발 가남 감곡장호원 앙성온천 살미 수안보온천 연풍 문경",
        "중앙선": "청량리 상봉 덕소 양평 용문 지평 석불 일신 매곡 양동 삼산 서원주 원주 단양 풍기 영주 안동 의성 군위 영천 아화 서경주",
        "동해선": "북울산 태화강 남창 기장 신해운대 센텀 부전 포항 안강 영덕 강구 장사 월포 영해 고래불 후포 평해 기성 매화 울진 죽변 흥부 옥원 임원 근덕 삼척 삼척해변 추암 동해 묵호 정동진 강릉",
        "영동선": "봉화 춘양 임기 현동 분천 양원 승부 석포 철암 동백산 도계 신기",
        "태백선": "쌍룡 영월 예미 민둥산 사북 고한 태백",
        "정선선": "별어곡 선평 정선 나전 아우라지",
        "경북선": "옥산 청리 상주 함창 점촌 용궁 개포 예천",
        "대구선": "하양",
        "경춘선": "퇴계원 사릉 마석 평내호평 청평 가평 강촌 남춘천 춘천",
        "경강선": "만종 횡성 둔내 평창 진부",
        "교외선": "대곡 원릉 일영 장흥 송추 의정부",
        "공항철도": "인천공항1터미널 인천공항2터미널",
    }
    allnames = {n for v in TRAIN_LIST.values() for n in v.split()}
    have = set()
    for i in used:
        n0 = S[i][0]
        cat = re.sub(r"[()\s]", "", n0)
        have.add(n0); have.add(cat)
        if cat not in allnames:   # 김천(구미)는 김천구미로만 — 김천역과 헷갈리지 않게
            have.add(re.sub(r"\s*\(.*?\)\s*", "", n0))
    tot = sum(len(v.split()) for v in TRAIN_LIST.values())
    miss = {k: [n for n in v.split() if n not in have] for k, v in TRAIN_LIST.items()}
    nm = sum(len(v) for v in miss.values())
    print(f"전국 기차역 {tot - nm}/{tot}곳 지도에 있음" + (" · 못 찾은 역 ↓" if nm else ""), flush=True)
    for k, v in miss.items():
        if v:
            print(f"  · 역 없음 [{k}] {', '.join(v)}", flush=True)
    print(f"노선 없는 기차역 {sum(1 for i in used if not S[i][3])}곳도 점으로 남겨요", flush=True)
    remap = {o: n for n, o in enumerate(used)}
    out = {
        "v": 1,
        "t": time.strftime("%Y-%m-%d"),
        "S": [[S[o][0], round(S[o][1], 5), round(S[o][2], 5), sorted(S[o][3])] for o in used],
        "L": {k: {**v, "q": [[remap[i] for i in q] for q in v["q"]]} for k, v in LINES.items()},
        "G": {f"{min(remap[int(a)], remap[int(b)])}-{max(remap[int(a)], remap[int(b)])}": (g if remap[int(a)] < remap[int(b)] else g[::-1])
              for k, g in SEG.items() for a, b in [k.split("-")]},
    }
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="rail.json")
    ap.add_argument("--src")
    a = ap.parse_args()
    d = json.load(open(a.src, encoding="utf-8")) if a.src else fetch()
    out = build(d)
    # v208: ⑤·⑥이 이번에 실패하면 예전 rail.json에 있던 값을 그대로 이어 써요(지도에서 갑자기 사라지지 않게)
    old = {}
    try:
        old = json.load(open(a.out, encoding="utf-8"))
    except Exception:
        pass
    if d.get("cons"):
        out["C"] = d["cons"]
    elif old.get("C"):
        out["C"] = old["C"]
        print("⑤ 공사 중 선로: 예전 값 사용", flush=True)
    if d.get("terms"):
        out["T"] = d["terms"]
    elif old.get("T"):
        out["T"] = old["T"]
        print("⑥ 버스터미널: 예전 값 사용", flush=True)
    print(f"역 {len(out['S'])}개 · 노선 {len(out['L'])}개 · 구간 {len(out['G'])}개", flush=True)
    if not a.src and (len(out["S"]) < 300 or len(out["L"]) < 20):
        print("결과가 너무 작아요 — 기존 파일을 그대로 둡니다", file=sys.stderr)
        sys.exit(1)
    s = json.dumps(out, ensure_ascii=False, separators=(",", ":"))
    open(a.out, "w", encoding="utf-8").write(s)
    print(f"{a.out} 저장 · {len(s)//1024} KB")
    if not a.src:
        try:
            write_places(os.path.join(os.path.dirname(os.path.abspath(a.out)), "places.json"), fetch_places())
        except Exception as e:
            print(f"⑦ 장소 저장 실패 — {e}", file=sys.stderr)


if __name__ == "__main__":
    main()
