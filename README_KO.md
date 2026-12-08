# Market Atlas Board v1.4.0

Market Atlas의 `START.bat` 및 로컬 Python 서버 없이 게시글을 열람하고 작성·수정하는 독립형 정적 웹 앱입니다. 기존 게시글 URL과 MyData 저장 구조는 유지하며, PC에서는 로컬 MyData를 우선 읽고 사용할 수 없으면 Google Drive로 전환합니다. 스마트폰은 Google Drive를 기본 경로로 사용합니다.

## 1. 데이터 연결 구조

### PC: 로컬 MyData 우선

1. Reader에서 **하드디스크에서 MyData 폴더 선택**을 누릅니다.
2. Windows 폴더 선택창에서 기존 `D:\...\MyData` 폴더를 선택합니다. 폴더를 자동으로 탐색하지는 않습니다. 브라우저 보안상 사용자가 최초 1회 직접 선택해야 합니다.
3. 브라우저는 선택한 폴더와 그 하위 항목에 대해서만 읽기 권한을 요청합니다. 저장하려면 상단의 편집 권한 허용을 눌러 readwrite 권한을 추가로 승인합니다.
4. 다음 방문부터 저장된 폴더 핸들과 권한을 확인합니다. 브라우저가 권한 재확인을 요구하면 **저장된 폴더 접근 허용**을 누릅니다.
5. 로컬 폴더가 없거나 권한이 없거나 게시글/파일을 찾지 못하면 Google Drive 연결을 대체 경로로 사용합니다.

로컬 접근은 Chromium 계열 데스크톱 브라우저의 File System Access API에 의존합니다. GitHub Pages처럼 HTTPS로 제공되는 페이지에서 사용해야 합니다. 처음 연결할 때는 `read` 모드로 열고, 사용자가 **편집 권한 허용**을 누르면 해당 폴더의 `readwrite` 권한을 별도로 요청합니다. 쓰기 권한이 승인된 경우에만 게시글 저장을 수행합니다.

### 스마트폰 및 로컬 폴더가 없는 PC: Google Drive

- 스마트폰에서는 로컬 폴더 선택 기능을 숨기고 Google Drive를 기본 경로로 사용합니다.
- Google OAuth Client ID, Google Drive API, MyData 폴더 선택은 최초 설정에 필요합니다.
- 기존 브라우저에 Drive 승인과 MyData 폴더 ID가 남아 있고 Google 세션이 유효하면 백그라운드 토큰 재연결을 시도합니다. Google 정책이나 세션 상태에 따라 다시 **Google Drive 연결**을 눌러야 할 수 있습니다.
- 새 PC/브라우저에서는 Google 계정 로그인과 MyData 폴더 선택이 필요할 수 있습니다.

### 공통: 원본 저장 구조 유지

- 기존 게시글 URL을 유지합니다.
  - 게시글: `?ticker=NVEC&post=게시글ID`
  - 카테고리: `?ticker=MyBoard&category=카테고리ID`
  - 게시판 전체: `?ticker=MyBoard&category=root`
- 기존 데이터 구조를 변경하지 않습니다.
  - `MyData/MyData_Boards/<티커 또는 MyBoard>/board.json`
  - `MyData/MyData_Boards/<티커 또는 MyBoard>/category/.../post.json`
  - 게시글 폴더의 이미지 파일 및 `images/` 하위 폴더

## 2. IndexedDB 캐시

- 게시판 목록 데이터, 게시글 JSON, 이미지 Blob을 브라우저 IndexedDB에 저장합니다.
- 같은 게시글/카테고리를 다시 열 때 캐시가 5분 이내이면 원본을 재조회하지 않고 캐시를 표시합니다. 캐시가 5분보다 오래되었으면 로컬 MyData 또는 Google Drive 원본을 다시 읽어 갱신합니다.
- 원본 확인에 실패하면 기존 캐시를 표시합니다.
- 캐시에는 자동 만료/자동 삭제 기간을 두지 않습니다. 사용자가 **캐시 삭제**를 누르거나 브라우저/운영체제가 사이트 저장 데이터를 제거하거나 저장 공간을 정리할 때까지 보관될 수 있습니다.
- 브라우저 저장 공간 영구 보관을 요청하지만, 브라우저가 이를 승인하거나 캐시 보존을 보장하는 것은 아닙니다.
- 캐시는 브라우저와 기기별로 분리됩니다. PC에서 만든 캐시가 스마트폰으로 자동 전송되지는 않습니다.
- 캐시 삭제는 현재 브라우저의 Reader 캐시만 지웁니다. Google Drive와 로컬 MyData 원본은 변경하지 않습니다.

