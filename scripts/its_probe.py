"""v411용: 국가교통정보센터(ITS) 파일 구조 살펴보기 — 한 번만 돌려서 로그를 보는 용도예요(저장소에 아무것도 안 남겨요).

1) 교통소통정보 5분 속도 파일(어제 날짜) → zip 안 파일 목록, 첫 줄들, 글자 인코딩
2) 표준노드링크 zip → 파일 목록, 좌표계(.prj), 링크 속성 칸 이름과 첫 레코드
3) 표준노드링크 목록 페이지에서 최신 파일 번호(DF_###) 찾기 시도

사용법: python scripts/its_probe.py [--day 20261218] [--nodelink DF_224]
"""
import argparse, datetime as dt, io, os, re, sys, tempfile, urllib.request, zipfile

UA = {"User-Agent": "Mozilla/5.0 (durumap probe; +https://durumap.com)"}
TRAFFIC = "https://its.go.kr/opendata/fileDownload/traffic/{y}/{d}_5Min.zip"
NODELINK = "https://its.go.kr/opendata/nodelinkFileSDownload/{df}/0"
LIST_PAGES = ["https://its.go.kr/opendata/opendataList?service=nodelink", "https://its.go.kr/opendata/opendataList?service=nodeLink",
              "https://its.go.kr/opendata/opendataList?service=standardNodeLink"]


def get(url, path):
    print("받는 중:", url, flush=True)
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=600) as r, open(path, "wb") as f:
        print("  응답:", r.status, r.headers.get("Content-Type"), r.headers.get("Content-Disposition"), r.headers.get("Content-Length"), flush=True)
        n = 0
        while True:
            b = r.read(1 << 20)
            if not b:
                break
            f.write(b)
            n += len(b)
    print(f"  받은 크기: {n / 1e6:.1f} MB", flush=True)
    return n


def peek_text(zf, name, lines=6):
    with zf.open(name) as f:
        raw = f.read(4000)
    for enc in ("utf-8-sig", "cp949", "euc-kr"):
        try:
            t = raw.decode(enc)
            print(f"  [{name}] 인코딩 {enc} · 첫 줄들:")
            for ln in t.splitlines()[:lines]:
                print("   |", ln[:200])
            return
        except UnicodeDecodeError:
            continue
    print("  (글자로 읽을 수 없음)", raw[:80])


def probe_traffic(day, tmp):
    p = os.path.join(tmp, "t.zip")
    try:
        get(TRAFFIC.format(y=day[:4], d=day), p)
        zf = zipfile.ZipFile(p)
    except Exception as e:  # noqa: BLE001
        print("교통소통정보 실패:", e)
        return
    infos = zf.infolist()
    print(f"교통소통정보 zip 안 파일 {len(infos)}개")
    for i in infos[:12]:
        print(f"  - {i.filename} ({i.file_size / 1e6:.1f} MB)")
    for i in infos[:2]:
        if not i.is_dir():
            if i.filename.lower().endswith(".zip"):   # 압축 안에 압축
                inner = zipfile.ZipFile(io.BytesIO(zf.read(i.filename)))
                print("  (안쪽 zip)", [x.filename for x in inner.infolist()[:5]])
                for j in inner.infolist()[:1]:
                    peek_text(inner, j.filename)
            else:
                peek_text(zf, i.filename)
    os.remove(p)


def probe_nodelink(df, tmp):
    p = os.path.join(tmp, "n.zip")
    try:
        get(NODELINK.format(df=df), p)
        zf = zipfile.ZipFile(p)
    except Exception as e:  # noqa: BLE001
        print("표준노드링크 실패:", e)
        return
    names = [i.filename for i in zf.infolist()]
    print(f"표준노드링크 zip 안 파일 {len(names)}개")
    for i in zf.infolist()[:30]:
        print(f"  - {i.filename} ({i.file_size / 1e6:.1f} MB)")
    for n in names:
        if n.lower().endswith(".prj"):
            print("  좌표계", n, ":", zf.read(n).decode("utf-8", "replace")[:300])
    try:
        import shapefile  # pyshp
    except ImportError:
        print("pyshp 없음 — dbf는 못 봐요")
        return
    for base in sorted({n[:-4] for n in names if n.lower().endswith(".shp")}):
        try:
            shp, dbf = zf.read(base + ".shp"), zf.read(base + ".dbf")
            shx = zf.read(base + ".shx") if base + ".shx" in names else None
            for enc in ("cp949", "utf-8"):
                try:
                    r = shapefile.Reader(shp=io.BytesIO(shp), dbf=io.BytesIO(dbf), shx=io.BytesIO(shx) if shx else None, encoding=enc)
                    rec0 = r.record(0)
                    break
                except Exception:  # noqa: BLE001
                    continue
            print(f"  [{base}] 도형 {r.shapeTypeName} · {len(r)}개 · 인코딩 {enc}")
            print("    칸:", [f[0] for f in r.fields[1:]])
            print("    첫 레코드:", list(rec0)[:20])
            s0 = r.shape(0)
            print("    첫 도형 점 3개:", s0.points[:3], "· 전체 범위:", [round(x) for x in r.bbox])
        except Exception as e:  # noqa: BLE001
            print("  ", base, "읽기 실패:", e)
    os.remove(p)


def probe_list():
    for u in LIST_PAGES:
        try:
            t = urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=60).read().decode("utf-8", "replace")
            ids = re.findall(r"nodelinkFileSDownload/(DF_\d+)/(\d+)", t)
            names = re.findall(r"\[(\d{4}-\d{2}-\d{2})\]NODELINKDATA", t)
            print("목록 페이지", u, "→ 파일 번호", ids[:6], "· 날짜", names[:6])
            if ids:
                return
        except Exception as e:  # noqa: BLE001
            print("목록 페이지 실패", u, e)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--day", default=(dt.datetime.utcnow() + dt.timedelta(hours=9) - dt.timedelta(days=1)).strftime("%Y%m%d"))
    ap.add_argument("--nodelink", default="DF_224")
    a = ap.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        probe_list()
        probe_nodelink(a.nodelink, tmp)
        probe_traffic(a.day, tmp)


if __name__ == "__main__":
    main()
