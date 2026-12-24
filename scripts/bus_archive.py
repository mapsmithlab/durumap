"""(v551용) 서대문03·서대문04·M6724 운행 기록 백업 + 요일별 예상시간표 만들기 (GitHub Actions에서 매일 새벽 실행)

1) 연대맵 중계 서버(/history)에서 하루치 버스 위치 기록을 받아 history/<노선>/<날짜>.json 으로 영구 보관해요.
   (2026-12-13부터 모든 날짜, 한 번 받은 날은 다시 받지 않아요)
2) 모든 기록으로 정류장별 '지나간 시각'을 추정하고,
   월·화·수·목·금·토·일 + 평일 공휴일(hol)로 나눠 예상시각/가장 빠른/가장 늦은/날짜별 기록을 만들어
   stats/<노선>/index.json, stats/<노선>/<정류장순번>.json 으로 저장해요.

사용법: python scripts/bus_archive.py [--api URL] [--route 서대문03] [--offline]
"""
import argparse, datetime as dt, gzip, hashlib, json, os, statistics, sys, urllib.parse, urllib.request

API = "https://yonseimap-bus.mapsmithlab.workers.dev"
START = dt.date(2026, 12, 13)
# v186: 경기도 광역버스(서버 D1 기록) — 기록 시작일과 /history?route= 로 노선별로 받아요
GG_ROUTES = {"고양1000": dt.date(2026, 12, 18), "수원7770": dt.date(2026, 12, 18), "용인8100": dt.date(2026, 12, 18),
             "성남3330": dt.date(2026, 12, 18), "수원7800": dt.date(2026, 12, 18),
             "용인1500-2": dt.date(2026, 12, 18), "구리1650": dt.date(2026, 12, 18), "수원7780": dt.date(2026, 12, 18)}
