# -*- coding: utf-8 -*-
"""두루맵 v411용 — 국가교통정보센터 표준노드링크(링크 선 모양) → 0.1° 칸별 roads/<위도x10>_<경도x10>.json

- 매월(표준노드링크 새 버전이 올라올 때) GitHub Actions에서 돌려요. 외부 패키지 없이 shp/dbf/prj를 직접 읽어요.
- 링크ID별로 [도로등급, 선 좌표]만 남겨요. 서버 /road?t= 가 주는 실시간 속도(링크ID)와 짝을 지어 지도에 색칠해요.
- 좌표는 진행 방향 오른쪽으로 약 4m 밀어서 상행·하행이 겹치지 않게 그려요.
환경변수: NODELINK_URL(기본 DF_224), BBOX='minlat,minlon,maxlat,maxlon'(기본 수도권), FORCE=1(같은 버전이어도 다시 만듦)
"""
import io, json, math, os, re, struct, sys, time, urllib.request, zipfile

URL = os.environ.get("NODELINK_URL") or "https://its.go.kr/opendata/nodelinkFileSDownload/DF_224/0"
BBOX = [float(x) for x in (os.environ.get("BBOX") or "36.85,126.30,38.30,127.90").split(",")]
OUT = "roads"
SIMP_M = 3.0      # 선 단순화 허용 오차(m)
OFF_M = 4.0       # 오른쪽으로 밀기(m)

# ---------- 투영 (prj의 Transverse Mercator → WGS84) ----------
def prj_params(txt):
    def g(name, d=None):
        m = re.search(r'PARAMETER\["%s",\s*([-\d.eE]+)\]' % name, txt, re.I)
        return float(m.group(1)) if m else d
    m = re.search(r'SPHEROID\["[^"]*",\s*([\d.]+),\s*([\d.]+)', txt)
    a, rf = (float(m.group(1)), float(m.group(2))) if m else (6378137.0, 298.257222101)
    return dict(a=a, f=1 / rf if rf else 0, lat0=g("latitude_of_origin", 38.0), lon0=g("central_meridian", 127.0),
                k0=g("scale_factor", 1.0), fe=g("false_easting", 200000.0), fn=g("false_northing", 600000.0))

