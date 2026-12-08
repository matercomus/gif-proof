# Automatic still capture

With `start --steps`, a detached recorder periodically captures the selected source. It reduces each image to a small grayscale signature and compares it with the most recent accepted frame. A change such as a navigation or a toast produces a frame. A `snap --label` adds a captioned frame on demand.

The recorder stops at the frame or time limit, or when the session finishes or is cancelled. `start --steps --manual` captures only explicit snaps. This design supports both human and agent actions without installing a hook into every agent tool call.
