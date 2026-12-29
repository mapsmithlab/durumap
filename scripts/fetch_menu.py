#!/usr/bin/env python3
"""
연세대학교 공식 주간식단(https://www.yonsei.ac.kr/ysdiet/ytop/list.do)에서
신촌캠퍼스 식단을 하루 한 번 가져와 menu.json으로 저장합니다.

원칙
- 요청은 실행 1회당 식단 페이지 1번(+ robots.txt 1번). 실패 시 최대 2번만 재시도.
- robots.txt가 이 경로를 막으면 수집하지 않습니다.
- 수집이나 검증에 실패하면 기존 menu.json을 그대로 둡니다(덮어쓰지 않음).
- 원본 페이지에는 날짜가 없고 요일(월~일)만 있으므로, 수집 시점의 한국 시간 기준 주(월요일 시작)로
  날짜를 붙이고, 지난주와 내용이 같으면 '미확인'으로 표시합니다.

사용법
  python scripts/fetch_menu.py                      # 공식 홈페이지에서 수집
  python scripts/fetch_menu.py --from-json FILE     # 이미 추출한 weekData JSON으로 생성(테스트용)
  python scripts/fetch_menu.py --from-html FILE     # 저장해 둔 HTML로 생성(테스트용)
  옵션: --out menu.json  --now 2026-12-14T06:00  --no-archive  --archive-dir menu_archive

menu.json은 지금과 똑같은 형식으로 씁니다. 수집이 끝나면 같은 내용을
menu_archive/YYYY.json(연도별 영구 아카이브)과 menu_archive/index.json에도 쌓아요
(scripts/menu_archive.py). 아카이브가 실패해도 menu.json 갱신은 그대로 진행됩니다.
"""
import argparse, datetime as dt, hashlib, html, json, os, re, sys, tempfile, time
import urllib.request, urllib.robotparser

try:                       # 같은 scripts/ 폴더에 있는 아카이브 모듈
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import menu_archive
except Exception:  # noqa: BLE001 - 아카이브가 없어도 식단 갱신은 계속
    menu_archive = None

URL = "https://www.yonsei.ac.kr/ysdiet/ytop/list.do"
ROBOTS = "https://www.yonsei.ac.kr/robots.txt"
UA = "SinchonCampusMap-menu-bot/1.0 (+https://github.com/mapsmithlab/durumap; 1 request/day)"
KST = dt.timezone(dt.timedelta(hours=9))
MEALS = ("b", "l", "d")  # 조식, 중식, 석식
ARCHIVE_DIR = "menu_archive"


def log(*a):
    print("[menu]", *a, file=sys.stderr)


def fetch(url, tries=3):
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "ko"})
            with urllib.request.urlopen(req, timeout=25) as r:
                return r.read().decode(r.headers.get_content_charset() or "utf-8", "replace")
        except Exception as e:  # 네트워크 오류는 잠시 쉬었다 다시
            last = e
            log(f"요청 실패 {i + 1}/{tries}: {e}")
            if i < tries - 1:
                time.sleep(30 * (i + 1))
    raise RuntimeError(f"가져오기 실패: {last}")


def robots_ok():
    rp = urllib.robotparser.RobotFileParser()
    try:
        rp.parse(fetch(ROBOTS, tries=2).splitlines())
    except Exception as e:
        log(f"robots.txt 확인 불가({e}) - 보수적으로 계속 진행하지만 요청은 1회만 합니다")
        return True
    return rp.can_fetch(UA, URL)


def extract_weekdata(page):
    m = re.search(r"var\s+weekData\s*=\s*", page)
    if not m:
        raise ValueError("페이지에서 weekData를 찾지 못했어요(사이트 구조가 바뀌었을 수 있어요)")
    data, _ = json.JSONDecoder().raw_decode(page[m.end():])
    return data


def find_page_dates(page):
    """페이지 어딘가에 'YYYY.MM.DD' 같은 날짜가 있으면 찾아둡니다(있으면 주차 검증에 사용)."""
    out = set()
    for y, mo, d in re.findall(r"(20\d\d)[.\-/년]\s*(\d{1,2})[.\-/월]\s*(\d{1,2})", page):
        try:
            out.add(dt.date(int(y), int(mo), int(d)))
        except ValueError:
            pass
    return out


def clean(s):
    s = html.unescape(s or "").replace("\xa0", " ")
    s = re.sub(r"<br\s*/?>", "\n", s, flags=re.I)
    s = re.sub(r"<[^>]+>", "", s)
    s = re.sub(r"[ \t]+", " ", s)
    return re.sub(r"\n{3,}", "\n\n", s).strip()


HANGUL = re.compile(r"[가-힣]")


