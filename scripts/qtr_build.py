"""두루맵 v589용 — 🔁 빠른 환승 파일 만들기: 국토교통부_철도역 빠른 환승 정보(CSV) → qtr.json
사용: python scripts/qtr_build.py <국토교통부_철도역_빠른_환승_정보.csv> [qtr.json]
qtr.json = {"v": 기준일, "k": {"노선키|역": [[종착역, 환승노선키, 환승뒤역, 환승기점역, 차량순서, 출입문], ...]}}
노선키: 수도권은 「2호선」「경의중앙」처럼 그대로, 부산·대구는 B1·D2처럼 앞에 글자를 붙여 서울 1호선과 구분해요."""
import csv, io, json, re, sys


def nrm(s):
    return re.sub(r"\s|역$", "", re.sub(r"\(.*?\)", "", s or ""))


def key(op, ln):
    m = re.match(r"(\d)호선", ln or "")
    if op == "부산교통공사" and m: return "B" + m.group(1)
    if op == "대구교통공사" and m: return "D" + m.group(1)
    return ln


def main():
    src = sys.argv[1]; out = sys.argv[2] if len(sys.argv) > 2 else "qtr.json"
    b = open(src, "rb").read()
    for e in ("utf-8-sig", "cp949"):
        try: t = b.decode(e); break
        except UnicodeDecodeError: pass
    rows = list(csv.DictReader(io.StringIO(t)))
    K = {}
    for r in rows:
        car, door = (r.get("차량순서") or "").strip(), (r.get("차량출입문번호") or "").strip()
        if not car: continue
        k = key(r["철도운영기관명"], r["노선명"]) + "|" + nrm(r["역명"])
        K.setdefault(k, []).append([nrm(r["종착역명"]), key(r["환승철도운영기관"], r["환승선명"]), nrm(r["환승이후역명"]), nrm(r.get("환승기점역명")), int(car), int(door) if door.isdigit() else 0])
    m = re.search(r"(\d{8})", src)
    json.dump({"v": m.group(1) if m else "", "src": "국토교통부_철도역 빠른 환승 정보", "k": K}, open(out, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    print(len(rows), "행 →", len(K), "역·노선")


if __name__ == "__main__":
    main()
