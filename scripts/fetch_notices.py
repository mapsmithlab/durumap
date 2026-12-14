#!/usr/bin/env python3
"""연세대학교 전체 공지사항 수집 → notices.json + notices_archive/YYYY.json

- 출처: 연세대 홈페이지 공지사항 RSS (https://www.yonsei.ac.kr/bbs/sc/58/rssList.do?row=50)
  RSS는 학교가 '자동으로 읽어가라고' 내놓은 주소라 가장 안전하고 안정적이에요.
- RSS에는 분류(학사/장학/모집/일반)가 없어서 제목·부서로 추정해요(cat_guess).
- notices.json: 사이트가 읽는 최신 50건
- notices_archive/YYYY.json: 한 번 본 글은 지우지 않고 계속 쌓는 기록(연도별)
- RSS를 못 읽으면 기존 파일을 덮어쓰지 않고 실패로 끝나요.

옵션: --out notices.json --archive notices_archive --rss-file 파일(시험용)
"""
import argparse, datetime as dt, html, json, os, re, sys, time, urllib.request
import xml.etree.ElementTree as ET

RSS = "https://www.yonsei.ac.kr/bbs/sc/58/rssList.do?row=50"
SITE = "https://www.yonsei.ac.kr"
LIST_URL = "https://www.yonsei.ac.kr/sc/254/subview.do"
UA = "Mozilla/5.0 (compatible; yonseimap-bot/1.0; +https://mapsmithlab.github.io/yonseimap/)"
KST = dt.timezone(dt.timedelta(hours=9))


def fetch(url):
    last = None
    for i in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=25) as r:
                return r.read()
        except Exception as e:
            last = e
            time.sleep(2 + 3 * i)
    raise last


def clean(s):
    s = re.sub(r"<[^>]+>", " ", html.unescape(s or ""))
    return re.sub(r"\s+", " ", s).strip()


def cat_guess(title, dept):
    t = title + " " + (dept or "")
    if re.search(r"장학", t):
        return "장학"
    if re.search(r"모집|채용|선발|참여기업|근로학생|서포터즈|공모", t):
        return "모집"
    if re.search(r"수강|졸업|전공|학기|시험|성적|등록|휴학|복학|계절|학사|재입학|학위|교과", t):
        return "학사"
    return "일반"


def parse(raw):
    # 잘못된 & 같은 문자 때문에 XML 해석이 깨지지 않게 살짝 손봐요
    txt = raw.decode("utf-8", "replace")
    txt = re.sub(r"&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)", "&amp;", txt)
    root = ET.fromstring(txt)
    out = []
    for it in root.iter("item"):
        g = lambda tag: (it.findtext(tag) or "").strip()
        title = clean(g("title")).rstrip("}").strip()
        link = g("link")
        m = re.search(r"/bbs/sc/(\d+)/(\d+)/artclView\.do", link)
        if not title or not m:
            continue
        aid = m.group(2)
        url = f"{SITE}/bbs/sc/{m.group(1)}/{aid}/artclView.do"
        pd = g("pubDate")
        d = re.match(r"(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?", pd)
        date = f"{d.group(1)}-{d.group(2)}-{d.group(3)}" if d else None
        tm = f"{d.group(4)}:{d.group(5)}" if d and d.group(4) and pd[11:16] != "00:00" else None
        dept = clean(g("author"))
        if dept in ("총관리자", "관리자"):
            dept = ""
        desc = clean(g("description"))[:140]
        out.append({"id": aid, "title": title, "date": date, "time": tm, "dept": dept,
                    "cat": cat_guess(title, dept), "url": url, "summary": desc,
                    "attach": "[첨부]" in title})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="notices.json")
    ap.add_argument("--archive", default="notices_archive")
    ap.add_argument("--rss-file")
    a = ap.parse_args()
    try:
        raw = open(a.rss_file, "rb").read() if a.rss_file else fetch(RSS)
        items = parse(raw)
    except Exception as e:
        print("RSS 읽기 실패 → 기존 파일 유지:", e, file=sys.stderr)
        sys.exit(1)
    if not items:
        print("RSS에 글이 없음 → 기존 파일 유지", file=sys.stderr)
        sys.exit(1)
    today = dt.datetime.now(KST).date().isoformat()
    items.sort(key=lambda x: (x["date"] or "", x["id"]), reverse=True)

    os.makedirs(a.archive, exist_ok=True)
    added = 0
    by_year = {}
    for it in items:
        by_year.setdefault((it["date"] or today)[:4], []).append(it)
    for y, lst in by_year.items():
        p = os.path.join(a.archive, f"{y}.json")
        try:
            arc = json.load(open(p, encoding="utf-8"))
        except Exception:
            arc = {"items": {}}
        for it in lst:
            old = arc["items"].get(it["id"])
            rec = {k: it[k] for k in ("title", "date", "dept", "cat", "url")}
            rec["first_seen"] = (old or {}).get("first_seen", today)
            if old and old.get("title") != it["title"]:
                rec["title_history"] = (old.get("title_history") or []) + [old["title"]]
            if old != rec:
                if not old:
                    added += 1
                arc["items"][it["id"]] = rec
        arc["count"] = len(arc["items"])
        with open(p, "w", encoding="utf-8") as f:
            json.dump(arc, f, ensure_ascii=False, indent=0, sort_keys=True)

    out = {"updated_at": dt.datetime.now(KST).isoformat(timespec="minutes"),
           "source": LIST_URL, "items": items}
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"학교 공지 {len(items)}건 · 새로 기록 {added}건")


if __name__ == "__main__":
    main()
