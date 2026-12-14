"""연세대 도서관 좌석 현황(공개 화면)을 모아 library_seats.json + library_archive/YYYY-MM.json 을 만듭니다.

- 로그인 없이 볼 수 있는 공개 요약만 가져와요.
  · 학술정보관·중앙도서관: https://library.yonsei.ac.kr/  (첫 화면 "좌석/실 잔여 현황" 표가 부르는 /seat/info)
  · 언더우드기념도서관: https://uml.yonsei.ac.kr/  (같은 방식의 /seat/info)
- 1순위는 두 사이트가 자기 표를 채울 때 쓰는 공개 JSON(/seat/info)이고,
  그게 막히면 Playwright(Chromium)로 실제 화면을 열어 표에서 읽어요. (--browser / --no-browser)
- 잔여 0석과 "못 읽었음"을 구분해요(status/error). 한 곳이라도 못 읽으면 그 곳만 이전 값을 'stale'로 남기고,
  아무 곳도 못 읽었을 때는 기존 library_seats.json을 **덮어쓰지 않아요**.
- 15분마다 도는 것을 전제로, 같은 값이 이어지면 아카이브에 또 찍지 않아요.
- 공지사항: 두 사이트 첫 화면의 공개 공지(제목·날짜·주소)와 앞쪽 몇 건의 본문 요약을 함께 담아요
  (library_seats.json의 notices). 공지 수집이 실패해도 좌석 수집과 기존 파일은 그대로 둡니다.
- 사용법: python scripts/fetch_library_seats.py --out library_seats.json --archive library_archive
"""
import argparse
import html
import json
import os
import re
import ssl
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

KST = 9 * 3600
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/120.0 Safari/537.36 yonseimap-library-bot/1.0 (+https://github.com/mapsmithlab/yonseimap)")

SITES = [
    # key, 이름, 주소, 좌석예약 안내 주소, 건물 이름 매칭용 이름들
    {'key': 'central', 'name': '중앙도서관', 'host': 'https://library.yonsei.ac.kr',
     'seat_url': 'https://library.yonsei.ac.kr/relation/seat', 'match': ['중앙도서관']},
    {'key': 'academic', 'name': '학술정보관', 'host': 'https://library.yonsei.ac.kr',
     'seat_url': 'https://library.yonsei.ac.kr/relation/seat', 'match': ['학술정보관', '연세삼성학술정보관', '학술정보원']},
    {'key': 'underwood', 'name': '언더우드기념도서관', 'host': 'https://uml.yonsei.ac.kr',
     'seat_url': 'https://uml.yonsei.ac.kr/relation/seat', 'match': ['언더우드기념도서관', '언더우드']},
]
MYSEAT = 'https://seat.yonsei.ac.kr'          # mY-Seat 2 (좌석 예약·층별 지도) — 로그인 필요
ROOMS_YONSEI = [('general', '일반좌석'), ('notebook', '노트북좌석'), ('pc', 'PC좌석'), ('study', '그룹스터디룸')]
ROOMS_UML = [('seat', '일반좌석'), ('pc', 'PC좌석'), ('study', '스터디룸'), ('carrel', '캐럴'),
             ('xr', 'XR'), ('cinema', '시네마'), ('pensee', '펜세'), ('media', '미디어')]
MAX_POINTS = 4000          # 한 달 아카이브에 남기는 최대 점 (15분 × 31일 ≈ 2,976)


def now_kst():
    t = time.gmtime(time.time() + KST)
    return time.strftime('%Y-%m-%dT%H:%M:%S', t) + '+09:00'


def load_json(path, default=None):
    try:
        with open(path, encoding='utf-8') as fo:
            return json.load(fo)
    except Exception:  # noqa: BLE001
        return default


def atomic_write(path, obj):
    d = os.path.dirname(os.path.abspath(path)) or '.'
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, suffix='.tmp')
    os.close(fd)
    with open(tmp, 'w', encoding='utf-8') as fo:
        json.dump(obj, fo, ensure_ascii=False, separators=(',', ':'))
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def _ctx(insecure=False):
    if insecure:
        c = ssl.create_default_context()
        c.check_hostname = False
        c.verify_mode = ssl.CERT_NONE
        return c
    try:
        return ssl.create_default_context()
    except Exception:  # noqa: BLE001
        return None


