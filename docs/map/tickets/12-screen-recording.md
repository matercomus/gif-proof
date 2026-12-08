# Recording desktop motion on GNOME

`start --steps --video` records motion in Orca on GNOME Wayland. The preferred backend uses Mutter’s `RecordWindow` API to obtain a PipeWire stream of the focused window. A GJS helper keeps the D-Bus connection open and GStreamer encodes the stream. If the window backend is unavailable, GNOME Shell can record the screen.

The recorder matches a fresh Orca tab screenshot against the stream to locate the tab. It stops or falls back to stills when it cannot verify the visible region. At export it crops to the tab and can produce an MP4 alongside the GIF. A raw session recording may contain the entire window or screen. Share the cropped output.

The capture backend is separate from matching, cropping and encoding. A platform contribution can implement capture and cleanup while reusing the existing export path. Check availability, loss of focus and failure to capture before reporting a backend as supported.
