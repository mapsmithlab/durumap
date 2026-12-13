"""캠퍼스 POI 변동 기록(poi_changelog.json) + 월별 스냅샷(snapshots/YYYY-MM/)을 만드는 코드.

update_osm.py가 data.json / data_songdo.json을 새로 만들 때 부릅니다.

- 이전 파일과 새 파일을 비교해 **새로 생긴 곳(add) / 없어진 곳(del) / 이름이 바뀐 곳(ren)** 을 뽑아
  poi_changelog.json 뒤에 날짜와 함께 붙여요. 같은 변동을 두 번 기록하지 않고(멱등), 개수는 MAX_ITEMS로 제한해요.
- 그 달 스냅샷(snapshots/2026-12/data.json)이 아직 없으면 새 파일을 그대로 복사해 둬요.
  나중에 "예전엔 이 자리에 뭐가 있었나"를 되짚을 수 있는 원본이에요.
- 실패해도 data.json 갱신 자체는 막지 않습니다(부르는 쪽에서 경고만 남김).

사용법(단독 실행은 시험용):
    python scripts/poi_changelog.py --old a.json --new b.json --log poi_changelog.json
"""
import argparse
import json
import os
import shutil
import sys
import tempfile
import time

# 이름이 있는 지물만 기록해요 (이름 없는 우체통·벤치까지 쌓이면 읽을 수 없어서)
NAME_KEYS = ('name:ko', 'name', 'name:en')

# 분류 이름은 사이트의 다국어 사전(I18N)에 있는 한국어 키와 똑같이 적어요.
AMEN = {
    'restaurant': '식당', 'fast_food': '패스트푸드', 'food_court': '식당', 'cafe': '카페',
    'bank': 'ATM·은행', 'atm': 'ATM·은행', 'pharmacy': '약국', 'toilets': '화장실',
    'library': '도서관', 'parking': '주차장', 'hospital': '병원', 'clinic': '병원',
    'university': '대학', 'college': '대학', 'theatre': '공연장', 'post_office': '우체국',
    'bicycle_rental': '자전거 대여', 'vending_machine': '자판기', 'drinking_water': '정수기',
    'smoking_area': '흡연구역', 'bus_station': '버스정류장', 'marketplace': '상점',
    'place_of_worship': '기타', 'community_centre': '여가', 'studio': '여가',
}
SHOP = {
    'convenience': '편의점', 'bakery': '베이커리', 'hairdresser': '미용실', 'beauty': '미용실',
    'supermarket': '상점', 'greengrocer': '상점', 'butcher': '상점', 'seafood': '상점',
    'clothes': '상점', 'shoes': '상점', 'books': '상점', 'stationery': '상점',
    'mobile_phone': '상점', 'electronics': '상점', 'computer': '상점', 'florist': '상점',
    'sports': '상점', 'department_store': '상점', 'variety_store': '상점',
}
LEISURE = {
    'park': '여가', 'garden': '여가', 'pitch': '여가', 'fitness_centre': '여가',
    'sports_centre': '여가', 'swimming_pool': '여가', 'playground': '여가',
}
TOURISM = {'attraction': '명소', 'museum': '명소', 'gallery': '명소', 'viewpoint': '명소', 'artwork': '명소'}

CAMPS = {  # 남,서,북,동 (update_osm.py의 CAMPS와 같은 경계)
    'sc': '37.5498,126.9191,37.5825,126.9535',
    'kj': '37.366,126.648,37.400,126.692',
}
MAX_ITEMS = 400          # 기록은 최근 400건만 남겨요
MAX_PER_DAY = 120        # 하루에 OSM이 크게 바뀌어도 120건까지만 (앞쪽 = 이름 있는 곳 우선)


def cat_of(p):
    """지물의 분류 이름(사이트 I18N 키). 기록할 만한 곳이 아니면 None."""
    if p.get('amenity') in AMEN:
        return AMEN[p['amenity']]
    if p.get('shop'):
        return SHOP.get(p['shop'], '상점')
    if p.get('tourism') in TOURISM:
        return TOURISM[p['tourism']]
    if p.get('leisure') in LEISURE:
        return LEISURE[p['leisure']]
    if p.get('office') or p.get('craft') or p.get('healthcare'):
        return '사무실' if p.get('office') else '상점'
    if p.get('building') and p.get('name'):
        return '건물'
    return None


def name_of(p):
    for k in NAME_KEYS:
        v = p.get(k)
        if v:
            return str(v).strip()
    return ''


def campus_of(x, y):
    for key, bb in CAMPS.items():
        s, w, n, e = [float(v) for v in bb.split(',')]
        if s <= y <= n and w <= x <= e:
            return key
    return ''


def poi_index(features):
    """{id: {n,c,x,y,camp}} — id가 없는 지물은 이름+좌표로 대신해요."""
    out = {}
    for f in features or []:
        p = (f or {}).get('properties') or {}
        g = (f or {}).get('geometry') or {}
        cat = cat_of(p)
        nm = name_of(p)
        if not cat or not nm:
            continue
        c = g.get('coordinates')
        if not isinstance(c, (list, tuple)) or len(c) < 2 or not isinstance(c[0], (int, float)):
            continue
        key = p.get('id') or f"{nm}@{round(c[0], 6)},{round(c[1], 6)}"
        out[key] = {'n': nm, 'c': cat, 'x': round(c[0], 6), 'y': round(c[1], 6), 'camp': campus_of(c[0], c[1])}
    return out


def load_json(path, default=None):
    try:
        with open(path, encoding='utf-8') as fo:
            return json.load(fo)
    except Exception:  # noqa: BLE001
        return default


