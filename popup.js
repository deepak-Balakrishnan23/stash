/* ═══════════════════════════════════════════════════════════════
   Stash — Popup Controller
   ═══════════════════════════════════════════════════════════════ */

var isRec = false, isPaused = false, timerIv = null;
var syncedElapsed = 0, syncedAt = 0, settings = {};

function $(s) { return document.querySelector(s); }
var views = { main: $('#view-main'), library: $('#view-library'), settings: $('#view-settings') };
var el = {
  recSt: $('#rec-status'), recTm: $('#rec-timer'), recBtn: $('#btn-record'),
  recLbl: $('#rec-btn-label'), actCtrls: $('#active-ctrls'),
  pauseBtn: $('#btn-pause'), stopBtn: $('#btn-stop'),
  libList: $('#lib-list'), empty: $('#empty-state'), count: $('#rec-count')
};

/* ── Navigation ─────────────────────────────────────────────── */

function showView(v) { Object.values(views).forEach(function(x) { x.classList.remove('active'); }); views[v].classList.add('active'); }
$('#btn-library').onclick  = function() { showView('library'); loadLib(); };
$('#btn-settings').onclick = function() { showView('settings'); };
$('#btn-back-lib').onclick = $('#btn-back-set').onclick = function() { showView('main'); };

/* ── Tabs ───────────────────────────────────────────────────── */

$('#tab-capture').onclick = function() { swTab('capture'); };
$('#tab-record').onclick  = function() { swTab('record'); };
function swTab(n) {
  document.querySelectorAll('.tab').forEach(function(t) { t.classList.remove('active'); t.setAttribute('aria-selected', 'false'); });
  document.querySelectorAll('.panel').forEach(function(p) { p.classList.remove('active'); });
  $('#tab-' + n).classList.add('active'); $('#tab-' + n).setAttribute('aria-selected', 'true');
  $('#p-' + n).classList.add('active');
}

/* ── Record Mode Cards ──────────────────────────────────────── */

var SEG_INDEX = { screen: 0, tab: 1, camera: 2 };
function setSeg(mode) {
  var seg = document.querySelector('#p-record .seg');
  if (seg) seg.style.setProperty('--seg-i', SEG_INDEX[mode] != null ? SEG_INDEX[mode] : 1);
  setExtras();
}
// Webcam + click highlights draw on a page, and are fixed once recording starts
function setExtras() { $('#page-extras').classList.toggle('hidden', isRec || settings.captureMode === 'camera'); }

document.querySelectorAll('#p-record .mode-card[data-mode]').forEach(function(c) {
  c.onclick = function() {
    if (isRec) return; // can't change mode mid-recording
    document.querySelectorAll('#p-record .mode-card[data-mode]').forEach(function(x) { x.classList.remove('active'); x.setAttribute('aria-checked', 'false'); });
    c.classList.add('active'); c.setAttribute('aria-checked', 'true');
    settings.captureMode = c.dataset.mode; save();
    setSeg(c.dataset.mode);
  };
});

/* ── Toggles ────────────────────────────────────────────────── */

var TOGGLES = { '#opt-mic': 'includeMic', '#opt-audio': 'includeSystemAudio', '#opt-webcam': 'webcam', '#opt-clicks': 'clickFx', '#opt-countdown': 'countdown' };
function showToggle(id) {
  var on = !!settings[TOGGLES[id]];
  $(id).classList.toggle('off', !on); $(id).setAttribute('aria-pressed', String(on));
}
Object.keys(TOGGLES).forEach(function(id) {
  $(id).onclick = function() { settings[TOGGLES[id]] = !settings[TOGGLES[id]]; showToggle(id); save(); };
});

/* ── Dropdowns ──────────────────────────────────────────────── */

function ddToggle(btnId, ddId) {
  $(btnId).onclick = function(e) {
    e.stopPropagation();
    var open = !$(ddId).classList.contains('hidden');
    closeAllDd();
    if (!open) {
      $(ddId).classList.remove('hidden');
      this.setAttribute('aria-expanded', 'true');
      // Lift this field (and its row, if nested) above the rows below it
      var field = this.closest('.field'); if (field) field.classList.add('dd-open');
      var row = this.closest('.field-row'); if (row) row.classList.add('dd-open');
    }
  };
}
function closeAllDd() {
  document.querySelectorAll('.dd').forEach(function(d) { d.classList.add('hidden'); });
  document.querySelectorAll('.select').forEach(function(s) { s.setAttribute('aria-expanded', 'false'); });
  document.querySelectorAll('.dd-open').forEach(function(f) { f.classList.remove('dd-open'); });
}
document.addEventListener('click', closeAllDd);
ddToggle('#opt-save', '#dd-save');

