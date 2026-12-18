"""서대문03·서대문04·M6724 운행 기록 백업 + 요일별 예상시간표 만들기 (GitHub Actions에서 매일 새벽 실행)

1) 연대맵 중계 서버(/history)에서 하루치 버스 위치 기록을 받아 history/<노선>/<날짜>.json 으로 영구 보관해요.
   (2026-12-13부터 모든 날짜, 한 번 받은 날은 다시 받지 않아요)
2) 모든 기록으로 정류장별 '지나간 시각'을 추정하고,
   월·화·수·목·금·토·일 + 평일 공휴일(hol)로 나눠 예상시각/가장 빠른/가장 늦은/날짜별 기록을 만들어
   stats/<노선>/index.json, stats/<노선>/<정류장순번>.json 으로 저장해요.

사용법: python scripts/bus_archive.py [--api URL] [--route 서대문03] [--offline]
"""
import argparse, datetime as dt, json, os, statistics, sys, urllib.parse, urllib.request

API = "https://yonseimap-bus.mapsmithlab.workers.dev"
START = dt.date(2026, 12, 13)
# v186: 경기도 광역버스(서버 D1 기록) — 기록 시작일과 /history?route= 로 노선별로 받아요
GG_ROUTES = {"고양1000": dt.date(2026, 12, 18), "수원7770": dt.date(2026, 12, 18), "용인8100": dt.date(2026, 12, 18),
             "성남3330": dt.date(2026, 12, 18), "수원7800": dt.date(2026, 12, 18),
             "용인1500-2": dt.date(2026, 12, 18), "구리1650": dt.date(2026, 12, 18), "수원7780": dt.date(2026, 12, 18)}
# 서울시 API로 기록하는 노선 중 늦게 추가한 것(Cloudflare 변수 ROUTES에 넣어요) — 기록 시작일
SE_START = {"9201": dt.date(2026, 12, 18), "M6450": dt.date(2026, 12, 18), "1302": dt.date(2026, 12, 18), "7700": dt.date(2026, 12, 18)}
KST = dt.timezone(dt.timedelta(hours=9))
CATS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun", "hol"]
MATCH_MIN = 3.0      # 같은 회차로 볼 시각 차이(분)
MAX_GAP = 8.0        # 두 위치 기록 사이가 이보다 길면 지나간 시각을 추정하지 않아요(분)

try:
    import holidays  # pip install holidays
    KR = holidays.KR(years=range(2026, 2036))
except Exception:  # noqa: BLE001
    KR = {}
    print("holidays 패키지가 없어 공휴일 구분 없이 계산해요", file=sys.stderr)


def cat_of(day):
    if day in KR and day.weekday() != 6:
        return "hol"
    return CATS[day.weekday()]


