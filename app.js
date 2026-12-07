'use strict';
(() => {
  const DRIVE_API = 'https://www.googleapis.com/drive/v3';
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
  const FOLDER_MIME = 'application/vnd.google-apps.folder';
  const $ = (id) => document.getElementById(id);
  const state = { token: null, tokenClient: null, tokenExpiry: 0, clientId: '', myDataId: '', objectUrls: [], categoryContext: null, localHandle: null, source: '', dbPromise: null, cacheNamespace: '' };
  const CACHE_TTL_MS = 5 * 60 * 1000; // 캐시는 유지하고 5분마다 원본 변경 여부를 재확인합니다.
  const LOCAL_HANDLE_KEY = 'myDataDirectory';
  const localClientId = localStorage.getItem('atlasReader.googleClientId') || '';
  const defaultClientId = window.ATLAS_READER_CONFIG?.googleClientId || '';
  state.clientId = localClientId || (defaultClientId.includes('.apps.googleusercontent.com') ? defaultClientId : '');
  state.myDataId = localStorage.getItem('atlasReader.myDataFolderId') || '';
  $('clientIdInput').value = state.clientId;


  function openReaderDB() {
    if (state.dbPromise) return state.dbPromise;
    state.dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) { reject(new Error('이 브라우저는 IndexedDB를 지원하지 않습니다.')); return; }
      const request = indexedDB.open('MarketAtlasBoardReader', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache', { keyPath: 'key' });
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
    catch (error) { console.warn('Atlas Reader cache write failed:', error); }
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
  function cacheFresh(entry) { return !!entry && Date.now() - Number(entry.cachedAt || 0) < CACHE_TTL_MS; }
  function activeCacheNamespace() { return state.localHandle ? (state.cacheNamespace || 'local:legacy') : (state.myDataId ? `drive:${state.myDataId}` : 'default'); }
  function cacheKeyPost(ticker, postId) { return `post:${activeCacheNamespace()}:${String(ticker).toUpperCase()}:${postId}`; }
  function cacheKeyBoard(ticker) { return `board:${activeCacheNamespace()}:${String(ticker).toUpperCase()}`; }
  async function saveLocalHandle(handle) {
    state.localHandle = handle; $('changeLocalBtn').classList.remove('hidden'); $('authState').textContent = '로컬 연결';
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
      $('localFolderStatus').textContent = `저장된 로컬 폴더 · ${state.localHandle.name} · 권한 ${permission}`;
      return permission;
    } catch { state.localHandle = null; return 'missing'; }
  }
  async function requestLocalPermission() {
    if (!state.localHandle) return false;
    let permission = await state.localHandle.queryPermission({ mode: 'read' });
    if (permission !== 'granted') permission = await state.localHandle.requestPermission({ mode: 'read' });
    $('localFolderStatus').textContent = `로컬 MyData · ${state.localHandle.name} · 권한 ${permission}`;
    return permission === 'granted';
  }
  async function chooseLocalFolder() {
    if (!window.isSecureContext) { setMessage('로컬 폴더 연결은 HTTPS 보안 페이지에서만 사용할 수 있습니다. 현재 주소가 https://로 시작하는지 확인하십시오.', true); return; }
    if (typeof window.showDirectoryPicker !== 'function') { setMessage('현재 브라우저 환경에서 폴더 선택 기능을 사용할 수 없습니다. 최신 Chrome 또는 Edge의 일반 브라우저 창에서 다시 시도하거나 Google Drive를 사용하십시오.', true); return; }
    try {
      const handle = await window.showDirectoryPicker({ mode: 'read', id: 'atlas-reader-mydata' });
      if (handle.name !== 'MyData') { setMessage(`'MyData' 폴더를 선택하십시오. 현재 선택한 폴더 이름은 '${handle.name}'입니다.`, true); return; }
      await saveLocalHandle(handle);
      activateReader('로컬 MyData 폴더가 연결되었습니다.');
      await openCurrentRoute();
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
    $('folderPanel').classList.remove('hidden'); $('clientConfig').classList.remove('hidden');
    setMessage(message, true);
  }
  async function openCurrentRoute() {
    const route = parseRoute();
    if (route.ticker && route.postId) await openPost(route.ticker, route.postId, { fromCategory: route.fromCategory });
    else if (route.ticker && route.categoryId) await openCategory(route.ticker, route.categoryId);
    else $('manualOpen').classList.remove('hidden');
  }

  function setMessage(message, error = false) {
    $('setupMessage').textContent = message;
    $('setupMessage').classList.toggle('error', error);
  }
  function showLoading(message) {
    $('loadingText').textContent = message || '게시글을 불러오는 중입니다.';
    $('loading').classList.remove('hidden');
    $('errorPanel').classList.add('hidden');
    $('postView').classList.add('hidden');
    $('categoryView').classList.add('hidden');
  }
  function showError(message) {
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
    return { ticker: params.get('ticker') || '', postId: params.get('post') || params.get('post_id') || '', categoryId: params.get('category') || '', fromCategory: params.get('fromCategory') || '' };
  }
  function cleanQueryText(value) {
    return String(value || '').replace(/[\\']/g, '\\$&');
  }
  async function driveRequest(path, params = {}, media = false) {
    if (!state.token) throw new Error('Google Drive에 먼저 연결하십시오.');
    const url = new URL(DRIVE_API + path);
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) url.searchParams.set(key, value);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${state.token}` }, cache: 'no-store' });
    if (response.status === 401) { state.token = null; $('authState').textContent = '인증 만료'; $('signInBtn').classList.remove('hidden'); $('signOutBtn').classList.add('hidden'); throw new Error('Google 인증이 만료되었습니다. Google Drive에 다시 연결하십시오.'); }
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
        q, pageSize: '1000', orderBy: 'name',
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
  async function selectMyDataFolder(folder) {
    state.myDataId = folder.id; state.cacheNamespace = `drive:${folder.id}`;
    localStorage.setItem('atlasReader.myDataFolderId', folder.id);
    $('selectedFolder').textContent = `연결된 MyData: ${folder.name} · ID ${folder.id}`;
    $('folderChoices').replaceChildren();
    $('sourceLabel').textContent = `Google Drive · ${folder.name}`;
    state.cacheNamespace = `drive:${folder.id}`; $('changeFolderBtn').classList.remove('hidden');
    $('setupPanel').classList.add('hidden'); $('readerPanel').classList.remove('hidden');
    setMessage('MyData 폴더가 연결되었습니다. 이제 게시글을 열 수 있습니다.');
    const route = parseRoute();
    if (route.ticker && route.postId) await openPost(route.ticker, route.postId, { fromCategory: route.fromCategory });
    else if (route.ticker && route.categoryId) await openCategory(route.ticker, route.categoryId);
    else $('manualOpen').classList.remove('hidden');
  }
  async function showMyDataChoices() {
    $('folderChoices').replaceChildren(); setMessage('Google Drive에서 MyData 폴더를 찾고 있습니다.');
    try {
      const folders = await findMyDataFolders();
      if (!folders.length) { setMessage('MyData 폴더를 찾지 못했습니다. Google Drive 계정과 폴더 이름을 확인하십시오.', true); return; }
      for (const folder of folders) {
        const button = document.createElement('button'); button.className = 'folder-choice'; button.type = 'button';
        const left = document.createElement('span');
        let parentLabel = '내 드라이브 또는 공유 드라이브';
        if (folder.parents?.[0]) {
          try { const parent = await driveRequest(`/files/${encodeURIComponent(folder.parents[0])}`, { fields: 'id,name' }); parentLabel = parent.name || parentLabel; } catch {}
        }
        left.textContent = `${folder.name} · 상위 폴더: ${parentLabel}`;
        const right = document.createElement('small'); right.textContent = `ID ${folder.id.slice(0, 12)}…`;
        button.append(left, right); button.onclick = () => selectMyDataFolder(folder); $('folderChoices').append(button);
      }
      setMessage(`MyData 폴더 ${folders.length}개를 찾았습니다. Market Atlas에서 사용하는 폴더를 선택하십시오.`);
    } catch (error) { setMessage(error.message, true); }
  }
  function configureTokenClient() {
    if (!window.google?.accounts?.oauth2) throw new Error('Google 인증 라이브러리를 불러오지 못했습니다. 인터넷 연결 또는 브라우저 설정을 확인하십시오.');
    if (!state.clientId) throw new Error('Google OAuth 웹 클라이언트 ID를 먼저 입력하십시오.');
    state.tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: state.clientId,
      scope: DRIVE_SCOPE,
      callback: async (response) => {
        if (response.error) { setMessage(`Google 인증 실패: ${response.error}`, true); return; }
        state.token = response.access_token;
        state.tokenExpiry = Date.now() + Number(response.expires_in || 3600) * 1000;
        $('authState').textContent = 'Drive 연결됨';
        $('signInBtn').classList.add('hidden'); $('signOutBtn').classList.remove('hidden'); $('changeFolderBtn').classList.remove('hidden');
        $('folderPanel').classList.remove('hidden'); $('clientConfig').classList.add('hidden');
        $('setupPanel').classList.remove('hidden'); $('readerPanel').classList.remove('hidden');
        setMessage('Google Drive에 읽기 전용으로 연결되었습니다.');
        if (state.myDataId) {
          try {
            const meta = await driveRequest(`/files/${encodeURIComponent(state.myDataId)}`, { fields: 'id,name,mimeType' });
            if (meta.mimeType !== FOLDER_MIME) throw new Error('저장된 MyData 경로가 폴더가 아닙니다. 다시 선택하십시오.');
            $('selectedFolder').textContent = `연결된 MyData: ${meta.name} · ID ${meta.id}`; state.cacheNamespace = `drive:${meta.id}`;
            $('sourceLabel').textContent = `Google Drive · ${meta.name}`;
            $('setupPanel').classList.add('hidden'); $('readerPanel').classList.remove('hidden');
            const route = parseRoute();
            if (route.ticker && route.postId) await openPost(route.ticker, route.postId, { fromCategory: route.fromCategory });
            else if (route.ticker && route.categoryId) await openCategory(route.ticker, route.categoryId);
            else $('manualOpen').classList.remove('hidden');
          } catch (error) { state.myDataId = ''; localStorage.removeItem('atlasReader.myDataFolderId'); setMessage(error.message, true); }
        }
      }
    });
  }
  async function signIn() {
    try {
      if (!state.clientId) { $('setupPanel').classList.remove('hidden'); $('clientConfig').classList.remove('hidden'); setMessage('Google Drive 대체 연결을 위해 OAuth 웹 클라이언트 ID를 입력하십시오.', true); return; }
      if (!window.google?.accounts?.oauth2) { $('setupPanel').classList.remove('hidden'); setMessage('Google 인증 라이브러리 로딩을 기다리는 중입니다. 잠시 후 다시 누르십시오.'); return; }
      configureTokenClient();
      state.tokenClient.requestAccessToken({ prompt: 'select_account' });
    } catch (error) { setMessage(error.message, true); }
  }
  function signOut() {
    if (state.token && window.google?.accounts?.oauth2?.revoke) google.accounts.oauth2.revoke(state.token, () => {});
    state.token = null; state.tokenClient = null; releaseObjectUrls();
    $('authState').textContent = state.localHandle ? '로컬 우선' : '연결 전'; $('signInBtn').classList.remove('hidden'); $('signOutBtn').classList.add('hidden'); $('changeFolderBtn').classList.add('hidden');
    $('clientConfig').classList.remove('hidden'); $('folderPanel').classList.add('hidden');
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
    if (state.token && state.myDataId) return await loadBoardDataFromDrive(ticker);
    if (localError) throw new Error(`로컬 MyData에서 찾지 못했습니다: ${localError.message} Google Drive 연결을 이용할 수 있습니다.`);
    throw new Error('사용 가능한 MyData 연결이 없습니다. 로컬 폴더를 선택하거나 Google Drive에 연결하십시오.');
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
    if (state.token && state.myDataId) return await loadPostDataFromDrive(ticker, postId);
    if (localError) throw new Error(`로컬 MyData에서 게시글을 찾지 못했습니다: ${localError.message} Google Drive 연결을 이용할 수 있습니다.`);
    throw new Error('사용 가능한 MyData 연결이 없습니다. 로컬 폴더를 선택하거나 Google Drive에 연결하십시오.');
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
    $('postView').classList.remove('hidden'); $('categoryView').classList.add('hidden'); $('loading').classList.add('hidden'); $('errorPanel').classList.add('hidden'); $('manualOpen').classList.add('hidden');
    $('backToCategoryBtn').classList.toggle('hidden', !state.categoryContext);
    document.title = `${post.title || '게시글'} · Atlas Reader`;
    $('postMeta').replaceChildren();
    const ticker = document.createElement('span'); ticker.className = 'pill'; ticker.textContent = boardFolderName; $('postMeta').append(ticker);
    const cat = document.createElement('span'); cat.textContent = categoryPath(boardDoc.state || {}, post.cat); $('postMeta').append(cat);
    const created = document.createElement('span'); created.textContent = dateLabel(post.created); $('postMeta').append(created);
    $('postTitle').textContent = post.title || '제목 없음';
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
    $('commentsSection').classList.toggle('hidden', !commentList.length);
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

  function renderCategory(ticker, categoryId, boardDoc, boardFolderName, sourceLabel = '브라우저 캐시') {
    const data = boardDoc.state || {};
    const categories = data.categories || [];
    const category = categoryId === 'root' ? null : categories.find(item => item.id === categoryId);
    if (categoryId !== 'root' && !category) throw new Error('해당 카테고리를 찾을 수 없습니다. 카테고리가 삭제되었거나 이동되었을 수 있습니다.');
    const ids = categoryId === 'root' ? null : categoryDescendants(data, categoryId);
    const posts = orderedCategoryPosts((data.posts || []).filter(post => !ids || ids.has(post.cat)), data);
    $('categoryTitle').textContent = category ? categoryPath(data, category.id) : '전체 게시글';
    $('categorySubtitle').textContent = `${boardFolderName} · ${posts.length.toLocaleString('ko-KR')}개 게시글 · 읽기 전용`;
    const host = $('categoryPosts'); host.replaceChildren();
    if (!posts.length) { const empty = document.createElement('div'); empty.className = 'empty-state'; empty.textContent = '이 카테고리에 게시글이 없습니다.'; host.append(empty); }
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
    document.title = `${category ? category.name : '전체 게시글'} · Atlas Reader`;
    $('sourceLabel').textContent = `${sourceLabel} · ${boardFolderName} · 읽기 전용`;
  }
  async function openCategory(ticker, categoryId, updateHistory = false) {
    const key = cacheKeyBoard(ticker); const cached = await cacheGet(key);
    if (cached?.boardDoc) {
      state.categoryContext = { ticker, categoryId };
      renderCategory(ticker, categoryId, cached.boardDoc, cached.boardFolderName, '브라우저 캐시');
      activateReader();
      if (cacheFresh(cached)) { state.source = 'cache'; return; }
    } else showLoading('카테고리 게시글 목록을 불러오는 중입니다.');
    try {
      const loaded = await loadBoardData(ticker);
      await cachePut(key, { boardDoc: loaded.boardDoc, boardFolderName: loaded.boardFolderName, source: loaded.source });
      state.categoryContext = { ticker, categoryId }; state.source = loaded.source;
      if (updateHistory) setReaderRoute({ ticker, category: categoryId });
      renderCategory(ticker, categoryId, loaded.boardDoc, loaded.boardFolderName, loaded.source === 'local' ? '로컬 MyData' : 'Google Drive');
      activateReader();
    } catch (error) {
      if (cached?.boardDoc) { $('sourceLabel').textContent = '브라우저 캐시 · 원본 확인 실패'; return; }
      showConnectionOptions(`${error.message || String(error)}
로컬 MyData 권한을 허용하거나 Google Drive에 연결하십시오.`);
    }
  }
  async function openPost(ticker, postId, options = {}) {
    if (options.fromCategory) state.categoryContext = { ticker, categoryId: options.fromCategory };
    else if (!options.keepCategory) state.categoryContext = null;
    const key = cacheKeyPost(ticker, postId); const cached = await cacheGet(key);
    if (cached?.post && cached?.boardDoc) {
      releaseObjectUrls();
      renderPost(cached.post, cached.boardDoc, cached.boardFolderName, imageBlobsToUrls(cached.images || []));
      $('sourceLabel').textContent = '브라우저 캐시 · 저장된 게시글';
      activateReader();
      if (cacheFresh(cached)) { state.source = 'cache'; return; }
    } else { releaseObjectUrls(); showLoading(`${ticker} 게시글을 불러오는 중입니다.`); }
    try {
      const loaded = await loadPostData(ticker, postId);
      const images = await loadImageBlobs(loaded.post, loaded);
      await cachePut(key, { post: loaded.post, boardDoc: loaded.boardDoc, boardFolderName: loaded.boardFolderName, images, source: loaded.source });
      releaseObjectUrls();
      renderPost(loaded.post, loaded.boardDoc, loaded.boardFolderName, imageBlobsToUrls(images));
      $('sourceLabel').textContent = `${loaded.source === 'local' ? '로컬 MyData' : 'Google Drive'} · ${loaded.boardFolderName} · 읽기 전용`;
      state.source = loaded.source; activateReader();
    } catch (error) {
      if (cached?.post) { $('sourceLabel').textContent = '브라우저 캐시 · 원본 확인 실패'; return; }
      showConnectionOptions(`${error.message || String(error)}
로컬 MyData 권한을 허용하거나 Google Drive에 연결하십시오.`);
    }
  }
  $('saveClientIdBtn').onclick = () => {
    const value = $('clientIdInput').value.trim();
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(value)) { setMessage('올바른 Google OAuth 클라이언트 ID 형식이 아닙니다.', true); return; }
    state.clientId = value; localStorage.setItem('atlasReader.googleClientId', value); setMessage('OAuth 클라이언트 ID를 저장했습니다. Google Drive 연결에 사용할 수 있습니다.');
  };
  $('signInBtn').onclick = signIn; $('signOutBtn').onclick = signOut;
  $('findFoldersBtn').onclick = showMyDataChoices;
  $('chooseLocalBtn').onclick = chooseLocalFolder;
  $('allowLocalBtn').onclick = async () => { try { if (await requestLocalPermission()) { activateReader('로컬 MyData 읽기 권한이 허용되었습니다.'); await openCurrentRoute(); } else setMessage('로컬 폴더 권한이 허용되지 않았습니다. Google Drive를 사용하십시오.', true); } catch (error) { setMessage(error.message || String(error), true); } };
  $('changeLocalBtn').onclick = chooseLocalFolder;
  $('changeFolderBtn').onclick = async () => { state.myDataId = ''; if (!state.localHandle) state.cacheNamespace = ''; localStorage.removeItem('atlasReader.myDataFolderId'); $('selectedFolder').textContent = ''; $('folderChoices').replaceChildren(); $('setupPanel').classList.remove('hidden'); $('folderPanel').classList.remove('hidden'); await showMyDataChoices(); };
  $('openPostBtn').onclick = () => { const ticker = $('tickerInput').value.trim(); const postId = $('postIdInput').value.trim(); if (!ticker || !postId) { showError('티커와 게시글 ID를 모두 입력하십시오.'); return; } setReaderRoute({ ticker, post: postId }, true); openPost(ticker, postId); };
  $('backToCategoryBtn').onclick = () => { if (!state.categoryContext) return; const context = state.categoryContext; setReaderRoute({ ticker: context.ticker, category: context.categoryId }); openCategory(context.ticker, context.categoryId); };
  $('clearCacheBtn').onclick = async () => { if (!window.confirm('이 브라우저에 저장된 게시글과 이미지 캐시를 모두 삭제하시겠습니까? 원본 Google Drive와 MyData 파일은 삭제되지 않습니다.')) return; await dbClear('cache'); await updateCacheStatus(); setMessage('브라우저 캐시를 삭제했습니다. 원본 파일은 그대로 유지됩니다.'); };
  const route = parseRoute(); if (route.ticker) $('tickerInput').value = route.ticker; if (route.postId) $('postIdInput').value = route.postId;
  if (state.clientId) $('clientIdInput').value = state.clientId;
  $('authState').textContent = '연결 전';
  // 데스크톱에서는 폴더 선택 API 감지 결과와 관계없이 로컬 연결 영역을 표시합니다.
  // API 미지원 시 버튼 클릭 단계에서 이유를 안내합니다. 모바일은 Drive를 기본 경로로 사용합니다.
  const isMobileDevice = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  if (isMobileDevice) {
    $('localFolderTools').classList.add('hidden');
  } else {
    $('localFolderTools').classList.remove('hidden');
    if (!window.isSecureContext) $('localFolderStatus').textContent = '로컬 폴더 연결은 HTTPS 페이지에서만 사용할 수 있습니다. 현재 보안 연결을 확인하십시오.';
    else if (typeof window.showDirectoryPicker !== 'function') $('localFolderStatus').textContent = '로컬 폴더 선택 기능을 감지하지 못했습니다. 버튼을 눌러 안내를 확인하거나 Google Drive를 사용하십시오.';
  }
  if (route.ticker && route.postId) setMessage('게시글 링크가 열렸습니다. 로컬 MyData 또는 Google Drive에서 읽습니다.');
  else if (route.ticker && route.categoryId) setMessage('카테고리 링크가 열렸습니다. 로컬 MyData 또는 Google Drive에서 읽습니다.');
  window.addEventListener('popstate', () => { const next = parseRoute(); if (next.ticker && next.postId) openPost(next.ticker, next.postId, { fromCategory: next.fromCategory }); else if (next.ticker && next.categoryId) openCategory(next.ticker, next.categoryId); });
  (async () => {
    await updateCacheStatus();
    try { if (navigator.storage?.persist) await navigator.storage.persist(); } catch {}
    const permission = await restoreLocalHandle();
    if (permission === 'granted') {
      $('changeLocalBtn').classList.remove('hidden'); $('authState').textContent = '로컬 연결';
      $('localState').textContent = `로컬 MyData 사용 가능 · ${state.localHandle.name}`;
      if (route.ticker) { activateReader('저장된 로컬 MyData 폴더를 확인했습니다.'); await openCurrentRoute(); }
      else { activateReader('저장된 로컬 MyData 폴더를 확인했습니다.'); $('manualOpen').classList.remove('hidden'); }
    } else if (permission === 'prompt') {
      $('changeLocalBtn').classList.remove('hidden'); $('allowLocalBtn').classList.remove('hidden');
      $('localState').textContent = `저장된 폴더 권한 확인 필요 · ${state.localHandle.name}`;
      if (route.ticker) { if (route.postId) await openPost(route.ticker, route.postId, { fromCategory: route.fromCategory }); else if (route.categoryId) await openCategory(route.ticker, route.categoryId); setMessage('캐시가 있으면 먼저 표시합니다. 최신 원본 확인을 위해 로컬 폴더 접근을 허용하거나 Google Drive에 연결하십시오.'); }
    } else if (route.ticker) {
      // Cache is still available on devices without a local folder; openPost/openCategory will use it first.
      if (route.postId) await openPost(route.ticker, route.postId, { fromCategory: route.fromCategory });
      else if (route.categoryId) await openCategory(route.ticker, route.categoryId);
    }
    if (permission !== 'granted' && state.clientId && state.myDataId && window.google?.accounts?.oauth2) {
      try { configureTokenClient(); state.tokenClient.requestAccessToken({ prompt: '' }); } catch (error) { console.info('Silent Drive reconnect unavailable; manual connection remains available.', error); }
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