def tm_inverse(P):
    a, f = P["a"], P["f"]; e2 = f * (2 - f); ep2 = e2 / (1 - e2); k0 = P["k0"]
    lat0, lon0 = math.radians(P["lat0"]), math.radians(P["lon0"])
    def M(phi):
        return a * ((1 - e2 / 4 - 3 * e2**2 / 64 - 5 * e2**3 / 256) * phi - (3 * e2 / 8 + 3 * e2**2 / 32 + 45 * e2**3 / 1024) * math.sin(2 * phi)
                    + (15 * e2**2 / 256 + 45 * e2**3 / 1024) * math.sin(4 * phi) - (35 * e2**3 / 3072) * math.sin(6 * phi))
    M0 = M(lat0); e1 = (1 - math.sqrt(1 - e2)) / (1 + math.sqrt(1 - e2))
    def inv(x, y):
        m = M0 + (y - P["fn"]) / k0
        mu = m / (a * (1 - e2 / 4 - 3 * e2**2 / 64 - 5 * e2**3 / 256))
        p1 = mu + (3 * e1 / 2 - 27 * e1**3 / 32) * math.sin(2 * mu) + (21 * e1**2 / 16 - 55 * e1**4 / 32) * math.sin(4 * mu) \
            + (151 * e1**3 / 96) * math.sin(6 * mu) + (1097 * e1**4 / 512) * math.sin(8 * mu)
        s, c, t = math.sin(p1), math.cos(p1), math.tan(p1)
        C1 = ep2 * c * c; T1 = t * t; N1 = a / math.sqrt(1 - e2 * s * s); R1 = a * (1 - e2) / (1 - e2 * s * s) ** 1.5
        D = (x - P["fe"]) / (N1 * k0)
        lat = p1 - (N1 * t / R1) * (D * D / 2 - (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * D**4 / 24
                                    + (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * D**6 / 720)
        lon = lon0 + (D - (1 + 2 * T1 + C1) * D**3 / 6 + (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * D**5 / 120) / c
        return math.degrees(lat), math.degrees(lon)
    return inv

# ---------- shp / dbf 직접 읽기 ----------
def read_dbf(b, enc):
    n = struct.unpack_from("<I", b, 4)[0]; hl, rl = struct.unpack_from("<HH", b, 8)
    fl = []; o = 32
    while b[o] != 0x0D:
        nm = b[o:o + 11].split(b"\0")[0].decode("ascii", "ignore"); fl.append((nm, b[o + 16])); o += 32
    for i in range(n):
        r = b[hl + i * rl: hl + (i + 1) * rl]; p = 1; d = {}
        for nm, ln in fl:
            d[nm] = r[p:p + ln].decode(enc, "ignore").strip(); p += ln
        yield d

def read_shp(b):
    o = 100; L = len(b)
    while o + 8 <= L:
        cl = struct.unpack_from(">I", b, o + 4)[0] * 2; c = o + 8; o = c + cl
        st = struct.unpack_from("<i", b, c)[0]
        if st not in (3, 13, 23):
            yield None; continue
        npart, npt = struct.unpack_from("<ii", b, c + 36)
        parts = struct.unpack_from("<%di" % npart, b, c + 44)
        xy = struct.unpack_from("<%dd" % (npt * 2), b, c + 44 + 4 * npart)
        pts = [(xy[2 * i], xy[2 * i + 1]) for i in range(npt)]
        # 링크는 보통 한 조각. 여러 조각이면 이어 붙여요
        yield pts

# ---------- 선 다듬기 (투영 좌표, m 단위) ----------
def simplify(p, tol):
    if len(p) < 3: return p
    keep = [False] * len(p); keep[0] = keep[-1] = True; st = [(0, len(p) - 1)]
    while st:
        i, j = st.pop(); (x1, y1), (x2, y2) = p[i], p[j]; dx, dy = x2 - x1, y2 - y1; L2 = dx * dx + dy * dy or 1e-9
        bi, bd = -1, tol
        for k in range(i + 1, j):
            x, y = p[k]; t = max(0, min(1, ((x - x1) * dx + (y - y1) * dy) / L2))
            d = math.hypot(x - x1 - t * dx, y - y1 - t * dy)
            if d > bd: bi, bd = k, d
        if bi >= 0: keep[bi] = True; st += [(i, bi), (bi, j)]
    return [q for q, k in zip(p, keep) if k]

def offset(p, d):
    if len(p) < 2: return p
    out = []
    for i in range(len(p)):
        a = p[max(0, i - 1)]; b = p[min(len(p) - 1, i + 1)]
        dx, dy = b[0] - a[0], b[1] - a[1]; L = math.hypot(dx, dy) or 1
        out.append((p[i][0] + dy / L * d, p[i][1] - dx / L * d))   # 진행 방향 오른쪽
    return out

def pick(d, *names):
    for n in names:
        for k in d:
            if k.upper() == n: return d[k]
    return ""

def main():
    os.makedirs(OUT, exist_ok=True)
    meta_p = os.path.join(OUT, "meta.json")
    old = {}
    try: old = json.load(open(meta_p, encoding="utf-8"))
    except Exception: pass
    print("내려받는 중:", URL.split("?")[0])
    req = urllib.request.Request(URL, headers={"User-Agent": "Mozilla/5.0 durumap"})
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=900) as r:
        cd = r.headers.get("Content-Disposition") or ""
        raw = r.read()
    print("받음 %.1fMB (%.0f초) %s" % (len(raw) / 1e6, time.time() - t0, cd[:120]))
    ver = re.search(r"(\d{4}-\d{2}-\d{2})", cd)
    ver = ver.group(1) if ver else str(len(raw))
    if old.get("ver") == ver and os.environ.get("FORCE") != "1":
        print("같은 버전이라 건너뜀:", ver); return
    z = zipfile.ZipFile(io.BytesIO(raw))
    # zip 안에 zip이 또 있을 수 있어요
    inner = [n for n in z.namelist() if n.lower().endswith(".zip")]
    names = z.namelist()
    if not any(n.lower().endswith(".shp") for n in names) and inner:
        z = zipfile.ZipFile(io.BytesIO(z.read(inner[0]))); names = z.namelist()
    shp = [n for n in names if n.lower().endswith(".shp") and "LINK" in n.upper() and "TURN" not in n.upper()]
    if not shp: print("링크 shp 없음:", names[:30]); sys.exit(1)
    base = shp[0][:-4]
    print("링크 파일:", shp[0])
    get = lambda ext: next((z.read(n) for n in names if n.lower() == (base + ext).lower()), None)
    prj = (get(".prj") or b"").decode("latin1")
    cpg = (get(".cpg") or b"").decode("latin1").strip()
    enc = "utf-8" if "UTF" in cpg.upper() else "cp949"
    P = prj_params(prj); inv = tm_inverse(P)
    print("좌표계:", {k: P[k] for k in ("lat0", "lon0", "k0", "fe", "fn")}, "글자:", enc)
    sb, db = get(".shp"), get(".dbf")
    tiles = {}; n_all = n_in = 0; ranks = {}
    for geo, rec in zip(read_shp(sb), read_dbf(db, enc)):
        n_all += 1
        if not geo or len(geo) < 2: continue
        lid = pick(rec, "LINK_ID", "LINKID")
        if not lid: continue
        mx, my = geo[len(geo) // 2]
        la, lo = inv(mx, my)
        if not (BBOX[0] <= la <= BBOX[2] and BBOX[1] <= lo <= BBOX[3]): continue
        g = offset(simplify(geo, SIMP_M), OFF_M)
        ll = [inv(x, y) for x, y in g]
        rk = pick(rec, "ROAD_RANK", "ROADRANK"); rk = int(rk) if rk.isdigit() else 0
        ranks[rk] = ranks.get(rk, 0) + 1
        t = "%d_%d" % (math.floor(la * 10), math.floor(lo * 10))
        flat = []; pa = po = 0
        for a_, o_ in ll:
            ia, io_ = round(a_ * 1e5), round(o_ * 1e5); flat += [ia - pa, io_ - po]; pa, po = ia, io_
        tiles.setdefault(t, {})[lid] = [rk % 100, flat]
        n_in += 1
    for fn in os.listdir(OUT):
        if re.match(r"^\d+_\d+\.json$", fn) and fn[:-5] not in tiles: os.remove(os.path.join(OUT, fn))
    for t, d in tiles.items():
        with open(os.path.join(OUT, t + ".json"), "w", encoding="utf-8") as f:
            json.dump({"v": ver, "l": d}, f, ensure_ascii=False, separators=(",", ":"))
    meta = {"ver": ver, "made": time.strftime("%Y-%m-%d"), "bbox": BBOX, "n": n_in, "tiles": sorted(tiles)}
    json.dump(meta, open(meta_p, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    sz = sum(os.path.getsize(os.path.join(OUT, t + ".json")) for t in tiles)
    print("전체 링크 %d개 중 범위 안 %d개 → 칸 %d개, %.1fMB" % (n_all, n_in, len(tiles), sz / 1e6))
    print("도로등급별:", dict(sorted(ranks.items())))

if __name__ == "__main__":
    main()
