/* ═══════════════════════════════════════════════════════════════
   Stash — Drawing board shared by the screenshot editor (view.html)
   and the in-page annotate layer (content.js).
   ═══════════════════════════════════════════════════════════════ */

var STASH_COLORS = ['#E5484D', '#F5A524', '#16A36A', '#5B6EF5', '#0B0B0C', '#FFFFFF'];
var STASH_TOOLS = {
  pen:       ['Pen',       '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'],
  arrow:     ['Arrow',     '<path d="M5 19 19 5"/><path d="M9 5h10v10"/>'],
  rect:      ['Rectangle', '<rect x="4" y="5" width="16" height="14" rx="1"/>'],
  highlight: ['Highlight', '<rect x="3" y="8" width="18" height="8" rx="1" fill="currentColor" fill-opacity=".45"/>'],
  text:      ['Text',      '<path d="M5 6V4h14v2"/><path d="M12 4v16"/><path d="M9 20h6"/>'],
  blur:      ['Blur',      '<path d="M4 4h4v4H4zM12 4h4v4h-4zM8 8h4v4H8zM16 8h4v4h-4zM4 12h4v4H4zM12 12h4v4h-4zM8 16h4v4H8zM16 16h4v4h-4z" fill="currentColor" stroke="none"/>'],
  crop:      ['Crop',      '<path d="M6 2v16h16"/><path d="M2 6h16v16"/>'],
  undo:      ['Undo',      '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>'],
  clear:     ['Clear all', '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14h10l1-14"/>']
};

function stashRect(pts) {
  var a = pts[0], b = pts[pts.length - 1];
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

function stashDrawShape(c, s, base) {
  var a = s.pts[0], b = s.pts[s.pts.length - 1], r = stashRect(s.pts);
  c.save();
  c.strokeStyle = c.fillStyle = s.color;
  c.lineWidth = s.size; c.lineCap = c.lineJoin = 'round';
  switch (s.tool) {
  case 'pen':
    c.beginPath(); c.moveTo(a.x, a.y);
    s.pts.forEach(function(p) { c.lineTo(p.x, p.y); });
    c.stroke();
    break;
  case 'arrow': {
    var ang = Math.atan2(b.y - a.y, b.x - a.x), len = s.size * 4;
    c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y);
    [-0.5, 0.5].forEach(function(d) {
      c.moveTo(b.x, b.y); c.lineTo(b.x - len * Math.cos(ang + d), b.y - len * Math.sin(ang + d));
    });
    c.stroke();
    break;
  }
  case 'rect': c.strokeRect(r.x, r.y, r.w, r.h); break;
  case 'highlight': c.globalAlpha = 0.35; c.fillRect(r.x, r.y, r.w, r.h); break;
  case 'text':
    c.font = '600 ' + (s.size * 5) + 'px -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif';
    c.textBaseline = 'middle';
    c.fillText(s.text, a.x, a.y);
    break;
  case 'blur': {
    if (!base) break;
    // Clamp to the image: blocks sampled past its edge would be see-through
    var x = Math.max(0, Math.floor(r.x)), y = Math.max(0, Math.floor(r.y));
    var w = Math.min(base.width, Math.ceil(r.x + r.w)) - x, h = Math.min(base.height, Math.ceil(r.y + r.h)) - y;
    if (w < 1 || h < 1) break;
    var t = document.createElement('canvas'), block = s.size * 3;
    t.width = Math.max(1, Math.round(w / block)); t.height = Math.max(1, Math.round(h / block));
    t.getContext('2d').drawImage(base, x, y, w, h, 0, 0, t.width, t.height);
    c.imageSmoothingEnabled = false;
    c.drawImage(t, 0, 0, t.width, t.height, x, y, w, h);
    break;
  }
  case 'crop':
    c.setLineDash([s.size * 2, s.size * 2]); c.strokeStyle = '#5B6EF5'; c.lineWidth = s.size / 2;
    c.strokeRect(r.x, r.y, r.w, r.h);
    break;
  }
  c.restore();
}

/* `canvas` holds only the drawings; `board.base` (editor only) is the image below it.
   onchange runs before each redraw; oncrop receives the dragged rectangle. */
