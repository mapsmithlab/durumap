# -*- coding: utf-8 -*-
"""두루맵 v363용 — 전국 버스 노선망 파일 만들기(통합 길찾기 2단계: 정류장 좌표 이어 붙이기)

1) 서버 /rsdump 에서 노선별 경유정류장(국토교통부 자료, 좌표 없음)을 전부 받아요.
2) 「전국 버스정류장 위치정보」 파일(공공데이터포털, 정류장번호·이름·위도·경도)을 읽어요.
   공공데이터포털은 GitHub에서 막힐 수 있어서, 파일을 GitHub Release에 올리고 그 주소를 STOPS_URL로 줘요(csv 또는 zip).
3) 좌표 붙이기: ① 정류장ID가 같으면 그대로 ② ID가 안 맞으면 이름이 같은 후보 중에서
   이미 좌표가 붙은 앞뒤 정류장과 가장 가까운 것(길 건너편 정류장 구분) — 앞뒤로 여러 번 돌려 채워요.
4) net/stops.json  : [[정류장ID, 이름, 위도, 경도], ...]
   net/routes.json : [[노선ID, 노선번호, 노선이름, 교통수단코드, [정류장 순번(stops 안 위치), ...]], ...]  좌표 못 붙인 정류장은 -1
   net/meta.json   : 기준일, 개수, 좌표 붙은 비율(ID로·이름으로), 못 붙인 정류장 표본
환경변수: SERVER(기본 두루맵 서버), STOPS_URL(필수), OUT(기본 net)
외부 패키지 없이 돌아가요.
"""
import csv, io, json, math, os, re, sys, time, urllib.request, zipfile
from collections import defaultdict

SERVER = (os.environ.get("SERVER") or "https://yonseimap-bus.mapsmithlab.workers.dev").rstrip("/")
STOPS_URL = os.environ.get("STOPS_URL") or ""
OUT = os.environ.get("OUT") or "net"
UA = {"User-Agent": "durumap-net/1.0"}


def get(url, tries=4, timeout=120):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            print(f"  다시 시도 {i + 1}/{tries}: {str(e)[:120]}", flush=True)
            time.sleep(5 * (i + 1))
    raise SystemExit(f"받기 실패: {url[:80]}")


def dump_routes():
    rows, after, page = [], "", 0
    while True:
        j = json.loads(get(f"{SERVER}/rsdump?after={urllib.request.quote(after)}&lim=20000"))
        if not j.get("ok"):
            raise SystemExit(f"서버 오류: {j}")
        rows += j["rows"]; page += 1
        print(f"  노선 자료 {page}쪽: 누적 {len(rows):,}줄", flush=True)
        if not j["rows"] or not j.get("next") or j["next"] == after:
            break
        after = j["next"]
    return rows


def decode(b):
    for enc in ("utf-8-sig", "cp949", "euc-kr"):
        try:
            return b.decode(enc)
        except UnicodeDecodeError:
            pass
    return b.decode("utf-8", "replace")


def load_stops(url):
    raw = get(url, timeout=600)
    texts = []
    if raw[:2] == b"PK":
        z = zipfile.ZipFile(io.BytesIO(raw))
        for n in z.namelist():
            if n.lower().endswith((".csv", ".txt")):
                texts.append(decode(z.read(n)))
    else:
        texts.append(decode(raw))
    out = {}
    for t in texts:
        rd = csv.reader(io.StringIO(t))
        head = [h.strip() for h in next(rd)]
        def col(*keys):
            for i, h in enumerate(head):
                hh = h.replace(" ", "").lower()
                if any(k in hh for k in keys):
                    return i
            return None
        ci, cn, cy, cx = col("정류장번호", "정류소번호", "정류장id", "정류소id", "nodeid", "sttn_id"), col("정류장명", "정류소명", "nodenm", "sttn_nm"), col("위도", "lat", "gpslati"), col("경도", "lon", "lng", "gpslong")
        if None in (ci, cn, cy, cx):
            print("  열 이름을 못 찾았어요:", head[:12]); continue
        for r in rd:
            try:
                y, x = float(r[cy]), float(r[cx])
            except (ValueError, IndexError):
                continue
            if not (33 < y < 39 and 124 < x < 132):
                continue
            out[r[ci].strip()] = (r[cn].strip(), round(y, 6), round(x, 6))
    print(f"  정류장 좌표 {len(out):,}곳", flush=True)
    return out


