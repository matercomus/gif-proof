# Approving the dev load

Type: task (AFK)

## Question

A plugin that runs code fails `orca plugin dev load` with `approval_required` until someone
passes `--approve <fingerprint>`. May the agent approve while the owner sleeps?

## Resolution

Yes, for this plugin only. The owner asked for exactly this plugin, named the access it
needs, allowed loading it in dev mode, and asked that `dev watch` report `loaded`. The agent
passes only the fingerprint Orca prints, and the granted access is listed in the final
report. Anything that needs a click in Orca's UI is left for the owner.
