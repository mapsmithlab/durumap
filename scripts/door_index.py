#!/usr/bin/env python3
"""출입구 사진 목록 만들기: doors/*.jpg → doors/index.json

파일 이름 규칙(OSM 출입구 점 번호)
  12556885288.jpg      밖에서 본 모습
  12556885288-2.jpg    밖에서 본 모습 둘째 장(멀리서 등), -3, -4 …
  12556885288-in.jpg   안에서 본 모습(나갈 때 보여줘요), -in2, -in3 …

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
        old = json.load(open(idx, encoding="utf-8")).get("d", {})
    except Exception:
        old = {}
    pts = {}
    for fn in ("data.json", "data_songdo.json"):
        try:
            for f in json.load(open(os.path.join(ROOT, fn), encoding="utf-8"))["features"]:
                if f["geometry"]["type"] == "Point":
                    pts[str(f["properties"].get("id", "")).replace("node/", "")] = f
        except Exception as e:
            print(fn, "못 읽음:", e)
    today = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=9)).strftime("%Y-%m-%d")
    out, bad = {}, []
    for fn in sorted(os.listdir(D)):
        if not re.search(r"\.(jpe?g|png|webp|heic)$", fn, re.I): continue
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
    if bad: print("이름이 규칙과 달라 건너뜀:", ", ".join(bad))
    new = {"v": 1, "d": dict(sorted(out.items()))}
    txt = json.dumps(new, ensure_ascii=False, indent=1) + "\n"
    if not os.path.exists(idx) or open(idx, encoding="utf-8").read() != txt:
        with open(idx, "w", encoding="utf-8") as f: f.write(txt)
    print(f"출입구 {len(out)}곳, 사진 {sum(len(x['o']) + len(x['i']) for x in out.values())}장")


if __name__ == "__main__":
    main()
