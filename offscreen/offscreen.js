/* ═══════════════════════════════════════════════════════════════
   Stash — Offscreen: tab/screen recording engine + image processing
   Persistence + codec helpers come from ../db.js (stash* globals).
   ═══════════════════════════════════════════════════════════════ */

var mediaRecorder = null, displayStream = null, micStream = null, mixedStream = null, audioContext = null;
var recordedChunks = [], keepAliveIv = null;
var currentOutput = { format: 'webm', mimeType: 'video/webm', warning: null };

/* ── Recording Engine ───────────────────────────────────────── */

// Gets every stream ready; beginRecording() starts the recorder after the countdown
async function startRecording(settings, streamId) {
  try {
    // Service worker holds recording state and idles out after 30s without
    // events, so ping it from the screen picker until the recording ends.
    keepAliveIv = setInterval(function() { chrome.runtime.sendMessage({ target: 'background', type: 'PING' }).catch(function() {}); }, 20000);
    recordedChunks     = [];
    currentOutput      = stashPickMime(settings.outputFormat);

    var isTabCapture = !!streamId;
    var dim = resDims(settings.resolution);

    // 1. Acquire the video stream
    if (isTabCapture) {
      displayStream = await navigator.mediaDevices.getUserMedia({
        audio: !!settings.includeSystemAudio && { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
        // Tab capture is capped by the tab's own pixel size, but request the
        // target ceiling so higher tiers (1440p/4K) aren't downscaled needlessly.
        video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId,
                 maxWidth: dim.w, maxHeight: dim.h, maxFrameRate: 30 } }
      });
    } else {
      displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width:     { ideal: dim.w },
          height:    { ideal: dim.h },
          frameRate: { ideal: 30 }
        },
        audio: !!settings.includeSystemAudio
      });
    }

    // 2. Mix audio (system/tab + optional mic) into a single track
    var tracks   = Array.from(displayStream.getVideoTracks());
    audioContext = new AudioContext();
    var dest     = audioContext.createMediaStreamDestination();
    var hasAudio = false;

    var aTracks = displayStream.getAudioTracks();
    if (aTracks.length > 0) {
      var src = audioContext.createMediaStreamSource(new MediaStream(aTracks));
      src.connect(dest);
      // Tab capture mutes the tab while capturing, so route audio back to the
      // speakers. Screen capture audio still plays normally — looping it back
      // would double the audio / cause echo, so only loop back for tab capture.
      if (isTabCapture) src.connect(audioContext.destination);
      hasAudio = true;
    }

    if (settings.includeMic) {
      try {
        micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        audioContext.createMediaStreamSource(micStream).connect(dest);
        hasAudio = true;
      } catch (e) { currentOutput.warning = 'Recording without your microphone: Chrome can’t access it.'; }
    }

    if (hasAudio) Array.from(dest.stream.getAudioTracks()).forEach(function(t) { tracks.push(t); });
    mixedStream = new MediaStream(tracks);

    // 3. Record
    mediaRecorder = new MediaRecorder(mixedStream, {
      mimeType: currentOutput.mimeType,
      videoBitsPerSecond: dim.bps
    });

    mediaRecorder.ondataavailable = function(e) {
      if (e.data && e.data.size > 0) recordedChunks.push(e.data);
    };

    // Auto-stop when the user ends capture via Chrome's native sharing UI
    displayStream.getVideoTracks()[0].addEventListener('ended', function() {
      chrome.runtime.sendMessage({ target: 'background', type: 'STOP_RECORDING' });
    });

    return { success: true, actualFormat: currentOutput.format, warning: currentOutput.warning };
  } catch (e) {
    cleanup();
    return { error: e.message || 'Could not start recording' };
  }
}

function beginRecording() {
  if (!mediaRecorder || displayStream.getVideoTracks()[0].readyState === 'ended') {
    cleanup();
    return { error: 'Sharing ended before the recording started' };
  }
  mediaRecorder.start(1000);
  return { success: true };
}

// Current frame, for the Library list. A still tab may not deliver one, so don't wait long.
async function grabThumb() {
  try {
    var frame = await Promise.race([
      new ImageCapture(displayStream.getVideoTracks()[0]).grabFrame(),
      new Promise(function(ok) { setTimeout(ok, 500); })
    ]);
    return frame ? stashThumb(frame, frame.width, frame.height) : '';
  } catch (e) { return ''; }
}

async function stopRecording(rid) {
  var thumb = displayStream ? await grabThumb() : '';
  return new Promise(function(resolve) {
    if (!mediaRecorder || mediaRecorder.state === 'inactive') { resolve({ error: 'Recorder inactive' }); return; }
    mediaRecorder.onstop = async function() {
      try {
        var blob = new Blob(recordedChunks, { type: currentOutput.mimeType });
        await stashStoreBlob(rid, blob);
        var out = { success: true, size: blob.size, thumb: thumb, actualFormat: currentOutput.format, warning: currentOutput.warning };
        cleanup();
        resolve(out);
      } catch (e) {
        cleanup();
        resolve({ error: e.message });
      }
    };
    mediaRecorder.stop();
  });
}

function cleanup() {
  [displayStream, micStream, mixedStream].forEach(function(s) { if (s) s.getTracks().forEach(function(t) { t.stop(); }); });
  displayStream = micStream = mixedStream = null;
  if (audioContext) { audioContext.close().catch(function() {}); audioContext = null; }
  clearInterval(keepAliveIv);
  mediaRecorder  = null;
  recordedChunks = [];
  currentOutput  = { format: 'webm', mimeType: 'video/webm', warning: null };
}

/* ── Downloads (anchor click — works from this persistent context) ── */

