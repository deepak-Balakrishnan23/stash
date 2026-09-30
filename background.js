/* ═══════════════════════════════════════════════════════════════
   Stash — Background Service Worker
   ═══════════════════════════════════════════════════════════════ */

importScripts('db.js');   // stashGetBlob / stashDeleteBlob / stashSafeName

var STATE = {
  isRecording: false,
  isPaused:    false,
  isPending:   false,    // camera window opening, or recording handshake in flight
  startTime:   0,
  pausedDuration: 0,
  pauseStart:  0,
  recordingId: null,
  toolbarTabId: null,
  cameraWindowId: null,
  mode: null,            // 'screen' | 'tab' | 'camera'
  settings: {
    captureMode: 'tab',
    includeMic: true,
    includeSystemAudio: true,
    resolution: '1080p',
    outputFormat: 'mp4',   // MP4 is the default output
    saveTo: 'local',
    captureFormat: 'png'   // screenshot output: 'png' | 'pdf'
  }
};

var SETTING_VALUES = {
  captureMode:   ['screen', 'tab', 'camera'],
  includeMic:    [true, false],
  includeSystemAudio: [true, false],
  resolution:    ['720p', '1080p', '1440p', '2160p'],
  outputFormat:  ['mp4', 'webm'],
  saveTo:        ['local', 'cloud'],
  captureFormat: ['png', 'pdf']
};
var DRIVE_MIME = { mp4: 'video/mp4', webm: 'video/webm' };

// Messages a web-page context (in-page toolbar / area overlay) may send.
// Everything else must come from an extension page.
var PAGE_MESSAGES = ['PAUSE_RECORDING', 'RESUME_RECORDING', 'STOP_RECORDING', 'SCREENSHOT_AREA'];

/* ── Offscreen Document ─────────────────────────────────────── */

async function ensureOffscreen() {
  if (typeof chrome.runtime.getContexts === 'function') {
    var ctx = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL('offscreen/offscreen.html')]
    });
    if (ctx.length > 0) return;
  }
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen/offscreen.html',
      reasons: ['USER_MEDIA', 'DISPLAY_MEDIA', 'BLOBS'],
      justification: 'Media recording and image processing'
    });
  } catch (e) {
    if (e.message && e.message.includes('single offscreen')) return; // race-safe
    throw e;
  }
}

function sendToOffscreen(msg) {
  return new Promise(function(resolve) {
    chrome.runtime.sendMessage(Object.assign({}, msg, { target: 'offscreen' }), function(res) {
      resolve(chrome.runtime.lastError ? { error: chrome.runtime.lastError.message } : res);
    });
  });
}

/* ── Settings ───────────────────────────────────────────────── */

async function loadSettings() {
  var data = await chrome.storage.local.get(['settings', 'formatMigratedV2']);
  if (data.settings) Object.assign(STATE.settings, sanitizeSettings(data.settings));

  // One-time v2 migration: the old build defaulted to WebM and never offered a
  // working MP4 path. Promote existing users to the new MP4 default once.
  if (!data.formatMigratedV2) {
    STATE.settings.outputFormat = 'mp4';
    await chrome.storage.local.set({ settings: STATE.settings, formatMigratedV2: true });
  }

  return STATE.settings;
}

async function saveSettings(s) {
  Object.assign(STATE.settings, sanitizeSettings(s));
  await chrome.storage.local.set({ settings: STATE.settings });
  return STATE.settings;
}

// Keep only known keys with allowed values; anything else is dropped.
function sanitizeSettings(s) {
  var next = {};
  if (!s || typeof s !== 'object') return next;
  Object.keys(SETTING_VALUES).forEach(function(key) {
    if (SETTING_VALUES[key].indexOf(s[key]) !== -1) next[key] = s[key];
  });
  return next;
}

/* ── Recordings Library ─────────────────────────────────────── */

async function getRecordings() {
  return ((await chrome.storage.local.get('recordings')).recordings || []);
}

