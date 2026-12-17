// Model IDs, serial prefixes and architecture from Bambu Studio's pinned
// printer configs. See docs/bed-inspection-compatibility.md. Model identity
// is not evidence of camera availability or motion support.
const models = [
  ['00M', 'BL-P001', 'X1 Carbon', 'core_xy'],
  ['00W', 'BL-P002', 'X1', 'core_xy'],
  ['03W', 'C13', 'X1E', 'core_xy'],
  ['01S', 'C11', 'P1P', 'core_xy'],
  ['01P', 'C12', 'P1S', 'core_xy'],
  ['22E', 'N7', 'P2S', 'core_xy'],
  ['331', 'N11', 'P3C', 'core_xy'],
  ['030', 'N1', 'A1 mini', 'bed_slinger'],
  ['039', 'N2S', 'A1', 'bed_slinger'],
  ['26A', 'N9', 'A2L', 'bed_slinger'],
  ['094', 'O1D', 'H2D', 'core_xy'],
  ['239', 'O1E', 'H2D Pro', 'core_xy'],
  ['093', 'O1S', 'H2S', 'core_xy'],
  ['31B', 'O1C2', 'H2C', 'core_xy'],
  ['20P', 'N6', 'X2D', 'core_xy'],
  ['32X', 'N10', 'H3C', 'core_xy'],
] as const;

/** The configured model, or the one implied by the serial number when none is set. */
export function effectiveModel(config: { model?: string; serialNumber?: string }): string | undefined {
  return config.model?.trim() || inspectionProfile(config.serialNumber).model || undefined;
}

export function inspectionProfile(serial: string | undefined) {
  // Never infer a motion profile from a user-visible name or a partial serial.
  const match = serial && /^[A-Z0-9]{15}$/.test(serial)
    ? models.find(([prefix]) => serial.startsWith(prefix)) : undefined;
  return {
    model_id: match?.[1] ?? null,
    model: match?.[2] ?? null,
    architecture: match?.[3] ?? 'unknown',
    inspection_axis_candidate: match?.[3] === 'bed_slinger' ? 'Y' : match?.[3] === 'core_xy' ? 'Z' : null,
    // Only the exact vendor profile used for our supervised X1 test.
    supervised_home_candidate: match?.[1] === 'BL-P002',
  } as const;
}
