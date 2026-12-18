# jeju_tt.py — v357용
# 제주버스 시간표 엑셀(제주버스정보시스템에서 노선별로 내려받은 xlsx) → jeju_tt.json
# 사용: python scripts/jeju_tt.py jeju_tt_raw/  (폴더 안 xlsx 전부)
# 시트마다: 노선번호·경로·운수사·시행일·(평일/휴일) + 표(구분 | 정류장…) 를 읽어 [회차별 시각] 으로 저장
import sys, os, re, json, glob, warnings
warnings.filterwarnings("ignore")
import openpyxl

def cell(v):
    if v is None: return ""
    if hasattr(v, "strftime"): return v.strftime("%H:%M")
    return re.sub(r"\s+", " ", str(v)).strip()

def tm(v):
    s = cell(v)
    m = re.match(r"^(\d{1,2}):(\d{2})", s)
    return f"{int(m.group(1)):02d}:{m.group(2)}" if m else ""

def day_of(name, title, fname=""):
    s = name + " " + title + " " + fname
    if re.search(r"월요일?\s*[~\-]\s*금요일?", s): return "weekday"   # 자율주행 901·902 등 (공휴일 운휴)
    if re.search(r"휴일|주말|토요|일요|토\s*[·/,_ ]?\s*(공휴|일)", s) and not re.search(r"평일", s): return "holiday"
    if re.search(r"평일", s): return "weekday"
    return "all"

FNAME = ""
def parse_sheet(ws, sheet_name):
    rows = [[cell(c) for c in r] for r in ws.iter_rows(values_only=True)]
    hdr = next((i for i, r in enumerate(rows) if any(c == "구분" for c in r)), None)
    if hdr is None: return None
    H = rows[hdr]; c0 = H.index("구분")
    # 여러 노선을 한 표에 묶은 파일(611/612 등): 구분 다음 칸이 "노선번호"면 회차마다 노선이 따로 적힘
    rn = c0 + 1 if c0 + 1 < len(H) and H[c0 + 1].replace(" ", "") == "노선번호" else None
    cols = [j for j in range((rn if rn is not None else c0) + 1, len(H)) if H[j] and H[j].replace(" ", "") != "비고"]
    nc = next((j for j in range(c0 + 1, len(H)) if H[j].replace(" ", "") == "비고"), None)
    stops = [H[j] for j in cols]
    meta = " ".join(c for r in rows[:hdr] for c in r if c)
    no = (re.search(r"(\d{2,4}(?:-\d)?)\s*번", meta) or re.search(r"(\d{2,4}(?:-\d)?)", sheet_name) or [None, ""])[1]
    since = (re.search(r"시행일\s*[:：]?\s*([\d.]+)", meta) or [None, ""])[1].strip(".")
    op = (re.search(r"([^\s()\]]*(?:버스|운수|교통|여객)[^\s(]*)\s*\(", meta) or [None, ""])[1]
    title = next((c for r in rows[:hdr] for c in r if "→" in c or "↔" in c), "")
    by = {}
    for r in rows[hdr + 1:]:
        ts = [tm(r[j]) if j < len(r) else "" for j in cols]
        if not any(ts): continue
        k = no
        if rn is not None:
            m = re.search(r"(\d{2,4}(?:-\d)?)", r[rn] if rn < len(r) else "")
            if m: k = m.group(1)
        note = r[nc] if nc is not None and nc < len(r) else ""
        by.setdefault(k, []).append((ts, note))
    out = []
    for k, lst in by.items():
        # 이 노선이 한 번도 서지 않는 정류장 칸은 뺀다
        keep = [i for i in range(len(stops)) if any(t[i] for t, _ in lst)]
        trips = [[t[i] for i in keep] for t, _ in lst]
        notes = {str(n): x for n, (_, x) in enumerate(lst) if x}
        o = {"sheet": sheet_name.strip(), "no": k, "day": day_of(sheet_name, title, FNAME), "title": title, "op": op, "since": since, "stops": [stops[i] for i in keep], "trips": trips}
        if notes: o["notes"] = notes
        out.append(o)
    return out

def main(folder, out):
    global FNAME
    res, seen = {}, set()
    for f in sorted(glob.glob(os.path.join(folder, "*.xlsx"))):
        FNAME = os.path.basename(f)
        try: wb = openpyxl.load_workbook(f, data_only=True)
        except Exception as e: print("skip", f, e); continue
        for name in wb.sheetnames:
            for s in (parse_sheet(wb[name], name) or []):
                if not s["trips"]: continue
                sig = json.dumps([s["no"], s["title"], s["stops"], s["trips"]], ensure_ascii=False)
                if sig in seen: continue   # 같은 노선을 두 번 받은 파일은 한 번만
                seen.add(sig)
                key = s["no"] or os.path.basename(f)
                res.setdefault(key, []).append(s)
    json.dump({"v": 1, "routes": res}, open(out, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    print(len(res), "routes,", sum(len(v) for v in res.values()), "sheets,", sum(len(s["trips"]) for v in res.values() for s in v), "trips →", out)

if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "jeju_tt_raw", sys.argv[2] if len(sys.argv) > 2 else "jeju_tt.json")
