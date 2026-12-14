#!/usr/bin/env python3
"""도서관 특수일정 휴관 → library_closures.json

중앙도서관·연세삼성학술정보관은 평소 365일 열지만(중도 1층 24시간, 학술관 3층 08:00-23:00),
설·추석·신정·선거일 같은 '특수일정'엔 도서관 공지로 휴관을 알려요.
이 스크립트는 library_seats.json에 모인 도서관 공지 중 휴관과 관련 있어 보이는 글의 본문을 읽어
'어느 건물이 어느 날 휴관인지'를 뽑아 library_closures.json에 쌓아요. 길찾기는 이 날짜에 해당 건물을 닫힌 것으로 봐요.

- 한 번 읽은 공지(url)는 다시 받지 않아요(seen). 기록은 지우지 않아요(아카이브).
- 자동 해석이 틀릴 수 있어서, 모든 항목에 원문 주소를 남기고 사이트에도 '공지 기준'으로 표시해요.
- 개발자가 직접 넣고 싶으면 library_closures.json의 "manual" 배열에 같은 모양으로 추가하면 돼요.
  예: {"lib": "academic", "from": "2027-01-01", "to": "2027-01-01", "title": "신정 학술정보관 휴관", "url": ""}

옵션: --seats library_seats.json --out library_closures.json --text-file 파일(시험용: 본문 대신)
"""
import argparse, datetime as dt, html, json, re, sys, time, urllib.request

UA = "Mozilla/5.0 (compatible; yonseimap-bot/1.0; +https://mapsmithlab.github.io/yonseimap/)"
KST = dt.timezone(dt.timedelta(hours=9))
HINT = re.compile(r"휴관|휴실|연휴|신정|설날|설 연휴|추석|선거|공휴일|개방|이용\s*안내|이용\s*시간|운영")
LIBS = {"academic": re.compile(r"학술정보관|학술관|삼성학술"), "central": re.compile(r"중앙도서관|중도")}
BOTH = re.compile(r"도서관\s*전체|전\s*도서관|중앙도서관\s*(및|과|,|·)\s*학술정보관|학술정보관\s*(및|과|,|·)\s*중앙도서관")


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=25) as r:
        return r.read().decode("utf-8", "replace")


def page_text(page):
    t = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", page, flags=re.S | re.I)
    t = re.sub(r"<br\s*/?>|</p>|</div>|</li>|</tr>|</h\d>", "\n", t, flags=re.I)
    t = re.sub(r"<[^>]+>", " ", t)
    t = html.unescape(t)
    t = re.sub(r"[ \t ]+", " ", t)
    for mark in ("이전글", "다음글", "COPYRIGHT"):
        k = t.find(mark)
        if k > 200:
            t = t[:k]
    return t


DATE_RE = re.compile(
    r"(?:(20\d\d)\s*[.년-]\s*)?(\d{1,2})\s*[.월/-]\s*(\d{1,2})\s*일?\s*\.?\s*(?:\([월화수목금토일][^)]*\))?")


def dates_in(seg, year):
    """구간 안의 날짜들. '9.18.(수) ~ 9.20(금)' 같은 범위는 펼쳐요."""
    found = []
    for m in DATE_RE.finditer(seg):
        y = int(m.group(1)) if m.group(1) else year
        mo, d = int(m.group(2)), int(m.group(3))
        if not (1 <= mo <= 12 and 1 <= d <= 31):
            continue
        # 시각(09:00)이나 층·번호를 날짜로 오해하지 않게: 앞뒤가 ':'이면 버려요
        s, e = m.span()
        if seg[e:e + 1] == ":" or seg[max(0, s - 1):s] == ":":
            continue
        try:
            found.append((s, e, dt.date(y, mo, d)))
        except ValueError:
            pass
    out = []
    i = 0
    while i < len(found):
        s, e, d = found[i]
        if i + 1 < len(found) and re.match(r"\s*[~∼～\-–]\s*", seg[e:found[i + 1][0]] or "x") and seg[e:found[i + 1][0]].strip() in ("~", "∼", "～", "-", "–"):
            d2 = found[i + 1][2]
            if d2 < d and d2.month < d.month:
                d2 = d2.replace(year=d.year + 1)
            if 0 <= (d2 - d).days <= 20:
                out += [d + dt.timedelta(n) for n in range((d2 - d).days + 1)]
                i += 2
                continue
        out.append(d)
        i += 1
    return out


def libs_in(seg):
    if BOTH.search(seg):
        return {"academic", "central"}
    return {k for k, r in LIBS.items() if r.search(seg)}


