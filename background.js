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
    captureFormat: 'png',  // direct-save screenshot output: 'png' | 'pdf'
    afterShot: 'editor',   // 'editor' | 'save' (straight to Downloads)
    webcam: false,         // webcam bubble in the recorded tab
    clickFx: false,        // highlight clicks in the recorded tab
    countdown: true,
    keepDays: '30'         // Library retention; '0' keeps everything
  }
};

var SETTING_VALUES = {
  captureMode:   ['screen', 'tab', 'camera'],
  includeMic:    [true, false],
  includeSystemAudio: [true, false],
  resolution:    ['720p', '1080p', '1440p', '2160p'],
  outputFormat:  ['mp4', 'webm'],
  saveTo:        ['local', 'cloud'],
  captureFormat: ['png', 'pdf'],
  afterShot:     ['editor', 'save'],
  webcam:        [true, false],
  clickFx:       [true, false],
  countdown:     [true, false],
  keepDays:      ['3', '30', '0']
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
  if (rec.kind === 'shot') return { name: stashSafeName(rec.title) + '.png', mime: 'image/png' };
  var fmt = DRIVE_MIME[rec.format] ? rec.format : 'webm';
  return { name: stashSafeName(rec.title) + '.' + fmt, mime: DRIVE_MIME[fmt] };
}

