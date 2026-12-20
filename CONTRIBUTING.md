# Contributing

Thanks for helping. Issues, test reports and PRs are all welcome: results from printers and systems we don't have are some of the most useful contributions (see [#2](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/2)).

## Ground rules

These decide whether a change can be merged, so please check them before you start.

### 1. The MCP replaces Bambu Studio. It never needs Studio running.

An assistant should be able to find, slice, check and print a model, and watch the printer, with Bambu Studio closed. Studio is a parts bin, not a dependency at runtime:

- **Allowed:** loading Bambu's networking plugin and camera library from the Studio install into our own `agent/`, running Studio's command-line slicer as a one-shot process with no window, reading Studio's resources, saved login and exported presets.
- **Not allowed:** anything that needs the Studio app open, a Studio window or session, a hidden or headless Studio (Xvfb included), or the user clicking something in Studio for a tool to work.

If a feature only works with Studio running, it isn't ready yet. Find the Studio-free route (usually: how does Studio's open-source code call the plugin, and can `agent/` make the same call?), or open an issue describing what's blocking it.

### 2. The printer stays in normal cloud mode.

Users keep Bambu Handy, cloud printing and remote access. A feature must not require LAN Only mode or Developer Mode. Don't ask users to change printer settings to make a core feature work. An optional extra that needs a setting (like LAN Only Liveview) must be clearly labelled optional, with the default route still working without it.

### 3. Safety before convenience.

- Never start a print, move the bed or home the printer without fresh printer state checked right before the command.
- Tools never declare the bed clear or a plate present: they return evidence and leave the decision to the assistant and user.
- A command whose result is unknown is reported as unknown, never as success.

### 4. Test on real hardware and say what you tested.

In the PR, list the printer, firmware, OS, Studio and plugin versions, and which tools you ran. "Untested" is a fine answer; a guess isn't. `npm test` must pass.

## Known exception

`scripts/mac_camera.py` (the experimental macOS "Studio virtual camera") needs Studio running and breaks rule 1. It's being retired in [#70](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/70); please don't build on it.

## Licences

Server code is MIT. `agent/` and `signing/` are AGPL-3.0. By contributing you agree your change is released under the licence of the files it touches.
