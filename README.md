<p align="center"><img src="docs/brand/hero.svg" width="100%" alt="Bambu Cloud MCP. Print with your assistant. Keep Bambu Handy."></p>

<p align="center">
  <a href="https://github.com/abdel-darwish-27/bambu-cloud-mcp/actions/workflows/build.yml"><img alt="Build" src="https://github.com/abdel-darwish-27/bambu-cloud-mcp/actions/workflows/build.yml/badge.svg"></a>
  <a href="https://glama.ai/mcp/servers/abdel-darwish-27/bambu-cloud-mcp"><img alt="Bambu Cloud MCP on Glama" src="https://glama.ai/mcp/servers/abdel-darwish-27/bambu-cloud-mcp/badges/score.svg"></a>
</p>

# Bambu Cloud MCP

Find a model on MakerWorld, check how it will print, slice it with your Bambu Studio presets, and send it from your assistant. **Your printer stays in cloud mode, so Bambu Handy keeps working.**

[Quick start](#quick-start) · [See the workflow](#from-model-to-print) · [Compatibility](docs/compatibility.md) · [Star history](#star-history)

## Quick start

On **Linux**, install Bambu Studio from Flathub and sign in. You’ll also need Node.js 18+, `make`, `g++`, `curl`, `ffmpeg`, and Python 3 with Pillow.

```bash
git clone https://github.com/abdel-darwish-27/bambu-cloud-mcp.git
cd bambu-cloud-mcp
npm ci && npm run build && npm run build:agent
```

Add the server to your MCP client, replacing the path with your checkout:

```json
{ "mcpServers": { "bambu": { "command": "node", "args": ["/path/to/bambu-cloud-mcp/dist/index.js"] } } }
```

Use `add_printer` with the IP, LAN access code and serial from the printer screen, then ask for `get_status` to check the connection without starting a print.

- **Slice with your presets:** run `python3 scripts/export-presets.py --list` to see available presets, then export your machine, process and filament presets.
- **Download from MakerWorld:** run `npm run login` to sign in. Your token is stored locally.
- **Pause, resume and stop in cloud mode:** see [command signing](signing/README.md) for the separate Linux setup and limitations. Handy and the printer screen still work independently.

## From model to print

### 01 · Find a design

Search MakerWorld and view the model before downloading it.

<img src="docs/makerworld-search.png" width="100%" alt="MakerWorld search results for 3DBenchy in the assistant">

### 02 · Check and slice

See overhangs and suggested orientations, then slice with your own Bambu Studio settings. Check the toolpath preview for layout and brim before sending.

For raised lettering and other touching meshes, install Shapely 2 alongside Pillow.
It lets `analyze_model` exclude supported horizontal faces from overhang estimates.
Check `horizontal_contact_check` in the report. Sloped joins still count, and the
preview highlights partly supported triangles in full.

<p align="center"><img src="docs/analyze.png" width="100%" alt="3DBenchy overhangs highlighted by angle"></p>

<p align="center"><img src="docs/slice.png" width="70%" alt="Sliced 3DBenchy plate preview coloured by height"></p>

### 03 · Confirm, print and watch

Run `preview_plate` to see the selected plate. Confirm the printer, material, chosen AMS tray and a clear bed before using `print_file`. Once a job starts, check progress, alerts and available camera stills in the assistant, or switch to Handy.

- **Check the spool:** `preflight_print` previews a sliced plate and suggests a tray only if the printer reports one matching material and colour. Supply `remaining_g` and an explicit tray to compare your estimate of net filament left with the slicer's estimate. Without both weights, sufficiency is unknown.
- **Make another:** `save_print_recipe` keeps a local copy of the exact sliced 3MF, selected plate, printer and previous tray. `list_print_recipes` finds saved names. `prepare_reprint` checks the archived file and current AMS before showing a new preview. Keep separate names for different versions.

These checks and recipes support single-filament plates. They never upload or start a print. Confirm the actual spool and a clear bed before sending.

> Find a cable organiser on MakerWorld, check the overhangs, slice it in PLA and show me the plate before printing.

<details>
<summary><b>Tool reference</b></summary>

| Area | Tools |
| --- | --- |
| Models | `makerworld_search`, `makerworld_model`, `makerworld_download`, `analyze_model` |
| Slicing and printing | `slice_for_print`, `preview_plate`, `print_file`; `start_print` and `start_prints` for SD files in LAN mode |
| Monitoring | `get_status`, `get_version`, `print_history`, `camera_snapshot`, `check_bed_clear`, `bed_inspection_capabilities` |
| Control | `pause_print`, `resume_print`, `stop_print`, `set_light`; additional hardware, AMS and G-code controls in LAN mode |
| Files and fleet | `list_files`, `upload_file`, `download_file`, `delete_file`, `list_printers`, `add_printer`, `remove_printer`, `reconnect_printer` |

</details>

## Live bed inspection

Use `bed_inspection_capabilities` to distinguish Y-moving beds from Z-moving platforms and see which camera source it will use. See the [model-by-model compatibility matrix](docs/bed-inspection-compatibility.md) for evidence and limits. Model recognition does not enable motion automatically.

<img src="docs/bed-inspection.svg" alt="Live bed inspection: verify or home Z under supervision, capture a fresh frame, and leave clearance unknown if the plate is hidden." width="760">

<img src="docs/bed-inspection-live.jpg" alt="Real check_bed_clear output from an X1 in cloud mode: a live chamber frame with the toolhead hiding part of the plate" width="480">

*Real `check_bed_clear` output from an X1 in cloud mode. The frame is live, but the toolhead hides the back of the plate, so the result stays `unknown`.*

`check_bed_clear` returns a fresh frame from the chamber camera for a vision-capable client. It never uses SD recordings, moves the bed, changes settings, or starts a print. If no live frame is available or the image does not show the whole plate, the result is `unknown`: check the plate in person. Even with a live frame, the tool itself never declares the plate clear or authorizes a print.

**Live camera in cloud mode, no Bambu Studio running.** The bundled agent asks Bambu's networking plugin for the camera stream the same way Studio does, then reads a keyframe through Bambu's own `libBambuSource` stream library. Bambu Cloud and Handy stay on, and LAN Only Liveview is not needed. On an X1 this takes about 14 seconds for the first frame and 2 to 3 seconds after that. `camera_snapshot` uses the same path and only falls back to the SD recording when no live frame is available. If the printer has LAN Only Liveview on, the direct RTSPS stream is used as a fallback.

Optional override: set `BAMBU_STUDIO_CAMERA_CAPTURE` to a trusted executable's absolute path and `BAMBU_STUDIO_CAMERA_PRINTER` to the printer ID to use your own capture command for that printer instead. It receives one argument, a private output path for a fresh JPEG, and must exit nonzero rather than return a cached image.

**Experimental: supervised home and inspect on X1.** `home_and_inspect_bed` uses a separately configured local adapter to request native homing if Z is not referenced. It verifies Z from a fresh printer report, then takes a new live frame. If Z already reports homed, it takes the frame without requesting motion. No additional upward jog is issued. This is not an unattended pre-print check.

Set `BAMBU_STUDIO_HOME_INSPECT` to the absolute path of a trusted adapter for the same printer. It receives the printer ID and must verify the selected printer, local operator authorization and safe conditions at dispatch. The operator must be present, keep the chamber clear, and not start another job from Studio, Handy or the printer during inspection. Call with `operator_confirmed_safe_to_home: true` only after explicit confirmation for that attempt. The adapter prints `HOME_REQUESTED` only after submitting native homing, not just opening a dialog. An unverified request blocks further home attempts in the same MCP session until the operator inspects the printer and resets the session. The MCP does not ship a motion adapter.

Missing, ambiguous, or zero-valued axis telemetry rejects motion. If homing takes longer than the verification window (five status polls, roughly ten seconds after the adapter returns), treat it as unverified and check the printer before any retry. For an external capture override, the MCP checks JPEG size and markers; freshness must be enforced by that command itself.

**Tested on X1 in cloud mode:** live frames through the MCP with no Studio running, a manual home followed by a live frame, and the MCP's already-homed path. Hardware motion initiated by the MCP is not yet verified; its dispatch path is covered by fixtures. One view may still hide part of the plate.

## Compatibility

- **Verified end to end:** X1 in cloud mode, firmware 01.12, with Bambu Studio 2.08.02 on Linux.
- **Community tested:** H2S status, AMS, history, lighting, SD files and camera script. No full H2S print has been confirmed through this MCP.
- **In progress:** [Apple Silicon/macOS](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/1) and [more printer models](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/2). See [compatibility notes](docs/compatibility.md) for exact configurations and limitations.

<details>
<summary><b>How it compares and what to watch for</b></summary>

| Project | Documented workflow | Where it fits |
| --- | --- | --- |
| Bambu Cloud MCP | Print in normal cloud mode on the tested X1 | MakerWorld, presets, visual checks and Handy in one workflow |
| [griches/bambu-mcp](https://github.com/griches/bambu-mcp) | LAN Only + Developer Mode | One-line npm launch and more documented LAN-tested models |
| [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp) | LAN by default; native helper on some configurations | Packaged installs and deeper AMS and nozzle preflight |
| [Kiln](https://github.com/codeofaxel/Kiln) | LAN Only + Developer Mode for Bambu printing and control | Mixed-brand fleets and design version history |

Cloud printing uses the networking plugin in your Bambu Studio installation. Cloud-mode pause, resume and stop have a separate local signing step, which can be affected by Studio or firmware changes. Live camera frames use Bambu's own camera tunnel and are verified on the X1 so far; when no live frame is available, camera stills fall back to the SD recording and may lag behind live video. If older exported presets are missing Bambu start G-code, export them again before slicing.

</details>

## Star history

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=abdel-darwish-27%2Fbambu-cloud-mcp&amp;type=date&amp;theme=dark">
  <img width="640" alt="GitHub star history for Bambu Cloud MCP" src="https://api.star-history.com/svg?repos=abdel-darwish-27%2Fbambu-cloud-mcp&amp;type=date">
</picture>

## Credits

<img src="docs/brand/logo.svg" width="44" alt="Bambu Cloud MCP logo" align="left">

Built on [griches/bambu-mcp](https://github.com/griches/bambu-mcp). Server code is MIT; `agent/` and `signing/` are AGPL-3.0. The demonstration model is [3DBenchy](https://www.3dbenchy.com/) by Creative Tools (CC BY-ND 4.0). Not affiliated with Bambu Lab.
