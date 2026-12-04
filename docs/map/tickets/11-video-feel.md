# 11. Make proofs play like short videos

Status: decided, 4 Dec 2026. Owner's request: "I want the gifs to feel less like a slide show
more like short videos", with a pointer to how Antigravity does it.

## What Antigravity and others do

Research on 4 Dec 2026 (sources in the build log, not repeated here):

- Antigravity does not record true video. First-hand reports describe still screenshots taken
  a few times a second plus an action log, encoded afterwards (WebP in early builds, WebM and
  MP4 now). Its live view draws a synthetic cursor that moves between targets.
- Playwright records a screencast and times frames from the clock: the last frame is repeated
  until the next one arrives. With `show: actions` it outlines the target and adds a caption.
- Claude in Chrome's GIF recorder draws click circles, action labels and a progress bar.
- No tool found uses crossfades or motion interpolation. They smear text.

So the video feel comes from three things: more frames, real timing, and a visible cursor.

## What Orca allows (measured here)

- No screencast or video command exists in Orca's CLI. A capture is one `orca screenshot`.
- One screenshot takes about 515 ms. Four overlapping calls finish in about 1 s, so about
  4 frames a second is the ceiling.
- `orca eval` runs JavaScript in the page. A listener installed that way sees the clicks
  `orca click` makes as trusted events with page coordinates, in the same pixel space as the
  screenshot. `orca fill` raises no key events, so typing is read from `input` events.

## Decision

1. **Denser capture.** The recorder ticks every 250 ms and lets captures overlap. It still
   keeps a frame only when the picture changed; each kept frame carries its capture time.
2. **Real timing.** `finish` shows each frame as long as it was on screen. A frame is never
   held longer than 1.5 s, so waiting is cut and the action plays at true speed. The last
   frame holds for 2 s. `finish --fps N` keeps the old fixed-rate output.
3. **Cursor and click marks.** While recording a browser tab the recorder reads pointer events
   from the page (`Session.pointer`). `finish` draws an arrow that glides to each target with
   easing and a ring where it clicks. No pointer data means no cursor; the GIF still builds.
4. **Captions stay.** A label shows from its frame until the next label, not for one frame.
5. **Still a GIF.** The brief asks for a GIF and Markdown embeds need one. Width is capped at
   960 px and `finish` warns above 10 MB, GitHub's image limit.
6. **Limits.** 600 frames or 600 s, up from 120 frames, because frames now arrive faster.

## Rejected

- Crossfades and `minterpolate`: no comparable tool uses them and they blur text.
- MP4 or WebM output: smoother and smaller, but not embeddable as an image and not the brief.
  Worth adding later as `finish --format`.
- Reading pointer targets from the agent's own commands: it would need the agent to report
  each action, which breaks "start, work, finish".

## Costs

- The recorder runs one `orca eval` about twice a second on the recorded page. The listener is
  passive and stores events in `sessionStorage`, so a click that navigates within the same
  site is not lost; a click that leaves the site is.
- Recording the Orca window has no pointer data, and the panel's own live banner would feed
  the recorder a change on every kept frame. The panel therefore shows a static banner while
  the window is the source.