# ---------------------------------------------------------------- 공지사항
def get_text(url, insecure=False, timeout=25):
    """공지 목록·본문 HTML을 그대로 받아요(로그인 불필요·공개 페이지)."""
    req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,*/*'})
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_ctx(insecure)) as r:
            return r.read().decode('utf-8', 'replace')
    except urllib.error.URLError as e:
        if isinstance(getattr(e, 'reason', None), ssl.SSLError) and not insecure:
            print(f'  인증서 확인 실패 → 확인 없이 다시 시도: {url}', file=sys.stderr)
            return get_text(url, True, timeout)
        raise


NOTICE_HOSTS = [
    {'host': 'https://library.yonsei.ac.kr', 'campus': 'sc', 'list': 6, 'detail': 4},
    {'host': 'https://uml.yonsei.ac.kr', 'campus': 'kj', 'list': 3, 'detail': 2},
]
CONTENT_RE = re.compile(r'/bbs/content/\d+_\d+')


def parse_notices(page, host, campus, limit=6):
    """도서관 첫 화면의 공지 링크(상단 고정 + 일반공지 목록)를 제목·날짜·주소로 뽑아요.

    목록은 <li><a href="/bbs/content/1_123192" title="..."> + <span class="date">2026.12.11</span></li> 모양이라
    같은 <li> 안의 날짜만 그 공지의 날짜로 봅니다(다음 공지 날짜를 잘못 붙이지 않게).
    """
    out, seen = [], set()
    blocks = re.findall(r'<li\b[^>]*>(.*?)</li>', page, re.S) or [page]
    for blk in blocks:
        m = re.search(r'<a\b[^>]*href="([^"]*?/bbs/content/\d+_\d+[^"]*)"[^>]*>(.*?)</a>', blk, re.S)
        if not m:
            continue
        href = m.group(1)
        key = CONTENT_RE.search(href)
        if not key or key.group(0) in seen:
            continue
        tattr = re.search(r'title="([^"]*)"', m.group(0))
        inner = re.sub(r'<[^>]+>', '', m.group(2))
        title = html.unescape(tattr.group(1) if tattr else inner)
        title = re.sub(r'\s+', ' ', title).strip()
        if title.startswith('#'):
            continue
        if len(title) < 4:
            continue
        dm = re.search(r'class="date"[^>]*>\s*([\d.\-/]{8,12})', blk)
        date = dm.group(1).replace('.', '-').replace('/', '-') if dm else ''
        url = href if href.startswith('http') else host + href
        camp = campus
        if url.startswith('https://library.yonsei.ac.kr'):
            camp = 'sc'
        elif url.startswith('https://uml.yonsei.ac.kr'):
            camp = 'kj'
        seen.add(key.group(0))
        out.append({'title': title, 'url': url, 'date': date, 'campus': camp, 'summary': '', 'image': ''})
        if len(out) >= limit:
            break
    return out


def page_text(page):
    t = re.sub(r'<(script|style)[^>]*>.*?</\1>', ' ', page, flags=re.S | re.I)
    t = re.sub(r'<br\s*/?>|</p>|</div>|</li>|</tr>', ' ', t, flags=re.I)
    t = re.sub(r'<[^>]+>', ' ', t)
    t = html.unescape(t)
    return re.sub(r'[ \t\r\n\u00a0]+', ' ', t).strip()


