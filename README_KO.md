# Market Atlas Board Reader v1.0.1

Market Atlas의 `START.bat` 및 로컬 Python 서버 없이 Google Drive에 저장된 게시글을 브라우저에서 읽기 위한 독립형 정적 웹 뷰어입니다.

## 작동 구조

- Git/GitHub: Market Atlas Board Reader의 소스 코드 버전 관리
- GitHub Pages: 독립 웹페이지 호스팅
- Google Drive: 기존 `MyData` 게시글 원본과 사진 저장
- Google OAuth: 사용자 본인 Google 계정 인증
- Drive API: 게시글/사진/댓글을 읽기 전용으로 조회

**게시글 원본, 사진, 댓글을 GitHub에 복사하지 않습니다.** 이 저장소에는 뷰어 소스만 포함됩니다. 액세스 토큰은 브라우저 메모리에만 유지하고 localStorage에는 OAuth Client ID와 MyData 폴더 ID만 저장합니다.

## 1. Google Cloud 설정

1. Google Cloud Console에서 프로젝트를 만들거나 기존 프로젝트를 선택합니다.
2. **Google Drive API**를 활성화합니다.
3. Google Auth Platform의 OAuth 동의 화면을 설정합니다.
   - 개인 사용 테스트 단계에서는 Audience를 External로 설정하고, 본인의 Google 계정을 Test users에 추가합니다.
4. OAuth Client ID를 만듭니다.
   - Application type: Web application
   - Authorized JavaScript origins: `https://barearth.github.io`
   - 로컬 테스트를 한다면 `http://localhost:8000`도 추가할 수 있습니다.
   - 이 앱은 GIS Token Model을 사용하므로 별도 Redirect URI는 사용하지 않습니다.
5. 발급된 **OAuth Client ID**를 복사합니다. Client Secret은 만들거나 이 프로젝트에 넣을 필요가 없습니다.

앱은 `https://www.googleapis.com/auth/drive.readonly` 범위를 요청합니다. 이 권한은 해당 Google 계정이 접근할 수 있는 Drive 파일 전체에 대한 읽기 권한을 부여하는 넓은 범위입니다. 뷰어 코드 자체는 사용자가 선택한 MyData 폴더 아래의 파일만 조회하지만, OAuth 승인 화면에서 요청 권한을 반드시 확인하십시오. 뷰어는 Drive 파일을 수정하거나 삭제하지 않습니다. 앱을 본인만 사용하는 경우 OAuth 동의 화면의 테스트 사용자로 본인 계정을 등록한 상태로 운용할 수 있습니다.

## 2. GitHub 저장소 생성 및 배포

1. GitHub에서 `MarketAtlas_BoardReader`라는 **Public repository**를 생성합니다. 공개 저장소에는 게시글 데이터, 사진, OAuth 토큰, Client Secret을 절대 넣지 마십시오.
2. ZIP 압축을 풀고 내부 파일 전체를 저장소 최상위에 둡니다.
3. 로컬 폴더에서 다음 명령을 실행합니다.

```bash
git init
git branch -M main
git add .
git commit -m "Initial Market Atlas Board Reader"
git remote add origin https://github.com/BarEarth/MarketAtlas_BoardReader.git
git push -u origin main
```

4. GitHub 저장소의 **Settings → Pages → Build and deployment → Source**를 `GitHub Actions`로 설정합니다.
5. `main`에 Push하면 `.github/workflows/pages.yml`이 자동으로 GitHub Pages에 배포합니다.
6. 배포 주소는 다음과 같습니다.

`https://barearth.github.io/MarketAtlas_BoardReader/`

GitHub Pages가 활성화된 후에만 Atlas에서 복사한 Reader 링크가 열립니다.

## 3. 최초 사용

1. 배포 주소를 브라우저에서 엽니다.
2. Google OAuth Client ID를 입력하고 저장합니다.
3. **Google Drive 연결**을 누르고 본인 Google 계정으로 승인합니다.
4. **MyData 폴더 찾기**를 눌러 Market Atlas가 사용하는 `MyData` 폴더를 선택합니다. 그 폴더 바로 아래에 `MyData_Boards`가 있어야 합니다.
5. 게시글 링크에 `?ticker=NVEC&post=게시글ID`가 포함되어 있으면 해당 게시글을 바로 불러옵니다.

`MyBoard`의 경우 `?ticker=MyBoard&post=게시글ID`를 사용합니다.

## 4. Market Atlas 연결

Market Atlas v3.20.58에는 게시글마다 두 개의 링크 버튼이 있습니다.

- 기존 링크 버튼: Google Drive 게시글 폴더 URL 복사
- 새 외부 링크 버튼: Atlas Reader 게시글 URL 복사

외부 링크 버튼의 기본 주소는 `https://barearth.github.io/MarketAtlas_BoardReader/`입니다. GitHub 계정 또는 저장소 이름을 바꿨다면 `web/board_reader.js`의 `ATLAS_READER_BASE_URL`을 수정해야 합니다.

## 5. 현재 지원 범위 및 한계

- v3.20.56의 게시판 저장 구조(`MyData_Boards/<티커>/board.json` 및 `category/.../post.json`)를 읽습니다.
- 제목, 본문, 서식, 인라인 이미지, 추가 이미지, 첨부파일, 댓글을 읽기 전용으로 표시합니다.
- 게시글 작성/수정/삭제, 댓글 등록/수정/삭제는 제공하지 않습니다.
- Google Drive의 일반 파일 및 폴더를 조회합니다. 바로가기(Drive shortcut)로만 연결된 MyData 폴더는 현재 직접 해석하지 않습니다.
- 동일한 이름의 하위 폴더가 중복된 경우 잘못된 폴더를 고르지 않도록 오류를 표시합니다.
- Google OAuth 및 실제 Drive 데이터 조회는 사용자의 Google Cloud 설정과 브라우저에서 최종 검증해야 합니다.
- 브라우저에서 본인 Google 계정으로 로그인해야 하므로, 다른 사람이 링크를 알아도 본인의 Drive 권한 없이는 게시글을 볼 수 없습니다.

## 보안 주의

- `MyData` 폴더나 게시글 파일을 GitHub 저장소에 커밋하지 마십시오.
- OAuth Access Token, Client Secret, 쿠키 또는 인증 파일을 저장소에 올리지 마십시오.
- OAuth Client ID는 브라우저 앱에서 사용하는 공개 식별자입니다. Client Secret과 다릅니다.
- 이 프로젝트는 정적 웹앱이므로 인증 토큰은 브라우저에서 Google API로 직접 전송됩니다. 별도의 Atlas 서버는 사용하지 않습니다.
