# v377용 — 소상공인시장진흥공단 상가(상권)정보 → 서버(D1 st_poi)
# - 공공데이터포털 파일(전국 시도별 CSV 묶음 zip, 분기 갱신)을 GitHub Release에 올린 주소(STORE_URL)에서 받아요
# - 1,000곳씩 POST /storeup (헤더 X-Admin-Key = GitHub Secret ADMIN_KEY) → 다 올리면 /storeclean 으로 예전 분기 줄을 지워요
# - 화면에 보여주고 검색하는 데만 써요. OpenStreetMap에 옮겨 넣지 않아요(라이선스가 달라요)
# 환경변수: STORE_URL(필수) · ADMIN_KEY(필수) · BUS_API(기본 서버 주소) · QUARTER(예: 2026Q3, 비우면 파일 이름의 연월로) · SIDO(예: 서울,경기 — 비우면 전국)
import csv
import io
import json
import os
import re
import sys
import time
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor

API = os.environ.get("BUS_API", "https://yonseimap-bus.mapsmithlab.workers.dev").rstrip("/")
KEY = os.environ.get("ADMIN_KEY", "")
URL = os.environ.get("STORE_URL", "")
SIDO = [x.strip() for x in os.environ.get("SIDO", "").split(",") if x.strip()]
BATCH = 1000


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": "durumap-store/1.0"})
    with urllib.request.urlopen(req, timeout=600) as r:
        return r.read()


def decode(b):
    for enc in ("utf-8-sig", "cp949", "euc-kr"):
        try:
            return b.decode(enc)
        except UnicodeDecodeError:
            continue
    return b.decode("utf-8", "replace")


def files(raw, name):
    """zip이면 안의 csv들, 아니면 그 자체"""
    if raw[:2] == b"PK":
        z = zipfile.ZipFile(io.BytesIO(raw))
        for n in z.namelist():
            if n.lower().endswith(".csv"):
                try:
                    nn = n.encode("cp437").decode("cp949")   # 윈도우에서 만든 zip의 한글 파일 이름
                except Exception:  # noqa: BLE001
                    nn = n
                yield nn, z.read(n)
    else:
        yield name, raw


def quarter_of(names):
    q = os.environ.get("QUARTER", "").strip()
    if re.fullmatch(r"\d{4}Q[1-4]", q):
        return q
    for n in names:
        m = re.search(r"(20\d{2})(0[1-9]|1[0-2])", n)
        if m:
            return f"{m.group(1)}Q{(int(m.group(2)) - 1) // 3 + 1}"
    t = time.gmtime()
    return f"{t.tm_year}Q{(t.tm_mon - 1) // 3 + 1}"


def col(h, *names):
    for n in names:
        if n in h:
            return h.index(n)
    return -1


def rows_of(text):
    rd = csv.reader(io.StringIO(text))
    h = [x.strip() for x in next(rd)]
    I = {
        "id": col(h, "상가업소번호"), "nm": col(h, "상호명"), "br": col(h, "지점명"),
        "c1": col(h, "상권업종대분류명"), "c3": col(h, "상권업종소분류명"),
        "fl": col(h, "층정보"), "ad": col(h, "도로명주소"), "sd": col(h, "시도명"),
        "x": col(h, "경도"), "y": col(h, "위도"),
    }
    if min(I["id"], I["nm"], I["x"], I["y"]) < 0:
        print("  ⚠️ 열 이름이 예상과 달라요:", h[:12])
        return
    g = lambda r, k: (r[I[k]].strip() if I[k] >= 0 and I[k] < len(r) else "")
    for r in rd:
        try:
            y, x = float(g(r, "y")), float(g(r, "x"))
        except ValueError:
            continue
        if SIDO and not any(s in g(r, "sd") for s in SIDO):
            continue
        nm = g(r, "nm")
        br = g(r, "br")
        if br and br not in nm:
            nm = f"{nm} {br}"
        yield [g(r, "id"), nm, g(r, "c1"), g(r, "c3"), g(r, "fl"), g(r, "ad"), round(y, 6), round(x, 6)]


def post(path, body):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else b"{}"
    for i in range(5):
        try:
            req = urllib.request.Request(API + path, data=data, method="POST",
                                         headers={"Content-Type": "application/json", "X-Admin-Key": KEY, "User-Agent": "durumap-store/1.0"})
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.loads(r.read().decode("utf-8"))
        except Exception as e:  # noqa: BLE001
            print(f"  다시 시도 {i + 1}: {e}")
            time.sleep(3 * (i + 1))
    raise SystemExit("서버에 올리지 못했어요")


def main():
    if not URL or not KEY:
        sys.exit("STORE_URL 과 ADMIN_KEY(GitHub Secret)가 필요해요")
    raw = fetch(URL)
    fl = list(files(raw, URL.rsplit("/", 1)[-1]))
    q = quarter_of([n for n, _ in fl])
    print(f"분기 {q} · 파일 {len(fl)}개" + (f" · 시도 {SIDO}" if SIDO else " · 전국"))
    total = 0
    with ThreadPoolExecutor(max_workers=4) as ex:
        for n, b in fl:
            buf, futs, cnt = [], [], 0
            for row in rows_of(decode(b)):
                buf.append(row)
                if len(buf) >= BATCH:
                    futs.append(ex.submit(post, "/storeup", {"q": q, "rows": buf}))
                    buf = []
            if buf:
                futs.append(ex.submit(post, "/storeup", {"q": q, "rows": buf}))
            for f in futs:
                cnt += (f.result() or {}).get("n", 0)
            total += cnt
            print(f"  {n}: {cnt:,}곳")
    print(f"올린 곳 {total:,}")
    if SIDO:
        print("시도를 골라 올린 경우엔 예전 분기 정리를 건너뛰어요(다른 시도 데이터가 지워지지 않게)")
        return
    for i in range(2000):
        r = post(f"/storeclean?q={q}", None)
        if not r.get("left"):
            print("예전 분기 정리 끝")
            break
        if i % 20 == 0:
            print(f"  정리 중… 남은 {r.get('left'):,}")


if __name__ == "__main__":
    main()
