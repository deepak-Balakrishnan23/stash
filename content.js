/* Stash v2 — Recording Toolbar (injected on demand by background.js;
   may run more than once per page, so no initializers on shared vars.
   Not named `toolbar`: that's a built-in window property, always truthy) */

var bar, timerEl, recDot, timerIv, elSync, syncT, paused, ink, board, camBubble, clicksOn;
var PAUSE_SVG = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
var PLAY_SVG  = '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>';

var DRAW_SVG  = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';
var CAM_SVG   = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="9" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>';

function createToolbar(opts) {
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
    '<button class="ll-btn ll-draw" title="Annotate" aria-label="Annotate" aria-pressed="false">' + DRAW_SVG + '</button>' +
    (opts.webcam ? '<button class="ll-btn ll-cam" title="Webcam" aria-label="Webcam" aria-pressed="true">' + CAM_SVG + '</button>' : '') +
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
  bar.querySelector('.ll-draw').onclick  = function(e) { if (e.isTrusted) setDrawing(!isDrawing()); };
  makeDrag(bar);

  if (opts.webcam) {
    bar.querySelector('.ll-cam').onclick = function(e) { if (e.isTrusted) setBubble(!camBubble); };
    setBubble(true);
  }
  clicksOn = !!opts.clickFx;
  document.addEventListener('pointerdown', showClick, true);
  document.addEventListener('keydown', escDrawing, true);
  window.addEventListener('resize', sizeInk);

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
  setBubble(false);
  if (ink) ink.remove();
  ink = board = null;
  document.removeEventListener('pointerdown', showClick, true);
  document.removeEventListener('keydown', escDrawing, true);
  window.removeEventListener('resize', sizeInk);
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

/* ── Annotate: draw over the page while recording ───────────── */

function isDrawing() { return !!ink && ink.classList.contains('on'); }

function setDrawing(on) {
  if (!ink && on) {
    ink = document.createElement('canvas'); ink.id = 'stash-ink';
    document.body.appendChild(ink);
    board = stashBoard(ink);
    sizeInk();
    var tools = document.createElement('div'); tools.className = 'stash-tools ll-tools';
    stashToolButtons(tools, board, ['pen', 'arrow', 'rect', 'highlight', 'text']);
    bar.appendChild(tools);
  }
  if (!ink) return;
  ink.classList.toggle('on', on);
  bar.querySelector('.ll-tools').hidden = !on;
  bar.querySelector('.ll-draw').setAttribute('aria-pressed', String(on));
  placeTools();
}

// Tools sit above the bar unless it has been dragged to the top of the page
function placeTools() { bar.classList.toggle('ll-top', bar.getBoundingClientRect().top < 70); }

function sizeInk() {
  if (!ink) return;
  var k = window.devicePixelRatio || 1;
  ink.width = window.innerWidth * k; ink.height = window.innerHeight * k;
  board.redraw();
}

function escDrawing(e) { if (e.key === 'Escape' && isDrawing()) setDrawing(false); }

/* ── Click highlights ───────────────────────────────────────── */

function showClick(e) {
  if (!clicksOn || isDrawing() || (e.target.closest && e.target.closest('#stash-toolbar,#stash-cam'))) return;
  var dot = document.createElement('div'); dot.className = 'stash-click';
  dot.style.left = e.clientX + 'px'; dot.style.top = e.clientY + 'px';
  document.body.appendChild(dot);
  setTimeout(function() { dot.remove(); }, 600);
}

/* ── Webcam bubble: drag to move, click to resize ───────────── */

function setBubble(on) {
  if (camBubble) { camBubble.remove(); camBubble = null; }
  if (on) {
    var frame = document.createElement('iframe');
    frame.allow = 'camera'; frame.title = 'Webcam'; frame.src = chrome.runtime.getURL('bubble.html');
    camBubble = document.createElement('div'); camBubble.id = 'stash-cam';
    camBubble.title = 'Drag to move, click to resize';
    camBubble.appendChild(frame);
    document.body.appendChild(camBubble);
    makeDrag(camBubble, function(el) { el.classList.toggle('big'); });
  }
  var btn = bar.querySelector('.ll-cam');
  if (btn) btn.setAttribute('aria-pressed', String(!!on));
}

// Document listeners exist only while a drag is in progress
function makeDrag(el, onTap) {
  var ox = 0, oy = 0, moved = false;
  function move(e) {
    moved = true;
    el.style.left      = (e.clientX - ox) + 'px';
    el.style.right     = 'auto';
    el.style.bottom    = 'auto';
    el.style.top       = (e.clientY - oy) + 'px';
    el.style.transform = 'none';
  }
  function up() {
    el.classList.remove('dragging');
    if (!moved && onTap) onTap(el);
    if (bar) placeTools();
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', up);
  }
  el.addEventListener('mousedown', function(e) {
    if (e.target.closest('button')) return;
    moved = false;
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
      if (!bar) createToolbar(m);
      sync(m.elapsed, m.isPaused);
    }
  });
}