def fetch(api, path, **q):
    url = f"{api}{path}?{urllib.parse.urlencode(q)}"
    req = urllib.request.Request(url, headers={"User-Agent": "yonseimap-archive/1.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def archive(api, route, hdir):
    os.makedirs(hdir, exist_ok=True)
    today = dt.datetime.now(KST).date()
    got = 0
    d = GG_ROUTES.get(route) or SE_START.get(route) or START
    while d < today:  # 오늘은 아직 쌓이는 중이라 어제까지만
        p = os.path.join(hdir, f"{d}.json")
        if not os.path.exists(p):
            try:
                j = fetch(api, "/history", day=str(d), route=route)  # v188: 노선별로 받아요(서울 노선도 D1 기록 포함)
                log = (j.get("log") or {}).get(route) or []
                st = (j.get("stations") or {}).get(route) or []
                if log or d < today - dt.timedelta(days=3):
                    with open(p, "w", encoding="utf-8") as f:
                        json.dump({"day": str(d), "route": route, "stations": st, "log": log}, f, ensure_ascii=False, separators=(",", ":"))
                    got += 1
                    print("백업", d, "기록", len(log))
            except Exception as e:  # noqa: BLE001
                print("백업 실패", d, e, file=sys.stderr)
        d += dt.timedelta(days=1)
    return got


def passages(log):
    """[[분, [[차량, 구간순번, 정차여부], ...]], ...] → {(차량회차, 정류장순번): 분}"""
    tracks = {}
    for t, buses in log:
        for v, sect, stop in buses:
            tracks.setdefault(v, []).append((t, sect, stop))
    out = []
    for v, tr in tracks.items():
        tr.sort()
        trip = 0
        seen = {}
        for (t1, s1, f1), (t2, s2, f2) in zip(tr, tr[1:]):
            if s2 < s1 - 2:  # 종점 찍고 새 회차
                trip += 1
                continue
            if f1 and (trip, s1) not in seen:
                seen[(trip, s1)] = t1
            if s2 <= s1 or t2 - t1 > MAX_GAP:
                continue
            for k in range(s1 + 1, s2 + 1):
                if (trip, k) in seen:
                    continue
                if k == s2 and f2:
                    seen[(trip, k)] = t2
                else:
                    seen[(trip, k)] = t1 + (k - s1) / (s2 - s1 + (0 if f2 else 1)) * (t2 - t1)
        out += [(k, t) for (trip, k), t in seen.items()]
    return out


def build_stats(hdir, sdir, route):
    files = sorted(f for f in os.listdir(hdir) if f.endswith(".json")) if os.path.isdir(hdir) else []
    days = {}       # 날짜 → {정류장순번: [분, ...]}
    stations = {}
    raw = {f[:-5]: json.load(open(os.path.join(hdir, f), encoding="utf-8")) for f in files}
    for ds, j in raw.items():
        for o, ars, nm in j.get("stations") or []:
            stations[o] = [o, ars, nm]
        d = dt.date.fromisoformat(ds)
        for t, buses in j.get("log") or []:
            # 0~3시 기록은 전날 운행(막차)으로 셈
            sd, tt = (d - dt.timedelta(days=1), t + 1440) if t < 180 else (d, t)
            days.setdefault(sd, []).append([tt, buses])
    per = {}  # (cat, 정류장순번) → {날짜: [분...]}
    for d, log in days.items():
        log.sort(key=lambda x: x[0])
        c = cat_of(d)
        for k, t in passages(log):
            per.setdefault((c, k), {}).setdefault(str(d), []).append(round(t, 1))
    os.makedirs(sdir, exist_ok=True)
    cat_days = {c: sorted({str(d) for d in days if cat_of(d) == c}) for c in CATS}
    for o in sorted(stations):
        res = {}
        for c in CATS:
            byday = per.get((c, o)) or {}
            slots = []  # [{t: 대표시각, d: {날짜: 분}}]
            for ds in sorted(byday, key=lambda x: -len(byday[x])):  # 기록 많은 날부터 기준으로
                ts = sorted(byday[ds])
                for t in ts:
                    best = None
                    for s in slots:
                        if ds in s["d"]:
                            continue
                        diff = abs(s["t"] - t)
                        if diff <= MATCH_MIN and (best is None or diff < abs(best["t"] - t)):
                            best = s
                    if best:
                        best["d"][ds] = t
                        best["t"] = statistics.median(best["d"].values())
                    else:
                        slots.append({"t": t, "d": {ds: t}})
            slots.sort(key=lambda s: s["t"])
            res[c] = [{"e": round(statistics.median(s["d"].values()), 1), "lo": min(s["d"].values()), "hi": max(s["d"].values()),
                       "n": len(s["d"]), "d": s["d"]} for s in slots]
        with open(os.path.join(sdir, f"{o}.json"), "w", encoding="utf-8") as f:
            json.dump({"route": route, "ord": o, "station": stations[o], "cats": res}, f, ensure_ascii=False, separators=(",", ":"))
    idx = {"route": route, "start": str(GG_ROUTES.get(route) or SE_START.get(route) or START), "updated": dt.datetime.now(KST).isoformat(timespec="minutes"),
           "days": cat_days, "stations": [stations[o] for o in sorted(stations)],
           "note": "2분 간격 버스 위치 기록으로 정류장 통과 시각을 추정했어요(±1분 안팎). 원본은 history/ 폴더에 날짜별로 전부 있어요."}
    with open(os.path.join(sdir, "index.json"), "w", encoding="utf-8") as f:
        json.dump(idx, f, ensure_ascii=False, separators=(",", ":"))
    print("통계 완료: 날짜", len(days), "정류장", len(stations))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default=API)
    # v181: 서버가 기록하는 세 노선을 모두 백업·통계 (예전엔 서대문03만). --route를 주면 그 노선만
    ap.add_argument("--route", action="append", help="노선(여러 번 가능). 안 주면 서대문03·서대문04·M6724 + 경기 광역버스(GG_ROUTES)")
    ap.add_argument("--offline", action="store_true", help="백업 없이 통계만 다시 계산")
    a = ap.parse_args()
    routes = a.route or ["서대문03", "서대문04", "M6724", *SE_START, *GG_ROUTES]
    bad = 0
    for route in routes:
        print("=====", route)
        try:
            hdir, sdir = os.path.join("history", route), os.path.join("stats", route)
            if not a.offline:
                archive(a.api, route, hdir)
            build_stats(hdir, sdir, route)
        except Exception as e:   # 한 노선이 실패해도 나머지는 계속
            bad += 1
            print("실패:", route, e)
    if bad == len(routes):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
