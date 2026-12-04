# Automatic capture

Type: grilling, resolved from the owner's instruction on 4 Dec

## Question

The owner asked that neither the agent nor the user has to keep triggering a capture for
every frame: recording should be seamless and automatic. How, with Orca's real API?

## Resolution

A **recorder**: `start` launches a detached background process that captures a frame every
second and keeps it only when the picture visibly changed. `finish` stops it and builds the
GIF. An agent runs two commands (`start`, `finish`); a user presses Record once and
Stop & export once. `snap --label` stays, as an optional way to add a labelled frame at a
moment that matters.

- Change detection: each capture is reduced to a small greyscale signature with ffmpeg and
  compared with the last kept frame, so a blinking cursor does not make a frame but a toast
  or a navigation does.
- Labels without typing: a browser frame is labelled with the page title when the page
  changed; other automatic frames carry the step number and time only.
- Limits: the recorder stops by itself after 120 frames or 10 minutes, and when its session
  is finished, cancelled or deleted. Its pid is in `session.json`.
- `start --manual` gives the old behaviour: frames only on `snap`.

Why a process and not a hook: `agent.tool.after` could capture exactly after each agent
action, but it needs a `contributes.hooks` entry, which changes the access the owner
approved, and it would only cover agents, not the user. A recorder covers both and needs no
new access. Hook-triggered frames with labels taken from the agent's command are a good
later addition.
