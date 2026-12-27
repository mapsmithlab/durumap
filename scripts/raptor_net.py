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
from collections import Counter, defaultdict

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


# v705용: 이름만으로도 노선 순서를 따라 가장 자연스럽게 이어지는 좌표 조합을 찾아요(예전엔 이름이 전국에 여러 개면 노선을 통째로 놓쳤어요)
DIR = re.compile(r"\((?:동|서|남|북|중|상|하|상행|하행|종점|기점|시점|경유|미정차|가상|방면|[^)]{1,8}방[면향])\)$")

def name_keys(s):
    """이름 후보: 그대로 → 끝의 (남)·(북) 같은 방향 표시를 뺀 것 → 괄호를 통째로 뺀 것"""
    s = (s or "").strip()
    a = norm_name(s)
    b = norm_name(DIR.sub("", s))
    c = norm_name(re.sub(r"\([^)]*\)|\[[^\]]*\]", "", s))
    out = []
    for k in (a, b, c):
        if len(k) >= 2 and k not in out:
            out.append(k)
    return out

SKIP, BEAM = 4.0, 90   # 정류장 하나를 못 붙일 때의 벌점(km), 끝까지 들고 가는 후보 수

def match_route(L, S, byname):
    """노선 하나: 정류장 순서대로 이동 거리의 합이 가장 짧은 좌표 조합(비터비). L=[이름...] → [정류장키 또는 None...]"""
    n = len(L); states = []; back = []      # states: (비용, 후보키, 자기 노드 번호)
    for i, nm in enumerate(L):
        cand = []
        for q, k in enumerate(name_keys(nm)):
            if byname.get(k):
                cand = [(c, q * 0.3) for c in byname[k]]; break
        new = {}
        for cost, k, node in states:        # 이 정류장을 건너뛰기
            new[k] = (cost + SKIP, k, node)
        for c, pen in cand:
            best, bn = i * SKIP, None        # 여기서 새로 시작
            pc = S[c]
            for cost, k, node in states:
                d = km(S[k], pc)
                if k == c: d = 1.0           # 같은 정류장이 이어지면 조금 불리하게
                v = cost + d
                if v < best: best, bn = v, node
            best += pen
            o = new.get(c)
            if o is None or best < o[0]:
                back.append((bn, i, c)); new[c] = (best, c, len(back) - 1)
        states = sorted(new.values())[:BEAM]
    out = [None] * n
    if states:
        node = states[0][2]
        while node is not None:
            node, i, c = back[node]; out[i] = c
    # 앞뒤와 모두 30km 넘게 떨어진 외톨이는 버려요
    idx = [i for i in range(n) if out[i]]
    if len(idx) < 2:
        return [None] * n if n > 2 else out
    for a, i in enumerate(idx):
        nb = [out[idx[j]] for j in (a - 1, a + 1) if 0 <= j < len(idx)]
        if min(km(S[out[i]], S[q]) for q in nb) > 30:
            out[i] = None
    return out

def match_all(seqs, S):
    """seqs={노선:[(정류장ID, 이름)...]} → ({(노선,i):키}, 통계)"""
    byname = defaultdict(list)
    for k, (nm, y, x) in S.items():
        for q in name_keys(nm):
            byname[q].append(k)
    pos, memo = {}, {}
    for rid, L in seqs.items():
        t = tuple(nm for _, nm in L)
        if t not in memo: memo[t] = match_route(t, S, byname)
        for i, c in enumerate(memo[t]):
            if c: pos[(rid, i)] = c
    n1 = len(pos)
    # 같은 정류장ID는 같은 곳: 여러 노선의 결과를 모아 가장 많이 나온 자리로 빈칸을 채우고, 혼자 다른 곳에 붙은 것도 고쳐요
    vote = defaultdict(Counter)
    for (rid, i), c in pos.items(): vote[seqs[rid][i][0]][c] += 1
    top = {sid: v.most_common(1)[0] for sid, v in vote.items()}
    fix = add = 0
    for rid, L in seqs.items():
        for i, (sid, _) in enumerate(L):
            t = top.get(sid)
            if not t: continue
            c = pos.get((rid, i))
            if c is None:
                nb = [S[pos[(rid, j)]] for j in range(max(0, i - 4), min(len(L), i + 5)) if (rid, j) in pos]
                if not nb or min(km(S[t[0]], q) for q in nb) < 15: pos[(rid, i)] = t[0]; add += 1
            elif c != t[0] and t[1] >= 3 and vote[sid][c] * 3 <= t[1] and km(S[c], S[t[0]]) > 0.3:
                pos[(rid, i)] = t[0]; fix += 1
    return pos, {"노선순서로": n1, "같은ID로": add, "바로잡음": fix}


