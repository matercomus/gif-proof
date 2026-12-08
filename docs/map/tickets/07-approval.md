# Approving a development plugin

Run `orca plugin dev load .` in an Orca IDE terminal to inspect the requested access. For trusted-worker plugins the host returns `approval_required` and an approval command containing a fingerprint. Review the checkout and the grant, then run that command if you trust the plugin. A development folder reloads as its code changes.
