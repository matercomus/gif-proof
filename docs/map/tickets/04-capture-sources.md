# Stills capture sources

| Source | What goes into the frame |
| --- | --- |
| `browser` | The worktree’s active Orca tab, obtained with `orca screenshot`. |
| `window` | The entire Orca window, obtained with `orca plugin shot <plugin-key> --window`. The plugin must be running. |
| `file` | An image supplied with `snap --file <image>`. |

The default `auto` setting can fall back from the tab to the window. Choose `--source browser` when only tab content belongs in the GIF. Smooth recording uses its own browser and captures a different source.