def notice_summary(page, title=''):
    """공지 본문에서 읽기 좋은 200~320자 요약을 만들어요. 그림만 있는 공지는 alt/이미지 주소로 대신합니다."""
    t = page_text(page)
    i = t.find('작성자')
    body = t[i:] if i >= 0 else t
    j = body.find('이메일')
    body = body[j + 3:] if 0 <= j < 80 else body[3:]
    if title:
        k = body.find(title[:20])
        if 0 <= k < 40:
            body = body[k + min(len(title), 60):]
    for mark in ('이전글', '다음글', '목록', 'Quick Menu', '첨부파일', 'COPYRIGHT'):
        k = body.find(mark)
        if k > 0:
            body = body[:k]
    body = re.sub(r'\s+', ' ', body).strip(' -·[]()\t')
    if len(body) < 30:
        imgs = [m.group(0) for m in re.finditer(r'<img[^>]+>', page, re.I)
                if re.search(r'(bbs|upload|editor|attach)', m.group(0), re.I)]
        alt, src = '', ''
        for tag in imgs:
            a = re.search(r'alt="([^"]*)"', tag)
            if a and len(a.group(1).strip()) > 1:
                alt = html.unescape(a.group(1).strip())
                break
        for tag in imgs:
            s = re.search(r'src="([^"]+)"', tag)
            if s and s.group(1).startswith('http'):
                src = s.group(1)
                break
        return {'summary': alt[:300], 'image': src}
    if len(body) > 320:
        cut = body[:320]
        k = max(cut.rfind('. '), cut.rfind('다.'), cut.rfind('요.'), cut.rfind('.'))
        body = (cut[:k + 1] if k > 140 else cut.rstrip(' ,')) + '…'
    return {'summary': body, 'image': ''}


def collect_notices(insecure=False, verbose=True):
    """두 도서관 사이트의 공지 목록을 모으고, 사이트마다 앞쪽 몇 건은 본문 요약까지 붙여요.
    실패해도 예외를 올리지 않습니다(좌석 수집과 기존 파일을 막지 않음)."""
    out = []
    for s in NOTICE_HOSTS:
        try:
            lst = parse_notices(get_text(s['host'] + '/', insecure), s['host'], s['campus'], s['list'])
            if verbose:
                print(f"  공지 {s['host']} → {len(lst)}건")
        except Exception as e:  # noqa: BLE001
            if verbose:
                print(f"  공지 목록 실패 {s['host']}: {e}", file=sys.stderr)
            continue
        for n in lst[:s['detail']]:
            try:
                n.update(notice_summary(get_text(n['url'], insecure), n['title']))
            except Exception as e:  # noqa: BLE001
                if verbose:
                    print(f"  공지 본문 실패 {n['url']}: {e}", file=sys.stderr)
        out.extend(lst)
    # 날짜가 없는 고정 공지는 맨 앞, 나머지는 최신순
    pinned = [n for n in out if not n.get('date')]
    dated = sorted([n for n in out if n.get('date')], key=lambda x: x['date'], reverse=True)
    return pinned + dated


