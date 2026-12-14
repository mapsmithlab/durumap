#!/usr/bin/env python3
"""연세대 신촌 생활관 + 송도학사(국제캠) 홈페이지 수집 → dorm.json + dorm_archive/posts.json
- v64: 송도학사(yicdorm.yonsei.ac.kr) 입퇴사·학사·생활안내·외부기관 공지 목록도 함께 모아 dorm.json의 songdo에 넣어요.

- 식당/셔틀 게시판(id=foodbus)과 공지사항(id=notice) 목록을 읽어요. (로그인 필요 없음)
- 식단·셔틀 시간표 글은 본문이 이미지라서, 글 제목·날짜·기간과 '이미지 주소'만 모아요.
  이미지 파일 자체는 복사하지 않고 생활관 홈페이지 원본을 그대로 띄웁니다.
- dorm.json: 사이트가 읽는 최신 요약 (이번 주 식단, 현재 셔틀 시간표, 미운영 안내, 공지)
- dorm_archive/posts.json: 한 번 본 글은 지우지 않고 계속 쌓는 기록 (식단·시간표 개정 이력)
- 한 게시판이라도 못 읽으면 그 부분만 예전 값을 유지(stale), 둘 다 못 읽으면 파일을 덮어쓰지 않고 실패로 끝나요.

옵션: --out dorm.json --archive dorm_archive --html-dir 폴더(시험용: 인터넷 대신 저장된 HTML 사용)
"""
import argparse, datetime as dt, html, json, os, re, sys, time, urllib.request

BASE = "https://dorm.yonsei.ac.kr"
LIST = BASE + "/board/?id={board}&p={p}"
VIEW = BASE + "/board/?mode=V&idx={idx}&id={board}&p=1"
UA = "Mozilla/5.0 (compatible; yonseimap-bot/1.0; +https://mapsmithlab.github.io/yonseimap/)"
KST = dt.timezone(dt.timedelta(hours=9))

HTML_DIR = None


def get(url):
    if HTML_DIR:
        # 시험용: list_foodbus_1.html / list_notice_1.html / view_9166.html
        m = re.search(r"mode=V&idx=(\d+)", url)
        name = f"view_{m.group(1)}.html" if m else "list_{}_{}.html".format(
            re.search(r"id=(\w+)", url).group(1), re.search(r"p=(\d+)", url).group(1))
        with open(os.path.join(HTML_DIR, name), encoding="utf-8") as f:
            return f.read()
    last = None
    for i in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "ko"})
            with urllib.request.urlopen(req, timeout=20) as r:
                raw = r.read()
                cs = r.headers.get_content_charset() or "utf-8"
            try:
                return raw.decode(cs)
            except Exception:
                return raw.decode("euc-kr", "replace")
        except Exception as e:
            last = e
            time.sleep(2 + 3 * i)
    raise last


def text(s):
    s = re.sub(r"<[^>]+>", " ", s or "")
    return re.sub(r"\s+", " ", html.unescape(s)).strip()


def parse_list(page, board):
    """목록 HTML → [{idx, title, date, cat, pinned}] (표 구조가 조금 달라도 버티도록 느슨하게 읽어요)"""
    rows = re.split(r"<tr[\s>]", page, flags=re.I)[1:]
    out, seen = [], set()
    for r in rows:
        r = r.split("</tr>")[0]
        m = re.search(r'href="([^"]*?mode=V[^"]*?idx=(\d+)[^"]*)"[^>]*>(.*?)</a>', r, re.S | re.I)
        if not m:
            m = re.search(r"href='([^']*?mode=V[^']*?idx=(\d+)[^']*)'[^>]*>(.*?)</a>", r, re.S | re.I)
        if not m:
            continue
        idx = int(m.group(2))
        if idx in seen:
            continue
        title = text(m.group(3))
        if not title:
            continue
        cells = [text(c) for c in re.findall(r"<td[^>]*>(.*?)</td>", r, re.S | re.I)]
        # 날짜 칸(예: 2026-10-12)을 먼저 찾고, 없을 때만 줄 전체에서 찾아요 (제목 속 기간과 헷갈리지 않게)
        d = next((re.fullmatch(r"(20\d\d)[-.](\d{1,2})[-.](\d{1,2})\.?", c) for c in cells
                  if re.fullmatch(r"20\d\d[-.]\d{1,2}[-.]\d{1,2}\.?", c)), None)
        if not d:
            d = re.search(r"(20\d\d)-(\d{1,2})-(\d{1,2})", " ".join(cells) if cells else text(r))
        date = f"{d.group(1)}-{int(d.group(2)):02d}-{int(d.group(3)):02d}" if d else None
        cat = next((c for c in cells if c in ("식당", "셔틀", "기타", "공지", "생활", "행사", "선발", "모집")), "")
        pinned = bool(cells and cells[0] == "공지") or bool(re.search(r'class="[^"]*\bnotice', r[:300], re.I))
        seen.add(idx)
        out.append({"idx": idx, "board": board, "title": title, "date": date, "cat": cat,
                    "pinned": pinned, "url": VIEW.format(idx=idx, board=board)})
    return out


