"""OSM(Overpass)에서 지도 영역의 최신 데이터를 받아 data.json을 다시 만듭니다.

- --check 모드: OSM API에 "마지막 갱신 이후 이 범위에서 저장된 수정(changeset)이 있나?"만 물어봐요(몇 KB).
  있을 때만 Overpass에서 전체 데이터(약 17MB)를 받아요. 15분마다 돌려도 서버에 부담이 거의 없어요.
- 모드 없이 실행하면 무조건 전체를 받아요(하루 1번 + 수동 실행). 지운 지물까지 확실히 정리돼요.
- 받기 실패, 데이터가 잘린 경우(remark), 지물 수가 기존보다 크게 줄어든 경우, 지금 지도보다 옛 자료인 경우에는 기존 data.json을 그대로 둡니다.
- 새 data.json을 덮어쓰기 **전에** 이전 파일과 비교해 새로 생긴/없어진/이름이 바뀐 곳을 poi_changelog.json에 남기고,
  그 달 스냅샷(snapshots/YYYY-MM/)이 없으면 만들어 둡니다(poi_changelog.py).
- 사용법: python scripts/update_osm.py --out data.json
"""
import argparse, json, os, subprocess, sys, tempfile, time, urllib.parse, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

CAMPS = {
    # 남,서,북,동 · 캠퍼스 경계 OSM id
    "sinchon": {"bbox": "37.5498,126.9191,37.5825,126.9535", "campus": "relation/18619603", "extra": "rel(18619603);"},
    "songdo": {"bbox": "37.366,126.648,37.400,126.692", "campus": "way/314908138", "extra": 'rel["amenity"="university"];'},
}
BBOX = CAMPS["sinchon"]["bbox"]
CAMPUS_ID = CAMPS["sinchon"]["campus"]


def make_query(c):
    return f"""[out:json][timeout:240][maxsize:536870912][bbox:{c['bbox']}];
(
  node[~"."~"."];
  way;
  rel[type=multipolygon];
  {c['extra']}
);
out geom;"""


QUERY = make_query(CAMPS["sinchon"])
SERVERS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
UA = "SinchonCampusMap-osm-bot/1.2 (+https://github.com/mapsmithlab/durumap; change check every 15 min, full download only on change)"
CHANGESETS = "https://api.openstreetmap.org/api/0.6/changesets"


def base_ts(t):
    """'2026-12-28T05:40:34Z' → 초. 못 읽으면 None"""
    import calendar
    try:
        return calendar.timegm(time.strptime(str(t)[:19], "%Y-%m-%dT%H:%M:%S"))
    except ValueError:
        return None


def known_base(path):
    """지금 data.json이 만들어진 OSM 기준 시각(없으면 None)"""
    try:
        return (json.load(open(path, encoding="utf-8")).get("meta") or {}).get("osm_base")
    except Exception:  # noqa: BLE001
        return None


def stale_why(new, old):
    """2026.12.28: 예비 서버가 일주일 전 자료를 줘서 강의실이 통째로 사라졌던 일 → 지금 것보다 옛날이거나 3시간 넘게 뒤처진 자료는 안 받아요"""
    n, o = base_ts(new), base_ts(old)
    if n is None:
        return "기준 시각이 없어요"
    if o is not None and n < o:
        return f"지금 지도({old})보다 옛 자료예요({new})"
    if time.time() - n > 3 * 3600:
        return f"3시간 넘게 뒤처진 자료예요({new})"
    return ""


def fetch(old_base=None):
    """v73: 서버 4곳을 돌아가며 시도. 한 번에 최대 4분, 실패하면 짧게 쉬고 다음 서버로.
    (예전엔 2곳 × 5분 대기 + 1~3분 휴식이라 20분 제한에 걸려 통째로 취소되곤 했어요)"""
    body = urllib.parse.urlencode({"data": QUERY}).encode()
    last = None
    t0 = time.time()
    for i in range(6):
        if time.time() - t0 > 14 * 60:
            break
        url = SERVERS[i % len(SERVERS)]
        try:
            print(f"[시도 {i+1}] {url} 요청…", flush=True)
            req = urllib.request.Request(url, data=body, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=240) as r:
                raw = r.read()
            d = json.loads(raw)
            if d.get("remark"):
                raise RuntimeError("Overpass remark: " + d["remark"][:200])
            if len(d.get("elements", [])) < 200:
                raise RuntimeError(f"요소가 너무 적어요({len(d.get('elements', []))}개) — 잘린 응답으로 봐요")
            why = stale_why(d.get("osm3s", {}).get("timestamp_osm_base"), old_base)
            if why:
                raise RuntimeError(why + " — 다음 서버로")
            print(f"[시도 {i+1}] 성공 · {len(raw)//1024} KB", flush=True)
            return raw, d
        except Exception as e:  # noqa: BLE001
            last = e
            msg = str(e)
            if hasattr(e, "code"):
                msg = f"HTTP {e.code} {msg}"
            print(f"[시도 {i+1}] {url} 실패: {msg}", file=sys.stderr, flush=True)
            time.sleep(15 if i < 3 else 45)
    raise RuntimeError(f"Overpass에서 받지 못했어요: {last}")


