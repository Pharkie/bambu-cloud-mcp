# Bambu Cloud MCP

[![build](https://github.com/abdel-darwish-27/bambu-cloud-mcp/actions/workflows/build.yml/badge.svg)](https://github.com/abdel-darwish-27/bambu-cloud-mcp/actions/workflows/build.yml)
[![Bambu Cloud MCP on Glama](https://glama.ai/mcp/servers/abdel-darwish-27/bambu-cloud-mcp/badges/score.svg)](https://glama.ai/mcp/servers/abdel-darwish-27/bambu-cloud-mcp)

Let an AI assistant run your Bambu Lab printer: find models on MakerWorld, slice, check
overhangs, print, and watch the camera. Your printer stays in **cloud mode**, so Bambu Handy keeps
working. No LAN-only mode, no Developer Mode, no extracted keys.

## How it differs

Other Bambu MCP servers talk to the printer directly over the LAN. Since Bambu's January 2025
firmware that means switching the printer to LAN-only + Developer Mode (losing Handy and cloud
printing), or signing commands with the private key extracted from Bambu Connect.

| | This server | [griches/bambu-mcp](https://github.com/griches/bambu-mcp) | [schwarztim/bambu-mcp](https://github.com/schwarztim/bambu-mcp) |
| --- | --- | --- | --- |
| Printer mode | Normal cloud mode, Handy keeps working | LAN-only + Developer Mode | Developer Mode recommended |
| How prints are sent | Bambu's own networking plugin, as Bambu Studio does | Local MQTT + FTPS | Local MQTT + FTPS |
| Bambu Connect private key | Not used, not shipped | Bundled for signing | Used for signing |
| Find and download MakerWorld models | ✔ | | |
| Slice with your own Bambu Studio presets | ✔ | | |
| Plate preview and overhang check images | ✔ | | |
| Camera stills without LAN Only Liveview | ✔ (X1 SD recording) | | |
| Printer alerts in plain English | ✔ | | |
| Pause / resume / stop from the assistant | ✔ (LAN mode: direct; cloud mode: through Bambu Studio, Linux) | ✔ | ✔ |

The trade-off is honest: in cloud mode Bambu only accepts pause, resume and stop from its own apps, so this
server hands those commands to Bambu Studio's own plugin (see [Pause, resume and stop](#pause-resume-and-stop)).

## Find

<img src="docs/makerworld-search.png" width="100%" alt="makerworld_search results for benchy">

`makerworld_search` · `makerworld_model` · `makerworld_download`

## Check

<img src="docs/analyze.png" width="100%" alt="analyze_model overhang check on 3DBenchy">

`analyze_model` colours overhangs by angle, views from above and below, and ranks orientations.

## Slice

<p align="center"><img src="docs/slice.png" width="60%" alt="slice_for_print preview of 3DBenchy"></p>

`slice_for_print` uses your own Bambu Studio presets · `preview_plate`

## Print and watch

<p align="center"><img src="docs/camera.png" width="70%" alt="camera_snapshot from an X1 chamber camera"></p>

`print_file` · `camera_snapshot` · `get_status` (printer alerts in plain English) · `print_history`

<details>
<summary><b>All tools</b></summary>

| Area | Tools |
| --- | --- |
| Status | `get_status` (progress, temperatures, AMS, HMS alerts in Bambu's wording), `get_version`, `list_printers`, `print_history` |
| Control | `pause_print`, `resume_print`, `stop_print`, `set_light`; in LAN mode only: `skip_objects`, `set_speed`, `set_temperature`, `send_gcode` |
| Printing | `slice_for_print`, `preview_plate`, `print_file`; in LAN mode only: `start_print` (file on the SD card) |
| Printability | `analyze_model` |
| Camera | `camera_snapshot`, `set_recording`, `set_timelapse` |
| AMS | in LAN mode only: `change_filament`, `unload_filament`, `set_nozzle` |
| Files | `list_files`, `upload_file`, `download_file`, `delete_file` |
| MakerWorld | `makerworld_search`, `makerworld_model`, `makerworld_download` |
| Fleet | `add_printer`, `remove_printer`, `reconnect_printer` |

Image results come back as MCP image content, so the assistant can see them.
</details>

## How it stays in cloud mode

Bambu Studio talks to printers through Bambu's own networking plugin. `agent/bambu_agent` loads
that same plugin inside the Bambu Studio Flatpak, signed in as you, and calls it the way Bambu
Studio's source does. No keys are extracted or bundled.

The camera needs no setting change either: X1 printers record the chamber camera to the SD card
while printing, and `camera_snapshot` decodes the newest frame from that file.

## Pause, resume and stop

In cloud mode a Bambu printer only accepts `pause`, `resume` and `stop` when they carry protection
that Bambu's networking plugin adds only inside Bambu's signed Studio. A command sent straight from
this server is refused (`mqtt message verify failed`), even with the correct access code.

The current approach hands those three commands to Bambu Studio's own plugin. A small add-on
(`scripts/studio-bridge/`) is loaded into a second copy of Bambu Studio, which runs on a hidden
virtual screen: nothing appears on your desktop, and how you normally start Bambu Studio is not
changed. The hidden copy is started only when a pause, resume or stop is needed and is closed again
once the printer is idle. Each tool asks the printer for its new state before it reports the command
as done.

- The first pause, resume or stop after the server starts took 24 to 43 seconds in our tests: the
  server's helper signs in to Bambu and the hidden copy of Studio has to start. Commands after
  that took 1 to 5 seconds.
- The hidden copy needs about 0.9 GB of memory while it runs.
- It needs Bambu Studio from Flathub, signed in, and `Xvfb`. Build the add-on with
  `npm run build:bridge`.
- The add-on accepts only pause, resume, stop and a status request, so nothing else can be sent
  through it.
- In LAN mode the commands go straight to the printer and none of this is used.
- Set `BAMBU_STUDIO_BRIDGE=off` to switch the Bambu Studio route off.

**This is the current approach, and we are actively working on an improved one.** Starting a hidden
copy of Bambu Studio works around a check in Bambu's plugin; it is not a proper interface for other
software. We are looking at Bambu's Local Server SDK (which needs Bambu's approval) and at Bambu
Connect. Neither is verified yet for stopping a print while the printer stays in cloud mode with
Bambu Handy connected.

## Install

Needs Linux, Bambu Studio from Flathub (signed in once), Node 18+, `g++`, `make`, `Xvfb` (for
pause, resume and stop), `curl`, `ffmpeg` and Python 3 with Pillow.

```bash
git clone https://github.com/abdel-darwish-27/bambu-cloud-mcp.git
cd bambu-cloud-mcp
npm install && npm run build && npm run build:agent && npm run build:bridge
python3 scripts/export-presets.py --list          # then export your machine/process/filament presets
```

```json
{ "mcpServers": { "bambu": { "command": "node", "args": ["/path/to/bambu-cloud-mcp/dist/index.js"] } } }
```

Then ask the assistant to `add_printer` (IP, access code and serial from the printer screen).
For MakerWorld downloads, sign in once with `npm run login`. The password is masked and only sent
to Bambu Lab's login API; the resulting token is saved readable only by you.

<p align="center"><img src="docs/login.png" width="70%" alt="npm run login: MakerWorld sign-in in the terminal"></p>

## Try asking

> Find a cable organiser on MakerWorld, check it for overhangs, slice it in PLA and show me the plate.

> Is anything printing? Any alerts? Send me a camera shot.

> Slice this STL in black ABS with a 5 mm brim and print it from AMS slot 1.

## Status

See [compatibility and support](docs/compatibility.md) for tested configurations and what to include in a bug report.

Tested on an X1 (firmware 01.12) with Bambu Studio 2.08.02, printer in cloud mode.

- Working: `print_file` end to end (upload, start, AMS slot), status and alerts, print history,
  SD card files, slicing, previews, overhang check, camera frames during a print, chamber light,
  MakerWorld search and download, and pausing, resuming and stopping a print through the hidden
  Bambu Studio.
- Community reports ([#2](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/2)): H2S in cloud
  mode works for status, AMS, firmware, history, chamber light and SD files. More reports welcome.
- Linux only for now. A macOS port is being tested in
  [#1](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/1).

## Limits

- **Pause, resume and stop in cloud mode depend on Bambu Studio.** They use a hidden copy of Bambu
  Studio on Linux (see [Pause, resume and stop](#pause-resume-and-stop)). The first command after the
  server starts takes about half a minute (later ones a few seconds), and it needs Studio to be
  signed in. On other systems,
  use Bambu Handy, Bambu Studio or the printer screen.
- Bambu's [third-party integration docs](https://wiki.bambulab.com/en/software/third-party-integration)
  list a Local Server SDK with documented pause and resume support. SDK access requires approval.
  We have not verified that it can stop jobs or control an X1 while the printer stays in cloud mode
  with Handy connected, so nothing in this server uses it yet.
- If you exported presets before December 2026, run `scripts/export-presets.py` again. Older
  versions missed the X1 start G-code, which newer Bambu Studio keeps in a separate template file,
  so sliced files never loaded filament. `slice_for_print` now refuses such presets.

## Credits

Built on [griches/bambu-mcp](https://github.com/griches/bambu-mcp) (MIT). Server code is MIT;
`agent/` is AGPL-3.0 because it uses a header from [Bambu Studio](https://github.com/bambulab/BambuStudio).
Images show [3DBenchy](https://www.3dbenchy.com/) by Creative Tools (CC BY-ND 4.0) and MakerWorld
listings by their creators. Not affiliated with Bambu Lab.

## Try it on Glama

The [Glama listing](https://glama.ai/mcp/servers/abdel-darwish-27/bambu-cloud-mcp) shows every tool and its quality score, and you can poke at it in the browser with [MCP Inspector](https://glama.ai/mcp/inspector) before installing.
