# Stash

**Record. Screenshot. Stash.**  
A free, offline screen recorder that keeps everything on your device.

---

## What is Stash?

Stash is a Chrome extension for screen recording and screenshots — built privacy-first. Everything stays on your device. No accounts, no uploads, no telemetry.

## Features

- 🎥 **Screen recording** — capture your full screen, a specific tab, or your camera
- 📸 **Screenshots** — visible area, full page, or a selected region, saved as PNG or high-quality PDF
- ✏️ **Screenshot editor** — crop, arrows, shapes, text, highlight and blur, then copy or download
- 🖍️ **Annotate while recording** — draw on the page live, highlight clicks, and add a webcam bubble
- 📚 **Library** — play recordings, reopen screenshots, rename; choose how long items are kept
- ⌨️ **Shortcuts & countdown** — start recording or capture from the keyboard, with an optional 3-2-1
- 🎙️ **Audio support** — record with microphone and/or system audio
- 💾 **Local-first** — all recordings saved directly to your device
- ☁️ **Optional Google Drive** — save to Drive if you want to, never required
- ⚙️ **Configurable output** — choose resolution (up to 4K / 2160p) and format (MP4 or WebM)
- ⏸️ **Pause & resume** — full control over your recording session
- 🔒 **Offline** — works entirely without an internet connection

## Installation

Install directly from the [Chrome Web Store](https://chromewebstore.google.com/detail/stash/ehcljdhhbbchlcklpijonmkfpojdbmkh).

Or load unpacked for development:

1. Clone this repo
2. Open `chrome://extensions` in Chrome
3. Enable **Developer mode**
4. Click **Load unpacked** and select the project folder

## Project Structure

```
stash/
├── manifest.json            # Extension manifest (MV3)
├── background.js            # Service worker — state machine, message router, Drive
├── db.js                    # Shared IndexedDB + codec layer (StashDB)
├── popup.html / .js / .css  # Extension popup UI
├── content.js / .css        # In-page recording toolbar, annotate layer, click highlights
├── draw.js / .css           # Drawing board shared by the toolbar and the editor
├── view.html / .js / .css   # Screenshot editor and recording player
├── bubble.html / .js        # Webcam bubble framed into the recorded tab
├── permit.html / .js        # Asks for microphone/camera access before recording
├── camera.html / .js / .css # Dedicated camera-recording window
├── offscreen/
│   ├── offscreen.html       # Offscreen document host (loads db.js)
│   └── offscreen.js         # Tab/screen capture, encoding, screenshot stitching
└── icons/                   # Extension icons (16, 32, 48, 128px)
```

### How capture works

- **This Tab / Desktop** — recorded in the offscreen document (`tabCapture` /
  `getDisplayMedia`), stored in IndexedDB, downloaded via an anchor click from
  the persistent offscreen context. The in-page toolbar is injected only into
  the tab you start recording from — Stash has no access to other sites.
- **Camera** — opens a dedicated window (`camera.html`) with live preview and its
  own controls. Works everywhere, including restricted pages where in-page
  injection isn't allowed.
- **On-page tools** — the toolbar, annotations, click highlights and webcam bubble
  live in the tab you started from. Moving to a different site removes them (the
  recording carries on); some sites also block cameras inside the page.
- **Microphone** — Chrome can't ask for access from the hidden recorder, so Stash
  opens a small window the first time, then starts recording.
- **Format** — MP4 (H.264/AAC) is the default and is recorded natively on modern
  Chrome. Browsers without MP4 support fall back to WebM and show a notice.

## Shortcuts

| Action | Default |
|---|---|
| Start or stop recording | `Alt+Shift+R` |
| Screenshot: visible area | `Alt+Shift+V` |
| Screenshot: full page | `Alt+Shift+F` |
| Screenshot: selected region | `Alt+Shift+A` |

Change them at `chrome://extensions/shortcuts`.

## Permissions

| Permission | Why it's needed |
|---|---|
| `tabCapture` | Capture the active tab's video/audio |
| `storage` | Save settings and recordings locally |
| `scripting` | In-page toolbar + screenshot selection overlays |
| `offscreen` | Run media encoding in a background document |
| `activeTab` | Capture the visible tab for screenshots |
| `alarms` | Daily cleanup of Library items past the time you chose, long-recording check-ins |
| `notifications` | "Still recording?" prompt every 10 minutes, and problems when no popup is open |
| `identity` *(optional)* | Requested only when you connect Google Drive |

## Privacy

Stash is designed to keep your data on your device:

- No analytics or tracking
- No data sent to any server
- Google Drive integration is opt-in only, and uses OAuth, no credentials are stored by the extension

## Contributing

Pull requests are welcome. For major changes, please open an issue first to discuss what you'd like to change.