// name → setting, for #opt-<name>, #dd-<name> and #lbl-<name>
var SELECTS = { format: 'outputFormat', res: 'resolution', 'ss-format': 'captureFormat', after: 'afterShot', keep: 'keepDays' };

// Marks the chosen option and shows its name ("1080p · FHD" → "1080p")
function showSelect(name, value) {
  $('#dd-' + name).querySelectorAll('.dd-item').forEach(function(it) {
    it.classList.toggle('active', it.dataset.v === value);
    if (it.dataset.v === value) $('#lbl-' + name).textContent = it.textContent.split(' · ')[0];
  });
  if (name === 'after') $('#ss-format-field').classList.toggle('hidden', value !== 'save');   // the editor offers both formats
}
Object.keys(SELECTS).forEach(function(name) {
  ddToggle('#opt-' + name, '#dd-' + name);
  $('#dd-' + name).querySelectorAll('.dd-item').forEach(function(it) {
    it.onclick = function(e) {
      e.stopPropagation();
      settings[SELECTS[name]] = it.dataset.v;
      showSelect(name, it.dataset.v);
      closeAllDd();
      save();
    };
  });
});

// Save destination — request the optional Drive permission lazily
$('#dd-save').querySelectorAll('.dd-item').forEach(function(it) {
  it.onclick = async function(e) {
    e.stopPropagation();
    closeAllDd();
    if (it.dataset.v === 'cloud') {
      var granted = await new Promise(function(res) {
        chrome.permissions.request({ permissions: ['identity'], origins: ['https://www.googleapis.com/*'] }, res);
      });
      if (!granted) { toast('Drive permission denied', 'err'); return; }
      var check = await chrome.runtime.sendMessage({ type: 'CHECK_DRIVE_AUTH' });
      if (!check || !check.connected) { toast('Drive not connected', 'err'); showView('settings'); return; }
    }
    showSelect('save', it.dataset.v);
    settings.saveTo = it.dataset.v; save();
  };
});

/* ── Settings sync ──────────────────────────────────────────── */

// Background drops unknown keys (e.g. _activeMode) and invalid values
function save() { chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: settings }); }

async function loadState() {
  try {
    var s = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (!s) return;
    isRec = s.isRecording || false; isPaused = s.isPaused || false;
    settings = s.settings || {};
    settings._activeMode = s.mode || null;
    syncElapsed(s.elapsed || 0);
    applyUI(); updateRecUI();
    if (isRec) { swTab('record'); startTimer(); }
  } catch (e) {}
}

