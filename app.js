const APP_VERSION = '1.3.2';
let intervalMs = 4000;

const pickerEl = document.getElementById('picker');
const stageEl = document.getElementById('stage');
const filesEl = document.getElementById('files');
const photoEl = document.getElementById('photo');
const counterEl = document.getElementById('counter');
const hudEl = document.getElementById('hud');
const playPauseBtn = document.getElementById('playpause');
const wakeStatusEl = document.getElementById('wakelock-status');
const installBtn = document.getElementById('install');

let selectedFiles = []; // {file, thumbUrl}

const log = () => {};
const dumpState = () => {};

let urls = [];
let index = 0;
let timer = null;
let playing = false;
let wakeLock = null;
let hudTimer = null;

// --- スリープ防止 (Wake Lock) ---
async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) {
    wakeStatusEl.textContent = 'スリープ防止: 非対応ブラウザ';
    return;
  }
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    log('wakeLock: 取得成功');
    wakeStatusEl.textContent = 'スリープ防止: ON';
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
      if (playing && document.visibilityState === 'visible') {
        wakeStatusEl.textContent = 'スリープ防止: OFF';
      }
    });
  } catch (err) {
    wakeStatusEl.textContent = 'スリープ防止: 取得失敗';
    log('wakeLock: 取得失敗 ' + err.message);
  }
}

async function releaseWakeLock() {
  if (wakeLock) {
    try { await wakeLock.release(); } catch (_) { /* already released */ }
    wakeLock = null;
  }
  wakeStatusEl.textContent = 'スリープ防止: OFF';
}

// Wake Lockはタブが隠れると自動解除されるので、戻ってきたら取り直す
document.addEventListener('visibilitychange', () => {
  log('visibility: ' + document.visibilityState);
  if (playing && document.visibilityState === 'visible' && !wakeLock) {
    acquireWakeLock();
  }
});

// --- スライドショー ---
function show(i) {
  if (!urls.length) return;
  index = (i + urls.length) % urls.length;
  photoEl.src = urls[index];
  counterEl.textContent = `${index + 1} / ${urls.length}`;
  // 次の写真を先読み
  const nextImg = new Image();
  nextImg.src = urls[(index + 1) % urls.length];
}

function schedule() {
  clearTimeout(timer);
  if (playing && urls.length > 1) {
    timer = setTimeout(() => { show(index + 1); schedule(); }, intervalMs);
  }
}

function setPlaying(value) {
  playing = value;
  playPauseBtn.textContent = playing ? '⏸' : '▶';
  playPauseBtn.setAttribute('aria-label', playing ? '一時停止' : '再生');
  if (playing) {
    acquireWakeLock();
    schedule();
  } else {
    clearTimeout(timer);
    releaseWakeLock();
  }
}

function startSlideshow() {
  log(`startSlideshow: selected=${selectedFiles.length}`);
  if (!selectedFiles.length) { log('startSlideshow: 写真なしで中止'); return; }
  urls.forEach((u) => URL.revokeObjectURL(u));
  urls = selectedFiles.map((s) => URL.createObjectURL(s.file));
  try { history.pushState({ slideshow: true }, ''); } catch (_) {}
  pickerEl.hidden = true;
  stageEl.hidden = false;
  show(0);
  setPlaying(true);
  showHud();
  // 自動では全画面化しない: WebViewでは全画面化に成功すると
  // visibility=hidden になり Wake Lock が外れてスリープ防止が効かなくなる。
  // 全画面はHUDのボタンで手動のみ。
  dumpState('再生開始後');
}


// --- 選択の永続化 (IndexedDB) ---
// 写真は端末内のIndexedDBにだけ保存する。サーバーには送らない。
function openDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) { reject(new Error('IndexedDB非対応')); return; }
    const req = indexedDB.open('slideshow-db', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('photos', { keyPath: 'id', autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbOp(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('photos', mode);
      const req = fn(tx.objectStore('photos'));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB中断'));
    });
  } finally { db.close(); }
}
const idbAdd = (rec) => idbOp('readwrite', (s) => s.add(rec));
const idbPut = (rec) => idbOp('readwrite', (s) => s.put(rec));
const idbDelete = (id) => idbOp('readwrite', (s) => s.delete(id));
const idbClear = () => idbOp('readwrite', (s) => s.clear());
const idbAll = () => idbOp('readonly', (s) => s.getAll());

// サムネイルは原寸を縮小表示すると再表示のたびに原寸デコードが走るため、
// 長辺320pxのJPEGを生成してIndexedDBに一緒に保存し、それを表示する。
async function makeThumb(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, 320 / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
    bmp.close();
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));
  } catch (_) {
    return null;
  }
}

