import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetManager } from "../fleet-manager.js";
import type { PrinterStatus } from "../types.js";
import { effectiveModel } from "../bed-inspection-models.js";
import { describeAlerts } from "../hms.js";
import { slotLabel } from "../print-preflight.js";

function formatGcodeState(state: string): string {
  const states: Record<string, string> = {
    IDLE: "Idle",
    PREPARE: "Preparing",
    RUNNING: "Running",
    PAUSE: "Paused",
    FINISH: "Finished",
    FAILED: "Failed",
  };
  return states[state] || state;
}

function formatPrintStage(stage: number | string): string {
  const stages: Record<string, string> = {
    "-1": "Idle",
    "0": "Printing",
    "1": "Auto bed leveling",
    "2": "Heatbed preheating",
    "3": "Sweeping XY mech mode",
    "4": "Changing filament",
    "5": "M400 pause",
    "6": "Paused due to filament runout",
    "7": "Heating hotend",
    "8": "Calibrating extrusion",
    "9": "Scanning bed surface",
    "10": "Inspecting first layer",
    "11": "Identifying build plate type",
    "12": "Calibrating micro lidar",
    "13": "Homing toolhead",
    "14": "Cleaning nozzle tip",
    "15": "Checking extruder temperature",
    "16": "Paused by user",
    "17": "Pause - front cover falling",
    "18": "Calibrating micro lidar",
    "19": "Calibrating extrusion flow",
    "20": "Paused - nozzle temp malfunction",
    "21": "Paused - heat bed temp malfunction",
  };
  return stages[String(stage)] || `Unknown stage: ${stage}`;
}

type Tray = { id: string; tray_color?: string; tray_type?: string; tray_sub_brands?: string; remain?: number; tag_uid?: string };

/** An RFID-tagged spool: the AMS only measures what is left on those, others report remain 0. */
const tagged = (tray: Tray) => /[1-9a-f]/i.test(tray.tag_uid ?? "");

function describeTray(tray: Tray): string {
  if (!tray.tray_type) return "empty";
  const name = tray.tray_sub_brands || tray.tray_type;
  const rgb = tray.tray_color?.match(/^([\da-f]{6})/i)?.[1];
  const parts = [name, rgb ? `#${rgb.toUpperCase()}` : "unknown colour"];
  if (typeof tray.remain === "number" && (tray.remain > 0 || (tray.remain === 0 && tagged(tray)))) parts.push(`${tray.remain}% left`);
  return parts.join(", ");
}

// Read individual hex digits so long firmware flag strings never lose precision.
function hexDigit(value: unknown, offset: number): number | undefined {
  if (typeof value !== "string") return;
  const digits = value.trim().replace(/^0x/i, "");
  if (digits.length <= offset || !/^[0-9a-f]+$/i.test(digits)) return;
  return parseInt(digits[digits.length - 1 - offset], 16);
}

/** Studio DevFilaSystem reads the direct extruder from AMS info bits 8–11. */
function x2dNozzle(status: PrinterStatus, id: string): string | undefined {
  const units = status.ams?.ams?.filter(unit => unit.id === id);
  if (units?.length !== 1 || !/^[0-3]$/.test(id)) return;
  const extruder = hexDigit(units[0].info, 2);
  if (extruder !== 0 && extruder !== 1) return; // Includes switch routes (0xe).
  const mounted = status.device?.nozzle?.info?.filter(n => n.id === extruder);
  if (mounted?.length !== 1) return;
  const diameter = mounted[0].diameter;
  if (typeof diameter !== "number" || !Number.isFinite(diameter) || diameter <= 0) return;
  return `${EXTRUDER_NAMES[extruder]} nozzle ${diameter} mm`;
}

/**
 * AMS section of the status report, one heading per unit so trays on printers
 * with several AMS units can be told apart. Trays use the slot names Bambu
 * Studio and the printer screen use (A1-D4), plus the global slot index that
 * the print tools take. AMS HT units (ids 128 and up) are named HT1, HT2, ...
 */
