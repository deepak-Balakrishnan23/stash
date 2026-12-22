/* Stash — Webcam bubble, framed into the recorded tab by content.js.
   Any site could frame this page, so the camera opens only when the
   background confirms this tab is being recorded with the webcam on. */

(async function() {
  var ok = await chrome.runtime.sendMessage({ type: 'BUBBLE_OK' });
  if (!ok || !ok.allowed) return;
  try {
    var v = document.createElement('video');
    v.autoplay = v.muted = v.playsInline = true;
    v.srcObject = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 640 } } });
    document.body.appendChild(v);
  } catch (e) { document.body.textContent = 'Camera blocked on this page'; }
})();
