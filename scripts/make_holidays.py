#!/usr/bin/env python3
"""한국 공휴일 목록 → holidays.json (올해 ~ 내년)

사이트의 길찾기가 '공휴일엔 건물이 닫혀요'를 판단할 때 써요.
python 'holidays' 패키지(대체공휴일·임시공휴일 포함)를 쓰고, 버스 봇(bus.yml)이 매일 새로 만들어요.
내용이 같으면 파일을 다시 쓰지 않아요(쓸데없는 커밋 방지).
"""
import argparse, datetime as dt, json
import holidays

ap = argparse.ArgumentParser()
ap.add_argument("--out", default="holidays.json")
a = ap.parse_args()
y = dt.date.today().year
try:
    kr = holidays.KR(years=[y - 1, y, y + 1], language="ko")
except Exception:  # 오래된 패키지면 언어 옵션이 없을 수 있어요
    kr = holidays.KR(years=[y - 1, y, y + 1])
dates = {d.isoformat(): n for d, n in sorted(kr.items())}
out = {"source": "python holidays (KR)", "dates": sorted(dates), "names": dates}
try:
    old = json.load(open(a.out, encoding="utf-8"))
except Exception:
    old = None
if old != out:
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=0)
    print("공휴일", len(dates), "일 저장")
else:
    print("공휴일 목록 변화 없음")