def load_state(path):
    try:
        return json.load(open(path, encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}


def changed_since(ts):
    """ts(ISO, UTC) 이후 지도 범위에서 닫힌/진행 중인 changeset이 있으면 그 목록을 돌려줘요."""
    import xml.etree.ElementTree as ET
    s_, w, n, e = BBOX.split(",")
    q = urllib.parse.urlencode({"bbox": f"{w},{s_},{e},{n}", "time": ts})
    req = urllib.request.Request(f"{CHANGESETS}?{q}", headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=60) as r:
        root = ET.fromstring(r.read())
    out = []
    for c in root.findall("changeset"):
        t = c.get("closed_at") or "9999"  # 아직 열린 changeset은 '방금 바뀜'으로 봐요
        if t > ts:
            out.append((c.get("id"), c.get("user"), c.get("closed_at") or "진행 중"))
    return out


def set_output(k, v):
    f = os.environ.get("GITHUB_OUTPUT")
    if f:
        with open(f, "a") as fo:
            fo.write(f"{k}={v}\n")


def stats(path):
    d = json.load(open(path, encoding="utf-8"))
    F = d["features"]
    c = lambda f: sum(1 for x in F if f(x["properties"]))
    return {
        "all": len(F),
        "campus": c(lambda p: p.get("id") == CAMPUS_ID),
        "building": c(lambda p: "building" in p),
        "highway": c(lambda p: "highway" in p),
        "tree": c(lambda p: p.get("natural") == "tree"),
        "lamp": c(lambda p: p.get("highway") == "street_lamp"),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="data.json")
    ap.add_argument("--from-raw", help="테스트용: Overpass 결과 파일을 직접 사용")
    ap.add_argument("--state", default="osm_state.json", help="마지막으로 받은 OSM 기준 시각 기록")
    ap.add_argument("--check", action="store_true", help="바뀐 게 있을 때만 전체 받기")
    ap.add_argument("--campus", default="sinchon", choices=sorted(CAMPS))
    ap.add_argument("--changelog", help="POI 변동 기록 파일 (기본: data.json 옆 poi_changelog.json)")
    ap.add_argument("--snapshots", help="월별 스냅샷 폴더 (기본: data.json 옆 snapshots/)")
    ap.add_argument("--no-changelog", action="store_true", help="변동 기록·스냅샷을 만들지 않음")
    a = ap.parse_args()
    global BBOX, CAMPUS_ID, QUERY
    BBOX, CAMPUS_ID, QUERY = CAMPS[a.campus]["bbox"], CAMPS[a.campus]["campus"], make_query(CAMPS[a.campus])
    print("캠퍼스:", a.campus)
    st = load_state(a.state)
    if a.check:
        base = st.get("osm_base")
        if not base or not os.path.exists(a.out):
            print("기록이 없어서 전체를 받아요")
        else:
            try:
                cs = changed_since(base)
            except Exception as e:  # noqa: BLE001
                print("변경 확인 실패(다음에 다시 확인해요):", e, file=sys.stderr)
                set_output("full", "false")
                return 0
            if not cs:
                print(f"{base} 이후 변경 없음 → 건너뛰어요")
                set_output("full", "false")
                return 0
            print(f"변경 {len(cs)}건 발견:", cs[:10])
    set_output("full", "true")
    try:
        if a.from_raw:
            raw = open(a.from_raw, "rb").read(); d = json.loads(raw)
        else:
            raw, d = fetch(known_base(a.out))
        osm_time = d.get("osm3s", {}).get("timestamp_osm_base", "?")
        print("OSM 기준 시각:", osm_time, "· 요소", len(d.get("elements", [])))
        with tempfile.TemporaryDirectory() as td:
            rp, np_ = os.path.join(td, "raw.json"), os.path.join(td, "data.json")
            open(rp, "wb").write(raw)
            subprocess.run([sys.executable, os.path.join(HERE, "conv.py"), rp, np_], check=True)
            dd = json.load(open(np_, encoding="utf-8"))
            dd["meta"] = {"osm_base": osm_time, "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "source": "OpenStreetMap (ODbL)"}
            with open(np_, "w", encoding="utf-8") as fo:
                json.dump(dd, fo, ensure_ascii=False, separators=(",", ":"))
            new = stats(np_)
            print("새 데이터:", new)
            if os.path.exists(a.out):
                old = stats(a.out)
                print("기존 데이터:", old)
                for k in ("all", "building", "highway"):
                    if old[k] and new[k] < old[k] * 0.85:
                        raise RuntimeError(f"{k} 수가 너무 많이 줄었어요 ({old[k]} → {new[k]}). 잘린 데이터일 수 있어 덮어쓰지 않아요.")
            if not new["campus"]:
                raise RuntimeError("캠퍼스 경계(relation)가 없어요. 덮어쓰지 않아요.")
            # 덮어쓰기 전에 이전 파일과 비교해 변동 기록 + 그 달 스냅샷 (실패해도 지도 갱신은 계속)
            if not a.no_changelog:
                outdir = os.path.dirname(os.path.abspath(a.out)) or "."
                logp = a.changelog or os.path.join(outdir, "poi_changelog.json")
                snapd = a.snapshots or os.path.join(outdir, "snapshots")
                try:
                    import poi_changelog
                    r = poi_changelog.record(a.out, dd, logp, snapd, a.campus)
                    print("변동 기록:", r)
                except Exception as e:  # noqa: BLE001
                    print("변동 기록은 건너뜀(지도는 그대로 갱신):", e, file=sys.stderr)
            del dd
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(a.out)) or ".", suffix=".json")
            os.close(fd)
            with open(np_, "rb") as fi, open(tmp, "wb") as fo:
                fo.write(fi.read())
            os.chmod(tmp, 0o644)
            os.replace(tmp, a.out)
        if osm_time != "?":
            json.dump({"osm_base": osm_time, "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, open(a.state, "w"))
        print("data.json 갱신 완료")
        return 0
    except Exception as e:  # noqa: BLE001
        print("실패, 기존 data.json 유지:", e, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