def split_name(raw):
    """'부대찌개\\nBudae Jjigae', '라면  Ramen' 같은 이름을 한글/영어로 나눕니다."""
    ko, en = [], []
    prev = None
    for line in clean(raw).split("\n"):
        line = line.strip()
        if not line:
            continue
        if HANGUL.search(line):
            m = re.match(r"^(.*[가-힣\)\]\*&][^A-Za-z]*?)\s+([A-Za-z(].*)$", line)
            if m and not HANGUL.search(m.group(2)):
                ko.append(m.group(1).strip()); en.append(m.group(2).strip())
            else:
                ko.append(line)
            prev = "ko"
        else:
            if prev == "en" and en:  # 영어 이름이 줄바꿈으로 끊긴 경우 이어 붙이기
                en[-1] = en[-1] + " " + line
            else:
                en.append(line)
            prev = "en"
    return ", ".join(ko), ", ".join(en)


def meals_of(flag, corner):
    flag = (flag or "").upper()
    got = [MEALS[i] for i, ch in enumerate(flag[:3]) if ch == "O"]
    if got:
        return got
    c = corner.replace("\n", "")
    if re.search(r"조식|아침", c):
        return ["b"]
    if re.search(r"석식|저녁", c):
        return ["d"]
    return ["l"]


def price_of(p):
    d = re.sub(r"[^\d]", "", p or "")
    return int(d) if d else None


def week_monday(now):
    d = now.astimezone(KST).date()
    return d - dt.timedelta(days=d.weekday())


def build(week, now, page_dates=frozenset()):
    if not isinstance(week, list) or len(week) != 7:
        raise ValueError(f"요일 데이터가 7개가 아니에요({len(week) if isinstance(week, list) else type(week)})")
    monday = week_monday(now)
    days = [monday + dt.timedelta(days=i) for i in range(7)]
    rest = {}
    total = 0
    for i, day in enumerate(week):
        for cls in ("sc", "kj"):  # sc = 신촌캠, kj = 국제캠(송도)
            camp = [c for c in day if c.get("cls") == cls]
            if not camp:
                continue
            for r in camp[0].get("refectory", []):
                key = re.sub(r"\(.*?\)", "", r.get("name", "")).strip()
                R = rest.setdefault(key, {"name": r.get("name", key), "campus": cls, "hours": clean(r.get("time")),
                                          "info": clean(r.get("info")), "days": {}})
                items = []
                for t in r.get("type") or []:
                    corner = clean(t.get("name")).replace("\n", " ")
                    for it in t.get("item") or []:
                        ko, en = split_name(it.get("name"))
                        if not ko and not en:
                            continue
                        items.append({"c": corner, "ko": ko, "en": en, "p": price_of(it.get("price")),
                                      "meal": meals_of(it.get("time"), corner)})
                if cls == "sc":
                    total += len(items)
                R["days"][days[i].isoformat()] = items
    # 방학 주간에는 한 식당(어울샘 하루 3개)만 올라오기도 해요. 예전엔 20개보다 적으면 오류로 보고 통째로 버려서 그 식당이 빠졌어요
    if total == 0:
        raise ValueError("신촌캠 메뉴가 하나도 없어요 - 아직 올라오지 않은 것으로 보고 저장하지 않아요")
    if total < 20:
        log(f"신촌캠 메뉴가 적어요({total}개) - 올라온 식당만 반영하고 나머지는 지금 것을 그대로 둬요")
    week_dates = set(days)
    verified = None
    note = ""
    if page_dates:
        verified = bool(page_dates & week_dates)
        if not verified:
            note = "페이지에 적힌 날짜가 이번 주와 맞지 않아요"
    return {
        "v": 2,
        "source": "연세대학교 공식 홈페이지 주간식단",
        "source_url": URL,
        "fetched_at": now.astimezone(KST).isoformat(timespec="minutes"),
        "week_start": monday.isoformat(),
        "verified": verified,
        "note": note,
        "count": total,
        "restaurants": rest,
    }