async function restoreSelection() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      const persisted = await navigator.storage.persist();
      log('storage.persist: ' + persisted);
    }
    const records = (await idbAll()) || [];
    records.sort((a, b) => a.id - b.id);
    for (const rec of records) {
      const file = new File([rec.blob], rec.name, { type: rec.type, lastModified: rec.lastModified });
      selectedFiles.push({ id: rec.id, file, thumbUrl: URL.createObjectURL(rec.thumb || file) });
    }
    log(`IndexedDBから復元: ${records.length}枚`);
    renderSelection();
    // サムネイル未保存の既存写真は一度だけ生成して保存し、表示も差し替える
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (rec.thumb) continue;
      const thumb = await makeThumb(rec.blob);
      if (!thumb) continue;
      try { await idbPut({ ...rec, thumb }); } catch (_) { /* 保存失敗でも表示は差し替える */ }
      const entry = selectedFiles.find((s) => s.id === rec.id);
      if (entry) {
        URL.revokeObjectURL(entry.thumbUrl);
        entry.thumbUrl = URL.createObjectURL(thumb);
        renderSelection();
      }
    }
  } catch (err) {
    log('IndexedDB復元失敗: ' + err.message);
  }
  renderSelection();
}

const selectedCountEl = document.getElementById('selected-count');
const thumbsEl = document.getElementById('thumbs');
const startBtn = document.getElementById('start');
const clearBtn = document.getElementById('clear');
const pickLabel = document.getElementById('pick-label');

function renderSelection() {
  selectedCountEl.textContent = `選択中: ${selectedFiles.length}枚`;
  startBtn.disabled = selectedFiles.length === 0;
  clearBtn.hidden = selectedFiles.length === 0;
  pickLabel.textContent = selectedFiles.length ? '写真を追加' : '写真を選ぶ';
  thumbsEl.innerHTML = '';
  selectedFiles.forEach((s, i) => {
    const div = document.createElement('div');
    div.className = 'thumb';
    const img = document.createElement('img');
    img.src = s.thumbUrl;
    img.alt = s.file.name;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '×';
    btn.setAttribute('aria-label', 'この写真を外す');
    btn.addEventListener('click', async () => {
      URL.revokeObjectURL(s.thumbUrl);
      selectedFiles.splice(i, 1);
      renderSelection();
      if (s.id != null) {
        try { await idbDelete(s.id); log('IndexedDBから削除: ' + s.file.name); }
        catch (err) { log('IndexedDB削除失敗: ' + err.message); }
      }
    });
    div.append(img, btn);
    thumbsEl.append(div);
  });
}

filesEl.addEventListener('change', async () => {
  log(`files change: ${filesEl.files.length}件`);
  await restorePromise;
  const files = [...filesEl.files].filter((f) => f.type.startsWith('image/'));
  filesEl.value = '';
  if (!files.length) return;
  const wasEmpty = selectedFiles.length === 0;
  for (const f of files) {
    const dup = selectedFiles.some((s) =>
      s.file.name === f.name && s.file.size === f.size && s.file.lastModified === f.lastModified);
    if (!dup) {
      const thumb = await makeThumb(f);
      const entry = { id: null, file: f, thumbUrl: URL.createObjectURL(thumb || f) };
      selectedFiles.push(entry);
      renderSelection();
      try {
        entry.id = await idbAdd({ name: f.name, type: f.type, size: f.size, lastModified: f.lastModified, blob: f, thumb });
        log('IndexedDBに保存: ' + f.name);
      } catch (err) {
        log('IndexedDB保存失敗（容量不足の可能性）: ' + err.message);
      }
    }
  }
  renderSelection();
  // 複数選択できた場合はそのまま再生開始。1枚だけ返ってきた環境では
  // 追加選択できるよう選択画面に留まる。
  if (wasEmpty && files.length >= 2) startSlideshow();
});

startBtn.addEventListener('click', async () => { log('再生開始ボタン'); await restorePromise; startSlideshow(); });
clearBtn.addEventListener('click', async () => {
  await restorePromise;
  selectedFiles.forEach((s) => URL.revokeObjectURL(s.thumbUrl));
  selectedFiles = [];
  renderSelection();
  try { await idbClear(); log('IndexedDBをクリア'); }
  catch (err) { log('IndexedDBクリア失敗: ' + err.message); }
});
const restorePromise = restoreSelection();
log('起動: ' + navigator.userAgent);
dumpState('起動時');

document.querySelectorAll('[data-interval]').forEach((btn) => {
  btn.addEventListener('click', () => {
    intervalMs = Number(btn.dataset.interval);
    document.querySelectorAll('[data-interval]').forEach((b) => b.classList.toggle('active', b === btn));
    schedule();
  });
});