def main():
    if not STOPS_URL:
        raise SystemExit("STOPS_URL(전국 버스정류장 위치정보 파일 주소)가 필요해요")
    print("1) 노선별 경유정류장 받기", flush=True)
    rows = dump_routes()
    print("2) 정류장 좌표 읽기", flush=True)
    S = {}
    for u in STOPS_URL.split():          # 주소가 여러 개면 정류장 파일처럼 보이는 것이 나올 때까지 차례로
        print("  파일:", u.rsplit("/", 1)[-1], flush=True)
        try: S = load_stops(u)
        except Exception as e: print("  못 읽음:", str(e)[:100]); continue
        if len(S) > 100000: break
    if len(S) < 100000:
        raise SystemExit(f"정류장 좌표가 {len(S)}곳뿐이라 멈춰요(기존 파일은 그대로)")
    byid = {norm_id(k): k for k in S}
    routes = defaultdict(list)  # rte_id -> [(seq, sttn_id, sttn_nm, no, nm, mns)]
    for rid, seq, no, nm, sid, snm, sgg, mns in rows:
        routes[rid].append((int(seq), sid, snm, no, nm, mns))
    print(f"  노선 {len(routes):,}개", flush=True)

    # 3) 좌표 붙이기 — 정류장ID가 맞으면 그대로, 아니면 match_all
    pos, seqs, n_id, n_all, todo = {}, {}, 0, 0, {}
    for rid, L in routes.items():
        L.sort(); seqs[rid] = L; n_all += len(L)
        ids = [sid if sid in S else byid.get(norm_id(sid)) for (_, sid, *_r) in L]
        if ids and sum(1 for k in ids if k) >= len(ids) * 0.5:
            for q, k in enumerate(ids):
                if k: pos[(rid, q)] = k; n_id += 1
        todo[rid] = [(sid, snm) for (_, sid, snm, *_r) in L]
    P2, STAT = match_all(todo, S)
    for key, k in P2.items(): pos.setdefault(key, k)
    n_name = len(pos) - n_id
    print("  좌표 붙이기:", STAT, flush=True)

    # 4) 파일
    used = sorted({k for k in pos.values()})
    idx = {k: i for i, k in enumerate(used)}
    stops_out = [[k, S[k][0], S[k][1], S[k][2]] for k in used]
    routes_out, miss, mname = [], [], Counter()
    for rid, L in seqs.items():
        _, _, _, no, nm, mns = L[0]
        ids = []
        for i, (_, sid, snm, *_r) in enumerate(L):
            k = pos.get((rid, i))
            ids.append(idx[k] if k else -1)
            if not k:
                mname[snm] += 1
                if len(miss) < 60 and not (miss and miss[-1][0] == rid):   # 노선마다 하나씩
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
            "좌표비율": round((n_id + n_name) / max(1, n_all) * 100, 1), "붙인방법": STAT, "많이못붙인이름": mname.most_common(60), "못붙인표본": miss}
    with open(f"{OUT}/meta.json", "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)
    print(json.dumps({k: v for k, v in meta.items() if k not in ("못붙인표본", "많이못붙인이름")}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
