import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetManager } from "../fleet-manager.js";
import { slotLabel } from "../print-preflight.js";

/** Highest AMS slot: four units of four trays (A1-D4). */
export const MAX_AMS_SLOT = 15;

/** Global AMS slot (ams_id * 4 + tray_id) for ams_change_filament's target, or an error. */
export function amsChangeTarget(slot: number): { target: number } | { error: string } {
  if (!Number.isInteger(slot) || slot < 0 || slot > MAX_AMS_SLOT) {
    return { error: `AMS slot must be a whole number from 0 to ${MAX_AMS_SLOT} (A1-D4: slot = AMS unit * 4 + tray).` };
  }
  return { target: slot };
}

export function registerAmsTools(
  server: McpServer,
  fleet: FleetManager,
): void {
  server.tool(
    "change_filament",
    "Change to a different AMS filament tray on a printer. Needs the printer in LAN-only + Developer Mode: in cloud mode Bambu only accepts this command from its own apps.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID or omit for single printer"),
      tray: z
        .number()
        .describe("Global AMS slot, 0-15: AMS unit * 4 + tray (A1 = 0, A4 = 3, B1 = 4, D4 = 15), the same index the print tools use"),
      target_temp: z
        .number()
        .optional()
        .describe("Target temperature for the filament change (°C). Optional."),
    },
    async ({ printer, tray, target_temp }) => {
      const checked = amsChangeTarget(tray);
      if ("error" in checked) {
        return { content: [{ type: "text" as const, text: checked.error }] };
      }

      return fleet.executeOnPrinters(printer, async (conn) => {
        await conn.mqtt.changeFilament(checked.target, target_temp);
        return `Changing to AMS slot ${slotLabel(checked.target)} (${checked.target}).`;
      });
    },
  );

  server.tool(
    "unload_filament",
    "Unload the current filament from the extruder on a printer (or all printers). Needs the printer in LAN-only + Developer Mode: in cloud mode Bambu only accepts this command from its own apps.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
    },
    async ({ printer }) => {
      return fleet.executeOnPrinters(printer, async (conn) => {
        await conn.mqtt.unloadFilament();
        return "Filament unload initiated.";
      });
    },
  );
}