async function downloadFromIDB(rid, filename) {
  var blob = await stashGetBlob(rid);
  if (!blob) return { error: 'Recording data not found' };
  stashDownloadBlob(blob, filename);
  return { success: true };
}

/* ── Google Drive upload (resumable: works for any size) ─────── */

async function uploadToDrive(token, rid, filename, mimeType) {
  var blob = await stashGetBlob(rid);
  if (!blob) return { error: 'Recording data not found' };
  var auth = { Authorization: 'Bearer ' + token };

  var q = encodeURIComponent("name='Stash' and mimeType='application/vnd.google-apps.folder' and trashed=false");
  var searchRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=files(id)&q=' + q, { headers: auth });
  if (!searchRes.ok) return { error: 'Failed to access Google Drive' };
  var files = (await searchRes.json()).files || [];
  var folderId = files.length ? files[0].id : null;
  if (!folderId) {
    var cf = await fetch('https://www.googleapis.com/drive/v3/files', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, auth),
      body: JSON.stringify({ name: 'Stash', mimeType: 'application/vnd.google-apps.folder' })
    });
    if (!cf.ok) return { error: 'Failed to create Stash folder in Drive' };
    folderId = (await cf.json()).id;
  }

  var init = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mimeType }, auth),
    body: JSON.stringify({ name: filename, mimeType: mimeType, parents: [folderId] })
  });
  var session = init.ok && init.headers.get('Location');
  if (!session) return { error: 'Upload to Drive failed' };
  var up = await fetch(session, { method: 'PUT', headers: { 'Content-Type': mimeType }, body: blob });
  if (!up.ok) return { error: 'Upload to Drive failed' };
  return { success: true, file: await up.json() };
}

/* ── Resolution → capture dimensions + video bitrate ────────── */

function resDims(r) {
  switch (r) {
    case '720p':  return { w: 1280, h: 720,  bps: 4000000 };
    case '1440p': return { w: 2560, h: 1440, bps: 14000000 };
    case '2160p': return { w: 3840, h: 2160, bps: 24000000 };
    case '1080p':
    default:      return { w: 1920, h: 1080, bps: 8000000 };
  }
}

/* ── Image helpers ──────────────────────────────────────────── */

function loadImage(url) {
  return new Promise(function(ok, no) {
    var i = new Image();
    i.onload  = function() { ok(i); };
    i.onerror = function() { no(new Error('Failed to load image')); };
    i.src = url;
  });
}

/* Every screenshot goes to the Library; it is also downloaded when the user
   chose to skip the editor. Saved from here, so images never travel back over
   messaging and need no `downloads` permission. */
async function finishShot(c, msg) {
  var png = await stashCanvasBlob(c, 'png');
  var out = { success: true, size: png.size, thumb: stashThumb(c, c.width, c.height) };
  if (msg.download) stashDownloadBlob(msg.download === 'pdf' ? await stashCanvasBlob(c, 'pdf') : png, msg.filename + '.' + msg.download);
  c.width = 0; c.height = 0;
  await stashStoreBlob(msg.id, png);
  return out;
}

/* ── Message Handler ────────────────────────────────────────── */

var composite = document.getElementById('composite');

chrome.runtime.onMessage.addListener(function(msg, sender, sendResponse) {
  // Only extension contexts (the service worker) drive this document — never page scripts
  if (msg.target !== 'offscreen' || sender.id !== chrome.runtime.id || sender.tab) return false;
  (async function() {
    try {
      switch (msg.type) {

      case 'START_RECORDING':
        return sendResponse(await startRecording(msg.settings, msg.streamId));

      case 'BEGIN_RECORDING':
        return sendResponse(beginRecording());

      case 'MEDIA_PERMS': {
        var mic = await navigator.permissions.query({ name: 'microphone' });
        var cam = await navigator.permissions.query({ name: 'camera' });
        return sendResponse({ microphone: mic.state, camera: cam.state });
      }

      case 'PAUSE_RECORDING':
        if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.pause();
        return sendResponse({ success: true });

      case 'RESUME_RECORDING':
        if (mediaRecorder && mediaRecorder.state === 'paused') mediaRecorder.resume();
        return sendResponse({ success: true });

      case 'STOP_RECORDING':
        return sendResponse(await stopRecording(msg.recordingId));

      case 'DOWNLOAD_FROM_IDB':
        return sendResponse(await downloadFromIDB(msg.recordingId, msg.filename));

      case 'UPLOAD_DRIVE':
        return sendResponse(await uploadToDrive(msg.token, msg.recordingId, msg.filename, msg.mimeType));

      /* Single capture (visible / area); crop is optional, in device pixels */
      case 'SAVE_SHOT': {
        var img = await loadImage(msg.dataUrl);
        var r = msg.crop || { x: 0, y: 0, w: img.naturalWidth, h: img.naturalHeight };
        composite.width = r.w; composite.height = r.h;
        composite.getContext('2d').drawImage(img, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
        return sendResponse(await finishShot(composite, msg));
      }

      /* Full page: captures arrive one message each, so no single message
         carries the whole page */
      case 'STITCH_BEGIN':
        composite.width = msg.width; composite.height = msg.height;
        return sendResponse({ success: true });

      case 'STITCH_ADD': {
        var part = await loadImage(msg.dataUrl);
        var rem  = composite.height - msg.dy;
        if (rem > 0) composite.getContext('2d').drawImage(part, 0, 0, part.naturalWidth, Math.min(rem, part.naturalHeight),
                                                           0, msg.dy, part.naturalWidth, Math.min(rem, part.naturalHeight));
        return sendResponse({ success: true });
      }

      case 'STITCH_SAVE':
        return sendResponse(await finishShot(composite, msg));
      }
    } catch (e) {
      sendResponse({ error: e.message });
    }
  })();
  return true;
});
