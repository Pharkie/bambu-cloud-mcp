# Bed inspection compatibility

The common workflow is **identify the printer → obtain live evidence → inspect the visible plate**. Motion is a separate, opt-in capability. Knowing the kinematics does not prove a movement improves the camera view, that the printer accepts it in cloud mode, or that it is safe on that machine.

## Printer profiles

Bambu Studio's [model catalogue](https://github.com/bambulab/BambuStudio/blob/e80c5de18619d4a242c687fe2684c53fe4501ed9/resources/profiles/BBL.json) and [per-model configuration](https://github.com/bambulab/BambuStudio/tree/e80c5de18619d4a242c687fe2684c53fe4501ed9/resources/printers) were checked at the same revision. The configuration's `printer_arch` is the basis for this classification; the listed liveview routes are what Studio's profiles declare. The MCP uses the same remote (`tutk`) route through Bambu's own libraries, without the Studio app; it is verified only where the table says so.

| Models | Studio profile IDs | Physical bed motion | Camera evidence and motion eligibility |
| --- | --- | --- | --- |
| A1 mini, A1, A2L | `N1`, `N2S`, `N9` | **Y**, front to back; Z moves the toolhead relative to the bed | Studio profiles list local and remote liveview. No hardware MCP live capture or Y inspection pose verified. X1 homing is blocked. |
| X1, X1 Carbon, X1E | `BL-P002`, `BL-P001`, `C13` | **Z**, vertical platform | Live MCP capture with no Studio running, homing followed by live capture, and the MCP already-homed path verified on one X1-class unit identified as `BL-P002`, cloud mode. Experimental adapter contract restricted to that profile; no MCP-issued motion verified. Carbon and X1E motion blocked. |
| P1P, P1S | `C11`, `C12` | **Z**, vertical platform | Studio lists local liveview and has firmware-dependent remote liveview entries. P1P camera presence must be checked on the unit. No hardware MCP inspection validated. |
| P2S, P3C | `N7`, `N11` | **Z**, vertical platform | Studio lists remote liveview. P3C adds a tool changer and optional crafting tools. Neither inspection motion nor live MCP capture validated. |
| H2S, H2D, H2D Pro, H2C | `O1S`, `O1D`, `O1E`, `O1C2` | **Z**, vertical platform | Studio lists remote liveview. An H2S recording-helper result is not live bed evidence. Validate nozzle/tool, installed module, plate and active process separately. `O1C` is another upstream H2C config with the same serial prefix; reporting uses the catalogue ID `O1C2`. |
| X2D | `N6` | **Z**, vertical platform | [On macOS](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/2#issuecomment-7797055915), an external RTSPS adapter returned live 1080p frames for `check_bed_clear` and `camera_snapshot` in cloud mode with LAN Only Liveview enabled. Transient failures needed retries. Clearance stayed unknown. On Debian (Flatpak Studio 2.9.2.65, `e36e527`), an in-process MCP `camera_snapshot` call with a single-printer fixture returned a live 1920×1080 JPEG via the [native cloud helper](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/2#issuecomment-7831810847) without an adapter or LAN/SD fallback. No motion tested. Account for both nozzles. |
| H3C | `N10` | **Z**, vertical platform | Studio lists remote liveview. The optional [BirdsEye top-view camera](https://bambulab.com/en/h3c) is a candidate for better coverage, not a verified MCP source. Check installed tool and job mode before considering motion. |
| Unrecognised model or serial format | None | **Unknown** | Read-only live capture can still be attempted; no motion. Unlisted Studio development profiles without a confirmed architecture are not assumed to be compatible. |

See also Bambu's [comparison page](https://bambulab.com/en/compare), [A2L product notes](https://bambulab.com/en/a2l) for the optional cutting module, and [P3C product notes](https://bambulab.com/en/p3c) for its tool changer. Studio's [axis control implementation](https://github.com/bambulab/BambuStudio/blob/e80c5de18619d4a242c687fe2684c53fe4501ed9/src/slic3r/GUI/DeviceCore/DevAxisCtrl.cpp) selects different commands by firmware capability and changes Y/Z sign handling between CoreXY and other architectures. It is not safe to infer a universal raw jog from the axis letter.

## How the MCP uses this

- `bed_inspection_capabilities` reports the model inferred from its configured vendor serial prefix, the physical axis candidate, and which camera source it will try (`native`, `external_adapter` or `lan_liveview_only`) and whether native supervised homing is available (`native`, `not_available` or `unsupported`). It does not guarantee a frame will arrive, suitable camera pose, or authorization to move.
- `check_bed_clear` never moves hardware and never falls back to SD recordings. With no fresh frame, limited visibility, or no camera, clearance remains unknown. An open-frame printer may need a fixed external view rather than a printer-side jog.
- `home_and_inspect_bed` rejects all profiles other than the tested X1 profile before requesting motion. On the X1 it homes with Bambu's signed `back_to_center` (advertised by `fun` bit 32), then may lower the bed (Z+, CoreXY only) up to 60 mm through the plugin's encrypted, signed `gcode_line`. It never moves the bed toward the nozzle and is not an unattended clearance check. Bed slingers move the plate on Y, so a Z move would change toolhead height instead; they stay read-only. Bambu Cloud and Handy settings are not changed.

## What earns a model-specific motion profile

1. Record exact model, firmware, Studio version, mode, camera source and installed tool/plate. Establish the bed's real movement and a bounded, reproducible camera pose, including cables, docks, doors and the swept space above or around the bed.
2. Prove native dispatch refuses a busy printer or a competing job, reports real completion, and does not auto-home or disable travel limits to reach an inspection pose.
3. With a supervised, clear chamber, capture before/after from the actual MCP. Check coverage of all usable areas at the candidate pose, then use known obstructions placed safely under supervision for positive controls, including dark parts and edge locations. If it cannot see the whole usable surface or more than one view is needed, document that explicitly.
4. Test missing/unhomed/partial telemetry, dropped connections, camera loss, partial views, timeouts, stale footage and duplicate calls. No motion for unsupported hardware. No all-clear from missing evidence. Keep printing separate.
