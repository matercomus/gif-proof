# Smooth browser recording

The default `start --url` opens a temporary headless Chrome profile. The recorder subscribes to DevTools `Page.startScreencast`, stores timestamped JPEG frames, and acknowledges each frame. This captures the motion between user actions.

`act` drives navigation, clicks, typing, hover and scrolling in the recording browser. An in-page overlay draws the cursor, click ripple and annotations. Selector redactions configured at start conceal matching page elements. Use `snap` to hold a captioned state.

At export the recorder keeps action windows, trims idle gaps, inserts the labelled holds and resamples to 20 fps. FFmpeg generates and applies the palette. The [gallery](../../examples/README.md) contains public-site recordings made through this workflow.
