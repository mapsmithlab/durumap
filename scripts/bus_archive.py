"""서대문03·서대문04·M6724 운행 기록 백업 + 요일별 예상시간표 만들기 (GitHub Actions에서 매일 새벽 실행)

1) 연대맵 중계 서버(/history)에서 하루치 버스 위치 기록을 받아 history/<노선>/<날짜>.json 으로 영구 보관해요.
   (2026-12-13부터 모든 날짜, 한 번 받은 날은 다시 받지 않아요)
2) 모든 기록으로 정류장별 '지나간 시각'을 추정하고,
   월·화·수·목·금·토·일 + 평일 공휴일(hol)로 나눠 예상시각/가장 빠른/가장 늦은/날짜별 기록을 만들어
   stats/<노선>/index.json, stats/<노선>/<정류장순번>.json 으로 저장해요.

사용법: python scripts/bus_archive.py [--api URL] [--route 서대문03] [--offline]
"""
import argparse, datetime as dt, gzip, json, os, statistics, sys, urllib.parse, urllib.request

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
# v331: 더 정밀한 예상 — ① 최근 기록 가중치(14일마다 절반) ② 최근 2일에 안 나타난 옛 회차는 old(시간표 바뀜·폐지 의심), 최근 2일에만 있는 회차는 new
#        ③ 그 요일 기록이 3일 미만이면 비슷한 요일끼리 묶어서(월~목 / 금 / 토 / 일·공휴일) ④ 10%·90% 시각(대부분 범위, '이때까지 가면 90% 탐')
HALF_LIFE = 14.0
MIN_DAYS = 3
GROUP = {"mon": "mth", "tue": "mth", "wed": "mth", "thu": "mth", "fri": "fri", "sat": "sat", "sun": "sh", "hol": "sh"}
GROUP_NAME = {"mth": "월~목", "fri": "금", "sat": "토", "sh": "일·공휴일"}


def wquant(vals, ws, q):
    """가중 분위수 (vals·ws 같은 길이)"""
    pairs = sorted(zip(vals, ws))
    tot = sum(w for _, w in pairs) or 1.0
    acc = 0.0
    for v, w in pairs:
        acc += w
        if acc >= q * tot - 1e-9:
            return v
    return pairs[-1][0]


def make_slots(byday, today):
    """byday: {날짜: [분...]} → 회차 목록 (같은 회차끼리 묶고 가중 중앙값·10/90% 계산)"""
    slots = []
    for ds in sorted(byday, key=lambda x: -len(byday[x])):  # 기록 많은 날부터 기준으로
        for t in sorted(byday[ds]):
            best = None
            for sl in slots:
                if ds in sl["d"]:
                    continue
                diff = abs(sl["t"] - t)
                if diff <= MATCH_MIN and (best is None or diff < abs(best["t"] - t)):
                    best = sl
            if best:
                best["d"][ds] = t
                best["t"] = statistics.median(best["d"].values())
            else:
                slots.append({"t": t, "d": {ds: t}})
    recent = set(sorted(byday)[-2:]) if len(byday) >= 3 else set()
    out = []
    for sl in slots:
        items = sorted(sl["d"].items())
        vals = [v for _, v in items]
        ws = [0.5 ** (max(0, (today - dt.date.fromisoformat(ds)).days) / HALF_LIFE) for ds, _ in items]
        e = wquant(vals, ws, 0.5)
        r = {"e": round(e, 1), "lo": min(vals), "hi": max(vals), "n": len(vals), "d": sl["d"]}
        if len(vals) >= 3:
            r["p10"] = round(wquant(vals, ws, 0.1), 1)
            r["p90"] = round(wquant(vals, ws, 0.9), 1)
        if recent:
            seen = set(sl["d"])
            if not (seen & recent) and len(seen) >= 2:
                r["old"] = 1
            elif seen <= recent and len(seen) == len(recent):
                r["new"] = 1
        out.append(r)
    out.sort(key=lambda x: x["e"])
    return out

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


RAW_OUT = "raw_out"   # v333: 원본 위치 기록 압축본(.json.gz) — 워크플로가 GitHub Releases(raw-YYYY-MM)에 올리고 저장소엔 안 넣어요


