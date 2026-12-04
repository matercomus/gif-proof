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
