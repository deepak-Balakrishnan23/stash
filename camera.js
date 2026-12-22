/* ═══════════════════════════════════════════════════════════════
   Stash — Camera window controller (self-contained)
   Live preview, record/pause/stop, store to StashDB, download / Drive.
   ═══════════════════════════════════════════════════════════════ */

var els = {
  video:   document.getElementById('cam-video'),
  badge:   document.getElementById('cam-badge'),
  badgeLbl:document.getElementById('cam-badge-lbl'),
  close:   document.getElementById('cam-close'),
  status:  document.getElementById('cam-status'),
  pause:   document.getElementById('cam-pause'),
  record:  document.getElementById('cam-record'),
  timer:   document.getElementById('cam-timer')
};

var stream = null, recorder = null, chunks = [];
var recording = false, paused = false;
var startTs = 0, pausedMs = 0, pauseStart = 0, timerIv = null;
var output = { format: 'webm', mimeType: 'video/webm', warning: null };
var ctx = { recordingId: null, settings: {} };
var notifiedStop = false, keepAliveIv = null;

/* ── Init: get settings + the recordingId reserved by background ─ */

(async function init() {
  try {
    var info = await chrome.runtime.sendMessage({ type: 'CAMERA_INIT' });
    ctx.recordingId = (info && info.recordingId) || ('cam_' + Date.now());
    ctx.settings    = (info && info.settings) || {};
  } catch (e) {
    ctx.recordingId = 'cam_' + Date.now();
    ctx.settings    = {};
  }
  output = stashPickMime(ctx.settings.outputFormat || 'mp4');
  await openCamera();
})();

async function openCamera() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: ctx.settings.includeMic !== false
    });
    els.video.srcObject = stream;
    setStatus('Ready', 'ready');
    els.record.disabled = false;
  } catch (err) {
    setStatus('Camera access blocked', 'err');
    chrome.runtime.sendMessage({ type: 'CAMERA_CANCELLED' });
    els.record.disabled = true;
  }
}

/* ── Controls ───────────────────────────────────────────────── */

els.record.onclick = function() { if (recording) stop(); else start(); };
els.pause.onclick  = function() { if (!recording) return; paused ? resume() : pause(); };
els.close.onclick  = function() { if (recording) stop(); else cancelAndClose(); };
window.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') { if (recording) stop(); else cancelAndClose(); }
});
window.addEventListener('beforeunload', function() {
  if (!recording && !notifiedStop) chrome.runtime.sendMessage({ type: 'CAMERA_CANCELLED' });
});

// Long-recording check-in: background asks us to stop & save
chrome.runtime.onMessage.addListener(function(m) {
  if (m && m.type === 'CAMERA_STOP_REQUEST' && recording) stop();
});

function start() {
  chunks = [];
  recorder = new MediaRecorder(stream, { mimeType: output.mimeType, videoBitsPerSecond: 6000000 });
  recorder.ondataavailable = function(e) { if (e.data && e.data.size > 0) chunks.push(e.data); };
  recorder.onstop = finalize;
  recorder.start(1000);

  recording = true; paused = false; startTs = Date.now(); pausedMs = 0;
  els.record.classList.add('on');
  els.record.setAttribute('aria-label', 'Stop recording');
  els.pause.classList.remove('hidden');
  els.badge.classList.remove('hidden');
  setStatus('Recording', 'rec');
  startTimer();

  chrome.runtime.sendMessage({ type: 'CAMERA_STARTED' });
  // Keep the service worker (badge, long-recording alarm) alive while recording
  keepAliveIv = setInterval(function() { chrome.runtime.sendMessage({ type: 'PING' }).catch(function() {}); }, 20000);
  if (output.warning) setStatus(output.warning, 'rec');
}

function pause() {
  if (!recorder || recorder.state !== 'recording') return;
  recorder.pause(); paused = true; pauseStart = Date.now();
  els.badge.classList.add('paused'); els.badgeLbl.textContent = 'PAUSED';
  els.pause.innerHTML = stashPauseIcon(true);
  clearInterval(timerIv);
}

function resume() {
  if (!recorder || recorder.state !== 'paused') return;
  recorder.resume(); paused = false; pausedMs += Date.now() - pauseStart;
  els.badge.classList.remove('paused'); els.badgeLbl.textContent = 'REC';
  els.pause.innerHTML = stashPauseIcon(false);
  startTimer();
}

function stop() {
  if (!recorder || recorder.state === 'inactive') { cancelAndClose(); return; }
  els.record.classList.remove('on');
  els.pause.classList.add('hidden');
  clearInterval(timerIv);
  setStatus('Saving…', 'ready');
  recorder.stop();
}

async function finalize() {
  recording = false;
  clearInterval(keepAliveIv);
  var duration = Date.now() - startTs - pausedMs;
  var blob = new Blob(chunks, { type: output.mimeType });
  var thumb = stashThumb(els.video, els.video.videoWidth, els.video.videoHeight);
  if (stream) stream.getTracks().forEach(function(t) { t.stop(); });

  var title = 'Camera ' + new Date().toLocaleString();
  var meta  = {
    id: ctx.recordingId, title: title, duration: Math.max(0, duration),
    format: output.format, timestamp: Date.now(), size: blob.size, thumb: thumb
  };

  try {
    await stashStoreBlob(ctx.recordingId, blob);
    await chrome.runtime.sendMessage({ type: 'CAMERA_SAVED', recording: meta });

    if (ctx.settings.saveTo === 'cloud') {
      setStatus('Uploading to Drive…', 'ready');
      var up = await chrome.runtime.sendMessage({ type: 'UPLOAD_TO_DRIVE', recordingId: meta.id });
      setStatus(up && up.success ? 'Uploaded ✓' : 'Drive upload failed', up && up.success ? 'ready' : 'err');
    } else {
      stashDownloadBlob(blob, stashSafeName(title) + '.' + output.format);
      setStatus('Saved ✓', 'ready');
    }
  } catch (e) {
    setStatus('Save failed', 'err');
  }

  notifiedStop = true;
  chrome.runtime.sendMessage({ type: 'CAMERA_STOPPED' });
  els.badge.classList.add('hidden');
  setTimeout(function() { window.close(); }, 1400);
}

function cancelAndClose() {
  notifiedStop = true;
  if (stream) stream.getTracks().forEach(function(t) { t.stop(); });
  chrome.runtime.sendMessage({ type: 'CAMERA_CANCELLED' });
  window.close();
}

/* ── Timer + status ─────────────────────────────────────────── */

function startTimer() {
  clearInterval(timerIv);
  tick();
  timerIv = setInterval(tick, 250);
}
function tick() {
  els.timer.textContent = stashFmtTime(paused ? (pauseStart - startTs - pausedMs) : (Date.now() - startTs - pausedMs));
}
function setStatus(text, cls) {
  els.status.textContent = text;
  els.status.className = 'cam-status' + (cls ? ' ' + cls : '');
}