export function formatAmsLines(status: PrinterStatus, x2d = false): string[] {
  const units = status.ams?.ams ?? [];
  if (!units.length) return [];
  const loaded = Number(status.ams?.tray_now);
  const lines: string[] = [];
  for (const unit of units) {
    const id = Number(unit.id);
    const ht = id >= 128;
    const heading = ht ? `AMS HT ${id - 127}` : `AMS ${id + 1}`;
    const env = [
      unit.temp ? `${unit.temp} °C` : "",
      unit.humidity_raw ? `humidity ${unit.humidity_raw}%` : "",
    ].filter(Boolean);
    const nozzle = x2d && x2dNozzle(status, unit.id);
    if (nozzle) env.push(nozzle);
    lines.push(`\n**${heading}**${env.length ? ` (${env.join(", ")})` : ""}`);
    for (const tray of unit.tray ?? []) {
      const slot = ht ? id : id * 4 + Number(tray.id);
      const label = ht ? `HT${id - 127}` : slotLabel(slot);
      const now = slot === loaded ? " (loaded)" : "";
      lines.push(`- ${label} [slot ${slot}]: ${describeTray(tray)}${now}`);
    }
  }
  return lines;
}

/** "External spool" section of the status report: one line per holder with filament loaded. */
export function formatExternalSpoolLines(status: PrinterStatus): string[] {
  const loaded = (status.vir_slot ?? []).filter((spool) => spool.tray_type);
  if (!loaded.length) return [];
  return [
    "\n**External spool:**",
    ...loaded.map((spool) => {
      const rgb = spool.tray_color?.match(/^([\da-f]{6})/i)?.[1];
      const colour = rgb ? `#${rgb.toUpperCase()}` : "unknown colour";
      return `- External (${spool.id}): ${spool.tray_sub_brands || spool.tray_type}, ${colour}`;
    }),
  ];
}

function formatStatusMarkdown(
  name: string,
  status: PrinterStatus,
  alerts: string[] = [],
  model?: string,
): string {
  if (!status || Object.keys(status).length === 0) {
    return `## ${name}\nNo status data available. Printer may be offline or not yet reporting.`;
  }

  const lines = [`## ${name}\n`];

  const gcodeState = status.gcode_state || "UNKNOWN";
  lines.push(`**Status:** ${formatGcodeState(gcodeState)}`);
  if (alerts.length) {
    lines.push("**Printer alerts:**");
    for (const a of alerts) lines.push(`- ${a}`);
  }

  if (gcodeState === "RUNNING" || gcodeState === "PAUSE") {
    const percent = status.mc_percent ?? 0;
    lines.push(`**Progress:** ${percent}%`);

    const remaining = status.mc_remaining_time ?? 0;
    if (remaining > 0) {
      const hours = Math.floor(remaining / 60);
      const mins = remaining % 60;
      lines.push(`**Time Remaining:** ${hours}h ${mins}m`);
    }

    if (status.subtask_name) {
      lines.push(`**File:** ${status.subtask_name}`);
    }

    if (status.stg_cur !== undefined) {
      lines.push(`**Stage:** ${formatPrintStage(status.stg_cur)}`);
    }

    if (
      status.layer_num !== undefined &&
      status.total_layer_num !== undefined
    ) {
      lines.push(`**Layer:** ${status.layer_num}/${status.total_layer_num}`);
    }
  }

  lines.push("\n**Temperatures:**");
  const nozzle = status.nozzle_temper;
  const nozzleTarget = status.nozzle_target_temper;
  lines.push(
    `- Nozzle: ${nozzle ?? "N/A"}°C (Target: ${nozzleTarget ?? "N/A"}°C)`,
  );
  const bed = status.bed_temper;
  const bedTarget = status.bed_target_temper;
  lines.push(
    `- Bed: ${bed ?? "N/A"}°C (Target: ${bedTarget ?? "N/A"}°C)`,
  );
  if (status.chamber_temper !== undefined) {
    lines.push(`- Chamber: ${status.chamber_temper}°C`);
  }

  const spdLvl = status.spd_lvl;
  if (spdLvl !== undefined) {
    const speedNames: Record<number, string> = {
      1: "Silent",
      2: "Standard",
      3: "Sport",
      4: "Ludicrous",
    };
    lines.push(`**Speed:** ${speedNames[spdLvl] || `Level ${spdLvl}`}`);
  }

  if (status.wifi_signal) {
    lines.push(`**WiFi Signal:** ${status.wifi_signal}`);
  }

  if (status.lights_report?.length) {
    const lights = status.lights_report
      .map((l: any) => `${l.node}: ${l.mode}`)
      .join(", ");
    lines.push(`**Lights:** ${lights}`);
  }

  const x2d = model?.toUpperCase() === "X2D";
  if (x2d) {
    // Studio MachineObject uses fun2 bit 0 for eMMC print support, not free space.
    const flags = hexDigit(status.fun2, 0);
    if (flags !== undefined) lines.push(`**eMMC printing:** ${flags & 1 ? "supported" : "unsupported"}`);
  }
  lines.push(...formatAmsLines(status, x2d));

  lines.push(...formatExternalSpoolLines(status));

  lines.push(...formatNozzleLines(status));

  lines.push(...formatExtruderLines(status));

  lines.push(...formatFilaSwitchLines(status));

  lines.push(...formatDryingLines(status));

  return lines.join("\n");
}