def compact(j, route):
    """원본 위치 기록 → 정류장 통과 기록(pass: [정류장순번, 분, (남은좌석)]) — 사이트·통계에 필요한 것만, 용량 수분의 1.
    원본은 raw_out/ 에 gzip으로 따로 떨어뜨려요."""
    log = j.get("log") or []
    os.makedirs(RAW_OUT, exist_ok=True)
    rp = os.path.join(RAW_OUT, f"{j.get('day')}__{route}.json.gz")
    with gzip.open(rp, "wt", encoding="utf-8") as f:
        json.dump(j, f, ensure_ascii=False, separators=(",", ":"))
    lg = sorted(log, key=lambda x: x[0])
    ps = sorted(passages(lg), key=lambda x: (x[1], x[0]))
    return {"day": j.get("day"), "route": route, "v": 2, "stations": j.get("stations") or [], "snaps": len(log),
            "pass": [[k, round(t, 1)] + ([st] if st is not None else []) for k, t, st in ps]}


def save_hist(p, c):
    """통과 기록을 history/<노선>/<날짜>.json.gz 로 (사이트는 history/를 안 읽어서 압축해도 돼요)"""
    with gzip.open(p, "wt", encoding="utf-8") as fo:
        json.dump(c, fo, ensure_ascii=False, separators=(",", ":"))


def load_hist(p):
    return json.load(gzip.open(p, "rt", encoding="utf-8")) if p.endswith(".gz") else json.load(open(p, encoding="utf-8"))


def compact_old(route, hdir):
    """예전 백업(<날짜>.json, 원본 log 또는 통과 기록) → <날짜>.json.gz 통과 기록. 원본은 raw_out으로. 이미 바꾼 날은 건너뛰어요"""
    n = 0
    for f in sorted(os.listdir(hdir)) if os.path.isdir(hdir) else []:
        if not f.endswith(".json"):
            continue
        p = os.path.join(hdir, f)
        try:
            j = json.load(open(p, encoding="utf-8"))
        except Exception:  # noqa: BLE001
            continue
        j.setdefault("day", f[:-5])
        c = j if "pass" in j else compact(j, route)
        save_hist(p + ".gz", c)
        os.remove(p)
        n += 1
    if n:
        print("통과 기록 형식으로 변환:", n, "일")
    return n


def archive(api, route, hdir):
    os.makedirs(hdir, exist_ok=True)
    today = dt.datetime.now(KST).date()
    got = 0
    d = GG_ROUTES.get(route) or SE_START.get(route) or START
    while d < today:  # 오늘은 아직 쌓이는 중이라 어제까지만
        p = os.path.join(hdir, f"{d}.json.gz")
        if not os.path.exists(p) and not os.path.exists(p[:-3]):
            try:
                j = fetch(api, "/history", day=str(d), route=route)  # v188: 노선별로 받아요(서울 노선도 D1 기록 포함)
                log = (j.get("log") or {}).get(route) or []
                st = (j.get("stations") or {}).get(route) or []
                if log or d < today - dt.timedelta(days=3):
                    save_hist(p, compact({"day": str(d), "route": route, "stations": st, "log": log}, route))
                    got += 1
                    print("백업", d, "기록", len(log))
            except Exception as e:  # noqa: BLE001
                print("백업 실패", d, e, file=sys.stderr)
        d += dt.timedelta(days=1)
    return got


def passages(log):
    """[[분, [[차량, 구간순번, 정차여부(, 남은좌석)], ...]], ...] → [(정류장순번, 분, 그 정류장을 떠난 뒤 남은 좌석 또는 None)]
    v332: 경기 광역버스는 4번째 값으로 남은 좌석 수(-1=모름)가 와요"""
    tracks = {}
    seats = {}
    for t, buses in log:
        for b in buses:
            v, sect, stop = b[0], b[1], b[2]
            tracks.setdefault(v, []).append((t, sect, stop))
            if len(b) > 3 and b[3] is not None and b[3] >= 0:
                seats[(v, t)] = b[3]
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
        # 정류장 k를 지난 뒤 처음 찍힌 좌석 수(= 그 정류장에서 탄 뒤 남은 좌석)
        for (trip, k), t in seen.items():
            st = None
            for (tt, s, f) in tr:
                if tt >= t and s >= k and (v, tt) in seats:
                    st = seats[(v, tt)]
                    break
            out.append((k, t, st))
    return out