function applyUI() {
  document.querySelectorAll('#p-record .mode-card[data-mode]').forEach(function(c) {
    var on = c.dataset.mode === (settings.captureMode || 'tab');
    c.classList.toggle('active', on); c.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  setSeg(settings.captureMode || 'tab');
  Object.keys(TOGGLES).forEach(showToggle);
  Object.keys(SELECTS).forEach(function(name) { showSelect(name, settings[SELECTS[name]]); });
  showSelect('save', settings.saveTo);
}

/* ── Timer ──────────────────────────────────────────────────── */

function elapsed() {
  if (!isRec) return 0;
  return isPaused ? syncedElapsed : syncedElapsed + (Date.now() - syncedAt);
}
function syncElapsed(ms) { syncedElapsed = Math.max(0, ms || 0); syncedAt = Date.now(); }
function startTimer() {
  clearInterval(timerIv);
  el.recTm.textContent = stashFmtTime(elapsed());
  timerIv = setInterval(function() { if (!isRec) { clearInterval(timerIv); return; } el.recTm.textContent = stashFmtTime(elapsed()); }, 250);
}

/* ── Recording Controls ─────────────────────────────────────── */

el.recBtn.onclick = async function() {
  if (isRec) {
    if (settings._activeMode === 'camera') { chrome.runtime.sendMessage({ type: 'FOCUS_CAMERA' }); return; }
    await doStop();
  } else {
    await doStart();
  }
};
el.pauseBtn.onclick = async function() {
  if (!isRec) return;
  if (isPaused) {
    var r = await chrome.runtime.sendMessage({ type: 'RESUME_RECORDING' });
    if (r && r.success) { var cur = elapsed(); isPaused = false; syncElapsed(cur); updateRecUI(); startTimer(); }
  } else {
    var r2 = await chrome.runtime.sendMessage({ type: 'PAUSE_RECORDING' });
    if (r2 && r2.success) { syncElapsed(elapsed()); isPaused = true; updateRecUI(); }
  }
};
el.stopBtn.onclick = async function() { await doStop(); };

async function doStart() {
  el.recBtn.style.pointerEvents = 'none'; el.recLbl.textContent = 'Starting…';
  try {
    var r = await chrome.runtime.sendMessage({ type: 'START_RECORDING' });
    if (r && r.error) { toast(r.error, 'err'); el.recLbl.textContent = 'Start Recording'; el.recBtn.style.pointerEvents = ''; return; }
    if (r && r.permit) {
      el.recLbl.textContent = 'Allow access to continue'; el.recBtn.style.pointerEvents = '';
      return;
    }
    if (r && r.pending) {
      // Camera opens in its own window; popup hands off
      el.recLbl.textContent = 'Camera window opened';
      settings._activeMode = 'camera';
      el.recBtn.style.pointerEvents = '';
      toast('Camera opened in a new window', '');
      return;
    }
    isRec = true; isPaused = false;
    settings._activeMode = (r && r.mode) || settings.captureMode || null;
    syncElapsed((r && r.elapsed) || 0);
    updateRecUI(); startTimer();
    if (r && r.warning) toast(r.warning, '');
  } catch (e) {
    toast('Failed to start', 'err'); el.recLbl.textContent = 'Start Recording';
  }
  el.recBtn.style.pointerEvents = '';
}

async function doStop() {
  if (!isRec) return;
  // Disable BOTH stop surfaces so a double-click can't fire a second STOP
  el.stopBtn.style.pointerEvents = 'none';
  el.recBtn.style.pointerEvents  = 'none';
  el.recLbl.textContent = 'Saving…';
  try {
    var r = await chrome.runtime.sendMessage({ type: 'STOP_RECORDING' });
    if (r && r.error && !r.recording) { toast(r.error, 'err'); return; }
    isRec = false; isPaused = false;
    clearInterval(timerIv); updateRecUI(); syncElapsed(0);
    if (r && r.error) { toast(r.error, 'err'); }
    else if (r && r.warning) { toast(r.warning, ''); }
    else { toast(r && r.saveTo === 'cloud' ? 'Uploaded to Drive' : 'Saved to Downloads', 'ok'); }
  } catch (e) { toast('Stop failed', 'err'); }
  finally { el.stopBtn.style.pointerEvents = ''; el.recBtn.style.pointerEvents = ''; }
}

function updateRecUI() {
  var isCam = (settings._activeMode === 'camera');
  setExtras();
  if (isRec) {
    el.recSt.classList.remove('hidden'); el.recBtn.classList.add('on');
    el.recLbl.textContent = isCam ? 'Camera active' : 'Stop Recording';
    el.actCtrls.classList.toggle('hidden', isCam);
    if (isPaused && !isCam) {
      el.recSt.classList.add('paused'); el.recSt.querySelector('.rec-lbl').textContent = 'Paused';
    } else {
      el.recSt.classList.remove('paused'); el.recSt.querySelector('.rec-lbl').textContent = isCam ? 'Camera' : 'Recording';
    }
    el.pauseBtn.innerHTML = stashPauseIcon(isPaused && !isCam);
  } else {
    el.recSt.classList.add('hidden'); el.recSt.classList.remove('paused');
    el.recBtn.classList.remove('on'); el.actCtrls.classList.add('hidden');
    el.recLbl.textContent = 'Start Recording'; el.recTm.textContent = '00:00';
  }
}

/* ── Screenshots ────────────────────────────────────────────── */

function shutter() {
  var f = document.querySelector('.flash');
  if (!f) { f = document.createElement('div'); f.className = 'flash'; document.body.appendChild(f); }
  f.classList.remove('fire'); void f.offsetWidth; f.classList.add('fire');
}

var capturing = false;

async function runShot(btn, type) {
  if (capturing) return;                 // one capture at a time
  capturing = true;
  // Scan the active button; dim + lock every other capture row
  var rows = document.querySelectorAll('#p-capture .shot-row');
  rows.forEach(function(r) { if (r !== btn) r.classList.add('disabled'); });
  btn.classList.add('scanning');
  var res;
  try { res = await chrome.runtime.sendMessage({ type: type }); }
  catch (e) { res = { error: 'Capture failed' }; }
  btn.classList.remove('scanning');
  rows.forEach(function(r) { r.classList.remove('disabled'); });
  capturing = false;
  if (res && res.error) { toast(res.error, 'err'); }
  else { shutter(); toast(settings.afterShot === 'save' ? 'Screenshot saved' : 'Opened in the editor', 'ok'); }
}

$('#btn-ss-visible').onclick = function() { runShot(this, 'SCREENSHOT_VISIBLE'); };
$('#btn-ss-full').onclick    = function() { runShot(this, 'SCREENSHOT_FULL'); };
$('#btn-ss-area').onclick    = async function() {
  if (capturing) return;                 // blocked while another capture runs
  var r = await chrome.runtime.sendMessage({ type: 'START_AREA_SELECT' });
  if (r && r.error) toast(r.error, 'err'); else window.close();
};

/* ── Library ────────────────────────────────────────────────── */

async function loadLib() {
  try {
    var recs = (await chrome.runtime.sendMessage({ type: 'GET_RECORDINGS' })) || [];
    el.count.textContent = recs.length;
    $('#lib-hint').textContent = settings.keepDays === '0' ? 'Kept until you delete them.' : 'Items are removed after ' + settings.keepDays + ' days. Change this in Settings.';
    el.libList.querySelectorAll('.lib-item').forEach(function(x) { x.remove(); });
    if (!recs.length) { el.empty.style.display = 'flex'; return; }
    el.empty.style.display = 'none';
    recs.forEach(function(rec) {
      var d = document.createElement('div'); d.className = 'lib-item'; d.setAttribute('role', 'listitem');

      var isShot = rec.kind === 'shot', ico;
      if (rec.thumb) { ico = document.createElement('img'); ico.className = 'lib-thumb'; ico.alt = ''; ico.src = rec.thumb; }
      else {
        ico = document.createElement('div'); ico.className = 'lib-ico';
        ico.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg>';
      }

      var info = document.createElement('div'); info.className = 'lib-info';
      var title = document.createElement('div'); title.className = 'lib-title'; title.textContent = rec.title || 'Recording';
      var meta = document.createElement('div'); meta.className = 'lib-meta';
      (isShot ? [] : [fmtDur(rec.duration)]).concat((rec.format || 'webm').toUpperCase(), fmtSize(rec.size)).forEach(function(t) {
        var sp = document.createElement('span'); sp.textContent = t; meta.appendChild(sp);
      });
      info.appendChild(title); info.appendChild(meta);

      var acts = document.createElement('div'); acts.className = 'lib-actions';
      var renBtn = document.createElement('button'); renBtn.className = 'lib-act'; renBtn.title = 'Rename'; renBtn.setAttribute('aria-label', 'Rename');
      renBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';
      var dlBtn = document.createElement('button'); dlBtn.className = 'lib-act dl'; dlBtn.title = 'Download'; dlBtn.setAttribute('aria-label', 'Download');
      dlBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
      var delBtn = document.createElement('button'); delBtn.className = 'lib-act del'; delBtn.title = 'Delete'; delBtn.setAttribute('aria-label', 'Delete');
      delBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
      acts.appendChild(renBtn); acts.appendChild(dlBtn); acts.appendChild(delBtn);

      var open = document.createElement('button'); open.className = 'lib-open';
      open.title = (isShot ? 'Open ' : 'Play ') + (rec.title || '');
      open.appendChild(ico); open.appendChild(info);
      open.onclick = function() { chrome.tabs.create({ url: chrome.runtime.getURL('view.html?id=' + encodeURIComponent(rec.id)) }); };
      d.appendChild(open); d.appendChild(acts);

      renBtn.onclick = function() {
        var inp = document.createElement('input'), done = false;
        async function finish(keep) {
          if (done) return; done = true;
          if (keep && inp.value.trim()) await chrome.runtime.sendMessage({ type: 'RENAME_RECORDING', recordingId: rec.id, title: inp.value });
          loadLib();
        }
        inp.className = 'lib-rename'; inp.value = rec.title || ''; inp.maxLength = 120; inp.setAttribute('aria-label', 'New name');
        inp.onkeydown = function(e) {
          if (e.key === 'Enter') finish(true);
          else if (e.key === 'Escape') { e.preventDefault(); finish(false); }   // keep the popup open
        };
        inp.onblur = function() { finish(true); };
        open.replaceWith(inp); acts.remove(); inp.select();
      };

      dlBtn.onclick = async function() {
        dlBtn.style.pointerEvents = 'none';
        var res = await chrome.runtime.sendMessage({ type: 'DOWNLOAD_RECORDING', recordingId: rec.id });
        dlBtn.style.pointerEvents = '';
        toast(res && res.error ? res.error : (settings.saveTo === 'cloud' && !isShot ? 'Uploaded' : 'Downloaded'), res && res.error ? 'err' : 'ok');
      };
      delBtn.onclick = async function() {
        delBtn.style.pointerEvents = 'none';
        await chrome.runtime.sendMessage({ type: 'DELETE_RECORDING', recordingId: rec.id });
        toast('Deleted', ''); loadLib();
      };
      el.libList.appendChild(d);
    });
  } catch (e) {}
}

function fmtDur(ms) { var s = Math.floor((ms || 0) / 1000); if (s < 60) return s + 's'; var m = Math.floor(s / 60); if (m < 60) return m + 'm'; return Math.floor(m / 60) + 'h'; }
function fmtSize(b) { if (!b) return '0 B'; if (b < 1024) return b + ' B'; if (b < 1048576) return (b / 1024).toFixed(1) + ' KB'; if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB'; return (b / 1073741824).toFixed(1) + ' GB'; }

/* ── Drive Auth ─────────────────────────────────────────────── */

$('#btn-drive-auth').onclick = async function() {
  var granted = await new Promise(function(res) {
    chrome.permissions.request({ permissions: ['identity'], origins: ['https://www.googleapis.com/*'] }, res);
  });
  if (!granted) { toast('Permission denied', 'err'); return; }
  chrome.identity.getAuthToken({ interactive: true }, function(tok) {
    if (chrome.runtime.lastError) {
      var m = chrome.runtime.lastError.message || '';
      toast(m.includes('OAuth2') || m.includes('client') ? 'Set Client ID in manifest.json first' : 'Auth failed: ' + m, 'err');
    } else if (tok) {
      toast('Connected to Drive!', 'ok');
      var b = $('#btn-drive-auth'); b.textContent = 'Connected ✓'; b.style.color = 'var(--green)'; b.style.borderColor = 'var(--green)';
    }
  });
};

/* ── Toast ──────────────────────────────────────────────────── */

var toastTm;
function toast(msg, type) {
  var t = document.querySelector('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; document.body.appendChild(t); }
  t.textContent = msg; t.className = 'toast' + (type ? ' ' + type : '');
  clearTimeout(toastTm);
  requestAnimationFrame(function() { t.classList.add('show'); toastTm = setTimeout(function() { t.classList.remove('show'); }, 2500); });
}

/* ── State Sync ─────────────────────────────────────────────── */

chrome.runtime.onMessage.addListener(function(m) {
  if (m.type !== 'STATE_UPDATE') return;
  isRec = m.isRecording; isPaused = m.isPaused;
  syncElapsed(m.elapsed || 0);
  if (m.mode) settings._activeMode = m.mode;
  if (!isRec) settings._activeMode = null;
  if (m.elapsed) el.recTm.textContent = stashFmtTime(m.elapsed);
  if (isRec) startTimer(); else clearInterval(timerIv);
  updateRecUI();
});

/* ── About + shortcuts ──────────────────────────────────────── */

$('#version').textContent = 'v' + chrome.runtime.getManifest().version;
$('#btn-keys').onclick = function() { chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }); };
chrome.commands.getAll(function(cmds) {
  cmds.filter(function(c) { return c.description; }).forEach(function(c) {
    var dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = c.description; dd.textContent = c.shortcut || 'Not set';
    $('#keys').append(dt, dd);
  });
});

loadState();