/** Rack slots report nozzle ids from 16 up (16 = slot 1). */
const RACK_BASE_ID = 16;
const bits = (v: number, start: number, n: number) =>
  Math.floor(v / 2 ** start) % 2 ** n;

/** Extruder 0 is the main (right) one, 1 the deputy (left), as in Bambu Studio. */
const EXTRUDER_NAMES: Record<number, string> = { 0: "Right", 1: "Left" };

const NOZZLE_FLOW: Record<string, string> = {
  S: "standard flow", A: "standard flow", X: "standard flow",
  H: "high flow", E: "high flow", B: "high flow",
};
const NOZZLE_MATERIAL: Record<string, string> = {
  "00": "stainless steel", "01": "hardened steel", "05": "tungsten carbide",
};

/**
 * Decode a nozzle type code such as "HS01" the way Bambu Studio does
 * (DevNozzleSystem s_parse_nozzle_type): character 1 is the flow type,
 * characters 2-3 the material. Unknown parts fall back to the raw code.
 */
export function describeNozzleType(type: string): string {
  const flow = NOZZLE_FLOW[type[1]];
  const material = NOZZLE_MATERIAL[type.slice(2, 4)];
  return flow && material ? `${material}, ${flow}` : type;
}

/**
 * Lines for printers that report their hotends in device.nozzle.info
 * (H2D, H2C): the mounted nozzle on each extruder and, on a printer with a
 * hotend rack, every rack slot, including empty ones.
 */
export function formatNozzleLines(status: PrinterStatus): string[] {
  const nozzles = status.device?.nozzle?.info;
  if (!nozzles?.length) return [];
  const describe = (n: (typeof nozzles)[number]): string => {
    let size = n.diameter !== undefined ? `${n.diameter} mm` : "unknown size";
    if (n.type) size += ` ${describeNozzleType(n.type)}`;
    const parts = [size];
    if (n.p_t) parts.push(`${Math.round(n.p_t / 3600)} h printed`);
    if (n.fila_id) {
      const color =
        n.color_m && !n.color_m.endsWith("00")
          ? ` #${n.color_m.slice(0, 6)}`
          : "";
      parts.push(`last filament ${n.fila_id}${color}`);
    }
    return parts.join(", ");
  };
  const lines = ["\n**Nozzles:**"];
  const byId = new Map(nozzles.map((n) => [n.id, n]));
  const mounted = nozzles
    .filter((n) => n.id < RACK_BASE_ID)
    .sort((a, b) => a.id - b.id);
  for (const n of mounted) {
    const name = EXTRUDER_NAMES[n.id] ? `${EXTRUDER_NAMES[n.id]} extruder` : `Extruder ${n.id}`;
    lines.push(`- ${name}: ${describe(n)}`);
  }
  const rackIds = nozzles
    .map((n) => n.id)
    .filter((id) => id >= RACK_BASE_ID);
  if (rackIds.length) {
    const last = Math.max(...rackIds);
    for (let id = RACK_BASE_ID; id <= last; id++) {
      const n = byId.get(id);
      const slot = id - RACK_BASE_ID + 1;
      lines.push(`- Rack ${slot}: ${n ? describe(n) : "empty"}`);
    }
  }
  return lines;
}

