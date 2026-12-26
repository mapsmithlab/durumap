"""v642: 역 상세 지도(승강장 · 출구 번호 · 엘리베이터 · 지하 통로)를 OSM에서 받아 stn/*.json 으로 만듭니다.

- 0.1° 칸(roads/와 같은 방식)으로 나눠 저장해요. 지도를 크게 확대했을 때 보이는 칸만 받아요.
- 승강장 색은 rail.json의 가장 가까운 노선 색을 써요(지하철·전철 노선 먼저, 없으면 기차 회색).
- stn/meta.json 에 개수를, stn/miss.json 에 빠진 역을 남겨요. miss = 승강장이나 출구가 OSM에 없는 전철역(OSM에 그려 넣으면 다음 갱신 때 보여요).
- 받기 실패나 결과가 이상하게 작으면 기존 파일을 그대로 둡니다.
칸 파일: p 승강장 [색, 번호, 면이면 1, 좌표] · e 출구 [위도, 경도, 번호, 휠체어, 이름] · v 엘리베이터 [위도, 경도] · c 통로 [좌표]   (좌표 = 1e-5도 정수, 두 번째 점부터는 차이값)
사용법: python scripts/update_stn.py --rail rail.json --out stn   (시험: --src 저장해 둔 json)
"""
import argparse, collections, json, math, os, re, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from update_rail import overpass, dist, dp, plen  # noqa: E402

KR = 'area["ISO3166-1"="KR"][admin_level=2]->.kr;'
H = "[out:json][timeout:180];"
Q = {
    "p": H + KR + '(way[railway=platform](area.kr);rel[railway=platform](area.kr);'
                  'way[public_transport=platform][~"^(train|subway|light_rail|monorail)$"~"^yes$"](area.kr);'
                  'rel[public_transport=platform][~"^(train|subway|light_rail|monorail)$"~"^yes$"](area.kr););out geom;',
    "e": H + KR + 'node[railway~"^(subway_entrance|train_station_entrance)$"](area.kr);out;',
    "v": H + KR + 'nwr[highway=elevator](area.kr);out center;',
    "c": H + KR + 'way[highway~"^(footway|steps|corridor|pedestrian)$"][~"^(tunnel|indoor)$"~"^(yes|building_passage|corridor)$"](area.kr);out geom;',
}
METRO = re.compile(r"대경선|동해선|광역|전철|도시철도|경전철|GTX")
TRAIN = re.compile(r"ITX|KTX|SRT|무궁화|새마을|누리로|관광|화물")


def metro(L):
    n, k = L.get("n") or "", L.get("k") or ""
    if TRAIN.search(n):
        return False
    return bool(L.get("sid")) or k in ("subway", "light_rail", "monorail", "tram", "metro") or (k == "train" and bool(METRO.search(n)))


class Grid:
    """가까운 점 찾기(약 500m 칸)"""
    C = 0.005

    def __init__(self):
        self.g = collections.defaultdict(list)

    def add(self, la, lo, v):
        self.g[(math.floor(la / self.C), math.floor(lo / self.C))].append((la, lo, v))

    def near(self, la, lo, mx):
        a, o = math.floor(la / self.C), math.floor(lo / self.C)
        best, bd = None, mx
        for i in (-1, 0, 1):
            for j in (-1, 0, 1):
                for y, x, v in self.g.get((a + i, o + j), ()):
                    d = dist((la, lo), (y, x))
                    if d < bd:
                        best, bd = v, d
        return best, bd


