# Panel UX intent

Type: grilling, resolved alone with ux-engine:ux-intent-discovery (owner asleep)

## Question

Who is the GIF Proofs panel for, and what must it make easy and hard?

## Resolution

Intent Brief (assumed, confirm before shipping):

- User: the developer supervising agents in Orca. Expert, glances at the panel many times a day.
- Primary action: watch the newest proof play, to judge whether the agent's change works.
- Secondary: copy the Markdown embed for a PR, open a proof full size, record a manual frame.
- Context: a sidebar about 300 px wide beside terminals, in the user's own theme; a glance,
  not a session.
- Worst case: deleting the wrong proof (the file is gone), or reading a proof as evidence for
  the wrong worktree or branch.

Design implications:

- The newest GIF sits first and plays without a click; older ones follow, newest first.
- The header always names the workspace and branch the proofs belong to, and each card
  repeats its own branch and time.
- Copy Markdown is the first action on a card; Open is second. Delete sits apart from them
  and needs a second press on an inline "Delete? / Keep" confirm, never a modal.
- A recording session shows as a banner with its frame count and the two actions that move
  it forward: Capture frame, Export GIF. With no session, one action: Record frame.
- ffmpeg missing replaces the record controls with a warning that names the install command.
- The empty state teaches the three CLI commands agents use.
- Every state is drawn: loading, empty, recording, error with the reason, no workspace,
  ffmpeg missing.
