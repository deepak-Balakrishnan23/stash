/* Stash v2 — Recording Toolbar (injected on demand by background.js;
   may run more than once per page, so no initializers on shared vars.
   Not named `toolbar`: that's a built-in window property, always truthy) */

var bar, timerEl, recDot, timerIv, elSync, syncT, paused;
var PAUSE_SVG = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
var PLAY_SVG  = '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>';

function createToolbar() {
  bar = document.createElement('div');
  bar.id = 'stash-toolbar';

  // Static markup only — no dynamic data interpolated.
  bar.innerHTML =
    '<div class="ll-rec-dot"></div>' +
    '<div class="ll-timer">00:00</div>' +
    '<div class="ll-divider"></div>' +
    '<button class="ll-btn ll-pause" title="Pause">' + PAUSE_SVG + '</button>' +
    '<button class="ll-btn ll-stop" title="Stop">' +
      '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>' +
    '</button>' +
    '<div class="ll-divider"></div>' +
    '<span class="ll-brand">' +
      '<svg class="ll-mark" width="14" height="14" viewBox="0 0 24 24" fill="none"><rect x="2" y="2" width="20" height="20" rx="6" fill="url(#stashGtb)"/><circle cx="12" cy="12" r="4.4" fill="#fff"/><defs><linearGradient id="stashGtb" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse"><stop stop-color="#6E56F0"/><stop offset="1" stop-color="#5B6EF5"/></linearGradient></defs></svg>' +
      'STASH' +
    '</span>';

  document.body.appendChild(bar);
  timerEl = bar.querySelector('.ll-timer');
  recDot  = bar.querySelector('.ll-rec-dot');
  // isTrusted: page scripts can't click these for the user
  bar.querySelector('.ll-pause').onclick = function(e) { if (e.isTrusted) doPause(); };
  bar.querySelector('.ll-stop').onclick  = function(e) { if (e.isTrusted) doStop(); };
  makeDrag(bar);

  var t = bar;
  requestAnimationFrame(function() {
    requestAnimationFrame(function() { t.classList.add('visible'); });
  });
  clearInterval(timerIv);
  timerIv = setInterval(function() { if (timerEl && !paused) timerEl.textContent = fmt(getEl()); }, 250);
}

function removeToolbar() {
  if (!bar) return;
  clearInterval(timerIv);
  bar.classList.remove('visible');
  var r = bar;
  setTimeout(function() { if (r.parentNode) r.parentNode.removeChild(r); }, 400);
  bar = timerEl = recDot = null;
  paused  = false;
}

// Single place that applies elapsed time + paused state to the bar
function sync(elapsed, isPaused) {
  elSync = Math.max(0, elapsed || 0); syncT = Date.now(); paused = !!isPaused;
  if (!bar) return;
  recDot.classList.toggle('paused', paused);
  var b = bar.querySelector('.ll-pause');
  b.innerHTML = paused ? PLAY_SVG : PAUSE_SVG;
  b.title = paused ? 'Resume' : 'Pause';
  timerEl.textContent = fmt(getEl());
}

function getEl() { return paused ? elSync : elSync + (Date.now() - syncT); }
function fmt(ms) {
  var s   = Math.floor(Math.max(0, ms) / 1000);
  var sec = s % 60, min = Math.floor(s / 60) % 60, hr = Math.floor(s / 3600);
  if (hr > 0) return hr + ':' + String(min).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
  return String(min).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
}

function doPause() {
  if (!bar) return;
  sync(getEl(), !paused);
  chrome.runtime.sendMessage({ target: 'background', type: paused ? 'PAUSE_RECORDING' : 'RESUME_RECORDING' });
}

function doStop() {
  chrome.runtime.sendMessage({ target: 'background', type: 'STOP_RECORDING' });
  removeToolbar();
}

// Document listeners exist only while a drag is in progress
function makeDrag(el) {
  var ox = 0, oy = 0;
  function move(e) {
    el.style.left      = (e.clientX - ox) + 'px';
    el.style.right     = 'auto';
    el.style.bottom    = 'auto';
    el.style.top       = (e.clientY - oy) + 'px';
    el.style.transform = 'none';
  }
  function up() {
    el.classList.remove('dragging');
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', up);
  }
  el.addEventListener('mousedown', function(e) {
    if (e.target.closest('.ll-btn')) return;
    var r = el.getBoundingClientRect();
    ox = e.clientX - r.left; oy = e.clientY - r.top;
    el.classList.add('dragging'); e.preventDefault();
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
}

if (!window.stashToolbarListening) {
  window.stashToolbarListening = true;
  chrome.runtime.onMessage.addListener(function(m) {
    if (m.type === 'HIDE_TOOLBAR' || (m.type === 'STATE_UPDATE' && !m.isRecording)) removeToolbar();
    else if (m.type === 'STATE_UPDATE') {
      if (!bar) createToolbar();
      sync(m.elapsed, m.isPaused);
    }
  });
}