function stashBoard(canvas) {
  var ctx = canvas.getContext('2d'), past = [], live = null, queued = false;
  var board = { tool: 'pen', color: STASH_COLORS[0], shapes: [], base: null, onchange: null, oncrop: null };

  function scale() { return canvas.width / (canvas.getBoundingClientRect().width || 1); }
  function at(e) {
    var r = canvas.getBoundingClientRect(), k = scale();
    return { x: (e.clientX - r.left) * k, y: (e.clientY - r.top) * k };
  }
  function changed() { if (board.onchange) board.onchange(); board.redraw(); }

  board.redraw = function() {
    queued = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    board.shapes.concat(live || []).forEach(function(s) { stashDrawShape(ctx, s, board.base); });
  };
  board.push = function(shapes, base) {
    past.push({ shapes: board.shapes, base: board.base });
    board.shapes = shapes; board.base = base || board.base;
    changed();
  };
  board.undo = function() {
    var p = past.pop(); if (!p) return;
    board.shapes = p.shapes; board.base = p.base;
    changed();
  };
  board.clear = function() { if (board.shapes.length) board.push([]); };

  function askText(e, shape) {
    var inp = document.createElement('input'), done = false;
    function finish(keep) {
      if (done) return; done = true;
      shape.text = inp.value.trim(); inp.remove();
      if (keep && shape.text) board.push(board.shapes.concat(shape));
    }
    inp.className = 'stash-text';
    inp.setAttribute('aria-label', 'Annotation text');
    inp.style.left = e.clientX + 'px'; inp.style.top = e.clientY + 'px'; inp.style.color = shape.color;
    inp.onkeydown = function(k) {
      k.stopPropagation();   // typing must not trigger page or editor shortcuts
      if (k.key === 'Enter') finish(true); else if (k.key === 'Escape') finish(false);
    };
    inp.onblur = function() { finish(true); };
    document.body.appendChild(inp);
    inp.focus();
  }

  canvas.addEventListener('pointerdown', function(e) {
    if (e.button) return;
    canvas.setPointerCapture(e.pointerId);
    live = { tool: board.tool, color: board.color, size: 4 * scale(), pts: [at(e)] };
  });
  canvas.addEventListener('pointermove', function(e) {
    if (!live) return;
    if (live.tool === 'pen') live.pts.push(at(e)); else live.pts[1] = at(e);
    if (!queued) { queued = true; requestAnimationFrame(board.redraw); }
  });
  canvas.addEventListener('pointerup', function(e) {
    var s = live, r; live = null;
    if (!s) return;
    if (s.tool === 'text') { s.pts.length = 1; askText(e, s); return; }
    r = stashRect(s.pts);
    if (s.tool !== 'pen' && Math.max(r.w, r.h) < s.size) { board.redraw(); return; }   // stray click
    if (s.tool === 'crop') { board.redraw(); if (board.oncrop) board.oncrop(r); }
    else board.push(board.shapes.concat(s));
  });
  canvas.addEventListener('pointercancel', function() { live = null; board.redraw(); });
  return board;
}

/* Tool, colour, undo and clear buttons for a board */
function stashToolButtons(parent, board, tools) {
  function mark(sel, btn) {
    parent.querySelectorAll(sel).forEach(function(x) { x.setAttribute('aria-pressed', String(x === btn)); });
  }
  function add(cls, label, onclick) {
    var btn = document.createElement('button');
    btn.type = 'button'; btn.className = cls; btn.title = label; btn.setAttribute('aria-label', label);
    btn.onclick = onclick;
    parent.appendChild(btn);
    return btn;
  }
  function icon(name) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + STASH_TOOLS[name][1] + '</svg>';
  }
  tools.forEach(function(name) {
    var btn = add('stash-tool stash-pick', STASH_TOOLS[name][0], function() { board.tool = name; mark('.stash-pick', btn); });
    btn.innerHTML = icon(name);
    btn.setAttribute('aria-pressed', String(name === board.tool));
  });
  ['Red', 'Amber', 'Green', 'Blue', 'Black', 'White'].forEach(function(label, i) {
    var btn = add('stash-swatch', label, function() { board.color = STASH_COLORS[i]; mark('.stash-swatch', btn); });
    btn.style.backgroundColor = STASH_COLORS[i];
    btn.setAttribute('aria-pressed', String(STASH_COLORS[i] === board.color));
  });
  ['undo', 'clear'].forEach(function(name) {
    add('stash-tool', STASH_TOOLS[name][0], function() { board[name](); }).innerHTML = icon(name);
  });
}
