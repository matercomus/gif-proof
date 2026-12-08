# CLI and worker boundaries

The CLI (`src/cli.ts`) and Orca worker (`src/worker-app.ts`) both use the worktree’s proof store. The store manages the active session, captured frames, exports, and gallery metadata. Injected command execution and clocks let tests exercise these operations in temporary directories.

Browser recording and timeline assembly live in `src/core/smooth.ts`, still image capture in `src/core/capture.ts`, and FFmpeg argument builders in `src/core/ffmpeg.ts`. The panel communicates with the worker through `src/protocol.ts`.

Orca loads the worker’s TypeScript sources directly. The standalone CLI runs those sources using Node’s built-in type stripping, with explicit `.ts` imports and no compilation step.