SKIP_IMG = re.compile(r"(logo|icon|btn|button|common|/img/|/images/|banner|blank|spacer|bullet)", re.I)


def parse_images(page):
    imgs = []
    for src in re.findall(r'<img[^>]+src\s*=\s*["\']([^"\']+)["\']', page, re.I):
        src = html.unescape(src.strip())
        if src.startswith("data:") or SKIP_IMG.search(src):
            continue
        if src.startswith("//"):
            src = "https:" + src
        elif src.startswith("/"):
            src = BASE + src
        elif not src.startswith("http"):
            src = BASE + "/board/" + src
        src = src.replace("http://dorm.yonsei.ac.kr", BASE)
        if src not in imgs:
            imgs.append(src)
    return imgs[:6]


def parse_range(title, post_date):
    """'(2026. 10. 12. ~ 10. 16.)', '(2026-9. 21~ 9. 23)', '(2026.9.1.~12.21.)' → ('2026-10-12','2026-10-16')"""
    ms = re.findall(r"\(([^()]*~[^()]*)\)", title)
    if not ms:
        return None, None
    a, _, b = ms[-1].partition("~")
    na, nb = re.findall(r"\d+", a), re.findall(r"\d+", b)
    y0 = int(post_date[:4]) if post_date else dt.datetime.now(KST).year
    try:
        if len(na) >= 3 and len(na[0]) == 4:
            y, m1, d1 = int(na[0]), int(na[1]), int(na[2])
        elif len(na) >= 2:
            y, m1, d1 = y0, int(na[0]), int(na[1])
        else:
            return None, None
        if len(nb) >= 3 and len(nb[0]) == 4:
            y2, m2, d2 = int(nb[0]), int(nb[1]), int(nb[2])
        elif len(nb) >= 2:
            y2, m2, d2 = y, int(nb[0]), int(nb[1])
        elif len(nb) == 1:
            y2, m2, d2 = y, m1, int(nb[0])
        else:
            return None, None
        if (m2, d2) < (m1, d1) and y2 == y:
            y2 += 1  # 12월 → 1월로 넘어가는 기간
        return dt.date(y, m1, d1).isoformat(), dt.date(y2, m2, d2).isoformat()
    except ValueError:
        return None, None


def place_of(title):
    m = re.match(r"\s*(.+?)\s*(?:식당|학생식당|구내식당)?\s*주간\s*식단", title)
    if not m:
        return None
    p = re.sub(r"\s*(학생|구내)?\s*식당$", "", m.group(1)).strip()
    return p + " 식당"


# ---- 송도학사 (국제캠퍼스) ----
YIC = "https://yicdorm.yonsei.ac.kr/yicdorm/"
YIC_BOARDS = [("entrance", "entranceExit/entranceExitGuide.do", "입퇴사 공지"),
              ("dorm", "regulations/dormNotice.do", "송도학사 공지"),
              ("living", "regulations/livingGuide.do", "생활안내 공지"),
              ("external", "regulations/externalNotice.do", "외부기관 공고")]


def yic_get(key, path):
    if HTML_DIR:
        with open(os.path.join(HTML_DIR, f"yic_{key}.html"), encoding="utf-8") as f:
            return f.read()
    return get(YIC + path + "?mode=list&articleLimit=10&article.offset=0")


def parse_yic(page, key, path):
    rows = re.split(r"<tr[\s>]", page, flags=re.I)[1:]
    out, seen = [], set()
    for r in rows:
        r = r.split("</tr>")[0]
        m = re.search(r'href="([^"]*articleNo=(\d+)[^"]*)"[^>]*>(.*?)</a>', r, re.S | re.I)
        if not m:
            continue
        no = m.group(2)
        if no in seen:
            continue
        title = text(m.group(3))
        if not title:
            continue
        cells = [text(c) for c in re.findall(r"<td[^>]*>(.*?)</td>", r, re.S | re.I)]
        whole = text(r)
        d = re.search(r"(20\d\d)\.(\d{1,2})\.(\d{1,2})", whole)
        if d:
            date = f"{d.group(1)}-{int(d.group(2)):02d}-{int(d.group(3)):02d}"
        else:
            d = re.search(r"\b(\d\d)\.(\d\d)\.(\d\d)\b", whole)
            date = f"20{d.group(1)}-{d.group(2)}-{d.group(3)}" if d else None
        pinned = bool(cells and cells[0] == "공지") or title.startswith("[공지]")
        title = re.sub(r"^\[공지\]\s*", "", title)
        seen.add(no)
        out.append({"no": no, "board": key, "title": title, "date": date, "pinned": pinned,
                    "url": f"{YIC}{path}?mode=view&articleNo={no}"})
    return out


