# 12. True screen recording for animation proofs

Status: explored on 4 Dec 2026. The owner approved building Route A the same day ("you can try
the screen recording build we will se how it fairs"); it is built as an opt-in mode. Owner's request: "explore potential screen recording
not just capturing stills for proofs on uiux animations etc that require higher fps".

Stills top out near 4 frames a second (ticket 11). An easing curve, a hover transition or a
scroll effect needs 30 or more. Three routes exist; two were proven on this machine.

## Route A: record the real screen (proven)

GNOME Shell has a recorder on D-Bus, `org.gnome.Shell.Screencast` (`ScreencastArea`,
`StopScreencast`). Tried here on GNOME 51, Wayland:

- No permission prompt. A 3 s recording of an 800x450 area gave an H.264 MP4 with 120 frames,
  mean gap 25 ms (about 39 frames a second), real content, real cursor.
- The recording belongs to the D-Bus connection that started it. `gdbus call` exits and the
  file is cut off at 48 bytes, so a helper must hold the connection from start to stop. Node
  has no D-Bus client without packages; Python with `gi` (present on GNOME) works.

Limits:

- It records a screen area, not a tab. Orca must be visible and on top for the whole run, and
  anything else in that area (a notification, another window) is recorded too.
- Wayland hides window positions (`org.gnome.Shell.Introspect.GetWindows` is denied). The
  recorder would capture the monitor and find the tab by matching one `orca screenshot`
  against a video frame, then crop.
- GNOME only. Elsewhere: the desktop portal's ScreenCast on other Wayland desktops (one
  approval click, kept by a restore token), `x11grab` on X11, `avfoundation` or
  `screencapture -v` on macOS, `ddagrab` on Windows. None of those were tried.
- ffmpeg here has no PipeWire input; `gst-launch-1.0 pipewiresrc` is installed for the portal
  route. `wf-recorder`, `grim` and OBS are not installed. Orca runs native Wayland, so
  `x11grab` sees nothing.

## Route A2: record only the Orca window (proven, chosen)

After the owner said to pick the best option overall, a second GNOME route was tried.
`org.gnome.Mutter.ScreenCast` needs no prompt either: `CreateSession`, `RecordWindow` with no
window id (it records the focused window), `Start`, and a PipeWire stream appears that
`gst-launch-1.0 pipewiresrc` can encode. Tried here: 105 frames in 3.8 s.

- The stream holds the Orca window and nothing else: no top bar, no notifications, no other
  window. A whole-screen recording (`RecordMonitor`, or Route A) holds all of those.
- It arrives at twice the logical size (3072x1920 on a 1536x960 logical screen), so it is
  scaled down while recording.
- It records whichever window has focus. The recorder checks a still against the stream one
  second in and stops when Orca is not the focused window.

Also tried and dead on this machine: `ffmpeg -f x11grab` (black frames, Orca is native
Wayland), `ffmpeg -f kmsgrab` (cannot open the display device), and `getDisplayMedia` inside
the page (permission denied).

**Choice:** window-only recording (A2) is the main backend on GNOME; whole-screen recording
(A) is the fallback when GStreamer's PipeWire source is missing. Capture sits behind one small
interface so ffmpeg backends for X11, macOS and Windows can be added; those are untested.

## Route B: step the page's animations (proven)

`orca eval` can pause every CSS and Web Animations API animation on the page
(`document.getAnimations()`), set `currentTime` to an exact value, and `orca screenshot` takes
the frame. Tried on a page with a 2 s keyframe animation: six steps gave six exact frames.

- Any frame rate, perfectly even, no dropped frames, works on a tab that is not visible, on
  every platform. Nothing but the page is captured.
- Slow to make: about 0.9 s a frame, so a 2 s animation at 30 frames a second takes about a
  minute.
- Only CSS animations, transitions and Web Animations. JavaScript-driven motion, canvas, video
  and anything driven by real pointer movement does not step. It also freezes the page's own
  clock while it runs, so it proves how an animation looks, not how the app behaves live.

## Route C: Orca's own browser recorder (blocked)

Orca bundles `agent-browser`, which has `record start <path>` and `record stop` (WebM or MP4,
with cursor). Orca's CLI does not expose it and none of Orca's local ports answer as a
DevTools endpoint, so a plugin cannot reach it without Orca internals. This would be the best
route: tab only, no screen, every platform. It needs a change in Orca, for example
`orca record start|stop`.

## Recommendation

- Build Route A as an opt-in `start --video` on GNOME, falling back to stills elsewhere, and
  keep the MP4 beside the GIF so the panel can play real video. It is the only route that
  shows true motion of anything on screen.
- Add Route B as `orca-gif-proof animate --fps 30` for the narrow case of proving one CSS
  transition exactly.
- Ask Orca for Route C and move to it when it exists.

Route A is being built as a separate module, `src/core/screencast.ts`. A proof is cut from the
recording only when the tab is found in it; otherwise the still frames are used.

## Resolution

Built on 4 Dec 2026 as `start --video`, using Route A2 (GNOME's window stream) with the
whole-screen recorder as a second backend.

- **What it does:** `start --video` records the Orca window at up to 30 frames a second with
  no prompt. `finish` finds the browser tab inside the recording, then cuts an MP4 and a GIF
  from it. The panel plays the MP4 and falls back to the GIF.
- **When it cannot record:** `start` says why and the proof is built from still frames. This
  happens when the tab is not visible on screen, when the screen is locked (GNOME refuses new
  recordings), and on any desktop other than GNOME on Wayland.
- **Verified:** the module recorded the Orca window live and found the tab (match 0.988,
  30 frames a second). Detection works inside the plugin worker, which Orca starts without the
  session's environment variables, by asking the session bus.
- **Not verified:** a full `start --video` to `finish` run through the store on a real
  screen. The screen was locked for the rest of the build night, and GNOME refuses to record
  then. The store's video path is covered by tests with a stand-in recorder.
- **Not built:** Route B (`animate`, stepping CSS animations) and Route C (Orca's own
  recorder, not reachable from a plugin).
- **Privacy:** a raw recording shows the whole Orca window. It stays in the session folder
  and is deleted at `finish`; only the cropped tab reaches the proof.
