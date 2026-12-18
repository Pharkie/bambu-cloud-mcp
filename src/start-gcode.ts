// Keep in step with check_machine in scripts/export-presets.py.
// Bambu's own start G-code is marked ";===== machine: X1 ===" (older models) or ";=== X2D start gcode ===" (X2D, P2S, A2L).
// The banner alone is not enough: the real ones also issue the AMS command M620 (as a command, not in a comment), the generic fallback does not.
export function isBambuStartGcode(g: string): boolean {
  return g.includes(";===== machine:") ||
    (/^;=+ *\S[^\n]*start gcode *=+/im.test(g) && /^[ \t]*M620\b/m.test(g));
}
