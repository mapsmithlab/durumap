#!/usr/bin/env python3
"""menu.json의 학식 식단을 연도별 영구 아카이브(menu_archive/)로 쌓는 모듈.

menu.json은 건드리지 않고(형식·동작 그대로), 아래 두 파일만 갱신합니다.

  menu_archive/YYYY.json   그 해 모든 날짜의 식단
    {"v":1,"year":"2026","updated_at":"2026-12-14T06:00+09:00",
     "source":"연세대학교 공식 홈페이지 주간식단",
     "source_url":"https://www.yonsei.ac.kr/ysdiet/ytop/list.do",
     "cafeterias":{"맛나샘":{"name":"맛나샘","campus":"sc","hours":"...","info":"..."}, ...},
     "days":{
       "2026-12-07":{
         "sc":{
           "맛나샘":{"meals":{
             "b":[{"c":"아침 (조식)","ko":"부대찌개","en":"Budae Jjigae","p":1000,"meal":["b"]}, ...],
             "l":[...], "d":[...]}}
         },
         "kj":{...}
       }
     }}

  menu_archive/index.json  연도 목록·일수 요약 (화면에서 필요할 때만 부르는 용도)
    {"v":1,"years":["2026"],"updated_at":"...","days_count":7,"items_count":241,
     "by_year":{"2026":{"days":7,"items":241}}}

원칙
- 항목 모양(c/ko/en/p/meal)은 menu.json과 똑같아서, 나중에 화면에서 그대로 그릴 수 있어요.
- 같은 날짜·식당·끼니를 몇 번 다시 수집해도 항목이 늘어나지 않습니다(같은 자리에 덮어쓰기).
- 지난 기록은 지우지 않습니다. 메뉴가 없는 날(빈 목록)은 기록하지도, 지우지도 않습니다.
- 학교 페이지가 아직 갱신 전이라 '지난주와 메뉴가 같다(stale)'고 표시된 식당은
  이미 쌓인 기록을 덮어쓰지 않습니다(틀린 메뉴를 영구 기록으로 남기지 않기 위해).
- 바뀐 게 없으면 파일을 다시 쓰지 않습니다(쓸데없는 커밋·updated_at 변경 방지).
"""
import datetime as dt
import json
import os
import re
import sys
import tempfile

ARCHIVE_DIR = "menu_archive"
VERSION = 1
MEALS = ("b", "l", "d")          # 조식, 중식, 석식
FIELDS = ("c", "ko", "en", "p", "meal")  # menu.json 항목 필드(순서 고정)
KST = dt.timezone(dt.timedelta(hours=9))
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
YEAR_RE = re.compile(r"^(\d{4})\.json$")


def log(*a):
    print("[archive]", *a, file=sys.stderr)


# ---------------------------------------------------------------- 파일 입출력
def _read(path):
    """읽을 수 있으면 dict, 없으면 None, 깨져 있으면 ValueError."""
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as f:
        txt = f.read()
    if not txt.strip():
        raise ValueError("빈 파일")
    doc = json.loads(txt)
    if not isinstance(doc, dict):
        raise ValueError("JSON 최상위가 객체가 아니에요")
    return doc


def _write(path, obj):
    """끝까지 다 쓴 뒤에만 교체(중간에 끊겨도 기존 파일이 깨지지 않게)."""
    d = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


# ---------------------------------------------------------------- menu.json → 날짜별 기록
def _meal_order(m):
    return (MEALS.index(m), m) if m in MEALS else (len(MEALS), m)


def _item(it):
    """menu.json 항목을 같은 필드·같은 순서로 복사(없는 값은 기본값)."""
    meal = it.get("meal")
    if not isinstance(meal, list) or not meal:
        meal = ["l"]
    meal = [m if isinstance(m, str) and m else "l" for m in meal]
    seen, out_meal = set(), []
    for m in meal:                       # 같은 끼니가 두 번 적힌 경우 한 번만
        if m not in seen:
            seen.add(m)
            out_meal.append(m)
    out_meal.sort(key=_meal_order)
    return {
        "c": it.get("c") or "",
        "ko": it.get("ko") or "",
        "en": it.get("en") or "",
        "p": it.get("p"),
        "meal": out_meal,
    }


def _dupkey(rec):
    return json.dumps([rec["c"], rec["ko"], rec["en"], rec["p"]], ensure_ascii=False)


