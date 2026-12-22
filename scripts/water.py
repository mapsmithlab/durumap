"""두루맵 v588용 — 🌊 풍경 쪽 창가용 「물 지도」 만들기 → water.png · water_meta.json

남한 범위를 약 400m 칸으로 나눠서 칸마다 물(바다·큰 강·호수)인지 땅인지를 흑백 그림 한 장에 담아요.
  흰색(255) = 땅, 검은색(0) = 물
웹(index)은 이 그림을 한 번 읽어서, 기차·버스·비행기 경로 옆 0.5~2.5km에 물이 있는 쪽을 「바다·강이 보이는 창가」로 알려줘요.

재료(모두 OpenStreetMap, ODbL):
  1) 땅 모양: osmdata.openstreetmap.de 「simplified-land-polygons-complete-3857」(해안선으로 만든 땅 다각형, 단순화본)
  2) 큰 강·호수: Overpass API — waterway=river(이름별 총 길이 40km 이상만, 굵게), natural=water(호수·저수지·강, 0.5km² 이상)
환경변수: OUT(기본 .)  ·  OVERPASS(기본 https://overpass-api.de/api/interpreter)
"""
import io, json, math, os, sys, time, urllib.parse, urllib.request, zipfile

from PIL import Image, ImageDraw      # pip install pillow

LAT0, LAT1, LNG0, LNG1, RES = 33.0, 38.7, 124.5, 131.5, 0.004
W, H = round((LNG1 - LNG0) / RES), round((LAT1 - LAT0) / RES)
OUT = os.environ.get("OUT") or "."
OVERPASS = os.environ.get("OVERPASS") or "https://overpass-api.de/api/interpreter"
LAND_URL = "https://osmdata.openstreetmap.de/download/simplified-land-polygons-complete-3857.zip"
UA = {"User-Agent": "durumap-water/1.0 (+https://durumap.com)"}


def px(lat, lng):
    return ((lng - LNG0) / RES, (LAT1 - lat) / RES)


def merc2ll(x, y):
    return (math.degrees(2 * math.atan(math.exp(y / 6378137.0)) - math.pi / 2), math.degrees(x / 6378137.0))


def ring_area(pts):  # 부호 있는 넓이(시계 방향이면 음수)
    s = 0.0
    for i in range(len(pts)):
        x1, y1 = pts[i - 1]; x2, y2 = pts[i]
        s += x1 * y2 - x2 * y1
    return s / 2


def get(url, data=None, tries=4):
    for k in range(tries):
        try:
            req = urllib.request.Request(url, data=data, headers=UA)
            with urllib.request.urlopen(req, timeout=600) as r:
                return r.read()
        except Exception as e:  # noqa
            print(f"  다시 시도 {k + 1}: {e}", flush=True); time.sleep(20 * (k + 1))
    raise SystemExit("받기 실패: " + url)


def draw_land(img):
    import shapefile                  # pip install pyshp
    print("1) 땅 모양 받기", flush=True)
    z = zipfile.ZipFile(io.BytesIO(get(LAND_URL)))
    base = [n for n in z.namelist() if n.endswith(".shp")][0][:-4]
    sf = shapefile.Reader(shp=io.BytesIO(z.read(base + ".shp")), shx=io.BytesIO(z.read(base + ".shx")), dbf=io.BytesIO(z.read(base + ".dbf")))
    d = ImageDraw.Draw(img)
    # 남한 범위(메르카토르)와 겹치는 것만
    import math as m
    def ym(lat): return 6378137.0 * m.log(m.tan(m.pi / 4 + m.radians(lat) / 2))
    bx0, bx1 = m.radians(LNG0 - .5) * 6378137.0, m.radians(LNG1 + .5) * 6378137.0
    by0, by1 = ym(LAT0 - .5), ym(LAT1 + .5)
    n = 0
    for sh in sf.iterShapes():
        x0, y0, x1, y1 = sh.bbox
        if x1 < bx0 or x0 > bx1 or y1 < by0 or y0 > by1:
            continue
        parts = list(sh.parts) + [len(sh.points)]
        for i in range(len(parts) - 1):
            ring = [merc2ll(x, y) for x, y in sh.points[parts[i]:parts[i + 1]]]
            if len(ring) < 3:
                continue
            P = [px(la, lo) for la, lo in ring]
            outer = ring_area([(lo, la) for la, lo in ring]) < 0  # shapefile 바깥 고리는 시계 방향
            d.polygon(P, fill=255 if outer else 0)
            n += 1
    print(f"  땅 고리 {n:,}개", flush=True)