photoEl.addEventListener('error', () => { if (urls.length > 1) { show(index + 1); schedule(); } });

// --- 操作 ---
function showHud() {
  hudEl.classList.remove('faded');
  clearTimeout(hudTimer);
  hudTimer = setTimeout(() => hudEl.classList.add('faded'), 3000);
}

stageEl.addEventListener('click', (e) => {
  if (e.target.closest('#hud') || e.target.closest('button') || Date.now() - lastSwipeAt < 400) return;
  const x = e.clientX / innerWidth;
  if (x < 0.25) { show(index - 1); schedule(); }
  else if (x > 0.75) { show(index + 1); schedule(); }
  else setPlaying(!playing);
  showHud();
});

document.getElementById('prev').addEventListener('click', () => { show(index - 1); schedule(); showHud(); });
document.getElementById('next').addEventListener('click', () => { show(index + 1); schedule(); showHud(); });
playPauseBtn.addEventListener('click', () => { setPlaying(!playing); showHud(); });

// 全画面ボタン（PWA本体のみ。スペース版には入れない:
// MuseアプリのWebViewでは全画面化でvisibility=hiddenになり無反応化したため）
const fullscreenBtn = document.getElementById('fullscreen');
if (!document.fullscreenEnabled || !stageEl.requestFullscreen) {
  fullscreenBtn.hidden = true;
  log('fullscreen: 非対応のためボタン非表示');
}
fullscreenBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  log('全画面ボタン');
  if (document.fullscreenElement) {
    document.exitFullscreen()
      .then(() => log('fullscreen: 解除成功'))
      .catch((err) => log('fullscreen: 解除失敗 ' + err.message));
  } else {
    stageEl.requestFullscreen()
      .then(() => log('fullscreen: 成功'))
      .catch((err) => log('fullscreen: 失敗 ' + err.message));
  }
  showHud();
});
document.addEventListener('fullscreenchange', () => {
  if (playing && document.visibilityState === 'visible' && !wakeLock) acquireWakeLock();
});

let suppressPop = false;
function backToPicker() {
  log('backToPicker: 開始');
  setPlaying(false);
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  stageEl.hidden = true;
  pickerEl.hidden = false;
  renderSelection();
  log('backToPicker: 完了');
  setTimeout(() => dumpState('戻った直後'), 300);
}
document.getElementById('back').addEventListener('click', (e) => {
  e.stopPropagation();
  log('戻るボタン');
  backToPicker();
  if (history.state && history.state.slideshow) {
    suppressPop = true;
    history.back();
  }
});
addEventListener('popstate', () => {
  log(`popstate: suppress=${suppressPop} stage.hidden=${stageEl.hidden}`);
  if (suppressPop) { suppressPop = false; return; }
  if (!stageEl.hidden) backToPicker();
});

let touchStartX = null;
let lastSwipeAt = 0;
stageEl.addEventListener('touchstart', (e) => { touchStartX = e.changedTouches[0].clientX; }, { passive: true });
stageEl.addEventListener('touchend', (e) => {
  if (touchStartX === null) return;
  const dx = e.changedTouches[0].clientX - touchStartX;
  touchStartX = null;
  if (Math.abs(dx) > 50) {
    lastSwipeAt = Date.now();
    show(index + (dx < 0 ? 1 : -1));
    schedule();
    showHud();
  }
}, { passive: true });

addEventListener('keydown', (e) => {
  if (stageEl.hidden) return;
  if (e.key === 'ArrowRight') { show(index + 1); schedule(); }
  else if (e.key === 'ArrowLeft') { show(index - 1); schedule(); }
  else if (e.key === ' ') { e.preventDefault(); setPlaying(!playing); }
  showHud();
});

// --- PWAインストール ---
let deferredPrompt = null;
addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  installBtn.hidden = false;
});
installBtn.addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  installBtn.hidden = true;
});

document.getElementById('version').textContent = 'バージョン ' + APP_VERSION;
document.getElementById('update-reload').addEventListener('click', () => location.reload());

if ('serviceWorker' in navigator) {
  // updateViaCache:'none' で sw.js の更新チェックがHTTPキャッシュ
  // (GitHub Pagesはmax-age=600) に阻まれないようにする
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
    const showUpdate = () => { document.getElementById('update-banner').hidden = false; };
    // 起動時と画面復帰時に新版チェック
    reg.update().catch(() => {});
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        // 既存版が動いている状態で新版が入ったら更新通知（初回インストールでは出さない）
        if (worker.state === 'installed' && navigator.serviceWorker.controller) showUpdate();
      });
    });
  }).catch((err) => console.warn('SW failed:', err));
}
