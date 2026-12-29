#!/usr/bin/env python3
"""출입구 사진 목록 만들기: doors/*.jpg → doors/index.json

파일 이름 규칙(OSM 출입구 점 번호)
  12556885288.jpg      밖에서 본 모습
  12556885288-2.jpg    밖에서 본 모습 둘째 장(멀리서 등), -3, -4 …
  12556885288-in.jpg   안에서 본 모습(나갈 때 보여줘요), -in2, -in3 …

파일 이름 규칙(복도·통로) — door_photo.html이 만들어 줘요
  p37564512_126938511_L2_90.jpg     위도·경도(백만 배)_층_보는 쪽(북 0·동 90)
  p37564512_126938511_Lx_90_2.jpg   층 표시가 없는 길(바깥·연결 통로), 둘째 장

- 사진에 촬영 위치 같은 숨은 정보(EXIF)가 있거나 너무 크면 다시 저장해서 지워요.
  (이미 올린 원본은 저장소 기록에 남으니, 올리기 전에 door_photo.html로 줄이는 게 원칙이에요)
- OSM에서 점이 지워져도 사진을 다시 찾을 수 있게 위치와 이름을 함께 적어 둬요.
"""
import datetime as dt, io, json, os, re, sys
from PIL import Image, ImageOps

ROOT = sys.argv[1] if len(sys.argv) > 1 else "."
D = os.path.join(ROOT, "doors")
MAX_SIDE, MAX_BYTES = 1280, 260_000
NAME = re.compile(r"^(\d{5,12})(?:-(in)?(\d*))?\.jpe?g$", re.I)

WAY = re.compile(r"^(p(\d{8})_(\d{9})_L(x|-?\d{1,2})_(\d{1,3}))(?:_(\d+))?\.jpe?g$", re.I)


def clean(path):
    """숨은 정보가 있거나 크면 다시 저장. 읽을 수 없으면 False"""
    try:
        im = Image.open(path); im.load()
    except Exception as e:
        print("읽을 수 없는 사진:", os.path.basename(path), e); return False
    big = max(im.size) > MAX_SIDE or os.path.getsize(path) > MAX_BYTES
    if im.format == "JPEG" and not big and not im.getexif() and "exif" not in im.info and "xmp" not in im.info:
        return True
    print("다시 저장(크기·숨은 정보):", os.path.basename(path))
    im = ImageOps.exif_transpose(im).convert("RGB")
    im.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
    out = Image.new("RGB", im.size); out.paste(im)
    for q in (76, 68, 60, 52):
        b = io.BytesIO(); out.save(b, "JPEG", quality=q, progressive=True)
        if b.tell() <= MAX_BYTES: break
    with open(path, "wb") as f: f.write(b.getvalue())
    return True


def main():
    os.makedirs(D, exist_ok=True)
    idx = os.path.join(D, "index.json")
    try:
        J = json.load(open(idx, encoding="utf-8")); old = J.get("d", {}); oldp = {q["id"]: q for q in J.get("p", [])}
    except Exception:
        old, oldp = {}, {}
    pts = {}
    for fn in ("data.json", "data_songdo.json"):
        try:
            for f in json.load(open(os.path.join(ROOT, fn), encoding="utf-8"))["features"]:
                if f["geometry"]["type"] == "Point":
                    pts[str(f["properties"].get("id", "")).replace("node/", "")] = f
        except Exception as e:
            print(fn, "못 읽음:", e)
    today = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=9)).strftime("%Y-%m-%d")
    out, bad, way = {}, [], {}
    for fn in sorted(os.listdir(D)):
        if not re.search(r"\.(jpe?g|png|webp|heic)$", fn, re.I): continue
        w = WAY.match(fn)
        if w and clean(os.path.join(D, fn)):
            q = way.setdefault(w.group(1), {"id": w.group(1), "f": [], "ll": [int(w.group(2)) / 1e6, int(w.group(3)) / 1e6],
                                            "lv": None if w.group(4).lower() == "x" else int(w.group(4)), "b": int(w.group(5)) % 360})
            q["f"].append((int(w.group(6) or 1), fn)); continue
        m = NAME.match(fn)
        if not m or not clean(os.path.join(D, fn)):
            bad.append(fn); continue
        i, ins, no = m.group(1), bool(m.group(2)), int(m.group(3) or 1)
        out.setdefault(i, {"o": [], "i": []})["i" if ins else "o"].append((no, fn))
    for i, x in out.items():
        for k in ("o", "i"): x[k] = [f for _, f in sorted(x[k])]
        p, e = pts.get(i), old.get(i, {})
        if p:
            c = p["geometry"]["coordinates"]; x["ll"] = [round(c[1], 7), round(c[0], 7)]
            x["n"] = p["properties"].get("name", "")
        else:
            if e.get("ll"): x["ll"] = e["ll"]
            x["n"] = e.get("n", ""); print("지도에 없는 번호:", i)
        same = e and e.get("o") == x["o"] and e.get("i") == x["i"]
        x["t"] = e["t"] if same and e.get("t") else today
    for i, q in way.items():
        q["f"] = [f for _, f in sorted(q["f"])]; e = oldp.get(i, {})
        q["t"] = e["t"] if e.get("f") == q["f"] and e.get("t") else today
    if bad: print("이름이 규칙과 달라 건너뜀:", ", ".join(bad))
    new = {"v": 1, "d": dict(sorted(out.items())), "p": [way[k] for k in sorted(way)]}
    txt = json.dumps(new, ensure_ascii=False, indent=1) + "\n"
    if not os.path.exists(idx) or open(idx, encoding="utf-8").read() != txt:
        with open(idx, "w", encoding="utf-8") as f: f.write(txt)
    print(f"출입구 {len(out)}곳, 사진 {sum(len(x['o']) + len(x['i']) for x in out.values())}장 · 통로 {len(way)}곳, 사진 {sum(len(q['f']) for q in way.values())}장")


if __name__ == "__main__":
    main()