def overpass(q):
    return json.loads(get(OVERPASS, data=urllib.parse.urlencode({"data": q}).encode()))


def km_len(g):
    s = 0.0
    for i in range(1, len(g)):
        a, b = g[i - 1], g[i]
        s += math.hypot((a["lat"] - b["lat"]) * 111, (a["lon"] - b["lon"]) * 111 * math.cos(math.radians(a["lat"])))
    return s


def draw_water(img):
    bb = f"({LAT0},{LNG0},{LAT1},{LNG1})"
    d = ImageDraw.Draw(img)
    print("2) 큰 강 받기", flush=True)
    j = overpass(f'[out:json][timeout:900];way["waterway"="river"]{bb};out geom;')
    by_name = {}
    for e in j.get("elements", []):
        g = e.get("geometry") or []
        if len(g) < 2:
            continue
        nm = (e.get("tags") or {}).get("name") or ""
        by_name.setdefault(nm, []).append(g)
    big = {nm for nm, gs in by_name.items() if nm and sum(km_len(g) for g in gs) >= 40}
    top = {"한강", "낙동강", "금강", "영산강", "섬진강", "북한강", "남한강", "임진강"}
    n = 0
    for nm in big:
        wd = 3 if nm in top else 2
        for g in by_name[nm]:
            d.line([px(p["lat"], p["lon"]) for p in g], fill=0, width=wd); n += 1
    print(f"  큰 강 {len(big)}개 이름 · 선 {n:,}개", flush=True)
    print("3) 호수·저수지·강 면 받기", flush=True)
    j = overpass(f'[out:json][timeout:900];way["natural"="water"]["water"~"^(lake|reservoir|river|lagoon)$"]{bb};out geom;')
    n = 0
    for e in j.get("elements", []):
        g = e.get("geometry") or []
        if len(g) < 4 or (g[0]["lat"], g[0]["lon"]) != (g[-1]["lat"], g[-1]["lon"]):
            continue
        lat0 = g[0]["lat"]
        a = abs(ring_area([(p["lon"] * 111 * math.cos(math.radians(lat0)), p["lat"] * 111) for p in g]))
        if a < 0.5:
            continue
        d.polygon([px(p["lat"], p["lon"]) for p in g], fill=0); n += 1
    print(f"  물 면 {n:,}개", flush=True)


def main():
    img = Image.new("L", (W, H), 0)   # 처음엔 전부 물(바다)
    draw_land(img)
    draw_water(img)
    img = img.point(lambda v: 255 if v >= 128 else 0)
    os.makedirs(OUT, exist_ok=True)
    img.save(os.path.join(OUT, "water.png"), optimize=True)
    water = sum(1 for v in img.getdata() if v == 0)
    meta = {"lat0": LAT0, "lat1": LAT1, "lng0": LNG0, "lng1": LNG1, "res": RES, "w": W, "h": H,
            "built": time.strftime("%Y-%m-%d"), "water_ratio": round(water / (W * H), 4),
            "src": "OpenStreetMap contributors (ODbL) · osmdata.openstreetmap.de land polygons · Overpass API"}
    json.dump(meta, open(os.path.join(OUT, "water_meta.json"), "w"), ensure_ascii=False)
    print("끝:", meta, flush=True)


if __name__ == "__main__":
    main()
