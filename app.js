'use strict';
(() => {
  const DRIVE_API = 'https://www.googleapis.com/drive/v3';
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
  const FOLDER_MIME = 'application/vnd.google-apps.folder';
  const $ = (id) => document.getElementById(id);
  const state = { token: null, tokenClient: null, tokenExpiry: 0, clientId: '', myDataId: '', objectUrls: [] };
  const localClientId = localStorage.getItem('atlasReader.googleClientId') || '';
  const defaultClientId = window.ATLAS_READER_CONFIG?.googleClientId || '';
  state.clientId = localClientId || (defaultClientId.includes('.apps.googleusercontent.com') ? defaultClientId : '');
  state.myDataId = localStorage.getItem('atlasReader.myDataFolderId') || '';
  $('clientIdInput').value = state.clientId;

  function setMessage(message, error = false) {
    $('setupMessage').textContent = message;
    $('setupMessage').classList.toggle('error', error);
  }
  function showLoading(message) {
    $('loadingText').textContent = message || '게시글을 불러오는 중입니다.';
    $('loading').classList.remove('hidden');
    $('errorPanel').classList.add('hidden');
    $('postView').classList.add('hidden');
  }
  function showError(message) {
    $('loading').classList.add('hidden');
    $('postView').classList.add('hidden');
    $('errorPanel').textContent = message;
    $('errorPanel').classList.remove('hidden');
  }
  function releaseObjectUrls() {
    for (const url of state.objectUrls) URL.revokeObjectURL(url);
    state.objectUrls = [];
  }
  function parseRoute() {
    const params = new URLSearchParams(location.search);
    return { ticker: params.get('ticker') || '', postId: params.get('post') || params.get('post_id') || '' };
  }
  function cleanQueryText(value) {
    return String(value || '').replace(/[\\']/g, '\\$&');
  }
  async function driveRequest(path, params = {}, media = false) {
    if (!state.token) throw new Error('Google Drive에 먼저 연결하십시오.');
    const url = new URL(DRIVE_API + path);
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) url.searchParams.set(key, value);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${state.token}` }, cache: 'no-store' });
    if (response.status === 401) { state.token = null; $('authState').textContent = '인증 만료'; throw new Error('Google 인증이 만료되었습니다. Google Drive에 다시 연결하십시오.'); }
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
    state.myDataId = folder.id;
    localStorage.setItem('atlasReader.myDataFolderId', folder.id);
    $('selectedFolder').textContent = `연결된 MyData: ${folder.name} · ID ${folder.id}`;
    $('folderChoices').replaceChildren();
    $('sourceLabel').textContent = `Google Drive · ${folder.name}`;
    $('setupPanel').classList.add('hidden'); $('readerPanel').classList.remove('hidden');
    setMessage('MyData 폴더가 연결되었습니다. 이제 게시글을 열 수 있습니다.');
    const route = parseRoute();
    if (route.ticker && route.postId) await openPost(route.ticker, route.postId);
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
        $('signInBtn').classList.add('hidden'); $('signOutBtn').classList.remove('hidden');
        $('folderPanel').classList.remove('hidden'); $('clientConfig').classList.add('hidden');
        $('setupPanel').classList.remove('hidden'); $('readerPanel').classList.remove('hidden');
        setMessage('Google Drive에 읽기 전용으로 연결되었습니다.');
        if (state.myDataId) {
          try {
            const meta = await driveRequest(`/files/${encodeURIComponent(state.myDataId)}`, { fields: 'id,name,mimeType' });
            if (meta.mimeType !== FOLDER_MIME) throw new Error('저장된 MyData 경로가 폴더가 아닙니다. 다시 선택하십시오.');
            $('selectedFolder').textContent = `연결된 MyData: ${meta.name} · ID ${meta.id}`;
            $('sourceLabel').textContent = `Google Drive · ${meta.name}`;
            $('setupPanel').classList.add('hidden');
            const route = parseRoute();
            if (route.ticker && route.postId) await openPost(route.ticker, route.postId);
            else $('manualOpen').classList.remove('hidden');
          } catch (error) { state.myDataId = ''; localStorage.removeItem('atlasReader.myDataFolderId'); setMessage(error.message, true); }
        }
      }
    });
  }
  async function signIn() {
    try {
      if (!state.clientId) throw new Error('Google OAuth 웹 클라이언트 ID를 먼저 입력하십시오.');
      if (!window.google?.accounts?.oauth2) { setMessage('Google 인증 라이브러리 로딩을 기다리는 중입니다. 잠시 후 다시 누르십시오.'); return; }
      configureTokenClient();
      state.tokenClient.requestAccessToken({ prompt: 'select_account' });
    } catch (error) { setMessage(error.message, true); }
  }
  function signOut() {
    if (state.token && window.google?.accounts?.oauth2?.revoke) google.accounts.oauth2.revoke(state.token, () => {});
    state.token = null; state.tokenClient = null; releaseObjectUrls();
    $('authState').textContent = '연결 전'; $('signInBtn').classList.remove('hidden'); $('signOutBtn').classList.add('hidden');
    $('clientConfig').classList.remove('hidden'); $('folderPanel').classList.add('hidden'); $('readerPanel').classList.add('hidden');
    $('setupPanel').classList.remove('hidden'); setMessage('Google Drive 연결이 해제되었습니다.');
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
  async function loadPostData(ticker, postId) {
    const normalizedTicker = String(ticker || '').toUpperCase();
    if (normalizedTicker !== 'MYBOARD' && !/^[A-Z0-9][A-Z0-9.-]{0,14}$/.test(normalizedTicker)) throw new Error('티커 형식이 올바르지 않습니다.');
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(postId || ''))) throw new Error('게시글 ID 형식이 올바르지 않습니다.');
    const boardRoot = await uniqueChild(state.myDataId, 'MyData_Boards', FOLDER_MIME);
    const boardFolderName = normalizedTicker === 'MYBOARD' || ticker === '__MYBOARD__' ? 'MyBoard' : normalizedTicker;
    const boardFolder = await uniqueChild(boardRoot.id, boardFolderName, FOLDER_MIME);
    const boardFile = await uniqueChild(boardFolder.id, 'board.json');
    const boardDoc = JSON.parse(await fileText(boardFile.id));
    const entry = (boardDoc.post_index || []).find(item => item.id === postId);
    if (!entry) {
      const legacyPost = (boardDoc.state?.posts || []).find(item => item.id === postId);
      if (legacyPost) return { post: legacyPost, boardDoc, boardFolderName, postFolderId: null, legacy: true };
      throw new Error('게시글을 찾을 수 없습니다. 게시글 ID 또는 티커를 확인하십시오.');
    }
    const parts = safePostPath(entry.path);
    let folderId = boardFolder.id;
    for (const part of parts.slice(0, -1)) folderId = (await uniqueChild(folderId, part, FOLDER_MIME)).id;
    const postFile = await uniqueChild(folderId, parts.at(-1));
    const post = JSON.parse(await fileText(postFile.id));
    if (post.id !== postId) throw new Error('게시글 ID가 파일 내용과 일치하지 않습니다.');
    return { post, boardDoc, boardFolderName, postFolderId: folderId, legacy: false };
  }
  async function loadImages(post, postFolderId, legacy) {
    const urls = [];
    for (const item of (post.images || [])) {
      if (typeof item === 'string' && item.startsWith('data:image/')) { urls.push(item); continue; }
      if (!postFolderId || typeof item !== 'string') { urls.push(''); continue; }
      let imageParentId = postFolderId, imageName = item;
      if (item.startsWith('images/')) {
        imageName = item.slice('images/'.length);
        try { imageParentId = (await uniqueChild(postFolderId, 'images', FOLDER_MIME)).id; } catch { urls.push(''); continue; }
      }
      if (!/^(?:image_)?[a-f0-9]{64}\.(?:png|jpg|gif|webp|bmp|tiff|avif)$/i.test(imageName)) { urls.push(''); continue; }
      try {
        const file = await uniqueChild(imageParentId, imageName);
        const blob = await fileBlob(file.id); const url = URL.createObjectURL(blob); state.objectUrls.push(url); urls.push(url);
      } catch { urls.push(''); }
    }
    return urls;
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
    $('postView').classList.remove('hidden'); $('loading').classList.add('hidden'); $('errorPanel').classList.add('hidden'); $('manualOpen').classList.add('hidden');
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
  async function openPost(ticker, postId) {
    if (!state.token) { setMessage('Google Drive에 연결한 뒤 게시글을 열 수 있습니다.'); return; }
    if (!state.myDataId) { $('folderPanel').classList.remove('hidden'); await showMyDataChoices(); return; }
    try {
      releaseObjectUrls(); showLoading(`${ticker} 게시글 데이터를 Google Drive에서 읽고 있습니다.`);
      const loaded = await loadPostData(ticker, postId);
      const imageUrls = await loadImages(loaded.post, loaded.postFolderId, loaded.legacy);
      renderPost(loaded.post, loaded.boardDoc, loaded.boardFolderName, imageUrls);
      $('sourceLabel').textContent = `Google Drive · ${loaded.boardFolderName} · 읽기 전용`;
    } catch (error) { showError(error.message || String(error)); }
  }
  $('saveClientIdBtn').onclick = () => {
    const value = $('clientIdInput').value.trim();
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(value)) { setMessage('올바른 Google OAuth 클라이언트 ID 형식이 아닙니다.', true); return; }
    state.clientId = value; localStorage.setItem('atlasReader.googleClientId', value); setMessage('OAuth 클라이언트 ID를 이 브라우저에 저장했습니다. 이제 Google Drive에 연결하십시오.');
  };
  $('signInBtn').onclick = signIn; $('signOutBtn').onclick = signOut;
  $('findFoldersBtn').onclick = showMyDataChoices;
  $('changeFolderBtn').onclick = async () => { state.myDataId = ''; localStorage.removeItem('atlasReader.myDataFolderId'); $('selectedFolder').textContent = ''; $('folderChoices').replaceChildren(); $('setupPanel').classList.remove('hidden'); $('folderPanel').classList.remove('hidden'); $('postView').classList.add('hidden'); await showMyDataChoices(); };
  $('openPostBtn').onclick = () => { const ticker = $('tickerInput').value.trim(); const postId = $('postIdInput').value.trim(); if (!ticker || !postId) { showError('티커와 게시글 ID를 모두 입력하십시오.'); return; } const params = new URLSearchParams({ ticker, post: postId }); history.replaceState(null, '', `${location.pathname}?${params}`); openPost(ticker, postId); };
  const route = parseRoute(); if (route.ticker) $('tickerInput').value = route.ticker; if (route.postId) $('postIdInput').value = route.postId;
  if (state.clientId) $('clientIdInput').value = state.clientId;
  $('authState').textContent = '연결 전';
  if (route.ticker && route.postId) setMessage('게시글 링크가 열렸습니다. Google Drive 연결 후 내용을 표시합니다.');
})();