/** A packed (ams_id << 8 | slot) value as a slot name, or undefined when empty. */
function packedSlotName(v: number | undefined): string | undefined {
  if (v === undefined) return undefined;
  const slot = bits(v, 0, 8);
  const ams = bits(v, 8, 8);
  if (slot === 0xff) return undefined;
  if (ams === 254 || ams === 255) return "external spool";
  if (ams >= 128) return `AMS HT ${ams - 127}`;
  return slotLabel(ams * 4 + slot);
}

/**
 * Lines for dual-extruder printers (H2D, H2C) that report device.extruder:
 * each extruder's temperature, which one is active and what it has loaded.
 * Field layout follows Bambu Studio's ExtderSystemParser::ParseV2_0.
 */
export function formatExtruderLines(status: PrinterStatus): string[] {
  const ext = status.device?.extruder;
  if (!ext?.info?.length || ext.info.length < 2) return [];
  const active = ext.state !== undefined ? bits(ext.state, 4, 4) : undefined;
  const lines = ["\n**Extruders:**"];
  for (const e of [...ext.info].sort((a, b) => a.id - b.id)) {
    let line = `- ${EXTRUDER_NAMES[e.id] ?? `Extruder ${e.id}`}`;
    if (e.id === active) line += " (active)";
    const parts: string[] = [];
    if (e.temp !== undefined) {
      const cur = bits(e.temp, 0, 16);
      const target = bits(e.temp, 16, 16);
      parts.push(target ? `${cur}°C (target ${target}°C)` : `${cur}°C`);
    }
    const loaded = packedSlotName(e.snow);
    if (loaded) parts.push(`loaded from ${loaded}`);
    else if (e.info !== undefined) {
      parts.push(bits(e.info, 1, 1) ? "filament loaded" : "no filament");
    }
    lines.push(`${line}: ${parts.join(", ")}`);
  }
  return lines;
}

/**
 * Lines for the Filament Track Switch (H2D / H2C accessory that lets any AMS
 * feed either extruder): which AMS units sit on input A and B, and what each
 * input is feeding now. Field layout follows Bambu Studio's
 * DevFilaSwitch.cpp (ParseFilaSwitchInfo) and the AMS parse in DevFilaSystem.cpp.
 */
export function formatFilaSwitchLines(status: PrinterStatus): string[] {
  const sw = status.device?.fila_switch;
  const aux = status.aux !== undefined ? parseInt(status.aux, 16) : NaN;
  if (!sw || Number.isNaN(aux) || !bits(aux, 29, 1)) return [];
  const inputs: Record<"A" | "B", string[]> = { A: [], B: [] };
  for (const unit of status.ams?.ams ?? []) {
    if (!unit.info) continue;
    const info = parseInt(unit.info, 16);
    if (Number.isNaN(info) || bits(info, 8, 4) !== 0xe) continue;
    const id = Number(unit.id);
    const name = id >= 128 ? `AMS HT ${id - 127}` : `AMS ${id + 1}`;
    inputs[bits(info, 24, 4) === 1 ? "A" : "B"].push(name);
  }
  // in[]/out[] are ordered input B, input A.
  const feeding = (i: number): string => {
    const v = sw.in?.[i];
    if (v === undefined || v < 0) return "";
    const ams = bits(v, 8, 8);
    const slot = bits(v, 0, 8);
    const from = ams >= 128 ? `AMS HT ${ams - 127}` : slotLabel(ams * 4 + slot);
    const ext = EXTRUDER_NAMES[sw.out?.[i] ?? -1]?.toLowerCase();
    return `, feeding ${from}${ext ? ` to the ${ext} extruder` : ""}`;
  };
  const lines = ["\n**Filament Track Switch:**"];
  lines.push(`- Input A: ${inputs.A.join(", ") || "nothing connected"}${feeding(1)}`);
  lines.push(`- Input B: ${inputs.B.join(", ") || "nothing connected"}${feeding(0)}`);
  if (sw.stat === 1) lines.push("- Calibrating");
  return lines;
}

