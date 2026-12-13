'use strict';
(() => {
  const isMobileDevice = navigator.userAgentData?.mobile === true ||
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const DRIVE_API = 'https://www.googleapis.com/drive/v3';
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
  const DRIVE_WRITE_SCOPE = 'https://www.googleapis.com/auth/drive';
  const FOLDER_MIME = 'application/vnd.google-apps.folder';
  const $ = (id) => document.getElementById(id);
  function makeTabId() { return 'tab-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10); }
  const state = { token: null, tokenClient: null, tokenExpiry: 0, clientId: '', myDataId: '', objectUrls: [], categoryContext: null, localHandle: null, source: '', dbPromise: null, cacheNamespace: '', driveWrite: false, localWrite: false, currentBoard: null, currentPost: null, aggregateView: false, aggregateBoards: [], aggregateSelected: [], aggregateRows: [], aggregateLoading: false, aggregatePartial: false, categoryTitleOnly: false, categorySortMode: 'newest', editorPost: null, editorOpenToken: 0, editorGallery: [], lightboxItems: [], lightboxIndex: 0, lightboxScale: 1, lightboxX: 0, lightboxY: 0, lightboxPointers: new Map(), firebaseApp: null, firebaseAuth: null, firestore: null, firebaseUser: null, syncUnsub: null, watchedBoardKey: '', tabId: sessionStorage.getItem('atlasBoard.tabId') || (crypto.randomUUID ? crypto.randomUUID() : makeTabId()), lastRemoteChangeId: '', flushingOutbox: false };
  sessionStorage.setItem('atlasBoard.tabId', state.tabId);
  const CACHE_TTL_MS = 5 * 60 * 1000; // 캐시는 유지하고 5분마다 원본 변경 여부를 재확인합니다.
  const LOCAL_HANDLE_KEY = 'myDataDirectory';
  const DRIVE_WRITE_PREF_KEY = 'atlasReader.driveWriteEnabled';
  const DRIVE_ACCOUNT_HINT_KEY = 'atlasReader.driveAccountHint';
  const localClientId = localStorage.getItem('atlasReader.googleClientId') || '';
  const defaultClientId = window.ATLAS_READER_CONFIG?.googleClientId || '';
  state.clientId = localClientId || (defaultClientId.includes('.apps.googleusercontent.com') ? defaultClientId : '');
  state.myDataId = localStorage.getItem('atlasReader.myDataFolderId') || '';
  state.localReadable = false;
  state.driveFolderReady = false;
  state.driveDiscovery = null;
  state.driveEmail = '';
  state.driveIdentityToken = null;
  state.sharedFolderId = '';
  state.sharedStatus = '';
  state.folderDiagnostic = '';
  state.folderScan = null;
  state.selectingFolder = false;
  state.firebaseInitial = new Promise(resolve => { state.resolveFirebaseInitial = resolve; });
  $('clientIdInput').value = state.clientId;


  function openReaderDB() {
    if (state.dbPromise) return state.dbPromise;
    state.dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) { reject(new Error('이 브라우저는 IndexedDB를 지원하지 않습니다.')); return; }
      const request = indexedDB.open('MarketAtlasBoardReader', 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'key' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('브라우저 저장소를 열지 못했습니다.'));
    });
    return state.dbPromise;
  }
  async function dbGet(storeName, key) {
    const db = await openReaderDB();
    return new Promise((resolve, reject) => {
      const request = db.transaction(storeName, 'readonly').objectStore(storeName).get(key);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  }
  async function dbPut(storeName, value) {
    const db = await openReaderDB();
    return new Promise((resolve, reject) => {
      const request = db.transaction(storeName, 'readwrite').objectStore(storeName).put(value);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }
  async function dbAll(storeName) {
    const db = await openReaderDB();
    return new Promise((resolve, reject) => { const request = db.transaction(storeName, 'readonly').objectStore(storeName).getAll(); request.onsuccess = () => resolve(request.result || []); request.onerror = () => reject(request.error); });
  }
  async function dbDelete(storeName, key) {
    const db = await openReaderDB();
    return new Promise((resolve, reject) => {
      const request = db.transaction(storeName, 'readwrite').objectStore(storeName).delete(key);
      request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
    });
  }
  async function dbClear(storeName) {
    const db = await openReaderDB();
    return new Promise((resolve, reject) => {
      const request = db.transaction(storeName, 'readwrite').objectStore(storeName).clear();
      request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
    });
  }
  async function cacheGet(key) { try { return await dbGet('cache', key); } catch { return null; } }
  async function cachePut(key, value) {
    try { await dbPut('cache', { key, ...value, cachedAt: Date.now() }); await updateCacheStatus(); }
    catch (error) { console.warn('Atlas Board cache write failed:', error); }
  }
  async function updateCacheStatus() {
    const label = $('cacheStatus'); if (!label) return;
    try {
      const db = await openReaderDB();
      const count = await new Promise((resolve, reject) => {
        const request = db.transaction('cache', 'readonly').objectStore('cache').count();
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      label.textContent = `캐시 ${Number(count).toLocaleString('ko-KR')}개`;
    } catch { label.textContent = '캐시 사용 불가'; }
  }
  function firebaseConfig() { return window.ATLAS_READER_CONFIG?.firebase || {}; }
  function firebaseConfigured() {
    const c = firebaseConfig();
    return !!(c.apiKey && c.authDomain && c.projectId && c.appId && !String(c.apiKey).includes('PASTE_') && !String(c.projectId).includes('YOUR_PROJECT_ID') && !String(c.appId).includes('PASTE_'));
  }
  function updateConnectionIndicator(id, connected, error, label) {
    const node = $(id); if (!node) return;
    node.dataset.state = error ? 'error' : (connected ? 'connected' : 'disconnected');
    node.setAttribute('aria-label', label || (connected ? '연결됨' : '연결 안 됨'));
  }
  function setFirebaseStatus(text, error = false) {
    const node = $('firebaseState'); if (!node) return;
    node.textContent = text;
    node.classList.toggle('error', !!error);
    const connected = /^Firebase 연결됨(?:\s|$)/.test(text);
    node.classList.toggle('connected', connected);
    updateConnectionIndicator('firebaseIndicator', connected, error, text);
  }
  function setDriveStatus(text, connected = false, error = false) {
    if (isMobileDevice) $('mobileDriveConnect').classList.toggle('hidden', !!connected);
    const node = $('authState'); if (!node) return;
    node.textContent = text;
    node.classList.toggle('connected', !!connected);
    node.classList.toggle('error', !!error);
    updateConnectionIndicator('driveIndicator', connected, error, text);
    updateMyDataStatus();
  }
  async function updateSyncStatus() {
    const node = $('syncStatus'); if (!node) return;
    let pending = 0, conflicts = 0;
    try { const rows = await dbAll('outbox'); pending = rows.filter(x => x.status !== 'conflict').length; conflicts = rows.filter(x => x.status === 'conflict').length; } catch {}
    const parts = [];
    parts.push(state.firebaseUser ? '실시간 알림 연결됨' : (firebaseConfigured() ? 'Firebase 연결 전' : 'Firebase 설정 필요'));
    if (pending) parts.push(`Drive 저장 대기 ${pending}건`);
    if (conflicts) parts.push(`충돌 확인 ${conflicts}건`);
    node.textContent = parts.join(' · ');
    node.title = 'Firebase는 변경 알림과 공통 MyData 폴더 설정만 저장하며 게시글과 사진 원본은 Google Drive에 저장합니다.';
  }
  async function sha256Text(value) {
    const bytes = new TextEncoder().encode(String(value));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2, '0')).join('');
  }
  async function firebaseBoardRef(ticker) {
    if (!state.firestore || !state.firebaseUser) return null;
    const namespace = String(firebaseConfig().syncNamespace || 'MarketAtlas-MyData');
    const boardKey = await sha256Text(`${namespace}|${String(ticker || '').toUpperCase()}`);
    return state.firestore.collection('users').doc(state.firebaseUser.uid).collection('boards').doc(boardKey);
  }
  async function refreshCurrentFromDrive(ticker, expectedRevision = 0) {
    if (state.editorPost) {
      showSyncNotice('다른 기기에서 변경되었습니다. 현재 편집 중인 내용은 유지했습니다. 저장 전에 최신 내용을 다시 불러오십시오.');
      return;
    }
    const localMode = state.currentBoard?.source === 'local' && !!state.localHandle;
    if (localMode) {
      let synced = false;
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          const localBoard = await loadBoardDataFromLocal(ticker);
          if (Number(localBoard.boardDoc.revision || 0) >= Number(expectedRevision || 0)) { synced = true; break; }
        } catch (error) { console.warn('로컬 MyData 동기화 확인:', error); }
        await new Promise(resolve => setTimeout(resolve, 1250));
      }
      if (!synced) {
        showSyncNotice('다른 기기의 Drive 변경은 감지했지만 PC 로컬 MyData에는 아직 반영되지 않았습니다. 이 폴더가 Google Drive 동기화 폴더인지 확인하거나 Drive 연결을 사용하십시오.');
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 900));
    } else if (!state.token || !state.myDataId) {
      showSyncNotice('다른 기기에서 변경되었습니다. Google Drive를 다시 연결한 뒤 최신 내용을 불러오십시오.');
      return;
    }
    const route = parseRoute();
    if (String(route.ticker || '').toUpperCase() !== String(ticker || '').toUpperCase()) return;
    try {
      if (route.postId) await dbDelete('cache', cacheKeyPost(ticker, route.postId));
      await dbDelete('cache', cacheKeyBoard(ticker));
      if (route.postId) await openPost(ticker, route.postId, { fromCategory: route.fromCategory, keepCategory: true });
      else if (route.categoryId) await openCategory(ticker, route.categoryId);
      $('syncNotice').classList.add('hidden');
      setMessage('다른 기기의 변경 사항을 Google Drive에서 다시 불러왔습니다.');
    } catch (error) { showSyncNotice(`변경 감지 후 새로고침에 실패했습니다: ${error.message || error}`); }
  }
  function showSyncNotice(message) {
    const box = $('syncNotice'); if (!box) return;
    $('syncNoticeText').textContent = message; box.classList.remove('hidden');
  }
  async function watchFirebaseBoard(ticker) {
    if (state.syncUnsub) { state.syncUnsub(); state.syncUnsub = null; state.watchedBoardKey = ''; }
    if (!state.firestore || !state.firebaseUser) { updateSyncStatus(); return; }
    try {
      const ref = await firebaseBoardRef(ticker); if (!ref) return;
      state.watchedBoardKey = ref.path;
      state.syncUnsub = ref.onSnapshot(snapshot => {
        if (!snapshot.exists) return;
        const data = snapshot.data() || {};
        if (!data.changeId || data.originTab === state.tabId || data.changeId === state.lastRemoteChangeId) return;
        state.lastRemoteChangeId = data.changeId;
        const currentRevision = Number(state.currentBoard?.boardDoc?.revision || 0);
        if (Number(data.revision || 0) <= currentRevision) return;
        showSyncNotice(`다른 기기에서 ${data.ticker || ticker} 게시판이 변경되었습니다. 최신 내용을 불러오는 중입니다.`);
        refreshCurrentFromDrive(ticker, Number(data.revision || 0));
      }, error => { console.warn('Firebase 실시간 구독 오류:', error); setFirebaseStatus('Firebase 구독 오류', true); });
    } catch (error) { console.warn('Firebase 게시판 구독을 시작하지 못했습니다:', error); }
    updateSyncStatus();
  }
  async function publishFirebaseChange(ticker, revision, postId, operation = 'post-updated') {
    try {
      const ref = await firebaseBoardRef(ticker); if (!ref) return;
      const changeId = makeId() + makeId();
      await ref.set({ ticker: String(ticker || '').toUpperCase(), revision: Number(revision || 0), postId: String(postId || ''), operation, changeId, originTab: state.tabId, changedAt: firebase.firestore.FieldValue.serverTimestamp(), clientChangedAt: Date.now() }, { merge: true });
    } catch (error) { console.warn('Drive 저장 후 Firebase 변경 알림 전송 실패:', error); }
  }
  async function initializeFirebaseSync() {
    if (!firebaseConfigured() || !window.firebase?.initializeApp) {
      setFirebaseStatus('Firebase 미설정');
      if ($('firebaseSignInBtn')) { $('firebaseSignInBtn').disabled = true; $('firebaseSignInBtn').textContent = 'Firebase 설정 필요'; }
      state.resolveFirebaseInitial(); await updateSyncStatus(); return;
    }
    $('firebaseSignInBtn').disabled = false; $('firebaseSignInBtn').textContent = 'Firebase 동기화 연결';
    try {
      const config = firebaseConfig();
      state.firebaseApp = firebase.apps.length ? firebase.app() : firebase.initializeApp(config);
      state.firebaseAuth = firebase.auth(); state.firestore = firebase.firestore();
      try { await state.firestore.enablePersistence({ synchronizeTabs: true }); }
      catch (error) { if (!['failed-precondition', 'unimplemented'].includes(error.code)) console.warn('Firestore 오프라인 캐시 활성화:', error); }
      state.firebaseAuth.onAuthStateChanged(async user => {
        state.firebaseUser = user || null;
        state.resolveFirebaseInitial();
        state.sharedFolderId = ''; state.sharedStatus = ''; updateMyDataStatus();
        if (user?.email) localStorage.setItem(DRIVE_ACCOUNT_HINT_KEY, user.email);
        if (user) {
          setFirebaseStatus(`Firebase 연결됨 · ${user.email || 'Google 계정'}`);
          $('firebaseSignInBtn').classList.add('hidden'); $('firebaseSignOutBtn').classList.remove('hidden');
          if (state.currentBoard?.ticker) await watchFirebaseBoard(state.currentBoard.ticker);
        } else {
          if (state.syncUnsub) state.syncUnsub(); state.syncUnsub = null; state.watchedBoardKey = '';
          setFirebaseStatus('Firebase 연결 전'); $('firebaseSignInBtn').classList.remove('hidden'); $('firebaseSignOutBtn').classList.add('hidden');
        }
        await updateSyncStatus();
        if (user) void refreshSharedConnection();
      });
      try {
        const redirectResult = await state.firebaseAuth.getRedirectResult();
        if (redirectResult?.user) {
          state.firebaseUser = redirectResult.user;
          if (redirectResult.user.email) localStorage.setItem(DRIVE_ACCOUNT_HINT_KEY, redirectResult.user.email);
          setFirebaseStatus(`Firebase 연결됨 · ${redirectResult.user.email || 'Google 계정'}`);
          $('firebaseSignInBtn').classList.add('hidden');
          $('firebaseSignOutBtn').classList.remove('hidden');
        }
      } catch (error) {
        console.error('Firebase 리디렉션 로그인 결과 오류:', error);
        setFirebaseStatus(`Firebase 로그인 실패 · ${error.code || '오류'}`, true);
        showSyncNotice(`Firebase 로그인에 실패했습니다: ${error.code || ''} ${error.message || String(error)}. 다시 연결해 주십시오.`);
      }
    } catch (error) { state.resolveFirebaseInitial(); console.error('Firebase 초기화 실패:', error); setFirebaseStatus('Firebase 초기화 실패', true); }
  }
  async function signInFirebase() {
    if (!state.firebaseAuth) {
      setFirebaseStatus('Firebase 설정 오류', true);
      showSyncNotice('Firebase 설정값을 먼저 config.js에서 확인하십시오.');
      return;
    }
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    setFirebaseStatus('Google 로그인 창을 여는 중...');
    try {
      // GitHub Pages and Firebase authDomain are cross-site. On mobile Chrome,
      // redirect auth can return without a user when third-party storage is partitioned.
      // Popup auth avoids that redirect storage path.
      const result = await state.firebaseAuth.signInWithPopup(provider);
      if (!result?.user) throw new Error('Google 인증 결과에 사용자 정보가 없습니다.');
      state.firebaseUser = result.user;
      setFirebaseStatus(`Firebase 연결됨 · ${result.user.email || 'Google 계정'}`);
      $('firebaseSignInBtn').classList.add('hidden');
      $('firebaseSignOutBtn').classList.remove('hidden');
      if (state.currentBoard?.ticker) await watchFirebaseBoard(state.currentBoard.ticker);
      await updateSyncStatus();
      showSyncNotice('Firebase 계정 연결이 완료되었습니다.');
    } catch (error) {
      console.error('Atlas Board Firebase 로그인 오류:', error);
      const code = error?.code || 'unknown';
      if (!isMobile && ['auth/popup-blocked', 'auth/popup-closed-by-user'].includes(code)) {
        try {
          setFirebaseStatus('팝업 로그인 대신 Google 리디렉션 로그인으로 전환합니다...');
          await state.firebaseAuth.signInWithRedirect(provider);
          return;
        } catch (redirectError) {
          error = redirectError;
        }
      }
      const finalCode = error?.code || 'unknown';
      let hint = error?.message || String(error);
      if (finalCode === 'auth/popup-blocked') hint = 'Chrome에서 이 사이트의 팝업을 허용한 뒤 다시 시도하십시오.';
      if (finalCode === 'auth/popup-closed-by-user') hint = 'Google 로그인 창이 인증 완료 전에 닫혔습니다.';
      if (finalCode === 'auth/unauthorized-domain') hint = 'Firebase Authentication의 승인된 도메인에 barearth.github.io가 등록되어 있는지 확인하십시오.';
      if (finalCode === 'auth/api-key-not-valid') hint = 'Firebase 웹 앱의 API 키와 배포된 config.js가 일치하는지, 해당 키에서 Identity Toolkit API가 허용되어 있는지 확인해야 합니다.';
      setFirebaseStatus(`Firebase 로그인 실패 · ${finalCode}`, true);
      showSyncNotice(`Firebase 로그인 실패 (${finalCode}): ${hint}`);
    }
  }
  async function signOutFirebase() {
    try { await state.firebaseAuth?.signOut(); setMessage('Firebase 실시간 동기화 연결을 해제했습니다. Google Drive 원본은 그대로 유지됩니다.'); }
    catch (error) { setMessage(error.message || String(error), true); }
  }
  async function enqueueDrivePost(ticker, post, expectedRevision, kind = 'post-updated') {
    const payloadSize = JSON.stringify(post).length;
    if (payloadSize > 38 * 1024 * 1024) throw new Error('오프라인 임시 저장 용량이 너무 큽니다. 사진 수를 줄이거나 Wi-Fi 연결 후 저장하십시오.');
    const key = `outbox:${makeId()}${makeId()}`;
    await dbPut('outbox', { key, ticker, post, expectedRevision: Number(expectedRevision || 0), kind, status: 'pending', createdAt: Date.now() });
    await updateSyncStatus();
    return key;
  }
  async function flushDriveOutbox() {
    if (state.flushingOutbox || !navigator.onLine || !state.token || !state.driveWrite || !state.myDataId || !state.driveFolderReady) return;
    state.flushingOutbox = true;
    const changedTickers = new Set();
    try {
      const rows = (await dbAll('outbox')).filter(item => item.status !== 'conflict').sort((a,b) => a.createdAt - b.createdAt);
      for (const item of rows) {
        if (!navigator.onLine) break;
        try {
          const result = await savePostToDrive({ ticker: item.ticker }, item.post, item.expectedRevision, item.kind);
          await dbDelete('outbox', item.key); await dbClear('cache'); changedTickers.add(item.ticker);
          setMessage(`${item.ticker} 게시글의 오프라인 변경 사항을 Google Drive에 동기화했습니다. (revision ${result.revision})`);
        } catch (error) {
          const conflict = /revision|다른 기기|먼저 변경|충돌/.test(error.message || '');
          if (conflict) await dbPut('outbox', { ...item, status: 'conflict', lastError: error.message });
          else if (/401|403|인증|권한/.test(error.message || '')) { state.driveWrite = false; setWriteStatus(); }
          console.warn('오프라인 저장 대기열 전송 중단:', error);
          setMessage(conflict ? `오프라인 변경 사항 ${item.ticker}에 충돌이 발생했습니다. 원본을 덮어쓰지 않았습니다. 최신 게시글을 확인한 뒤 수동으로 다시 편집하십시오.` : `Drive 동기화 대기 중: ${error.message || error}`, true);
          break;
        }
      }
    } finally {
      state.flushingOutbox = false; await updateSyncStatus();
      const route = parseRoute();
      if (!state.editorPost && [...changedTickers].some(t => String(t).toUpperCase() === String(route.ticker || '').toUpperCase()) && state.token) await refreshCurrentFromDrive(route.ticker);
    }
  }
  async function exportConflictQueue() {
    const conflicts = (await dbAll('outbox')).filter(item => item.status === 'conflict');
    if (!conflicts.length) { setMessage('내보낼 충돌 항목이 없습니다.'); return; }
    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), items: conflicts }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `AtlasBoard_Conflict_Queue_${Date.now()}.json`; document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
    setMessage(`충돌 항목 ${conflicts.length}건을 JSON 파일로 내보냈습니다. 백업 파일을 확인한 뒤 필요하면 충돌 대기열을 정리하십시오.`);
  }
  function cacheFresh(entry) { return !!entry && Date.now() - Number(entry.cachedAt || 0) < CACHE_TTL_MS; }
  function activeCacheNamespace(source = state.source) {
    if (source === 'local' && state.localHandle) return state.cacheNamespace || 'local:legacy';
    if ((source === 'drive' || !state.localReadable) && state.myDataId) return 'drive:' + state.myDataId;
    return state.localHandle ? (state.cacheNamespace || 'local:legacy') : (state.myDataId ? 'drive:' + state.myDataId : 'default');
  }

  function cacheKeyPost(ticker, postId, source) { return `post:${activeCacheNamespace(source)}:${String(ticker).toUpperCase()}:${postId}`; }
  function cacheKeyBoard(ticker, source) { return `board:${activeCacheNamespace(source)}:${String(ticker).toUpperCase()}`; }
  async function saveLocalHandle(handle) {
    state.localHandle = handle; state.localReadable = true; state.source = 'local'; state.localWrite = false; $('changeLocalBtn').classList.remove('hidden');  setWriteStatus();
    state.cacheNamespace = 'local:' + (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
    await dbPut('settings', { key: LOCAL_HANDLE_KEY, handle, cacheNamespace: state.cacheNamespace });
    $('localFolderStatus').textContent = `로컬 MyData 연결됨 · ${handle.name}`; $('sourceLabel').textContent = `로컬 MyData · ${handle.name}`;
  }
  async function restoreLocalHandle() {
    try {
      const saved = await dbGet('settings', LOCAL_HANDLE_KEY);
      if (saved?.handle) { state.localHandle = saved.handle; state.cacheNamespace = saved.cacheNamespace || 'local:legacy'; }
      if (!state.localHandle) return 'missing';
      const permission = await state.localHandle.queryPermission({ mode: 'read' });
      state.localReadable = permission === 'granted';
      $('localFolderStatus').textContent = `저장된 로컬 폴더 · ${state.localHandle.name} · 권한 ${permission}`;
      return permission;
    } catch { state.localHandle = null; return 'missing'; }
  }
  async function requestLocalPermission() {
    if (!state.localHandle) return false;
    let permission = await state.localHandle.queryPermission({ mode: 'read' });
    if (permission !== 'granted') permission = await state.localHandle.requestPermission({ mode: 'read' });
    $('localFolderStatus').textContent = `로컬 MyData · ${state.localHandle.name} · 권한 ${permission}`;
    state.localReadable = permission === 'granted';
    return state.localReadable;
  }
  async function chooseLocalFolder() {
    if (isMobileDevice) return;
    if (!window.isSecureContext) { setMessage('로컬 폴더 연결은 HTTPS 보안 페이지에서만 사용할 수 있습니다. 현재 주소가 https://로 시작하는지 확인하십시오.', true); return; }
    if (typeof window.showDirectoryPicker !== 'function') { setMessage('현재 브라우저 환경에서 폴더 선택 기능을 사용할 수 없습니다. 최신 Chrome 또는 Edge의 일반 브라우저 창에서 다시 시도하거나 Google Drive를 사용하십시오.', true); return; }
    try {
      const handle = await window.showDirectoryPicker({ mode: 'read', id: 'atlas-reader-mydata' });
      if (handle.name !== 'MyData') { setMessage(`'MyData' 폴더를 선택하십시오. 현재 선택한 폴더 이름은 '${handle.name}'입니다.`, true); return; }
      await saveLocalHandle(handle);
      activateReader('로컬 MyData 폴더가 연결되었습니다.');
      await openCurrentRoute(true);
    } catch (error) {
      if (error.name !== 'AbortError') setMessage(error.message || '로컬 폴더를 연결하지 못했습니다.', true);
    }
  }
  async function localReadText(rootHandle, pathParts) {
    let directory = rootHandle;
    for (const part of pathParts.slice(0, -1)) directory = await directory.getDirectoryHandle(part);
    const fileHandle = await directory.getFileHandle(pathParts[pathParts.length - 1]);
    const file = await fileHandle.getFile();
    return { text: await file.text(), handle: directory, modified: file.lastModified, size: file.size };
  }
  async function localReadBlob(directoryHandle, fileName) {
    const fileHandle = await directoryHandle.getFileHandle(fileName);
    return await fileHandle.getFile();
  }
  async function localUniqueDirectory(parent, name) { return parent.getDirectoryHandle(name); }
  function activateReader(message) {
    $('setupPanel').classList.add('hidden'); $('readerPanel').classList.remove('hidden');
    if (message) setMessage(message);
  }
  function showConnectionOptions(message) {
    $('loading').classList.add('hidden'); $('errorPanel').textContent = message; $('errorPanel').classList.remove('hidden');
    $('setupPanel').classList.remove('hidden'); $('readerPanel').classList.remove('hidden');
    $('folderPanel').classList.remove('hidden'); $('clientConfig').classList.toggle('hidden', !!state.token);
    if (state.token && !state.driveFolderReady && state.folderDiagnostic) {
      $('errorPanel').textContent = state.folderDiagnostic;
      setMessage(state.folderDiagnostic, true);
    } else setMessage(message, true);
  }
  async function openCurrentRoute(forceRefresh = false) {
    const route = parseRoute();
    if (route.ticker && route.postId) await openPost(route.ticker, route.postId, { fromCategory: route.fromCategory, fromAggregate: route.fromAggregate === '1', forceRefresh });
    else if (route.view === 'all') await showAllPosts(false);
    else if (route.ticker && route.categoryId) await openCategory(route.ticker, route.categoryId, false, forceRefresh);
    else $('manualOpen').classList.remove('hidden');
  }

  function setMessage(message, error = false) {
    if (isMobileDevice && error && !$('allPostsView').classList.contains('hidden')) $('allPostsCount').textContent = message;
    $('setupMessage').textContent = message;
    $('setupMessage').classList.toggle('error', error);
  }
  function showLoading(message) {
    $('allPostsView')?.classList.add('hidden');
    $('loadingText').textContent = message || '게시글을 불러오는 중입니다.';
    $('loading').classList.remove('hidden');
    $('errorPanel').classList.add('hidden');
    $('postView').classList.add('hidden');
    $('categoryView').classList.add('hidden');
  }
  function showError(message) {
    $('allPostsView')?.classList.add('hidden');
    $('loading').classList.add('hidden');
    $('postView').classList.add('hidden');
    $('categoryView').classList.add('hidden');
    $('errorPanel').textContent = message;
    $('errorPanel').classList.remove('hidden');
  }
  function releaseObjectUrls() {
    for (const url of state.objectUrls) URL.revokeObjectURL(url);
    state.objectUrls = [];
  }
  function parseRoute() {
    const params = new URLSearchParams(location.search);
    return { ticker: params.get('ticker') || '', postId: params.get('post') || params.get('post_id') || '', categoryId: params.get('category') || '', fromCategory: params.get('fromCategory') || '', fromAggregate: params.get('fromAggregate') || '', view: params.get('view') || (isMobileDevice && !params.get('ticker') ? 'all' : '') };
  }
  function cleanQueryText(value) {
    return String(value || '').replace(/[\\']/g, '\\$&');
  }
  async function driveRequest(path, params = {}, media = false) {
    if (!state.token) throw new Error('Google Drive에 먼저 연결하십시오.');
    const url = new URL(DRIVE_API + path);
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) url.searchParams.set(key, value);
    const token = state.token;
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (token !== state.token) throw Error('Drive 연결이 변경되었습니다.');
    if (response.status === 401) { state.token = null; state.driveFolderReady = false; state.driveWrite = false; setWriteStatus(); setDriveStatus('인증 만료', false, true); $('signInBtn').classList.remove('hidden'); $('signOutBtn').classList.add('hidden'); throw new Error('Google 인증이 만료되었습니다. Google Drive에 다시 연결하십시오.'); }
    if (!response.ok) {
      let detail = ''; try { detail = (await response.json()).error?.message || ''; } catch {}
      throw new Error(`Google Drive 요청 실패 (${response.status})${detail ? ': ' + detail : ''}`);
    }
    return media ? response.blob() : response.json();
  }
  async function listFiles(q, fields = 'files(id,name,mimeType,parents,modifiedTime,size)') {
    const all = []; let pageToken = '';
    do {
      const result = await driveRequest('/files', {
        q, pageSize: '1000', pageToken: pageToken || undefined, orderBy: 'name',
        fields: `nextPageToken,${fields}`,
        includeItemsFromAllDrives: 'true', supportsAllDrives: 'true',
      });
      all.push(...(result.files || [])); pageToken = result.nextPageToken || '';
    } while (pageToken);
    return all;
  }
  async function childItems(parentId, name) {
    const safe = cleanQueryText(name);
    return listFiles(`'${parentId}' in parents and name='${safe}' and trashed=false`);
  }
  async function uniqueChild(parentId, name, expectedMime = null) {
    const items = (await childItems(parentId, name)).filter(item => !expectedMime || item.mimeType === expectedMime);
    if (!items.length) throw new Error(`Google Drive에서 '${name}' 항목을 찾지 못했습니다.`);
    if (items.length > 1) throw new Error(`'${name}' 항목이 같은 폴더에 ${items.length}개 있습니다. 중복 항목을 정리한 뒤 다시 시도하십시오.`);
    return items[0];
  }
  async function fileText(fileId) {
    const blob = await driveRequest(`/files/${encodeURIComponent(fileId)}`, { alt: 'media' }, true);
    return await blob.text();
  }
  async function fileBlob(fileId) {
    return driveRequest(`/files/${encodeURIComponent(fileId)}`, { alt: 'media' }, true);
  }
  async function findMyDataFolders() {
    const folders = await listFiles(`name='MyData' and mimeType='${FOLDER_MIME}' and trashed=false`);
    return folders;
  }
  function updateMyDataStatus() {
    const local = !!state.localReadable, drive = !!state.token && !!state.driveFolderReady;
    const label = drive ? '연결됨 · Google Drive MyData' : (state.token ? 'Drive 인증 완료 · MyData 선택 필요' : 'Drive 연결 전');
    $('myDataState').textContent = label;
    $('myDataState').classList.toggle('connected', drive);
    updateConnectionIndicator('myDataIndicator', drive, false, label);
    const localLabel = local ? '연결됨 · 로컬 MyData' : '로컬 MyData 미연결';
    $('localConnectionState').textContent = localLabel;
    $('localConnectionState').classList.toggle('connected', local);
    updateConnectionIndicator('localIndicator', local, false, localLabel);
    $('sharedFolderState').textContent = state.sharedStatus || '공통 폴더: Firebase와 Drive 연결 후 확인';
    $('shareMyDataBtn').disabled = !(drive && sharedFolderRef());
    $('drawerFindMyDataBtn').disabled = !state.token;
    if ($('connectFolderIdBtn')) $('connectFolderIdBtn').disabled = !state.token || state.selectingFolder;
  }
  function normalizedEmail(email) { return String(email || '').trim().toLowerCase(); }
  function validSharedId(id) { return typeof id === 'string' && /^[A-Za-z0-9_-]{8,200}$/.test(id); }
  async function identifyDriveAccount() {
    const token = state.token;
    if (!token) return '';
    if (state.driveIdentityToken === token) return state.driveEmail;
    const about = await driveRequest('/about', { fields: 'user(emailAddress)' });
    if (state.token !== token) return '';
    state.driveEmail = normalizedEmail(about.user?.emailAddress);
    state.driveIdentityToken = token;
    updateMyDataStatus();
    return state.driveEmail;
  }
  function sharedFolderRef() {
    if (!state.token || !state.firestore || !state.firebaseUser || !state.driveEmail || state.driveIdentityToken !== state.token || state.driveEmail !== normalizedEmail(state.firebaseUser.email)) return null;
    return state.firestore.collection('users').doc(state.firebaseUser.uid).collection('settings').doc('myData');
  }
  async function readSharedFolder() {
    const token = state.token, uid = state.firebaseUser?.uid;
    state.sharedFolderId = '';
    try {
      await identifyDriveAccount();
      if (state.token !== token || state.firebaseUser?.uid !== uid) return '';
      const ref = sharedFolderRef();
      if (!ref) {
        state.sharedStatus = state.firebaseUser ? '공통 폴더: Firebase와 Drive의 동일 계정 확인 필요' : '공통 폴더: Firebase 연결 필요';
        return '';
      }
      let timer;
      const snap = await Promise.race([ref.get({ source: 'server' }), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Firebase 응답 시간 초과')), 3500); })]).finally(() => clearTimeout(timer));
      if (state.token !== token || state.firebaseUser?.uid !== uid) return '';
      const id = snap.exists ? snap.data()?.folderId : '';
      state.sharedFolderId = validSharedId(id) ? id : '';
      state.sharedStatus = state.sharedFolderId ? '공통 폴더 설정 확인됨' : '공통 폴더 미지정 · 원본 MyData를 지정하십시오.';
      return state.sharedFolderId;
    } catch (error) {
      state.sharedStatus = '공통 폴더 확인 실패 · 기존 Drive 연결은 유지됩니다. (' + (error.code || '오류') + ')';
      return '';
    } finally { updateMyDataStatus(); }
  }
  async function validateDriveRoot(id) {
    if (!validSharedId(id)) return null;
    try {
      const meta = await driveRequest('/files/' + encodeURIComponent(id), { fields: 'id,name,mimeType,trashed', supportsAllDrives: 'true' });
      if (meta.name !== 'MyData' || meta.mimeType !== FOLDER_MIME || meta.trashed) return null;
      const roots = (await childItems(id, 'MyData_Boards')).filter(item => item.mimeType === FOLDER_MIME);
      return roots.length === 1 ? meta : null;
    } catch (error) { if (/\((403|404)\)/.test(error.message || '')) return null; throw error; }
  }
  async function publishSharedFolder(explicit = false) {
    const id = state.myDataId, token = state.token, uid = state.firebaseUser?.uid;
    if (!state.driveFolderReady || !validSharedId(id) || !token || !uid) return false;
    try {
      await identifyDriveAccount();
      const ref = sharedFolderRef();
      if (!ref || state.token !== token || state.firebaseUser?.uid !== uid || state.myDataId !== id) throw new Error('Firebase와 Google Drive를 동일한 계정으로 연결하십시오.');
      if (!await validateDriveRoot(id)) throw new Error('MyData 폴더를 확인할 수 없습니다.');
      if (state.token !== token || state.firebaseUser?.uid !== uid || state.myDataId !== id) return false;
      const snap = await ref.get({ source: 'server' });
      const previous = snap.exists ? snap.data()?.folderId : '';
      if (previous && previous !== id && (!explicit || !window.confirm('다른 공통 MyData가 지정되어 있습니다. 현재 연결된 폴더를 새 공통 폴더로 지정하시겠습니까? 기존 파일은 이동하거나 삭제하지 않습니다.'))) {
        state.sharedStatus = '공통 폴더와 현재 폴더가 다릅니다. 원본 확인 후 공통 폴더로 지정하십시오.';
        return false;
      }
      await state.firestore.runTransaction(async tx => {
        const current = await tx.get(ref);
        if (state.token !== token || state.firebaseUser?.uid !== uid || state.myDataId !== id || (current.exists ? current.data()?.folderId : '') !== previous) throw new Error('연결 또는 공통 폴더가 변경되었습니다. 다시 확인하십시오.');
        if (previous !== id) tx.set(ref, { folderId: id, updatedAt: firebase.firestore.FieldValue.serverTimestamp() });
      });
      state.sharedFolderId = id;
      state.sharedStatus = '공통 MyData 저장 완료 · 다른 기기에서 자동 확인';
      return true;
    } catch (error) {
      state.sharedStatus = '공통 폴더 저장 실패: ' + (error.code || error.message || '오류');
      return false;
    } finally { updateMyDataStatus(); }
  }

  function rememberDriveFolder(folder) {
    state.myDataId = folder.id;
    state.driveFolderReady = true;
    localStorage.setItem('atlasReader.myDataFolderId', folder.id);
    $('selectedFolder').textContent = '연결된 MyData: ' + folder.name + ' · ID ' + folder.id;
    $('folderChoices').replaceChildren();
    $('changeFolderBtn').classList.remove('hidden');
    if (!state.localReadable) {
      state.source = 'drive';
      $('sourceLabel').textContent = 'Google Drive · ' + folder.name;
    }
    setWriteStatus();
  }

  async function localMyDataAvailable() {
    if (isMobileDevice) return false;
    try {
      state.localReadable = !!state.localHandle && await state.localHandle.queryPermission({ mode: 'read' }) === 'granted';
    } catch { state.localReadable = false; }
    if (!state.localReadable) state.localWrite = false;
    return state.localReadable;
  }

  async function inspectDriveRoot(id) {
    if (!validSharedId(id)) throw new Error('MyData 폴더 ID 형식이 올바르지 않습니다.');
    const meta = await driveRequest('/files/' + encodeURIComponent(id), { fields: 'id,name,mimeType,trashed,parents', supportsAllDrives: 'true' });
    if (meta.trashed) throw new Error('휴지통에 있는 폴더입니다.');
    if (meta.mimeType !== FOLDER_MIME) throw new Error('실제 폴더가 아닙니다. 바로가기 대신 원본 MyData 폴더를 여십시오.');
    if (meta.name !== 'MyData') throw new Error('선택한 폴더 이름은 ' + meta.name + '입니다. MyData 폴더 자체를 선택하십시오.');
    const roots = (await childItems(id, 'MyData_Boards')).filter(item => item.mimeType === FOLDER_MIME);
    if (!roots.length) throw new Error('MyData 안에서 MyData_Boards 폴더를 찾지 못했습니다. 원본 경로와 동기화 상태를 확인하십시오.');
    if (roots.length > 1) throw new Error('MyData_Boards 폴더가 ' + roots.length + '개 있습니다. 중복 폴더를 확인하십시오. 자동으로 선택하지 않습니다.');
    return meta;
  }
  function parseMyDataFolderInput(value) {
    const raw = String(value || '').trim();
    if (validSharedId(raw)) return raw;
    const match = /^https:\/\/drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?)?folders\/([A-Za-z0-9_-]+)(?:[/?#]|$)/i.exec(raw);
    const open = /^https:\/\/drive\.google\.com\/open\?[^#]*?\bid=([A-Za-z0-9_-]+)(?:[&#]|$)/i.exec(raw);
    const id = match?.[1] || open?.[1];
    if (!validSharedId(id)) throw new Error('Google Drive 원본 MyData 폴더 주소 또는 폴더 ID를 입력하십시오.');
    return id;
  }
  function setFolderDiagnostic(message, error = false) {
    state.folderDiagnostic = message;
    const node = $('folderDiagnostic');
    if (node) { node.textContent = message; node.classList.toggle('error', error); }
    setMessage(message, error);
  }
  async function validDriveMyDataFolders() {
    const folders = await findMyDataFolders();
    const valid = [], rejected = [];
    const token = state.token;
    for (const folder of folders) {
      if (state.token !== token) throw new Error('Drive 인증이 변경되었습니다. 다시 검색하십시오.');
      try {
        const roots = (await childItems(folder.id, 'MyData_Boards')).filter(item => item.mimeType === FOLDER_MIME);
        if (roots.length === 1) valid.push(folder);
        else rejected.push({folder, reason: roots.length === 0 ? 'MyData_Boards 없음' : 'MyData_Boards ' + roots.length + '개 중복'});
      } catch (error) {
        if (state.token !== token) throw error;
        rejected.push({folder, reason: error.message || String(error)});
      }
    }
    state.folderScan = {total: folders.length, rejected};
    return valid;
  }

  async function ensureDriveMyData(showChoices = true) {
    if (!state.token) return false;
    if (state.driveFolderReady && state.myDataId) return true;
    if (state.driveDiscovery) return state.driveDiscovery;
    const token = state.token, savedId = state.myDataId;
    const work = (async () => {
      if (savedId) {
        let meta = null;
        try { meta = await validateDriveRoot(savedId); } catch (error) { if (state.token !== token) throw error; setFolderDiagnostic('저장된 MyData 확인 실패: ' + (error.message || error), true); }
        if (state.token !== token || state.myDataId !== savedId) return false;
        if (meta) {
          rememberDriveFolder(meta);
          // A validated saved folder does not need to wait for Firebase discovery.
          void refreshSharedConnection().catch(error => console.warn('공통 폴더 확인 실패',error));
          return true;
        }
      }
      await Promise.race([state.firebaseInitial, new Promise(resolve => setTimeout(resolve, 2500))]);
      const sharedId = await readSharedFolder();
      if (state.token !== token || state.myDataId !== savedId) return false;
      let pending = true;
      try { pending = (await dbAll('outbox')).length > 0; } catch {}
      if (state.token !== token || state.myDataId !== savedId) return false;
      if (sharedId && !savedId && !pending) {
        let meta = null;
        try { meta = await validateDriveRoot(sharedId); } catch (error) { if (state.token !== token) throw error; setFolderDiagnostic('공통 MyData 확인 실패: ' + (error.message || error), true); }
        if (state.token !== token || state.myDataId !== savedId) return false;
        if (meta && state.sharedFolderId === sharedId && sharedFolderRef()) {
          rememberDriveFolder(meta);
          state.sharedStatus = '공통 MyData 자동 연결됨';
          updateMyDataStatus();
          return true;
        }
        state.sharedStatus = '공통 폴더 접근 불가 · 직접 확인 필요';
      }
      let folders;
      try { folders = await validDriveMyDataFolders(); }
      catch (error) {
        if (state.token !== token) throw error;
        if (showChoices) {
          $('setupPanel').classList.remove('hidden'); $('folderPanel').classList.remove('hidden');
          setFolderDiagnostic('MyData 검색 실패: ' + (error.message || error) + ' · 원본 폴더 주소를 직접 입력하십시오.', true);
        }
        return false;
      }
      if (state.token !== token || state.myDataId !== savedId) return false;
      if (!savedId && !sharedId && !pending && folders.length === 1 && !state.folderScan?.rejected?.length && !state.selectingFolder) {
        rememberDriveFolder(folders[0]);
        return true;
      }
      if (showChoices) {
        $('setupPanel').classList.remove('hidden');
        $('folderPanel').classList.remove('hidden');
        $('clientConfig').classList.add('hidden');
        await showMyDataChoices(folders);
        if (folders.length && (savedId || pending || sharedId)) setFolderDiagnostic(state.folderDiagnostic + ' 기존 폴더 또는 저장 대기 데이터 보호를 위해 원본을 직접 확인하십시오.', true);
      }
      updateMyDataStatus();
      return false;
    })();
    state.driveDiscovery = work;
    try { return await work; }
    finally { if (state.driveDiscovery === work) state.driveDiscovery = null; }
  }

  async function refreshSharedConnection() {
    if (!state.token) { updateMyDataStatus(); return; }
    try {
      if (state.driveDiscovery) await state.driveDiscovery;
      if (!state.token) return;
      if (state.driveFolderReady) {
        const id = await readSharedFolder();
        if (id && id !== state.myDataId) state.sharedStatus = '이 기기의 기존 폴더와 공통 폴더가 다릅니다. 원본 확인 후 직접 변경하십시오.';
        else if (id) state.sharedStatus = '공통 MyData 연결됨';
        updateMyDataStatus();
        return;
      }
      const ready = await ensureDriveMyData(!state.localReadable);
      if (ready && !state.localReadable && !$('editorDialog').open) {
        activateReader('공통 MyData 연결됨');
        await openCurrentRoute(true);
      }
    } catch (error) { console.warn('공통 MyData 확인:', error); }
  }

  async function selectMyDataFolder(folder) {
    if (state.selectingFolder) return false;
    state.selectingFolder = true;
    const button = $('connectFolderIdBtn');
    if (button) button.disabled = true;
    try {
      if (state.driveDiscovery) await state.driveDiscovery;
      if (!state.token) throw new Error('먼저 Google Drive에 연결하십시오.');
      if ($('editorDialog').open || state.flushingOutbox) throw new Error('편집 또는 저장 중에는 폴더를 변경할 수 없습니다.');
      const token = state.token, oldId = state.myDataId;
      const meta = await inspectDriveRoot(folder.id);
      if (state.token !== token || state.myDataId !== oldId) throw new Error('연결 상태가 변경되었습니다. 다시 시도하십시오.');
      if (oldId !== meta.id && (await dbAll('outbox')).length) throw new Error('저장 대기 데이터가 있습니다. 다른 MyData로 전환하기 전에 기존 대기 데이터를 확인하십시오.');
      if (oldId && oldId !== meta.id && !window.confirm('기존에 연결된 MyData와 다른 폴더입니다. 원본 폴더가 맞습니까? 기존 파일은 변경하지 않습니다.')) return false;
      if (state.token !== token || state.myDataId !== oldId || $('editorDialog').open || state.flushingOutbox) throw new Error('연결 또는 편집 상태가 변경되었습니다. 다시 시도하십시오.');
      rememberDriveFolder(meta);
      setFolderDiagnostic('MyData 폴더 연결 완료 · MyData_Boards 확인됨');
      if (state.firebaseUser) void publishSharedFolder(false);
      $('errorPanel').classList.add('hidden');
      activateReader('MyData 폴더가 연결되었습니다.');
      await openCurrentRoute(true);
      return true;
    } catch (error) { setFolderDiagnostic(error.message || String(error), true); return false; }
    finally { state.selectingFolder = false; if (button) button.disabled = !state.token; }
  }
  async function connectFolderByInput() {
    try {
      const id = parseMyDataFolderInput($('myDataFolderInput').value);
      setFolderDiagnostic('입력한 MyData 폴더를 확인하고 있습니다.');
      await selectMyDataFolder({id});
    } catch (error) { setFolderDiagnostic(error.message || String(error), true); }
  }
  async function showMyDataChoices(candidates) {
    $('folderChoices').replaceChildren(); setFolderDiagnostic('Google Drive에서 MyData 폴더를 찾고 있습니다.');
    try {
      const folders = Array.isArray(candidates) ? candidates : await validDriveMyDataFolders();
      const scan = state.folderScan;
      for (const folder of folders) {
        const button = document.createElement('button'); button.className = 'folder-choice'; button.type = 'button';
        const left = document.createElement('span');
        let parentLabel = '내 드라이브 또는 공유 드라이브';
        if (folder.parents?.[0]) {
          try { const parent = await driveRequest('/files/' + encodeURIComponent(folder.parents[0]), { fields: 'id,name', supportsAllDrives: 'true' }); parentLabel = parent.name || parentLabel; } catch {}
        }
        left.textContent = folder.name + ' · 상위 폴더: ' + parentLabel + (folder.id === state.sharedFolderId ? ' · 공통 지정 폴더' : '');
        const right = document.createElement('small'); right.textContent = 'ID ' + folder.id.slice(0, 12) + '…';
        button.append(left, right); button.onclick = () => selectMyDataFolder(folder); $('folderChoices').append(button);
      }
      const account = state.driveEmail ? ' · Drive 계정: ' + state.driveEmail : '';
      const rejected = scan?.rejected || [];
      const summary = 'MyData 검색 ' + (scan?.total ?? folders.length) + '개 · 연결 가능 ' + folders.length + '개' + account;
      const reasons = rejected.slice(0, 8).map(x => x.folder.name + ' (' + x.folder.id.slice(0, 10) + '…): ' + x.reason).join(' / ');
      setFolderDiagnostic(summary + (reasons ? ' · 제외 사유: ' + reasons : '') + (folders.length ? ' · 원본 폴더를 선택하십시오.' : ' · 아래에 Google Drive 원본 MyData 폴더 주소를 직접 입력하십시오.'), !folders.length);
    } catch (error) { setFolderDiagnostic('MyData 검색 실패: ' + (error.message || error) + ' · 폴더 주소 직접 연결을 시도할 수 있습니다.', true); }
  }
  function configureTokenClient({ silent = false, includeWrite = localStorage.getItem(DRIVE_WRITE_PREF_KEY) === 'true' } = {}) {
    if (!window.google?.accounts?.oauth2) throw new Error('Google 인증 라이브러리를 불러오지 못했습니다. 인터넷 연결 또는 브라우저 설정을 확인하십시오.');
    if (!state.clientId) throw new Error('Google OAuth 웹 클라이언트 ID를 먼저 입력하십시오.');
    state.tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: state.clientId,
      scope: includeWrite ? DRIVE_WRITE_SCOPE : DRIVE_SCOPE,
      login_hint: state.firebaseUser?.email || localStorage.getItem(DRIVE_ACCOUNT_HINT_KEY) || undefined,
      callback: async (response) => {
        if (response.error) {
          if (silent && includeWrite) {
            configureTokenClient({ silent: true, includeWrite: false });
            state.tokenClient.requestAccessToken({ prompt: '' });
            return;
          }
          if (silent) {
            setDriveStatus('다시 연결 필요', false, true);
            $('signInBtn').classList.remove('hidden'); $('signOutBtn').classList.add('hidden');
            state.driveWrite = false; setWriteStatus();
            return;
          }
          setMessage(`Google 인증 실패: ${response.error}`, true); return;
        }
        state.token = response.access_token;
        $('mobileDriveConnect').classList.add('hidden');
        state.tokenExpiry = Date.now() + Number(response.expires_in || 3600) * 1000;
        state.driveWrite = !!includeWrite;
        if (includeWrite) localStorage.setItem(DRIVE_WRITE_PREF_KEY, 'true');
        setDriveStatus('연결됨', true); setWriteStatus();
        $('signInBtn').classList.add('hidden'); $('signOutBtn').classList.remove('hidden'); $('changeFolderBtn').classList.remove('hidden');
        $('folderPanel').classList.remove('hidden'); $('clientConfig').classList.add('hidden');
        $('readerPanel').classList.remove('hidden');
        setMessage(state.driveWrite ? 'Google Drive 및 편집 권한 연결을 복구했습니다.' : 'Google Drive 연결을 복구했습니다.');
        state.driveFolderReady = false; state.driveIdentityToken = null; state.driveEmail = ''; state.sharedFolderId = ''; state.sharedStatus = ''; state.folderDiagnostic = ''; state.folderScan = null; updateMyDataStatus();
        try {
          const localAvailable = await localMyDataAvailable();
          if (!localAvailable) {
            state.source = 'drive';
            setWriteStatus();
            setMessage('Google Drive에서 MyData 폴더를 자동으로 확인하고 있습니다.');
            if (!await ensureDriveMyData()) return;
          } else {
            try { await ensureDriveMyData(false); } catch (error) { console.warn('Drive 대체 폴더 확인:', error); }
          }
          if ($('editorDialog').open) return;
          activateReader(localAvailable ? '로컬 MyData 우선 사용 · 필요 시 Google Drive 자동 전환' : 'Google Drive MyData 연결됨');
          await openCurrentRoute(true);
        } catch (error) {
          if (!state.localReadable) {
            $('setupPanel').classList.remove('hidden');
            $('folderPanel').classList.remove('hidden');
          }
          setFolderDiagnostic('MyData 자동 연결 실패: ' + (error.message || String(error)) + ' · 폴더 주소를 직접 입력해 연결할 수 있습니다.', true);
        }
      }
    });
  }
  async function signIn() {
    try {
      if (!state.clientId) { $('setupPanel').classList.remove('hidden'); $('clientConfig').classList.remove('hidden'); setMessage('Google Drive 연결을 위해 OAuth 웹 클라이언트 ID를 입력하십시오.', true); return; }
      if (!window.google?.accounts?.oauth2) { $('setupPanel').classList.remove('hidden'); setMessage('Google 인증 라이브러리 로딩을 기다리는 중입니다. 잠시 후 다시 누르십시오.'); return; }
      configureTokenClient();
      state.tokenClient.requestAccessToken({ prompt: '' });
    } catch (error) { setMessage(error.message, true); }
  }
  function signOut() {
    ++viewGeneration;
    if (state.token && window.google?.accounts?.oauth2?.revoke) google.accounts.oauth2.revoke(state.token, () => {});
    state.token = null; state.tokenClient = null; state.driveFolderReady = false; state.driveWrite = false; state.driveEmail = ''; state.driveIdentityToken = null; state.sharedFolderId = ''; state.sharedStatus = ''; localStorage.removeItem(DRIVE_WRITE_PREF_KEY); if (state.localHandle) state.source = 'local'; else state.source = ''; releaseObjectUrls(); setWriteStatus();
    setDriveStatus('연결 전'); $('signInBtn').classList.remove('hidden'); $('signOutBtn').classList.add('hidden'); $('changeFolderBtn').classList.add('hidden');
    $('clientConfig').classList.remove('hidden'); $('folderPanel').classList.add('hidden');
    if (isMobileDevice) $('mobileDriveConnect').classList.remove('hidden');
    $('setupPanel').classList.remove('hidden'); $('categoryView').classList.add('hidden'); setMessage('Google Drive 연결이 해제되었습니다. 로컬 MyData 연결과 캐시는 유지됩니다.');
  }
  function categoryPath(stateData, catId) {
    const cats = new Map((stateData.categories || []).map(item => [item.id, item]));
    const names = []; let node = cats.get(catId); let guard = 0;
    while (node && guard++ < 30) { names.unshift(node.name || ''); node = node.parent ? cats.get(node.parent) : null; }
    return names.filter(Boolean).join(' / ') || '미분류';
  }
  function safePostPath(path) {
    if (typeof path !== 'string' || !path.startsWith('category/') || !path.endsWith('/post.json')) throw new Error('게시글 저장 경로가 올바르지 않습니다.');
    const parts = path.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\\'))) throw new Error('게시글 경로에 허용되지 않는 값이 있습니다.');
    return parts;
  }

  async function loadBoardDataFromDrive(ticker) {
    const normalizedTicker = String(ticker || '').toUpperCase();
    if (normalizedTicker !== 'MYBOARD' && !/^[A-Z0-9][A-Z0-9.-]{0,14}$/.test(normalizedTicker)) throw new Error('티커 형식이 올바르지 않습니다.');
    const boardRoot = await uniqueChild(state.myDataId, 'MyData_Boards', FOLDER_MIME);
    const boardFolderName = normalizedTicker === 'MYBOARD' || ticker === '__MYBOARD__' ? 'MyBoard' : normalizedTicker;
    const boardFolder = await uniqueChild(boardRoot.id, boardFolderName, FOLDER_MIME);
    const boardFile = await uniqueChild(boardFolder.id, 'board.json');
    const boardDoc = JSON.parse(await fileText(boardFile.id));
    return { boardDoc, boardFolderName, boardFolderId: boardFolder.id, source: 'drive' };
  }
  async function loadBoardDataFromLocal(ticker) {
    if (!state.localHandle || await state.localHandle.queryPermission({ mode: 'read' }) !== 'granted') throw new Error('로컬 MyData 폴더 권한이 없습니다.');
    const normalizedTicker = String(ticker || '').toUpperCase();
    if (normalizedTicker !== 'MYBOARD' && !/^[A-Z0-9][A-Z0-9.-]{0,14}$/.test(normalizedTicker)) throw new Error('티커 형식이 올바르지 않습니다.');
    const boardFolderName = normalizedTicker === 'MYBOARD' || ticker === '__MYBOARD__' ? 'MyBoard' : normalizedTicker;
    const boards = await localUniqueDirectory(state.localHandle, 'MyData_Boards');
    const boardFolder = await localUniqueDirectory(boards, boardFolderName);
    const file = await localReadText(boardFolder, ['board.json']);
    return { boardDoc: JSON.parse(file.text), boardFolderName, boardFolderHandle: boardFolder, source: 'local' };
  }
  async function loadBoardData(ticker) {
    let localError = null;
    if (state.localHandle) {
      try { return await loadBoardDataFromLocal(ticker); }
      catch (error) { localError = error; }
    }
    if (state.token) { if (await ensureDriveMyData()) return await loadBoardDataFromDrive(ticker); throw new Error('Google Drive MyData 폴더를 확인하거나 선택하십시오.'); }
    if (localError) throw new Error(`로컬 MyData에서 찾지 못했습니다: ${localError.message} Google Drive 연결을 이용할 수 있습니다.`);
    throw new Error(isMobileDevice ? 'Google Drive MyData 연결이 필요합니다.' : '사용 가능한 MyData 연결이 없습니다. 로컬 폴더를 선택하거나 Google Drive에 연결하십시오.');
  }
  async function loadPostDataFromDrive(ticker, postId) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(postId || ''))) throw new Error('게시글 ID 형식이 올바르지 않습니다.');
    const { boardDoc, boardFolderName, boardFolderId } = await loadBoardDataFromDrive(ticker);
    const entry = (boardDoc.post_index || []).find(item => item.id === postId);
    if (!entry) {
      const legacyPost = (boardDoc.state?.posts || []).find(item => item.id === postId);
      if (legacyPost) return { post: legacyPost, boardDoc, boardFolderName, postFolderId: null, legacy: true, source: 'drive' };
      throw new Error('게시글을 찾을 수 없습니다. 게시글 ID 또는 티커를 확인하십시오.');
    }
    const parts = safePostPath(entry.path); let folderId = boardFolderId;
    for (const part of parts.slice(0, -1)) folderId = (await uniqueChild(folderId, part, FOLDER_MIME)).id;
    const postFile = await uniqueChild(folderId, parts.at(-1));
    const post = JSON.parse(await fileText(postFile.id));
    if (post.id !== postId) throw new Error('게시글 ID가 파일 내용과 일치하지 않습니다.');
    return { post, boardDoc, boardFolderName, postFolderId: folderId, legacy: false, source: 'drive' };
  }
  async function loadPostDataFromLocal(ticker, postId) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(postId || ''))) throw new Error('게시글 ID 형식이 올바르지 않습니다.');
    const board = await loadBoardDataFromLocal(ticker);
    const entry = (board.boardDoc.post_index || []).find(item => item.id === postId);
    if (!entry) {
      const legacyPost = (board.boardDoc.state?.posts || []).find(item => item.id === postId);
      if (legacyPost) return { post: legacyPost, boardDoc: board.boardDoc, boardFolderName: board.boardFolderName, postFolderHandle: null, legacy: true, source: 'local' };
      throw new Error('로컬 MyData에서 게시글을 찾지 못했습니다.');
    }
    const parts = safePostPath(entry.path); let directory = board.boardFolderHandle;
    for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part);
    const fileHandle = await directory.getFileHandle(parts.at(-1));
    const file = await fileHandle.getFile(); const post = JSON.parse(await file.text());
    if (post.id !== postId) throw new Error('게시글 ID가 파일 내용과 일치하지 않습니다.');
    return { post, boardDoc: board.boardDoc, boardFolderName: board.boardFolderName, postFolderHandle: directory, legacy: false, source: 'local' };
  }
  async function loadPostData(ticker, postId) {
    let localError = null;
    if (state.localHandle) {
      try { return await loadPostDataFromLocal(ticker, postId); }
      catch (error) { localError = error; }
    }
    if (state.token) { if (await ensureDriveMyData()) return await loadPostDataFromDrive(ticker, postId); throw new Error('Google Drive MyData 폴더를 확인하거나 선택하십시오.'); }
    if (localError) throw new Error(`로컬 MyData에서 게시글을 찾지 못했습니다: ${localError.message} Google Drive 연결을 이용할 수 있습니다.`);
    throw new Error(isMobileDevice ? 'Google Drive MyData 연결이 필요합니다.' : '사용 가능한 MyData 연결이 없습니다. 로컬 폴더를 선택하거나 Google Drive에 연결하십시오.');
  }
  async function loadImageBlobs(post, loaded) {
    const images = [];
    for (const item of (post.images || [])) {
      if (typeof item === 'string' && item.startsWith('data:image/')) { images.push(item); continue; }
      if (typeof item !== 'string') { images.push(null); continue; }
      let imageName = item, imageDirectory = loaded.postFolderHandle || null, imageParentId = loaded.postFolderId || null;
      if (item.startsWith('images/')) {
        imageName = item.slice('images/'.length);
        if (loaded.source === 'local') { try { imageDirectory = await imageDirectory.getDirectoryHandle('images'); } catch { images.push(null); continue; } }
        else { try { imageParentId = (await uniqueChild(imageParentId, 'images', FOLDER_MIME)).id; } catch { images.push(null); continue; } }
      }
      if (!/^(?:image_)?[a-f0-9]{64}\.(?:png|jpg|gif|webp|bmp|tiff|avif)$/i.test(imageName)) { images.push(null); continue; }
      try {
        if (loaded.source === 'local') images.push(await localReadBlob(imageDirectory, imageName));
        else { const file = await uniqueChild(imageParentId, imageName); images.push(await fileBlob(file.id)); }
      } catch { images.push(null); }
    }
    return images;
  }
  function imageBlobsToUrls(images) {
    return (images || []).map(item => {
      if (typeof item === 'string' && item.startsWith('data:image/')) return item;
      if (item instanceof Blob) { const url = URL.createObjectURL(item); state.objectUrls.push(url); return url; }
      return '';
    });
  }
  function sanitizeRich(html) {
    const template = document.createElement('template'); template.innerHTML = String(html || '');
    const allowed = new Set(['P','BR','B','STRONG','I','EM','U','S','DIV','SPAN','BLOCKQUOTE','HR','UL','OL','LI','A','H1','H2','H3','FONT','IMG','DETAILS','SUMMARY']);
    for (const element of [...template.content.querySelectorAll('*')]) {
      if (!allowed.has(element.tagName)) { element.replaceWith(document.createTextNode(element.textContent || '')); continue; }
      for (const attr of [...element.attributes]) {
        const name = attr.name.toLowerCase(), value = attr.value;
        if (element.tagName === 'A' && name === 'href' && /^https?:\/\//i.test(value)) { element.target = '_blank'; element.rel = 'noopener noreferrer'; continue; }
        if (element.tagName === 'IMG' && name === 'data-image-ref' && /^\d{1,5}$/.test(value)) continue;
        if (name === 'style') {
          const safe = value.split(';').filter(rule => {
            const i = rule.indexOf(':'); if (i < 1) return false;
            const prop = rule.slice(0, i).trim().toLowerCase(), val = rule.slice(i + 1).trim();
            return ['color','background-color','font-size','font-family','font-weight','font-style','text-decoration','text-align'].includes(prop) && /^[\p{L}\p{N}_\s#(),.%\-]+$/u.test(val);
          });
          if (safe.length) { element.setAttribute('style', safe.join(';')); continue; }
        }
        if (element.tagName === 'DETAILS' && name === 'open') continue;
        element.removeAttribute(attr.name);
      }
      if (element.tagName === 'IMG' && !element.hasAttribute('data-image-ref')) element.remove();
      if (element.tagName === 'A' && !element.hasAttribute('href')) element.removeAttribute('target');
    }
    return template.innerHTML;
  }
  function hydrateRichImages(host, urls) {
    for (const image of host.querySelectorAll('img[data-image-ref]')) {
      const index = Number(image.dataset.imageRef);
      if (urls[index]) { image.src = urls[index]; image.loading = 'lazy'; image.removeAttribute('data-image-ref'); }
      else image.remove();
    }
  }
  function dateLabel(value) {
    if (!value) return '';
    const date = new Date(typeof value === 'number' ? value : Number(value) || value);
    return Number.isNaN(date.getTime()) ? String(value) : new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  }
  function appendText(container, text) { const node = document.createElement('div'); node.textContent = String(text || ''); container.append(node); }
  function renderPost(post, boardDoc, boardFolderName, imageUrls) {
    $('postView').classList.remove('hidden'); $('categoryView').classList.add('hidden'); $('allPostsView')?.classList.add('hidden'); $('loading').classList.add('hidden'); $('errorPanel').classList.add('hidden'); $('manualOpen').classList.add('hidden');
    $('backToCategoryBtn').classList.toggle('hidden', !state.categoryContext && !state.aggregateView);
    $('backToCategoryBtn').textContent = state.aggregateView ? '← 전체 게시글로 돌아가기' : '← 카테고리로 돌아가기';
    document.title = `${post.title || '게시글'} · Atlas Board`;
    $('postMeta').replaceChildren();
    const ticker = document.createElement('span'); ticker.className = 'pill'; ticker.textContent = boardFolderName; $('postMeta').append(ticker);
    const cat = document.createElement('span'); cat.className = 'post-category'; cat.textContent = categoryPath(boardDoc.state || {}, post.cat); $('postMeta').append(cat);
    const timeActions = document.createElement('span'); timeActions.className = 'post-meta-time-actions';
    const created = document.createElement('span'); created.className = 'post-created'; created.textContent = dateLabel(post.created); timeActions.append(created);
    const edit = document.createElement('button'); edit.type = 'button'; edit.className = 'ghost post-edit-button'; edit.textContent = '수정'; edit.setAttribute('aria-label', '게시글 수정'); edit.onclick = () => { if (state.currentPost) openEditor(state.currentPost.postId, state.currentPost.ticker, boardDoc, boardFolderName, state.source); }; timeActions.append(edit); $('postMeta').append(timeActions);
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'ghost post-edit-button post-delete';
    remove.textContent = '삭제'; remove.setAttribute('aria-label', '게시글 삭제');
    const source = state.currentBoard?.source;
    const namespace = activeCacheNamespace(source);
    remove.onclick = () => deleteBoardPost(remove, post, boardDoc, boardFolderName, source, namespace);
    timeActions.append(remove);
    $('postTitle').textContent = post.title || '제목 없음';
    syncDrawerForBoard(state.currentPost?.ticker || '', boardDoc, post.cat || 'root');
    const actions = $('postActions'); actions.replaceChildren();
    const create = document.createElement('button'); create.type = 'button'; create.className = 'primary compact-action post-new-button'; create.textContent = 'New'; create.onclick = () => { if (state.currentPost) state.categoryContext = { ticker: state.currentPost.ticker, categoryId: post.cat }; openEditor(null, state.currentPost?.ticker || '', boardDoc, boardFolderName, state.source); }; actions.append(create);
    const body = $('postBody'); body.replaceChildren();
    let inlineRefs = new Set();
    if (post.rich) {
      body.innerHTML = sanitizeRich(post.text || '');
      inlineRefs = new Set([...body.querySelectorAll('img[data-image-ref]')].map(img => Number(img.dataset.imageRef)));
      hydrateRichImages(body, imageUrls);
    } else { const text = document.createElement('div'); text.textContent = post.text || ''; text.style.whiteSpace = 'pre-wrap'; body.append(text); }
    const images = $('postImages'); images.replaceChildren();
    // Rich-body inline photos are already rendered in the body; show only the remaining photos in the gallery.
    (imageUrls || []).forEach((src, index) => { if (!src || inlineRefs.has(index)) return; const img = document.createElement('img'); img.src = src; img.loading = 'lazy'; img.alt = `첨부 이미지 ${index + 1}`; images.append(img); });
    images.classList.toggle('hidden', !images.childElementCount);
    const attachments = $('postAttachments'); attachments.replaceChildren();
    for (const file of post.attachments || []) {
      if (!file?.data || !file?.name) continue;
      try {
        const raw = atob(file.data); const bytes = new Uint8Array(raw.length); for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' })); state.objectUrls.push(url);
        const link = document.createElement('a'); link.className = 'attachment'; link.href = url; link.download = file.name; link.textContent = `📎 ${file.name} · ${Number(file.size || bytes.length).toLocaleString()} bytes`; attachments.append(link);
      } catch {}
    }
    attachments.classList.toggle('hidden', !attachments.childElementCount);
    const comments = $('commentsList'); comments.replaceChildren();
    const commentList = post.comments || []; $('commentCount').textContent = String(commentList.length);
    for (const comment of commentList) {
      const row = document.createElement('div'); row.className = 'comment';
      const text = document.createElement('div'); text.textContent = comment.text || ''; row.append(text);
      const date = document.createElement('small'); date.textContent = dateLabel(comment.created || comment.updated); row.append(date); comments.append(row);
    }
    $('commentsSection').classList.remove('hidden');
    $('commentInput').value = '';
    $('addCommentBtn').onclick = async () => { const btn = $('addCommentBtn'); btn.disabled = true; try { await addComment(); } finally { btn.disabled = false; } };
  }
  function setReaderRoute(params, replace = false) {
    const query = new URLSearchParams(params);
    const url = `${location.pathname}?${query.toString()}`;
    if (replace) history.replaceState(null, '', url); else history.pushState(null, '', url);
  }
  function categoryDescendants(stateData, categoryId) {
    const result = new Set([categoryId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const item of stateData.categories || []) {
        if (item.parent && result.has(item.parent) && !result.has(item.id)) { result.add(item.id); changed = true; }
      }
    }
    return result;
  }
  function orderedCategoryPosts(posts, stateData) {
    const ranks = new Map((stateData.postOrder || []).map((id, index) => [id, index]));
    return posts.slice().sort((a, b) => {
      const x = ranks.get(a.id), y = ranks.get(b.id);
      if (x !== undefined && y !== undefined) return x - y;
      if (x !== undefined) return 1;
      if (y !== undefined) return -1;
      return (b.created || 0) - (a.created || 0);
    });
  }
  function postPreview(post) {
    const holder = document.createElement('div');
    holder.innerHTML = post.rich ? String(post.text || '') : '';
    const plain = post.rich ? holder.textContent : String(post.text || '');
    return plain.replace(/\s+/g, ' ').trim().slice(0, 240);
  }

  let viewGeneration = 0;
  async function parallelMap(items, limit, task) {
    const results = new Array(items.length);
    let cursor = 0;
    await Promise.all(Array.from({length:Math.min(limit,items.length)},async () => {
      while (cursor < items.length) {
        const i = cursor++;
        results[i] = await task(items[i]);
      }
    }));
    return results;
  }

  async function loadIndexedPosts(loaded, valid = () => true) {
    const entries = loaded.boardDoc.post_index;
    if (!Array.isArray(entries)) return loaded.boardDoc.state?.posts || [];
    // Only share folder lookups during this read. Writes always resolve paths afresh.
    const paths = new Map();
    const results = await parallelMap(entries, 2, async entry => {
      try {
        if (!valid()) throw Error('목록 조회 중단');
        const parts = safePostPath(entry.path);
        let post;
        if (loaded.source === 'local') {
          let directory = loaded.boardFolderHandle;
          for (const part of parts.slice(0,-1)) directory = await directory.getDirectoryHandle(part);
          const file = await directory.getFileHandle(parts.at(-1));
          post = JSON.parse(await (await file.getFile()).text());
        } else {
          let folder = loaded.boardFolderId;
          for (const part of parts.slice(0,-1)) {
            if (!valid()) throw Error('목록 조회 중단');
            const key = folder + '/' + part;
            if (!paths.has(key)) paths.set(key,uniqueChild(folder,part,FOLDER_MIME));
            folder = (await paths.get(key)).id;
          }
          const file = await uniqueChild(folder,parts.at(-1));
          post = JSON.parse(await fileText(file.id));
        }
        if (post?.id !== entry.id) throw Error('게시글 ID 불일치');
        return post;
      } catch (error) {
        if (!valid()) throw error;
        loaded.incomplete = true;
        console.warn('게시글 읽기 실패',entry.id,error);
        return null;
      }
    });
    return results.filter(Boolean);
  }

  async function cachedBoards(namespace) {
    const prefix = 'board:' + namespace + ':';
    try {
      const db = await openReaderDB();
      const items = await new Promise((resolve,reject) => {
        const req = db.transaction('cache','readonly').objectStore('cache').getAll(IDBKeyRange.bound(prefix,prefix+'\uffff'));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return new Map(items.filter(v => v.boardDoc && Array.isArray(v.posts) &&
        (!Array.isArray(v.boardDoc.post_index) || v.posts.length === v.boardDoc.post_index.length))
        .map(v => [normalizedTicker(v.key.slice(prefix.length)), v]));
    } catch { return new Map(); }
  }

  async function boardCatalog(local, rootId) {
    const catalog = new Map();
    if (local) {
      const root = await state.localHandle.getDirectoryHandle('MyData_Boards');
      for await (const [name,handle] of root.entries()) if (handle.kind === 'directory') catalog.set(normalizedTicker(name),{});
      return catalog;
    }
    const root = await uniqueChild(rootId,'MyData_Boards',FOLDER_MIME);
    const folders = await listFiles(`'${root.id}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`, 'files(id,name)');
    for (let i=0;i<folders.length;i+=20) {
      const group = folders.slice(i,i+20);
      const parents = group.map(f => `'${f.id}' in parents`).join(' or ');
      const files = await listFiles(`(${parents}) and name='board.json' and trashed=false`,'files(id,parents,version,modifiedTime)');
      for (const f of group) {
        const name = normalizedTicker(f.name);
        if (catalog.has(name)) throw Error(name+' 게시판 폴더가 중복되었습니다.');
        const matches = files.filter(file => file.parents?.includes(f.id));
        if (matches.length > 1) throw Error(name+' 게시판 색인이 중복되었습니다.');
        catalog.set(name,{folder:f.id,file:matches[0]});
      }
    }
    return catalog;
  }

  function aggregatePostTime(post) {
    for (const value of [post?.created, post?.updated, post?.date]) {
      if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
      const parsed = Date.parse(value || '');
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  }
  function renderAggregateBoardList() {
    const host = $('allPostsBoards'); if (!host) return;
    const offset = host.scrollLeft;
    host.replaceChildren();
    const selected = new Set(state.aggregateSelected);
    for (const ticker of state.aggregateBoards) {
      const count = state.aggregateRows.filter(row => row.ticker === ticker).length;
      const label = document.createElement('label'); label.className = 'all-posts-board-choice';
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = selected.has(ticker); checkbox.value = ticker;
      checkbox.onchange = () => { state.aggregateSelected = [...host.querySelectorAll('input:checked')].map(input => input.value); renderAggregatePosts(); };
      const name = document.createElement('span'); name.textContent = ticker;
      const amount = document.createElement('small'); amount.textContent = `${count}개`;
      label.append(checkbox, name, amount); host.append(label);
    }
    host.scrollLeft = offset;
  }
  function renderAggregatePosts(statusOnly = false) {
    if (!$('allPostsView')) return;
    const selected = new Set(state.aggregateSelected);
    const query = $('allPostsSearch').value.trim().toLocaleLowerCase('ko-KR');
    const start = $('allPostsStart').value ? new Date(`${$('allPostsStart').value}T00:00:00`).getTime() : -Infinity;
    const end = $('allPostsEnd').value ? new Date(`${$('allPostsEnd').value}T23:59:59.999`).getTime() : Infinity;
    const rows = state.aggregateRows.filter(row => {
      if (!selected.has(row.ticker)) return false;
      const time = aggregatePostTime(row.post);
      if (time && (time < start || time > end)) return false;
      if ((start !== -Infinity || end !== Infinity) && !time) return false;
      const text = `${row.ticker} ${row.post.title || ''} ${postPreview(row.post)}`.toLocaleLowerCase('ko-KR');
      return !query || text.includes(query);
    }).sort((a,b) => aggregatePostTime(b.post)-aggregatePostTime(a.post));
    $('allPostsCount').textContent = `${rows.length}개 게시글 · ${selected.size}개 게시판 선택${state.aggregateLoading ? ' · 불러오는 중…' : ''}${state.aggregatePartial ? ' · 저장된 목록' : ''}${state.aggregateFailed?.length ? ' · 갱신 실패 '+state.aggregateFailed.join(', ') : ''}`;
    if (statusOnly === true) return;
    const host = $('allPostsList'); host.replaceChildren();
    if (!rows.length) {
      const empty = document.createElement('div'); empty.className = 'empty-state';
      empty.textContent = state.aggregateLoading ? '게시판 게시글을 불러오고 있습니다.' : (state.aggregateRows.length ? '조건에 맞는 게시글이 없습니다.' : isMobileDevice ? (state.driveFolderReady ? 'Drive MyData에 표시할 게시글이 없습니다.' : 'Google Drive 연결을 확인해 주세요.') : '연결된 MyData에서 게시글을 찾지 못했습니다. Google Drive 또는 로컬 MyData 연결을 확인하십시오.');
      host.append(empty);
    }
    for (const row of rows) {
      const button = document.createElement('button'); button.type='button'; button.className='aggregate-post-row';
      const title=document.createElement('strong'); title.textContent=row.post.title || '제목 없음';
      const meta=document.createElement('span'); meta.className='category-post-meta'; meta.textContent=`${row.ticker} · ${categoryPath(row.boardDoc.state || {}, row.post.cat)} · ${dateLabel(row.post.created)}`;
      const preview=document.createElement('span'); preview.className='category-post-preview'; preview.textContent=postPreview(row.post);
      button.append(title,meta,preview);
      button.onclick=()=>{state.categoryContext=null;state.aggregateView=true;setReaderRoute({ticker:row.ticker,post:row.post.id,fromAggregate:'1'});openPost(row.ticker,row.post.id,{fromAggregate:true});};
      host.append(button);
    }
    renderAggregateBoardList();
  }
  function boardVersions(items) {
    return JSON.stringify([...items].map(([name,v])=>[name,v.driveStamp,v.boardDoc.commit_id,v.boardDoc.revision,v.posts.length]).sort());
  }
  function applyBoards(items, partial, failed = []) {
    state.lastBoardVersions = boardVersions(items);
    const before = new Set(state.aggregateBoards);
    const selected = new Set(state.aggregateSelected);
    const names = [...items.keys()].sort((a,b)=>a.localeCompare(b,'en'));
    state.aggregateBoards = names;
    state.aggregateSelected = names.filter(name => !before.has(name) || selected.has(name));
    state.aggregateRows = names.flatMap(ticker => {
      const item = items.get(ticker);
      return item.posts.map(post => ({ticker,post,boardDoc:item.boardDoc,boardFolderName:item.boardFolderName}));
    });
    state.aggregatePartial = partial;
    state.aggregateFailed = failed;
    state.aggregateLoading = false;
    renderAggregatePosts();
  }

  async function showAllPosts(updateRoute = true) {
    const generation = ++viewGeneration;
    const local = !!state.localReadable && !isMobileDevice;
    const connected = local || !!(state.token && state.driveFolderReady);
    const source = local ? 'local' : 'drive';
    const namespace = activeCacheNamespace(source);
    const rootId = state.myDataId;
    const valid = () => generation === viewGeneration && namespace === activeCacheNamespace(source);
    if (isMobileDevice) {
      $('mobileBoardTitle').textContent = '전체 게시글';
      $('mobileDriveConnect').classList.toggle('hidden', !!state.token);
    }
    if (connected) activateReader();
    else $('readerPanel').classList.remove('hidden');
    state.aggregateView = true; state.categoryContext = null;
    for (const id of ['loading','errorPanel','manualOpen','categoryView','postView']) $(id).classList.add('hidden');
    $('allPostsView').classList.remove('hidden');
    setDrawerOpen(false);
    if (updateRoute) setReaderRoute({view:'all'},true);
    document.title = '전체 게시글 · Atlas Board';
    if (state.aggregateNamespace !== namespace) {
      state.lastBoardVersions = null;
      state.aggregateNamespace = namespace;
      state.aggregateBoards = []; state.aggregateRows = []; state.aggregateSelected = [];
      $('allPostsList').replaceChildren(); $('allPostsBoards').replaceChildren();
    }
    const count = $('allPostsCount');
    if (!state.aggregateBoards.length) count.textContent = connected ? '게시판을 불러오는 중입니다.' : 'Google Drive 연결을 확인하고 있습니다.';
    const cached = await cachedBoards(namespace);
    if (!valid()) return;
    if (!state.aggregateBoards.length && cached.size) applyBoards(cached,true);
    if (!connected) {
      if (!state.aggregateBoards.length) count.textContent = 'Google Drive에 연결하면 전체 게시글이 표시됩니다.';
      return;
    }
    try {
      const catalog = await boardCatalog(local,rootId);
      if (!valid()) return;
      const next = new Map(), failed = [];
      await parallelMap([...catalog], 4, async ([ticker,meta]) => {
        if (!valid()) return;
        const prior = cached.get(ticker);
        try {
          const stamp = meta.file?.version && meta.file.id + ':' + meta.file.version;
          if (stamp && prior?.driveStamp === stamp) { next.set(ticker,prior); return; }
          const loaded = local ? await loadBoardDataFromLocal(ticker) :
            meta.file ? {source,boardFolderName:ticker,boardFolderId:meta.folder,boardDoc:JSON.parse(await fileText(meta.file.id))} :
            await loadBoardDataFromDrive(ticker);
          if (!valid()) return;
          const doc = loaded.boardDoc;
          const unchanged = prior && doc.commit_id && doc.commit_id === prior.boardDoc.commit_id &&
            doc.revision === prior.boardDoc.revision && JSON.stringify(doc.post_index) === JSON.stringify(prior.boardDoc.post_index);
          const posts = unchanged ? prior.posts : await loadIndexedPosts(loaded,valid);
          if (!valid()) return;
          const item = {boardDoc:doc,boardFolderName:loaded.boardFolderName,source,posts,driveStamp:stamp};
          if (loaded.incomplete) {
            failed.push(ticker);
            next.set(ticker,prior || item);
            return;
          }
          next.set(ticker,item);
          await cachePut(cacheKeyBoard(ticker,source),item);
        } catch (error) {
          failed.push(ticker);
          if (prior) next.set(ticker,prior);
          console.warn('게시판 갱신 실패',ticker,error);
        }
      });
      if (!valid()) return;
      if (!catalog.size && cached.size) throw Error('Drive 게시판 폴더를 확인해 주세요.');
      const same = !failed.length && next.size === state.aggregateBoards.length &&
        next.size > 0 && state.aggregateBoards.every(name => next.has(name) && next.get(name) === cached.get(name)) &&
        state.lastBoardVersions === boardVersions(next);
      if (same) {
        state.aggregatePartial = false; state.aggregateFailed = [];
        renderAggregatePosts(true);
      } else applyBoards(next,false,failed);
    } catch (error) {
      if (valid()) count.textContent = (state.aggregateBoards.length ? '기존 목록 유지 · ' : '') + '갱신 실패 · ' + error.message;
    }
  }

  function normalizedTicker(ticker) {
    return String(ticker || '').toUpperCase() === 'MYBOARD' ? 'MyBoard' : String(ticker || '').toUpperCase();
  }
  function setDrawerOpen(open) {
    const drawer = $('mobileDrawer'), shade = $('drawerShade');
    if (!drawer || !shade) return;
    drawer.classList.toggle('is-open', !!open);
    shade.classList.toggle('hidden', !open);
    drawer.setAttribute('aria-hidden', String(!open));
    $('mobileMenuToggle')?.setAttribute('aria-expanded', String(!!open));
    document.body.classList.toggle('drawer-open', !!open);
  }
  function renderRecentBoards() {
    const host = $('recentBoards'); if (!host) return;
    let items = [];
    try { items = JSON.parse(localStorage.getItem('atlasReader.recentBoards') || '[]'); } catch {}
    host.replaceChildren();
    for (const ticker of items) {
      const item = document.createElement('button'); item.type = 'button'; item.className = 'recent-board-button';
      item.textContent = normalizedTicker(ticker);
      item.onclick = () => openBoardFromDrawer(ticker);
      host.append(item);
    }
  }
  function rememberBoard(ticker) {
    const board = normalizedTicker(ticker);
    if (!board) return;
    let items = [];
    try { items = JSON.parse(localStorage.getItem('atlasReader.recentBoards') || '[]'); } catch {}
    items = [board, ...items.filter(item => String(item).toUpperCase() !== board.toUpperCase())].slice(0, 8);
    localStorage.setItem('atlasReader.recentBoards', JSON.stringify(items));
    renderRecentBoards();
  }
  function renderDrawerCategories(ticker, boardDoc, selectedCategory = 'root') {
    const host = $('drawerCategories'); if (!host) return;
    host.replaceChildren();
    const categories = boardDoc?.state?.categories || [];
    const addItem = (id, label) => {
      const item = document.createElement('button'); item.type = 'button'; item.className = 'drawer-category-button';
      item.classList.toggle('selected', String(selectedCategory) === String(id));
      item.textContent = label;
      item.onclick = () => {
        state.categoryContext = { ticker, categoryId: id };
        $('postSearch').value = '';
        setDrawerOpen(false);
        setReaderRoute({ ticker, category: id }, true);
        openCategory(ticker, id);
      };
      host.append(item);
    };
    addItem('root', '전체 게시글');
    for (const category of categories) addItem(category.id, categoryPath(boardDoc.state || {}, category.id));
  }
  function syncDrawerForBoard(ticker, boardDoc, categoryId = 'root', postTitle = '') {
    const board = normalizedTicker(ticker);
    if (!board) return;
    rememberBoard(board);
    renderDrawerCategories(board, boardDoc, categoryId);
    const title = postTitle ? `${board} · ${postTitle}` : `${board} · ${categoryId === 'root' ? '전체 게시글' : categoryPath(boardDoc?.state || {}, categoryId)}`;
    $('mobileBoardTitle').textContent = title;
    $('drawerCurrentBoard')?.replaceChildren(document.createTextNode(board));
  }
  function openBoardFromDrawer(ticker) {
    const board = normalizedTicker(ticker);
    $('tickerBoardInput').value = board === 'MyBoard' ? '' : board;
    setDrawerOpen(false);
    $('postSearch').value = '';
    state.categoryContext = { ticker: board, categoryId: 'root' };
    setReaderRoute({ ticker: board, category: 'root' }, true);
    openCategory(board, 'root');
  }

  function renderCategory(ticker, categoryId, boardDoc, boardFolderName, sourceLabel = '브라우저 캐시') {
    state.aggregateView = false;
    $('allPostsView')?.classList.add('hidden');
    const data = boardDoc.state || {};
    const categories = data.categories || [];
    const category = categoryId === 'root' ? null : categories.find(item => item.id === categoryId);
    if (categoryId !== 'root' && !category) throw new Error('해당 카테고리를 찾을 수 없습니다. 카테고리가 삭제되었거나 이동되었을 수 있습니다.');
    const ids = categoryId === 'root' ? null : categoryDescendants(data, categoryId);
    const allPosts = orderedCategoryPosts((data.posts || []).filter(post => !ids || ids.has(post.cat)), data).sort((a,b) => state.categorySortMode === 'oldest' ? aggregatePostTime(a) - aggregatePostTime(b) : aggregatePostTime(b) - aggregatePostTime(a));
    const query = ($('postSearch')?.value || '').trim().toLocaleLowerCase('ko-KR');
    const posts = query ? allPosts.filter(post => `${post.title || ''} ${postPreview(post)} ${categoryPath(data, post.cat)}`.toLocaleLowerCase('ko-KR').includes(query)) : allPosts;
    $('categoryTitle').textContent = category ? categoryPath(data, category.id) : '전체 게시글';
    $('categorySubtitle').textContent = `${boardFolderName} · ${posts.length.toLocaleString('ko-KR')}${query ? ` / ${allPosts.length.toLocaleString('ko-KR')}` : ''}개 게시글`;
    $('categoryView').classList.toggle('title-only', state.categoryTitleOnly);
    const viewModeButton = $('postViewModeBtn');
    if (viewModeButton) { viewModeButton.setAttribute('aria-pressed', String(state.categoryTitleOnly)); viewModeButton.setAttribute('aria-label', state.categoryTitleOnly ? '미리보기 목록으로 전환' : '제목만 보기'); viewModeButton.title = state.categoryTitleOnly ? '미리보기 목록' : '제목만 보기'; }
    const sortButton = $('postSortBtn');
    if (sortButton) { sortButton.textContent = state.categorySortMode === 'newest' ? '↓' : '↑'; sortButton.setAttribute('aria-label', state.categorySortMode === 'newest' ? '최신순 정렬' : '오래된 순 정렬'); sortButton.title = state.categorySortMode === 'newest' ? '최신순' : '오래된 순'; }
    syncDrawerForBoard(ticker, boardDoc, categoryId);
    const newButton = $('newPostBtn'); if (newButton) newButton.onclick = () => openEditor(null, ticker, boardDoc, boardFolderName, state.currentBoard?.source || state.source);
    const host = $('categoryPosts'); host.replaceChildren();
    if (!posts.length) { const empty = document.createElement('div'); empty.className = 'empty-state'; empty.textContent = query ? '검색 결과가 없습니다.' : '이 카테고리에 게시글이 없습니다.'; host.append(empty); }
    for (const post of posts) {
      const card = document.createElement('article'); card.className = 'category-post-card';
      const open = document.createElement('button'); open.type = 'button'; open.className = 'category-post-open';
      const title = document.createElement('strong'); title.textContent = post.title || '제목 없음';
      const meta = document.createElement('span'); meta.className = 'category-post-meta'; meta.textContent = `${categoryPath(data, post.cat)} · ${dateLabel(post.created)}`;
      const preview = document.createElement('span'); preview.className = 'category-post-preview'; preview.textContent = postPreview(post);
      open.append(title, meta, preview); open.onclick = () => { state.categoryContext = { ticker, categoryId }; setReaderRoute({ ticker, post: post.id, fromCategory: categoryId }); openPost(ticker, post.id, { fromCategory: categoryId }); };
      card.append(open); host.append(card);
    }
    $('categoryView').classList.remove('hidden'); $('postView').classList.add('hidden'); $('loading').classList.add('hidden'); $('errorPanel').classList.add('hidden'); $('manualOpen').classList.add('hidden');
    document.title = `${boardFolderName} · ${category ? category.name : '전체 게시글'} · Atlas Board`;
    $('sourceLabel').textContent = `${sourceLabel} · ${boardFolderName} · Atlas Board`;
  }
  async function openCategory(ticker, categoryId, updateHistory = false, forceRefresh = false) {
    const generation = ++viewGeneration;
    const key = cacheKeyBoard(ticker); const cached = await cacheGet(key);
    if (generation !== viewGeneration) return;
    if (cached?.boardDoc && Array.isArray(cached.posts)) {
      state.categoryContext = { ticker, categoryId };
      const displayDoc = { ...cached.boardDoc, state: { ...(cached.boardDoc.state || {}), posts: cached.posts } };
      state.currentBoard = { ticker, boardDoc: cached.boardDoc, boardFolderName: cached.boardFolderName, source: cached.source || 'cache' };
      watchFirebaseBoard(ticker);
      renderCategory(ticker, categoryId, displayDoc, cached.boardFolderName, '브라우저 캐시');
      activateReader();
      if (!forceRefresh && cacheFresh(cached)) { state.source = cached.source || 'cache'; setWriteStatus(); return; }
    } else showLoading('카테고리 게시글 목록을 불러오는 중입니다.');
    try {
      const loaded = await loadBoardData(ticker);
      if (generation !== viewGeneration) return;
      const posts = await loadIndexedPosts(loaded);
      if (generation !== viewGeneration) return;
      if (!loaded.incomplete) await cachePut(cacheKeyBoard(ticker, loaded.source), { boardDoc: loaded.boardDoc, boardFolderName: loaded.boardFolderName, source: loaded.source, posts });
      if (generation !== viewGeneration) return;
      state.currentBoard = { ...loaded, ticker };
      watchFirebaseBoard(ticker);
      state.categoryContext = { ticker, categoryId }; state.source = loaded.source; setWriteStatus();
      if (updateHistory) setReaderRoute({ ticker, category: categoryId });
      const displayDoc = { ...loaded.boardDoc, state: { ...(loaded.boardDoc.state || {}), posts } };
      renderCategory(ticker, categoryId, displayDoc, loaded.boardFolderName, loaded.source === 'local' ? '로컬 MyData' : 'Google Drive');
      activateReader();
    } catch (error) {
      if (generation !== viewGeneration) return;
      if (cached?.boardDoc) { $('sourceLabel').textContent = '브라우저 캐시 · 원본 확인 실패'; return; }
      showConnectionOptions(state.token ? 'Google Drive 인증은 완료되었습니다. ' + (error.message || String(error)) : `${error.message || String(error)}\nGoogle Drive에 연결하십시오.`);
    }
  }
  async function openPost(ticker, postId, options = {}) {
    const generation = ++viewGeneration;
    state.aggregateView = !!options.fromAggregate;
    if (options.fromCategory) state.categoryContext = { ticker, categoryId: options.fromCategory };
    else if (!options.keepCategory) state.categoryContext = null;
    const key = cacheKeyPost(ticker, postId); const cached = await cacheGet(key);
    if (generation !== viewGeneration) return;
    if (cached?.post && cached?.boardDoc) {
      releaseObjectUrls();
      state.currentPost = { ticker, postId };
      state.currentBoard = { ticker, boardDoc: cached.boardDoc, boardFolderName: cached.boardFolderName, source: cached.source || 'cache' };
      watchFirebaseBoard(ticker);
      state.source = cached.source || 'cache'; setWriteStatus();
      renderPost(cached.post, cached.boardDoc, cached.boardFolderName, imageBlobsToUrls(cached.images || []));
      $('sourceLabel').textContent = '브라우저 캐시 · 저장된 게시글';
      activateReader();
      if (!options.forceRefresh && cacheFresh(cached)) { state.source = cached.source || 'cache'; setWriteStatus(); return; }
    } else { releaseObjectUrls(); showLoading(`${ticker} 게시글을 불러오는 중입니다.`); }
    try {
      const loaded = await loadPostData(ticker, postId);
      if (generation !== viewGeneration) return;
      state.currentBoard = { ...loaded, ticker };
      watchFirebaseBoard(ticker);
      state.currentPost = { ticker, postId };
      const images = await loadImageBlobs(loaded.post, loaded);
      if (generation !== viewGeneration) return;
      await cachePut(cacheKeyPost(ticker, postId, loaded.source), { post: loaded.post, boardDoc: loaded.boardDoc, boardFolderName: loaded.boardFolderName, images, source: loaded.source });
      if (generation !== viewGeneration) return;
      releaseObjectUrls();
      renderPost(loaded.post, loaded.boardDoc, loaded.boardFolderName, imageBlobsToUrls(images));
      $('sourceLabel').textContent = `${loaded.source === 'local' ? '로컬 MyData' : 'Google Drive'} · ${loaded.boardFolderName} · Atlas Board`;
      state.source = loaded.source; setWriteStatus(); activateReader();
    } catch (error) {
      if (generation !== viewGeneration) return;
      if (cached?.post) { $('sourceLabel').textContent = '브라우저 캐시 · 원본 확인 실패'; return; }
      showConnectionOptions(state.token ? 'Google Drive 인증은 완료되었습니다. ' + (error.message || String(error)) : `${error.message || String(error)}\nGoogle Drive에 연결하십시오.`);
    }
  }
  function makeId() { return (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Math.random().toString(36).slice(2) + Date.now().toString(36)).slice(0, 14); }
  function setWriteStatus() {
    const allowButton = $('enableWriteBtn');
    const revokeButton = $('disableWriteBtn');
    const status = $('writeState');
    const useLocal = !!state.localReadable && state.source !== 'drive';
    const hasTarget = useLocal || !!(state.token && state.driveFolderReady);
    const allowed = hasTarget && (useLocal ? state.localWrite : state.driveWrite);
    status.textContent = allowed ? `앱 허용됨 · ${useLocal ? '로컬 MyData' : 'Google Drive'}` : (hasTarget ? (localStorage.getItem(DRIVE_WRITE_PREF_KEY) === 'true' ? '다시 허용 필요' : '허용 안 됨') : '연결 후 허용');
    status.classList.toggle('connected', !!allowed);
    status.classList.remove('error');
    updateConnectionIndicator('editIndicator', !!allowed, false, allowed ? '편집 허용됨' : '편집 허용 안 됨');
    allowButton.classList.toggle('hidden', !!allowed);
    allowButton.disabled = !hasTarget;
    revokeButton.textContent = '허용 해제';
    revokeButton.classList.toggle('hidden', !allowed);
    updateMyDataStatus();
  }
  function disableWriteAccess() {
    const useLocal = !!state.localReadable && state.source !== 'drive';
    if (useLocal) state.localWrite = false;
    else { state.driveWrite = false; localStorage.removeItem(DRIVE_WRITE_PREF_KEY); }
    setWriteStatus();
    setMessage('이 앱에서 편집을 중지했습니다. 저장 대기 중인 데이터는 유지됩니다.');
  }
  async function enableWriteAccess() {
    if (state.localReadable && state.source !== 'drive') {
      try {
        let permission = await state.localHandle.queryPermission({ mode: 'readwrite' });
        if (permission !== 'granted') permission = await state.localHandle.requestPermission({ mode: 'readwrite' });
        if (permission !== 'granted') throw new Error('로컬 MyData 쓰기 권한이 허용되지 않았습니다.');
        state.localWrite = true; setWriteStatus(); setMessage('로컬 MyData 편집 권한이 허용되었습니다. 저장 시 기존 파일의 백업을 먼저 만듭니다.');
      } catch (error) { setMessage(error.message || String(error), true); }
      return;
    }
    if (!state.clientId || !window.google?.accounts?.oauth2) { setMessage('먼저 Google Drive에 연결하고 OAuth 클라이언트 ID를 설정하십시오.', true); return; }
    try {
      const client = google.accounts.oauth2.initTokenClient({
        client_id: state.clientId, scope: DRIVE_WRITE_SCOPE, login_hint: state.driveEmail || undefined,
        callback: async response => {
          if (response.error) { setMessage(`Google 편집 권한 승인 실패: ${response.error}`, true); return; }
          const oldEmail = state.driveEmail, oldToken = state.token;
          if (!oldEmail || state.driveIdentityToken !== oldToken) { setMessage('먼저 Google Drive 계정을 다시 연결하십시오.', true); return; }
          // Verify the new token before accepting write access to the current root.
          try {
            const check = await fetch(DRIVE_API + '/about?fields=user(emailAddress)', { headers: { Authorization: 'Bearer ' + response.access_token }, cache: 'no-store' });
            if (!check.ok || normalizedEmail((await check.json()).user?.emailAddress) !== oldEmail || state.token !== oldToken) throw new Error('기존 Drive 계정과 동일한 계정을 선택하십시오.');
          } catch (error) { setMessage(error.message || String(error), true); return; }
          state.token = response.access_token;
        $('mobileDriveConnect').classList.add('hidden'); state.tokenExpiry = Date.now() + Number(response.expires_in || 3600) * 1000;
          state.driveIdentityToken = state.token;
          state.driveWrite = true; localStorage.setItem(DRIVE_WRITE_PREF_KEY, 'true'); setWriteStatus();
          setMessage('Google Drive 편집 권한이 승인되었습니다. 기존 MyData 게시글 저장을 사용할 수 있습니다.');
          flushDriveOutbox();
        }
      });
      client.requestAccessToken({ prompt: 'consent' });
    } catch (error) { setMessage(error.message || String(error), true); }
  }
  function dataUrlToBlob(dataUrl) {
    const match = /^data:(image\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!match) throw new Error('이미지 데이터 형식이 올바르지 않습니다.');
    const raw = atob(match[2]); const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new Blob([bytes], { type: match[1] });
  }
  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error); reader.readAsDataURL(blob); });
  }
  async function sha256Hex(blob) {
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2, '0')).join('');
  }
  function imageExtension(blob) {
    const type = String(blob.type || '').toLowerCase();
    return ({ 'image/jpeg':'jpg', 'image/png':'png', 'image/gif':'gif', 'image/webp':'webp', 'image/bmp':'bmp', 'image/tiff':'tiff', 'image/avif':'avif' })[type] || 'png';
  }
  function folderSafeTitle(title, id) {
    let base = String(title || '제목 없음').normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().replace(/[ .]+$/g, '').slice(0, 9) || '제목없음';
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(base)) base = '_' + base.slice(0, 8);
    return `Text_${base}~${String(id).slice(0, 5)}`;
  }
  function categoryPathFor(boardDoc, categoryId) {
    const entry = (boardDoc.category_index || []).find(item => item.id === categoryId);
    if (!entry || !entry.path || !entry.path.startsWith('category/')) throw new Error('선택한 카테고리의 실제 저장 경로를 찾을 수 없습니다. Atlas에서 카테고리를 확인하십시오.');
    return entry.path;
  }
  function editorSetGallery(items) {
    state.editorGallery = items || []; const host = $('editorGallery'); host.replaceChildren();
    state.editorGallery.forEach((data, index) => {
      const card = document.createElement('div'); card.className = 'editor-gallery-item';
      const img = document.createElement('img'); img.src = data; img.alt = `첨부 사진 ${index + 1}`;
      const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '삭제'; remove.onclick = () => editorSetGallery(state.editorGallery.filter((_, i) => i !== index));
      card.append(img, remove); host.append(card);
    });
  }
  async function openEditor(postId, ticker, boardDoc, boardFolderName, source = state.source) {
    if (!(state.localWrite || state.driveWrite)) { setMessage('게시글을 작성하거나 수정하려면 먼저 상단의 편집 권한 허용을 누르십시오.', true); return; }
    const requestId = ++state.editorOpenToken;
    const dialog = $('editorDialog');
    const body = $('editorBody');
    const setLoading = loading => {
      $('editorTitle').disabled = loading;
      $('editorCategory').disabled = loading;
      body.contentEditable = loading ? 'false' : 'true';
      $('editorImageBtn').disabled = loading;
      $('editorLinkBtn').disabled = loading;
      document.querySelectorAll('.editor-toolbar [data-command]').forEach(button => { button.disabled = loading; });
      $('saveEditorBtn').disabled = loading;
    };
    try {
      let post, gallery = [];
      $('editorHeading').textContent = postId ? '게시글 수정' : '새 게시글 작성';
      $('editorStatus').textContent = postId ? '게시글과 사진을 불러오는 중입니다.' : '작성 창을 준비하고 있습니다.';
      setLoading(true);
      if (!dialog.open) dialog.showModal();

      if (postId) {
        const cached = await cacheGet(cacheKeyPost(ticker, postId));
        let loaded;
        if (cached?.post && cached?.boardDoc) {
          loaded = { post: cached.post, boardDoc: cached.boardDoc, boardFolderName: cached.boardFolderName, source: cached.source || source };
        } else {
          loaded = await loadPostData(ticker, postId);
        }
        if (requestId !== state.editorOpenToken || !dialog.open) return;
        boardDoc = loaded.boardDoc; boardFolderName = loaded.boardFolderName; source = loaded.source; post = structuredClone(loaded.post);
        const blobs = cached?.post && cached?.boardDoc ? (cached.images || []) : await loadImageBlobs(loaded.post, loaded);
        if (requestId !== state.editorOpenToken || !dialog.open) return;
        if (blobs.some(blob => !(blob instanceof Blob) && !(typeof blob === 'string' && blob.startsWith('data:image/')))) throw new Error('기존 사진 원본을 모두 읽지 못했습니다. 사진을 보존하기 위해 편집 화면을 열지 않았습니다.');
        const urls = imageBlobsToUrls(blobs);
        body.innerHTML = sanitizeRich(post.rich ? post.text : `<div>${String(post.text || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\n/g,'<br>')}</div>`);
        const inline = new Set([...body.querySelectorAll('img[data-image-ref]')].map(img => Number(img.dataset.imageRef)));
        hydrateRichImages(body, urls);
        gallery = await Promise.all(urls.filter((url, i) => url && !inline.has(i)).map(async url => await blobToDataUrl(await (await fetch(url)).blob())));
      } else {
        // Rendering the post already loaded this board document; reuse it instead of fetching it again.
        if (!boardDoc) {
          const cachedBoard = await cacheGet(cacheKeyBoard(ticker));
          if (cachedBoard?.boardDoc) {
            boardDoc = cachedBoard.boardDoc; boardFolderName = cachedBoard.boardFolderName; source = cachedBoard.source || source;
          } else {
            const freshBoard = await loadBoardData(ticker);
            boardDoc = freshBoard.boardDoc; boardFolderName = freshBoard.boardFolderName; source = freshBoard.source;
          }
        }
        if (requestId !== state.editorOpenToken || !dialog.open) return;
        const categories = boardDoc?.state?.categories || [];
        const selected = state.categoryContext?.categoryId;
        const category = selected && categories.some(item => item.id === selected) ? selected : (categories.find(item => !item.parent)?.id || categories[0]?.id || '');
        post = { id: makeId(), created: Date.now(), comments: [], title: '', text: '', rich: true, bodyWidth: 1000, cat: category, emoji: '📝', images: [], attachments: [] };
        body.innerHTML = '';
      }
      if (source === 'local' && !state.localWrite) throw new Error('로컬 MyData에서 편집하려면 먼저 로컬 readwrite 권한을 허용하십시오.');
      if (source === 'drive' && !state.driveWrite) throw new Error('Google Drive에서 편집하려면 먼저 Drive 편집 권한을 허용하십시오.');
      if (requestId !== state.editorOpenToken || !dialog.open) return;
      state.editorPost = { post, ticker, boardDoc, boardFolderName, source };
      $('editorTitle').value = post.title || '';
      const select = $('editorCategory'); select.replaceChildren();
      for (const cat of (boardDoc?.state?.categories || [])) {
        const option = document.createElement('option'); option.value = cat.id; option.textContent = categoryPath(boardDoc.state, cat.id); select.append(option);
      }
      if (post.cat) select.value = post.cat;
      editorSetGallery(gallery);
      setLoading(false);
      $('editorStatus').textContent = source === 'local' ? '로컬 MyData에 저장합니다.' : 'Google Drive에 저장합니다.';
    } catch (error) {
      if (requestId === state.editorOpenToken) {
        setLoading(false);
        if (dialog.open) dialog.close();
        setMessage(error.message || String(error), true);
      }
    }
  }
  async function editorImagesToPost() {
    const clone = $('editorBody').cloneNode(true); const images = [];
    for (const img of [...clone.querySelectorAll('img')]) {
      let blob;
      const src = img.getAttribute('src') || '';
      if (src.startsWith('data:image/')) blob = dataUrlToBlob(src);
      else if (src.startsWith('blob:')) blob = await (await fetch(src)).blob();
      else { img.remove(); continue; }
      const data = await blobToDataUrl(blob); const index = images.push(data) - 1;
      img.removeAttribute('src'); img.setAttribute('data-image-ref', String(index)); img.removeAttribute('style');
    }
    for (const data of state.editorGallery) images.push(data);
    return { html: sanitizeRich(clone.innerHTML), images };
  }
  async function addEditorFiles(files) {
    const body = $('editorBody'); body.focus();
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue;
      if (file.size > 15 * 1024 * 1024) { $('editorStatus').textContent = `${file.name}: 사진 한 장은 15MB 이하만 첨부할 수 있습니다.`; continue; }
      let imageBlob = file;
      const supported = ['image/jpeg','image/png','image/gif','image/webp','image/bmp','image/tiff','image/avif'];
      if (!supported.includes(String(file.type).toLowerCase())) {
        try { const bitmap = await createImageBitmap(file); const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height; canvas.getContext('2d').drawImage(bitmap,0,0); imageBlob = await new Promise(resolve => canvas.toBlob(resolve,'image/jpeg',0.92)); bitmap.close?.(); if (!imageBlob) throw new Error('변환 실패'); }
        catch { $('editorStatus').textContent = `${file.name}: 이 브라우저에서 읽을 수 없는 사진 형식입니다. JPG 또는 PNG로 변환해 첨부하십시오.`; continue; }
      }
      const data = await blobToDataUrl(imageBlob); const img = document.createElement('img'); img.src = data; img.alt = file.name; img.style.maxWidth = '100%';
      const selection = window.getSelection();
      if (selection && selection.rangeCount && body.contains(selection.anchorNode)) { const range = selection.getRangeAt(0); range.insertNode(img); range.setStartAfter(img); range.collapse(true); selection.removeAllRanges(); selection.addRange(range); }
      else body.append(img);
      body.append(document.createElement('p'));
    }
  }
  async function driveJson(path, method, body) {
    const response = await fetch(DRIVE_API + path + (path.includes('?') ? '&supportsAllDrives=true' : '?supportsAllDrives=true'), { method, headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
    if (!response.ok) { let detail=''; try { detail=(await response.json()).error?.message || ''; } catch {} if (response.status === 401 || response.status === 403) { state.driveWrite = false; if (response.status === 401) state.token = null; setWriteStatus(); } throw new Error(`Google Drive 저장 실패 (${response.status})${detail ? ': '+detail : ''}`); }
    return response.status === 204 ? null : response.json();
  }
  async function driveCreateFolder(parentId, name) {
    return driveJson('/files?fields=id,name,mimeType,parents', 'POST', { name, mimeType: FOLDER_MIME, parents: [parentId] });
  }
  async function driveUploadContent(fileId, blob) {
    const response = await fetch(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&supportsAllDrives=true`, { method: 'PATCH', headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': blob.type || 'application/octet-stream' }, body: blob, cache: 'no-store' });
    if (!response.ok) { let detail=''; try { detail=(await response.json()).error?.message || ''; } catch {} if (response.status === 401 || response.status === 403) { state.driveWrite = false; if (response.status === 401) state.token = null; setWriteStatus(); } throw new Error(`Google Drive 파일 업로드 실패 (${response.status})${detail ? ': '+detail : ''}`); }
  }
  async function driveCreateFile(parentId, name, blob) {
    const meta = await driveJson('/files?fields=id,name,mimeType,parents', 'POST', { name, parents: [parentId] });
    await driveUploadContent(meta.id, blob); return meta;
  }
  async function driveUpdateText(fileId, text) { await driveUploadContent(fileId, new Blob([text], { type: 'application/json; charset=utf-8' })); }
  async function driveFolderPath(boardFolderId, relative) {
    let folderId = boardFolderId;
    for (const part of relative.split('/').filter(Boolean)) {
      const matches = await childItems(folderId, part);
      const folder = matches.filter(item => item.mimeType === FOLDER_MIME);
      if (folder.length > 1) throw new Error(`Drive 폴더 '${part}'가 중복되어 저장을 중단했습니다.`);
      folderId = folder[0]?.id || (await driveCreateFolder(folderId, part)).id;
    }
    return folderId;
  }
  async function localWriteFile(directory, name, blob) {
    const handle = await directory.getFileHandle(name, { create: true }); const writable = await handle.createWritable();
    await writable.write(blob); await writable.close();
  }
  async function localFolderPath(boardFolderHandle, relative) {
    let directory = boardFolderHandle;
    for (const part of relative.split('/').filter(Boolean)) directory = await directory.getDirectoryHandle(part, { create: true });
    return directory;
  }
  async function buildStoredPost(post, folderWrite) {
    const stored = structuredClone(post); const names = [];
    for (const data of (post.images || [])) {
      const blob = dataUrlToBlob(data); const hash = await sha256Hex(blob); const name = `image_${hash}.${imageExtension(blob)}`;
      await folderWrite(name, blob); names.push(name);
    }
    stored.images = names;
    return stored;
  }
  async function savePostToDrive(context, post, expectedRevision, operation = 'post-updated') {
    if (!state.token || !state.driveWrite) throw new Error('Google Drive 편집 권한이 없습니다.');
    if (!state.driveFolderReady) throw new Error('Google Drive MyData 폴더 연결을 먼저 확인하십시오.');
    const loaded = await loadBoardDataFromDrive(context.ticker); const doc = loaded.boardDoc;
    if (Number(doc.revision || 0) !== Number(expectedRevision || 0)) throw new Error('다른 기기 또는 Atlas에서 게시판이 먼저 변경되었습니다. 저장하지 않았습니다. 새로고침 후 다시 편집하십시오.');
    const index = (doc.post_index || []).find(item => item.id === post.id);
    let relative = index?.path || '';
    if (!relative || (index && (await loadPostDataFromDrive(context.ticker, post.id)).post.cat !== post.cat)) relative = `${categoryPathFor(doc, post.cat)}/${folderSafeTitle(post.title, post.id)}/post.json`;
    const parts = safePostPath(relative); const folderRelative = parts.slice(0, -1).join('/'); const postFolderId = await driveFolderPath(loaded.boardFolderId, folderRelative);
    if (index && relative === index.path) {
      const oldFile = await uniqueChild(postFolderId, 'post.json'); const oldText = await fileText(oldFile.id);
      await driveCreateFile(postFolderId, `post_backup_${Date.now()}.json`, new Blob([oldText], { type: 'application/json' }));
    }
    const stored = await buildStoredPost(post, async (name, blob) => {
      const found = await childItems(postFolderId, name);
      if (found.length) await driveUploadContent(found[0].id, blob); else await driveCreateFile(postFolderId, name, blob);
    });
    const jsonBlob = new Blob([JSON.stringify(stored, null, 2)], { type: 'application/json; charset=utf-8' });
    const existingPostFiles = await childItems(postFolderId, 'post.json');
    if (existingPostFiles.length) await driveUploadContent(existingPostFiles[0].id, jsonBlob); else await driveCreateFile(postFolderId, 'post.json', jsonBlob);
    doc.post_index = doc.post_index || [];
    const entry = doc.post_index.find(item => item.id === post.id);
    if (entry) entry.path = relative; else doc.post_index.push({ id: post.id, path: relative });
    doc.state = doc.state || {}; if (!index) doc.state.postOrder = [post.id, ...(doc.state.postOrder || []).filter(id => id !== post.id)];
    const boardFile = await uniqueChild(loaded.boardFolderId, 'board.json');
    const latestDoc = JSON.parse(await fileText(boardFile.id));
    if (Number(latestDoc.revision || 0) !== Number(expectedRevision || 0)) throw new Error('저장 중 다른 기기에서 게시판이 변경되었습니다. 색인은 갱신하지 않았습니다. 백업 파일을 확인한 뒤 다시 불러오십시오.');
    await driveCreateFile(loaded.boardFolderId, `board_backup_${Date.now()}.json`, new Blob([JSON.stringify(latestDoc, null, 2)], { type: 'application/json' }));
    doc.revision = Number(doc.revision || 0) + 1; doc.commit_id = makeId() + makeId().slice(0, 10); doc.layout_version = doc.layout_version || 5; doc.schema_version = doc.schema_version || 3;
    await driveUpdateText(boardFile.id, JSON.stringify(doc, null, 2));
    publishFirebaseChange(context.ticker, doc.revision, post.id, operation);
    return { revision: doc.revision, boardDoc: doc };
  }
  async function savePostToLocal(context, post, expectedRevision) {
    if (!state.localHandle || !state.localWrite || await state.localHandle.queryPermission({ mode: 'readwrite' }) !== 'granted') throw new Error('로컬 MyData 쓰기 권한이 없습니다. 상단의 편집 권한 허용을 다시 누르십시오.');
    const board = await loadBoardDataFromLocal(context.ticker); const doc = board.boardDoc;
    if (Number(doc.revision || 0) !== Number(expectedRevision || 0)) throw new Error('다른 창 또는 Atlas에서 게시판이 먼저 변경되었습니다. 저장하지 않았습니다. 새로고침 후 다시 편집하십시오.');
    const index = (doc.post_index || []).find(item => item.id === post.id); let relative = index?.path || '';
    if (!relative || (index && (await loadPostDataFromLocal(context.ticker, post.id)).post.cat !== post.cat)) relative = `${categoryPathFor(doc, post.cat)}/${folderSafeTitle(post.title, post.id)}/post.json`;
    const parts = safePostPath(relative); const directory = await localFolderPath(board.boardFolderHandle, parts.slice(0, -1).join('/'));
    if (index && relative === index.path) {
      const old = await directory.getFileHandle('post.json'); await localWriteFile(directory, `post_backup_${Date.now()}.json`, await old.getFile());
    }
    const stored = await buildStoredPost(post, async (name, blob) => localWriteFile(directory, name, blob));
    await localWriteFile(directory, 'post.json', new Blob([JSON.stringify(stored, null, 2)], { type: 'application/json; charset=utf-8' }));
    doc.post_index = doc.post_index || []; const entry = doc.post_index.find(item => item.id === post.id);
    if (entry) entry.path = relative; else doc.post_index.push({ id: post.id, path: relative });
    doc.state = doc.state || {}; if (!index) doc.state.postOrder = [post.id, ...(doc.state.postOrder || []).filter(id => id !== post.id)];
    const boardFileHandle = await board.boardFolderHandle.getFileHandle('board.json');
    const latestBoardFile = await boardFileHandle.getFile(); const latestDoc = JSON.parse(await latestBoardFile.text());
    if (Number(latestDoc.revision || 0) !== Number(expectedRevision || 0)) throw new Error('저장 중 다른 창에서 게시판이 변경되었습니다. 색인은 갱신하지 않았습니다. 백업 파일을 확인한 뒤 다시 불러오십시오.');
    await localWriteFile(board.boardFolderHandle, `board_backup_${Date.now()}.json`, latestBoardFile);
    doc.revision = Number(doc.revision || 0) + 1; doc.commit_id = makeId() + makeId().slice(0, 10); doc.layout_version = doc.layout_version || 5; doc.schema_version = doc.schema_version || 3;
    await localWriteFile(board.boardFolderHandle, 'board.json', new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json; charset=utf-8' }));
    return { revision: doc.revision, boardDoc: doc };
  }
  function removeFromBoard(doc, id) {
    const split = Array.isArray(doc.post_index);
    const entries = split ? doc.post_index : doc.state?.posts;
    if (!id || !Array.isArray(entries) || entries.filter(p => p.id === id).length !== 1)
      throw new Error('삭제할 글을 확인할 수 없습니다. 게시판을 새로고침하세요.');
    if (split) doc.post_index = entries.filter(p => p.id !== id);
    if (Array.isArray(doc.state?.posts)) doc.state.posts = doc.state.posts.filter(p => p.id !== id);
    for (const key of ['postOrder', 'recentViewed']) {
      if (Array.isArray(doc.state?.[key])) doc.state[key] = doc.state[key].filter(value => value !== id);
    }
    doc.revision = Number(doc.revision || 0) + 1;
    doc.commit_id = makeId() + makeId().slice(0, 10);
  }

  async function deleteBoardPost(button, post, viewed, ticker, source, namespace) {
    if (state.deletingPost || !button.isConnected) return;
    if ($('addCommentBtn').disabled || $('editorDialog').open) return alert('댓글 저장이나 편집을 마친 뒤 다시 시도하세요.');
    const local = source === 'local';
    const id = post.id;
    const current = () => button.isConnected && state.currentPost?.postId === id &&
      normalizedTicker(state.currentPost.ticker) === normalizedTicker(ticker) && state.currentBoard?.boardDoc === viewed &&
      activeCacheNamespace(source) === namespace && !$('postView').classList.contains('hidden');
    const writable = () => local ? state.localHandle && state.localWrite :
      source === 'drive' && state.token && state.driveWrite && state.driveFolderReady;
    if (!current()) return alert('게시글을 다시 열어 주세요.');
    if (!writable()) return alert('원본을 연결하고 왼쪽 메뉴에서 편집 권한을 허용한 뒤 다시 시도하세요.');
    if (!window.confirm('[' + ticker + '] ' + (post.title || '제목 없음').slice(0,120) +
      '\n\n이 게시글과 댓글을 게시판에서 삭제할까요?\n복구용 원본 파일과 삭제 전 게시판 백업은 남습니다.')) return;
    state.deletingPost = true;
    button.disabled = true;
    button.textContent = '삭제 중…';
    let saved = false;
    try {
      const queue = await dbAll('outbox');
      if (queue.some(item => normalizedTicker(item.ticker) === normalizedTicker(ticker) && item.post?.id === id))
        throw new Error('이 글에 저장 대기 또는 충돌 내역이 있습니다. 먼저 동기화를 완료하세요.');
      const handle = state.localHandle;
      if (local && await handle.queryPermission({mode:'readwrite'}) !== 'granted')
        throw new Error('로컬 폴더의 쓰기 권한을 확인하세요.');
      const board = await (local ? loadBoardDataFromLocal(ticker) : loadBoardDataFromDrive(ticker));
      const doc = board.boardDoc;
      if (doc.revision !== viewed.revision || doc.commit_id !== viewed.commit_id)
        throw new Error('다른 곳에서 게시판이 변경되어 삭제하지 않았습니다. 새로고침 후 다시 확인하세요.');
      const original = JSON.stringify(doc);
      const backup = 'board_backup_' + Date.now() + '.json';
      const json = text => new Blob([text], {type:'application/json; charset=utf-8'});
      // Only change the authoritative index. Keep post folders and media recoverable.
      removeFromBoard(doc, id);
      const dir = board.boardFolderHandle;
      const file = local ? await dir.getFileHandle('board.json') : await uniqueChild(board.boardFolderId, 'board.json');
      if (local) await localWriteFile(dir, backup, json(original));
      else await driveCreateFile(board.boardFolderId, backup, json(original));
      const latest = local ? await (await file.getFile()).text() : await fileText(file.id);
      if (!current() || !writable() || (local && state.localHandle !== handle) || JSON.stringify(JSON.parse(latest)) !== original)
        throw new Error('게시판이나 연결 상태가 변경되어 삭제를 중단했습니다. 새로고침 후 확인하세요.');
      const text = JSON.stringify(doc, null, 2);
      if (local) await localWriteFile(dir, 'board.json', json(text));
      else await driveUpdateText(file.id, text);
      saved = true;
      if (!local) void publishFirebaseChange(ticker, doc.revision, id, 'post-deleted');
      state.aggregateRows = state.aggregateRows.filter(row => !(row.post.id === id && normalizedTicker(row.ticker) === normalizedTicker(ticker)));
      const keys = ['board:' + namespace + ':' + ticker.toUpperCase(), 'post:' + namespace + ':' + ticker.toUpperCase() + ':' + id];
      await Promise.all(keys.map(key => dbDelete('cache',key)));
      if (!current()) return;
      const category = !state.aggregateView && state.categoryContext && normalizedTicker(state.categoryContext.ticker) === normalizedTicker(ticker) && state.categoryContext.categoryId;
      state.currentPost = null;
      state.currentBoard = null;
      releaseObjectUrls();
      $('commentInput').value = '';
      $('postView').classList.add('hidden');
      if (category) {
        setReaderRoute({ticker,category}, true);
        await openCategory(ticker,category,false,true);
      } else {
        setReaderRoute({view:'all'}, true);
        await showAllPosts(false);
      }
    } catch (error) {
      alert((saved ? '삭제는 완료됐지만 목록 갱신에 실패했습니다. 캐시를 삭제하고 다시 열어 주세요. ' : '') + error.message);
    } finally {
      state.deletingPost = false;
      button.disabled = false;
      button.textContent = '삭제';
    }
  }

  async function saveEditorPost() {
    if (state.deletingPost) return alert("삭제가 끝난 후 다시 시도하세요.");
    const context = state.editorPost; if (!context) return;
    const title = $('editorTitle').value.trim(); const cat = $('editorCategory').value;
    if (!title) { $('editorStatus').textContent = '제목을 입력하십시오.'; $('editorTitle').focus(); return; }
    if (!cat) { $('editorStatus').textContent = '카테고리를 선택하십시오.'; return; }
    const button = $('saveEditorBtn'); button.disabled = true; $('editorStatus').textContent = '사진과 게시글을 저장하고 있습니다. 잠시 기다려 주십시오.';
    try {
      const post = structuredClone(context.post); post.title = title; post.cat = cat; post.text = ''; post.rich = true; post.updated = Date.now();
      const converted = await editorImagesToPost(); post.text = converted.html; post.images = converted.images;
      const expectedRevision = Number(context.boardDoc.revision || 0);
      const useLocal = context.source === 'local' || (context.source === 'cache' && !!state.localHandle);
      let result;
      if (useLocal) {
        if (!state.localWrite) throw new Error('이 게시글은 로컬 MyData에서 열었습니다. 상단의 편집 권한 허용을 눌러 로컬 쓰기 권한을 먼저 허용하십시오.');
        result = await savePostToLocal({ ...context, ticker: context.ticker }, post, expectedRevision);
      } else {
        if (!state.driveWrite) throw new Error('이 게시글은 Google Drive에서 열었습니다. 상단의 편집 권한 허용을 눌러 Drive 쓰기 권한을 먼저 허용하십시오.');
        if (!navigator.onLine) {
          await enqueueDrivePost(context.ticker, post, expectedRevision, 'post-saved');
          $('editorDialog').close(); state.editorPost = null;
          setMessage('인터넷 연결이 없어 변경 내용을 이 기기에 임시 보관했습니다. 연결이 복구되고 Drive 편집 권한이 유효하면 자동으로 전송합니다.');
          return;
        }
        result = await savePostToDrive({ ...context, ticker: context.ticker }, post, expectedRevision, 'post-saved');
      }
      $('editorDialog').close(); state.editorPost = null;
      await dbClear('cache'); await updateCacheStatus();
      setMessage('게시글을 저장했습니다. 원본 MyData 파일과 게시판 색인을 갱신했습니다.');
      if (state.categoryContext?.ticker === context.ticker) await openCategory(context.ticker, state.categoryContext.categoryId);
      await openPost(context.ticker, post.id, { keepCategory: true });
    } catch (error) { if (/readwrite 권한|쓰기 권한/.test(error.message || '')) { state.localWrite = false; setWriteStatus(); } $('editorStatus').textContent = error.message || String(error); }
    finally { button.disabled = false; }
  }
  async function addComment() {
    if (state.deletingPost) return alert("삭제가 끝난 후 다시 시도하세요.");
    const text = $('commentInput').value.trim(); if (!text || !state.currentPost) return;
    if (!(state.localWrite || state.driveWrite)) { setMessage('댓글을 저장하려면 편집 권한을 먼저 허용하십시오.', true); return; }
    try {
      const context = state.currentPost; const loaded = await loadPostData(context.ticker, context.postId);
      const post = structuredClone(loaded.post); post.comments = post.comments || [];
      const imageBlobs = await loadImageBlobs(loaded.post, loaded);
      if (imageBlobs.some(blob => !(blob instanceof Blob) && !(typeof blob === 'string' && blob.startsWith('data:image/')))) throw new Error('기존 사진 원본을 모두 읽지 못했습니다. 사진을 보존하기 위해 댓글 저장을 중단했습니다.');
      post.images = await Promise.all(imageBlobs.map(async blob => blob instanceof Blob ? await blobToDataUrl(blob) : blob));
      post.comments.push({ id: makeId(), text, created: Date.now() }); post.updated = Date.now();
      const boardContext = { ...loaded, ticker: context.ticker };
      if (loaded.source === 'local') { if (!state.localWrite) throw new Error('로컬 MyData 댓글 저장을 위해 readwrite 권한을 허용하십시오.'); await savePostToLocal(boardContext, post, loaded.boardDoc.revision); }
      else {
        if (!state.driveWrite) throw new Error('Google Drive 댓글 저장을 위해 편집 권한을 허용하십시오.');
        if (!navigator.onLine) { await enqueueDrivePost(context.ticker, post, loaded.boardDoc.revision, 'comment-added'); $('commentInput').value = ''; setMessage('인터넷 연결이 없어 댓글을 이 기기에 임시 보관했습니다. 연결 복구 후 Google Drive로 전송합니다.'); return; }
        await savePostToDrive(boardContext, post, loaded.boardDoc.revision, 'comment-added');
      }
      await dbClear('cache'); await updateCacheStatus(); await openPost(context.ticker, context.postId, { keepCategory: true });
      setMessage('댓글을 저장했습니다.');
    } catch (error) { if (/readwrite 권한|쓰기 권한/.test(error.message || '')) { state.localWrite = false; setWriteStatus(); } setMessage(error.message || String(error), true); }
  }

  function setupLightbox() {
    const box = $('imageLightbox'), image = $('lightboxImage');
    function transform() { image.style.transform = `translate(${state.lightboxX}px,${state.lightboxY}px) scale(${state.lightboxScale})`; }
    function reset() { state.lightboxScale = 1; state.lightboxX = 0; state.lightboxY = 0; transform(); }
    function show(index) {
      if (!state.lightboxItems.length) return;
      state.lightboxIndex = (index + state.lightboxItems.length) % state.lightboxItems.length;
      image.src = state.lightboxItems[state.lightboxIndex].src; image.alt = state.lightboxItems[state.lightboxIndex].alt || '사진 원본';
      $('lightboxCounter').textContent = `${state.lightboxIndex + 1} / ${state.lightboxItems.length}`;
      $('lightboxPrev').classList.toggle('hidden', state.lightboxItems.length < 2); $('lightboxNext').classList.toggle('hidden', state.lightboxItems.length < 2); reset();
    }
    function open(target) {
      state.lightboxItems = [...$('postBody').querySelectorAll('img'), ...$('postImages').querySelectorAll('img')].filter(img => img.src).map(img => ({ src: img.src, alt: img.alt }));
      const index = state.lightboxItems.findIndex(item => item.src === target.src); show(Math.max(0, index)); box.classList.remove('hidden'); box.focus(); document.body.classList.add('lightbox-open');
    }
    function close() { box.classList.add('hidden'); document.body.classList.remove('lightbox-open'); image.src = ''; state.lightboxPointers.clear(); }
    $('postBody').addEventListener('click', event => { const target = event.target.closest('img'); if (target) { event.preventDefault(); open(target); } });
    $('postImages').addEventListener('click', event => { const target = event.target.closest('img'); if (target) { event.preventDefault(); open(target); } });
    $('lightboxClose').onclick = close; $('lightboxPrev').onclick = () => show(state.lightboxIndex - 1); $('lightboxNext').onclick = () => show(state.lightboxIndex + 1);
    $('lightboxZoomIn').onclick = () => { state.lightboxScale = Math.min(6, state.lightboxScale * 1.25); transform(); };
    $('lightboxZoomOut').onclick = () => { state.lightboxScale = Math.max(1, state.lightboxScale / 1.25); if (state.lightboxScale === 1) { state.lightboxX = 0; state.lightboxY = 0; } transform(); };
    $('lightboxZoomReset').onclick = reset;
    box.addEventListener('click', event => { if (event.target === box) close(); });
    box.addEventListener('wheel', event => { event.preventDefault(); state.lightboxScale = Math.max(1, Math.min(6, state.lightboxScale * (event.deltaY < 0 ? 1.12 : .89))); transform(); }, { passive: false });
    image.addEventListener('pointerdown', event => { image.setPointerCapture(event.pointerId); state.lightboxPointers.set(event.pointerId, { x:event.clientX, y:event.clientY }); image.dataset.dragX = String(event.clientX); image.dataset.dragY = String(event.clientY); image.dataset.baseX = String(state.lightboxX); image.dataset.baseY = String(state.lightboxY); if (state.lightboxPointers.size === 2) { const p=[...state.lightboxPointers.values()]; state.lightboxPinchDistance=Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y); state.lightboxPinchScale=state.lightboxScale; } });
    image.addEventListener('pointermove', event => { if (!state.lightboxPointers.has(event.pointerId)) return; state.lightboxPointers.set(event.pointerId,{x:event.clientX,y:event.clientY}); if (state.lightboxPointers.size >= 2) { const p=[...state.lightboxPointers.values()]; const distance=Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y); if (state.lightboxPinchDistance) state.lightboxScale=Math.max(1,Math.min(6,state.lightboxPinchScale*distance/state.lightboxPinchDistance)); } else if (state.lightboxScale > 1) { state.lightboxX=Number(image.dataset.baseX||0)+event.clientX-Number(image.dataset.dragX||event.clientX); state.lightboxY=Number(image.dataset.baseY||0)+event.clientY-Number(image.dataset.dragY||event.clientY); } transform(); });
    for (const type of ['pointerup','pointercancel','lostpointercapture']) image.addEventListener(type,event=>{state.lightboxPointers.delete(event.pointerId);if(state.lightboxPointers.size<2)state.lightboxPinchDistance=0;});
    document.addEventListener('keydown', event => { if (box.classList.contains('hidden')) return; if (event.key==='Escape') close(); else if (event.key==='ArrowLeft') show(state.lightboxIndex-1); else if (event.key==='ArrowRight') show(state.lightboxIndex+1); else if (event.key==='+') {state.lightboxScale=Math.min(6,state.lightboxScale*1.2);transform();} else if (event.key==='-') {state.lightboxScale=Math.max(1,state.lightboxScale/1.2);transform();} });
  }

  $('mobileMenuToggle').onclick = () => setDrawerOpen(true);
  $('navAllPosts').onclick = () => {
    setReaderRoute({ view: 'all' }, true);
    if (!state.localReadable && !state.token && state.clientId && window.google?.accounts?.oauth2) {
      void showAllPosts(false);
      signIn();
      return;
    }
    if (!state.localReadable && !state.token && !state.clientId) {
      $('setupPanel').classList.remove('hidden'); $('clientConfig').classList.remove('hidden');
      void showAllPosts(false);
      setMessage('모든 클라우드 게시판을 불러오려면 Google OAuth 클라이언트 ID와 Drive 연결이 필요합니다.', true);
      return;
    }
    void showAllPosts(false);
  };
  $('allPostsSearch').oninput = renderAggregatePosts;
  $('allPostsStart').onchange = renderAggregatePosts;
  $('allPostsEnd').onchange = renderAggregatePosts;
  $('allPostsResetDates').onclick = () => { $('allPostsStart').value=''; $('allPostsEnd').value=''; renderAggregatePosts(); };
  $('closeMobileDrawer').onclick = () => setDrawerOpen(false);
  $('drawerShade').onclick = () => setDrawerOpen(false);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') setDrawerOpen(false); });
  $('postViewModeBtn').onclick = () => {
    state.categoryTitleOnly = !state.categoryTitleOnly;
    $('categoryView').classList.toggle('title-only', state.categoryTitleOnly);
    const button = $('postViewModeBtn');
    button.setAttribute('aria-pressed', String(state.categoryTitleOnly));
    button.setAttribute('aria-label', state.categoryTitleOnly ? '미리보기 목록으로 전환' : '제목만 보기');
    button.title = state.categoryTitleOnly ? '미리보기 목록' : '제목만 보기';
  };
  $('postSortBtn').onclick = () => {
    state.categorySortMode = state.categorySortMode === 'newest' ? 'oldest' : 'newest';
    if (state.categoryContext) openCategory(state.categoryContext.ticker, state.categoryContext.categoryId);
  };
  $('navMyBoard').onclick = () => openBoardFromDrawer('MyBoard');
  $('tickerBoardForm').onsubmit = event => {
    event.preventDefault();
    let ticker = $('tickerBoardInput').value.trim();
    if (!ticker) {
      try {
        ticker = JSON.parse(localStorage.getItem('atlasReader.recentBoards') || '[]')
          .find(x => typeof x==='string' && x.toLowerCase()!=='myboard' && /^[A-Za-z0-9][A-Za-z0-9.-]{0,14}$/.test(x)) || '';
      } catch {}
      if (ticker) $('tickerBoardInput').value=ticker;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,14}$/.test(ticker)) { $('tickerBoardInput').focus(); return; }
    openBoardFromDrawer(ticker);
  };
  $('postSearch').oninput = () => {
    const context = state.categoryContext, current = state.currentBoard;
    if (!context || !current || current.ticker !== context.ticker) return;
    renderCategory(context.ticker, context.categoryId, current.boardDoc, current.boardFolderName, current.source || '브라우저 캐시');
  };
  $('drawerChooseLocalBtn').onclick = () => { setDrawerOpen(false); chooseLocalFolder(); };
  renderRecentBoards();
  $('enableWriteBtn').onclick = enableWriteAccess;
  $('disableWriteBtn').onclick = disableWriteAccess;
  $('firebaseSignInBtn').onclick = signInFirebase;
  $('exportConflictBtn').onclick = exportConflictQueue;
  $('firebaseSignOutBtn').onclick = signOutFirebase;
  $('syncNoticeBtn').onclick = async () => { const ticker = state.currentPost?.ticker || state.categoryContext?.ticker; if (state.editorPost && !window.confirm('편집 중인 내용은 저장되지 않은 상태일 수 있습니다. 최신 내용을 다시 불러오시겠습니까?')) return; if (state.editorPost) $('editorDialog').close(); if (ticker) await refreshCurrentFromDrive(ticker); };
  window.addEventListener('online', () => { updateSyncStatus(); flushDriveOutbox(); });
  window.addEventListener('offline', updateSyncStatus);
  $('closeEditorBtn').onclick = () => $('editorDialog').close(); $('cancelEditorBtn').onclick = () => $('editorDialog').close();
  $('saveEditorBtn').onclick = saveEditorPost;
  document.querySelectorAll('.editor-toolbar [data-command]').forEach(button => button.onclick = () => { $('editorBody').focus(); document.execCommand(button.dataset.command, false, null); });
  $('editorLinkBtn').onclick = () => { const url = window.prompt('링크 주소를 입력하십시오. https:// 주소만 허용됩니다.'); if (url && /^https?:\/\//i.test(url)) { $('editorBody').focus(); document.execCommand('createLink', false, url); } };
  $('editorImageBtn').onclick = () => $('editorImageInput').click();
  $('editorImageInput').onchange = async event => { await addEditorFiles([...event.target.files]); event.target.value = ''; };
  $('editorDialog').addEventListener('close', () => { state.editorPost = null; state.editorGallery = []; $('editorGallery').replaceChildren(); });
  setupLightbox(); setWriteStatus();
  initializeFirebaseSync();
  updateSyncStatus();
  $('saveClientIdBtn').onclick = () => {
    const value = $('clientIdInput').value.trim();
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(value)) { setMessage('올바른 Google OAuth 클라이언트 ID 형식이 아닙니다.', true); return; }
    state.clientId = value; localStorage.setItem('atlasReader.googleClientId', value); setMessage('OAuth 클라이언트 ID를 저장했습니다. Google Drive 연결에 사용할 수 있습니다.');
  };
  $('signInBtn').onclick = signIn; $('signOutBtn').onclick = signOut;
  $('findFoldersBtn').onclick = () => showMyDataChoices();
  if ($('connectFolderIdBtn')) $('connectFolderIdBtn').onclick = connectFolderByInput;
  if ($('myDataFolderInput')) $('myDataFolderInput').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); connectFolderByInput(); } });
  $('shareMyDataBtn').onclick = async () => { if (await publishSharedFolder(true)) window.alert('공통 MyData 폴더 설정을 저장했습니다.'); };
  $('drawerFindMyDataBtn').onclick = () => { setDrawerOpen(false); $('changeFolderBtn').click(); };
  $('chooseLocalBtn').onclick = chooseLocalFolder;
  $('allowLocalBtn').onclick = async () => { try { if (await requestLocalPermission()) { activateReader('로컬 MyData 읽기 권한이 허용되었습니다.'); await openCurrentRoute(); } else setMessage('로컬 폴더 권한이 허용되지 않았습니다. Google Drive를 사용하십시오.', true); } catch (error) { setMessage(error.message || String(error), true); } };
  $('changeLocalBtn').onclick = chooseLocalFolder;
  $('changeFolderBtn').onclick = async () => { setDrawerOpen(false); $('setupPanel').classList.remove('hidden'); $('folderPanel').classList.remove('hidden'); $('clientConfig').classList.toggle('hidden', !!state.token); await readSharedFolder(); await showMyDataChoices(); };
  $('openPostBtn').onclick = () => { const ticker = $('tickerInput').value.trim(); const postId = $('postIdInput').value.trim(); if (!ticker || !postId) { showError('티커와 게시글 ID를 모두 입력하십시오.'); return; } setReaderRoute({ ticker, post: postId }, true); openPost(ticker, postId); };
  $('backToCategoryBtn').onclick = () => { if (state.aggregateView) { setReaderRoute({ view: 'all' }, true); showAllPosts(false); return; } if (!state.categoryContext) return; const context = state.categoryContext; setReaderRoute({ ticker: context.ticker, category: context.categoryId }); openCategory(context.ticker, context.categoryId); };
  $('clearCacheBtn').onclick = async () => { if (!window.confirm('이 브라우저에 저장된 게시글과 이미지 캐시를 모두 삭제하시겠습니까? 원본 Google Drive와 MyData 파일은 삭제되지 않습니다.')) return; await dbClear('cache'); await updateCacheStatus(); setMessage('브라우저 캐시를 삭제했습니다. 원본 파일은 그대로 유지됩니다.'); };
  const route = parseRoute(); if (route.ticker) $('tickerInput').value = route.ticker; if (route.postId) $('postIdInput').value = route.postId;
  if (state.clientId) $('clientIdInput').value = state.clientId;
  setDriveStatus('연결 전');
  // 데스크톱에서는 폴더 선택 API 감지 결과와 관계없이 로컬 연결 영역을 표시합니다.
  // API 미지원 시 버튼 클릭 단계에서 이유를 안내합니다. 모바일은 Drive를 기본 경로로 사용합니다.

  if (isMobileDevice) {
    state.source = 'drive';
    for (const id of ['localFolderTools','localState','drawerChooseLocalBtn','changeLocalBtn']) $(id).classList.add('hidden');
    $('localIndicator').closest('details').classList.add('hidden');
    document.querySelector('.drawer-data-tools .eyebrow').textContent = 'GOOGLE DRIVE';
    $('sourceLabel').textContent = 'Google Drive · MyData';
    document.querySelector('#setupPanel .lede').textContent = 'Google Drive의 MyData 폴더를 연결하세요. 글과 사진을 저장하려면 편집 권한이 필요합니다.';
    document.querySelector('#setupPanel .notice p').textContent = '원본은 Google Drive에 저장됩니다. 편집 권한은 계정의 Drive 전체에 적용될 수 있습니다.';
    $('mobileDriveConnect').onclick = signIn;
    if (route.view === 'all') $('setupPanel').classList.add('hidden');
    else $('clientConfig').classList.toggle('hidden', !!state.clientId);
  } else {
    $('localFolderTools').classList.remove('hidden');
    if (!window.isSecureContext) $('localFolderStatus').textContent = '로컬 폴더 연결은 HTTPS 페이지에서만 사용할 수 있습니다. 현재 보안 연결을 확인하십시오.';
    else if (typeof window.showDirectoryPicker !== 'function') $('localFolderStatus').textContent = '로컬 폴더 선택 기능을 감지하지 못했습니다. 버튼을 눌러 안내를 확인하거나 Google Drive를 사용하십시오.';
  }
  if (route.ticker && route.postId) setMessage('게시글 링크가 열렸습니다. '+(isMobileDevice ? 'Google Drive에서 읽습니다.' : '로컬 MyData 또는 Google Drive에서 읽습니다.'));
  else if (route.ticker && route.categoryId) setMessage('카테고리 링크가 열렸습니다. '+(isMobileDevice ? 'Google Drive에서 읽습니다.' : '로컬 MyData 또는 Google Drive에서 읽습니다.'));
  window.addEventListener('popstate', () => { const next = parseRoute(); if (next.view === 'all') showAllPosts(false); else if (next.ticker && next.postId) openPost(next.ticker, next.postId, { fromCategory: next.fromCategory, fromAggregate: next.fromAggregate === '1' }); else if (next.ticker && next.categoryId) openCategory(next.ticker, next.categoryId); });
  (async () => {
    void updateCacheStatus().catch(() => {});
    try { navigator.storage?.persist?.().catch(() => {}); } catch {}
    const permission = isMobileDevice ? 'missing' : await restoreLocalHandle();
    setWriteStatus();
    if (permission === 'granted') {
      $('changeLocalBtn').classList.remove('hidden'); 
      $('localState').textContent = `로컬 MyData 사용 가능 · ${state.localHandle.name}`;
      if (route.ticker || route.view === 'all') { activateReader('저장된 로컬 MyData 폴더를 확인했습니다.'); await openCurrentRoute(); }
      else { activateReader('저장된 로컬 MyData 폴더를 확인했습니다.'); $('manualOpen').classList.remove('hidden'); }
    } else if (permission === 'prompt') {
      $('changeLocalBtn').classList.remove('hidden'); $('allowLocalBtn').classList.remove('hidden');
      $('localState').textContent = `저장된 폴더 권한 확인 필요 · ${state.localHandle.name}`;
      if (route.view === 'all') await openCurrentRoute(); else if (route.ticker) { if (route.postId) await openPost(route.ticker, route.postId, { fromCategory: route.fromCategory, fromAggregate: route.fromAggregate === '1' }); else if (route.categoryId) await openCategory(route.ticker, route.categoryId); setMessage('캐시가 있으면 먼저 표시합니다. 최신 원본 확인을 위해 로컬 폴더 접근을 허용하거나 Google Drive에 연결하십시오.'); }
    } else if (route.ticker || route.view === 'all') {
      // Cache is still available on devices without a local folder; openPost/openCategory will use it first.
      if (route.view === 'all') await openCurrentRoute();
      else if (route.postId) await openPost(route.ticker, route.postId, { fromCategory: route.fromCategory, fromAggregate: route.fromAggregate === '1' });
      else if (route.categoryId) await openCategory(route.ticker, route.categoryId);
    }
    if (state.clientId && window.google?.accounts?.oauth2) {
      try { setDriveStatus('자동 연결 확인 중'); configureTokenClient({ silent: true, includeWrite: true }); state.tokenClient.requestAccessToken({ prompt: '' }); } catch (error) { console.info('Silent Drive reconnect unavailable; manual connection remains available.', error); }
    }
  })().catch(error => console.warn('Reader startup:', error));

  // Reader theme is independent from the Market Atlas theme and persists per browser.
  const savedTheme = localStorage.getItem('atlasReader.theme');
  function applyTheme(theme) {
    const selected = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = selected;
    const themeMeta = document.querySelector('meta[name="theme-color"]'); if (themeMeta) themeMeta.content = selected === 'dark' ? '#101820' : '#f3f6fa';
    const button = $('themeToggleBtn');
    button.textContent = selected === 'dark' ? '☀️ 라이트 모드' : '🌙 다크 모드';
    button.setAttribute('aria-label', selected === 'dark' ? '라이트 모드로 전환' : '다크 모드로 전환');
    button.setAttribute('aria-pressed', String(selected === 'light'));
    localStorage.setItem('atlasReader.theme', selected);
  }
  applyTheme(savedTheme || 'dark');
  $('themeToggleBtn').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
})();
