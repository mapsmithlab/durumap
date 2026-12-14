"""수강편람 응답 파일(형이 직접 저장한 것) → 두루맵 과목 목록

입력: courses_raw/<학년도-학기>/*.json
      연세포털 수강편람에서 조회한 뒤 개발자도구 Network의 findAtnlcHandbList.do 응답을
      'Copy response'로 복사해 저장한 파일. 한 파일에 여러 응답을 줄바꿈으로 이어 붙여도 돼요.
출력: courses/<학년도-학기>.json   {sem, updated, n, list:[{c,n,p,t,r,cr,hy,k,d,m,e,g,cp,nt}]}
      courses/index.json          {sems:[{id,n,updated}]}  (최신 학기 먼저)

학교 서버에는 접속하지 않아요. 저장소에 올라온 파일만 바꿔요.
"""
import json, os, re, sys, glob, datetime

RAW, OUT = 'courses_raw', 'courses'

def objs(text):
    """파일 안의 JSON 덩어리들을 차례로 꺼내요(여러 응답을 이어 붙인 경우 대비)."""
    dec, i, n = json.JSONDecoder(), 0, len(text)
    while i < n:
        while i < n and text[i] in ' \t\r\n,':
            i += 1
        if i >= n:
            break
        try:
            o, j = dec.raw_decode(text, i)
        except json.JSONDecodeError:
            k = text.find('{', i + 1)
            if k < 0:
                break
            i = k
            continue
        yield o
        i = j

def rows(o):
    if isinstance(o, list):
        for x in o:
            yield from rows(x)
    elif isinstance(o, dict):
        for k, v in o.items():
            if isinstance(v, list) and v and isinstance(v[0], dict) and 'subjtNm' in v[0]:
                yield from v
            elif isinstance(v, (dict, list)):
                yield from rows(v)

def s(v):
    return re.sub(r'\s+', ' ', str(v)).strip() if v not in (None, '') else ''

def conv(r):
    code = s(r.get('subjtnbCorsePrcts')) or '-'.join(x for x in [s(r.get('subjtnb')), s(r.get('corseDvclsNo')), s(r.get('prctsCorseDvclsNo'))] if x)
    o = {
        'c': code, 'n': s(r.get('subjtNm')), 'p': s(r.get('cgprfNm')),
        't': s(r.get('lctreTimeNm')), 'r': s(r.get('lecrmNm')),
        'cr': r.get('cdt'), 'hy': s(r.get('hy')), 'k': s(r.get('subsrtDivNm')),
        'd': s(r.get('estblDeprtNm')), 'm': s(r.get('subjtClNm')),
        'e': s(r.get('srclnLctreLangDivNm')), 'g': s(r.get('gradeEvlMthdDivNm')),
        'cp': s(r.get('campsDivNm')), 'nt': s(r.get('atntnMattrDesc')),
    }
    if s(r.get('subjtSbtlNm')):
        o['n'] += ' - ' + s(r.get('subjtSbtlNm'))
    if s(r.get('rmvlcYn')) == '1':
        o['x'] = 1   # 폐강
    return {k: v for k, v in o.items() if v not in ('', None)}

def main():
    os.makedirs(OUT, exist_ok=True)
    now = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9))).strftime('%Y-%m-%d %H:%M')
    sems = []
    for d in sorted(glob.glob(os.path.join(RAW, '*'))):
        if not os.path.isdir(d):
            continue
        sem = os.path.basename(d)
        if not re.fullmatch(r'\d{4}-[12SW겨여]\w*', sem):
            print('학기 폴더 이름은 2027-1 처럼 해주세요:', sem); continue
        seen = {}
        for f in sorted(glob.glob(os.path.join(d, '*.json')) + glob.glob(os.path.join(d, '*.txt'))):
            txt = open(f, encoding='utf-8-sig').read()
            k = 0
            for o in objs(txt):
                for r in rows(o):
                    c = conv(r)
                    if c.get('n'):
                        seen[(c['c'], c.get('d', ''))] = c; k += 1
            print(f'{f}: {k}개')
        lst = sorted(seen.values(), key=lambda c: (c.get('d', ''), c['c']))
        path = os.path.join(OUT, sem + '.json')
        old = json.load(open(path, encoding='utf-8')) if os.path.exists(path) else None
        upd = old['updated'] if old and old.get('list') == lst else now
        json.dump({'sem': sem, 'updated': upd, 'n': len(lst), 'list': lst}, open(path, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
        sems.append({'id': sem, 'n': len(lst), 'updated': upd})
        print(f'→ {path}: {len(lst)}과목')
    sems.sort(key=lambda x: x['id'], reverse=True)
    json.dump({'sems': sems}, open(os.path.join(OUT, 'index.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    return 0

if __name__ == '__main__':
    sys.exit(main())
