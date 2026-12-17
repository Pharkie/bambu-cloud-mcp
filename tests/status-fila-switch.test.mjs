import { test } from "node:test";
import assert from "node:assert/strict";
import { formatFilaSwitchLines } from "../dist/tools/status.js";

const ams = (id, info) => ({ id, humidity: "2", temp: "25", info });

test("no switch installed prints nothing", () => {
  assert.deepEqual(formatFilaSwitchLines({}), []);
  assert.deepEqual(
    formatFilaSwitchLines({ aux: "02001004", device: { fila_switch: { in: [-1, -1], out: [0, 0], stat: 0 } } }),
    [],
  );
});

test("idle H2C with four AMS 2 Pro units on the switch", () => {
  const lines = formatFilaSwitchLines({
    aux: "22001004",
    ams: { ams: [ams("0", "11002E03"), ams("1", "10002E03"), ams("2", "10002E03"), ams("3", "11002E03")] },
    device: { fila_switch: { in: [-1, -1], out: [0, 0], stat: 0 } },
  });
  assert.deepEqual(lines, [
    "\n**Filament Track Switch:**",
    "- Input A: AMS 1, AMS 4",
    "- Input B: AMS 2, AMS 3",
  ]);
});

test("feeding slots through both inputs", () => {
  const lines = formatFilaSwitchLines({
    aux: "22001004",
    ams: { ams: [ams("0", "11002E03"), ams("1", "10002E03")] },
    device: { fila_switch: { in: [(1 << 8) | 2, (0 << 8) | 0], out: [1, 0], stat: 1 } },
  });
  assert.deepEqual(lines, [
    "\n**Filament Track Switch:**",
    "- Input A: AMS 1, feeding A1 to the right extruder",
    "- Input B: AMS 2, feeding B3 to the left extruder",
    "- Calibrating",
  ]);
});
