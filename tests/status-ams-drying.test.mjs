import { test } from "node:test";
import assert from "node:assert/strict";
import { formatDryingLines } from "../dist/tools/status.js";

const off = { dry_duration: -1, dry_filament: "", dry_temperature: -1 };

test("nothing printed when no unit is drying", () => {
  assert.deepEqual(formatDryingLines({}), []);
  assert.deepEqual(formatDryingLines({
    ams: { ams: [{ id: "0", humidity: "1", temp: "25", info: "11002E03", dry_time: 0, dry_setting: off }] },
  }), []);
});

test("a drying unit shows state, time left and setting", () => {
  const lines = formatDryingLines({
    ams: { ams: [
      { id: "0", humidity: "1", temp: "25", info: "11002E03", dry_time: 0, dry_setting: off },
      { id: "1", humidity: "2", temp: "52", info: "10002E23", dry_time: 200,
        dry_setting: { dry_filament: "PLA", dry_temperature: 55, dry_duration: 8 } },
    ] },
  });
  assert.deepEqual(lines, [
    "\n**AMS drying:**",
    "- AMS 2: drying, 3 h 20 min left (PLA, 55°C)",
  ]);
});