## 3. Google Cloud / OAuth 설정

1. Google Cloud Console에서 프로젝트를 생성하거나 선택합니다.
2. Google Drive API를 활성화합니다.
3. Google Auth Platform에서 앱 정보를 입력하고 Audience를 설정합니다. 테스트 중에는 본인 계정을 Test users에 추가합니다.
4. OAuth Client ID를 만듭니다.
   - Application type: Web application
   - Authorized JavaScript origins: `https://barearth.github.io`
   - Redirect URI: 별도 입력하지 않습니다(Google Identity Services Token Model 사용).
5. Client ID를 Reader의 입력란에 붙여 넣고 저장합니다. Client Secret은 사용하지 않습니다.

기본 열람은 `https://www.googleapis.com/auth/drive.readonly` 범위를 사용합니다. 저장 기능을 사용하려면 상단의 **편집 권한 허용**을 눌러 `https://www.googleapis.com/auth/drive` 전체 Drive 권한을 별도로 승인해야 합니다. 이 편집 범위는 선택한 MyData 폴더에만 한정되지 않고 해당 Google 계정이 접근할 수 있는 Drive 파일 전체에 적용될 수 있습니다. 승인 화면을 반드시 확인하고 본인이 신뢰하는 배포본에서만 승인하십시오.

## 4. GitHub Pages 배포

1. GitHub 계정 `BarEarth`에 `MarketAtlas_BoardReader` Public repository를 생성합니다.
2. ZIP을 풀고 내부 파일 전체를 저장소 최상위에 업로드합니다.
3. `Settings → Pages → Build and deployment → Source`를 `GitHub Actions`로 설정합니다.
4. `main` 브랜치에 Push하면 `.github/workflows/pages.yml`이 배포합니다.
5. 배포 주소: `https://barearth.github.io/MarketAtlas_BoardReader/`

Market Atlas v3.20.60의 게시글/게시판/카테고리 링크 주소는 변경하지 않아도 됩니다.

## 5. 권한 및 보안

- 기본 열람은 `drive.readonly` 범위로 조회합니다. 저장을 승인한 경우에는 별도로 승인된 `drive` 범위를 사용합니다.
- 로컬 폴더는 처음 `read`로 연결하고, 저장할 때 `readwrite` 권한을 별도로 요청합니다.
- 게시글 저장 시 게시글/게시판 JSON 백업을 먼저 생성하고, 게시글 파일을 저장한 뒤 `board.json` 색인을 마지막에 갱신합니다.
- IndexedDB에는 조회 성능을 위한 브라우저 캐시만 저장합니다.
- 게시글 원본, 사진, 댓글, OAuth Access Token, Client Secret을 GitHub 저장소에 올리지 마십시오.
- OAuth Client ID는 웹앱에서 사용하는 공개 식별자이며 Client Secret과 다릅니다.

## 6. 제한 및 확인 사항

- 웹 브라우저는 보안상 D드라이브 전체를 자동 검색할 수 없습니다. PC에서 MyData 폴더를 최초 1회 직접 선택해야 합니다.
- 로컬 폴더 선택은 지원 브라우저와 HTTPS 환경이 필요합니다. 지원되지 않는 브라우저에서는 Google Drive 경로를 사용합니다.
- Google Drive fallback은 OAuth 설정, 네트워크 연결 및 사용자 승인이 필요합니다. 자동 토큰 재연결은 Google 세션 상태에 따라 실패할 수 있으며 이 경우 수동 연결이 필요합니다.
- Google Drive 데스크톱 앱의 스트리밍 파일은 로컬 읽기 시에도 실제 다운로드가 발생할 수 있습니다. 빠른 로컬 읽기를 원하면 MyData를 오프라인 사용 가능하도록 설정하십시오.
- 브라우저별 캐시이며 여러 기기 사이에서 공유되지 않습니다.
- IndexedDB 저장 용량은 브라우저 정책에 따라 제한되며, 저장 공간 부족/정리/사이트 데이터 삭제 시 캐시가 사라질 수 있습니다.
- 게시글 작성·수정과 댓글 추가를 지원합니다. 게시글 삭제, 댓글 수정·삭제, 카테고리 생성·이동은 아직 제공하지 않습니다.
- 실제 Google OAuth, Drive 데이터, 로컬 폴더 권한, 모바일 기기 동작은 사용자의 배포 환경에서 최종 확인해야 합니다.

