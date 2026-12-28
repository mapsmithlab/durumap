"""첫 화면용 작은 지도 파일(data_in.json)을 만들어요.

data.json(신촌, 네모칸 전체)과 data_songdo.json(송도)에서 **캠퍼스 경계 안에 조금이라도 걸치는 지물만** 추려요.
- 원본 두 파일은 건드리지 않아요(변동 기록·스냅샷·경계 밖 길찾기에 계속 써요).
- 경계를 못 찾거나 결과가 이상하면 예전 data_in.json을 그대로 둬요.
- 같은 입력이면 늘 같은 결과라서, 지도가 안 바뀌었으면 커밋도 생기지 않아요.
사용법: python scripts/data_in.py [--dir .]
"""
import argparse, json, os, sys

SRC = [("data.json", ("relation/18619603", "way/369559505")), ("data_songdo.json", ("way/314908138",))]


def polys(g):
    return [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"] if g["type"] == "MultiPolygon" else []


def points(c):
    if c and isinstance(c[0], (int, float)):
        yield c
    else:
        for q in c:
            yield from points(q)


def in_ring(x, y, r):
    c, j = False, len(r) - 1
    for i in range(len(r)):
        a, b = r[i], r[j]
        if (a[1] > y) != (b[1] > y) and x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]:
            c = not c
        j = i
    return c


def inside(features, ids):
    P = [(p[0], min(q[0] for q in p[0]), min(q[1] for q in p[0]), max(q[0] for q in p[0]), max(q[1] for q in p[0]))
         for f in features if f["properties"].get("id") in ids for p in polys(f["geometry"])]
    if not P:
        raise RuntimeError(f"캠퍼스 경계가 없어요: {ids}")
    hit = lambda x, y: any(a <= x <= c and b <= y <= d and in_ring(x, y, r) for r, a, b, c, d in P)
    return [f for f in features if f["properties"].get("id") in ids or any(hit(q[0], q[1]) for q in points(f["geometry"]["coordinates"]))]


def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--dir", default="."); a = ap.parse_args()
    try:
        out, meta = [], {}
        for i, (fn, ids) in enumerate(SRC):
            d = json.load(open(os.path.join(a.dir, fn), encoding="utf-8"))
            got = inside(d["features"], ids)
            print(fn, len(d["features"]), "→", len(got))
            if len(got) < (1500 if i == 0 else 100):
                raise RuntimeError(f"{fn}: 경계 안 지물이 너무 적어요({len(got)})")
            out += got
            if i == 0:
                meta = {"osm_base": (d.get("meta") or {}).get("osm_base"), "part": "campus", "source": "OpenStreetMap (ODbL)"}
        p = os.path.join(a.dir, "data_in.json")
        with open(p + ".tmp", "w", encoding="utf-8") as fo:
            json.dump({"type": "FeatureCollection", "features": out, "meta": meta}, fo, ensure_ascii=False, separators=(",", ":"))
        os.replace(p + ".tmp", p)
        print("data_in.json", os.path.getsize(p) // 1024, "KB")
    except Exception as e:  # noqa: BLE001
        print("data_in.json은 그대로 둬요:", e, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