def fetch_songdo(posts, today, errors):
    res, ok = {}, False
    for key, path, name in YIC_BOARDS:
        try:
            items = parse_yic(yic_get(key, path), key, path)
            time.sleep(0 if HTML_DIR else 1)
        except Exception as e:
            errors.append(f"songdo {key}: {e}")
            items = []
        if items:
            ok = True
        items.sort(key=lambda x: (x["date"] or "", x["no"]), reverse=True)
        res[key] = {"name": name, "url": YIC + path, "items": [{k: it[k] for k in ("title", "date", "url", "pinned")} for it in items[:8]]}
        for it in items:
            k = f"yic-{key}:{it['no']}"
            old = posts.get(k)
            rec = {"board": "yic-" + key, "idx": it["no"], "title": it["title"], "date": it["date"], "url": it["url"],
                   "first_seen": (old or {}).get("first_seen", today)}
            if old and old.get("title") != it["title"]:
                rec["title_history"] = (old.get("title_history") or []) + [old.get("title")]
            posts[k] = {**(old or {}), **rec}
    if not ok:
        return None
    # 새내기용: 가장 최근 '생활안내문' 글
    lg = [it for it in res.get("living", {}).get("items", []) if "생활안내문" in it["title"]]
    return {"boards": res, "guide": lg[0] if lg else None}


