import json,sys,collections,os
d=json.load(open(sys.argv[1]))
KEEP=['name','name:ko','name:en','building','amenity','highway','indoor','level','shop','entrance','footway','tunnel','layer','leisure','natural','landuse','opening_hours','wheelchair','cuisine','building:levels','barrier','railway','public_transport','office','healthcare','tourism','area','access','door','locked','foot','oneway','maxspeed','motor_vehicle','motorcar','junction','service','lit','direction','height','location','diameter_crown','branch','brand',
      # v83: 편의시설 버튼·지하철 출구에 필요한 키(예전엔 빠져서 AED·샤워실·충전·출구번호 등이 안 보였음)
      'crossing','crossing:signals','crossing_ref','button_operated',   # v576용: 신호 있는 횡단보도(보행 신호 대기 계산)
      'ref','emergency','craft','device_charging','shower','vending','male','female','step_count','incline','conveying','covered','bridge','level:ref','subway','train','station','network','operator','description']
AREA_KEYS={'building','landuse','leisure','amenity','shop','indoor','area','tourism'}
def isarea(t):
    if t.get('area')=='no':return False
    if t.get('area')=='yes':return True
    if t.get('natural') and t['natural'] not in('tree_row','cliff','coastline'):return True
    if t.get('highway') or t.get('barrier') or t.get('railway'):return False
    return any(k in t for k in AREA_KEYS)
R=lambda p:[round(p['lon'],6),round(p['lat'],6)]
import re
def floor2level(v):
    out=[]
    for x in str(v).replace(',',';').split(';'):
        x=x.strip().upper().replace('층','').replace('F','')
        m=re.fullmatch(r'(B|지하)\s*(\d+)',x)
        if m:out.append(str(-int(m.group(2))));continue
        if re.fullmatch(r'-\d+',x):out.append(x);continue
        if re.fullmatch(r'\d+',x) and int(x)>0:out.append(str(int(x)))
    return ';'.join(out) or None
NAT_DROP={'peninsula','bay','strait','cape','valley','ridge','mountain_range','plateau','plain','isthmus','coastline','arete','saddle'}
def props(t,i):
    if t.get('natural') in NAT_DROP or (t.get('place') and not t.get('building')):return None
    q={k:v for k,v in t.items() if k in KEEP}
    if not q:return None
    if 'level' not in q and 'addr:floor' in t:
        l=floor2level(t['addr:floor'])
        if l is not None:q['level']=l;q['_kr']=1
    q.pop('area',None);q['id']=i;return q
def rings(ws):
    ws=[w[:] for w in ws if len(w)>1];out=[]
    while ws:
        r=ws.pop(0)
        while r[0]!=r[-1]:
            for j,w in enumerate(ws):
                if w[0]==r[-1]:r+=w[1:];break
                if w[-1]==r[-1]:r+=w[::-1][1:];break
                if w[-1]==r[0]:r=w+r[1:];break
                if w[0]==r[0]:r=w[::-1]+r[1:];break
            else:break
            ws.pop(j)
        if r[0]==r[-1] and len(r)>=4:out.append(r)
    return out
fs=[];c=collections.Counter()
for e in d['elements']:
    t=e.get('tags',{})
    if e['type']=='node':
        p=props(t,'node/%d'%e['id'])
        if p:fs.append({'type':'Feature','properties':p,'geometry':{'type':'Point','coordinates':[round(e['lon'],6),round(e['lat'],6)]}});c['n']+=1
    elif e['type']=='way':
        p=props(t,'way/%d'%e['id'])
        if not p or 'geometry' not in e:continue
        g=[R(x) for x in e['geometry'] if x]
        if len(g)<2:continue
        if g[0]==g[-1] and len(g)>=4 and isarea(t):geom={'type':'Polygon','coordinates':[g]}
        else:geom={'type':'LineString','coordinates':g}
        fs.append({'type':'Feature','properties':p,'geometry':geom});c['w']+=1
    elif e['type']=='relation':
        p=props(t,'relation/%d'%e['id'])
        if not p:continue
        outer=[[R(x) for x in m['geometry'] if x] for m in e.get('members',[]) if m.get('type')=='way' and m.get('role')!='inner' and m.get('geometry')]
        inner=[[R(x) for x in m['geometry'] if x] for m in e.get('members',[]) if m.get('type')=='way' and m.get('role')=='inner' and m.get('geometry')]
        ro=rings(outer);ri=rings(inner)
        if not ro:continue
        geom={'type':'MultiPolygon','coordinates':[[r] for r in ro]} if len(ro)>1 or not ri else {'type':'Polygon','coordinates':[ro[0]]+ri}
        fs.append({'type':'Feature','properties':p,'geometry':geom});c['r']+=1
# --- 층 번호 통일: 우리식(1=지상1층, -1=B1) ---
def inring(x,y,r):
    cc=False
    for i in range(len(r)-1):
        x1,y1=r[i];x2,y2=r[i+1]
        if (y1>y)!=(y2>y) and x<(x2-x1)*(y-y1)/(y2-y1)+x1:cc=not cc
    return cc
KR_AREA=[f['geometry']['coordinates'] for f in fs if f['properties']['id']=='relation/18619603']  # 형이 한국식으로 넣은 캠퍼스
def first(g):
    t,c0=g['type'],g['coordinates']
    return c0 if t=='Point' else c0[0] if t=='LineString' else c0[0][0] if t=='Polygon' else c0[0][0][0]
nk=0;no=0;fromlayer=0;fromname=0
NAMEFL=re.compile(r'(?:지하\s*(\d+)\s*층|B(\d+)(?:층|F)?|(\d+)\s*층)')
for f in fs:
    p=f['properties']
    camp=any(inring(*first(f['geometry']),P[0]) for P in KR_AREA)
    if p.get('level') is None and camp:
        indoorish=p.get('indoor') or p.get('highway') in('corridor','elevator') or f['geometry']['type']=='Point'
        ly=str(p.get('layer','')).strip()
        if indoorish and re.fullmatch(r'-?\d+',ly) and ly!='0':
            p['level']=ly;p['_kr']=1;fromlayer+=1
        else:
            m=NAMEFL.search(p.get('name') or '')
            if m and (p.get('indoor') or p.get('highway') in('corridor','steps','elevator') or f['geometry']['type']=='Point'):
                p['level']=str(-int(m.group(1) or m.group(2))) if (m.group(1) or m.group(2)) else m.group(3);p['_kr']=1;fromname+=1
    if p.get('level') is None:continue
    kr=p.pop('_kr',0) or camp
    out=[]
    for x in str(p['level']).split(';'):
        x=x.strip()
        if not re.fullmatch(r'-?\d+',x):continue
        n=int(x)
        if kr:n=1 if n==0 else n
        else:n=n+1 if n>=0 else n
        out.append(str(n))
    if out:p['level']=';'.join(dict.fromkeys(out))
    else:p.pop('level')
    if kr:nk+=1
    else:no+=1
print('korean-style',nk,'osm-style',no,'from layer',fromlayer,'from name',fromname)
json.dump({'type':'FeatureCollection','features':fs},open(sys.argv[2],'w'),ensure_ascii=False,separators=(',',':'))
print(c,len(fs),os.path.getsize(sys.argv[2]))
