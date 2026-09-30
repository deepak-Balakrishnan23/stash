/* ═══════════════════════════════════════════════════════════════
   Stash — Offscreen: tab/screen recording engine + image processing
   Persistence + codec helpers come from ../db.js (stash* globals).
   ═══════════════════════════════════════════════════════════════ */

var mediaRecorder = null, displayStream = null, mixedStream = null, audioContext = null;
var recordedChunks = [], keepAliveIv = null;
var currentOutput = { format: 'webm', mimeType: 'video/webm', warning: null };

/* ── Recording Engine ───────────────────────────────────────── */

async function startRecording(settings, rid, streamId) {
  try {
    recordedChunks     = [];
    currentOutput      = stashPickMime(settings.outputFormat);

    var isTabCapture = !!streamId;
    var dim = resDims(settings.resolution);

    // 1. Acquire the video stream
    if (isTabCapture) {
      displayStream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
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
        var mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        audioContext.createMediaStreamSource(mic).connect(dest);
        hasAudio = true;
      } catch (e) { /* mic unavailable — continue silently */ }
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

    mediaRecorder.start(1000);
    // Service worker holds recording state and idles out after 30s without
    // events, so ping it for as long as we record.
    keepAliveIv = setInterval(function() { chrome.runtime.sendMessage({ target: 'background', type: 'PING' }).catch(function() {}); }, 20000);
    return { success: true, actualFormat: currentOutput.format, warning: currentOutput.warning };
  } catch (e) {
    cleanup();
    return { error: e.message || 'Could not start recording' };
  }
}

function stopRecording(rid) {
  return new Promise(function(resolve) {
    if (!mediaRecorder || mediaRecorder.state === 'inactive') { resolve({ error: 'Recorder inactive' }); return; }
    mediaRecorder.onstop = async function() {
      try {
        var blob = new Blob(recordedChunks, { type: currentOutput.mimeType });
        await stashStoreBlob(rid, blob);
        var out = { success: true, size: blob.size, actualFormat: currentOutput.format, warning: currentOutput.warning };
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
  [displayStream, mixedStream].forEach(function(s) { if (s) s.getTracks().forEach(function(t) { t.stop(); }); });
  displayStream = mixedStream = null;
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

/* ── PDF export (high-quality single-image PDF) ─────────────── */

/* Save the composite canvas as PNG, or as a PDF that embeds the image at
   full resolution. PDF page is fit to A4 width so it opens/prints cleanly,
   but zooming in stays sharp. Everything is saved from here, so screenshots
   never travel back over messaging and need no `downloads` permission. */
async function saveCanvas(c, filename, format) {
  var toBlob = function(type, q) { return new Promise(function(ok) { c.toBlob(ok, type, q); }); };
  var blob;
  if (format === 'pdf') {
    var ctx = c.getContext('2d');
    ctx.globalCompositeOperation = 'destination-over';   // flatten transparency on white
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
    var jpeg = await toBlob('image/jpeg', 0.98);          // visually lossless, keeps size sane
    blob = jpeg && pdfFromJpeg(jpeg, c.width, c.height);
  } else {
    blob = await toBlob('image/png');
  }
  c.width = 0; c.height = 0;
  if (!blob) throw new Error('Screenshot export failed');
  stashDownloadBlob(blob, filename + '.' + (format === 'pdf' ? 'pdf' : 'png'));
  return { success: true };
}

function pdfFromJpeg(jpeg, iw, ih) {
  var pageW = 595.28;              // A4 width in points
  var pageH = pageW * ih / iw;     // one tall page, aspect preserved
  var parts = [], offsets = [], length = 0;
  function str(s) { parts.push(s); length += s.length; }  // all ASCII: chars == bytes
  function obj()  { offsets.push(length); }

  str('%PDF-1.4\n');
  obj(); str('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  obj(); str('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  obj(); str('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pageW.toFixed(2) + ' ' + pageH.toFixed(2) +
             '] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n');
  obj(); str('4 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + iw + ' /Height ' + ih +
             ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + jpeg.size + ' >>\nstream\n');
  parts.push(jpeg); length += jpeg.size;
  str('\nendstream\nendobj\n');
  var content = 'q ' + pageW.toFixed(2) + ' 0 0 ' + pageH.toFixed(2) + ' 0 0 cm /Im0 Do Q\n';
  obj(); str('5 0 obj\n<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream\nendobj\n');

  var xrefAt = length;
  var xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (var i = 0; i < offsets.length; i++) xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  str(xref);
  str('trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xrefAt + '\n%%EOF');
  return new Blob(parts, { type: 'application/pdf' });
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
        return sendResponse(await startRecording(msg.settings, msg.recordingId, msg.streamId));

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
        return sendResponse(await saveCanvas(composite, msg.filename, msg.format));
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
        return sendResponse(await saveCanvas(composite, msg.filename, msg.format));
      }
    } catch (e) {
      sendResponse({ error: e.message });
    }
  })();
  return true;
});