def norm_name(s):
    return re.sub(r"[\s().·\-_,]|\[.*?\]", "", s or "")


def norm_id(s):
    return re.sub(r"[^0-9A-Za-z]", "", s or "").upper()


def km(a, b):
    return math.hypot((a[1] - b[1]) * 111.0, (a[2] - b[2]) * 88.2)


def main():
    if not STOPS_URL:
        raise SystemExit("STOPS_URL(전국 버스정류장 위치정보 파일 주소)가 필요해요")
    print("1) 노선별 경유정류장 받기", flush=True)
    rows = dump_routes()
    print("2) 정류장 좌표 읽기", flush=True)
    S = load_stops(STOPS_URL)
    byid = {norm_id(k): k for k in S}
    byname = defaultdict(list)
    for k, (nm, y, x) in S.items():
        byname[norm_name(nm)].append(k)

    routes = defaultdict(list)  # rte_id -> [(seq, sttn_id, sttn_nm, no, nm, mns)]
    for rid, seq, no, nm, sid, snm, sgg, mns in rows:
        routes[rid].append((int(seq), sid, snm, no, nm, mns))
    print(f"  노선 {len(routes):,}개", flush=True)

    # 3) 좌표 붙이기
    pos = {}  # (rid, i) -> stop key
    n_id = n_name = n_all = 0
    seqs = {}
    for rid, L in routes.items():
        L.sort(); seqs[rid] = L
        for i, (_, sid, snm, *_r) in enumerate(L):
            n_all += 1
            k = sid if sid in S else byid.get(norm_id(sid))
            if k:
                pos[(rid, i)] = k; n_id += 1
    for _ in range(4):  # 이름 + 앞뒤 정류장 거리로 채우기
        added = 0
        for rid, L in seqs.items():
            for i, (_, sid, snm, *_r) in enumerate(L):
                if (rid, i) in pos:
                    continue
                cand = byname.get(norm_name(snm)) or []
                if not cand:
                    continue
                nb = [S[pos[(rid, j)]] for j in (i - 1, i + 1, i - 2, i + 2) if (rid, j) in pos]
                if not nb:
                    if len(cand) == 1:
                        pos[(rid, i)] = cand[0]; n_name += 1; added += 1
                    continue
                best = min(cand, key=lambda k: min(km(S[k], q) for q in nb))
                if min(km(S[best], q) for q in nb) < 5:   # 앞뒤 정류장에서 5km 안쪽일 때만
                    pos[(rid, i)] = best; n_name += 1; added += 1
        if not added:
            break

    # 4) 파일
    used = sorted({k for k in pos.values()})
    idx = {k: i for i, k in enumerate(used)}
    stops_out = [[k, S[k][0], S[k][1], S[k][2]] for k in used]
    routes_out, miss = [], []
    for rid, L in seqs.items():
        _, _, _, no, nm, mns = L[0]
        ids = []
        for i, (_, sid, snm, *_r) in enumerate(L):
            k = pos.get((rid, i))
            ids.append(idx[k] if k else -1)
            if not k and len(miss) < 60:
                miss.append([rid, no, sid, snm])
        routes_out.append([rid, no, nm, mns, ids])
    os.makedirs(OUT, exist_ok=True)
    with open(f"{OUT}/stops.json", "w", encoding="utf-8") as f:
        json.dump(stops_out, f, ensure_ascii=False, separators=(",", ":"))
    with open(f"{OUT}/routes.json", "w", encoding="utf-8") as f:
        json.dump(routes_out, f, ensure_ascii=False, separators=(",", ":"))
    meta = {"made": time.strftime("%Y-%m-%d %H:%M", time.gmtime(time.time() + 9 * 3600)), "기준일": "2026-06-01",
            "노선": len(routes_out), "정류장": len(stops_out), "경유줄": n_all,
            "좌표_ID로": n_id, "좌표_이름으로": n_name, "좌표_못붙임": n_all - n_id - n_name,
            "좌표비율": round((n_id + n_name) / max(1, n_all) * 100, 1), "못붙인표본": miss}
    with open(f"{OUT}/meta.json", "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)
    print(json.dumps({k: v for k, v in meta.items() if k != "못붙인표본"}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
