import { test } from "node:test";
import assert from "node:assert/strict";
import { formatExtruderLines } from "../dist/tools/status.js";

test("single-extruder printers print nothing", () => {
  assert.deepEqual(formatExtruderLines({}), []);
  assert.deepEqual(formatExtruderLines({ device: { extruder: { info: [{ id: 0, temp: 30 }] } } }), []);
});

test("idle H2C: both temperatures, active extruder, nothing loaded", () => {
  const lines = formatExtruderLines({
    device: {
      extruder: {
        state: 32770,
        info: [
          { id: 1, temp: 30, info: 1048, snow: 65279 },
          { id: 0, temp: 33, info: 1545, snow: 65535 },
        ],
      },
    },
  });
  assert.deepEqual(lines, [
    "\n**Extruders:**",
    "- Right (active): 33°C, no filament",
    "- Left: 30°C, no filament",
  ]);
});

test("printing: packed target temperature and loaded slots", () => {
  const lines = formatExtruderLines({
    device: {
      extruder: {
        state: 0x8012,
        info: [
          { id: 0, temp: (220 << 16) | 219, info: 0x60b, snow: (1 << 8) | 1 },
          { id: 1, temp: (250 << 16) | 180, info: 0x60b, snow: (254 << 8) | 0 },
        ],
      },
    },
  });
  assert.deepEqual(lines, [
    "\n**Extruders:**",
    "- Right: 219°C (target 220°C), loaded from B2",
    "- Left (active): 180°C (target 250°C), loaded from external spool",
  ]);
});
