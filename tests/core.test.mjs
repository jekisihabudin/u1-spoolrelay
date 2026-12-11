import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseGcode, consumptionCurve, runoutPoint, planRelay, insertPauses,
  mmToGrams, compatibility,
} from "../assets/core.js";

const sample4 = readFileSync(new URL("../samples/sample-4color-dragon-egg.gcode", import.meta.url), "utf8");
const sample2 = readFileSync(new URL("../samples/sample-2color-coaster.gcode", import.meta.url), "utf8");

test("parses the 4-colour demo: layers, tools, totals match slicer trailer", () => {
  const p = parseGcode(sample4);
  assert.equal(p.layerCount, 140);
  assert.ok(p.toolchanges > 400);
  const grams = p.tools.map((t) => mmToGrams(t.filamentMm));
  const trailer = p.metadata["filament used [g]"].split(",").map(Number);
  grams.forEach((g, i) => assert.ok(Math.abs(g - trailer[i]) < 0.2, `T${i} ${g} vs trailer ${trailer[i]}`));
  assert.ok(p.primeTowerMm > 0, "prime tower extrusion tracked");
});

test("2-colour demo uses only T0/T1", () => {
  const p = parseGcode(sample2);
  assert.equal(p.layerCount, 48);
  assert.ok(mmToGrams(p.tools[0].filamentMm) > 40);
  assert.ok(mmToGrams(p.tools[1].filamentMm) > 12);
});

test("retractions cancel: net extrusion ignores retract/deretract pairs", () => {
  const g = ["M83", "T0", ";LAYER_CHANGE", "G1 X10 E10 F1000", "G1 E-0.8", "G1 X20", "G1 E0.8", "G1 X30 E5"].join("\n");
  const p = parseGcode(g);
  assert.ok(Math.abs(p.tools[0].filamentMm - 15) < 1e-9);
});

test("absolute E with G92 resets and per-tool positions", () => {
  const g = ["M82", "T0", ";LAYER_CHANGE", "G1 X10 E10", "G1 X20 E25", "T1", "G92 E0", "G1 X30 E7", "T0", "G1 X40 E30"].join("\n");
  const p = parseGcode(g);
  assert.equal(p.tools.find((t) => t.tool === 0).filamentMm, 30);
  assert.equal(p.tools.find((t) => t.tool === 1).filamentMm, 7);
});

test("runoutPoint finds the layer where capacity is exhausted", () => {
  const p = parseGcode(sample4);
  const curve = consumptionCurve(p, 1, "PLA"); // T1 needs ~61 g
  const at = runoutPoint(curve, 38);
  assert.ok(at && at.layer > 40 && at.layer < 140, `runout layer ${at?.layer}`);
  assert.equal(runoutPoint(curve, 500), null);
});

function head(tool, need, remaining, extra = {}) {
  // linear consumption curve over 100 layers
  const curve = Array.from({ length: 101 }, (_, l) => ({
    layer: l, line: l * 10, timeSec: l * 60, grams: (need * l) / 100,
  }));
  return { tool, needGrams: need, remainingGrams: remaining, material: "PLA", color: "Orange", tempC: 210, curve, ...extra };
}

test("planner assigns compatible spares and schedules pauses at runout layers", () => {
  const heads = [head(0, 200, 260), head(1, 61, 38), head(3, 25, 14, { color: "Ivory" })];
  const spares = [
    { id: "a", label: "Orange leftover", grams: 45, material: "PLA", color: "Orange", tempC: 215 },
    { id: "b", label: "Ivory leftover", grams: 30, material: "PLA", color: "Ivory", tempC: 205 },
    { id: "c", label: "PETG", grams: 500, material: "PETG", color: "Black", tempC: 245 },
  ];
  const plan = planRelay(heads, spares);
  assert.equal(plan.feasible, true);
  assert.equal(plan.totalPauses, 2);
  assert.deepEqual(plan.pauses.map((p) => p.spareLabel).sort(), ["Ivory leftover", "Orange leftover"]);
  assert.ok(plan.warnings.some((w) => w.includes("PETG")), "incompatible spare reported");
});

test("planner minimises pauses before waste (one big spare beats two small)", () => {
  const heads = [head(1, 100, 20)]; // deficit 80
  const spares = [
    { id: "a", label: "small1", grams: 45, material: "PLA", color: "Orange", tempC: 210 },
    { id: "b", label: "small2", grams: 45, material: "PLA", color: "Orange", tempC: 210 },
    { id: "c", label: "big", grams: 200, material: "PLA", color: "Orange", tempC: 210 },
  ];
  const plan = planRelay(heads, spares);
  assert.equal(plan.totalPauses, 1);
  assert.equal(plan.pauses[0].spareLabel, "big");
});

test("planner reports infeasible when spares cannot cover the deficit", () => {
  const plan = planRelay([head(1, 100, 10)], [
    { id: "a", label: "tiny", grams: 20, material: "PLA", color: "Orange", tempC: 210 },
  ]);
  assert.equal(plan.feasible, false);
  assert.ok(Math.abs(plan.uncoveredGrams - 70) < 1e-9);
});

test("strict colour mode rejects mismatched spares", () => {
  const spare = { material: "PLA", color: "Red", tempC: 210 };
  const h = { material: "PLA", color: "Orange", tempC: 210 };
  assert.equal(compatibility(spare, h).ok, true);
  assert.equal(compatibility(spare, h, { strictColor: true }).ok, false);
});

test("insertPauses writes pause blocks before the layer line, original intact", () => {
  const g = [";LAYER_CHANGE", "G1 X1 E1", ";LAYER_CHANGE", "G1 X2 E1"].join("\n");
  const out = insertPauses(g, [{ tool: 1, spareLabel: "Orange leftover", layer: 1, line: 2 }]);
  const lines = out.split("\n");
  const pauseIdx = lines.indexOf("PAUSE");
  assert.ok(pauseIdx > 0);
  assert.equal(lines[pauseIdx + 2], ";LAYER_CHANGE");
  assert.ok(out.includes('Load spare spool "Orange leftover" on toolhead T1'));
});

test("end-to-end on demo file: default spools produce a feasible 2-pause plan", () => {
  const p = parseGcode(sample4);
  const setup = [
    { tool: 0, remainingGrams: 260, material: "PLA", color: "Charcoal", tempC: 210 },
    { tool: 1, remainingGrams: 38, material: "PLA", color: "Sunset Orange", tempC: 215 },
    { tool: 2, remainingGrams: 90, material: "PLA", color: "Teal", tempC: 210 },
    { tool: 3, remainingGrams: 14, material: "PLA", color: "Ivory", tempC: 205 },
  ];
  const heads = setup.map((h) => ({
    ...h,
    needGrams: mmToGrams(p.tools.find((t) => t.tool === h.tool).filamentMm, h.material),
    curve: consumptionCurve(p, h.tool, h.material),
  }));
  const plan = planRelay(heads, [
    { id: "s1", label: "Orange leftover", grams: 45, material: "PLA", color: "Sunset Orange", tempC: 215 },
    { id: "s2", label: "Ivory leftover", grams: 30, material: "PLA", color: "Ivory", tempC: 205 },
    { id: "s3", label: "Red PLA", grams: 18, material: "PLA", color: "Red", tempC: 210 },
    { id: "s4", label: "Black PETG", grams: 500, material: "PETG", color: "Black", tempC: 245 },
  ]);
  assert.equal(plan.feasible, true);
  assert.equal(plan.totalPauses, 2);
  for (const pause of plan.pauses) assert.ok(pause.layer > 0 && pause.layer < 140);
});
