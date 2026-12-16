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
| Monitoring | `get_status`, `get_version`, `print_history`, `camera_snapshot` |
| Control | `pause_print`, `resume_print`, `stop_print`, `set_light`; additional hardware, AMS and G-code controls in LAN mode |
| Files and fleet | `list_files`, `upload_file`, `download_file`, `delete_file`, `list_printers`, `add_printer`, `remove_printer`, `reconnect_printer` |

</details>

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

Cloud printing uses the networking plugin in your Bambu Studio installation. Cloud-mode pause, resume and stop have a separate local signing step, which can be affected by Studio or firmware changes. Camera stills can use the SD recording on supported printers and may lag behind live video. If older exported presets are missing Bambu start G-code, export them again before slicing.

</details>

## Star history

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=abdel-darwish-27%2Fbambu-cloud-mcp&amp;type=date&amp;theme=dark">
  <img width="640" alt="GitHub star history for Bambu Cloud MCP" src="https://api.star-history.com/svg?repos=abdel-darwish-27%2Fbambu-cloud-mcp&amp;type=date">
</picture>

## Credits

<img src="docs/brand/logo.svg" width="44" alt="Bambu Cloud MCP logo" align="left">

Built on [griches/bambu-mcp](https://github.com/griches/bambu-mcp). Server code is MIT; `agent/` and `signing/` are AGPL-3.0. The demonstration model is [3DBenchy](https://www.3dbenchy.com/) by Creative Tools (CC BY-ND 4.0). Not affiliated with Bambu Lab.
