# Manifest format and plugin identity

The root manifest uses format 2, plugin API 1 and the trusted-worker execution profile. Orca loads the TypeScript worker directly. The worker serves the panel, registers palette commands and subscribes to workspace events.

The manifest ID is `agent-gif-proof`. Orca supplies the publisher, using `local` for a development folder and the repository owner for Git installations. See the [listing guide](../../shop.md) for the public identity and release steps.
