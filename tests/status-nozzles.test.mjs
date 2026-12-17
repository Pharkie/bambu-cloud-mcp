import { test } from "node:test";
import assert from "node:assert/strict";
import { formatNozzleLines, describeNozzleType } from "../dist/tools/status.js";

test("no nozzle info prints nothing", () => {
  assert.deepEqual(formatNozzleLines({}), []);
});

test("nozzle type codes decode like Bambu Studio", () => {
  assert.equal(describeNozzleType("HS01"), "hardened steel, standard flow");
  assert.equal(describeNozzleType("HS00"), "stainless steel, standard flow");
  assert.equal(describeNozzleType("HH05"), "tungsten carbide, high flow");
  assert.equal(describeNozzleType("HZ99"), "HZ99");
});

test("mounted nozzles and rack slots, with an empty slot", () => {
  const lines = formatNozzleLines({
    device: {
      nozzle: {
        info: [
          { id: 1, diameter: 0.4, type: "HS01", fila_id: "", color_m: "00000000", p_t: 0 },
          { id: 0, diameter: 0.4, type: "HS01", fila_id: "GFG00", color_m: "000000FF", p_t: 519236 },
          { id: 16, diameter: 0.4, type: "HS01", fila_id: "GFA00", color_m: "FFFFFFFF" },
          { id: 18, diameter: 0.2, type: "HS00", fila_id: "GFA00", color_m: "482960FF" },
        ],
      },
    },
  });
  assert.deepEqual(lines, [
    "\n**Nozzles:**",
    "- Right extruder: 0.4 mm hardened steel, standard flow, 144 h printed, last filament GFG00 #000000",
    "- Left extruder: 0.4 mm hardened steel, standard flow",
    "- Rack 1: 0.4 mm hardened steel, standard flow, last filament GFA00 #FFFFFF",
    "- Rack 2: empty",
    "- Rack 3: 0.2 mm stainless steel, standard flow, last filament GFA00 #482960",
  ]);
});

test("single-nozzle report without a rack", () => {
  const lines = formatNozzleLines({
    device: { nozzle: { info: [{ id: 0, diameter: 0.6 }] } },
  });
  assert.deepEqual(lines, ["\n**Nozzles:**", "- Right extruder: 0.6 mm"]);
});
