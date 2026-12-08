# 13. Smooth recording by default

Status: decided and built, 8 Dec 2026. Owner's request: proofs still felt like slideshows; show
real motion (the cursor gliding, clicks, scrolling, transitions) at a fluid frame rate.

## Why stills mode is choppy (measured)

- Each still is one `orca screenshot` call: about 0.38 s to start the CLI plus 0.65 to 2 s to
  capture. The recorder tops out near 4 frames a second, often less.
- Frames are kept only when the picture changes, and holds are clamped to 1.5 s, so motion
  between two stills never reaches the GIF.
- Orca exposes no DevTools endpoint or tab recorder to a plugin, so its tab cannot be
  streamed faster.

## Decision

`start` launches its own headless Chrome (`--headless=new --remote-debugging-port=0`) and
streams it with the DevTools `Page.startScreencast` (JPEG q80, every frame acked at once).
Measured 40 to 47 frames a second alone, about 30 in a real run. Agents drive that page with
`orca-gif-proof act` (goto, click, fill, type, press, hover, scroll, wait):

- An in-page script draws an eased cursor (easeInOutCubic, a slight arc), a click ripple and
  rAF smooth scrolling, then a real DevTools input event fires. Typing goes one key at a time.
- Start annotations are page overlays that follow their elements every frame. A start
  redaction with a selector also sets `opacity:0` on the element before first paint, so its
  pixels are never captured; `start` verifies that before it returns.
- `finish` keeps real time around each action (250 ms before, 900 ms after), cuts idle gaps,
  splices each `snap` in as a 1.6 s captioned hold, resamples to 20 fps and encodes once with
  palettegen/paletteuse at 960 px. A 26 s proof is about 2 MB.

`start --steps` keeps the stills recorder for Orca's own tab, its window, a terminal, or a
machine without Chrome. `--video` now belongs to stills mode.

## Resolution

Built on branch `matercomus/proof-gif-smooth-cursor`, on top of PR #1 (annotations).
Sample: `docs/proofs/gif-smooth-sample.gif` (26.3 s, 20 fps, 960x640, 2.1 MB).
