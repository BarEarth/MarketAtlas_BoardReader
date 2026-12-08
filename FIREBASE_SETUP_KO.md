# Atlas Board v1.4.0 — Firebase 설정 안내

## Firebase가 담당하는 역할
- Google Drive가 게시글, 댓글, 이미지의 **유일한 원본 저장소**입니다.
- Firebase Authentication은 동기화 알림 채널의 사용자 인증에 사용합니다.
- Cloud Firestore에는 티커, revision, 게시글 ID, 변경 유형, 변경 시각, 브라우저 탭 ID만 기록합니다. 게시글 본문·댓글 내용·이미지·Google Drive 파일 ID·OAuth 토큰은 Firestore에 올리지 않습니다.
- 다른 기기에서 Drive 저장이 끝나면 Firestore 문서가 갱신되고, 같은 계정으로 연결된 다른 기기는 변경을 감지해 최신 Drive 파일을 다시 읽습니다.
- 오프라인 작성/댓글은 해당 브라우저 IndexedDB의 outbox에 임시 보관합니다. 온라인 복구 후 Drive 편집 권한이 유효하면 순서대로 전송합니다. revision 충돌이 감지되면 자동 덮어쓰지 않고 충돌 상태로 보존합니다.

## 1. Firebase 프로젝트 생성
1. https://console.firebase.google.com/ 에서 프로젝트를 생성합니다.
2. 프로젝트 설정 → 일반 → 내 앱 → 웹 앱을 추가합니다.
3. 웹 앱의 Firebase 설정에서 `apiKey`, `authDomain`, `projectId`, `appId`를 복사합니다.
4. Authentication → Sign-in method에서 Google 공급자를 활성화합니다.
5. Authentication → Settings → Authorized domains에 `barearth.github.io`를 추가합니다.
6. Firestore Database를 생성합니다.
7. Firestore → Rules에 이 폴더의 `firestore.rules` 내용을 게시합니다. Firebase CLI를 사용한다면 함께 제공한 `firebase.json`과 `firestore.rules`를 저장소 폴더에서 사용해 `firebase deploy --only firestore:rules`로 게시할 수 있습니다.

## 2. Firebase Console SDK 선택 및 config.js 입력
- Atlas Board는 GitHub Pages에서 실행하는 정적 HTML/JavaScript 앱입니다. Firebase 등록 화면에서는 **`<script>` 태그 사용**을 선택하십시오. `npm 사용`을 선택하거나 `npm install firebase`를 실행할 필요가 없습니다.
- `index.html`이 Firebase 호환 SDK를 CDN의 `<script>` 태그로 이미 불러옵니다. Firebase Console에서 보여 주는 `initializeApp(...)` 코드 전체를 별도로 붙여 넣지 마십시오.
- 현재 전달된 Firebase 웹 앱 설정값은 `config.js`에 반영되어 있습니다. `config.js`를 다시 수정할 필요는 없습니다.
- Google OAuth 웹 클라이언트 ID는 Firebase 설정과 별개입니다. 기존 Atlas Board에서 입력하던 Google OAuth Client ID를 앱 설정 화면에 입력해야 Google Drive 연결이 가능합니다.

Firebase 웹 설정값은 브라우저에 노출되는 공개 설정입니다. 서비스 계정 키, 비공개 키, OAuth Client Secret은 절대 `config.js` 또는 GitHub에 올리지 마십시오. Firebase API Key에는 HTTP referrer 제한을 설정하고, Firestore 보안 규칙을 반드시 게시하십시오.

## 3. Google Drive 설정은 별도로 유지
- 기존 Google OAuth Client ID, Drive API, `drive.readonly` 및 사용자가 승인하는 Drive 편집 권한은 그대로 필요합니다.
- Firebase 로그인과 Drive OAuth는 별도 승인입니다. 두 기기에서 같은 Google 계정으로 Firebase와 Google Drive에 로그인해야 동일 사용자 동기화 채널을 공유합니다. `syncNamespace` 값도 모든 기기에서 동일해야 합니다. 기본값은 `MarketAtlas-MyData`입니다. 여러 개의 독립 MyData를 운용한다면 각각 다른 namespace를 지정하십시오.
- Firebase 로그인만으로 Drive 저장 권한이 생기지 않습니다. Drive 저장은 상단의 `편집 권한 허용`이 별도로 필요합니다.

## 4. GitHub Pages 배포
1. `MarketAtlas_BoardReader_main` 안의 파일 전체를 기존 저장소 최상위에 업로드합니다. `.github/workflows/pages.yml`, `.nojekyll`, `firestore.rules`, `FIREBASE_SETUP_KO.md`도 포함합니다.
2. GitHub Actions 배포가 성공하면 사이트를 엽니다.
3. `Firebase 동기화 연결`을 눌러 Google 계정으로 로그인합니다.
4. Google Drive에도 같은 계정으로 연결하고 MyData 폴더를 선택합니다.
5. Drive 편집 권한을 승인한 뒤 게시글을 저장합니다.

## 5. 동작 및 제한
- Firebase 미설정 상태에서도 기존 Google Drive 열람/작성/수정은 계속 작동합니다. 실시간 알림만 비활성화됩니다.
- Drive 저장이 완료된 뒤 Firestore 알림을 발행합니다. Firebase 장애가 Drive 원본 저장을 실패 처리하지는 않습니다.
- 브라우저가 오프라인이면 편집 내용은 IndexedDB에 임시 보관되고, 네트워크 복구 후 Drive 쓰기 권한이 살아 있을 때 전송됩니다. 브라우저 사이트 데이터를 삭제하면 아직 전송되지 않은 임시 저장 내용도 삭제될 수 있습니다.
- revision 충돌 항목은 자동 덮어쓰기하지 않습니다. `충돌 데이터 내보내기` 버튼으로 임시 저장 데이터를 JSON 백업한 뒤 최신 원본을 확인하고 수동으로 다시 저장해야 합니다.
- Google Drive 업로드 도중 네트워크가 끊기는 경우 일부 이미지 또는 게시글 파일이 먼저 업로드되었을 수 있습니다. 이 경우 자동 재전송하지 않고 오류를 표시할 수 있으며, Drive 백업 파일과 revision을 확인해야 합니다.
- Firestore는 변경 알림 메타데이터만 보유하므로 Drive에 연결하지 않은 기기는 원본 게시글 내용을 직접 불러올 수 없습니다. PC에서 로컬 MyData를 사용하는 경우, 해당 폴더가 Google Drive for desktop 동기화 폴더여야 모바일 변경 알림 후 로컬 파일도 갱신됩니다. 로컬 폴더가 Drive와 동기화되지 않는 위치라면 PC에서는 변경 알림만 표시되고 자동으로 같은 원본을 읽을 수 없습니다.