def track_points(rail):
    """역 앞뒤 300m 선로를 약 15m마다 점으로 — 승강장 색을 정하는 데 써요"""
    G, T = Grid(), Grid()
    done = set()
    for L in rail["L"].values():
        m = metro(L)
        for q in L.get("q") or []:
            for a, b in zip(q, q[1:]):
                k = f"{min(a, b)}-{max(a, b)}"
                g = rail["G"].get(k)
                if not g or (k, L.get("c"), m) in done:
                    continue
                done.add((k, L.get("c"), m))
                for pts in (g, g[::-1]):
                    run = 0
                    for p, r in zip(pts, pts[1:]):
                        d = dist(p, r)
                        n = max(1, int(d // 15))
                        for i in range(n):
                            if run + d * i / n > 300:
                                break
                            (G if m else T).add(p[0] + (r[0] - p[0]) * i / n, p[1] + (r[1] - p[1]) * i / n, L.get("c") or "")
                        run += d
                        if run > 300:
                            break
    return G, T


def geoms(e):
    if e["type"] == "way":
        return [[(p["lat"], p["lon"]) for p in e.get("geometry") or [] if p]]
    return [[(p["lat"], p["lon"]) for p in m.get("geometry") or [] if p] for m in e.get("members") or [] if m.get("role") != "inner" and m.get("type") == "way"]


def enc(pts):
    out, a, b = [], 0, 0
    for la, lo in pts:
        y, x = round(la * 1e5), round(lo * 1e5)
        out += [y - a, x - b]
        a, b = y, x
    return out


def center(e):
    c = e if "lat" in e else e.get("center") or {}
    return c.get("lat"), c.get("lon")


def build(D, rail):
    SG = Grid()
    for i, s in enumerate(rail["S"]):
        SG.add(s[1], s[2], i)
    MT, TR = track_points(rail)
    tiles = collections.defaultdict(lambda: {"p": [], "e": [], "v": [], "c": []})
    key = lambda la, lo: f"{math.floor(la * 10 + 1e-9)}_{math.floor(lo * 10 + 1e-9)}"
    cnt, has = collections.Counter(), collections.defaultdict(set)
    for e in D["p"]:
        t = e.get("tags") or {}
        if t.get("bus") == "yes" or t.get("highway") == "bus_stop":
            continue
        for g in geoms(e):
            if len(g) < 2:
                continue
            la, lo = sum(p[0] for p in g) / len(g), sum(p[1] for p in g) / len(g)
            s, _ = SG.near(la, lo, 450)
            if s is None:
                continue
            c, _ = MT.near(la, lo, 45)
            if c is None:
                c, _ = TR.near(la, lo, 60)
                c = "" if c is not None else MT.near(la, lo, 120)[0] or ""
            closed = 1 if len(g) > 3 and g[0] == g[-1] else 0
            g2 = g if closed and len(g) < 12 else dp(g, 4e-6)
            tiles[key(la, lo)]["p"].append([c, (t.get("ref") or t.get("local_ref") or "")[:8], closed, enc(g2)])
            has["p"].add(s)
            cnt["p"] += 1
    for e in D["e"]:
        t = e.get("tags") or {}
        s, _ = SG.near(e["lat"], e["lon"], 500)
        if s is None:
            continue
        ref = re.sub(r"\s*번?\s*(출구|출입구)?$", "", str(t.get("ref") or "")).strip()
        if not ref:
            m = re.search(r"(\d+(?:-\d+)?)\s*번?\s*(?:출구|출입구)", t.get("name") or "")
            ref = m.group(1) if m else ""
        w = {"yes": "yes", "designated": "yes", "limited": "limited", "no": "no"}.get(t.get("wheelchair"), "")
        tiles[key(e["lat"], e["lon"])]["e"].append([round(e["lat"], 6), round(e["lon"], 6), ref[:5], w, "" if ref else (t.get("name") or "")[:20]])
        has["e"].add(s)
        cnt["e"] += 1
    for e in D["v"]:
        la, lo = center(e)
        if la is None or SG.near(la, lo, 250)[0] is None:
            continue
        tiles[key(la, lo)]["v"].append([round(la, 6), round(lo, 6)])
        cnt["v"] += 1
    for e in D["c"]:
        for g in geoms(e):
            if len(g) < 2 or plen(g) < 4:
                continue
            m = g[len(g) // 2]
            if SG.near(m[0], m[1], 350)[0] is None:
                continue
            tiles[key(*m)]["c"].append(enc(dp(g, 5e-6)))
            cnt["c"] += 1
    ms = [i for i, s in enumerate(rail["S"]) if any(metro(rail["L"][k]) for k in s[3] if k in rail["L"])]
    miss = [[rail["S"][i][0], rail["S"][i][1], rail["S"][i][2], ("" if i in has["p"] else "승") + ("" if i in has["e"] else "출")] for i in ms if i not in has["p"] or i not in has["e"]]
    meta = {"t": time.strftime("%Y-%m-%d"), "tiles": sorted(tiles), "n": dict(cnt), "metro": len(ms),
            "metro_p": sum(i in has["p"] for i in ms), "metro_e": sum(i in has["e"] for i in ms), "miss": miss}
    return tiles, meta


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rail", default="rail.json")
    ap.add_argument("--out", default="stn")
    ap.add_argument("--src")
    ap.add_argument("--min", type=int, default=1)
    a = ap.parse_args()
    rail = json.load(open(a.rail, encoding="utf-8"))
    D = json.load(open(a.src, encoding="utf-8")) if a.src else {}
    if not a.src:
        for k, w in (("p", "승강장"), ("e", "출구"), ("v", "엘리베이터"), ("c", "지하 통로")):
            D[k] = overpass(Q[k], w)
            time.sleep(8)
    tiles, meta = build(D, rail)
    n = meta["n"]
    print(f"승강장 {n.get('p', 0):,} · 출구 {n.get('e', 0):,} · 엘리베이터 {n.get('v', 0):,} · 통로 {n.get('c', 0):,} · 칸 {len(tiles)}개")
    print(f"전철역 {meta['metro']}곳 중 승강장 있음 {meta['metro_p']}곳 · 출구 있음 {meta['metro_e']}곳")
    print("자료가 빠진 역(승=승강장, 출=출구): " + ", ".join(f"{m[0]}({m[3]})" for m in meta["miss"][:400]))
    old = {}
    try:
        old = json.load(open(os.path.join(a.out, "meta.json"), encoding="utf-8")).get("n", {})
    except Exception:  # noqa: BLE001
        pass
    if a.min and not a.src and (n.get("p", 0) < 200 or n.get("e", 0) < 1000 or any(n.get(k, 0) < old.get(k, 0) * .7 for k in "pe")):
        print("결과가 이상하게 작아서 기존 파일을 그대로 둡니다", file=sys.stderr)
        sys.exit(1)
    os.makedirs(a.out, exist_ok=True)
    for f in os.listdir(a.out):
        if re.match(r"^\d+_\d+\.json$", f) and f[:-5] not in tiles:
            os.remove(os.path.join(a.out, f))
    tot = 0
    for t, d in {**tiles, "miss": meta.pop("miss"), "meta": meta}.items():   # miss는 화면에서 안 받게 따로
        s = json.dumps(d, ensure_ascii=False, separators=(",", ":"))
        tot += len(s.encode())
        with open(os.path.join(a.out, t + ".json"), "w", encoding="utf-8") as f:
            f.write(s)
    print(f"저장 {tot / 1e6:.1f}MB")


if __name__ == "__main__":
    main()