async function downloadRecording(rec) {
  var file = recordingFile(rec);
  var recordingId = rec.id, name = file.name;

  if (STATE.settings.saveTo === 'cloud' && rec.kind !== 'shot') {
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

/* ── Screenshot delivery ────────────────────────────────────── */
//
// The offscreen document crops/encodes and stores the image in the Library;
// it then opens in the editor, or downloads directly if the user prefers.

async function saveShot(msg) {
  await ensureOffscreen();
  var now = new Date(), s = STATE.settings, direct = s.afterShot === 'save';
  var id = 'shot_' + now.getTime() + '_' + Math.random().toString(36).slice(2, 8);
  var title = 'Screenshot ' + now.toLocaleString();
  var r = await sendToOffscreen(Object.assign({ id: id, filename: stashSafeName(title), download: direct ? s.captureFormat : null }, msg));
  if (!r || !r.success) return { error: (r && r.error) || 'Screenshot failed' };
  await addRecording({ id: id, kind: 'shot', title: title, format: 'png', timestamp: now.getTime(), size: r.size, thumb: r.thumb });
  if (!direct) await chrome.tabs.create({ url: chrome.runtime.getURL('view.html?id=' + id) });
  return { success: true };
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
var stopping = false;
async function stopTabScreen() {
  if (!STATE.isRecording || STATE.mode === 'camera') return { error: 'Not recording' };
  if (stopping) return { error: 'Already saving' };
  stopping = true;
  try { return await saveTabScreen(); } finally { stopping = false; }
}

async function saveTabScreen() {
  var dur = getElapsed();
  var sr  = await sendToOffscreen({ type: 'STOP_RECORDING', recordingId: STATE.recordingId });
  if (!sr || sr.error) return { error: (sr && sr.error) || 'Failed to stop recording' };

  var saveTo = STATE.settings.saveTo;
  var meta = {
    id: STATE.recordingId, title: 'Recording ' + new Date().toLocaleString(),
    duration: dur, format: sr.actualFormat || STATE.settings.outputFormat,
    timestamp: Date.now(), size: sr.size || 0, thumb: sr.thumb || ''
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
    await chrome.scripting.insertCSS({ target: { tabId: tabId }, files: ['draw.css', 'content.css'] });
    await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['draw.js', 'content.js'] });
    await chrome.tabs.sendMessage(tabId, stateMessage());
  } catch (e) { /* restricted page (chrome://, Web Store) — popup still controls it */ }
}

function stateMessage() {
  return {
    target: 'popup', type: 'STATE_UPDATE',
    isRecording: STATE.isRecording, isPaused: STATE.isPaused,
    elapsed: getElapsed(), mode: STATE.mode,
    webcam: STATE.settings.webcam, clickFx: STATE.settings.clickFx
  };
}

function broadcastState() {
  var message = stateMessage();
  chrome.runtime.sendMessage(message).catch(function() {});
  if (STATE.toolbarTabId) chrome.tabs.sendMessage(STATE.toolbarTabId, message).catch(function() {});
}

/* ── Start a recording ──────────────────────────────────────── */

async function activeTab() {
  return (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
}

async function startRecording(tabId, access) {
  if (STATE.isRecording || STATE.isPending) return { error: 'Already recording' };
  STATE.isPending = true;
  try {
    await loadSettings();
    var r = STATE.settings.captureMode === 'camera' ? await openCameraWindow() : await recordTabOrScreen(tabId, access);
    if (r.error || r.permit) resetState();
    return r;
  } catch (e) {
    resetState();
    return { error: e.message };
  }
}

function newRecordingId() { return 'rec_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8); }

async function openCameraWindow() {
  STATE.recordingId = newRecordingId();
  STATE.mode = 'camera';
  var win = await chrome.windows.create({
    url: chrome.runtime.getURL('camera.html'),
    type: 'popup', width: 760, height: 680, focused: true
  });
  STATE.cameraWindowId = win.id;
  return { success: true, pending: true, camera: true };
}

async function recordTabOrScreen(tabId, access) {
  var s = STATE.settings;
  if (!tabId) { var tab = await activeTab(); tabId = tab && tab.id; }
  await ensureOffscreen();

  // The offscreen recorder can't show Chrome's permission prompt, so ask on a
  // visible page first; permit.html then restarts this for the same tab.
  // "Allow this time" ends when that page closes, so check again after it has.
  if (access !== 'skip') {
    if (access === 'granted') await new Promise(function(r) { setTimeout(r, 500); });
    var perms = await sendToOffscreen({ type: 'MEDIA_PERMS' }) || {};
    var ask = (s.includeMic && perms.microphone === 'prompt' ? '&audio=1' : '') + (s.webcam && perms.camera === 'prompt' ? '&video=1' : '');
    if (ask) {
      await chrome.windows.create({ url: chrome.runtime.getURL('permit.html?tab=' + (tabId || 0) + ask + (access === 'granted' ? '&again=1' : '')), type: 'popup', width: 520, height: 440, focused: true });
      return { success: true, pending: true, permit: true };
    }
  }

  STATE.recordingId = newRecordingId();
  STATE.mode = s.captureMode; // 'screen' | 'tab'
  STATE.toolbarTabId = tabId || null;

  var streamId = null;
  if (s.captureMode === 'tab' && tabId) {
    streamId = await new Promise(function(res, rej) {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, function(id) {
        if (chrome.runtime.lastError) rej(new Error(chrome.runtime.lastError.message)); else res(id);
      });
    });
  }

  // Acquire everything first (the screen picker can take a while), then count down
  var r = await sendToOffscreen({ type: 'START_RECORDING', settings: s, streamId: streamId });
  if (!r || r.error) return { error: (r && r.error) || 'Could not start recording' };
  if (s.countdown) await countdown(tabId);
  var begun = await sendToOffscreen({ type: 'BEGIN_RECORDING' });
  if (!begun || begun.error) return { error: (begun && begun.error) || 'Could not start recording' };

  STATE.startTime = Date.now(); STATE.pausedDuration = 0; STATE.pauseStart = 0;
  STATE.isRecording = true; STATE.isPaused = false; STATE.isPending = false;
  chrome.action.setBadgeText({ text: 'REC' });
  chrome.action.setBadgeBackgroundColor({ color: '#E5484D' });
  armRecLimitAlarm();
  broadcastState();
  if (tabId) showToolbar(tabId);

  return { success: true, recordingId: STATE.recordingId, mode: STATE.mode, elapsed: 0,
           actualFormat: r.actualFormat || s.outputFormat, warning: r.warning || null };
}

// 3-2-1 on the badge, and over the page where Stash may draw
async function countdown(tabId) {
  chrome.action.setBadgeBackgroundColor({ color: '#5B6EF5' });
  for (var n = 3; n >= 0; n--) {
    chrome.action.setBadgeText({ text: n ? String(n) : '' });
    var drawn = tabId ? chrome.scripting.executeScript({ target: { tabId: tabId }, injectImmediately: true, func: drawCount, args: [n] }).catch(function() {}) : null;
    if (n) await new Promise(function(r) { setTimeout(r, 1000); });
    else await drawn;   // number is off the page before the first frame
  }
}

// Runs in the page
function drawCount(n) {
  var el = document.getElementById('stash-count');
  if (!n) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div'); el.id = 'stash-count';
    el.style.cssText = 'position:fixed;inset:0;margin:auto;width:140px;height:140px;border-radius:50%;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:rgba(14,15,18,.88);color:#fff;font:700 72px/1 -apple-system,system-ui,sans-serif;pointer-events:none;';
    document.documentElement.appendChild(el);
  }
  el.textContent = n;
}

// Shortcuts and the permission page have no popup to show a problem in
function notifyProblem(res) {
  var text = res && (res.error || res.warning);
  if (text) chrome.notifications.create({ type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title: 'Stash', message: text });
}

/* ── Keyboard shortcuts ─────────────────────────────────────── */

var SHOT_COMMANDS = { 'shot-visible': 'SCREENSHOT_VISIBLE', 'shot-full': 'SCREENSHOT_FULL', 'shot-area': 'START_AREA_SELECT' };

chrome.commands.onCommand.addListener(async function(command) {
  try {
    if (command === 'toggle-recording') {
      if (STATE.isRecording) await stopFromNotification();
      else notifyProblem(await startRecording());
    } else if (SHOT_COMMANDS[command]) {
      notifyProblem(await handleMessage({ type: SHOT_COMMANDS[command] }, {}));
    }
  } catch (e) { notifyProblem({ error: e.message }); }
});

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

  // tabId + access ('granted' | 'skip') come from permit.html once the user has answered
  case 'START_RECORDING': {
    var res = await startRecording(msg.tabId, msg.access);
    if (msg.access) notifyProblem(res);
    return res;
  }

  case 'BUBBLE_OK':   // bubble.html asking whether it may open the camera
    return { allowed: STATE.isRecording && STATE.settings.webcam && !!sender.tab && sender.tab.id === STATE.toolbarTabId };

  /* ── Camera window lifecycle ────────────────────────────── */

  case 'CAMERA_INIT':   // camera.html requesting its reserved id + settings
    return { recordingId: STATE.recordingId || ('cam_' + Date.now()), settings: STATE.settings };

  case 'CAMERA_STARTED':
    STATE.isRecording = true; STATE.isPaused = false; STATE.isPending = false;
    STATE.startTime = Date.now(); STATE.pausedDuration = 0; STATE.pauseStart = 0;
    chrome.action.setBadgeText({ text: 'CAM' });
    chrome.action.setBadgeBackgroundColor({ color: '#E5484D' });
    armRecLimitAlarm();
    broadcastState();
    return { success: true };

  case 'CAMERA_SAVED': {   // camera window finished writing its blob
    var cm = msg.recording || {};
    if (typeof cm.id !== 'string') return { error: 'Invalid recording' };
    await addRecording({ id: cm.id, title: String(cm.title || 'Camera'), duration: +cm.duration || 0,
                         format: DRIVE_MIME[cm.format] ? cm.format : 'webm', timestamp: Date.now(), size: +cm.size || 0,
                         thumb: String(cm.thumb || '') });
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

  case 'RENAME_RECORDING': {
    var newTitle = String(msg.title || '').trim().slice(0, 120);
    if (!newTitle) return { error: 'Name can’t be empty' };
    await updateRecordings(function(recs) {
      return recs.map(function(x) { return x.id === msg.recordingId ? Object.assign({}, x, { title: newTitle }) : x; });
    });
    return { success: true };
  }

  case 'DELETE_RECORDING':
    return await deleteRecording(msg.recordingId);

  /* ══ Screenshots ════════════════════════════════════════════ */

  case 'START_AREA_SELECT': {
    var sat = await activeTab();
    if (!sat || !sat.id) return { error: 'No tab' };
    await chrome.scripting.executeScript({
      target: { tabId: sat.id },
      func: function() {
        var old = document.getElementById('stash-area-overlay'); if (old) old.remove();
        var ov = document.createElement('div'); ov.id = 'stash-area-overlay';
        ov.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:rgba(0,0,0,0.3);';
        var bx = document.createElement('div');
        bx.style.cssText = 'position:absolute;border:2px dashed #EC4899;background:rgba(236,72,153,0.06);display:none;pointer-events:none;box-shadow:0 0 0 9999px rgba(0,0,0,0.35);';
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
    var vt = await activeTab();
    if (!vt) return { error: 'No tab' };
    try {
      var vd = await captureTab(vt.windowId);
      return await saveShot({ type: 'SAVE_SHOT', dataUrl: vd });
    } catch (e) { return { error: e.message }; }
  }

  case 'SCREENSHOT_FULL': {
    await loadSettings();
    var ft = await activeTab();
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
        await chrome.scripting.executeScript({ target: { tabId: ft.id }, func: function(s) {
          // After the first slice, bars that follow the scroll would repeat: hide
          // fixed ones, and let sticky ones sit at their own place in the page
          if (s && !window.stashBars) {
            window.stashBars = [];
            document.querySelectorAll('body *').forEach(function(el) {
              var pos = getComputedStyle(el).position;
              if (pos !== 'fixed' && pos !== 'sticky') return;
              window.stashBars.push([el, el.getAttribute('style')]);
              if (pos === 'fixed') el.style.setProperty('visibility', 'hidden', 'important');
              else { el.style.setProperty('position', 'relative', 'important'); el.style.setProperty('inset', 'auto', 'important'); }
            });
          }
          window.scrollTo(0, s);
        }, args: [y] });
        await new Promise(function(r) { setTimeout(r, 450); });
        var actualY = (await chrome.scripting.executeScript({ target: { tabId: ft.id }, func: function() { return window.scrollY; } }))[0].result;
        var part = await captureTab(ft.windowId);
        var ar = await sendToOffscreen({ type: 'STITCH_ADD', dataUrl: part, dy: Math.round(actualY * dm.dpr) });
        if (!ar || ar.error) throw new Error((ar && ar.error) || 'Stitch failed');
      }
      await restoreScroll();
      return await saveShot({ type: 'STITCH_SAVE' });
    } catch (e) { await restoreScroll(); return { error: e.message }; }
    function restoreScroll() {
      return chrome.scripting.executeScript({ target: { tabId: ft.id }, func: function(s) {
        var de = document.documentElement;
        de.style.scrollbarWidth = de.dataset.stashSb || ''; delete de.dataset.stashSb;
        (window.stashBars || []).forEach(function(b) { if (b[1] === null) b[0].removeAttribute('style'); else b[0].setAttribute('style', b[1]); });
        window.stashBars = null;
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
      return await saveShot({ type: 'SAVE_SHOT', dataUrl: fc,
        crop: { x: Math.round(rect.x * dpr), y: Math.round(rect.y * dpr), w: Math.round(rect.w * dpr), h: Math.round(rect.h * dpr) } });
    } catch (e) { notifyProblem({ error: e.message }); return { error: e.message }; }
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
  var days = Number((await loadSettings()).keepDays);
  if (!days) return;
  var CUT = Date.now() - days * 86400000;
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
