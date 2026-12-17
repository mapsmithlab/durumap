"""v287: 전국 철도 선로·고속도로를 OSM에서 받아 lines.json을 만듭니다 (두루맵 「철도 표시」「고속도로 표시」 버튼용).

- 철도: way[railway=rail|subway|light_rail] 중 측선·차량기지(service=*)는 빼요 → 화물선·폐선 아닌 모든 본선
- 고속도로: way[highway=motorway] (고속국도·도시고속도로) + 이름
- 지도를 넓게 볼 때 쓰는 거라 선을 단순화해요(약 25m 오차) → 파일이 작아요
- 받기 실패나 결과가 이상하게 작으면 기존 lines.json을 그대로 둡니다.
- 사용법: python scripts/update_lines.py --out lines.json   (테스트: --src 저장해 둔 overpass.json)
"""
import argparse, json, os, sys, time, urllib.parse, urllib.request

SERVERS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
UA = "durumap-lines-bot/1.0 (+https://github.com/mapsmithlab/durumap; monthly)"
Q_RAIL = """[out:json][timeout:300];
area["ISO3166-1"="KR"][admin_level=2]->.kr;
way[railway~"^(rail|subway|light_rail)$"][!service](area.kr);
out geom;"""
Q_HWY = """[out:json][timeout:300];
area["ISO3166-1"="KR"][admin_level=2]->.kr;
way[highway=motorway](area.kr);
out tags geom;"""
TOL = 0.00025  # 단순화 허용 오차(도) ≈ 25m


def fetch(q):
    last = None
    for url in SERVERS:
        for _ in range(2):
            try:
                req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": q}).encode(), headers={"User-Agent": UA})
                with urllib.request.urlopen(req, timeout=360) as r:
                    return json.loads(r.read().decode("utf-8"))["elements"]
            except Exception as e:  # 다른 서버로
                last = e
                print("  재시도:", url, e, file=sys.stderr)
                time.sleep(20)
    raise RuntimeError(f"Overpass 실패: {last}")


def rdp(pts, tol):
    """Ramer–Douglas–Peucker 단순화 (반복문)"""
    if len(pts) < 3:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        ax, ay = pts[a]
        bx, by = pts[b]
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy
        best, bi = -1.0, -1
        for i in range(a + 1, b):
            px, py = pts[i]
            if L2 == 0:
                d = (px - ax) ** 2 + (py - ay) ** 2
            else:
                t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L2))
                d = (px - ax - t * dx) ** 2 + (py - ay - t * dy) ** 2
            if d > best:
                best, bi = d, i
        if bi > 0 and best > tol * tol:
            keep[bi] = True
            stack.append((a, bi))
            stack.append((bi, b))
    return [p for p, k in zip(pts, keep) if k]


def merge(ways):
    """끝점이 같은 길(way)을 이어 붙여 선 개수를 줄여요"""
    ends = {}
    for i, g in enumerate(ways):
        for p in (g[0], g[-1]):
            ends.setdefault(p, []).append(i)
    used, out = set(), []
    for i in range(len(ways)):
        if i in used:
            continue
        used.add(i)
        line = list(ways[i])
        for _ in range(2):  # 뒤로 잇고, 뒤집어서 한 번 더
            while True:
                nxt = [j for j in ends.get(line[-1], []) if j not in used]
                if len(nxt) != 1 or len(ends.get(line[-1], [])) != 2:
                    break
                j = nxt[0]
                used.add(j)
                g = ways[j]
                line += g[1:] if g[0] == line[-1] else list(reversed(g))[1:]
            line.reverse()
        out.append(line)
    return out


def pack(ways):
    out = []
    for g in merge(ways):
        s = rdp(g, TOL)
        if len(s) < 2:
            continue
        out.append([v for p in s for v in (round(p[0], 4), round(p[1], 4))])
    return out


def build(rail_els, hwy_els):
    rail = [tuple((round(n["lat"], 6), round(n["lon"], 6)) for n in e.get("geometry", [])) for e in rail_els if e.get("type") == "way"]
    rail = [g for g in rail if len(g) >= 2]
    names, hw = {}, {}
    for e in hwy_els:
        if e.get("type") != "way" or len(e.get("geometry", [])) < 2:
            continue
        t = e.get("tags", {})
        n = t.get("name") or t.get("ref") or ""
        g = tuple((round(p["lat"], 6), round(p["lon"], 6)) for p in e["geometry"])
        hw.setdefault(n, []).append(g)
    hn, hl = [], []
    for n, ws in sorted(hw.items(), key=lambda kv: kv[0]):
        idx = len(hn)
        hn.append(n)
        for flat in pack(ws):
            hl.append([idx] + flat)
    return {"v": 1, "t": time.strftime("%Y-%m-%dT%H:%M:%S+09:00", time.gmtime(time.time() + 9 * 3600)), "rail": pack(rail), "hn": hn, "hwy": hl}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="lines.json")
    ap.add_argument("--src", help="테스트: {rail:[elements], hwy:[elements]} json")
    a = ap.parse_args()
    if a.src:
        src = json.load(open(a.src, encoding="utf-8"))
        rail_els, hwy_els = src.get("rail", []), src.get("hwy", [])
    else:
        print("철도 선로 받는 중…")
        rail_els = fetch(Q_RAIL)
        print("  ways:", len(rail_els))
        time.sleep(30)
        print("고속도로 받는 중…")
        hwy_els = fetch(Q_HWY)
        print("  ways:", len(hwy_els))
    d = build(rail_els, hwy_els)
    if not a.src and (len(d["rail"]) < 300 or len(d["hwy"]) < 100):
        print("결과가 너무 작아요 — 기존 파일을 그대로 둡니다", len(d["rail"]), len(d["hwy"]))
        return 0
    s = json.dumps(d, ensure_ascii=False, separators=(",", ":"))
    with open(a.out, "w", encoding="utf-8") as f:
        f.write(s)
    print("저장:", a.out, f"{len(s)/1024:.0f}KB", "철도", len(d["rail"]), "고속도로", len(d["hwy"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
