# 두루맵 (연대맵) · Durumap

**연세대학교 신촌·국제캠퍼스를 실내까지 두루 담은 캠퍼스 지도**

🗺️ **[durumap.com](https://durumap.com)** · 📷 Instagram [@durumap](https://www.instagram.com/durumap/) · 🧭 OpenStreetMap [MapSmithLab](https://www.openstreetmap.org/user/MapSmithLab)

> 연세대학교 공식 서비스가 아닌 개인 프로젝트입니다.
> 지도 데이터 © OpenStreetMap contributors (ODbL)

<p align="center"><img src="docs/img/hero.jpg" width="360" alt="두루맵 첫 화면"></p>

| | |
|---|---|
| 공개 | **2026.12.14** (durumap.com) |
| 개발 시작 | 2026.12.13 |
| 지도 데이터 | 제작자가 2017.01.26부터 OpenStreetMap에 직접 편집한 캠퍼스 실내외 데이터 |
| 공개 기록 | [인터넷 아카이브 2026-12-14](https://web.archive.org/web/20261214055803/https://durumap.com/) · [GitHub Release v65](https://github.com/mapsmithlab/durumap/releases/tag/v65) |

---

## 무엇이 다른가요

일반 지도 앱은 건물을 **하나의 점**으로 봅니다. 두루맵은 캠퍼스를 **건물 안 통로, 층, 문, 계단, 엘리베이터, 운영시간**까지 이어진 하나의 길로 봅니다.
그래서 "중앙도서관 정문에서 신중도 3층까지 비 안 맞고, 지금 열린 문으로, 몇 분?" 같은 질문에 답할 수 있습니다.

---

## v66 · 층을 아는 길찾기 (2026.12.14)

### 🛗 엘리베이터 길찾기 · 몇 층에서 몇 층으로

<img src="docs/img/v66-time-elevator.png" width="320" align="right" alt="엘리베이터 1층에서 3층 안내">

- OSM 통로의 층 정보(`level`)를 읽어 **계단이 몇 층을 오르내리는지** 계산합니다.
- **한 층은 계단, 두 층 이상은 엘리베이터**로 안내합니다. 엘리베이터는 기다리는 시간도 반영합니다.
- 안내 문구: `🛗 엘리베이터 이용 · 1층 → 3층`
- 층을 아는 계단은 `1층 → 2층`으로 표시합니다.
- 예) 중앙도서관 정문 → 신중도 3층 출입구: 예전에는 1층과 3층을 잇는 짧은 계단으로 안내했지만, 이제는 엘리베이터 1층 → 3층으로 안내합니다.

### 🕒 작은 출발 시간 고르기

- 화면을 가리던 휴대폰 기본 달력 창 대신, 길찾기 창 안에서 고릅니다.
- **오늘 · 내일 · 요일 칩**으로 날짜를 고르고, **−/+ 5분**과 **±1시간** 버튼으로 시각을 맞춥니다.
- 시간을 바꾸면 바로 그 시각 기준으로 건물 개방, 문 운영시간, 셔틀 시간표를 다시 계산합니다.

<br clear="right">

### 🏢 어느 층인가요? · 층 고르기

<img src="docs/img/v66-floor-picker.png" width="300" align="right" alt="어느 층인가요 팝업">

백양로 아래 지하캠퍼스처럼 **지상 길과 여러 층의 실내 통로가 겹친 곳**에서는, 같은 자리를 눌러도 어느 층을 뜻하는지 알 수 없습니다.

- 지도를 **꾹 눌러** 출발지·도착지를 정하거나 **내 위치(GPS)** 로 출발하면, 근처 25m 안에 겹친 층을 찾아 **"어느 층인가요?"** 를 묻습니다.
- 층마다 그 층의 가장 가까운 가게나 지물 이름을 함께 보여줍니다.
  - 예: 🏢 8층 · 쿠커피 / 🏢 3층 / 🌳 바깥 길 · 독수리상 / ⬇️ 지하 1층 · 샐러디 연세대점
- 고른 층의 길에서 길찾기를 시작하므로, 같은 자리에서도 층에 따라 경로가 달라집니다.
- 일반 지도 앱의 "꾹 눌러 출발/도착"은 층을 구분하지 않습니다. 두루맵은 실내 층 데이터를 직접 그려 두었기 때문에 이 기능이 가능합니다.

<br clear="right">

### 🚌 셔틀·버스 경로 한눈에 보기

<img src="docs/img/v66-bus-overview.png" width="360" alt="셔틀 경로 한눈에 보기">

- **1줄 시간 막대**: 걷기 · 대기 · 탑승 시간에 비례하고, 탑승 칸은 노선 색입니다.
- **2줄 경로 요약**: `[셔틀|마을] [노선 번호] 승차 정류장 → 하차 정류장 · 출발 시각`
- 결과는 딱 두 줄이라 한 화면에 더 많은 정보가 보입니다.

### 🪑 도서관 이름에 캠퍼스·약칭

<img src="docs/img/v66-library-alias.png" width="360" alt="도서관 약칭">

중앙도서관 **(신촌 구중도)** · 학술정보관 **(신촌 신중도)** · 언더우드기념도서관 **(송도 언기도)**

---

## v65 · 시간을 아는 길찾기 (2026.12.14)

### 🔒 건물 개방시간을 반영한 실내 길찾기

<img src="docs/img/v65-indoor-steps.jpg" width="300" align="right" alt="문 운영시간이 표시된 실내 경로">

- 신촌캠 건물은 평일 08:00–22:00에 열리고 주말·공휴일에는 닫힌다고 보고, **닫힌 건물 안 통로는 피해서** 바깥 길로 안내합니다.
- 예외 규칙
  - 학생회관 · 중앙도서관: 24시간
  - 연세삼성학술정보관: 08:00–23:00
  - 학술정보원: 평일 09:00–18:00
  - 스포츠과학관: 토 07:00–17:00
- 출입구에 OSM `opening_hours`가 있으면 그 값을 먼저 씁니다.
- 경로 단계마다 `도서관 정문 통과 · 지금 열림 · 출입 권한 필요 · 운영 24시간`처럼 **문 하나하나의 상태**를 보여줍니다.
- 출발 시간을 지정하면 **그 시각 기준**으로 계산합니다.
- 공휴일(대체공휴일 포함)은 봇이 매일 `holidays.json`으로 갱신합니다.

<br clear="right">

### 📚 도서관 특수일정 휴관 자동 수집

<img src="docs/img/v65-library-hours.jpg" width="300" align="right" alt="도서관 좌석과 층별 개방시간">

- 도서관 공지에서 설·추석·신정 같은 **휴관 날짜를 봇이 읽어** 그날은 닫힌 것으로 계산합니다.
- 좌석 카드에 **다가오는 휴관 일정**과 **층별 개방시간**을 보여줍니다.
- 열람실 좌석 현황(일반·노트북·PC·스터디룸)은 15분마다 갱신됩니다.

<br clear="right">

### 🏷️ 두루맵 · durumap.com

연대맵을 **두루맵(Durumap)** 으로 이름을 정하고, 연대맵을 옆에 함께 적었습니다.

- **두루두루**: 빠짐없이 골고루
- **두루마리**: 옛 지도
- 학교 공식 서비스로 오해받지 않고, 다른 학교와 동네로 넓힐 수 있는 이름입니다.

---

## 그 밖의 기능

<p>
<img src="docs/img/shade-map.jpg" width="240" alt="그늘 지도">
<img src="docs/img/night-map.jpg" width="240" alt="밤길 지도">
</p>

- **지도·검색**
  - 건물 · 강의실 · 편의시설 통합 검색
  - 별칭·옛 이름 지명 사전
  - 층별 실내 지도
  - 편의시설 390곳: 식당 · 카페 · 편의점 · 화장실 · 정수기 · 엘리베이터 · 배리어프리 등
- **길찾기**
  - 최단 · 실내 우선 · 계단 피하기
  - 언덕 경사 반영
  - 날씨에 따라 실내 경로 추천
  - 연강 10분 컷 판독기
  - 도보 · 자동차 · 셔틀·버스
- **그늘·밤길 지도**
  - 시간대별 해 높이로 건물 그림자 계산
  - 밤에 가로등 켜진 길 표시
- **학식**
  - 오늘·주간 메뉴, 지난 메뉴 달력
  - 메뉴 검색 · 가격대 · 찜 · 품절 제보
- **교통**
  - 셔틀 노선·시간표
  - 서대문03 실시간 위치
  - 직접 모은 운행 기록으로 만든 예상 시간표
- **생활**
  - 신촌·송도 기숙사 식단과 공지
  - 학교 공지 검색
  - 동아리방 위치
  - 최근 바뀐 캠퍼스 기록
- **한국어 · English · 日本語 · 中文**, PC·모바일

<p align="center"><img src="docs/img/pc-view.jpg" width="720" alt="PC 화면"></p>

---

## 만든 방식

| 부분 | 쓰는 것 |
|---|---|
| 화면 | 한 장짜리 `index.html` + Leaflet, GitHub Pages(durumap.com) |
| 지도·길 데이터 | OpenStreetMap: 캠퍼스 실내 통로·층·문·엘리베이터를 직접 편집. 바뀌면 15분 안에 봇이 반영 |
| 길찾기 | 브라우저 안 다익스트라. 층 수 · 계단 · 엘리베이터 · 문 운영시간 · 건물 개방 · 경사 · 날씨를 비용으로 반영 |
| 자동 수집 봇 | GitHub Actions: 학식, 도서관 좌석(15분), 도서관 휴관 공지, 기숙사·학교 공지(1시간), 공휴일, 버스 운행 기록 |
| 서버 | Cloudflare Worker + D1: 버스 실시간 중계, 리뷰·품절·혼잡 제보 저장 |

---

## English summary

**Durumap** is an independent indoor & outdoor map of Yonsei University (Sinchon and International campuses), built on OpenStreetMap data that the maker has been mapping since 2017.

- **v66 (2026-12-14)**
  - Floor-aware routing: elevators for trips of two or more floors, with "1F → 3F" guidance
  - A **"Which floor?"** picker when you long-press the map or start from GPS where ground paths and several indoor floors overlap
  - A compact departure-time picker
  - A two-line shuttle/bus route overview
- **v65 (2026-12-14)**
  - Routing that respects building and door opening hours, weekends and public holidays
  - Automatic library closure dates
- Unofficial personal project · Map data © OpenStreetMap contributors (ODbL) · Made by MapSmithLab
