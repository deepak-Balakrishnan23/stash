/* ═══════════════════════════════════════════════════════════════
   Stash — Opens one Library item: screenshots in the editor,
   recordings in a player.   view.html?id=<library id>
   ═══════════════════════════════════════════════════════════════ */

function $(id) { return document.getElementById(id); }
var id = new URLSearchParams(location.search).get('id');
var title = 'Stash', board = null, dirty = false, noteTm;

function note(text) {
  $('note').textContent = text; $('note').classList.add('show');
  clearTimeout(noteTm); noteTm = setTimeout(function() { $('note').classList.remove('show'); }, 2500);
}

(async function() {
  try {
    var recs = (await chrome.storage.local.get('recordings')).recordings || [];
    var rec = recs.find(function(r) { return r.id === id; });
    var blob = rec && await stashGetBlob(id);
    if (!blob) { $('msg').textContent = 'This item is no longer in your Library.'; return; }
    title = rec.title;
    $('title').textContent = document.title = title;
    if (rec.kind === 'shot') await openShot(blob); else openVideo(blob, rec.format);
    $('actions').hidden = false;
  } catch (e) { $('msg').textContent = 'Could not open this item: ' + e.message; }
})();

function openVideo(blob, format) {
  var v = document.createElement('video');
  v.controls = true; v.src = URL.createObjectURL(blob);
  // Recorded files can lack a duration; seeking far ahead makes Chrome work it out
  v.addEventListener('loadedmetadata', function() {
    if (v.duration !== Infinity) return;
    v.addEventListener('durationchange', function() { v.currentTime = 0; }, { once: true });
    v.currentTime = 1e9;
  }, { once: true });
  $('stage').replaceChildren(v);
  $('copy').hidden = $('pdf').hidden = true;
  $('save').onclick = function() { stashDownloadBlob(blob, stashSafeName(title) + '.' + format); };
}

function newCanvas(w, h) { var c = document.createElement('canvas'); c.width = w; c.height = h; return c; }

async function openShot(blob) {
  var bmp = await createImageBitmap(blob);
  var base = newCanvas(bmp.width, bmp.height), ink = newCanvas(bmp.width, bmp.height);
  base.getContext('2d').drawImage(bmp, 0, 0); bmp.close();
  ink.className = 'ink';
  var paper = document.createElement('div'); paper.className = 'paper';
  $('stage').replaceChildren(paper);

  board = stashBoard(ink);
  board.base = base; board.tool = 'arrow';
  var shown = null;
  function layout() {
    if (shown === board.base) return;
    shown = board.base;
    ink.width = shown.width; ink.height = shown.height;
    paper.style.width = shown.width / (window.devicePixelRatio || 1) + 'px';
    paper.replaceChildren(shown, ink);
  }
  layout();
  board.onchange = function() { dirty = true; layout(); };
  board.oncrop = function(r) {
    var x = Math.max(0, Math.round(r.x)), y = Math.max(0, Math.round(r.y));
    var w = Math.min(board.base.width, Math.round(r.x + r.w)) - x, h = Math.min(board.base.height, Math.round(r.y + r.h)) - y;
    if (w < 8 || h < 8) return;
    var cut = newCanvas(w, h);
    cut.getContext('2d').drawImage(board.base, x, y, w, h, 0, 0, w, h);
    board.push(board.shapes.map(function(s) {
      return Object.assign({}, s, { pts: s.pts.map(function(p) { return { x: p.x - x, y: p.y - y }; }) });
    }), cut);
  };
  stashToolButtons($('tools'), board, ['arrow', 'pen', 'rect', 'highlight', 'text', 'blur', 'crop']);
  $('tools').hidden = false;

  $('save').onclick = function() { exportAs('png'); };
  $('pdf').onclick  = function() { exportAs('pdf'); };
  $('copy').onclick = copy;
  window.addEventListener('keydown', function(e) {
    if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
    var act = { z: board.undo, c: copy, s: function() { exportAs('png'); } }[e.key.toLowerCase()];
    if (act) { e.preventDefault(); act(); }
  });
  // The Library keeps the original, so unsaved markup would be lost
  window.addEventListener('beforeunload', function(e) { if (dirty) e.preventDefault(); });
}

function flatten() {
  var out = newCanvas(board.base.width, board.base.height), c = out.getContext('2d');
  c.drawImage(board.base, 0, 0);
  board.shapes.forEach(function(s) { stashDrawShape(c, s, board.base); });
  return out;
}

async function exportAs(format) {
  try {
    stashDownloadBlob(await stashCanvasBlob(flatten(), format), stashSafeName(title) + '.' + format);
    dirty = false; note('Saved to Downloads');
  } catch (e) { note('Could not save: ' + e.message); }
}

async function copy() {
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': stashCanvasBlob(flatten(), 'png') })]);
    dirty = false; note('Copied to clipboard');
  } catch (e) { note('Could not copy: ' + e.message); }
}
