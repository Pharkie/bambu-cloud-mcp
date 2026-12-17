import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetManager, PrinterConnection } from "../fleet-manager.js";
import { downloadFile } from "../ftp-client.js";
import { execFile } from "child_process";
import { promisify } from "util";
import { tmpdir } from "os";
import { join } from "path";
import { mkdtemp, rm } from "fs/promises";
import { getSigningMaterial, SETUP_HINT } from "../signing.js";

const unzip = promisify(execFile);

/** Resolve the plate and AMS mapping before either SD print tool submits a job. */
export async function resolveSdPrint(
  conn: PrinterConnection,
  job: { file: string; path?: string; plate?: number; ams_mapping?: number[]; use_ams?: boolean },
  download = downloadFile,
): Promise<{ plate?: number; ams_mapping?: number[] }> {
  const { file, path, plate, ams_mapping, use_ams } = job;
  if (!file.toLowerCase().endsWith(".3mf")) return { plate, ams_mapping };
  if (plate !== undefined && (!Number.isSafeInteger(plate) || plate < 1)) {
    throw new Error("Set plate to a positive whole number.");
  }
  if (ams_mapping && (ams_mapping.length === 0 || ams_mapping.some((slot) => !Number.isSafeInteger(slot) || slot < -1))) {
    throw new Error("Set ams_mapping to a non-empty array of tray numbers or -1.");
  }
  const needsMapping = use_ams !== false && ams_mapping === undefined;
  if (plate !== undefined && !needsMapping) return { plate, ams_mapping };

  // The path alone does not identify a file across printers or after a replacement.
  const dir = await mkdtemp(join(tmpdir(), "bambu-mcp-"));
  const archive = join(dir, "plate.3mf");
  try {
    let resolvedPlate: number;
    try {
      const remotePath = `${conn.mqtt.sd3mfDirectory(path)}/${file}`;
      await download(conn.config.host, conn.config.accessCode, remotePath, archive);
      const { stdout } = await unzip("unzip", ["-Z1", archive]);
      const plates = stdout.split(/\r?\n/).flatMap((entry) => {
        const match = /^Metadata\/plate_([1-9]\d*)\.gcode$/.exec(entry);
        return match && Number.isSafeInteger(Number(match[1])) ? [Number(match[1])] : [];
      });
      resolvedPlate = plate ?? Math.min(...plates);
      if (!plates.includes(resolvedPlate)) throw new Error("No matching sliced plate");
    } catch {
      throw new Error("Could not verify the sliced 3MF plate on the printer. Check the SD path and plate number before retrying.");
    }
    if (!needsMapping) return { plate: resolvedPlate, ams_mapping };

    try {
      const { stdout } = await unzip("unzip", ["-p", archive, `Metadata/plate_${resolvedPlate}.json`]);
      const { filament_colors: colors, filament_ids: ids } = JSON.parse(stdout);
      if (!Array.isArray(colors) || !Array.isArray(ids) || !ids.length || colors.length !== ids.length ||
          ids.some((id) => !Number.isInteger(id) || id < 0 || id > 255) || new Set(ids).size !== ids.length) {
        throw new Error("Invalid filament metadata");
      }
      const trays = conn.mqtt.getCachedStatus().ams?.ams ?? [];
      const mapping = Array<number>(Math.max(...ids) + 1).fill(-1);
      for (const [index, color] of colors.entries()) {
        if (typeof color !== "string" || !/^#[\da-f]{6}$/i.test(color)) throw new Error("Invalid filament color");
        const matches = trays.flatMap((unit) => (unit.tray ?? []).flatMap((tray) => {
          if (tray.tray_color?.slice(0, 6).toUpperCase() !== color.slice(1).toUpperCase() ||
              !/^\d+$/.test(unit.id) || !/^[0-3]$/.test(tray.id)) return [];
          return [Number(unit.id) * 4 + Number(tray.id)];
        }));
        if (matches.length !== 1 || !Number.isSafeInteger(matches[0])) throw new Error("No unique matching tray");
        mapping[ids[index]] = matches[0];
      }
      return { plate: resolvedPlate, ams_mapping: mapping };
    } catch {
      throw new Error(`Could not auto-detect the AMS mapping for plate ${resolvedPlate}. Set ams_mapping explicitly before retrying.`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Pause, resume and stop share one helper: a clear message when signing has not been set up. */
async function controlPrint(fleet: FleetManager, printer: string | undefined, command: "pause" | "resume" | "stop") {
  return fleet.executeOnPrinters(printer, async (conn) => {
    try {
      if (command === "pause") await conn.mqtt.pausePrint();
      else if (command === "resume") await conn.mqtt.resumePrint();
      else await conn.mqtt.stopPrint();
    } catch (e: any) {
      if (!getSigningMaterial() && /verif|rejected|blocked|refused/i.test(String(e?.message || ""))) {
        throw new Error(`${String(e?.message || e).replace(/[.!\s]+$/, "")}. ${SETUP_HINT}`);
      }
      throw e;
    }
    return command === "pause" ? "Print paused." : command === "resume" ? "Print resumed." : "Print stopped.";
  });
}

export function registerPrintControlTools(
  server: McpServer,
  fleet: FleetManager,
  download = downloadFile,
): void {
  server.tool(
    "pause_print",
    "Pause the current print on a printer (or all printers). It needs `npm run setup:signing` to have been run once on this computer in cloud mode; in LAN mode it works without it.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
    },
    async ({ printer }) => controlPrint(fleet, printer, "pause"),
  );

  server.tool(
    "resume_print",
    "Resume a paused print on a printer (or all printers). It needs `npm run setup:signing` to have been run once on this computer in cloud mode; in LAN mode it works without it.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
    },
    async ({ printer }) => controlPrint(fleet, printer, "resume"),
  );

  server.tool(
    "stop_print",
    "Stop/cancel the current print on a printer (or all printers). WARNING: This cannot be undone. It needs `npm run setup:signing` to have been run once on this computer in cloud mode; in LAN mode it works without it.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
    },
    async ({ printer }) => controlPrint(fleet, printer, "stop"),
  );

  server.tool(
    "start_print",
    "Start printing a file that is already on the printer's SD card. Supports .3mf and .gcode files. Use list_files to see available files, or upload_file to add one first. Needs the printer in LAN-only + Developer Mode: in cloud mode Bambu only accepts this command from its own apps.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      file: z
        .string()
        .describe(
          "Filename on the printer's SD card (e.g. 'model.3mf' or 'benchy.gcode')",
        ),
      path: z
        .string()
        .optional()
        .describe(
          "Directory path where the file was found by list_files (e.g. '/', '/cache/'). If omitted, defaults based on printer model.",
        ),
      plate: z
        .number()
        .optional()
        .describe("Plate number for .3mf files (1-based; auto-detect when omitted)"),
      ams_mapping: z
        .array(z.number())
        .optional()
        .describe(
          "AMS slot mapping array. Index = filament slot in the file, value = AMS tray number or -1 for external spool. Required if AMS mapping cannot be auto-detected.",
        ),
      bed_type: z
        .enum(["auto", "cool_plate", "eng_plate", "hot_plate", "textured_plate"])
        .optional()
        .describe("Bed/plate type. Default: auto"),
      bed_leveling: z
        .boolean()
        .optional()
        .describe("Enable auto bed leveling. Default: true"),
      flow_cali: z
        .boolean()
        .optional()
        .describe("Enable flow calibration. Default: false"),
      vibration_cali: z
        .boolean()
        .optional()
        .describe("Enable vibration calibration. Default: false"),
      timelapse: z
        .boolean()
        .optional()
        .describe("Record timelapse. Default: false"),
      layer_inspect: z
        .boolean()
        .optional()
        .describe("Enable first layer inspection. Default: false"),
      use_ams: z
        .boolean()
        .optional()
        .describe("Use AMS for filament. Default: true"),
      nozzle_offset_cali: z
        .boolean()
        .optional()
        .describe("Enable nozzle offset calibration check before printing (H2D dual-nozzle only). Default: false"),
    },
    async ({
      printer,
      file,
      path,
      plate,
      ams_mapping,
      bed_type,
      bed_leveling,
      flow_cali,
      vibration_cali,
      timelapse,
      layer_inspect,
      use_ams,
      nozzle_offset_cali,
    }) => {
      return fleet.executeOnPrinters(printer, async (conn) => {
        const resolved = await resolveSdPrint(conn, { file, path, plate, ams_mapping, use_ams }, download);

        const result = await conn.mqtt.printFile({
          file,
          path,
          ...resolved,
          bed_type,
          bed_leveling,
          flow_cali,
          vibration_cali,
          timelapse,
          layer_inspect,
          use_ams,
          nozzle_offset_cali,
        });
        const resultStr = JSON.stringify(result);
        const isFail =
          result?.result?.toUpperCase() === "FAIL" ||
          (result?.reason && result.reason.toLowerCase() !== "success") ||
          result?.error ||
          (result?.result && result.result.toLowerCase() !== "success");
        if (isFail) {
          return `Failed to start print: ${resultStr}`;
        }
        return `Print started: ${file}\nPrinter response: ${resultStr}`;
      });
    },
  );

  server.tool(
    "start_prints",
    "Start multiple prints across different printers in parallel. Much faster than calling start_print multiple times. Needs the printer in LAN-only + Developer Mode: in cloud mode Bambu only accepts this command from its own apps.",
    {
      jobs: z
        .array(
          z.object({
            printer: z.string().describe("Printer ID"),
            file: z.string().describe("Filename on the printer"),
            path: z
              .string()
              .optional()
              .describe("Directory path (e.g. '/', '/cache/')"),
            plate: z.number().optional().describe("Plate number (1-based)"),
            use_ams: z.boolean().optional().describe("Use AMS for filament. Default: true"),
            ams_mapping: z
              .array(z.number())
              .optional()
              .describe("AMS slot mapping array. Required if AMS mapping cannot be auto-detected."),
          }),
        )
        .describe("Array of print jobs to start in parallel"),
    },
    async ({ jobs }) => {
      const results = await Promise.allSettled(
        jobs.map(async (job) => {
          const conn = fleet.getPrinter(job.printer);
          if (!conn) {
            throw new Error(
              `Printer '${job.printer}' not found. Available: ${fleet.listIds().join(", ") || "none"}`,
            );
          }

          const resolved = await resolveSdPrint(conn, job, download);

          const result = await conn.mqtt.printFile({
            file: job.file,
            path: job.path,
            ...resolved,
            use_ams: job.use_ams,
          });
          const resultStr = JSON.stringify(result);
          const isFail =
            result?.result?.toUpperCase() === "FAIL" ||
            (result?.reason && result.reason.toLowerCase() !== "success") ||
            result?.error ||
            (result?.result && result.result.toLowerCase() !== "success");
          if (isFail) {
            return `[${conn.config.name || job.printer}] Failed: ${resultStr}`;
          }
          return `[${conn.config.name || job.printer}] Print started: ${job.file}`;
        }),
      );

      const text = results
        .map((r) =>
          r.status === "fulfilled"
            ? r.value
            : `Error: ${(r as PromiseRejectedResult).reason?.message || r.reason}`,
        )
        .join("\n\n");

      return { content: [{ type: "text" as const, text }] };
    },
  );
}