# 서울시 API로 기록하는 노선 중 늦게 추가한 것(Cloudflare 변수 ROUTES에 넣어요) — 기록 시작일
SE_START = {"신안3004R": dt.date(2026, 12, 25), "신안증도2R": dt.date(2026, 12, 25), "봉화24": dt.date(2026, 12, 25), "하동6-3": dt.date(2026, 12, 25), "하동6-2": dt.date(2026, 12, 25), "보령508": dt.date(2026, 12, 25), "보령804": dt.date(2026, 12, 25), "보령806-1": dt.date(2026, 12, 25), "보령806-3": dt.date(2026, 12, 25), "영월201": dt.date(2026, 12, 25), "진안100": dt.date(2026, 12, 25), "진안64": dt.date(2026, 12, 25), "진안59": dt.date(2026, 12, 25), "진안60": dt.date(2026, 12, 25), "청송400": dt.date(2026, 12, 25), "청송640": dt.date(2026, 12, 25), "청송540": dt.date(2026, 12, 25), "청송541": dt.date(2026, 12, 25), "청송591": dt.date(2026, 12, 25), "청송641": dt.date(2026, 12, 25), "영덕212": dt.date(2026, 12, 25), "영덕232": dt.date(2026, 12, 25), "영덕201": dt.date(2026, 12, 25), "영덕203": dt.date(2026, 12, 25), "영덕202": dt.date(2026, 12, 25), "영덕213": dt.date(2026, 12, 25), "신안임자하우": dt.date(2026, 12, 25), "신안지도봉리": dt.date(2026, 12, 25), "고흥11": dt.date(2026, 12, 25), "고흥632": dt.date(2026, 12, 25), "고흥12": dt.date(2026, 12, 25), "고흥400": dt.date(2026, 12, 25), "고흥100": dt.date(2026, 12, 25), "구례4-10": dt.date(2026, 12, 25), "구례6-3": dt.date(2026, 12, 25), "구례5-3": dt.date(2026, 12, 25), "구례10-1": dt.date(2026, 12, 25), "구례9-3": dt.date(2026, 12, 25), "함양272": dt.date(2026, 12, 25), "함양212": dt.date(2026, 12, 25), "함양241": dt.date(2026, 12, 25), "함양291": dt.date(2026, 12, 25), "함양151": dt.date(2026, 12, 25), "함양161": dt.date(2026, 12, 25), "함양141": dt.date(2026, 12, 25), "산청94": dt.date(2026, 12, 25), "의령2-70": dt.date(2026, 12, 25), "의령888": dt.date(2026, 12, 25), "단양304": dt.date(2026, 12, 25), "단양911": dt.date(2026, 12, 25), "단양111": dt.date(2026, 12, 25), "영동635": dt.date(2026, 12, 25), "영동511": dt.date(2026, 12, 25), "영동125": dt.date(2026, 12, 25), "영동412": dt.date(2026, 12, 25), "영동414": dt.date(2026, 12, 25), "순창-구림-쌍치": dt.date(2026, 12, 25), "순창-상죽-순창": dt.date(2026, 12, 25), "순창복흥-순창": dt.date(2026, 12, 25), "순창-복흥-정읍": dt.date(2026, 12, 25), "순창-향가-순창": dt.date(2026, 12, 25), "임실오수-동계": dt.date(2026, 12, 25), "임실-백운-임실": dt.date(2026, 12, 25), "임실운암-기암-동곡": dt.date(2026, 12, 25), "임실오수-산서-오수": dt.date(2026, 12, 25), "무주3-1": dt.date(2026, 12, 25), "무주3-4": dt.date(2026, 12, 25), "남해408": dt.date(2026, 12, 25), "남해020": dt.date(2026, 12, 25), "봉화22": dt.date(2026, 12, 25), "봉화16": dt.date(2026, 12, 25), "하동12-5": dt.date(2026, 12, 25), "하동15-1": dt.date(2026, 12, 25), "보령717": dt.date(2026, 12, 25), "보령801": dt.date(2026, 12, 25), "영월15": dt.date(2026, 12, 25), "영월20": dt.date(2026, 12, 25), "진안41": dt.date(2026, 12, 25), "진안44": dt.date(2026, 12, 25), "신안증도2": dt.date(2026, 12, 25), "고흥500": dt.date(2026, 12, 25), "고흥120": dt.date(2026, 12, 25), "고흥13": dt.date(2026, 12, 25), "고흥112": dt.date(2026, 12, 25), "구례6-1": dt.date(2026, 12, 25), "함양111": dt.date(2026, 12, 25), "함양211": dt.date(2026, 12, 25), "함양112": dt.date(2026, 12, 25), "산청12": dt.date(2026, 12, 25), "산청75": dt.date(2026, 12, 25), "의령2-50": dt.date(2026, 12, 25), "의령999": dt.date(2026, 12, 25), "단양622": dt.date(2026, 12, 25), "옥천521": dt.date(2026, 12, 25), "옥천801": dt.date(2026, 12, 25), "영동634": dt.date(2026, 12, 25), "영동510": dt.date(2026, 12, 25), "영동121": dt.date(2026, 12, 25), "영동420": dt.date(2026, 12, 25), "고령606-14": dt.date(2026, 12, 25), "순창-복흥": dt.date(2026, 12, 25), "임실운암-관촌": dt.date(2026, 12, 25), "임실오수-관기": dt.date(2026, 12, 25), "남해402": dt.date(2026, 12, 25), "남해804": dt.date(2026, 12, 25), "남해406": dt.date(2026, 12, 25), "남해802": dt.date(2026, 12, 25), "청송561": dt.date(2026, 12, 25), "청송651": dt.date(2026, 12, 25), "청송401": dt.date(2026, 12, 25), "봉화12": dt.date(2026, 12, 25), "봉화23": dt.date(2026, 12, 25), "봉화28": dt.date(2026, 12, 25), "하동17-3": dt.date(2026, 12, 25), "신안3004": dt.date(2026, 12, 25), "신안증도1": dt.date(2026, 12, 25), "광양23": dt.date(2026, 12, 25), "순천69": dt.date(2026, 12, 25), "춘천13": dt.date(2026, 12, 25), "경산911": dt.date(2026, 12, 25), "영주5": dt.date(2026, 12, 25), "칠곡31": dt.date(2026, 12, 25), "칠곡20": dt.date(2026, 12, 25), "사천75": dt.date(2026, 12, 25), "사천72": dt.date(2026, 12, 25), "서산500": dt.date(2026, 12, 25), "양산17": dt.date(2026, 12, 25), "양산56": dt.date(2026, 12, 25), "익산333": dt.date(2026, 12, 25), "익산555": dt.date(2026, 12, 25), "군산25": dt.date(2026, 12, 25), "군산24": dt.date(2026, 12, 25), "군산27": dt.date(2026, 12, 25), "충주121": dt.date(2026, 12, 25), "공주700": dt.date(2026, 12, 25), "공주610": dt.date(2026, 12, 25), "동해313": dt.date(2026, 12, 25), "동해121": dt.date(2026, 12, 25), "완주500": dt.date(2026, 12, 25), "완주33": dt.date(2026, 12, 25), "완주34": dt.date(2026, 12, 25), "증평109": dt.date(2026, 12, 25), "증평111": dt.date(2026, 12, 25), "횡성2": dt.date(2026, 12, 25), "영월77": dt.date(2026, 12, 25), "광양991": dt.date(2026, 12, 25), "광양11-2": dt.date(2026, 12, 25), "보령102-1": dt.date(2026, 12, 25), "순천20": dt.date(2026, 12, 25), "순천555": dt.date(2026, 12, 25), "춘천101": dt.date(2026, 12, 25), "춘천101-1": dt.date(2026, 12, 25), "광양88": dt.date(2026, 12, 25), "광양1000": dt.date(2026, 12, 25), "광양12": dt.date(2026, 12, 25), "광양1001": dt.date(2026, 12, 25), "광양24": dt.date(2026, 12, 25), "순천66": dt.date(2026, 12, 25), "순천23": dt.date(2026, 12, 25), "순천59": dt.date(2026, 12, 25), "순천100": dt.date(2026, 12, 25), "순천101": dt.date(2026, 12, 25), "순천88": dt.date(2026, 12, 25), "순천111": dt.date(2026, 12, 25), "춘천100": dt.date(2026, 12, 25), "춘천10": dt.date(2026, 12, 25), "춘천12": dt.date(2026, 12, 25), "춘천100-1": dt.date(2026, 12, 25), "춘천400": dt.date(2026, 12, 25), "춘천2": dt.date(2026, 12, 25), "춘천10-1": dt.date(2026, 12, 25), "보령503": dt.date(2026, 12, 25), "보령708": dt.date(2026, 12, 25), "보령201": dt.date(2026, 12, 25), "보령201-1": dt.date(2026, 12, 25), "보령301": dt.date(2026, 12, 25), "보령700": dt.date(2026, 12, 25), "보령600": dt.date(2026, 12, 25), "경산남천1": dt.date(2026, 12, 25), "경산818": dt.date(2026, 12, 25), "경산949": dt.date(2026, 12, 25), "경산100": dt.date(2026, 12, 25), "경산100-1": dt.date(2026, 12, 25), "경산990": dt.date(2026, 12, 25), "경산809": dt.date(2026, 12, 25), "영주22": dt.date(2026, 12, 25), "영주2": dt.date(2026, 12, 25), "영주23": dt.date(2026, 12, 25), "영주25": dt.date(2026, 12, 25), "영주26": dt.date(2026, 12, 25), "영주225": dt.date(2026, 12, 25), "영주2-1": dt.date(2026, 12, 25), "칠곡360": dt.date(2026, 12, 25), "칠곡160": dt.date(2026, 12, 25), "칠곡11-7": dt.date(2026, 12, 25), "칠곡12": dt.date(2026, 12, 25), "칠곡12-1": dt.date(2026, 12, 25), "칠곡163": dt.date(2026, 12, 25), "사천113": dt.date(2026, 12, 25), "사천101": dt.date(2026, 12, 25), "사천105": dt.date(2026, 12, 25), "사천102": dt.date(2026, 12, 25), "사천194": dt.date(2026, 12, 25), "사천230": dt.date(2026, 12, 25), "사천160": dt.date(2026, 12, 25), "서산380": dt.date(2026, 12, 25), "서산510": dt.date(2026, 12, 25), "서산451": dt.date(2026, 12, 25), "서산201": dt.date(2026, 12, 25), "서산670": dt.date(2026, 12, 25), "양산16": dt.date(2026, 12, 25), "양산132": dt.date(2026, 12, 25), "익산3100": dt.date(2026, 12, 25), "익산3200": dt.date(2026, 12, 25), "군산54": dt.date(2026, 12, 25), "군산44": dt.date(2026, 12, 25), "군산42": dt.date(2026, 12, 25), "군산52": dt.date(2026, 12, 25), "군산53": dt.date(2026, 12, 25), "군산86": dt.date(2026, 12, 25), "군산71": dt.date(2026, 12, 25), "군산72": dt.date(2026, 12, 25), "충주77": dt.date(2026, 12, 25), "충주88": dt.date(2026, 12, 25), "충주급행1": dt.date(2026, 12, 25), "충주급행2": dt.date(2026, 12, 25), "공주150": dt.date(2026, 12, 25), "공주600": dt.date(2026, 12, 25), "공주100": dt.date(2026, 12, 25), "공주125": dt.date(2026, 12, 25), "공주130": dt.date(2026, 12, 25), "공주570": dt.date(2026, 12, 25), "공주320": dt.date(2026, 12, 25), "공주310": dt.date(2026, 12, 25), "공주770": dt.date(2026, 12, 25), "공주900": dt.date(2026, 12, 25), "하동A2": dt.date(2026, 12, 25), "예산430-1": dt.date(2026, 12, 25), "예산430-2": dt.date(2026, 12, 25), "예산903": dt.date(2026, 12, 25), "예산110": dt.date(2026, 12, 25), "예산420": dt.date(2026, 12, 25), "예산110-1": dt.date(2026, 12, 25), "횡성10(순환)": dt.date(2026, 12, 25), "횡성45(청일)": dt.date(2026, 12, 25), "횡성70(둔내)": dt.date(2026, 12, 25), "횡성11(순환)": dt.date(2026, 12, 25), "횡성21(구룡사)": dt.date(2026, 12, 25), "횡성50(상창봉)": dt.date(2026, 12, 25), "영월50": dt.date(2026, 12, 25), "담양1-1": dt.date(2026, 12, 25), "담양3-1": dt.date(2026, 12, 25), "담양311": dt.date(2026, 12, 25), "화순217": dt.date(2026, 12, 25), "화순218": dt.date(2026, 12, 25), "화순218-1": dt.date(2026, 12, 25), "화순200": dt.date(2026, 12, 25), "홍천330-1": dt.date(2026, 12, 25), "홍천120": dt.date(2026, 12, 25), "홍천500": dt.date(2026, 12, 25), "상주970": dt.date(2026, 12, 25), "상주940": dt.date(2026, 12, 25), "상주960": dt.date(2026, 12, 25), "상주950": dt.date(2026, 12, 25), "상주45-1": dt.date(2026, 12, 25), "상주580": dt.date(2026, 12, 25), "상주910": dt.date(2026, 12, 25), "해남2": dt.date(2026, 12, 25), "해남233": dt.date(2026, 12, 25), "해남359": dt.date(2026, 12, 25), "정읍151-5": dt.date(2026, 12, 25), "정읍121": dt.date(2026, 12, 25), "정읍211": dt.date(2026, 12, 25), "정읍231": dt.date(2026, 12, 25), "의성230": dt.date(2026, 12, 25), "의성140": dt.date(2026, 12, 25), "의성2": dt.date(2026, 12, 25), "의성511": dt.date(2026, 12, 25), "의성271-1": dt.date(2026, 12, 25), "김천885-5": dt.date(2026, 12, 25), "울진후포-울진(113)": dt.date(2026, 12, 25), "울진매화역-울진(113)": dt.date(2026, 12, 25), "울진108": dt.date(2026, 12, 25), "울진112": dt.date(2026, 12, 25), "울진110": dt.date(2026, 12, 25), "울진109": dt.date(2026, 12, 25), "여수102": dt.date(2026, 12, 25), "통영676": dt.date(2026, 12, 25), "정읍91": dt.date(2026, 12, 25), "봉화58": dt.date(2026, 12, 25), "삼척60": dt.date(2026, 12, 25), "삼척51-3": dt.date(2026, 12, 25), "해남322": dt.date(2026, 12, 25), "해남362": dt.date(2026, 12, 25), "김천116": dt.date(2026, 12, 25), "김천885-3": dt.date(2026, 12, 25), "여수103": dt.date(2026, 12, 25), "여수105": dt.date(2026, 12, 25), "여수106": dt.date(2026, 12, 25), "여수109": dt.date(2026, 12, 25), "여수111-1": dt.date(2026, 12, 25), "여수112": dt.date(2026, 12, 25), "여수115": dt.date(2026, 12, 25), "당진510": dt.date(2026, 12, 25), "통영940": dt.date(2026, 12, 25), "통영672": dt.date(2026, 12, 25), "홍천31": dt.date(2026, 12, 25), "상주930": dt.date(2026, 12, 25), "삼척43-1": dt.date(2026, 12, 25), "해남332": dt.date(2026, 12, 25), "해남333": dt.date(2026, 12, 25), "해남369": dt.date(2026, 12, 25), "정읍123": dt.date(2026, 12, 25), "정읍151": dt.date(2026, 12, 25), "정읍232": dt.date(2026, 12, 25), "의성134": dt.date(2026, 12, 25), "의성135": dt.date(2026, 12, 25), "김천85-4": dt.date(2026, 12, 25), "울진거일-평해(105·201·202·203·204)": dt.date(2026, 12, 25), "여수100": dt.date(2026, 12, 25), "여수111": dt.date(2026, 12, 25), "부산169-1": dt.date(2026, 12, 24), "부산101": dt.date(2026, 12, 24), "부산128-1": dt.date(2026, 12, 24), "대구523": dt.date(2026, 12, 24), "광주12": dt.date(2026, 12, 24), "광주15": dt.date(2026, 12, 24), "천안2": dt.date(2026, 12, 24), "천안11": dt.date(2026, 12, 24), "천안20": dt.date(2026, 12, 24), "아산900": dt.date(2026, 12, 24), "아산1000": dt.date(2026, 12, 24), "아산510": dt.date(2026, 12, 24), "창원110": dt.date(2026, 12, 24), "청주832": dt.date(2026, 12, 24), "청주511": dt.date(2026, 12, 24), "김해14-1": dt.date(2026, 12, 24), "포항206": dt.date(2026, 12, 24), "밀양400": dt.date(2026, 12, 24), "밀양300": dt.date(2026, 12, 24), "산청95": dt.date(2026, 12, 24), "합천300": dt.date(2026, 12, 24), "합천900": dt.date(2026, 12, 24), "구례2-1": dt.date(2026, 12, 24), "부여120": dt.date(2026, 12, 24), "부여301": dt.date(2026, 12, 24), "문경급행1": dt.date(2026, 12, 24), "홍성120": dt.date(2026, 12, 24), "홍성901": dt.date(2026, 12, 24), "영동103": dt.date(2026, 12, 24), "영덕305": dt.date(2026, 12, 24), "부산111": dt.date(2026, 12, 24), "부산57": dt.date(2026, 12, 24), "부산148": dt.date(2026, 12, 24), "부산189-1": dt.date(2026, 12, 24), "부산141": dt.date(2026, 12, 24), "대구708": dt.date(2026, 12, 24), "대구순환2": dt.date(2026, 12, 24), "광주45": dt.date(2026, 12, 24), "광주58": dt.date(2026, 12, 24), "광주16": dt.date(2026, 12, 24), "광주47": dt.date(2026, 12, 24), "대전211": dt.date(2026, 12, 24), "대전701": dt.date(2026, 12, 24), "천안14": dt.date(2026, 12, 24), "천안1": dt.date(2026, 12, 24), "천안7": dt.date(2026, 12, 24), "천안81": dt.date(2026, 12, 24), "천안90": dt.date(2026, 12, 24), "아산610": dt.date(2026, 12, 24), "창원6000": dt.date(2026, 12, 24), "청주831": dt.date(2026, 12, 24), "청주851": dt.date(2026, 12, 24), "김해2-1": dt.date(2026, 12, 24), "포항209": dt.date(2026, 12, 24), "하동A1": dt.date(2026, 12, 24), "밀양100": dt.date(2026, 12, 24), "부산100": dt.date(2026, 12, 24), "부산71": dt.date(2026, 12, 24), "부산200": dt.date(2026, 12, 24), "부산138": dt.date(2026, 12, 24), "부산77": dt.date(2026, 12, 24), "부산105": dt.date(2026, 12, 24), "부산109": dt.date(2026, 12, 24), "부산55": dt.date(2026, 12, 24), "부산129-1": dt.date(2026, 12, 24), "부산131": dt.date(2026, 12, 24), "부산82": dt.date(2026, 12, 24), "대구618": dt.date(2026, 12, 24), "대구706": dt.date(2026, 12, 24), "대구564": dt.date(2026, 12, 24), "대구518": dt.date(2026, 12, 24), "대구급행7": dt.date(2026, 12, 24), "대구653": dt.date(2026, 12, 24), "대구204": dt.date(2026, 12, 24), "대구300": dt.date(2026, 12, 24), "광주01": dt.date(2026, 12, 24), "광주23": dt.date(2026, 12, 24), "광주1002": dt.date(2026, 12, 24), "광주1003": dt.date(2026, 12, 24), "대전603": dt.date(2026, 12, 24), "대전705": dt.date(2026, 12, 24), "대전501": dt.date(2026, 12, 24), "천안12": dt.date(2026, 12, 24), "천안19": dt.date(2026, 12, 24), "천안24": dt.date(2026, 12, 24), "천안100": dt.date(2026, 12, 24), "천안200": dt.date(2026, 12, 24), "천안21": dt.date(2026, 12, 24), "아산990": dt.date(2026, 12, 24), "아산100": dt.date(2026, 12, 24), "아산400": dt.date(2026, 12, 24), "창원150": dt.date(2026, 12, 24), "청주712": dt.date(2026, 12, 24), "청주618": dt.date(2026, 12, 24), "김해58": dt.date(2026, 12, 24), "포항308(기본)": dt.date(2026, 12, 24), "산청40": dt.date(2026, 12, 24), "산청51": dt.date(2026, 12, 24), "합천500": dt.date(2026, 12, 24), "합천100-1": dt.date(2026, 12, 24), "구례5-1": dt.date(2026, 12, 24), "구례7-4": dt.date(2026, 12, 24), "부여101": dt.date(2026, 12, 24), "부여604": dt.date(2026, 12, 24), "문경212": dt.date(2026, 12, 24), "문경310": dt.date(2026, 12, 24), "영동700": dt.date(2026, 12, 24), "영덕143": dt.date(2026, 12, 24), "옥천607": dt.date(2026, 12, 24), "홍성H277": dt.date(2026, 12, 24), "홍성L276": dt.date(2026, 12, 24), "부산2": dt.date(2026, 12, 24), "부산6": dt.date(2026, 12, 24), "부산10": dt.date(2026, 12, 24), "부산11": dt.date(2026, 12, 24), "부산20": dt.date(2026, 12, 24), "부산24": dt.date(2026, 12, 24), "부산29": dt.date(2026, 12, 24), "부산30": dt.date(2026, 12, 24), "부산41": dt.date(2026, 12, 24), "부산44": dt.date(2026, 12, 24), "부산52": dt.date(2026, 12, 24), "대구급행3": dt.date(2026, 12, 24), "대구급행5": dt.date(2026, 12, 24), "대구156": dt.date(2026, 12, 24), "대구306": dt.date(2026, 12, 24), "대구309": dt.date(2026, 12, 24), "대구349": dt.date(2026, 12, 24), "대구356": dt.date(2026, 12, 24), "대구403": dt.date(2026, 12, 24), "대구509": dt.date(2026, 12, 24), "대구805": dt.date(2026, 12, 24), "광주17": dt.date(2026, 12, 24), "대전급행3": dt.date(2026, 12, 24), "대전급행4": dt.date(2026, 12, 24), "대전511": dt.date(2026, 12, 24), "대전613": dt.date(2026, 12, 24), "창원101": dt.date(2026, 12, 24), "창원102": dt.date(2026, 12, 24), "청주101": dt.date(2026, 12, 24), "김해1": dt.date(2026, 12, 24), "김해8": dt.date(2026, 12, 24), "홍천150": dt.date(2026, 12, 24), "홍천112": dt.date(2026, 12, 24), "홍천800": dt.date(2026, 12, 24), "진천200": dt.date(2026, 12, 24), "진천260": dt.date(2026, 12, 24), "진천250": dt.date(2026, 12, 24), "진천500": dt.date(2026, 12, 24), "진천103": dt.date(2026, 12, 24), "진천550": dt.date(2026, 12, 24), "금산160": dt.date(2026, 12, 24), "금산330": dt.date(2026, 12, 24), "금산760": dt.date(2026, 12, 24), "금산730": dt.date(2026, 12, 24), "금산320": dt.date(2026, 12, 24), "금산900": dt.date(2026, 12, 24), "금산210": dt.date(2026, 12, 24), "청양800": dt.date(2026, 12, 24), "청양300": dt.date(2026, 12, 24), "청양110": dt.date(2026, 12, 24), "청양111": dt.date(2026, 12, 24), "청양112": dt.date(2026, 12, 24), "태안500": dt.date(2026, 12, 24), "태안922": dt.date(2026, 12, 24), "태안9000": dt.date(2026, 12, 24), "남원7-1-220": dt.date(2026, 12, 24), "남원3-161": dt.date(2026, 12, 24), "남원5-1-540": dt.date(2026, 12, 24), "남원4-101": dt.date(2026, 12, 24), "남원3-163": dt.date(2026, 12, 24), "김제5": dt.date(2026, 12, 24), "김제26": dt.date(2026, 12, 24), "김제19": dt.date(2026, 12, 24), "김제11": dt.date(2026, 12, 24), "김제15": dt.date(2026, 12, 24), "김제33": dt.date(2026, 12, 24), "진안진안35": dt.date(2026, 12, 24), "진안진안70": dt.date(2026, 12, 24), "진안진안2": dt.date(2026, 12, 24), "무주2-1": dt.date(2026, 12, 24), "무주2-2": dt.date(2026, 12, 24), "장수2-3": dt.date(2026, 12, 24), "장수1-3": dt.date(2026, 12, 24), "장수2-1": dt.date(2026, 12, 24), "임실오수-임실": dt.date(2026, 12, 24), "임실임실-강진-순창": dt.date(2026, 12, 24), "임실203": dt.date(2026, 12, 24), "임실관촌-임실": dt.date(2026, 12, 24), "순창순창-동계-오수": dt.date(2026, 12, 24), "순창순창-강진-임실": dt.date(2026, 12, 24), "순창순창-대산": dt.date(2026, 12, 24), "고창213": dt.date(2026, 12, 24), "고창206": dt.date(2026, 12, 24), "장흥셔틀노선": dt.date(2026, 12, 24), "장흥7-1": dt.date(2026, 12, 24), "장흥5-4": dt.date(2026, 12, 24), "장흥10-7": dt.date(2026, 12, 24), "장흥8-3": dt.date(2026, 12, 24), "해남702": dt.date(2026, 12, 24), "해남281": dt.date(2026, 12, 24), "해남210": dt.date(2026, 12, 24), "영암117": dt.date(2026, 12, 24), "영암103": dt.date(2026, 12, 24), "영암122": dt.date(2026, 12, 24), "영천2": dt.date(2026, 12, 24), "영천6": dt.date(2026, 12, 24), "영천55": dt.date(2026, 12, 24), "영천자양1": dt.date(2026, 12, 24), "상주250": dt.date(2026, 12, 24), "상주840": dt.date(2026, 12, 24), "의성120": dt.date(2026, 12, 24), "의성121": dt.date(2026, 12, 24), "청송211": dt.date(2026, 12, 24), "청송201": dt.date(2026, 12, 24), "영양160": dt.date(2026, 12, 24), "영양261": dt.date(2026, 12, 24), "영양361": dt.date(2026, 12, 24), "영양110": dt.date(2026, 12, 24), "영양114": dt.date(2026, 12, 24), "영덕142": dt.date(2026, 12, 24), "영덕307": dt.date(2026, 12, 24), "청도2": dt.date(2026, 12, 24), "청도3": dt.date(2026, 12, 24), "청도0": dt.date(2026, 12, 24), "청도5": dt.date(2026, 12, 24), "청도7": dt.date(2026, 12, 24), "성주400": dt.date(2026, 12, 24), "성주2": dt.date(2026, 12, 24), "성주14": dt.date(2026, 12, 24), "예천풍양": dt.date(2026, 12, 24), "예천점촌": dt.date(2026, 12, 24), "예천풍산": dt.date(2026, 12, 24), "울진부구-울진(101·103·107·111)": dt.date(2026, 12, 24), "울진덕구-울진(102·103·104)": dt.date(2026, 12, 24), "울진기성-평해(205)": dt.date(2026, 12, 24), "울릉1": dt.date(2026, 12, 24), "울릉3": dt.date(2026, 12, 24), "울릉4": dt.date(2026, 12, 24), "울릉11": dt.date(2026, 12, 24), "울릉22": dt.date(2026, 12, 24), "의령2-10": dt.date(2026, 12, 24), "함안250-10": dt.date(2026, 12, 24), "함안1-22": dt.date(2026, 12, 24), "함안114-11": dt.date(2026, 12, 24), "함안252-20": dt.date(2026, 12, 24), "남해601": dt.date(2026, 12, 24), "남해501": dt.date(2026, 12, 24), "남해303": dt.date(2026, 12, 24), "하동12-1": dt.date(2026, 12, 24), "하동13-3": dt.date(2026, 12, 24), "계룡3002": dt.date(2026, 12, 24), "계룡100": dt.date(2026, 12, 24), "예천77": dt.date(2026, 12, 24), "봉화53": dt.date(2026, 12, 24), "봉화50": dt.date(2026, 12, 24), "봉화51": dt.date(2026, 12, 24), "홍천110": dt.date(2026, 12, 24), "홍천220-1": dt.date(2026, 12, 24), "홍천500-1": dt.date(2026, 12, 24), "철원1": dt.date(2026, 12, 24), "철원4": dt.date(2026, 12, 24), "철원6": dt.date(2026, 12, 24), "철원13": dt.date(2026, 12, 24), "계룡2002": dt.date(2026, 12, 24), "계룡302": dt.date(2026, 12, 24), "계룡100-1": dt.date(2026, 12, 24), "계룡45": dt.date(2026, 12, 24), "청양600": dt.date(2026, 12, 24), "태안100": dt.date(2026, 12, 24), "태안1000": dt.date(2026, 12, 24), "태안400": dt.date(2026, 12, 24), "태안210": dt.date(2026, 12, 24), "태안300": dt.date(2026, 12, 24), "김제101": dt.date(2026, 12, 24), "김제100": dt.date(2026, 12, 24), "장수1-1": dt.date(2026, 12, 24), "장수1-4": dt.date(2026, 12, 24), "장수2-2": dt.date(2026, 12, 24), "무주77": dt.date(2026, 12, 24), "무주78": dt.date(2026, 12, 24), "무주1": dt.date(2026, 12, 24), "고창141": dt.date(2026, 12, 24), "고창302": dt.date(2026, 12, 24), "상주110": dt.date(2026, 12, 24), "청송281": dt.date(2026, 12, 24), "청송181": dt.date(2026, 12, 24), "의령101-1": dt.date(2026, 12, 24), "의령101-3": dt.date(2026, 12, 24), "남해1": dt.date(2026, 12, 24), "남해101": dt.date(2026, 12, 24), "산청60": dt.date(2026, 12, 24), "합천400": dt.date(2026, 12, 24), "청도1": dt.date(2026, 12, 24), "울릉2": dt.date(2026, 12, 24), "영천1": dt.date(2026, 12, 24), "영천555": dt.date(2026, 12, 24), "영천250": dt.date(2026, 12, 24), "철원2": dt.date(2026, 12, 24), "철원3": dt.date(2026, 12, 24), "철원5": dt.date(2026, 12, 24), "계룡48": dt.date(2026, 12, 24), "영암101": dt.date(2026, 12, 24), "영암109": dt.date(2026, 12, 24), "영암112": dt.date(2026, 12, 24), "의성270": dt.date(2026, 12, 24), "의성130": dt.date(2026, 12, 24), "성주250": dt.date(2026, 12, 24), "부산3002": dt.date(2026, 12, 24), "부산122": dt.date(2026, 12, 24), "부산1001": dt.date(2026, 12, 24), "대구520": dt.date(2026, 12, 24), "대구급행10": dt.date(2026, 12, 24), "대구410": dt.date(2026, 12, 24), "대구649": dt.date(2026, 12, 24), "칠곡10": dt.date(2026, 12, 24), "문경211": dt.date(2026, 12, 24), "김천111": dt.date(2026, 12, 24), "영주33": dt.date(2026, 12, 24), "사천110": dt.date(2026, 12, 24), "김해97": dt.date(2026, 12, 24), "김해21": dt.date(2026, 12, 24), "정읍171": dt.date(2026, 12, 24), "나주161": dt.date(2026, 12, 24), "보령100": dt.date(2026, 12, 24), "홍성900": dt.date(2026, 12, 24), "공주300": dt.date(2026, 12, 24), "143": dt.date(2026, 12, 24), "160": dt.date(2026, 12, 24), "273": dt.date(2026, 12, 24), "271": dt.date(2026, 12, 24), "163": dt.date(2026, 12, 24), "150": dt.date(2026, 12, 24), "130": dt.date(2026, 12, 24), "칠곡250R": dt.date(2026, 12, 24), "세종601R": dt.date(2026, 12, 24), "세종1000R": dt.date(2026, 12, 24), "세종1003R": dt.date(2026, 12, 24), "부산1224R": dt.date(2026, 12, 24), "울산134R": dt.date(2026, 12, 24), "울산742R": dt.date(2026, 12, 24), "울산523R": dt.date(2026, 12, 24), "울산513R": dt.date(2026, 12, 24), "울산5002R": dt.date(2026, 12, 24), "전주5001R": dt.date(2026, 12, 24), "전주1001R": dt.date(2026, 12, 24), "전주1002R": dt.date(2026, 12, 24), "순천77R": dt.date(2026, 12, 24), "순천52R": dt.date(2026, 12, 24), "여수2R": dt.date(2026, 12, 24), "여수777R": dt.date(2026, 12, 24), "여수3001R": dt.date(2026, 12, 24), "진주251R": dt.date(2026, 12, 24), "진주120R": dt.date(2026, 12, 24), "진주151-1R": dt.date(2026, 12, 24), "구미380R": dt.date(2026, 12, 24), "구미171R": dt.date(2026, 12, 24), "구미5000R": dt.date(2026, 12, 24), "거제10R": dt.date(2026, 12, 24), "거제11R": dt.date(2026, 12, 24), "통영141R": dt.date(2026, 12, 24), "통영400R": dt.date(2026, 12, 24), "제천970R": dt.date(2026, 12, 24), "천안400R": dt.date(2026, 12, 24), "천안13R": dt.date(2026, 12, 24), "천안5R": dt.date(2026, 12, 24), "전주200R": dt.date(2026, 12, 24), "거제55R": dt.date(2026, 12, 24), "7612": dt.date(2026, 12, 20), "9201": dt.date(2026, 12, 18), "M6450": dt.date(2026, 12, 18), "1302": dt.date(2026, 12, 18), "7700": dt.date(2026, 12, 18),
            "M6751": dt.date(2026, 12, 20), "M6405": dt.date(2026, 12, 20),
            "인천320": dt.date(2026, 12, 20), "인천81": dt.date(2026, 12, 20), "인천41": dt.date(2026, 12, 20), "인천42": dt.date(2026, 12, 20), "인천16": dt.date(2026, 12, 20),
            "인천연수02": dt.date(2026, 12, 20), "인천연수03": dt.date(2026, 12, 20), "인천급행91": dt.date(2026, 12, 20), "인천급행99": dt.date(2026, 12, 20), "인천4": dt.date(2026, 12, 20), "인천6": dt.date(2026, 12, 20), "인천6-1": dt.date(2026, 12, 20), "인천9": dt.date(2026, 12, 20), "인천16-1": dt.date(2026, 12, 20), "인천순환43": dt.date(2026, 12, 20), "인천4401": dt.date(2026, 12, 20), "인천4403": dt.date(2026, 12, 20), "인천303-1": dt.date(2026, 12, 20), "1301": dt.date(2026, 12, 20), "6777-1": dt.date(2026, 12, 20),
            "인천303": dt.date(2026, 12, 20), "인천330": dt.date(2026, 12, 20), "인천55": dt.date(2026, 12, 20), "1300": dt.date(2026, 12, 20), "3002": dt.date(2026, 12, 20), "6777": dt.date(2026, 12, 20), "인천연수01": dt.date(2026, 12, 20)}   # v239: 송도 해양경찰청·센트럴파크 일대 (서버 v237·v238)   # v414·v416: 송도 시내버스   # v413: 송도(국제캠) ↔ 서울 광역 — TAGO로 기록
