# Bambu Cloud MCP

[![build](https://github.com/abdel-darwish-27/bambu-cloud-mcp/actions/workflows/build.yml/badge.svg)](https://github.com/abdel-darwish-27/bambu-cloud-mcp/actions/workflows/build.yml)
[![Bambu Cloud MCP on Glama](https://glama.ai/mcp/servers/abdel-darwish-27/bambu-cloud-mcp/badges/score.svg)](https://glama.ai/mcp/servers/abdel-darwish-27/bambu-cloud-mcp)

Let an AI assistant run your Bambu Lab printer: find models on MakerWorld, slice, check
overhangs, print, and watch the camera. Your printer stays in **cloud mode**, so Bambu Handy keeps
working. No LAN-only mode, no Developer Mode. This server ships without any keys: the one it needs
is copied from your own Bambu Studio during setup.

## How it differs

Other Bambu MCP servers talk to the printer directly over the LAN. Since Bambu's January 2025
firmware that means switching the printer to LAN-only + Developer Mode (losing Handy and cloud
printing), or signing commands with the private key extracted from Bambu Connect.

| | This server | [griches/bambu-mcp](https://github.com/griches/bambu-mcp) | [schwarztim/bambu-mcp](https://github.com/schwarztim/bambu-mcp) |
| --- | --- | --- | --- |
| Printer mode | Normal cloud mode, Handy keeps working | LAN-only + Developer Mode | Developer Mode recommended |
| How prints are sent | Bambu's own networking plugin, as Bambu Studio does | Local MQTT + FTPS | Local MQTT + FTPS |
| Signing key | Copied from your own Bambu Studio at setup; none is bundled | Bundled Bambu Connect key | Bambu Connect key |
| Find and download MakerWorld models | ✔ | | |
| Slice with your own Bambu Studio presets | ✔ | | |
| Plate preview and overhang check images | ✔ | | |
| Camera stills without LAN Only Liveview | ✔ (X1 SD recording) | | |
| Printer alerts in plain English | ✔ | | |
| Pause / resume / stop from the assistant | ✔ (signed on your own computer in cloud mode) | ✔ | ✔ |

The trade-off is honest: in cloud mode Bambu accepts pause, resume and stop only when they are signed
with a Bambu application certificate. This server copies one from your own Bambu Studio at setup and
signs those commands itself (see [Pause, resume and stop](#pause-resume-and-stop)).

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

In cloud mode a Bambu printer accepts `pause`, `resume` and `stop` only when they carry a signature
made with a Bambu application certificate that the printer trusts. A command sent without that
signature is refused (`mqtt message verify failed`).

Bambu Studio holds such a certificate and key. One setup step copies them from the Bambu Studio
installed on your computer. The server then signs these three commands itself and sends them
straight to the printer:

```bash
npm run setup:signing
```

It starts a hidden copy of Bambu Studio once, takes the certificate chain, the revocation list and
the key from it, and saves them in `~/.bambu-mcp/signing`, readable only by you. The memory image
it reads is deleted afterwards. No key is bundled with this server, and nothing from that folder
is printed or sent anywhere else.

- Pause, resume and stop then take about a second, from the first command on.
- The printer keeps its list of trusted certificates in memory only. The server asks the printer
  to trust the certificate again whenever it needs to, so this also works after the printer
  restarts.
- Each tool confirms the new state with the printer before it reports the command as done.
- In LAN mode none of this is needed: the commands work without the setup.
- The setup runs on Linux with Bambu Studio from Flathub. On other systems, use Bambu Handy,
  Bambu Studio or the printer screen.
- Bambu's own routes for other software, Bambu Connect and the Local Server SDK, do not offer
  pause and stop on Linux yet.

## Install

Needs Linux, Bambu Studio from Flathub (signed in once), Node 18+, `g++`, `make`, `Xvfb` (for the
signing setup), `curl`, `ffmpeg` and Python 3 with Pillow and `cryptography`.

```bash
git clone https://github.com/abdel-darwish-27/bambu-cloud-mcp.git
cd bambu-cloud-mcp
npm install && npm run build && npm run build:agent
npm run setup:signing                          # once: enables pause, resume and stop in cloud mode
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
  MakerWorld search and download, and pausing, resuming and stopping a print with commands signed
  on this computer.
- Community reports ([#2](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/2)): H2S in cloud
  mode works for status, AMS, firmware, history, chamber light and SD files. More reports welcome.
- Linux only for now. A macOS port is being tested in
  [#1](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/1).

## Limits

- **Signing depends on how Bambu's current firmware checks commands.** It was tested on an X1 with
  firmware 01.12 and Bambu Studio 2.08.02 on Linux. A firmware or Studio update can change it. If
  pause, resume and stop are refused, update Bambu Studio and run `npm run setup:signing -- --force`;
  please open an issue if that does not help.
- Bambu's [third-party integration docs](https://wiki.bambulab.com/en/software/third-party-integration)
  list a Local Server SDK with documented pause and resume support. SDK access requires approval.
  We have not verified that it can stop jobs or control an X1 while the printer stays in cloud mode
  with Handy connected, so nothing in this server uses it yet.
- If you exported presets before December 2026, run `scripts/export-presets.py` again. Older
  versions missed the X1 start G-code, which newer Bambu Studio keeps in a separate template file,
  so sliced files never loaded filament. `slice_for_print` now refuses such presets.

## Credits

Built on [griches/bambu-mcp](https://github.com/griches/bambu-mcp) (MIT). Server code is MIT.
`agent/` and `signing/` are AGPL-3.0: `agent/` uses a header from
[Bambu Studio](https://github.com/bambulab/BambuStudio), and `signing/` includes tools from
[ClusterM/open-bamboo-networking](https://github.com/ClusterM/open-bamboo-networking).
Images show [3DBenchy](https://www.3dbenchy.com/) by Creative Tools (CC BY-ND 4.0) and MakerWorld
listings by their creators. Not affiliated with Bambu Lab.

## Try it on Glama

The [Glama listing](https://glama.ai/mcp/servers/abdel-darwish-27/bambu-cloud-mcp) shows every tool and its quality score, and you can poke at it in the browser with [MCP Inspector](https://glama.ai/mcp/inspector) before installing.

## Star history

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=abdel-darwish-27%2Fbambu-cloud-mcp&amp;type=date&amp;theme=dark">
  <img width="640" alt="GitHub star history for Bambu Cloud MCP" src="https://api.star-history.com/svg?repos=abdel-darwish-27%2Fbambu-cloud-mcp&amp;type=date">
</picture>