def day_records(menu):
    """menu.json → {날짜: {캠퍼스: {식당: {"meals": {끼니: [항목...]}, "stale": True}}}}"""
    out = {}
    for key, R in (menu.get("restaurants") or {}).items():
        if not isinstance(R, dict):
            continue
        campus = str(R.get("campus") or "sc").strip() or "sc"
        name = key                       # menu.json의 식당 키를 그대로 씁니다(화면 표시명은 cafeterias의 name)
        stale = bool(R.get("stale"))
        for iso, items in (R.get("days") or {}).items():
            if not isinstance(iso, str) or not DATE_RE.match(iso):
                continue
            if not isinstance(items, list) or not items:
                continue                 # 메뉴가 없는 날은 기록하지 않음
            meals, seen = {}, set()
            for it in items:
                if not isinstance(it, dict):
                    continue
                rec = _item(it)
                if not (rec["ko"] or rec["en"]):
                    continue
                k = _dupkey(rec)
                if k in seen:            # 같은 메뉴가 두 번 들어와도 한 번만
                    continue
                seen.add(k)
                for m in rec["meal"]:
                    meals.setdefault(m, []).append(rec)
            if not meals:
                continue
            cell = {"meals": {m: meals[m] for m in sorted(meals, key=_meal_order)}}
            if stale:
                cell["stale"] = True
            out.setdefault(iso, {}).setdefault(campus, {})[name] = cell
    return out


# ---------------------------------------------------------------- 연도 파일 갱신
def _blank(year, menu):
    return {
        "v": VERSION,
        "year": year,
        "updated_at": "",
        "source": menu.get("source") or "",
        "source_url": menu.get("source_url") or "",
        "cafeterias": {},
        "days": {},
    }


def _meta(menu):
    out = {}
    for key, R in (menu.get("restaurants") or {}).items():
        if not isinstance(R, dict):
            continue
        out[key] = {
            "name": R.get("name") or key,
            "campus": str(R.get("campus") or "sc").strip() or "sc",
            "hours": R.get("hours") or "",
            "info": R.get("info") or "",
        }
    return out


def _merge(doc, menu, recs):
    """doc을 그 자리에서 갱신하고, 실제로 바뀌었으면 True."""
    changed = False
    for name, meta in _meta(menu).items():
        if doc["cafeterias"].get(name) != meta:
            doc["cafeterias"][name] = meta
            changed = True
    for iso, camps in recs.items():
        for campus, rest in camps.items():
            cell = doc["days"].setdefault(iso, {}).setdefault(campus, {})
            for name, rec in rest.items():
                prev = cell.get(name)
                if rec.get("stale") and prev:
                    # 아직 갱신 전일 수 있는 메뉴로 이미 쌓인 기록을 덮지 않음
                    continue
                if prev != rec:
                    cell[name] = rec
                    changed = True
    return changed


def _prune(doc):
    """속이 빈 날짜·캠퍼스 칸을 정리(기록은 지우지 않음)."""
    for iso in list(doc["days"]):
        camps = doc["days"][iso]
        if not isinstance(camps, dict):
            del doc["days"][iso]
            continue
        for campus in list(camps):
            if not camps[campus]:
                del camps[campus]
        if not camps:
            del doc["days"][iso]


def _tidy(doc):
    """날짜·캠퍼스·식당 키를 정렬해 두어 같은 내용이면 항상 같은 바이트가 되게."""
    days = {}
    for iso in sorted(doc["days"]):
        camps = {}
        for campus in sorted(doc["days"][iso]):
            rest = doc["days"][iso][campus]
            camps[campus] = {n: rest[n] for n in sorted(rest)}
        days[iso] = camps
    doc["days"] = days
    doc["cafeterias"] = {n: doc["cafeterias"][n] for n in sorted(doc["cafeterias"])}


def _count(doc):
    days = len(doc["days"])
    items = 0
    for camps in doc["days"].values():
        for rest in camps.values():
            for rec in rest.values():
                for lst in (rec.get("meals") or {}).values():
                    items += len(lst)
    return days, items


def _write_index(archive_dir, now_iso):
    """index.json을 다시 계산. 실제로 바뀌었으면 True."""
    years, by_year = [], {}
    for f in sorted(os.listdir(archive_dir)):
        m = YEAR_RE.match(f)
        if not m:
            continue
        y = m.group(1)
        try:
            doc = _read(os.path.join(archive_dir, f)) or {}
        except Exception as e:  # noqa: BLE001
            log(f"{f}를 읽지 못해 index에서 뺐어요: {e}")
            continue
        doc.setdefault("days", {})
        d, n = _count(doc)
        years.append(y)
        by_year[y] = {"days": d, "items": n}
    body = {
        "v": VERSION,
        "years": years,
        "days_count": sum(v["days"] for v in by_year.values()),
        "items_count": sum(v["items"] for v in by_year.values()),
        "by_year": by_year,
    }
    path = os.path.join(archive_dir, "index.json")
    try:
        old = _read(path)
    except Exception:  # noqa: BLE001
        old = None
    if old and {k: v for k, v in old.items() if k != "updated_at"} == body:
        return False                     # 바뀐 게 없으면 갱신 시각도 그대로 둠
    out = {"v": VERSION, "years": years, "updated_at": now_iso}
    out.update({k: v for k, v in body.items() if k not in ("v", "years")})
    _write(path, out)
    return True