KST = dt.timezone(dt.timedelta(hours=9))
CATS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun", "hol"]
MATCH_MIN = 3.0      # 같은 회차로 볼 시각 차이(분)
MAX_GAP = 8.0        # 두 위치 기록 사이가 이보다 길면 지나간 시각을 추정하지 않아요(분)
# v406: 유효표본크기(ESS) — 최근 가중치를 준 뒤 실제로 몇 날짜만큼의 정보인지. 이보다 작으면 10%·90% 범위(「90% 탐」)를 내지 않아요
ESS_MIN = 5.0
BT_DAYS = 7         # v406: 예측 채점 — 최근 며칠을 「그 전날까지 기록으로 예측 → 그날 실제」로 채점할지
BT_WIN = 15.0       # 실제 통과와 가장 가까운 예상 회차가 이보다 멀면 「예측에 없던 차」로 셈(분)
# v331: 더 정밀한 예상 — ① 최근 기록 가중치(14일마다 절반) ② 최근 2일에 안 나타난 옛 회차는 old(시간표 바뀜·폐지 의심), 최근 2일에만 있는 회차는 new
#        ③ 그 요일 기록이 3일 미만이면 비슷한 요일끼리 묶어서(월~목 / 금 / 토 / 일·공휴일) ④ 10%·90% 시각(대부분 범위, '이때까지 가면 90% 탐')
HALF_LIFE = 14.0
MIN_DAYS = 3
GROUP = {"mon": "mth", "tue": "mth", "wed": "mth", "thu": "mth", "fri": "fri", "sat": "sat", "sun": "sh", "hol": "sh"}
GROUP_NAME = {"mth": "월~목", "fri": "금", "sat": "토", "sh": "일·공휴일"}
# v412: 학기 중(개강~종강) 기간 — 학기 중/방학 버스 속도 차이를 따로 배워요. 날짜는 학사일정 보고 고쳐 주세요
SEM_PERIODS = [("2026-09-01", "2026-12-21"), ("2027-03-02", "2027-06-21"), ("2027-09-01", "2027-12-21")]
WX_LL = (37.56, 126.96)   # 비 판단 기준 위치(서울 도심)
_WX = {}