/** AMS drying states from bits 4-7 of the unit's info field (Bambu Studio DevFilaSystem.cpp). */
const DRY_STATES: Record<number, string> = {
  1: "checking before drying",
  2: "drying",
  3: "cooling down after drying",
  4: "stopping drying",
  5: "drying error",
  6: "drying heater out of control",
};

/**
 * Lines for AMS units that are drying (AMS 2 Pro, AMS HT): state, time left
 * and the filament / temperature it was started with. Units not drying are
 * left out, so this prints nothing most of the time.
 */
export function formatDryingLines(status: PrinterStatus): string[] {
  const lines: string[] = [];
  for (const unit of status.ams?.ams ?? []) {
    const info = unit.info ? parseInt(unit.info, 16) : NaN;
    const state = Number.isNaN(info) ? 0 : Math.floor(info / 16) % 16;
    const left = unit.dry_time ?? 0;
    if (!state && left <= 0) continue;
    const id = Number(unit.id);
    const name = id >= 128 ? `AMS HT ${id - 127}` : `AMS ${id + 1}`;
    const parts = [DRY_STATES[state] ?? (state ? `drying state ${state}` : "drying")];
    if (left > 0) parts.push(`${Math.floor(left / 60)} h ${left % 60} min left`);
    const set = unit.dry_setting;
    const what = [
      set?.dry_filament || "",
      set?.dry_temperature !== undefined && set.dry_temperature >= 0 ? `${set.dry_temperature}°C` : "",
    ].filter(Boolean).join(", ");
    lines.push(`- ${name}: ${parts.join(", ")}${what ? ` (${what})` : ""}`);
  }
  return lines.length ? ["\n**AMS drying:**", ...lines] : [];
}

export function registerStatusTools(
  server: McpServer,
  fleet: FleetManager,
): void {
  server.tool(
    "get_status",
    "Get current status of a printer (or all printers): progress, stage, temperatures, speed, AMS, lights, and any printer alerts (HMS codes and print errors) in Bambu's own wording, e.g. a dirty Micro Lidar lens or a failed Z homing.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      detailed: z
        .boolean()
        .optional()
        .describe(
          "Request full status push from printer (slower but fresh data). Default: false (use cached).",
        ),
      format: z
        .enum(["markdown", "json"])
        .optional()
        .describe("Output format. Default: markdown"),
    },
    async ({ printer, detailed, format }) => {
      const printers = fleet.resolvePrinters(printer);

      const results = await Promise.allSettled(
        printers.map(async (conn) => {
          // fall back to a fresh push when nothing has been cached yet (e.g. right after start-up)
          const cached: any = conn.mqtt.getCachedStatus();
          const status = detailed || !cached?.gcode_state
            ? await conn.mqtt.requestStatus()
            : cached;

          if (format === "json") {
            const label =
              printers.length > 1
                ? `${conn.config.name || conn.config.id}: `
                : "";
            const alerts = await describeAlerts(status).catch(() => []);
            return `${label}${JSON.stringify(alerts.length ? { ...status, alerts } : status, null, 2)}`;
          }

          const alerts = await describeAlerts(status).catch(() => []);
          return formatStatusMarkdown(
            conn.config.name || conn.config.id,
            status,
            alerts,
            effectiveModel(conn.config),
          );
        }),
      );

      const text = results
        .map((r, i) =>
          r.status === "fulfilled"
            ? r.value
            : `## ${printers[i].config.name || printers[i].config.id}\nError: ${(r as PromiseRejectedResult).reason?.message || r.reason}`,
        )
        .join("\n\n---\n\n");

      return { content: [{ type: "text" as const, text }] };
    },
  );

  server.tool(
    "get_version",
    "Get firmware and module version information from a printer.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
    },
    async ({ printer }) => {
      return fleet.executeOnPrinters(printer, async (conn) => {
        const version = await conn.mqtt.getVersion();
        return JSON.stringify(version, null, 2);
      });
    },
  );
}