def content_hash(menu):
    """날짜와 상관없이 메뉴 내용만 비교하기 위한 지문"""
    rows = []
    for k in sorted(menu["restaurants"]):
        for d in sorted(menu["restaurants"][k]["days"]):
            rows.append([k, menu["restaurants"][k]["days"][d]])
    rows = [[k, items] for k, items in rows]
    return hashlib.sha256(json.dumps([r[1] for r in rows], ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def rest_hash(R):
    return hashlib.sha256(json.dumps([R["days"][d] for d in sorted(R["days"])], ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]


def archive_to(menu, adir):
    """menu.json 내용을 연도별 영구 아카이브에 쌓습니다(실패해도 식단 갱신은 계속)."""
    if menu_archive is None:
        log("menu_archive.py가 없어 아카이브는 건너뜁니다")
        return None
    try:
        return menu_archive.archive(menu, adir)
    except Exception as e:  # noqa: BLE001
        log(f"아카이브 실패(menu.json은 그대로 정상 저장): {e}")
        return None


def keep_old(new, old):
    """같은 주 안에서 학교 페이지가 어떤 식당만 갑자기 비면, 아까 받아 둔 그 식당 식단을 지우지 않습니다."""
    if not old or old.get("week_start") != new["week_start"]:
        return
    for k, O in (old.get("restaurants") or {}).items():
        if O.get("manual") or O.get("stale") or not any((O.get("days") or {}).values()):
            continue
        R = new["restaurants"].get(k)
        if R is None or not any(R["days"].values()):
            new["restaurants"][k] = json.loads(json.dumps(O))
            log(f"{k}: 이번에는 비어 있어서 아까 받은 식단을 그대로 둬요")
    new["count"] = sum(len(v) for r in new["restaurants"].values() if r.get("campus", "sc") == "sc" for v in r["days"].values())


def load_manual(path, monday):
    """식당에 붙은 식단표를 보고 직접 적은 식단(menu_manual.json)에서 이번 주 것만"""
    try:
        w = (json.load(open(path, encoding="utf-8")).get("weeks") or {}).get(monday.isoformat()) or {}
        return {k: v for k, v in w.items() if any((v.get("days") or {}).values())}
    except FileNotFoundError:
        return {}
    except Exception as e:  # noqa: BLE001 - 직접 적은 파일이 깨져도 자동 수집은 계속
        log(f"{path} 읽기 실패: {e}")
        return {}


def apply_manual(menu, manual, monday):
    """학교 페이지에 이번 주 식단이 없거나(빈칸) 지난주 그대로인 식당만 직접 적은 식단으로 채웁니다."""
    used = []
    days = [(monday + dt.timedelta(days=i)).isoformat() for i in range(7)]
    for k, m in manual.items():
        R = menu["restaurants"].get(k)
        if R and any(R["days"].values()) and not R.get("stale") and not R.get("manual"):
            continue   # 학교가 이번 주 것을 올렸으면 학교 것
        R = menu["restaurants"].setdefault(k, {"name": k, "campus": "sc", "hours": "", "info": ""})
        R["days"] = {d: list(m["days"].get(d) or []) for d in days}
        R.pop("stale", None)
        R["manual"] = m.get("src") or "식당 게시 식단표"
        for x in ("name", "hours", "info"):   # 식단표에 적힌 방학 운영시간 같은 것도 같이(학교 페이지에 그 식당이 아예 없을 때 빈칸이 되지 않게)
            if m.get(x):
                R[x] = m[x]
        used.append(k)
    if used:
        menu["source"] = "연세대학교 공식 홈페이지 주간식단 (" + ", ".join(f"{k}: {menu['restaurants'][k]['manual']}" for k in used) + ")"
        menu["count"] = sum(len(v) for r in menu["restaurants"].values() if r.get("campus", "sc") == "sc" for v in r["days"].values())
        menu["mh"] = hashlib.sha256(json.dumps([[k, menu["restaurants"][k]["days"]] for k in sorted(used)], ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]
        log("직접 적은 식단을 쓴 식당: " + ", ".join(used))
    return used


def base_from_old(old, now, monday):
    """학교 페이지에서 못 받았을 때 쓸 바탕: 같은 주면 지금 것 그대로, 새 주면 식당 정보만 남기고 빈칸"""
    if not old or not old.get("restaurants"):
        return None
    new = json.loads(json.dumps(old))
    if old.get("week_start") != monday.isoformat():
        new["prev"] = {"week_start": old.get("week_start"), "rh": old.get("rh") or {}}
        for R in new["restaurants"].values():
            R["days"] = {(monday + dt.timedelta(days=i)).isoformat(): [] for i in range(7)}
            R.pop("stale", None); R.pop("manual", None)
        new.pop("mh", None)
    new.update(week_start=monday.isoformat(), verified=None, note="", fetched_at=now.astimezone(KST).isoformat(timespec="minutes"))
    return new


def write_out(new, out):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(out)) or ".", suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(new, f, ensure_ascii=False, separators=(",", ":"))
    os.chmod(tmp, 0o644)
    os.replace(tmp, out)  # 끝까지 다 쓴 뒤에만 교체


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="menu.json")
    ap.add_argument("--from-json")
    ap.add_argument("--from-html")
    ap.add_argument("--now", help="테스트용 기준 시각(예: 2026-12-14T06:00)")
    ap.add_argument("--archive-dir", default=ARCHIVE_DIR, help="연도별 아카이브 폴더(기본 menu_archive)")
    ap.add_argument("--manual", default="menu_manual.json", help="직접 적은 식단 파일")
    ap.add_argument("--no-archive", action="store_true", help="아카이브를 만들지 않음")
    a = ap.parse_args()
    adir = None if a.no_archive else a.archive_dir
    now = dt.datetime.fromisoformat(a.now).replace(tzinfo=KST) if a.now else dt.datetime.now(KST)

    monday = week_monday(now)
    manual = load_manual(a.manual, monday)
    old = None
    if os.path.exists(a.out):
        try:
            old = json.load(open(a.out, encoding="utf-8"))
        except Exception:
            old = None

    try:
        if a.from_json:
            week, page_dates = json.load(open(a.from_json, encoding="utf-8")), set()
        else:
            if a.from_html:
                page = open(a.from_html, encoding="utf-8").read()
            else:
                if not robots_ok():
                    log("robots.txt가 이 페이지 수집을 허용하지 않아서 중단해요")
                    return 0
                page = fetch(URL)
            week, page_dates = extract_weekdata(page), find_page_dates(page)
        new = build(week, now, page_dates)
    except Exception as e:
        new = base_from_old(old, now, monday) if manual else None
        if new and apply_manual(new, manual, monday):
            if old.get("week_start") == new["week_start"] and old.get("mh") == new.get("mh"):
                log(f"학교 페이지에서 못 받았고({e}) 직접 적은 식단도 그대로예요 - 파일을 다시 쓰지 않아요")
                if adir:
                    archive_to(old, adir)
                return 0
            write_out(new, a.out)
            log(f"학교 페이지에서 못 받아서({e}) 직접 적은 식단만 저장했어요")
            if adir:
                archive_to(new, adir)
            return 0
        log(f"실패 - 기존 {a.out}는 그대로 둡니다: {e}")
        return 1

    keep_old(new, old)
    h = content_hash(new)
    new["hash"] = h
    # 식당별 지문: 새 주가 됐는데 특정 식당만 지난주 메뉴 그대로인지 확인하려고 저장
    rh = {k: rest_hash(v) for k, v in new["restaurants"].items()}
    new["rh"] = rh
    if old and old.get("week_start") == new["week_start"]:
        new["prev"] = old.get("prev")  # 같은 주 안에서는 '지난주 지문'을 그대로 유지
    elif old:
        new["prev"] = {"week_start": old.get("week_start"),
                       "rh": old.get("rh") or {k: rest_hash(v) for k, v in (old.get("restaurants") or {}).items()}}
    prev_rh = (new.get("prev") or {}).get("rh") or {}
    stale = []
    for k, R in new["restaurants"].items():
        if any(R["days"].values()) and prev_rh.get(k) == rh[k]:
            R["stale"] = True
            stale.append(k)
    if stale:
        log("지난주와 메뉴가 같은 식당(갱신 전일 수 있음): " + ", ".join(stale))
    used = apply_manual(new, manual, monday)
    if old and old.get("hash") == h and (not used or (old.get("week_start") == new["week_start"] and old.get("mh") == new.get("mh"))):
        if old.get("week_start") == new["week_start"]:
            # menu.json은 그대로 두지만, 아카이브는 몇 번을 돌려도 같은 결과가 되도록 한 번 더 맞춰 둡니다
            if adir:
                archive_to(old, adir)
            log("내용이 바뀌지 않았어요 - 파일을 다시 쓰지 않아요")
            return 0
        # 새 주가 시작됐는데 내용이 지난주와 똑같다 = 아직 갱신 전일 가능성이 큼
        new["verified"] = False
        new["note"] = "지난주와 메뉴가 완전히 같아서 이번 주 식단인지 확인되지 않았어요(학교 페이지가 아직 갱신 전일 수 있어요)"
        new["week_start"] = old.get("week_start")  # 날짜를 새 주로 옮기지 않음
        new["restaurants"] = old.get("restaurants")
        new["prev"] = old.get("prev")
        new["rh"] = old.get("rh")
        new["fetched_at"] = now.astimezone(KST).isoformat(timespec="minutes")

    write_out(new, a.out)
    log(f"저장 완료: {a.out} · 주 시작 {new['week_start']} · 메뉴 {new['count']}개 · 검증 {new['verified']}")
    if adir:
        archive_to(new, adir)  # menu.json을 쓴 다음, 같은 내용을 연도별 영구 아카이브에도 쌓기
    return 0


if __name__ == "__main__":
    sys.exit(main())