# ---------------------------------------------------------------- 진입점
def archive(menu, archive_dir=ARCHIVE_DIR, now=None):
    """menu.json 내용을 연도별 아카이브로 쌓습니다. 결과 요약 dict를 돌려줘요."""
    if not isinstance(menu, dict) or not isinstance(menu.get("restaurants"), dict) or not menu["restaurants"]:
        res = {"years": [], "changed": [], "failed": [], "days": 0, "items": 0,
               "summary": "식단 데이터가 비어 있어 아카이브를 건너뛰었어요"}
        log(res["summary"])
        return res
    recs = day_records(menu)
    if not recs:
        res = {"years": [], "changed": [], "failed": [], "days": 0, "items": 0,
               "summary": "기록할 날짜가 없어 아카이브를 건너뛰었어요"}
        log(res["summary"])
        return res

    now_iso = (now or dt.datetime.now(KST)).astimezone(KST).isoformat(timespec="minutes")
    os.makedirs(archive_dir, exist_ok=True)
    years = sorted({iso[:4] for iso in recs})
    changed, failed = [], []

    for year in years:
        path = os.path.join(archive_dir, f"{year}.json")
        try:
            old = _read(path)
        except Exception as e:  # noqa: BLE001
            # 깨진 파일은 건드리지 않음(사람이 확인할 수 있게 그대로 둠)
            log(f"{path}가 깨져 있어 이번 해는 건너뜁니다: {e}")
            failed.append(year)
            continue
        doc = _blank(year, menu)
        if old:
            for k in ("cafeterias", "days"):
                if isinstance(old.get(k), dict):
                    doc[k] = old[k]
            if old.get("updated_at"):
                doc["updated_at"] = old["updated_at"]
            if old.get("source"):
                doc["source"] = old["source"]
            if old.get("source_url"):
                doc["source_url"] = old["source_url"]
        rec = {iso: camps for iso, camps in recs.items() if iso[:4] == year}
        if _merge(doc, menu, rec):
            _prune(doc)
            _tidy(doc)
            doc["updated_at"] = now_iso
            _write(path, doc)
            changed.append(year)
        else:
            _prune(doc)
            _tidy(doc)
            if not old:                   # 파일이 없는데 바뀐 게 없다면 있을 수 없음(안전판)
                doc["updated_at"] = now_iso
                _write(path, doc)
                changed.append(year)

    if _write_index(archive_dir, now_iso):
        changed.append("index")

    days = len(recs)
    items = sum(len(lst) for camps in recs.values() for rest in camps.values()
                for cell in rest.values() for lst in (cell.get("meals") or {}).values())
    if failed:
        summary = f"연도 {len(years)}개 중 {len(failed)}개 실패({', '.join(failed)}) · 날짜 {days}일"
    elif changed:
        summary = (f"{', '.join(c + '.json' if c.isdigit() else c for c in changed)} 갱신"
                   f" · 날짜 {days}일 · 메뉴 {items}개")
    else:
        summary = f"이미 있는 기록과 같아 바뀐 것 없음 · 날짜 {days}일 · 메뉴 {items}개"
    log(summary)
    return {"years": years, "changed": changed, "failed": failed, "days": days, "items": items,
            "summary": summary}


def main():
    """단독 실행: 저장된 menu.json 하나로 아카이브를 (다시) 만듭니다.
    python scripts/menu_archive.py [--menu menu.json] [--archive-dir menu_archive]"""
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--menu", default="menu.json")
    ap.add_argument("--archive-dir", default=ARCHIVE_DIR)
    ap.add_argument("--now", help="테스트용 기준 시각(예: 2026-12-14T06:00)")
    a = ap.parse_args()
    now = dt.datetime.fromisoformat(a.now).replace(tzinfo=KST) if a.now else None
    try:
        menu = json.load(open(a.menu, encoding="utf-8"))
    except Exception as e:  # noqa: BLE001
        log(f"{a.menu}를 읽지 못했어요: {e}")
        return 1
    res = archive(menu, a.archive_dir, now)
    return 0 if not res["failed"] else 1


if __name__ == "__main__":
    sys.exit(main())
