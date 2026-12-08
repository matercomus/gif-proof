# Map: orca-agent-gif-proof MVP

Local-markdown wayfinder map (no GitHub tracker).
Tickets live in `tickets/`. A ticket is closed when it has a `## Resolution`.
The owner was asleep, so the orchestrating agent resolved every ticket itself from Orca's
docs and code and recorded why.

## Destination

A working, tested Orca plugin `orca-agent-gif-proof`, merged to local `main`: agents record
GIF proofs with `orca-gif-proof start | snap | finish`, and a "GIF Proofs" sidebar panel in
Orca shows them for the focused worktree. Proven by a GIF the plugin recorded of itself.

## Notes

- Ground truth is Orca 1.4.288's own plugin docs: `orca skills get orca-plugin-authoring`
  and its `--reference references/<file>.md` pages (manifest, host-api, events, recipes,
  components, workflow, testing). Where the owner's brief differs from them, the docs win
  and the gap is recorded in [GAPS.md](GAPS.md).
- Execution is carried in this map (the brief asks for a built MVP, not only decisions).
- Skills used: wayfinder, codebase-design, ux-engine (intent discovery, review),
  writing-for-agents.
- The brief said to keep it local. The owner later asked directly for a public GitHub
  repository with an open-source license and a work-in-progress notice, so the code is at
  github.com/matercomus/orca-agent-gif-proof (MIT). Screen recordings and any frame showing
  the owner's desktop stay out of the repository; `docs/proofs/` holds test pages only.

## Decisions so far

- [Manifest format and execution profile](tickets/01-manifest-format.md): manifest v2,
  `trusted-worker`, `pluginApi: 1`, `engines.orca >=1.4.248`.
- [Capabilities](tickets/02-capabilities.md): `workspace:read`, `workspace:write`,
  `agent:read`; local commands and files need no capability in a trusted worker.
- [Skill delivery](tickets/03-skill-delivery.md): `contributes.skills` is reserved, so the
  plugin ships `skills/gif-proof/` and installs it on request (`orca-gif-proof install-skill`).
- [Capture sources](tickets/04-capture-sources.md): `orca screenshot` (browser tab), then
  `orca plugin shot --window` (Orca window), or `--file`; `orca computer` cannot screenshot
  on Linux.
- [Module layout](tickets/05-module-layout.md): one deep `ProofStore` module shared by the
  CLI and the worker, with command execution injected.
- [Storage layout](tickets/06-storage-layout.md): `.orca/gif-proofs/` in the worktree,
  self-ignoring, one JSON sidecar per GIF.
- [Approving the dev load](tickets/07-approval.md): the agent passes Orca's own fingerprint
  to `orca plugin dev load --approve`, for exactly the access the brief names.
- [Panel type: components or HTML](tickets/08-panel-type.md): HTML panel; components
  `Image` cannot show worktree files, a spike showed `blob:` GIFs render.
- [Panel UX intent](tickets/09-panel-ux.md): newest proof first and playing, workspace
  always named, delete behind an inline confirm.
- [Automatic capture](tickets/10-automatic-capture.md): `start` launches a recorder that
  keeps a frame whenever the picture changes; `snap` becomes optional.
- [Video feel](tickets/11-video-feel.md): capture about 4 frames a second, play frames with
  their real timing, draw a gliding cursor and click rings from pointer events read off the
  page. Still a GIF.
- [Screen recording](tickets/12-screen-recording.md): built as `start --video`. It records
  the Orca window through GNOME's window stream (no prompt, 30 frames a second), finds the
  browser tab inside the recording, and `finish` cuts an MP4 and a GIF from it. GNOME on
  Wayland only; it falls back to still frames when the tab is not on screen. Orca's own
  browser recorder is not reachable from a plugin.
- [Smooth recording](tickets/13-smooth-recording.md): the default `start --url` streams its
  own headless Chrome at about 30 frames a second, agents drive it with `act` (eased cursor,
  click ripple, smooth scroll), and `finish` encodes a 20 fps GIF. `start --steps` keeps the
  stills recorder.