def rain_hours():
    """Open-Meteo(키 없음) 최근 92일 시간별 강수 → {'YYYY-MM-DDTHH': mm}. 실패하면 빈 값(보정 안 함)"""
    if "h" in _WX:
        return _WX["h"]
    h = {}
    try:
        u = (f"https://api.open-meteo.com/v1/forecast?latitude={WX_LL[0]}&longitude={WX_LL[1]}"
             "&hourly=precipitation&past_days=92&forecast_days=1&timezone=Asia%2FSeoul")
        with urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "durumap"}), timeout=30) as r:
            j = json.load(r)
        for t, v in zip(j["hourly"]["time"], j["hourly"]["precipitation"]):
            if v is not None:
                h[t[:13]] = v
    except Exception as e:  # noqa: BLE001
        print("날씨 못 받음(보정 생략):", e)
    _WX["h"] = h
    return h


def in_sem(ds):
    return any(a <= ds <= b for a, b in SEM_PERIODS)


def seg_profiles(trips, cat_days, today):
    """v412: 회차 기록(trips) → seg.json
    seg[요일][시] = {정류장순번: [다음 정류장까지 걸린 분 중앙값, 20%, 80%, 표본]} — 「버스가 지금 N번째 → 내 정류장까지 몇 분」 직접 계산
    dep[요일] = 기점 보통 출발 시각(분) 목록 · seat[요일][시] = {정류장순번: 떠난 뒤 남은 좌석 중앙값}
    fx = {rain, dry, sem, vac}: 비 올 때·학기 중·방학 때 구간 시간이 평소의 몇 배인지"""
    segs, seat, deps = {}, {}, {}
    rows = []   # (날짜, 시, 요일, 정류장, 분)
    for (c, ds, tid), seq in trips.items():
        seq = sorted(seq)
        if seq and seq[0][0] <= 2:
            deps.setdefault(c, {}).setdefault(ds, []).append(seq[0][1] - (seq[0][0] - 1) * 1.0)
        for (k1, t1, s1), (k2, t2, s2) in zip(seq, seq[1:]):
            if s1 is not None:
                seat.setdefault(c, {}).setdefault(str(int(t1 // 60) % 24), {}).setdefault(k1, []).append(s1)
            if k2 != k1 + 1:
                continue
            d = t2 - t1
            if not (0 < d < 30):
                continue
            h = str(int(t1 // 60) % 24)
            segs.setdefault(c, {}).setdefault(h, {}).setdefault(k1, []).append(d)
            rows.append((ds, int(t1 // 60) % 24, c, h, k1, d))
    q = lambda v, p: sorted(v)[min(len(v) - 1, int(p * len(v)))]
    def pooled(src, c):
        if len(cat_days.get(c) or []) >= MIN_DAYS:
            return src.get(c) or {}
        out = {}
        for c2 in CATS:
            if GROUP[c2] == GROUP[c]:
                for h, ks in (src.get(c2) or {}).items():
                    for k, v in ks.items():
                        out.setdefault(h, {}).setdefault(k, []).extend(v)
        return out
    seg_out, seat_out, dep_out = {}, {}, {}
    for c in CATS:
        ps = pooled(segs, c)
        seg_out[c] = {h: {k: [round(statistics.median(v), 2), round(q(v, .2), 2), round(q(v, .8), 2), len(v)] for k, v in ks.items() if len(v) >= 3} for h, ks in ps.items()}
        pt = pooled(seat, c)
        seat_out[c] = {h: {k: statistics.median(v) for k, v in ks.items() if len(v) >= 3} for h, ks in pt.items()}
        dd = {}
        for c2 in (CATS if len(cat_days.get(c) or []) < MIN_DAYS else [c]):
            if c2 == c or GROUP[c2] == GROUP[c]:
                dd.update(deps.get(c2) or {})
        last = sorted(dd)[-6:]
        if len(last) >= 2:
            allt = sorted(t for ds in last for t in dd[ds])
            need = max(2, (len(last) + 1) // 2)
            out, i = [], 0
            while i < len(allt):   # 2.5분 간격 안으로 이어지는 출발 시각끼리 묶어서, 절반 넘는 날에 있었던 것만
                j = i
                while j + 1 < len(allt) and allt[j + 1] - allt[j] <= 2.5 and allt[j + 1] - allt[i] <= 8:
                    j += 1
                grp = allt[i:j + 1]
                if len(grp) >= need:
                    out.append(round(statistics.median(grp)))
                i = j + 1
            dep_out[c] = out
    # 보정 배수: 각 구간 시간 ÷ 그 요일·시·구간 중앙값 → 비/맑음, 학기/방학별 중앙값
    wh = rain_hours()
    rr = {"rain": [], "dry": [], "sem": [], "vac": []}
    for ds, hh, c, h, k, d in rows:
        m = (seg_out.get(c, {}).get(h, {}).get(k) or [None])[0]
        if not m:
            continue
        r = d / m
        if not (0.2 < r < 5):
            continue
        mm = wh.get(f"{ds}T{hh:02d}")
        if mm is not None:
            rr["rain" if mm >= 0.5 else "dry"].append(r)
        rr["sem" if in_sem(ds) else "vac"].append(r)
    fx = {k: round(statistics.median(v), 3) for k, v in rr.items() if len(v) >= 30}
    return {"seg": seg_out, "seat": seat_out, "dep": dep_out, "fx": fx, "n": {k: len(v) for k, v in rr.items()}}


def wquant(vals, ws, q):
    """가중 분위수 (vals·ws 같은 길이)"""
    pairs = sorted(zip(vals, ws))
    tot = sum(w for _, w in pairs) or 1.0
    acc = 0.0
    for v, w in pairs:
        acc += w
        if acc >= q * tot - 1e-9:
            return v
    return pairs[-1][0]


def make_slots(byday, today):
    """byday: {날짜: [분...]} → 회차 목록 (같은 회차끼리 묶고 가중 중앙값·10/90% 계산)"""
    slots = []
    for ds in sorted(byday, key=lambda x: -len(byday[x])):  # 기록 많은 날부터 기준으로
        for t in sorted(byday[ds]):
            best = None
            for sl in slots:
                if ds in sl["d"]:
                    continue
                diff = abs(sl["t"] - t)
                if diff <= MATCH_MIN and (best is None or diff < abs(best["t"] - t)):
                    best = sl
            if best:
                best["d"][ds] = t
                best["t"] = statistics.median(best["d"].values())
            else:
                slots.append({"t": t, "d": {ds: t}})
    recent = set(sorted(byday)[-2:]) if len(byday) >= 3 else set()
    out = []
    for sl in slots:
        items = sorted(sl["d"].items())
        vals = [v for _, v in items]
        ws = [0.5 ** (max(0, (today - dt.date.fromisoformat(ds)).days) / HALF_LIFE) for ds, _ in items]
        e = wquant(vals, ws, 0.5)
        ess = (sum(ws) ** 2) / (sum(w * w for w in ws) or 1.0)
        r = {"e": round(e, 1), "lo": min(vals), "hi": max(vals), "n": len(vals), "ess": round(ess, 1), "d": sl["d"]}
        if ess >= ESS_MIN:   # v406: 예전엔 기록 3개면 냈는데, 3개로는 「가장 빨랐던 날」일 뿐이라 유효표본 5 이상일 때만
            r["p10"] = round(wquant(vals, ws, 0.1), 1)
            r["p90"] = round(wquant(vals, ws, 0.9), 1)
        if recent:
            seen = set(sl["d"])
            if not (seen & recent) and len(seen) >= 2:
                r["old"] = 1
            elif seen <= recent and len(seen) == len(recent):
                r["new"] = 1
        out.append(r)
    out.sort(key=lambda x: x["e"])
    return out

try:
    import holidays  # pip install holidays
    KR = holidays.KR(years=range(2026, 2036))
except Exception:  # noqa: BLE001
    KR = {}
    print("holidays 패키지가 없어 공휴일 구분 없이 계산해요", file=sys.stderr)


def cat_of(day):
    if day in KR and day.weekday() != 6:
        return "hol"
    return CATS[day.weekday()]


def fetch(api, path, **q):
    url = f"{api}{path}?{urllib.parse.urlencode(q)}"
    req = urllib.request.Request(url, headers={"User-Agent": "yonseimap-archive/1.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


RAW_OUT = "raw_out"   # v333: 원본 위치 기록 압축본(.json.gz) — 워크플로가 GitHub Releases(raw-YYYY-MM)에 올리고 저장소엔 안 넣어요


def compact(j, route):
    """원본 위치 기록 → 정류장 통과 기록(pass: [정류장순번, 분, (남은좌석)]) — 사이트·통계에 필요한 것만, 용량 수분의 1.
    원본은 raw_out/ 에 gzip으로 따로 떨어뜨려요."""
    log = j.get("log") or []
    if log:   # v600: 빈 기록은 원본 묶음에 안 넣어요(빈 묶음이 Releases의 진짜 원본 묶음을 덮어쓰던 문제)
        os.makedirs(RAW_OUT, exist_ok=True)
        rp = os.path.join(RAW_OUT, f"{j.get('day')}__{route}.json.gz")
        with gzip.open(rp, "wt", encoding="utf-8") as f:
            json.dump(j, f, ensure_ascii=False, separators=(",", ":"))
    lg = sorted(log, key=lambda x: x[0])
    ps = sorted(passages(lg), key=lambda x: (x[1], x[0]))
    # v406: [정류장순번, 분, 떠난 뒤 남은좌석, 직접관측 1/보간 0, 운행ID, 도착 전 남은좌석, 떠난 뒤 혼잡도, 도착 전 혼잡도] — 운행ID는 차량·회차를 섞은 짧은 해시(차량번호는 안 남겨요)
    out = {"day": j.get("day"), "route": route, "v": 5, "stations": j.get("stations") or [], "snaps": len(log),
           "pass": [[k, round(t, 1), so, ob, tid, si, co, ci, lo] for k, t, so, ob, tid, si, co, ci, lo, _ in ps]}   # v407: + 도착 전 좌석, 떠난 뒤·도착 전 혼잡도 · v408: + 저상
    nv = {}   # v408: 시간대별 동시에 운행 중인 버스 수(그 시간 기록들의 중앙값) — 「오늘 평소보다 적게 다녀요」 비교용
    for t, buses in lg:
        nv.setdefault(str(int(t // 60) % 24), []).append(len(buses))
    out["nveh"] = {h: statistics.median(v) for h, v in nv.items()}
    if j.get("fail"):
        out["fail"] = j["fail"]   # v406: 서버가 위치를 못 받아온 시각(분) — 「버스가 안 옴」과 「기록 실패」를 구분해요
    return out


def save_hist(p, c):
    """통과 기록을 history/<노선>/<날짜>.json.gz 로 (사이트는 history/를 안 읽어서 압축해도 돼요)"""
    with gzip.open(p, "wt", encoding="utf-8") as fo:
        json.dump(c, fo, ensure_ascii=False, separators=(",", ":"))


def load_hist(p):
    return json.load(gzip.open(p, "rt", encoding="utf-8")) if p.endswith(".gz") else json.load(open(p, encoding="utf-8"))


# v408: 📡 공식 도착정보 채점 — 서버(v213)가 2분마다 남긴 「첫 번째 차가 몇 초 뒤 도착」을 그 차의 실제 통과와 비교해요
ETA_ROUTES = {"서대문03", "서대문04", "M6724"}
ETA_START = dt.date(2026, 12, 19)
ETA_HB = [(0, 2), (2, 5), (5, 10), (10, 20), (20, 999)]   # 「몇 분 후」 구간(분)
ETA_DM = None   # v579: eta_stats가 채우는 두루맵 예측 채점 요약
TREND_W = 0.5
SB_K = 20   # v579: 정류장×시간대 보정을 노선 전체 값 쪽으로 얼마나 당길지(표본 n이면 n/(n+20)만 믿어요)
ETA_SB = None   # v579: eta_stats가 채우는 정류장×시간대 보정표 {정류장: {시간대: {구간: [n, 평균 오차, 평균|오차|]}}}


def hband(h):
    """v579: 시 → 시간대 0 새벽(0~5) · 1 출근(6~9) · 2 낮(10~15) · 3 퇴근(16~19) · 4 저녁(20~23)"""
    h = int(h) % 24
    return 0 if h < 6 else 1 if h < 10 else 2 if h < 16 else 3 if h < 20 else 4


def sb_corr(corr, fine, o, band, hb):
    """v579: 노선 전체 구간 보정 + 정류장×시간대 보정을 표본 수로 섞어요 → (평균 오차, 평균|오차|) 또는 None"""
    c = (corr or {}).get(str(hb))
    f = (fine or {}).get((str(o), band, str(hb)))
    if not c or c[0] < 20:
        return None
    if not f or f[0] < 3:
        return c[1], c[2]
    w = f[0] / (f[0] + SB_K)
    return c[1] * (1 - w) + f[1] * w, c[2] * (1 - w) + f[2] * w   # v579: 예정 시각 밀림을 남은 시간에 얼마나 반영할지(사이트 bsPred와 같은 값)


def eta_eval(eta, log, corr=None, fine=None):
    """eta: [[분, [[정류장순번, 남은초, 차량ID], ...]], ...], log: 그날 위치 원본 → {"정류장|구간|시": [표본 수, 오차 합, |오차| 합]}
    오차 = 실제 도착 − 공식 예상(분). +면 공식 앱이 실제보다 빨리 온다고 말한 것(=실제로는 늦게 옴)"""
    act, anyv = {}, {}
    for k, t, *_rest, v in passages(sorted(log, key=lambda x: x[0])):
        act.setdefault((str(v), k), []).append(t)
        anyv.setdefault(k, []).append(t)
    for x in list(act.values()) + list(anyv.values()):
        x.sort()
    agg, dm, hist = {}, {}, {}
    for tm, rows in sorted(eta, key=lambda r: r[0]):
        for o, sec, v, *_x in rows:
            # v579: 같은 차·같은 정류장의 「예정 도착 시각」이 최근 몇 분 동안 밀린 속도(분/분) — 사이트 📡 줄과 같은 계산
            hk = (str(v), o) if v else None
            H = hist.setdefault(hk, []) if hk else None
            if H is not None:
                H.append((tm, tm + sec / 60.0))
                while H and tm - H[0][0] > 20:
                    H.pop(0)
            slope = None
            if H and len(H) >= 3 and tm - H[0][0] >= 6:
                slope = max(-0.3, min(0.8, (H[-1][1] - H[0][1]) / (tm - H[0][0])))
            ts = act.get((str(v), o)) if v else anyv.get(o)   # v239: 차량ID 없는 기록(TAGO)은 그 정류장을 지난 아무 차 중 가장 먼저 온 차
            if not ts:
                continue
            pred = tm + sec / 60.0
            t = next((x for x in ts if x >= tm - 1), None)
            if t is None or t - tm > 60:
                continue
            e = t - pred
            if abs(e) > 30:
                continue
            hb = next(i for i, (a, b) in enumerate(ETA_HB) if a <= sec / 60.0 < b)
            key = f"{o}|{hb}|{int(tm // 60) % 24}"
            g = agg.setdefault(key, [0, 0.0, 0.0])
            g[0] += 1; g[1] += e; g[2] += abs(e)
            # v579: 두루맵 예측도 같은 차·같은 순간으로 채점 — 그날 이전 기록으로만 배운 보정(사이트 etaFix·bsPred와 같은 식)을 적용해서
            m = sec / 60.0
            c = (corr or {}).get(str(hb))
            if c and c[0] >= 20:
                mu, sd = m + c[1], max(0.4, c[2] * 1.25)
            else:
                mu, sd = m, 0.5 + 0.18 * m
            e2 = t - (tm + mu)
            mu3 = mu + (TREND_W * slope * m if slope is not None else 0.0)   # v579: 밀림 반영 변형(앞으로도 같은 속도로 밀린다고 보고 그 절반만)
            e3 = t - (tm + mu3)
            sbc = sb_corr(corr, fine, o, hband(tm // 60), hb)   # v579: 정류장×시간대 보정 변형
            mu4, sd4 = (m + sbc[0], max(0.4, sbc[1] * 1.25)) if sbc else (mu, sd)
            e4 = t - (tm + mu4)
            d2 = dm.setdefault(str(hb), [0, 0.0, 0.0, 0, 0, 0.0, 0, 0, 0.0, 0])   # [n, 공식 |오차| 합, 두루맵 |오차| 합, 두루맵 범위 적중, 공식 ±1분 적중, 밀림 반영 |오차| 합, 밀림 반영 범위 적중, 밀림 계산된 표본 수]
            d2[0] += 1; d2[1] += abs(e); d2[2] += abs(e2); d2[3] += 1 if abs(e2) <= 1.3 * sd else 0; d2[4] += 1 if abs(e) <= 1 else 0
            d2[5] += abs(e3); d2[6] += 1 if abs(e3) <= 1.3 * sd else 0; d2[7] += 1 if slope is not None else 0
            d2[8] += abs(e4); d2[9] += 1 if abs(e4) <= 1.3 * sd4 else 0
    out = {k: [n, round(se, 1), round(sa, 1)] for k, (n, se, sa) in agg.items()}
    if corr is not None:
        return out, {k: [v[0], round(v[1], 1), round(v[2], 1), v[3], v[4], round(v[5], 1), v[6], v[7], round(v[8], 1), v[9]] for k, v in dm.items()}
    return out


def eta_corr_before(ed, day):
    """v579: 그 날짜 「이전」 채점 파일(최대 28일)만으로 구간별 보정값 {구간: [n, 평균 오차, 평균 |오차|]} — 미래 정보를 안 쓰는 정직한 백테스트용"""
    tot, fin = {}, {}
    if not os.path.isdir(ed):
        return tot, fin
    fs = [f for f in sorted(os.listdir(ed)) if f[:10] < str(day)][-28:]
    for f in fs:
        for k, (n, se, sa) in (load_hist(os.path.join(ed, f)).get("agg") or {}).items():
            o, hb, h = k.split("|")
            for g in (tot.setdefault(hb, [0, 0.0, 0.0]), fin.setdefault((o, hband(h), hb), [0, 0.0, 0.0])):
                g[0] += n; g[1] += se; g[2] += sa
    f2 = lambda D: {k: [g[0], g[1] / g[0], g[2] / g[0]] for k, g in D.items() if g[0]}
    return f2(tot), f2(fin)


def archive_eta(api, route, hdir):
    # v239: 서버가 기록하는 모든 노선을 채점해요(경기·인천은 정류장 단위 도착정보, 차량ID가 없으면 그 정류장을 처음 지난 차와 비교)
    ed = os.path.join(hdir, "eta")
    os.makedirs(ed, exist_ok=True)
    today = dt.datetime.now(KST).date()
    d = ETA_START
    while d < today:
        p = os.path.join(ed, f"{d}.json.gz")
        redo = False
        if os.path.exists(p) and d >= today - dt.timedelta(days=25):   # v579: 두루맵 예측 채점(dm)이 없는 최근 날은 서버(D1, 30일 보관)에서 다시 받아 채점
            try:
                h0 = load_hist(p)
                redo = (h0.get("ticks") or 0) > 0 and any(len(v) < 10 for v in (h0.get("dm") or {"x": []}).values())   # dm이 없거나 예전(칸 수 적은) 형식이면 다시
            except Exception:  # noqa: BLE001
                redo = False
        if not os.path.exists(p) or redo:
            try:
                j = fetch(api, "/etalog", day=str(d), route=route)
                eta = j.get("eta") or []
                if eta:
                    h = fetch(api, "/history", day=str(d), route=route)
                    log = (h.get("log") or {}).get(route) or []
                    os.makedirs(RAW_OUT, exist_ok=True)   # 원본은 Releases로(저장소엔 채점 결과만) · 날짜 뒤에 e를 붙여 위치 원본 묶음(raw_날짜.tar)을 덮어쓰지 않게 따로 묶여요
                    if not redo:
                        with gzip.open(os.path.join(RAW_OUT, f"{d}e__{route}.json.gz"), "wt", encoding="utf-8") as f:
                            json.dump(j, f, ensure_ascii=False, separators=(",", ":"))
                    cb, fb = eta_corr_before(ed, d)
                    agg, dm = eta_eval(eta, log, cb, fb)
                    save_hist(p, {"day": str(d), "route": route, "agg": agg, "dm": dm, "ticks": len(eta)})
                    print("공식 도착정보 채점", d, "기록", len(eta))
                elif d < today - dt.timedelta(days=3):
                    save_hist(p, {"day": str(d), "route": route, "agg": {}, "ticks": 0})
            except Exception as e:  # noqa: BLE001
                print("공식 도착정보 실패", d, e, file=sys.stderr)
        d += dt.timedelta(days=1)


def eta_stats(hdir):
    """최근 28일 채점 → 노선 전체 {구간: [n, 평균 오차, 평균 |오차|]}, 정류장별 {정류장: {구간: [...]}}"""
    global ETA_DM, ETA_SB
    ETA_DM = None
    ETA_SB = None
    ed = os.path.join(hdir, "eta")
    if not os.path.isdir(ed):
        return None, {}
    tot, per, dmt, sbt = {}, {}, {}, {}
    for f in sorted(os.listdir(ed))[-28:]:
        j0 = load_hist(os.path.join(ed, f))
        for hb, v in (j0.get("dm") or {}).items():
            g = dmt.setdefault(hb, [0, 0.0, 0.0, 0, 0, 0.0, 0, 0, 0.0, 0])
            for i in range(min(10, len(v))):
                g[i] += v[i]
        for k, (n, se, sa) in (j0.get("agg") or {}).items():
            o, hb, _h = k.split("|")
            g4 = sbt.setdefault(o, {}).setdefault(str(hband(_h)), {}).setdefault(hb, [0, 0.0, 0.0]); g4[0] += n; g4[1] += se; g4[2] += sa
            for g in (tot.setdefault(hb, [0, 0.0, 0.0]), per.setdefault(o, {}).setdefault(hb, [0, 0.0, 0.0])):
                g[0] += n; g[1] += se; g[2] += sa
    f = lambda g: [g[0], round(g[1] / g[0], 2), round(g[2] / g[0], 2)]
    allg = [sum(g[i] for g in dmt.values()) for i in range(10)] if dmt else [0] * 10
    fd = lambda g: [g[0], round(g[1] / g[0], 2), round(g[2] / g[0], 2), round(g[3] / g[0], 3), round(g[4] / g[0], 3), round(g[5] / g[0], 2), round(g[6] / g[0], 3), g[7], round(g[8] / g[0], 2), round(g[9] / g[0], 3)]   # 9·10번째: 정류장×시간대 보정 평균|오차|·범위 적중률
    ETA_SB = {o: {b: {hb: [g[0], round(g[1] / g[0], 2), round(g[2] / g[0], 2)] for hb, g in x.items() if g[0] >= 3} for b, x in bs.items()} for o, bs in sbt.items()} or None   # 6~8번째: 밀림 반영 평균|오차|·범위 적중률·밀림 계산 표본 수
    ETA_DM = ({"all": fd(allg), **{hb: fd(g) for hb, g in dmt.items() if g[0] >= 20}} if allg[0] >= 20 else None)   # [n, 공식 평균|오차|, 두루맵 평균|오차|, 두루맵 범위 적중률, 공식 ±1분 적중률]
    return ({hb: f(g) for hb, g in tot.items() if g[0] >= 20} or None,
            {o: {hb: f(g) for hb, g in x.items() if g[0] >= 10} for o, x in per.items()})


def compact_old(route, hdir):
    """예전 백업(<날짜>.json, 원본 log 또는 통과 기록) → <날짜>.json.gz 통과 기록. 원본은 raw_out으로. 이미 바꾼 날은 건너뛰어요"""
    n = 0
    for f in sorted(os.listdir(hdir)) if os.path.isdir(hdir) else []:
        if not f.endswith(".json"):
            continue
        p = os.path.join(hdir, f)
        try:
            j = json.load(open(p, encoding="utf-8"))
        except Exception:  # noqa: BLE001
            continue
        j.setdefault("day", f[:-5])
        c = j if "pass" in j else compact(j, route)
        save_hist(p + ".gz", c)
        os.remove(p)
        n += 1
    if n:
        print("통과 기록 형식으로 변환:", n, "일")
    return n


REFETCH_DAYS = 25   # 서버(D1)는 GitHub 백업을 확인한 뒤 30일 지난 원본만 지워요 → 25일 안쪽은 다시 받을 수 있어요


def hist_ver(p):
    """v600: 백업 파일 형식 번호(통과 기록 v5가 최신). 못 읽으면 99(건드리지 않음)"""
    try:
        with gzip.open(p, "rt", encoding="utf-8") as f:
            j = json.load(f)
        return int(j.get("v") or 0) if "pass" in j else 99
    except Exception:  # noqa: BLE001
        return 99


def archive(api, route, hdir):
    os.makedirs(hdir, exist_ok=True)
    today = dt.datetime.now(KST).date()
    got = 0
    d = GG_ROUTES.get(route) or SE_START.get(route) or START
    while d < today:  # 오늘은 아직 쌓이는 중이라 어제까지만
        p = os.path.join(hdir, f"{d}.json.gz")
        old = os.path.exists(p) and d >= today - dt.timedelta(days=REFETCH_DAYS) and hist_ver(p) < 5   # v600: 예전 형식(v2: 도착 전 좌석·혼잡도·운행ID 없음)이면 서버에 원본이 남아 있는 동안 다시 받아요
        if old or (not os.path.exists(p) and not os.path.exists(p[:-3])):
            try:
                j = fetch(api, "/history", day=str(d), route=route)  # v188: 노선별로 받아요(서울 노선도 D1 기록 포함)
                log = (j.get("log") or {}).get(route) or []
                st = (j.get("stations") or {}).get(route) or []
                fl = (j.get("fail") or {}).get(route) if isinstance(j.get("fail"), dict) else j.get("fail")
                if old and not log:
                    print("다시 받기 건너뜀(서버에 원본 없음)", d)
                elif log or d < today - dt.timedelta(days=3):
                    save_hist(p, compact({"day": str(d), "route": route, "stations": st, "log": log, "fail": fl or []}, route))
                    got += 1
                    print("다시 받음(새 형식)" if old else "백업", d, "기록", len(log))
            except Exception as e:  # noqa: BLE001
                print("백업 실패", d, e, file=sys.stderr)
        d += dt.timedelta(days=1)
    return got


def passages(log):
    """[[분, [[차량, 구간순번, 정차여부(, 남은좌석(, 혼잡도))], ...]], ...]
    → [(정류장순번, 분, 떠난 뒤 남은좌석, 직접관측 1/보간 0, 운행ID, 도착 전 남은좌석, 떠난 뒤 혼잡도, 도착 전 혼잡도)]
    v332: 경기 광역버스는 4번째 값으로 남은 좌석 수(-1=모름)
    v407: 5번째 값 = 혼잡도(1 여유 · 2 보통 · 3 혼잡 · 4 매우혼잡, 0=모름) — 서울·경기 시내버스·마을버스
    「도착 전」은 그 정류장에 닿기 전 마지막 기록, 「떠난 뒤」는 그 정류장을 지난 뒤 첫 기록이에요(2~4분 간격이라 여러 정류장에 걸칠 수 있어요)"""
    tracks = {}
    lowof = {}
    for t, buses in log:
        for b in buses:
            v, sect, stop = b[0], b[1], b[2]
            seat = b[3] if len(b) > 3 and b[3] is not None and b[3] >= 0 else None
            cg = b[4] if len(b) > 4 and b[4] else None
            tracks.setdefault(v, []).append((t, sect, stop, seat, cg))
            if len(b) > 5 and b[5] is not None:   # v408: 6번째 값 = 저상버스 1/0
                lowof[v] = max(lowof.get(v, 0), 1 if b[5] else 0)
    out = []
    for v, tr in tracks.items():
        tr.sort(key=lambda x: x[0])
        trip = 0
        seen = {}
        tripof = {}   # 기록 시각 → 회차
        for i, (t1, s1, f1, _, _) in enumerate(tr):
            if i and s1 < tr[i - 1][1] - 2:
                trip += 1
            tripof[t1] = trip
        for (t1, s1, f1, _, _), (t2, s2, f2, _, _) in zip(tr, tr[1:]):
            tp = tripof[t1]
            if tripof[t2] != tp:  # 종점 찍고 새 회차
                continue
            if f1 and (tp, s1) not in seen:
                seen[(tp, s1)] = (t1, 1)
            if s2 <= s1 or t2 - t1 > MAX_GAP:
                continue
            for k in range(s1 + 1, s2 + 1):
                if (tp, k) in seen:
                    continue
                if k == s2 and f2:
                    seen[(tp, k)] = (t2, 1)
                else:
                    seen[(tp, k)] = (t1 + (k - s1) / (s2 - s1 + (0 if f2 else 1)) * (t2 - t1), 0)
        for (tp, k), (t, ob) in seen.items():
            so = co = si = ci = None
            for (tt, s, f, se, cg) in tr:   # 떠난 뒤 첫 기록(같은 회차, 이 정류장 이후 위치)
                if tt >= t and s >= k and tripof[tt] == tp and (se is not None or cg is not None):
                    if not (s == k and f and tt == t):   # 바로 그 정류장에 서 있는 순간은 아직 타는 중일 수 있어요
                        so, co = se, cg
                        break
            for (tt, s, f, se, cg) in reversed(tr):   # 도착 전 마지막 기록(같은 회차, 이 정류장 앞 위치)
                if tt <= t and s < k and tripof[tt] == tp and (se is not None or cg is not None):
                    si, ci = se, cg
                    break
            tid = hashlib.sha1(f"{v}|{tp}".encode()).hexdigest()[:6]
            out.append((k, t, so, ob, tid, si, co, ci, lowof.get(v), v))
    return out


def headway_stats(byday):
    """v408: 시간대별 배차간격 → [평균 대기(분), 평균 배차(분), 변동계수, 표본 수]
    평균 대기 = 평균 배차/2 + 배차 분산/(2×평균 배차) — 배차가 들쭉날쭉하면 평균 배차의 절반보다 오래 기다려요(검사 역설)"""
    hs = {}
    for ds, ts in byday.items():
        ts = sorted(ts)
        for a, b in zip(ts, ts[1:]):
            if 0.5 < b - a <= 90:
                hs.setdefault(str(int(a // 60) % 24), []).append(b - a)
    out = {}
    for h, v in hs.items():
        if len(v) < 4:
            continue
        m = statistics.mean(v)
        var = statistics.pvariance(v)
        out[h] = [round(m / 2 + var / (2 * m), 1), round(m, 1), round((var ** 0.5) / m, 2), len(v)]
    return out


def backtest(per, obsof, stations, cat_days, today):
    """v406: 예측 채점 — 최근 BT_DAYS일 각각을 「그 전날까지 기록만으로 만든 예상 회차」와 「그날 실제 통과」로 비교해요.
    실제 통과마다 가장 가까운 예상 회차와의 차이(분)를 재요. 주의: 가장 가까운 회차에 붙이므로 배차가 짧은 노선은 오차가 작게 나와요.
    정답(실제 통과 시각)도 2~4분 간격 기록 사이를 보간한 추정치라 ±1~2분 흔들려요 → 직접 관측(정차 중으로 찍힘)만 따로 집계해요."""
    alld = sorted({d for c in cat_days for d in cat_days[c]})
    out = []
    for D in alld[-BT_DAYS:]:
        Dd = dt.date.fromisoformat(D)
        c = cat_of(Dd)
        errs, errs_o, hit, rng, extra = [], [], 0, 0, 0
        for o in stations:
            act = (per.get((c, o)) or {}).get(D)
            if not act:
                continue
            prior = {ds: v for ds, v in (per.get((c, o)) or {}).items() if ds < D}
            if len(prior) < MIN_DAYS:
                for c2 in CATS:
                    if c2 != c and GROUP[c2] == GROUP[c]:
                        prior.update({ds: v for ds, v in (per.get((c2, o)) or {}).items() if ds < D})
            if len(prior) < 2:
                continue
            slots = [r for r in make_slots(prior, Dd) if not r.get("old")]
            if not slots:
                continue
            for t in act:
                r = min(slots, key=lambda x: abs(x["e"] - t))
                e = t - r["e"]
                if abs(e) > BT_WIN:
                    extra += 1
                    continue
                errs.append(e)
                if obsof.get((o, D, t)) == 1:
                    errs_o.append(e)
                if "p10" in r:
                    rng += 1
                    hit += 1 if r["p10"] <= t <= r["p90"] else 0
        if not errs:
            continue
        mae = statistics.mean(abs(x) for x in errs)
        out.append({"day": D, "n": len(errs), "mae": round(mae, 2), "med": round(statistics.median(abs(x) for x in errs), 2),
                    "bias": round(statistics.mean(errs), 2), "w2": round(sum(1 for x in errs if abs(x) <= 2) / len(errs), 3),
                    "no": len(errs_o), "mae_o": round(statistics.mean(abs(x) for x in errs_o), 2) if errs_o else None,
                    "rng": rng, "hit": round(hit / rng, 3) if rng else None, "extra": extra})
    if not out:
        return None
    n = sum(x["n"] for x in out)
    s = {"days": len(out), "n": n, "mae": round(sum(x["mae"] * x["n"] for x in out) / n, 2),
         "w2": round(sum(x["w2"] * x["n"] for x in out) / n, 3)}
    no = sum(x["no"] for x in out if x["mae_o"] is not None)
    if no:
        s["no"], s["mae_o"] = no, round(sum(x["mae_o"] * x["no"] for x in out if x["mae_o"] is not None) / no, 2)
    rg = sum(x["rng"] for x in out if x["hit"] is not None)
    if rg:
        s["rng"], s["hit"] = rg, round(sum(x["hit"] * x["rng"] for x in out if x["hit"] is not None) / rg, 3)
    return {"sum": s, "daily": out}


# v544: 📈 노선 통계(앱 「통계」 버튼) — 아무 정류장 A→B 소요시간을 앱이 직접 계산하도록, 회차별 정류장 통과 시각을 달마다 저장해요.
#   stats/<노선>/trips/<YYYY-MM>.json · 최근 2개월만 상세 보관(그 전 달은 지워요. 원본 통과 기록은 history/에 그대로 있어요)
#   비 정보(Open-Meteo, 서울 도심 기준)는 수도권 노선만 붙여요. 지방 노선은 날씨가 달라서 안 붙여요(r = null)
LOCAL_RE = r"^(세종|대전|부산|제주|양산|광주|울산|대구|칠곡|경산|포항|창원|전주|순천|여수|광양|청주|원주|춘천|강릉|진주|경주|목포|익산|군산|구미|거제|통영|안동|충주|속초|동해|삼척|제천|서산|당진|나주|김해|김천|공주|부여|영주|밀양|천안|아산)"


def seat_prob(sdir, trips, inof, stations):
    """v551: 💺 정류장별 「앉아 갈 확률」 — 버스가 그 정류장에 도착하기 직전 남은 좌석이 1석 이상이었던 비율을 30분 단위·평일/주말로.
    경기 광역버스처럼 좌석 정보가 오는 노선만 stats/<노선>/seatp.json 을 만들어요. p[정류장순번][wd|we][30분 칸] = [앉을 수 있었던 회차, 전체 회차, 남은 좌석 합]"""
    out = {}
    for (c, d, tid), pts in trips.items():
        g = "wd" if c in ("mon", "tue", "wed", "thu", "fri") else "we"
        for k, t, _ in pts:
            si = inof.get((k, d, round(t, 1)))
            if si is None or si < 0:
                continue
            slot = str(int((t % 1440) // 30))
            o = out.setdefault(str(k), {}).setdefault(g, {}).setdefault(slot, [0, 0, 0])
            o[0] += 1 if si >= 1 else 0
            o[1] += 1
            o[2] += si
    p = os.path.join(sdir, "seatp.json")
    if not out:
        if os.path.exists(p):
            os.remove(p)
        return
    with open(p, "w", encoding="utf-8") as f:
        json.dump({"slot": 30, "st": [[o, stations[o][2]] for o in sorted(stations)], "p": out,
                   "updated": dt.datetime.now(KST).strftime("%Y-%m-%dT%H:%M")}, f, ensure_ascii=False, separators=(",", ":"))


def trip_months(sdir, trips, stations, route, today):
    import re
    tdir = os.path.join(sdir, "trips")
    os.makedirs(tdir, exist_ok=True)
    m1 = today.strftime("%Y-%m")
    m0 = (today.replace(day=1) - dt.timedelta(days=1)).strftime("%Y-%m")
    keep = {m0, m1}
    cap = not re.match(LOCAL_RE, route)
    rh = rain_hours() if cap else {}
    by = {}
    for (c, d, tid), pts in trips.items():
        m = d[:7]
        if m not in keep:
            continue
        o2t = {}
        for k, t, _ in pts:
            o2t[k] = t
        seq = sorted(o2t.items())
        if len(seq) < 2:
            continue
        row = [seq[0][0], round(seq[0][1], 1)]
        po, pt = seq[0]
        for o, t in seq[1:]:
            if t < pt:
                break
            while po + 1 < o:
                row.append(None)
                po += 1
            row.append(round(t - pt, 1))
            po, pt = o, t
        if len(row) > 2:
            by.setdefault(m, {}).setdefault(d, {"c": c, "t": []})["t"].append(row)
    st = [[o, stations[o][2]] for o in sorted(stations)]
    for m, days in by.items():
        for d, v in days.items():
            if cap and rh:
                hs = [rh.get(f"{d}T{h:02d}") for h in range(6, 24)]
                hs = [x for x in hs if x is not None]
                v["r"] = round(sum(hs), 1) if hs else None
            else:
                v["r"] = None
            v["t"].sort(key=lambda r: r[1])
        with open(os.path.join(tdir, f"{m}.json"), "w", encoding="utf-8") as f:
            json.dump({"route": route, "month": m, "st": st, "wx": cap, "days": dict(sorted(days.items())),
                       "updated": dt.datetime.now(KST).strftime("%Y-%m-%dT%H:%M")}, f, ensure_ascii=False, separators=(",", ":"))
    have = []
    for fn in sorted(os.listdir(tdir)):
        if fn.endswith(".json") and fn != "index.json":
            if fn[:-5] in keep:
                have.append(fn[:-5])
            else:
                os.remove(os.path.join(tdir, fn))
    with open(os.path.join(tdir, "index.json"), "w", encoding="utf-8") as f:
        json.dump({"route": route, "months": have}, f, ensure_ascii=False, separators=(",", ":"))


def build_stats(hdir, sdir, route):
    files = sorted(f for f in os.listdir(hdir) if f.endswith(".json") or f.endswith(".json.gz")) if os.path.isdir(hdir) else []
    days = {}       # 날짜 → {정류장순번: [분, ...]}
    nvday = {}      # v408: 날짜 → {시: 운행 대수}
    stations = {}
    raw = {f.split(".")[0]: load_hist(os.path.join(hdir, f)) for f in files}
    for ds, j in raw.items():
        for o, ars, nm in j.get("stations") or []:
            stations[o] = [o, ars, nm]
        d = dt.date.fromisoformat(ds)
        if "pass" in j:   # v333: 통과 기록 형식 (v406부터 직접관측 여부가 4번째 값)
            g = lambda p, i: p[i] if len(p) > i else None
            plist = [(p[0], p[1], g(p, 2), g(p, 3), g(p, 5), g(p, 6), g(p, 7), g(p, 8), g(p, 4)) for p in j["pass"]]
        else:             # 예전 원본 형식
            plist = [(k, t, so, ob, si, co, ci, lo, tid) for k, t, so, ob, tid, si, co, ci, lo, _ in passages(sorted(j.get("log") or [], key=lambda x: x[0]))]
        if j.get("nveh"):
            nvday[d] = j["nveh"]
        for k, t, st, ob, si, co, ci, lo, tid in plist:
            # 0~3시 통과는 전날 운행(막차)으로 셈
            sd, tt = (d - dt.timedelta(days=1), t + 1440) if t < 180 else (d, t)
            days.setdefault(sd, []).append((k, tt, st, ob, si, co, ci, lo, tid))
    per = {}  # (cat, 정류장순번) → {날짜: [분...]}
    seatof = {}  # (정류장순번, 날짜, 분) → 남은 좌석
    obsof = {}   # v406: (정류장순번, 날짜, 분) → 직접관측 1 / 보간 0 (예전 기록은 없음)
    inof, cgof = {}, {}   # v407: 도착 전 좌석 / [도착 전 혼잡도, 떠난 뒤 혼잡도]
    lof = {}              # v408: 저상버스 여부
    trips = {}            # v408: (cat, 날짜, 운행ID) → [(정류장순번, 분, 떠난 뒤 좌석)] — 만석 되는 정류장 찾기
    for d, plist in days.items():
        c = cat_of(d)
        for k, t, st, ob, si, co, ci, lo, tid in plist:
            if lo is not None:
                lof[(k, str(d), round(t, 1))] = lo
            if tid:
                trips.setdefault((c, str(d), tid), []).append((k, t, st))
            per.setdefault((c, k), {}).setdefault(str(d), []).append(round(t, 1))
            key = (k, str(d), round(t, 1))
            if st is not None:
                seatof[key] = st
            if si is not None:
                inof[key] = si
            if co or ci:
                cgof[key] = [ci or 0, co or 0]
            if ob is not None:
                obsof[(k, str(d), round(t, 1))] = ob
    os.makedirs(sdir, exist_ok=True)
    try:
        trip_months(sdir, trips, stations, route, dt.datetime.now(KST).date())   # v544: 📈 통계 버튼용
    except Exception as e:  # noqa: BLE001
        print("통계(회차) 실패:", route, e)
    try:
        seat_prob(sdir, trips, inof, stations)   # v551: 💺 앉아 갈 확률
    except Exception as e:  # noqa: BLE001
        print("좌석 확률 실패:", route, e)
    cat_days = {c: sorted({str(d) for d in days if cat_of(d) == c}) for c in CATS}
    today = dt.datetime.now(KST).date()
    pool = {}   # 기록이 적은 요일 → 비슷한 요일 묶음
    for c in CATS:
        if len(cat_days[c]) < MIN_DAYS:
            mates = [c2 for c2 in CATS if GROUP[c2] == GROUP[c]]
            pd = sorted({d for c2 in mates for d in cat_days[c2]})
            if len(pd) > len(cat_days[c]):
                pool[c] = {"g": GROUP_NAME[GROUP[c]], "cats": mates, "days": len(pd)}
    etot, eper = eta_stats(hdir)   # v408: 공식 도착정보 채점
    regs = {}   # v408: (요일, 시) → 정류장별 배차 변동계수 → 노선 정시성
    for o in sorted(stations):
        res = {}
        for c in CATS:
            if c in pool:
                byday = {}
                for c2 in pool[c]["cats"]:
                    byday.update(per.get((c2, o)) or {})
            else:
                byday = per.get((c, o)) or {}
            res[c] = make_slots(byday, today)
            for r in res[c]:   # v332: 좌석 — 그날 그 회차가 이 정류장을 떠날 때 남은 좌석 → 앉을 확률(좌석 1석 이상 남은 날 비율)
                sd = {ds: seatof[(o, ds, t)] for ds, t in r["d"].items() if (o, ds, t) in seatof}
                if sd:
                    vals = list(sd.values())
                    r["s"] = sd
                    r["sp"] = round(sum(1 for v in vals if v > 0) / len(vals), 2)
                    r["sm"] = statistics.median(vals)
                si = {ds: inof[(o, ds, t)] for ds, t in r["d"].items() if (o, ds, t) in inof}   # v407: 이 정류장 도착 전 좌석 → 「43석 → 41석」
                if si:
                    r["si"] = si
                    r["smi"] = statistics.median(si.values())
                lw = [lof[(o, ds, t)] for ds, t in r["d"].items() if (o, ds, t) in lof]   # v408: 저상버스로 온 날 비율
                if lw:
                    r["lf"] = round(sum(lw) / len(lw), 2)
                cg = {ds: cgof[(o, ds, t)] for ds, t in r["d"].items() if (o, ds, t) in cgof}   # v407: 혼잡도 [도착 전, 떠난 뒤] (1 여유~4 매우혼잡)
                if cg:
                    r["cg"] = cg
                    outs = [v[1] for v in cg.values() if v[1]]
                    ins = [v[0] for v in cg.values() if v[0]]
                    if outs:
                        r["cgo"] = max(set(outs), key=outs.count)   # 가장 흔한 혼잡도(떠난 뒤)
                    if ins:
                        r["cgi"] = max(set(ins), key=ins.count)
        hw = {}
        for c in CATS:
            byday = {}
            for c2 in (pool[c]["cats"] if c in pool else [c]):
                byday.update(per.get((c2, o)) or {})
            hw[c] = headway_stats(byday)
            for h, x in hw[c].items():
                regs.setdefault(c, {}).setdefault(h, []).append(x[2])
        with open(os.path.join(sdir, f"{o}.json"), "w", encoding="utf-8") as f:
            json.dump({"route": route, "ord": o, "station": stations[o], "cats": res, "hw": hw, "eta": eper.get(str(o)) or None}, f, ensure_ascii=False, separators=(",", ":"))
    bt = backtest(per, obsof, stations, cat_days, today)
    reg = {c: {h: round(statistics.median(v), 2) for h, v in hs.items()} for c, hs in regs.items()}
    nveh = {}
    for c in CATS:   # v408: 시간대별 평소 운행 대수(그 요일 기록 중앙값, 적으면 비슷한 요일 묶음)
        ds = [d for d in nvday if cat_of(d) == c]
        if len(ds) < MIN_DAYS:
            ds = [d for d in nvday if GROUP[cat_of(d)] == GROUP[c]]
        hs = {}
        for d in ds:
            for h, n in nvday[d].items():
                hs.setdefault(h, []).append(n)
        if hs:
            nveh[c] = {h: statistics.median(v) for h, v in hs.items() if len(v) >= 2}
    full = {}
    for (c, ds, tid), seq in trips.items():   # v408: 회차마다 처음으로 남은 좌석 0이 된 정류장
        seq.sort()
        known = [x for x in seq if x[2] is not None]
        if len(known) < 3:
            continue
        h = str(int(seq[0][1] // 60) % 24)
        z = next((k for k, t, st in known if st == 0), None)
        full.setdefault(c, {}).setdefault(h, []).append(z)
    fullout = {}
    for c, hs in full.items():
        for h, zs in hs.items():
            if len(zs) >= 3:
                fz = [z for z in zs if z is not None]
                fullout.setdefault(c, {})[h] = [statistics.median(fz) if fz else None, round(len(fz) / len(zs), 2), len(zs)]
    if bt:
        print("채점:", json.dumps(bt.get("sum"), ensure_ascii=False))
    try:   # v412: 구간 시간·기점 출발·좌석 흐름·비/학기 보정 → seg.json (정류장 화면 「두루맵 예측」용)
        sp = seg_profiles(trips, cat_days, today)
        sp["updated"] = dt.datetime.now(KST).isoformat(timespec="minutes")
        with open(os.path.join(sdir, "seg.json"), "w", encoding="utf-8") as f:
            json.dump(sp, f, ensure_ascii=False, separators=(",", ":"))
        print("구간 표본:", sp["n"], "보정:", sp["fx"])
    except Exception as e:  # noqa: BLE001
        print("seg 실패:", e)
    idx = {"route": route, "start": str(GG_ROUTES.get(route) or SE_START.get(route) or START), "updated": dt.datetime.now(KST).isoformat(timespec="minutes"),
           "days": cat_days, "pool": pool, "stations": [stations[o] for o in sorted(stations)], "bt": bt, "reg": reg, "nveh": nveh, "full": fullout, "eta": etot, "etadm": ETA_DM, "etasb": ETA_SB, "etahb": [list(x) for x in ETA_HB[:-1]] + [[20, None]],
           "note": "2분 간격 버스 위치 기록으로 정류장 통과 시각을 추정했어요(±1분 안팎). 예상 시각은 최근 기록에 더 큰 가중치를 준 중앙값이에요. 원본은 history/ 폴더에 날짜별로 전부 있어요."}
    with open(os.path.join(sdir, "index.json"), "w", encoding="utf-8") as f:
        json.dump(idx, f, ensure_ascii=False, separators=(",", ":"))
    print("통계 완료: 날짜", len(days), "정류장", len(stations))


def server_routes(api):
    """v239: 서버(/recroutes)가 기록하는 노선 전체 — 새 노선을 서버에 넣으면 이 스크립트를 안 고쳐도 백업·통계·채점이 따라와요"""
    try:
        j = fetch(api, "/recroutes")
        rs = [r["name"] for r in (j.get("routes") or []) if r.get("name")]
        return list(dict.fromkeys(rs)) or None
    except Exception as e:  # noqa: BLE001
        print("노선 목록 실패(기본 목록 사용):", e, file=sys.stderr)
        return None


# v545: 🚨 돌발 기록(서버 v330 /evlog, 1시간마다 모음) → stats/_events/<YYYY-MM>.json — 앱 통계의 「유난히 막힌 날」에 그 구간 근처 사고·공사·통제를 붙여요(최근 2개월)
EV_START = dt.date(2026, 12, 21)


def archive_events(api):
    today = dt.datetime.now(KST).date()
    edir = os.path.join("stats", "_events")
    os.makedirs(edir, exist_ok=True)
    keep = {today.strftime("%Y-%m"), (today.replace(day=1) - dt.timedelta(days=1)).strftime("%Y-%m")}
    files = {}
    d = max(EV_START, today - dt.timedelta(days=15))
    while d < today:
        m = d.strftime("%Y-%m")
        if m in keep:
            p = os.path.join(edir, f"{m}.json")
            if m not in files:
                files[m] = json.load(open(p, encoding="utf-8")) if os.path.exists(p) else {"month": m, "days": {}}
            if str(d) not in files[m]["days"]:
                try:
                    j = fetch(api, "/evlog", day=str(d))
                    if j.get("ok"):
                        files[m]["days"][str(d)] = j.get("ev") or []
                        print("돌발 기록", d, len(j.get("ev") or []))
                except Exception as e:  # noqa: BLE001
                    print("돌발 기록 실패", d, e, file=sys.stderr)
        d += dt.timedelta(days=1)
    for m, j in files.items():
        j["days"] = dict(sorted(j["days"].items()))
        with open(os.path.join(edir, f"{m}.json"), "w", encoding="utf-8") as f:
            json.dump(j, f, ensure_ascii=False, separators=(",", ":"))
    for fn in os.listdir(edir):
        if fn.endswith(".json") and fn[:-5] not in keep:
            os.remove(os.path.join(edir, fn))


# v619: 🚧 연세로 통제·우회 기록(서버 /yro?hist=1&json=1 — 감지 시작·해제 시각, 서울시 돌발 공지 문구) → stats/_events/yro.json (영구 보관, 시작 시각으로 합쳐요)
#   앱의 예상시간표·날짜별 기록 「비고」에 「그날 몇 시~몇 시 연세로 통제로 우회·결행 · 사유」를 적는 데 써요
def archive_yro(api):
    p = os.path.join("stats", "_events", "yro.json")
    os.makedirs(os.path.dirname(p), exist_ok=True)
    old = json.load(open(p, encoding="utf-8")) if os.path.exists(p) else {"events": []}
    j = fetch(api, "/yro", hist="1", json="1")
    by = {e.get("start"): e for e in old.get("events") or [] if e.get("start")}
    for e in j.get("events") or []:
        if e.get("start"):
            by[e["start"]] = {k: e.get(k) for k in ("start", "end", "min", "sun", "st", "nt", "ntAt", "dt", "sk") if e.get(k) is not None}
    ev = sorted(by.values(), key=lambda e: e["start"])
    with open(p, "w", encoding="utf-8") as f:
        json.dump({"updated": dt.datetime.now(KST).isoformat(timespec="minutes"), "events": ev}, f, ensure_ascii=False, separators=(",", ":"))
    print("연세로 통제 기록", len(ev))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default=API)
    # v181: 서버가 기록하는 세 노선을 모두 백업·통계 (예전엔 서대문03만). --route를 주면 그 노선만
    ap.add_argument("--route", action="append", help="노선(여러 번 가능). 안 주면 서대문03·서대문04·M6724 + 경기 광역버스(GG_ROUTES)")
    ap.add_argument("--offline", action="store_true", help="백업 없이 통계만 다시 계산")
    a = ap.parse_args()
    routes = a.route or server_routes(a.api) or ["서대문03", "서대문04", "M6724", *SE_START, *GG_ROUTES]
    bad = 0
    for route in routes:
        print("=====", route)
        try:
            hdir, sdir = os.path.join("history", route), os.path.join("stats", route)
            if not a.offline:
                compact_old(route, hdir)
                archive(a.api, route, hdir)
                archive_eta(a.api, route, hdir)
            build_stats(hdir, sdir, route)
        except Exception as e:   # 한 노선이 실패해도 나머지는 계속
            bad += 1
            print("실패:", route, e)
    if not a.offline and not a.route:
        try:
            archive_events(a.api)
        except Exception as e:  # noqa: BLE001
            print("돌발 기록 정리 실패:", e)
        try:
            archive_yro(a.api)
        except Exception as e:  # noqa: BLE001
            print("연세로 통제 기록 실패:", e)
    if bad == len(routes):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