// All library writes go through here, one at a time, so a save and a
// delete (or cleanup) can't overwrite each other.
var recsQueue = Promise.resolve();
function updateRecordings(fn) {
  var next = recsQueue.then(async function() {
    var recs = fn(await getRecordings());
    await chrome.storage.local.set({ recordings: recs });
    return recs;
  });
  recsQueue = next.catch(function() {});
  return next;
}

function addRecording(meta) {
  return updateRecordings(function(recs) { return [meta].concat(recs); });
}

async function findRecording(id) {
  return (await getRecordings()).find(function(r) { return r.id === id; }) || null;
}

async function deleteRecording(id) {
  var recs = await updateRecordings(function(all) { return all.filter(function(r) { return r.id !== id; }); });
  try { await stashDeleteBlob(id); } catch (e) {}
  return recs;
}

/* ── Save / Download ────────────────────────────────────────── */
//
// All video downloads go through the offscreen document, which performs a
// real anchor-click download from a persistent context. This avoids the
// chrome.downloads + data:/blob: URL failures that previously produced the
// "Check Internet connection" error and silently dropped files.

function recordingFile(rec) {
  var fmt = DRIVE_MIME[rec.format] ? rec.format : 'webm';
  return { name: stashSafeName(rec.title) + '.' + fmt, mime: DRIVE_MIME[fmt] };
}

async function downloadRecording(rec) {
  var file = recordingFile(rec);
  var recordingId = rec.id, name = file.name;

  if (STATE.settings.saveTo === 'cloud') {
    return await uploadToDrive(recordingId, name, file.mime);
  }
  try {
    await ensureOffscreen();
    var r = await sendToOffscreen({ type: 'DOWNLOAD_FROM_IDB', recordingId: recordingId, filename: name });
    if (r && r.error) return { error: r.error };
    return { success: true };
  } catch (e) {
    return { error: e.message };
  }
}

// Chrome allows 2 captureVisibleTab calls per second; space every call out.
var lastCapture = 0;
async function captureTab(windowId) {
  var wait = lastCapture + 550 - Date.now();
  if (wait > 0) await new Promise(function(r) { setTimeout(r, wait); });
  lastCapture = Date.now();
  return chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
}

/* ── Screenshot delivery (PNG or high-quality PDF) ──────────── */
//
// The offscreen document crops/encodes and saves straight to Downloads.

async function saveShot(msg) {
  await ensureOffscreen();
  var r = await sendToOffscreen(Object.assign({ format: STATE.settings.captureFormat }, msg));
  return r && r.success ? { success: true } : { error: (r && r.error) || 'Screenshot failed' };
}

/* ── Google Drive (optional) ────────────────────────────────── */

async function getDriveToken() {
  var has = await new Promise(function(res) { chrome.permissions.contains({ permissions: ['identity'] }, res); });
  if (!has) throw new Error('Google Drive not connected. Enable it in Settings first.');
  return new Promise(function(resolve, reject) {
    chrome.identity.getAuthToken({ interactive: true }, function(tok) {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(tok);
    });
  });
}

