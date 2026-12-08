# Public-site gallery

Recorded on 2026-12-08 with this checkout's CLI, in smooth mode at 20 fps.
Both examples use actual public sites in fresh browser profiles: no login,
private application, desktop capture, or synthetic page. Captions and marks are
added by the recorder. Source sites and their owners do not endorse these examples.

| Example | Playback | Size | What to watch |
| --- | --- | --- | --- |
| [Python walkthrough](hero.gif) | 11.85 s · 237 frames · 800 × 534 | 1,772,723 bytes (1.69 MiB) | Smooth scroll, real navigation click, marker, outline, numbered badges and text |
| [Wikipedia mosaic](wikipedia-mosaic.gif) | 11.85 s · 237 frames · 800 × 534 | 2,277,965 bytes (2.17 MiB) | Click ripple, section navigation, scroll and a persistent mosaic over the Appearance sidebar |

![Python walkthrough](hero.gif)

![Wikipedia mosaic demonstration](wikipedia-mosaic.gif)

## Try the same steps

From the project where the GIF should live, run the clone’s CLI with Node. The commands below are arguments to `gif-proof`. Use `finish --out` with a path inside the recording project.

1. **Python:** `start --url https://www.python.org/about/`, then `snap` the opening
   state with a `highlight` and numbered `badge` on `h1`. Run `act scroll 510`,
   outline and badge `a[href="/about/apps/#web-and-internet-development"]`, then
   `act click 'a[href="/about/apps/#web-and-internet-development"]'` and snap the result.
2. **Wikipedia:** start at `https://en.wikipedia.org/wiki/GIF` with the annotations
   below. Highlight and badge `#firstHeading`, click `a[href="#History"]`, outline
   and badge `#History`, then `act scroll 430` and snap the result.
3. Use short captions on each `snap` and optional corner `text` annotations.
   Export with `finish --max-width 800 --out exports/hero.gif` (or
   `exports/wikipedia-mosaic.gif`).

```json
[{"kind":"redact","selector":"#vector-appearance"},
 {"kind":"text","position":"top-right","text":"Mosaic demo · public content"}]
```

The mosaic demonstrates selector-based redaction on **public content**. It follows
the Appearance sidebar as the page scrolls. Both fresh exports were decoded in
full: frame counts and summed delays match the CLI's plans exactly. Decoded
contact sheets were visually inspected for loaded pages, motion, marks and
public-only content. Raw recordings and inspection images remain outside the
repository. No post-export image edits were applied.

## Sources and credits

- **Python:** Python Software Foundation, [About Python](https://www.python.org/about/)
  and [Applications for Python](https://www.python.org/about/apps/#web-and-internet-development).
  Website content and artwork remain their owners' property; see
  [legal information](https://www.python.org/about/legal/) and
  [trademark policy](https://www.python.org/psf/trademarks/). The repository's MIT
  license does not relicense PSF artwork.
- **Wikipedia:** Wikipedia contributors, [GIF](https://en.wikipedia.org/wiki/GIF),
  [contributor history](https://en.wikipedia.org/w/index.php?title=GIF&action=history),
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
  Visible media: [Rotating earth (large).gif](https://commons.wikimedia.org/wiki/File:Rotating_earth_(large).gif)
  by Marvel, based on NASA imagery, [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/);
  [Under-Construction-Bulldozer.gif](https://commons.wikimedia.org/wiki/File:Under-Construction-Bulldozer.gif)
  by JMichaelTX and [Eokxd.gif](https://commons.wikimedia.org/wiki/File:Eokxd.gif)
  by حسن اكبر, both CC BY-SA 4.0. The resized, captioned and masked Wikipedia
  recording is distributed under CC BY-SA 4.0 with these credits retained.
  Wikipedia branding remains subject to its owners' rights.