## 7. Atlas Board v1.3.0 변경 사항

- 게시글 사진을 누르면 전체 화면 원본 보기로 열립니다. 모바일 핀치 확대·축소, 확대 후 드래그, 이전/다음 사진, 화면 맞춤 복귀를 지원합니다.
- 분리 저장된 `post_index`의 실제 `post.json` 파일을 읽어 카테고리 목록을 구성합니다.
- 모바일·PC에서 기존 게시글 수정, 새 게시글 작성, 본문 사진 삽입, 댓글 추가를 지원합니다.
- 저장 전 게시판 `revision`을 다시 확인하고, 기존 `post.json` 및 `board.json` 백업 파일을 생성한 뒤 게시글 파일을 저장하고 마지막에 `board.json` 색인을 갱신합니다. 기존 게시글의 사용자 정렬 순서는 유지하고 새 글만 최상단에 추가합니다.
- 로컬 MyData는 편집 권한을 별도로 요청합니다. Google Drive는 읽기 권한과 편집 권한을 별도로 승인합니다.
- 기존 게시글 데이터 구조(`board.json`, `post_index`, 카테고리 폴더, `post.json`, 이미지 파일)를 유지합니다.
- 실제 Google OAuth 승인, Google Drive 쓰기, 모바일 기기 저장은 배포한 Google Cloud OAuth 설정과 계정에서 최종 확인해야 합니다.


## 8. Atlas Board v1.4.0 — Firebase 실시간 알림 및 오프라인 대기열

- Firebase Authentication / Cloud Firestore 연동을 선택 기능으로 추가했습니다. Firebase 설정값이 비어 있으면 기존 Drive 기능은 그대로 작동합니다.
- Firestore에는 게시글 원문이나 사진을 저장하지 않습니다. 티커, revision, 게시글 ID, 변경 유형, 변경 시각 등 최소 메타데이터만 저장합니다. 원본은 기존 Google Drive `MyData`에 유지됩니다.
- 동일 Firebase 계정으로 연결된 다른 기기는 Firestore 변경 이벤트를 수신하고, 편집 중이 아닐 때 Drive의 최신 게시글/게시판을 다시 불러옵니다. 편집 중에는 자동으로 덮어쓰지 않고 알림만 표시합니다.
- 인터넷이 끊긴 상태에서 게시글/댓글을 저장하면 IndexedDB `outbox`에 임시 보관합니다. 네트워크가 복구되고 Drive 편집 권한이 유효하면 순차 전송합니다.
- 오프라인 대기 항목에서 revision 충돌이 발생하면 자동 덮어쓰지 않고 충돌 항목으로 보존합니다.
- Firebase 프로젝트 생성, Google 로그인 공급자 활성화, Authorized domain 등록, Firestore Rules 게시 및 `config.js` 설정은 사용자의 Firebase Console에서 한 번 수행해야 합니다. `syncNamespace`는 PC·모바일에서 같은 값이어야 합니다. PC 로컬 우선 모드의 실시간 새로고침은 해당 로컬 MyData 폴더가 Google Drive 데스크톱 동기화 폴더일 때 가능합니다. 자세한 내용은 `FIREBASE_SETUP_KO.md`, `firebase.json`, `firestore.rules`를 참조하십시오.
- Firebase는 동기화 알림/인증 보조 계층이며 Google Drive를 대체하지 않습니다. Firebase 로그인과 Google Drive OAuth 편집 승인은 각각 별도로 필요합니다.