// The offscreen document holds the Blob and uploads it directly (resumable
// upload, no base64 copy, no 64 MB message-size ceiling).
async function uploadToDrive(recordingId, filename, mimeType) {
  try {
    var token = await getDriveToken();
    await ensureOffscreen();
    var r = await sendToOffscreen({ type: 'UPLOAD_DRIVE', token: token, recordingId: recordingId, filename: filename, mimeType: mimeType });
    return r && r.success ? r : { success: false, error: (r && r.error) || 'Upload to Drive failed' };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

/* ── State Helpers ──────────────────────────────────────────── */

function resetState() {
  STATE.isRecording = false; STATE.isPaused = false; STATE.isPending = false;
  STATE.startTime = 0; STATE.pausedDuration = 0; STATE.pauseStart = 0;
  STATE.recordingId = null; STATE.toolbarTabId = null; STATE.cameraWindowId = null;
  STATE.mode = null;
  chrome.action.setBadgeText({ text: '' });
  clearRecLimit();
}

function getElapsed() {
  if (!STATE.isRecording) return 0;
  var e = Date.now() - STATE.startTime - STATE.pausedDuration;
  if (STATE.isPaused) e -= (Date.now() - STATE.pauseStart);
  return Math.max(0, e);
}

/* Stop the active tab/screen recording, save it, and reset. Reused by the
   STOP_RECORDING message and the long-recording notification. */
async function stopTabScreen() {
  if (!STATE.isRecording || STATE.mode === 'camera') return { error: 'Not recording' };
  var dur = getElapsed();
  var sr  = await sendToOffscreen({ type: 'STOP_RECORDING', recordingId: STATE.recordingId });
  if (!sr || sr.error) return { error: (sr && sr.error) || 'Failed to stop recording' };

  var saveTo = STATE.settings.saveTo;
  var meta = {
    id: STATE.recordingId, title: 'Recording ' + new Date().toLocaleString(),
    duration: dur, format: sr.actualFormat || STATE.settings.outputFormat,
    timestamp: Date.now(), size: sr.size || 0
  };
  var toolbarTabId = STATE.toolbarTabId;
  await addRecording(meta);
  if (toolbarTabId) chrome.tabs.sendMessage(toolbarTabId, { type: 'HIDE_TOOLBAR' }).catch(function() {});
  resetState();
  broadcastState();

  var saveResult = await downloadRecording(meta);
  if (saveResult && saveResult.error) return { error: saveResult.error, recording: meta, warning: sr.warning || null };
  return { success: true, recording: meta, warning: sr.warning || null, saveTo: saveTo };
}

/* ── Long-recording check-in ────────────────────────────────── */
var REC_LIMIT_NOTIF = 'stash-rec-limit';

function armRecLimitAlarm() {
  // Fire at 10 min, then every 10 min, so the user is never recording
  // unknowingly for a long time.
  chrome.alarms.create('recLimit', { delayInMinutes: 10, periodInMinutes: 10 });
}
function clearRecLimit() {
  chrome.alarms.clear('recLimit');
  chrome.notifications.clear(REC_LIMIT_NOTIF);
}

function warnLongRecording() {
  if (!STATE.isRecording) { clearRecLimit(); return; }
  var mins = Math.max(1, Math.round(getElapsed() / 60000));
  chrome.notifications.create(REC_LIMIT_NOTIF, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: 'Stash is still recording',
    message: 'You’ve been recording for about ' + mins + ' minutes. Keep going?',
    buttons: [{ title: 'Keep Recording' }, { title: 'Stop & Save' }],
    requireInteraction: true,
    priority: 2
  });
}

async function stopFromNotification() {
  if (!STATE.isRecording) return;
  if (STATE.mode === 'camera') {
    // The camera window owns its recorder — ask it to stop & save
    chrome.runtime.sendMessage({ type: 'CAMERA_STOP_REQUEST' }).catch(function() {});
  } else {
    await stopTabScreen();
  }
}

// Toolbar is injected on demand (activeTab from the popup click) instead of
// a content script on every site.
async function showToolbar(tabId) {
  try {
    await chrome.scripting.insertCSS({ target: { tabId: tabId }, files: ['content.css'] });
    await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tabId, stateMessage());
  } catch (e) { /* restricted page (chrome://, Web Store) — popup still controls it */ }
}

function stateMessage() {
  return {
    target: 'popup', type: 'STATE_UPDATE',
    isRecording: STATE.isRecording, isPaused: STATE.isPaused,
    elapsed: getElapsed(), mode: STATE.mode
  };
}

function broadcastState() {
  var message = stateMessage();
  chrome.runtime.sendMessage(message).catch(function() {});
  if (STATE.toolbarTabId) chrome.tabs.sendMessage(STATE.toolbarTabId, message).catch(function() {});
}

