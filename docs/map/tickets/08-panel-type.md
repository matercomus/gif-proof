# Panel type: components or HTML

## Question

A components panel is the documented default and is testable with `orca plugin shot --act`.
Can it show a GIF that lives in the worktree? If not, can an HTML panel?

## Resolution

HTML panel (`"ui": "html"`, entry `src/panel.html`).

Why: the components `Image` takes "an image file in the plugin; never a URL", so it cannot
show a GIF from a project's `.gif-proofs/` (or legacy `.orca/gif-proofs/`). A spike (an HTML panel whose worker read a
GIF from disk and answered it as base64) rendered the GIF from both a `data:` URL and a
`blob:` URL; `orca plugin shot` confirmed it. Worker answers are capped at 1 MiB, so the
panel fetches a GIF in pieces (`proofs.read`) and builds a `Blob`.

Use the mock Orca host for worker requests and panel view tests for display states.
