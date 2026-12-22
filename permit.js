/* Stash — Asks for the microphone/camera on a visible page (the offscreen
   recorder can't show Chrome's prompt), then hands back to the recording.
   permit.html?tab=<id>&audio=1&video=1[&again=1] */

var q = new URLSearchParams(location.search);

function go(access) {
  chrome.runtime.sendMessage({ type: 'START_RECORDING', tabId: Number(q.get('tab')), access: access }).catch(function() {});
  window.close();
}

document.getElementById('skip').onclick = function() { go('skip'); };

// Back here because access ended with the last window: it was "Allow this time"
if (q.has('again')) {
  document.getElementById('head').textContent = 'Chrome only allowed that once';
  document.getElementById('skip').hidden = false;
}

navigator.mediaDevices.getUserMedia({ audio: q.has('audio'), video: q.has('video') }).then(function(stream) {
  stream.getTracks().forEach(function(t) { t.stop(); });
  go('granted');
}, function(e) {
  document.getElementById('head').textContent = 'No access to your ' + [q.has('audio') && 'microphone', q.has('video') && 'camera'].filter(Boolean).join(' or ');
  document.getElementById('text').textContent = e.name === 'NotFoundError'
    ? 'Chrome could not find the device. Connect it and try again, or carry on without it.'
    : 'Allow it from the icon in this window’s address bar and try again, or carry on without it.';
  document.getElementById('skip').hidden = false;
});