/* ── Message Router ─────────────────────────────────────────── */

function fromExtensionPage(sender) {
  return sender.id === chrome.runtime.id && !!sender.url && sender.url.startsWith(chrome.runtime.getURL(''));
}

chrome.runtime.onMessage.addListener(function(msg, sender, sendResponse) {
  if (!msg || msg.target === 'offscreen') return false;
  if (!fromExtensionPage(sender) && PAGE_MESSAGES.indexOf(msg.type) === -1) return false;
  handleMessage(msg, sender).then(sendResponse).catch(function(e) { sendResponse({ error: e.message }); });
  return true;
});

async function handleMessage(msg, sender) {
  switch (msg.type) {

  case 'GET_STATE':
    await loadSettings();
    return {
      isRecording: STATE.isRecording, isPaused: STATE.isPaused, settings: STATE.settings,
      elapsed: getElapsed(), mode: STATE.mode
    };

  case 'UPDATE_SETTINGS':
    return await saveSettings(msg.settings);

  case 'CHECK_DRIVE_AUTH':
    try { await getDriveToken(); return { connected: true }; }
    catch (e) { return { connected: false, error: e.message }; }

  /* ══ Recording ══════════════════════════════════════════════ */

  case 'START_RECORDING': {
    if (STATE.isRecording || STATE.isPending) return { error: 'Already recording' };
    await loadSettings();
    STATE.recordingId = 'rec_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);

    /* ── Camera → dedicated window ────────────────────────── */
    if (STATE.settings.captureMode === 'camera') {
      STATE.mode = 'camera';
      STATE.isPending = true;
      var win = await chrome.windows.create({
        url: chrome.runtime.getURL('camera.html'),
        type: 'popup', width: 760, height: 680, focused: true
      });
      STATE.cameraWindowId = win.id;
      return { success: true, pending: true, camera: true };
    }

    /* ── Tab / Screen → offscreen ─────────────────────────── */
    STATE.mode = STATE.settings.captureMode; // 'screen' | 'tab'
    await ensureOffscreen();
    STATE.startTime = Date.now(); STATE.pausedDuration = 0; STATE.pauseStart = 0;

    var streamId  = null;
    var targetTab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    STATE.toolbarTabId = targetTab && targetTab.id ? targetTab.id : null;

    if (STATE.settings.captureMode === 'tab' && targetTab) {
      streamId = await new Promise(function(res, rej) {
        chrome.tabCapture.getMediaStreamId({ targetTabId: targetTab.id }, function(id) {
          if (chrome.runtime.lastError) rej(new Error(chrome.runtime.lastError.message)); else res(id);
        });
      });
    }

    var r = await sendToOffscreen({ type: 'START_RECORDING', settings: STATE.settings, recordingId: STATE.recordingId, streamId: streamId });
    if (r && r.error) { STATE.recordingId = null; STATE.mode = null; return { error: r.error }; }

    STATE.isRecording = true; STATE.isPaused = false;
    chrome.action.setBadgeText({ text: 'REC' });
    chrome.action.setBadgeBackgroundColor({ color: '#e85d04' });
    armRecLimitAlarm();
    broadcastState();
    if (STATE.toolbarTabId) showToolbar(STATE.toolbarTabId);

    return { success: true, recordingId: STATE.recordingId, mode: STATE.mode, elapsed: 0,
             actualFormat: r.actualFormat || STATE.settings.outputFormat, warning: r.warning || null };
  }

  /* ── Camera window lifecycle ────────────────────────────── */

  case 'CAMERA_INIT':   // camera.html requesting its reserved id + settings
    return { recordingId: STATE.recordingId || ('cam_' + Date.now()), settings: STATE.settings };

  case 'CAMERA_STARTED':
    STATE.isRecording = true; STATE.isPaused = false; STATE.isPending = false;
    STATE.startTime = Date.now(); STATE.pausedDuration = 0; STATE.pauseStart = 0;
    chrome.action.setBadgeText({ text: 'CAM' });
    chrome.action.setBadgeBackgroundColor({ color: '#e85d04' });
    armRecLimitAlarm();
    broadcastState();
    return { success: true };

  case 'CAMERA_SAVED': {   // camera window finished writing its blob
    var cm = msg.recording || {};
    if (typeof cm.id !== 'string') return { error: 'Invalid recording' };
    await addRecording({ id: cm.id, title: String(cm.title || 'Camera'), duration: +cm.duration || 0,
                         format: DRIVE_MIME[cm.format] ? cm.format : 'webm', timestamp: Date.now(), size: +cm.size || 0 });
    return { success: true };
  }

  case 'CAMERA_STOPPED':
  case 'CAMERA_CANCELLED':
    resetState();
    broadcastState();
    return { success: true };

  case 'FOCUS_CAMERA':
    if (STATE.cameraWindowId != null) {
      try { await chrome.windows.update(STATE.cameraWindowId, { focused: true }); } catch (e) {}
    }
    return { success: true };

  /* ── Pause / Resume (tab/screen) ────────────────────────── */

  case 'PAUSE_RECORDING':
    if (!STATE.isRecording || STATE.isPaused || STATE.mode === 'camera') return { success: false };
    STATE.isPaused = true; STATE.pauseStart = Date.now();
    await sendToOffscreen({ type: 'PAUSE_RECORDING' });
    chrome.action.setBadgeText({ text: '❚❚' });
    broadcastState();
    return { success: true };

  case 'RESUME_RECORDING':
    if (!STATE.isRecording || !STATE.isPaused || STATE.mode === 'camera') return { success: false };
    STATE.pausedDuration += Date.now() - STATE.pauseStart;
    STATE.isPaused = false; STATE.pauseStart = 0;
    await sendToOffscreen({ type: 'RESUME_RECORDING' });
    chrome.action.setBadgeText({ text: 'REC' });
    broadcastState();
    return { success: true };

  /* ── Stop (tab/screen) ──────────────────────────────────── */

  case 'STOP_RECORDING': {
    if (!STATE.isRecording) return { error: 'Not recording' };
    if (STATE.mode === 'camera') return { error: 'Use the camera window to stop' };
    return await stopTabScreen();
  }

  // Metadata comes from our own library, never from the message
  case 'DOWNLOAD_RECORDING': {
    var dr = await findRecording(msg.recordingId);
    if (!dr) return { error: 'Recording not found' };
    await loadSettings();
    return await downloadRecording(dr);
  }

  case 'UPLOAD_TO_DRIVE': {
    var ur = await findRecording(msg.recordingId);
    if (!ur) return { error: 'Recording not found' };
    var uf = recordingFile(ur);
    return await uploadToDrive(ur.id, uf.name, uf.mime);
  }

  case 'GET_RECORDINGS':
    return await getRecordings();

  case 'DELETE_RECORDING':
    return await deleteRecording(msg.recordingId);

  /* ══ Screenshots ════════════════════════════════════════════ */

  case 'START_AREA_SELECT': {
    var sat = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    if (!sat || !sat.id) return { error: 'No tab' };
    await chrome.scripting.executeScript({
      target: { tabId: sat.id },
      func: function() {
        var old = document.getElementById('stash-area-overlay'); if (old) old.remove();
        var ov = document.createElement('div'); ov.id = 'stash-area-overlay';
        ov.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:rgba(0,0,0,0.3);';
        var bx = document.createElement('div');
        bx.style.cssText = 'position:absolute;border:2px dashed #e85d04;background:rgba(232,93,4,0.06);display:none;pointer-events:none;box-shadow:0 0 0 9999px rgba(0,0,0,0.35);';
        ov.appendChild(bx);
        var ht = document.createElement('div');
        ht.textContent = 'Drag to select · ESC to cancel';
        ht.style.cssText = 'position:fixed;top:16px;left:50%;transform:translateX(-50%);font:13px/1 -apple-system,sans-serif;color:#fff;background:rgba(0,0,0,0.75);padding:8px 18px;border-radius:6px;z-index:2147483647;pointer-events:none;';
        ov.appendChild(ht);
        var sx = 0, sy = 0, on = false;
        ov.addEventListener('mousedown', function(e) { sx = e.clientX; sy = e.clientY; on = true; bx.style.display = 'block'; bx.style.left = sx + 'px'; bx.style.top = sy + 'px'; bx.style.width = '0'; bx.style.height = '0'; ht.style.display = 'none'; e.preventDefault(); });
        ov.addEventListener('mousemove', function(e) { if (!on) return; var x = Math.min(e.clientX, sx), y = Math.min(e.clientY, sy); bx.style.left = x + 'px'; bx.style.top = y + 'px'; bx.style.width = Math.abs(e.clientX - sx) + 'px'; bx.style.height = Math.abs(e.clientY - sy) + 'px'; });
        ov.addEventListener('mouseup', function(e) { if (!on) return; on = false; var r = { x: Math.min(e.clientX, sx), y: Math.min(e.clientY, sy), w: Math.abs(e.clientX - sx), h: Math.abs(e.clientY - sy) }; ov.remove(); if (r.w > 5 && r.h > 5) { setTimeout(function() { chrome.runtime.sendMessage({ target: 'background', type: 'SCREENSHOT_AREA', rect: r, dpr: window.devicePixelRatio || 1 }); }, 200); } });
        document.addEventListener('keydown', function esc(e) { if (e.key === 'Escape') { ov.remove(); document.removeEventListener('keydown', esc); } });
        document.body.appendChild(ov);
      }
    });
    return { success: true };
  }

  case 'SCREENSHOT_VISIBLE': {
    await loadSettings();
    var vt = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    if (!vt) return { error: 'No tab' };
    try {
      var vd = await captureTab(vt.windowId);
      return await saveShot({ type: 'SAVE_SHOT', dataUrl: vd, filename: 'Screenshot_' + Date.now() });
    } catch (e) { return { error: e.message }; }
  }

  case 'SCREENSHOT_FULL': {
    await loadSettings();
    var ft = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    if (!ft) return { error: 'No tab' };
    var dm = (await chrome.scripting.executeScript({
      target: { tabId: ft.id },
      func: function() {
        // Hide the page scrollbar so it isn't baked into every captured slice
        var de = document.documentElement;
        de.dataset.stashSb = de.style.scrollbarWidth;
        de.style.scrollbarWidth = 'none';
        return { sh: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight),
                 vw: window.innerWidth, vh: Math.max(window.innerHeight, 1), sy: window.scrollY, dpr: window.devicePixelRatio || 1 };
      }
    }))[0].result;
    // ponytail: capped at Chrome's canvas limits (32767px tall, 268M px area);
    // taller pages are cut off. Tile into multiple images if that matters.
    dm.sh = Math.min(dm.sh, Math.floor(Math.min(32767, 268435456 / (dm.vw * dm.dpr)) / dm.dpr));

    try {
      await ensureOffscreen();
      await sendToOffscreen({ type: 'STITCH_BEGIN', width: Math.round(dm.vw * dm.dpr), height: Math.round(dm.sh * dm.dpr) });
      for (var y = 0; y < dm.sh; y += dm.vh) {
        await chrome.scripting.executeScript({ target: { tabId: ft.id }, func: function(s) { window.scrollTo(0, s); }, args: [y] });
        await new Promise(function(r) { setTimeout(r, 450); });
        var actualY = (await chrome.scripting.executeScript({ target: { tabId: ft.id }, func: function() { return window.scrollY; } }))[0].result;
        var part = await captureTab(ft.windowId);
        var ar = await sendToOffscreen({ type: 'STITCH_ADD', dataUrl: part, dy: Math.round(actualY * dm.dpr) });
        if (!ar || ar.error) throw new Error((ar && ar.error) || 'Stitch failed');
      }
      await restoreScroll();
      return await saveShot({ type: 'STITCH_SAVE', filename: 'Screenshot_Full_' + Date.now() });
    } catch (e) { await restoreScroll(); return { error: e.message }; }
    function restoreScroll() {
      return chrome.scripting.executeScript({ target: { tabId: ft.id }, func: function(s) {
        var de = document.documentElement;
        de.style.scrollbarWidth = de.dataset.stashSb || ''; delete de.dataset.stashSb;
        window.scrollTo(0, s);
      }, args: [dm.sy] }).catch(function() {});
    }
  }

  case 'SCREENSHOT_AREA': {
    await loadSettings();
    var at2 = sender.tab;
    if (!at2) return { error: 'No tab' };
    var rect = msg.rect || {}, dpr = msg.dpr;
    var nums = [rect.x, rect.y, rect.w, rect.h, dpr];
    if (!nums.every(Number.isFinite) || rect.w <= 0 || rect.h <= 0 || dpr <= 0 || dpr > 8)
      return { error: 'Invalid selection' };
    try {
      var fc = await captureTab(at2.windowId);
      return await saveShot({ type: 'SAVE_SHOT', dataUrl: fc, filename: 'Screenshot_Area_' + Date.now(),
        crop: { x: Math.round(rect.x * dpr), y: Math.round(rect.y * dpr), w: Math.round(rect.w * dpr), h: Math.round(rect.h * dpr) } });
    } catch (e) { return { error: e.message }; }
  }

  default: return {};
  }
}