def diff(old_idx, new_idx):
    """add / del / ren 목록 (좌표·분류·캠퍼스 포함)."""
    items = []
    for k, v in new_idx.items():
        o = old_idx.get(k)
        if o is None:
            items.append({'a': 'add', 'i': k, **v})
        elif o['n'] != v['n']:
            items.append({'a': 'ren', 'i': k, 'n': v['n'], 'o': o['n'], 'c': v['c'], 'x': v['x'], 'y': v['y'], 'camp': v['camp']})
    for k, o in old_idx.items():
        if k not in new_idx:
            items.append({'a': 'del', 'i': k, **o})
    return items


def sig(it, day):
    return f"{day}|{it['a']}|{it['i']}|{it.get('n', '')}|{it.get('o', '')}"


def atomic_write(path, obj):
    d = os.path.dirname(os.path.abspath(path)) or '.'
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, suffix='.tmp')
    os.close(fd)
    with open(tmp, 'w', encoding='utf-8') as fo:
        json.dump(obj, fo, ensure_ascii=False, separators=(',', ':'))
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def record(old_path, new_data, log_path='poi_changelog.json', snapshots_dir='snapshots',
           camp='sinchon', day=None, max_items=MAX_ITEMS, max_per_day=MAX_PER_DAY, snapshot=True):
    """새 데이터를 기준으로 변동 기록을 남기고, 그 달 스냅샷이 없으면 만들어요.

    old_path: 덮어쓰기 전 data.json (없으면 첫 실행 → 변동 없음으로 보고 기준만 잡아요)
    new_data: 이번에 만들어진 data.json 내용(dict)
    돌려주는 값: {'added':n,'removed':n,'renamed':n,'logged':n,'snapshot':path|None}
    """
    day = day or time.strftime('%Y-%m-%d', time.gmtime(time.time() + 9 * 3600))
    old = load_json(old_path, None)
    old_idx = poi_index((old or {}).get('features')) if isinstance(old, dict) else {}
    new_idx = poi_index(new_data.get('features'))

    res = {'added': 0, 'removed': 0, 'renamed': 0, 'logged': 0, 'snapshot': None}
    items = diff(old_idx, new_idx) if old_idx else []
    res['added'] = sum(1 for x in items if x['a'] == 'add')
    res['removed'] = sum(1 for x in items if x['a'] == 'del')
    res['renamed'] = sum(1 for x in items if x['a'] == 'ren')

    log = load_json(log_path, None) or {}
    if not isinstance(log, dict) or not isinstance(log.get('items'), list):
        log = {'items': []}
    have = {sig(x, x.get('d', '')) for x in log['items']}
    today = sum(1 for x in log['items'] if x.get('d') == day)
    room = max(0, max_per_day - today)
    # 이름이 있는 곳을 먼저, 하루 상한까지만
    picked = []
    for x in items:
        if len(picked) >= room:
            break
        s = sig(x, day)
        if s in have:
            continue
        have.add(s)
        picked.append({'d': day, **x})
    if picked:
        picked.sort(key=lambda x: (x['a'] != 'ren', x['a'] != 'add', x.get('c') or '', x.get('n') or ''))
        log['items'] = (picked + log['items'])[:max_items]
        res['logged'] = len(picked)
    log['version'] = 1
    log['updated_at'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
    log['counts'] = {k: sum(1 for x in log['items'] if x.get('a') == k) for k in ('add', 'del', 'ren')}
    atomic_write(log_path, log)

    if snapshot:
        ym = day[:7]
        fn = 'data.json' if camp == 'sinchon' else 'data_songdo.json'
        sp = os.path.join(snapshots_dir, ym, fn)
        if not os.path.exists(sp):
            os.makedirs(os.path.dirname(sp), exist_ok=True)
            tmp = new_data
            with open(sp, 'w', encoding='utf-8') as fo:
                json.dump(tmp, fo, ensure_ascii=False, separators=(',', ':'))
            res['snapshot'] = sp
        idx_path = os.path.join(snapshots_dir, 'index.json')
        meta = load_json(idx_path, None) or {'months': []}
        months = meta.setdefault('months', [])
        entry = next((m for m in months if m.get('m') == ym), None)
        if entry is None:
            entry = {'m': ym, 'files': []}
            months.append(entry)
        if fn not in entry['files']:
            entry['files'].append(fn)
        months.sort(key=lambda m: m.get('m', ''))
        meta['updated_at'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        atomic_write(idx_path, meta)
    return res


def main():
    ap = argparse.ArgumentParser(description='POI 변동 기록 + 월별 스냅샷 (시험용 단독 실행)')
    ap.add_argument('--old', help='덮어쓰기 전 data.json')
    ap.add_argument('--new', required=True, help='새 data.json')
    ap.add_argument('--log', default='poi_changelog.json')
    ap.add_argument('--snapshots', default='snapshots')
    ap.add_argument('--camp', default='sinchon', choices=sorted(CAMPS))
    ap.add_argument('--day', help='YYYY-MM-DD (기본: 한국 오늘)')
    ap.add_argument('--no-snapshot', action='store_true')
    a = ap.parse_args()
    new = load_json(a.new)
    if not isinstance(new, dict):
        print('새 파일을 읽지 못했어요:', a.new, file=sys.stderr)
        return 1
    r = record(a.old, new, a.log, a.snapshots, a.camp, a.day, snapshot=not a.no_snapshot)
    print(f"신규 {r['added']} · 삭제 {r['removed']} · 이름변경 {r['renamed']} → 기록 {r['logged']}건"
          + (f" · 스냅샷 {r['snapshot']}" if r['snapshot'] else ''))
    return 0


if __name__ == '__main__':
    sys.exit(main())
