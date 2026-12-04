# Panel type: components or HTML

Type: prototype (resolved alone with a spike)

## Question

A components panel is the documented default and is testable with `orca plugin shot --act`.
Can it show a GIF that lives in the worktree? If not, can an HTML panel?

## Resolution

HTML panel (`"ui": "html"`, entry `src/panel.html`).

Why: the components `Image` takes "an image file in the plugin; never a URL", so it cannot
show a GIF from `.orca/gif-proofs/` in a worktree. A spike (an HTML panel whose worker read a
GIF from disk and answered it as base64) rendered the GIF from both a `data:` URL and a
`blob:` URL; `orca plugin shot` confirmed it. Worker answers are capped at 1 MiB, so the
panel fetches a GIF in pieces (`proofs.read`) and builds a `Blob`.

Cost: `--act` refuses HTML panels, so the panel's buttons are driven in tests by
`debug.press`: a worker handler, reachable only through `orca plugin dev request`, that asks
the open panel to click its own control and report back.