/* ── Lifecycle listeners ────────────────────────────────────── */

// Camera window closed without a clean stop → reset state
chrome.windows.onRemoved.addListener(function(windowId) {
  if (STATE.cameraWindowId === windowId) { resetState(); broadcastState(); }
});

async function cleanupOldRecordings() {
  var CUT = Date.now() - (3 * 86400000);
  var stale = function(r) { return r.timestamp && r.timestamp < CUT; };
  var old = (await getRecordings()).filter(stale);
  if (old.length === 0) return;
  await updateRecordings(function(recs) { return recs.filter(function(r) { return !stale(r); }); });
  for (var i = 0; i < old.length; i++) { try { await stashDeleteBlob(old[i].id); } catch (e) {} }
}

chrome.runtime.onInstalled.addListener(async function() {
  await loadSettings();
  chrome.action.setBadgeText({ text: '' });
  chrome.alarms.create('dailyCleanup', { periodInMinutes: 1440 });
});

// Page reloads/navigations wipe the toolbar; put it back. Chrome keeps our
// activeTab access across same-origin navigations only, so on a new site the
// injection fails quietly and the popup remains the control surface.
chrome.tabs.onUpdated.addListener(function(tabId, info) {
  if (info.status === 'complete' && STATE.isRecording && tabId === STATE.toolbarTabId) showToolbar(tabId);
});

chrome.runtime.onStartup.addListener(function() { cleanupOldRecordings(); });

chrome.alarms.onAlarm.addListener(function(alarm) {
  if (alarm.name === 'dailyCleanup') cleanupOldRecordings();
  else if (alarm.name === 'recLimit') warnLongRecording();
});

chrome.notifications.onButtonClicked.addListener(function(id, btnIdx) {
  if (id !== REC_LIMIT_NOTIF) return;
  chrome.notifications.clear(REC_LIMIT_NOTIF);
  if (btnIdx === 1) stopFromNotification();   // "Stop & Save"
  // btnIdx 0 ("Keep Recording"): do nothing — the alarm re-fires in 10 min
});

chrome.notifications.onClicked.addListener(function(id) {
  if (id === REC_LIMIT_NOTIF) chrome.notifications.clear(REC_LIMIT_NOTIF);
});