def extract(title, text, year, posted=None):
    """공지 → [{lib, date}] . '○○ 휴관'이 적힌 문장(■ ※ 줄 단위)만 봐요. '휴실'(열람실만 닫음)은 건물 휴관이 아니에요.
    공지 끝 서명 날짜(2021. 12. 23. 학술정보원)와 공지 올린 날보다 이른 날짜는 빼요."""
    res = set()
    text = re.sub(r"20\d\d\s*\.\s*\d{1,2}\s*\.\s*\d{1,2}\s*\.?\s*(학술정보원|학술문화처|도서관|학술자료운영팀)", " ", text)
    floor = dt.date.fromisoformat(posted) - dt.timedelta(days=1) if posted else None
    segs = re.split(r"[\n■※▶○●□◆]|(?<=[.다])\s+(?=[가-힣A-Z(])", title + "\n" + text)
    tdates = dates_in(title, year)
    ctx_dates = list(tdates)
    for seg in segs:
        seg = seg.strip()
        if not seg:
            continue
        ds = dates_in(seg, year)
        if not ds and ctx_dates:
            # '18일(수), 19일(목)에는 휴관'처럼 월 없이 일만 적은 경우: 앞에서 나온 달을 써요
            base = ctx_dates[0]
            for m in re.finditer(r"(?<![\d.])(\d{1,2})\s*일\s*(?:\(|,|에|과|및|~)", seg):
                try:
                    ds.append(base.replace(day=int(m.group(1))))
                except ValueError:
                    pass
        if ds:
            ctx_dates = ds
        if "휴관" not in seg or re.search(r"휴관\s*(하여야|해야)\s*하나|휴관하지\s*않|정상\s*(개방|운영)", seg):
            continue
        libs = libs_in(seg)
        if not libs:
            continue
        for d in (ds or ctx_dates):
            if floor and d < floor:
                continue
            for lb in libs:
                res.add((lb, d.isoformat()))
    return sorted(res)


def to_ranges(pairs):
    by = {}
    for lb, d in pairs:
        by.setdefault(lb, []).append(dt.date.fromisoformat(d))
    out = []
    for lb, ds in by.items():
        ds.sort()
        a = b = ds[0]
        for d in ds[1:]:
            if (d - b).days == 1:
                b = d
            else:
                out.append((lb, a, b))
                a = b = d
        out.append((lb, a, b))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seats", default="library_seats.json")
    ap.add_argument("--out", default="library_closures.json")
    ap.add_argument("--text-file")
    a = ap.parse_args()
    try:
        cur = json.load(open(a.out, encoding="utf-8"))
    except Exception:
        cur = {"auto": [], "manual": [], "seen": {}}
    cur.setdefault("auto", []), cur.setdefault("manual", []), cur.setdefault("seen", {})
    try:
        seats = json.load(open(a.seats, encoding="utf-8"))
    except Exception as e:
        print("library_seats.json 없음 → 건너뜀:", e)
        return
    today = dt.datetime.now(KST).date()
    changed = False
    for n in seats.get("notices") or []:
        url, title = n.get("url") or "", n.get("title") or ""
        if n.get("campus") != "sc" or not url or url in cur["seen"] or not HINT.search(title):
            continue
        try:
            text = open(a.text_file, encoding="utf-8").read() if a.text_file else page_text(get(url))
            time.sleep(1)
        except Exception as e:
            print("본문 실패", url, e, file=sys.stderr)
            continue
        year = int((n.get("date") or str(today))[:4])
        pairs = extract(title, text, year, (n.get("date") or "")[:10] or None)
        cur["seen"][url] = {"title": title, "date": n.get("date"), "found": len(pairs), "checked": today.isoformat()}
        for lb, f, t in to_ranges(pairs):
            item = {"lib": lb, "from": f.isoformat(), "to": t.isoformat(), "title": title, "url": url}
            if item not in cur["auto"]:
                cur["auto"].append(item)
        changed = True
        print(f"  {title[:40]} → 휴관 {len(pairs)}건")
    if changed:
        cur["auto"].sort(key=lambda x: (x["from"], x["lib"]))
        cur["updated_at"] = dt.datetime.now(KST).isoformat(timespec="minutes")
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump(cur, f, ensure_ascii=False, indent=1)
    print(f"도서관 휴관 기록 {len(cur['auto'])}건 (직접 추가 {len(cur['manual'])}건)")


if __name__ == "__main__":
    main()
