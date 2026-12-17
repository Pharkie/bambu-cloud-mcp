import type { PlateFilament } from "./ams-mapping.js";
import type { PrinterStatus } from "./types.js";

export interface SliceInfo {
  model_id?: string;
  filament_type?: string;
  filament_color?: string;
  estimated_g?: number | null;
  /** Every filament the plate uses (1-based project numbers) and how many filaments the project has. */
  filaments?: PlateFilament[];
  filament_count?: number;
}

const material = (value?: string) => value?.trim().toUpperCase() || undefined;
function color(value?: string): string | undefined {
  const rgb = value?.trim().match(/^#?([\da-f]{6})(?:[\da-f]{2})?$/i)?.[1];
  return rgb && `#${rgb.toUpperCase()}`;
}

export function slotLabel(slot: number): string {
  return `${String.fromCharCode(65 + Math.floor(slot / 4))}${slot % 4 + 1}`;
}

/** Suggest a tray only on a unique material and colour match. Never infer grams from AMS percentages. */
/** Same filament colour within rounding: Studio and the AMS often report a shade apart (#151515 vs #161616). */
export function sameColour(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const rgb = (c: string) => { const m = /^#?([0-9a-f]{6})/i.exec(c); return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null; };
  const x = rgb(a), y = rgb(b);
  if (!x || !y) return a.toUpperCase() === b.toUpperCase();
  return Math.max(...x.map((v, i) => Math.abs(v - y[i]))) <= 8;
}

export function assessFilament(info: SliceInfo, status?: PrinterStatus, selected?: number, remaining?: number) {
  const expected = material(info.filament_type);
  const expectedColor = color(info.filament_color);
  const trays = new Map<number, { material?: string; color?: string }[]>();
  if (status?._ams_age_seconds != null && status._ams_age_seconds <= 5) {
    for (const unit of status.ams?.ams ?? []) {
      if (!/^[0-3]$/.test(unit.id)) continue;
      for (const tray of unit.tray ?? []) {
        if (!/^[0-3]$/.test(tray.id)) continue;
        const slot = Number(unit.id) * 4 + Number(tray.id);
        const reports = trays.get(slot) ?? [];
        reports.push({ material: material(tray.tray_type), color: color(tray.tray_color) });
        trays.set(slot, reports);
      }
    }
  }
  const matches = [...trays].filter(([, reports]) => expected && expectedColor && reports.length === 1 &&
    reports[0].material === expected && sameColour(reports[0].color, expectedColor)).map(([slot]) => slot).sort((a, b) => a - b);
  const slot = selected ?? (matches.length === 1 ? matches[0] : undefined);
  const reports = slot === undefined ? undefined : trays.get(slot);
  const tray = reports?.length === 1 ? reports[0] : undefined;
  const mismatch = (expected && tray?.material && expected !== tray.material) ||
    (expectedColor && tray?.color && !sameColour(expectedColor, tray.color));
  const estimate = typeof info.estimated_g === "number" && Number.isFinite(info.estimated_g) && info.estimated_g > 0 ? info.estimated_g : undefined;
  const shortage = estimate !== undefined && remaining !== undefined && remaining < estimate;
  const guidance = slot === undefined
    ? (matches.length > 1 ? `Several trays match (${matches.map(slotLabel).join(", ")}). Choose one explicitly.` : "No unique material and colour match. Check the spool and choose a tray explicitly.")
    : mismatch ? "Reported material or colour differs from the slice. Verify the spool and slice before sending."
    : expected && expectedColor && tray?.material && tray.color ? "Reported material and colour match. Verify the physical spool and clear bed before sending."
    : "Material or colour is unverified. Check the physical spool before sending.";
  return { slot, tray, expected, expectedColor, guidance, estimate, shortage, mismatch: Boolean(mismatch) };
}
