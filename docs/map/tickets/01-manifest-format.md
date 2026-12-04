# Manifest format and execution profile

Type: research (AFK)

## Question

The brief asks for `manifestVersion: 1`. Which manifest format and execution profile does
Orca 1.4.288 need for a panel, palette commands and a Node worker written in TypeScript?

## Resolution

`manifestVersion: 2`, `execution: "trusted-worker"`, `pluginApi: 1`, `engines.orca: ">=1.4.248"`.

Why: `references/manifest.md` says "Use 2 for new plugins", and `.ts`/`.tsx` entries need
`>=1.4.246`. Commands without an `action` and `contributes.events` both need `main`, which
needs `trusted-worker`. `publisher` is left out (derived: `local` for a folder), so the
plugin key is `local.agent-gif-proof`. The id cannot start with `orca-` (reserved), so the
id is `agent-gif-proof` while the repo and CLI keep the `orca-` names.