def post_json(url, insecure=False, timeout=25):
    """사이트가 자기 표를 채울 때 부르는 공개 JSON을 그대로 불러요 (로그인 불필요)."""
    data = urllib.parse.urlencode({}).encode()
    req = urllib.request.Request(url, data=data, method='POST', headers={
        'User-Agent': UA, 'Referer': url.rsplit('/seat/', 1)[0] + '/',
        'X-Requested-With': 'XMLHttpRequest', 'Accept': 'application/json, text/javascript, */*; q=0.01',
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_ctx(insecure)) as r:
            return json.loads(r.read().decode('utf-8', 'replace'))
    except urllib.error.URLError as e:
        # 이 실행 환경(사내 CA 미설치 등)에서만 인증서 확인을 건너뛰고 한 번 더 (공개 정보라 위험 없음)
        if isinstance(getattr(e, 'reason', None), ssl.SSLError) and not insecure:
            print(f'  인증서 확인 실패 → 확인 없이 다시 시도: {url}', file=sys.stderr)
            return post_json(url, True, timeout)
        raise


# ---------------------------------------------------------------- 표 → 좌석 수
def _num(v):
    if v is None:
        return None
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return int(v)
    m = re.search(r'(\d+)', str(v).replace(',', ''))
    return int(m.group(1)) if m else None


def parse_yonsei(j):
    """학술정보관·중앙도서관: {center_*, yonsei_*}. 잔여는 *_use 필드(사이트 표의 '잔여석' 칸)에 들어 있어요."""
    libs = []
    for pre, key, name in (('center', 'central', '중앙도서관'), ('yonsei', 'academic', '학술정보관')):
        rooms = []
        for rk, label in ROOMS_YONSEI:
            tot = _num(j.get(f'{pre}_{rk}_total'))
            free = _num(j.get(f'{pre}_{rk}_use'))     # ← 이름은 use지만 화면에는 '잔여석'으로 표시됨
            if tot is None or free is None or tot <= 0:
                continue
            free = max(0, min(free, tot))
            rooms.append({'room': label, 'free': free, 'total': tot})
        if rooms:
            libs.append({'key': key, 'name': name, 'rooms': rooms})
    return libs


def parse_uml(j):
    """언더우드기념도서관: '*_not_use'가 잔여석."""
    rooms = []
    for rk, label in ROOMS_UML:
        tot = _num(j.get(f'{rk}_total'))
        free = _num(j.get(f'{rk}_not_use'))
        if tot is None or free is None or tot <= 0:
            continue
        free = max(0, min(free, tot))
        rooms.append({'room': label, 'free': free, 'total': tot})
    return [{'key': 'underwood', 'name': '언더우드기념도서관', 'rooms': rooms}] if rooms else []


def summarize(lib):
    tot = sum(r['total'] for r in lib['rooms'])
    free = sum(r['free'] for r in lib['rooms'])
    return {**lib, 'free': free, 'total': tot, 'ok': True, 'status': 'ok', 'error': ''}


# ---------------------------------------------------------------- Playwright 대체 경로
def scrape_browser(site, insecure=True):
    """표를 그리는 자바스크립트가 실행된 '진짜 화면'에서 읽어요 (JSON 경로가 막혔을 때)."""
    from playwright.sync_api import sync_playwright  # 여기까지 왔을 때만 필요
    host = site['host']
    with sync_playwright() as p:
        b = p.chromium.launch()
        try:
            pg = b.new_page(ignore_https_errors=insecure)
            pg.goto(host + '/', wait_until='domcontentloaded', timeout=60000)
            pg.wait_for_timeout(4000)
            rows = pg.evaluate("""() => {
              const out = [];
              document.querySelectorAll('.topItem2 table, table').forEach(t => {
                t.querySelectorAll('tbody tr').forEach(tr => {
                  const c = [...tr.querySelectorAll('td')].map(td => td.innerText.trim());
                  if (c.length >= 4 && /\\d/.test(c[0])) out.push(c);
                });
              });
              return out;
            }""")
            return rows
        finally:
            b.close()


def rooms_from_browser(rows, site):
    """'중앙 일반좌석 1290 19 1271' 같은 줄 → 방별 잔여. (0으로 채워진 빈 표는 건너뜀)"""
    want = {'중앙도서관': ('중앙', 'central'), '학술정보관': ('학술', 'academic'), '언더우드기념도서관': ('', 'underwood')}
    pre = want.get(site['name'], ('', site['key']))[0]
    seen, out = set(), []
    for c in rows:
        cell = c[0]
        if pre and pre not in cell:
            continue
        tot, used, free = _num(c[1]), _num(c[2]), _num(c[3])
        if tot is None or tot <= 0 or free is None:
            continue
        label = re.sub(r'^(중앙|학술)\s*', '', cell).strip() or '좌석'
        if label in seen:
            continue
        seen.add(label)
        out.append({'room': label, 'free': min(free, tot), 'total': tot})
    return out


# ---------------------------------------------------------------- 수집
def collect(insecure=False, use_browser=True, verbose=True):
    """사이트별로 좌석표를 읽어 {'ok':[lib...], 'fail':[{key,name,error}]} 로 돌려줘요."""
    ok, fail = [], []
    by_host = {}
    for s in SITES:
        by_host.setdefault(s['host'], []).append(s)
    results = {}
    for host, sites in by_host.items():
        api = host + '/seat/info'
        try:
            j = post_json(api, insecure)
            libs = parse_uml(j) if 'uml.' in host else parse_yonsei(j)
            if not libs:
                raise RuntimeError('좌석 숫자가 비어 있어요')
            for lib in libs:
                results[lib['key']] = lib
            if verbose:
                print(f'  {host} JSON ok → {[l["key"] for l in libs]}')
        except Exception as e:  # noqa: BLE001
            if verbose:
                print(f'  {host} JSON 실패: {e}', file=sys.stderr)
            if not use_browser:
                for s in sites:
                    fail.append({'key': s['key'], 'name': s['name'], 'error': f'JSON: {e}'})
                continue
            for s in sites:
                try:
                    rows = scrape_browser(s, insecure)
                    rooms = rooms_from_browser(rows, s)
                    if not rooms:
                        raise RuntimeError('표에서 좌석 숫자를 못 찾았어요')
                    results[s['key']] = {'key': s['key'], 'name': s['name'], 'rooms': rooms}
                    if verbose:
                        print(f'  {s["name"]} 화면 표 ok ({len(rooms)}개 방)')
                except Exception as e2:  # noqa: BLE001
                    fail.append({'key': s['key'], 'name': s['name'], 'error': f'화면: {e2}'})
    for s in SITES:
        if s['key'] in results:
            ok.append(summarize(results[s['key']]))
    return {'ok': ok, 'fail': fail}


def build(prev, res):
    """이전 파일과 합쳐 최종 library_seats.json 내용을 만들어요."""
    prev_libs = {l.get('key'): l for l in (prev or {}).get('libraries', []) if isinstance(l, dict)}
    libs, stale = [], 0
    for s in SITES:
        new = next((l for l in res['ok'] if l['key'] == s['key']), None)
        if new:
            libs.append({**new, 'name': s['name'], 'url': s['seat_url'], 'match': s['match'],
                         'status': 'ok', 'error': '', 'stale': False})
            continue
        old = prev_libs.get(s['key'])
        err = next((f['error'] for f in res['fail'] if f['key'] == s['key']), 'unknown')
        if old and old.get('ok') and (old.get('free') is not None):
            libs.append({**old, 'name': s['name'], 'url': s['seat_url'], 'match': s['match'],
                         'status': 'stale', 'error': err, 'stale': True})
            stale += 1
        else:
            libs.append({'key': s['key'], 'name': s['name'], 'url': s['seat_url'], 'match': s['match'],
                         'ok': False, 'rooms': [], 'free': None, 'total': None,
                         'status': 'error', 'error': err, 'stale': False})
    good = [l for l in libs if l.get('status') == 'ok']
    status = 'ok' if len(good) == len(SITES) else ('partial' if good else 'error')
    free = sum(l['free'] for l in good) if good else None
    total = sum(l['total'] for l in good) if good else None
    notices = res.get('notices')
    if notices is None:
        notices = (prev or {}).get('notices') or []
    return {
        'updated_at': now_kst(),
        'notices': notices,
        'status': status,
        'stale': stale,
        'free': free,
        'total': total,
        'libraries': libs,
        'errors': [f'{f["name"]}: {f["error"]}' for f in res['fail']],
        'sources': [
            {'name': '연세대학교 학술정보원 (중앙도서관·학술정보관)', 'url': 'https://library.yonsei.ac.kr/'},
            {'name': '언더우드기념도서관', 'url': 'https://uml.yonsei.ac.kr/'},
        ],
        'reserve': {'name': 'mY-Seat 2', 'url': MYSEAT,
                    'note': '좌석 배정·그룹스터디룸 예약과 층별 좌석 지도는 mY-Seat 2에서 할 수 있어요 (로그인 필요).'},
    }


def archive_add(path, data, day=None):
    """시간별 흐름을 library_archive/YYYY-MM.json 에 덧붙여요 (같은 값이 이어지면 건너뜀)."""
    t = data.get('updated_at') or now_kst()
    ym = t[:7]
    p = os.path.join(path, ym + '.json')
    arc = load_json(p, None) or {'month': ym, 'points': []}
    pts = arc.setdefault('points', [])
    point = {'t': t}
    for l in data.get('libraries', []):
        if l.get('status') in ('ok', 'stale') and l.get('free') is not None:
            point[l['key']] = {'f': l['free'], 'a': l['total']}
    sig = lambda x: json.dumps({k: v for k, v in x.items() if k != 't'}, sort_keys=True, ensure_ascii=False)
    if pts and sig(pts[-1]) == sig(point):
        return None                      # 값이 그대로면 점을 더 찍지 않아요
    pts.append(point)
    if len(pts) > MAX_POINTS:
        del pts[:len(pts) - MAX_POINTS]
    arc['month'] = ym
    arc['updated_at'] = t
    arc['note'] = '15분마다 수집한 도서관 잔여좌석 합계 (f=잔여, a=전체). 키: central 중앙도서관 / academic 학술정보관 / underwood 언더우드기념도서관'
    atomic_write(p, arc)
    return p


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default='library_seats.json')
    ap.add_argument('--archive', default='library_archive')
    ap.add_argument('--no-browser', action='store_true', help='JSON 경로만 시도 (Playwright 없이)')
    ap.add_argument('--insecure', action='store_true', help='인증서 확인 없이 (로컬 시험용)')
    ap.add_argument('--no-archive', action='store_true')
    ap.add_argument('--dry-run', action='store_true', help='파일을 쓰지 않고 결과만 출력')
    a = ap.parse_args()

    print('도서관 좌석 수집:', now_kst())
    res = collect(a.insecure, not a.no_browser)
    try:
        res['notices'] = collect_notices(a.insecure)
        print(f"  공지 {len(res['notices'])}건")
    except Exception as e:  # noqa: BLE001  공지가 안 되도 좌석은 그대로 저장
        print(f'  공지 수집 실패(좌석은 계속): {e}', file=sys.stderr)
        res['notices'] = None
    prev = load_json(a.out, None)
    data = build(prev, res)
    print(f"  상태 {data['status']} · 합계 잔여 {data['free']}/{data['total']} · 실패 {len(data['errors'])}")
    for l in data['libraries']:
        print(f"   - {l['name']}: {l['status']} {l.get('free')}/{l.get('total')}"
              + (f" ({l.get('error')})" if l.get('error') else ''))

    if data['status'] == 'error':
        # 아무 곳도 못 읽었으면 좋은 파일을 빈 값으로 덮어쓰지 않아요
        if prev and any(l.get('status') in ('ok', 'stale') for l in prev.get('libraries', [])):
            print('  모두 실패 → 기존 library_seats.json을 그대로 둡니다', file=sys.stderr)
            return 1
    if a.dry_run:
        print(json.dumps(data, ensure_ascii=False, indent=1)[:1200])
        return 0 if data['status'] != 'error' else 1
    atomic_write(a.out, data)
    print('  저장:', a.out)
    if not a.no_archive and any(l.get('status') in ('ok', 'stale') for l in data['libraries']):
        p = archive_add(a.archive, data)
        print('  아카이브:', p or '값이 그대로라 건너뜀')
    return 0 if data['status'] != 'error' else 1


if __name__ == '__main__':
    sys.exit(main())