def build_stats(hdir, sdir, route):
    files = sorted(f for f in os.listdir(hdir) if f.endswith(".json") or f.endswith(".json.gz")) if os.path.isdir(hdir) else []
    days = {}       # 날짜 → {정류장순번: [분, ...]}
    stations = {}
    raw = {f.split(".")[0]: load_hist(os.path.join(hdir, f)) for f in files}
    for ds, j in raw.items():
        for o, ars, nm in j.get("stations") or []:
            stations[o] = [o, ars, nm]
        d = dt.date.fromisoformat(ds)
        if "pass" in j:   # v333: 통과 기록 형식
            plist = [(p[0], p[1], p[2] if len(p) > 2 else None) for p in j["pass"]]
        else:             # 예전 원본 형식
            plist = passages(sorted(j.get("log") or [], key=lambda x: x[0]))
        for k, t, st in plist:
            # 0~3시 통과는 전날 운행(막차)으로 셈
            sd, tt = (d - dt.timedelta(days=1), t + 1440) if t < 180 else (d, t)
            days.setdefault(sd, []).append((k, tt, st))
    per = {}  # (cat, 정류장순번) → {날짜: [분...]}
    seatof = {}  # (정류장순번, 날짜, 분) → 남은 좌석
    for d, plist in days.items():
        c = cat_of(d)
        for k, t, st in plist:
            per.setdefault((c, k), {}).setdefault(str(d), []).append(round(t, 1))
            if st is not None:
                seatof[(k, str(d), round(t, 1))] = st
    os.makedirs(sdir, exist_ok=True)
    cat_days = {c: sorted({str(d) for d in days if cat_of(d) == c}) for c in CATS}
    today = dt.datetime.now(KST).date()
    pool = {}   # 기록이 적은 요일 → 비슷한 요일 묶음
    for c in CATS:
        if len(cat_days[c]) < MIN_DAYS:
            mates = [c2 for c2 in CATS if GROUP[c2] == GROUP[c]]
            pd = sorted({d for c2 in mates for d in cat_days[c2]})
            if len(pd) > len(cat_days[c]):
                pool[c] = {"g": GROUP_NAME[GROUP[c]], "cats": mates, "days": len(pd)}
    for o in sorted(stations):
        res = {}
        for c in CATS:
            if c in pool:
                byday = {}
                for c2 in pool[c]["cats"]:
                    byday.update(per.get((c2, o)) or {})
            else:
                byday = per.get((c, o)) or {}
            res[c] = make_slots(byday, today)
            for r in res[c]:   # v332: 좌석 — 그날 그 회차가 이 정류장을 떠날 때 남은 좌석 → 앉을 확률(좌석 1석 이상 남은 날 비율)
                sd = {ds: seatof[(o, ds, t)] for ds, t in r["d"].items() if (o, ds, t) in seatof}
                if sd:
                    vals = list(sd.values())
                    r["s"] = sd
                    r["sp"] = round(sum(1 for v in vals if v > 0) / len(vals), 2)
                    r["sm"] = statistics.median(vals)
        with open(os.path.join(sdir, f"{o}.json"), "w", encoding="utf-8") as f:
            json.dump({"route": route, "ord": o, "station": stations[o], "cats": res}, f, ensure_ascii=False, separators=(",", ":"))
    idx = {"route": route, "start": str(GG_ROUTES.get(route) or SE_START.get(route) or START), "updated": dt.datetime.now(KST).isoformat(timespec="minutes"),
           "days": cat_days, "pool": pool, "stations": [stations[o] for o in sorted(stations)],
           "note": "2분 간격 버스 위치 기록으로 정류장 통과 시각을 추정했어요(±1분 안팎). 예상 시각은 최근 기록에 더 큰 가중치를 준 중앙값이에요. 원본은 history/ 폴더에 날짜별로 전부 있어요."}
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
                compact_old(route, hdir)
                archive(a.api, route, hdir)
            build_stats(hdir, sdir, route)
        except Exception as e:   # 한 노선이 실패해도 나머지는 계속
            bad += 1
            print("실패:", route, e)
    if bad == len(routes):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