def load_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def main():
    global HTML_DIR
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="dorm.json")
    ap.add_argument("--archive", default="dorm_archive")
    ap.add_argument("--html-dir")
    ap.add_argument("--today")
    a = ap.parse_args()
    HTML_DIR = a.html_dir
    today = a.today or dt.datetime.now(KST).date().isoformat()
    prev = load_json(a.out, {})

    boards, errors = {}, []
    for board, pages in (("foodbus", (1, 2)), ("notice", (1,))):
        items = []
        try:
            for p in pages:
                items += parse_list(get(LIST.format(board=board, p=p)), board)
                time.sleep(0 if HTML_DIR else 1)
        except Exception as e:
            errors.append(f"{board}: {e}")
        boards[board] = items if items else None
        if not items:
            errors.append(f"{board}: 글을 하나도 못 읽음")

    # ---- 기록(아카이브): 한 번 본 글은 계속 남겨요 ----
    os.makedirs(a.archive, exist_ok=True)
    ap_path = os.path.join(a.archive, "posts.json")
    arc = load_json(ap_path, {"posts": {}})
    posts = arc.setdefault("posts", {})
    for items in boards.values():
        for it in items or []:
            k = f"{it['board']}:{it['idx']}"
            old = posts.get(k)
            rec = {"board": it["board"], "idx": it["idx"], "title": it["title"], "date": it["date"],
                   "cat": it["cat"], "url": it["url"], "first_seen": (old or {}).get("first_seen", today)}
            if old and old.get("title") != it["title"]:
                rec["title_history"] = (old.get("title_history") or []) + [old.get("title")]
            if old and old.get("images"):
                rec["images"] = old["images"]
            fr, to = parse_range(it["title"], it["date"])
            if fr:
                rec["from"], rec["to"] = fr, to
            posts[k] = {**(old or {}), **rec}

    def with_images(it):
        k = f"{it['board']}:{it['idx']}"
        rec = posts.get(k, {})
        if not rec.get("images"):
            try:
                rec["images"] = parse_images(get(it["url"]))
                time.sleep(0 if HTML_DIR else 1)
            except Exception as e:
                errors.append(f"view {it['idx']}: {e}")
                rec.setdefault("images", [])
            posts[k] = rec
        fr, to = parse_range(it["title"], it["date"])
        return {"title": it["title"], "idx": it["idx"], "url": it["url"], "date": it["date"],
                "from": fr, "to": to, "images": rec.get("images") or []}

    out = {"updated_at": dt.datetime.now(KST).isoformat(timespec="minutes"),
           "source": BASE, "stale": []}

    fb = boards["foodbus"]
    if fb:
        # 이번 주 식단: 식당별로 '오늘이 들어 있는 기간' → 없으면 가장 최근 글
        by = {}
        for it in sorted(fb, key=lambda x: (x["date"] or "", x["idx"]), reverse=True):
            pl = place_of(it["title"])
            if pl:
                by.setdefault(pl, []).append(it)
        menus = []
        for pl, lst in by.items():
            cur = None
            for it in lst:
                fr, to = parse_range(it["title"], it["date"])
                if fr and fr <= today <= to:
                    cur = it
                    break
            nxt = None
            for it in lst:
                fr, to = parse_range(it["title"], it["date"])
                if fr and fr > today and (not nxt or fr < parse_range(nxt["title"], nxt["date"])[0]):
                    nxt = it
            pick = cur or lst[0]
            m = with_images(pick)
            m["place"] = pl
            m["current"] = bool(cur)
            if nxt and nxt is not pick:
                n = with_images(nxt)
                m["next"] = {k: n[k] for k in ("title", "url", "from", "to", "images")}
            menus.append(m)
        menus.sort(key=lambda m: (0 if "무악" in m["place"] else 1, m["place"]))
        out["menus"] = menus

        # 셔틀 시간표: 제목에 '셔틀' + '시간표'가 들어간 글 중 오늘이 기간 안 → 없으면 최신
        sh = [it for it in fb if "셔틀" in it["title"] and "시간표" in it["title"]]
        sh.sort(key=lambda x: (x["date"] or "", x["idx"]), reverse=True)
        cur = next((it for it in sh if (lambda r: r[0] and r[0] <= today <= r[1])(parse_range(it["title"], it["date"]))), None)
        out["shuttle"] = with_images(cur or sh[0]) if sh else None
        if sh and cur and sh[0] is not cur:
            n = with_images(sh[0])
            out["shuttle"]["next"] = {k: n[k] for k in ("title", "url", "from", "to", "images")}
        out["shuttle_notices"] = [
            {k: it[k] for k in ("title", "url", "date")}
            for it in fb if (it["cat"] == "셔틀" or "셔틀" in it["title"]) and "시간표" not in it["title"]][:6]

        # 미운영·휴무 안내 (기간이 끝나지 않은 것만)
        cl = []
        for it in fb:
            if re.search(r"미운영|운영\s*중단|휴무|휴점", it["title"]):
                fr, to = parse_range(it["title"], it["date"])
                recent = it["date"] and (dt.date.fromisoformat(today) - dt.date.fromisoformat(it["date"])).days <= 14
                if (to and to >= today) or (not to and recent):
                    cl.append({"title": it["title"], "url": it["url"], "date": it["date"], "from": fr, "to": to})
        out["closures"] = cl[:6]
    else:
        out["stale"].append("foodbus")
        for k in ("menus", "shuttle", "shuttle_notices", "closures"):
            if k in prev:
                out[k] = prev[k]

    nb = boards["notice"]
    if nb:
        nb = sorted(nb, key=lambda x: (x["pinned"], x["date"] or "", x["idx"]), reverse=True)
        out["notices"] = [{k: it[k] for k in ("title", "url", "date", "pinned")} for it in nb[:10]]
    else:
        out["stale"].append("notice")
        if "notices" in prev:
            out["notices"] = prev["notices"]

    sd = fetch_songdo(posts, today, errors)
    if sd:
        out["songdo"] = sd
    else:
        out["stale"].append("songdo")
        if "songdo" in prev:
            out["songdo"] = prev["songdo"]

    if not boards["foodbus"] and not boards["notice"] and not sd:
        print("신촌·송도 게시판 모두 실패 → 기존 파일 유지:", errors, file=sys.stderr)
        sys.exit(1)

    if errors:
        out["errors"] = errors[:10]

    arc.pop("updated_at", None)   # 시각을 넣으면 매번 파일이 바뀌어 쓸데없는 커밋이 생겨요
    arc["count"] = len(posts)
    with open(ap_path, "w", encoding="utf-8") as f:
        json.dump(arc, f, ensure_ascii=False, indent=0, sort_keys=True)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    sdn = sum(len(b["items"]) for b in (out.get("songdo") or {}).get("boards", {}).values())
    print(f"[신촌] 식단 {len(out.get('menus') or [])}곳 · 셔틀 {'O' if out.get('shuttle') else 'X'} · "
          f"공지 {len(out.get('notices') or [])}건 / [송도] 공지 {sdn}건 · 기록 {len(posts)}건 · 오류 {len(errors)}")


if __name__ == "__main__":
    main()
