import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseGcode, consumptionCurve, runoutPoint, planRelay, insertPauses,
  mmToGrams, compatibility, formatDuration, FIRMWARE_PURGE_MM_PER_SWAP,
  FIRST_USE_PRE_EXTRUDE_MM, UNLOAD_MM_PER_SWAP, suggestHeadAssignments, filamentWarnings,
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
  assert.deepEqual(p.tools.map((t) => t.tool), [0, 1]);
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
  // Need includes the 20 mm first-use pre-extrude; the pause strands
  // ~0.94 g of tail (which pays the 30 mm unload), so uncovered is
  // 71 g + the 130 mm new-spool purge.
  assert.ok(Math.abs(plan.uncoveredGrams - (71 + mmToGrams(FIRMWARE_PURGE_MM_PER_SWAP))) < 1e-9);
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

test("pause lands before the layer that runs dry, not after it", () => {
  const p = parseGcode(sample4);
  const at = runoutPoint(consumptionCurve(p, 1, "PLA"), 38);
  // T1 (38 g loaded) is exhausted during layer 82 (1-based); the pause
  // must be inserted before layer 82 starts, at its marker line.
  assert.equal(at.layer, 82);
  const lines = sample4.split("\n");
  assert.equal(lines[at.line], ";LAYER_CHANGE");
  const out = insertPauses(sample4, [{ tool: 1, spareLabel: "Orange leftover", layer: at.layer, line: at.line }]);
  const outLines = out.split("\n");
  const pauseIdx = outLines.indexOf("PAUSE");
  assert.equal(outLines[pauseIdx + 2], ";LAYER_CHANGE");
  const at3 = runoutPoint(consumptionCurve(p, 3, "PLA"), 14);
  assert.equal(at3.layer, 127);
});

test("runoutPoint: capacity ending exactly at a layer boundary pauses before the next layer", () => {
  // Start-of-layer curve: L1=0 g, L2=10, L3=20, L4=30, end-of-print=40.
  const curve = [1, 2, 3, 4].map((layer, i) => ({
    layer, line: i * 10, timeSec: i * 60, grams: i * 10,
  })).concat([{ layer: 4, line: 40, timeSec: 240, grams: 40 }]);
  const at = runoutPoint(curve, 20); // L2 completes exactly; L3 would starve
  assert.equal(at.layer, 3);
  assert.equal(at.fraction, 0);
  assert.equal(at.line, 20);
  assert.equal(runoutPoint(curve, 40), null); // exactly covers the job
  assert.equal(runoutPoint(curve, 25).layer, 3); // mid-layer case unchanged
});

test("BEFORE_LAYER_CHANGE counts once, with or without LAYER_CHANGE", () => {
  const prusa = ["M83", ";BEFORE_LAYER_CHANGE", "G1 E1", ";AFTER_LAYER_CHANGE",
    ";BEFORE_LAYER_CHANGE", "G1 E1", ";AFTER_LAYER_CHANGE"].join("\n");
  assert.equal(parseGcode(prusa).layerCount, 2);
  const both = ["M83", ";BEFORE_LAYER_CHANGE", ";LAYER_CHANGE", "G1 X10 E1",
    ";BEFORE_LAYER_CHANGE", ";LAYER_CHANGE", "G1 X20 E1"].join("\n");
  assert.equal(parseGcode(both).layerCount, 2);
});

test("E formats and G91 relative mode parse correctly", () => {
  const g = ["G91", ";LAYER_CHANGE", "G1 X10 E.5", "G1 X10 E+0.5", "G1 X10 E5."].join("\n");
  assert.equal(parseGcode(g).tools[0].filamentMm, 6);
});

test("strict colour and unknown materials are not silently compatible", () => {
  const head = { material: "PLA", color: "Orange", tempC: 210 };
  assert.equal(compatibility({ material: "PLA", color: "", tempC: 210 }, head, { strictColor: true }).ok, false);
  assert.equal(compatibility({ material: "UNOBTANIUM", color: "Orange", tempC: 210 }, head).ok, false);
});

test("spares past the search cap are reported, not silently dropped", () => {
  const spares = Array.from({ length: 10 }, (_, i) => (
    { id: "s" + i, label: "tiny" + i, grams: 1, material: "PLA", color: "Orange", tempC: 210 }));
  spares.push({ id: "big", label: "big11th", grams: 200, material: "PLA", color: "Orange", tempC: 210 });
  const plan = planRelay([head(1, 100, 0)], spares);
  assert.ok(plan.warnings.some((w) => w.includes("big11th") && w.includes("not considered")));
});

test("insertPauses cannot be made to inject extra G-code lines", () => {
  const out = insertPauses("G1 X1", [
    { tool: 1, spareLabel: "x;evil\nM104 S300", layer: 1, line: 0 },
  ], { command: "PAUSE\nM104 S300" });
  assert.ok(!out.split("\n").some((l) => l.trim() === "M104 S300"));
  assert.ok(out.split("\n").includes("PAUSE"));
});

test("formatDuration carries rounded minutes into hours", () => {
  assert.equal(formatDuration(3570), "1 h 00 min");
  assert.equal(formatDuration(7199), "2 h 00 min");
  assert.equal(formatDuration(1500), "25 min");
});

test("command spelling variants parse: G01, glued params, N-line checksums", () => {
  // Zero-padded, glued, and host-numbered spellings used to parse as
  // nothing, silently undercounting extrusion (wrong runout layer).
  const g = [
    "M104S210T1",
    "M83",
    ";LAYER_CHANGE",
    "T1",
    "G01 X10 Y10 E5 F1800",
    "G1X20Y10E5F1800",
    "N42 G1 X30 Y10 E5 F1800 *17",
    "G10", // firmware retract must not be read as a G1 move
    "G11",
  ].join("\n");
  const parsed = parseGcode(g);
  const t1 = parsed.tools.find((t) => t.tool === 1);
  assert.equal(t1.filamentMm, 15);
  assert.equal(t1.tempC, 210);
  // Glued G92 reset in absolute-E mode.
  const abs = parseGcode(
    ["M82", ";LAYER_CHANGE", "G1 X10 E10", "G92E0", "G1 X20 E4"].join("\n")
  );
  assert.equal(abs.tools[0].filamentMm, 14);
});

test("planner stays fast when every head is short and spares are tiny", () => {
  // Regression: the unmemoised subset search took ~5.6 s here, freezing
  // the UI on every keystroke. Each head's layers consume 10 g, so a
  // 1 g spare empties inside the first layer it is loaded for and the
  // next relay would pause on the same line: only one 1 g spare per
  // head can actually be loaded, each losing the 130 mm new-spool
  // purge plus the 30 mm unload shortfall (old spool empty at the
  // top, no tail to pay it), leaving 3996 + 4*160mm-worth uncovered,
  // plus each head's 20 mm first-use pre-extrude (consumed at its
  // first tool change, so the spare must supply it too).
  const heads = [0, 1, 2, 3].map((tool) => head(tool, 1000, 0));
  const spares = Array.from({ length: 10 }, (_, i) => (
    { id: "s" + i, label: "sp" + i, grams: 1, material: "PLA", color: "Orange", tempC: 210 }));
  const t0 = Date.now();
  const plan = planRelay(heads, spares);
  assert.ok(Date.now() - t0 < 1000, "planner must not freeze the UI");
  assert.equal(plan.totalPauses, 4);
  assert.ok(Math.abs(plan.uncoveredGrams - (3996 + 4 * mmToGrams(FIRMWARE_PURGE_MM_PER_SWAP + UNLOAD_MM_PER_SWAP + FIRST_USE_PRE_EXTRUDE_MM))) < 1e-9);
});

test("standby temperature does not overwrite the printing temperature", () => {
  // Multi-tool slicers park inactive heads at a standby temp; taking the
  // last M104 would report 160 °C and reject a 215 °C spare as incompatible.
  const g = ["M104 S215 T1", "M83", ";LAYER_CHANGE", "T1", "G1 X10 E5",
    "M104 S160 T1"].join("\n");
  assert.equal(parseGcode(g).tools.find((t) => t.tool === 1).tempC, 215);
});

test("insertPauses rejects non-integer tool/layer/line (no G-code injection)", () => {
  // Labels/command were already sanitised, but tool/layer were
  // interpolated raw: "1\nM104 S300" injected a heater command.
  const g = "G1 X1\nG1 X2";
  for (const bad of [
    { tool: "1\nM104 S300", spareLabel: "x", layer: 1, line: 0 },
    { tool: 1, spareLabel: "x", layer: "1\nM104 S300", line: 0 },
    { tool: 1.5, spareLabel: "x", layer: 1, line: 0 },
    { tool: 1, spareLabel: "x", layer: 1, line: 0.5 },
    { tool: 1, spareLabel: "x", layer: 1, line: "0" },
  ]) {
    const out = insertPauses(g, [bad]);
    assert.ok(!out.split("\n").some((l) => l.trim() === "M104 S300"), JSON.stringify(bad));
    assert.equal(out, g, `invalid pause must be dropped: ${JSON.stringify(bad)}`);
  }
  // A valid pause still inserts.
  assert.ok(insertPauses(g, [{ tool: 1, spareLabel: "x", layer: 1, line: 0 }]).includes("\nPAUSE\n"));
});

test("unknown spare temperature (cleared field) does not reject the spare", () => {
  // Clearing Temp in the UI used to store 0, and 0 °C vs a 210 °C head
  // failed compatibility, silently making the spare unusable.
  const h = { material: "PLA", color: "Orange", tempC: 210 };
  for (const tempC of [null, undefined, 0, NaN]) {
    assert.equal(compatibility({ material: "PLA", color: "Orange", tempC }, h).ok, true, String(tempC));
  }
  // A real far-off temperature still rejects.
  assert.equal(compatibility({ material: "PLA", color: "Orange", tempC: 260 }, h).ok, false);
});

test("M109 R<temp> (wait-for-temp form) sets the head temperature", () => {
  // Some slicers/firmware wait with R instead of S (M109 R215 T1);
  // reading only S left tempC null, so the UI fell back to demo
  // defaults and could judge spare compatibility against a wrong temp.
  const g = ["M109 R215 T1", "M83", ";LAYER_CHANGE", "T1", "G1 X10 E5"].join("\n");
  assert.equal(parseGcode(g).tools.find((t) => t.tool === 1).tempC, 215);
  // S still wins when both are present, standby still does not lower it.
  const both = ["M109 S220 R215 T1", "M104 S160 T1", "M83", ";LAYER_CHANGE", "T1", "G1 E5"].join("\n");
  assert.equal(parseGcode(both).tools.find((t) => t.tool === 1).tempC, 220);
});

test("Orca layer-info comment does not double-count layers; FEATURE prime tower parses", () => {
  // Real Orca/Bambu slices put "; layer num/total_layer_count: n/N"
  // under each LAYER_CHANGE and mark segments "; FEATURE: ...".
  // The loose /^LAYER[:\s]/ marker counted that info line as a second
  // layer (3 layers reported as 6, runout layer numbers doubled),
  // and TYPE:-only segment parsing reported 0 g of prime tower.
  const g = [
    "M83",
    "; LAYER_CHANGE", "; Z:0.2", "; layer num/total_layer_count: 1/3",
    "T0", "; FEATURE: Prime tower", "G1 X10 E10",
    "; FEATURE: Outer wall", "G1 X20 E10",
    "; LAYER_CHANGE", "; layer num/total_layer_count: 2/3", "G1 X30 E10",
    "; LAYER_CHANGE", "; layer num/total_layer_count: 3/3", "G1 X40 E10",
  ].join("\n");
  const p = parseGcode(g);
  assert.equal(p.layerCount, 3);
  assert.equal(p.primeTowerMm, 10);
  // Cura and Simplify3D layer spellings still count.
  assert.equal(parseGcode(["M83", ";LAYER:0", "G1 E1", ";LAYER:1", "G1 E1"].join("\n")).layerCount, 2);
  assert.equal(parseGcode(["M83", "; layer 1, Z = 0.200", "G1 E1", "; layer 2, Z = 0.400", "G1 E1"].join("\n")).layerCount, 2);
});

test("planner colour match ignores stray spaces in the spare colour", () => {
  // compatibility() trims colours but the planner's mismatch scoring
  // did not: " Orange " counted as a mismatch, so a wrong-colour
  // spare with less waste beat the exact-colour match.
  const plan = planRelay([head(0, 100, 50)], [
    { id: "exact", label: "exact", grams: 60, material: "PLA", color: " Orange ", tempC: 210 },
    { id: "wrong", label: "wrong", grams: 51, material: "PLA", color: "red", tempC: 210 },
  ]);
  assert.deepEqual(plan.headPlans[0].assignedSpares.map((s) => s.id), ["exact"]);
});

test("scientific-notation E parses; glued params stay unambiguous", () => {
  // E1e-1 used to read as E1 overwritten by a phantom E-1 param.
  const sci = ["M83", ";LAYER_CHANGE", "G1 X10 E1e-1", "G1 X20 E2.5"].join("\n");
  assert.equal(parseGcode(sci).tools[0].filamentMm, 2.6);
  // Glued spelling must not turn into exponents: G1X10Y10E5 is
  // X10 Y10 E5, and G1X20E-0.8 is X20 with a glued retract.
  const glued = ["M83", ";LAYER_CHANGE", "G1X10Y10E5", "G1X20E-0.8", "G1X30E0.8"].join("\n");
  assert.equal(parseGcode(glued).tools[0].filamentMm, 5);
});

test("BEFORE_LAYER_CHANGE far above LAYER_CHANGE still counts once", () => {
  // Custom toolchange G-code between the two markers used to exceed
  // the 10-line lookahead and double-count the layer.
  const g = ["M83", ";BEFORE_LAYER_CHANGE",
    ...Array(12).fill("G1 X1 F9000"), "G1 E-0.8", "T1", "M104 S215 T1",
    ";LAYER_CHANGE", "G1 X10 E5",
    ";BEFORE_LAYER_CHANGE", ";LAYER_CHANGE", "G1 X10 E5"].join("\n");
  assert.equal(parseGcode(g).layerCount, 2);
  // BEFORE-only files (no LAYER_CHANGE anywhere) still count each.
  const only = ["M83", ";BEFORE_LAYER_CHANGE", "G1 X10 E5",
    ";BEFORE_LAYER_CHANGE", "G1 X10 E5"].join("\n");
  assert.equal(parseGcode(only).layerCount, 2);
});

test("NaN capacity pauses at the top; negative duration is not formatted", () => {
  const curve = [
    { layer: 1, line: 0, timeSec: 0, grams: 0 },
    { layer: 2, line: 5, timeSec: 60, grams: 100 },
  ];
  // NaN used to fall through every comparison and read as "capacity
  // covers the whole job" (null = no pause ever).
  assert.equal(runoutPoint(curve, NaN)?.layer, 1);
  assert.equal(formatDuration(-300), "—");
});

test("pre-layer purge: pause lands before the purge, not after it", () => {
  // Start G-code purge extrudes before the first LAYER_CHANGE, so the
  // layer-1 snapshot already includes ~6 g. With 1 g loaded the pause
  // used to be inserted at the marker line — after the purge starved.
  const g = [
    "M83", "M104 S210", "G1 X10 E2000 ; start purge",
    ";LAYER_CHANGE", "G1 X20 E100",
    ";LAYER_CHANGE", "G1 X30 E100",
  ].join("\n");
  const p = parseGcode(g);
  assert.equal(p.layerCount, 2);
  const curve = consumptionCurve(p, 0, "PLA");
  const at = runoutPoint(curve, 1);
  assert.equal(at.layer, 1);
  assert.equal(at.line, 2); // the purge line itself, not the marker (3)
  const out = insertPauses(g, [{ tool: 0, spareLabel: "spare", layer: at.layer, line: at.line }]);
  assert.ok(out.indexOf("PAUSE") < out.indexOf("start purge"));
  // Capacity covering the purge but not layer 1 still pauses at the
  // layer-1 marker, and a marker-less file anchors at first extrusion.
  assert.equal(runoutPoint(curve, 6.1).line, 3);
  const noMarkers = parseGcode(["M83", "G1 X10 E2000", "G1 X20 E100"].join("\n"));
  assert.equal(noMarkers.layerCount, 1);
  assert.equal(runoutPoint(consumptionCurve(noMarkers, 0, "PLA"), 1).line, 1);
});

test("Bambu CHANGE_LAYER markers count layers (not one giant layer)", () => {
  // Bambu Studio emits "; CHANGE_LAYER" + "; Z_HEIGHT:" instead of
  // LAYER_CHANGE; unrecognised, the whole slice read as layer 1 and
  // every runout paused at the top of the file.
  const g = ["M83",
    "; CHANGE_LAYER", "; Z_HEIGHT: 0.2", "G1 X10 Y10 E100",
    "; CHANGE_LAYER", "; Z_HEIGHT: 0.4", "G1 X20 Y10 E100",
    "; CHANGE_LAYER", "; Z_HEIGHT: 0.6", "G1 X30 Y10 E100"].join("\n");
  const p = parseGcode(g);
  assert.equal(p.layerCount, 3);
  const at = runoutPoint(consumptionCurve(p, 0, "PLA"), mmToGrams(150));
  assert.equal(at.layer, 2); // runs dry during layer 2, pause before it
  assert.equal(at.line, 4); // the second CHANGE_LAYER line
});

test("arcs advance position, time, and layer Z (G2/G3)", () => {
  // The arc block used to count extrusion only: pos stayed stale, so
  // the next straight move was charged for the arc's displacement,
  // the arc itself took no time, and helical-arc Z never reached
  // the layer snapshot.
  const g = ["M83", ";LAYER_CHANGE", "G1 X0 Y0 F6000",
    "G2 X20 Y0 I10 J0 E3 F6000", // semicircle, centre (10,0), r=10
    "G1 X20 Y0 F6000"].join("\n");
  const p = parseGcode(g);
  // Semicircle arc length 10π mm at 6000 mm/min ≈ 0.314 s; the
  // final G1 is zero-distance once pos has advanced along the arc.
  assert.ok(Math.abs(p.timeSec - (10 * Math.PI) / 100) < 0.01,
    `timeSec ${p.timeSec}`);
  assert.equal(p.tools[0].filamentMm, 3);
  const helical = ["M83", ";LAYER_CHANGE",
    "G2 X20 Y0 Z0.4 I10 J0 E3", ";LAYER_CHANGE", "G1 X20 Y0 E1"].join("\n");
  assert.equal(parseGcode(helical).layers[1].z, 0.4);
  // Full circle (endpoint == start) sweeps 2π, not 0.
  const circle = ["M83", ";LAYER_CHANGE", "G1 X10 Y0 F6000",
    "G3 X10 Y0 I-10 J0 E5 F6000"].join("\n");
  // (plus 0.1 s for the initial 10 mm G1 at 6000 mm/min)
  assert.ok(Math.abs(parseGcode(circle).timeSec - (0.1 + (2 * Math.PI * 10) / 100)) < 0.01);
});

test("E-only moves and G4 dwell count toward print time", () => {
  // Retract/deretract (E-only, XYZ distance 0) and dwells used to add
  // no time, so pause clocks drifted early on retract-heavy files.
  const g = ["M83", ";LAYER_CHANGE", "G1 E-5 F600", "G1 E5 F600", "G4 S60", "G4 P30000"].join("\n");
  // 5 mm at 600 mm/min = 0.5 s each way, + 60 s + 30 s dwell.
  assert.ok(Math.abs(parseGcode(g).timeSec - 91) < 1e-9, parseGcode(g).timeSec);
});

test("planner survives NaN/Infinity grams without poisoning the plan", () => {
  const curve = Array.from({ length: 101 }, (_, l) => ({
    layer: l, line: l * 10, timeSec: l * 60, grams: l,
  }));
  const nanHead = planRelay(
    [{ tool: 0, needGrams: 100, remainingGrams: NaN, material: "PLA", color: "Red", tempC: 210, curve }],
    [{ id: "s", label: "S", grams: 200, material: "PLA", color: "Red", tempC: 210 }],
  );
  assert.ok(Math.abs(nanHead.headPlans[0].deficitGrams - (100 + mmToGrams(FIRST_USE_PRE_EXTRUDE_MM))) < 1e-9); // NaN remaining = empty, need incl. first-use
  assert.equal(nanHead.feasible, true);
  assert.equal(nanHead.pauses.length, 1);
  const infSpare = planRelay(
    [{ tool: 0, needGrams: 100, remainingGrams: 0, material: "PLA", color: "Red", tempC: 210, curve }],
    [{ id: "s", label: "Inf", grams: Infinity, material: "PLA", color: "Red", tempC: 210 }],
  );
  assert.ok(Number.isFinite(infSpare.wasteGrams));
  assert.ok(Number.isFinite(infSpare.headPlans[0].leftoverGrams));
});

test("insertPauses appends a pause at EOF instead of dropping it", () => {
  const out = insertPauses("a\nb", [{ tool: 0, layer: 1, line: 2, spareLabel: "x" }]);
  assert.match(out, /b\n; --- U1 SpoolRelay/);
  assert.match(out, /\nPAUSE\n/);
});

test("planner strands the old spool tail: exact-deficit spare is not enough", () => {
  // 10 g/layer, 15 g loaded: the pause lands before layer 2 (10 g
  // consumed), stranding 5 g on the old spool. An 85 g spare (exactly
  // the nominal deficit) therefore covers only to 95 g of 100 g; the
  // planner used to call this feasible.
  const curve = Array.from({ length: 11 }, (_, l) => ({
    layer: l + 1, line: l * 10, timeSec: l * 60, grams: l * 10,
  }));
  const heads = [{ tool: 0, needGrams: 100, remainingGrams: 15, material: "PLA", color: "Red", tempC: 210, curve }];
  const exact = planRelay(heads, [
    { id: "a", label: "exact85", grams: 85, material: "PLA", color: "Red", tempC: 210 },
  ]);
  assert.equal(exact.feasible, false);
  assert.ok(Math.abs(exact.uncoveredGrams - (5 + mmToGrams(FIRMWARE_PURGE_MM_PER_SWAP))) < 1e-9, exact.uncoveredGrams);
  const enough = planRelay(heads, [
    { id: "a", label: "ninetyone", grams: 91, material: "PLA", color: "Red", tempC: 210 },
  ]);
  assert.equal(enough.feasible, true);
  assert.equal(enough.pauses[0].layer, 2);
  assert.ok(Math.abs(enough.pauses[0].atGrams - (10 + mmToGrams(FIRST_USE_PRE_EXTRUDE_MM))) < 1e-9); // consumed (incl. first-use) when the pause lands
});

test("two spares pausing on the same line: only the last is ever loaded", () => {
  // Layer 1 alone consumes 100 g. Two 60 g spares both pause before
  // layer 1, so the first is replaced before printing anything; the
  // plan used to credit both (120 g, feasible) and export two pauses
  // on the same line.
  const curve = [
    { layer: 1, line: 0, timeSec: 0, grams: 0 },
    { layer: 2, line: 10, timeSec: 60, grams: 100 },
    { layer: 3, line: 20, timeSec: 120, grams: 110 },
  ];
  const heads = [{ tool: 0, needGrams: 110, remainingGrams: 0, material: "PLA", color: "Red", tempC: 210, curve }];
  const plan = planRelay(heads, [
    { id: "a", label: "A60", grams: 60, material: "PLA", color: "Red", tempC: 210 },
    { id: "b", label: "B60", grams: 60, material: "PLA", color: "Red", tempC: 210 },
  ]);
  assert.equal(plan.feasible, false);
  assert.ok(Math.abs(plan.uncoveredGrams - (50 + mmToGrams(FIRMWARE_PURGE_MM_PER_SWAP + UNLOAD_MM_PER_SWAP + FIRST_USE_PRE_EXTRUDE_MM))) < 1e-9, plan.uncoveredGrams); // + unload shortfall (old spool empty) + first-use the spare must supply
  assert.equal(plan.totalPauses, 1);
});

test("M104 with a negative or fractional T creates no phantom tool", () => {
  // "T-1" used to add tool -1 to the tool list; "T1.5" rounded to
  // T2 and stole its temperature. Neither may assign a setpoint.
  const p = parseGcode([
    "M83", "M104 S210 T-1", "M104 S230 T1.5", "M104 S215 T1",
    ";LAYER_CHANGE", "T1", "G1 X10 E5 F1800",
  ].join("\n"));
  assert.deepEqual(p.tools.map((t) => t.tool), [1]);
  assert.equal(p.tools[0].tempC, 215);
});

test("planner normalizes string spare grams instead of concatenating", () => {
  // grams: "40" reached simulate() as a string, so emptyAt became
  // 50 + "40" = "5040" and a 40 g spare "covered" a 100 g job.
  // Correct: pause before layer 2 (50 g consumed, 10 g stranded),
  // 50 + 40 = 90 g covered, 10 g short.
  const curve = [
    { layer: 1, line: 0, timeSec: 0, grams: 0 },
    { layer: 2, line: 10, timeSec: 60, grams: 50 },
    { layer: 3, line: 20, timeSec: 120, grams: 100 },
  ];
  const plan = planRelay(
    [{ tool: 0, needGrams: 100, remainingGrams: 60, material: "PLA", color: "Red", tempC: 210, curve }],
    [{ id: "s", label: "S", grams: "40", material: "PLA", color: "Red", tempC: 210 }],
  );
  assert.equal(plan.feasible, false);
  assert.ok(Math.abs(plan.uncoveredGrams - (10 + mmToGrams(FIRMWARE_PURGE_MM_PER_SWAP))) < 1e-9, plan.uncoveredGrams);
  assert.equal(plan.headPlans[0].assignedSpares[0].grams, 40);
});

test("planner load order: small-first listing must not fake infeasibility", () => {
  // Curve starts 0/60/120, end 170; remaining 60 pauses before layer 2.
  // Listed small-first, the 50 g spare was replaced on the same line by
  // the 70 g one before printing a gram (40 g short, "infeasible");
  // big-first covers exactly: 60 stranded at 60, +70 to 130, pause
  // before layer 3 (120), +50 to 170. Shelf order is not load order.
  const curve = [0, 60, 120, 170].map((grams, i) => ({
    layer: i + 1, line: i * 10, timeSec: i * 600, grams,
  }));
  const head = { tool: 0, needGrams: 170, remainingGrams: 60, material: "PLA", color: "Red", tempC: 210, curve };
  const small = { id: "s50", label: "small50", grams: 50, material: "PLA", color: "Red", tempC: 210 };
  const big = { id: "s70", label: "big70", grams: 70, material: "PLA", color: "Red", tempC: 210 };
  for (const spares of [[small, big], [big, small]]) {
    const plan = planRelay([head], spares, { purgeMmPerSwap: 0 });
    assert.equal(plan.feasible, true);
    assert.equal(plan.uncoveredGrams, 0);
    assert.deepEqual(plan.pauses.map((p) => p.spareLabel), ["big70", "small50"]);
  }
});

test("fractional or glued toolchange creates no phantom switch", () => {
  // "T1.5" used to switch to T1 (\b between 1 and .), charging the
  // following extrusion to the wrong head; "T2x" switched to T2.
  const g = ["M83", "T0", ";LAYER_CHANGE", "G1 X10 E10", "T1.5", "G1 X20 E5", "T2x", "G1 X30 E5"].join("\n");
  const p = parseGcode(g);
  assert.deepEqual(p.tools.map((t) => t.tool), [0]);
  assert.equal(p.tools[0].filamentMm, 20);
  assert.equal(p.toolchanges, 0);
});

test("prime-tower flag does not leak into the next layer", () => {
  // Layer 2 has no TYPE/FEATURE marker: its extrusion is part work,
  // not tower. The flag used to stay set across LAYER_CHANGE.
  const g = ["M83", ";LAYER_CHANGE", ";TYPE:Prime tower", "G1 X10 E10", ";LAYER_CHANGE", "G1 X20 E10"].join("\n");
  assert.equal(parseGcode(g).primeTowerMm, 10);
});

test("prime-tower total is net: retract/deretract pairs inside the tower cancel", () => {
  // Positive-only tower accounting counted the deretract as new tower
  // filament: 10 mm of tower (with a 0.8 mm retract pair inside the
  // segment) reported as 10.8 mm, inflating the prime-tower grams.
  const g = ["M83", ";LAYER_CHANGE", ";TYPE:Prime tower",
    "G1 X10 E10", "G1 E-0.8", "G1 X20", "G1 E0.8",
    ";TYPE:Outer wall", "G1 X30 E10"].join("\n");
  const p = parseGcode(g);
  assert.ok(Math.abs(p.primeTowerMm - 10) < 1e-9, p.primeTowerMm);
  assert.ok(Math.abs(p.primeTowerMmByTool[0] - 10) < 1e-9);
  assert.equal(p.tools[0].filamentMm, 20); // net total unchanged
  // Same for arc extrusion inside the tower segment.
  const arc = ["M83", ";LAYER_CHANGE", ";TYPE:Prime tower",
    "G2 X20 Y0 I10 J0 E5", "G1 E-0.8", "G1 E0.8"].join("\n");
  assert.ok(Math.abs(parseGcode(arc).primeTowerMm - 5) < 1e-9);
});

test("planner load order: middle permutation of three spares is tried", () => {
  // Listed/largest/smallest orders all stranded enough tail to report
  // 43 g short; the middle permutation 38>81>64 of the same three
  // spares is only 19 g short. Shelf order must not decide the plan,
  // so every listing of the same spares gives the same uncovered.
  const curve = [0, 32, 57, 98, 141, 181].map((grams, i) => ({
    layer: i + 1, line: i * 10, timeSec: i * 600, grams,
  }));
  const head = { tool: 0, needGrams: 181, remainingGrams: 16, material: "PLA", color: "Red", tempC: 210, curve };
  const mk = (g) => ({ id: "s" + g, label: "s" + g, grams: g, material: "PLA", color: "Red", tempC: 210 });
  const spares = [mk(38), mk(64), mk(81)];
  for (const order of [spares, [spares[2], spares[0], spares[1]], [spares[1], spares[2], spares[0]]]) {
    const plan = planRelay([head], order, { purgeMmPerSwap: 0 });
    assert.equal(plan.uncoveredGrams, 19);
    assert.deepEqual(plan.pauses.map((p) => p.spareLabel), ["s38", "s81", "s64"]);
  }
});

test("dotted arc-mode subcommands do not flip positioning/E mode", () => {
  // G90.1/G91.1 set arc-centre mode, not XYZ/E positioning: \b let
  // them match G90/G91, so relative extrusion after G90.1 was read
  // as absolute (20 mm reported as 10) and absolute extrusion after
  // G91.1 as relative (15 mm reported as 30).
  const rel = ["M83", "G91", ";LAYER_CHANGE", "G1 X10 E5", "G90.1",
    "G1 X10 E5", "G1 X10 E5", ";LAYER_CHANGE", "G1 X10 E5"].join("\n");
  assert.equal(parseGcode(rel).tools[0].filamentMm, 20);
  const abs = ["M82", "G90", ";LAYER_CHANGE", "G1 X10 E5", "G91.1",
    "G1 X20 E10", "G1 X30 E15"].join("\n");
  assert.equal(parseGcode(abs).tools[0].filamentMm, 15);
});

test("planner credits a denser same-family spare by volume, not grams", () => {
  // Need/curve grams use the head material's density. A 100 g PLA-CF
  // spare (1.30) on a PLA head (1.24) supplies only 95.4 PLA-grams:
  // gram-for-gram credit called this job feasible and it would have
  // run dry 4.6 g before the end. The reverse pairing under-credited.
  const curve = [0, 50, 100].map((grams, i) => ({
    layer: i + 1, line: i * 10, timeSec: i * 60, grams,
  }));
  const plaHead = { tool: 0, needGrams: 100, remainingGrams: 10, material: "PLA", color: "Black", tempC: 210, curve };
  const cfSpare = { id: "cf", label: "CF", grams: 100, material: "PLA-CF", color: "Black", tempC: 220 };
  const plan = planRelay([plaHead], [cfSpare], { purgeMmPerSwap: 0 });
  assert.equal(plan.feasible, false);
  assert.ok(Math.abs(plan.uncoveredGrams - (100 - 100 * 1.24 / 1.30)) < 1e-9, plan.uncoveredGrams);
  const cfHead = { ...plaHead, material: "PLA-CF", tempC: 220 };
  const plaSpare = { id: "pla", label: "PLA", grams: 96, material: "PLA", color: "Black", tempC: 210 };
  assert.equal(planRelay([cfHead], [plaSpare], { purgeMmPerSwap: 0 }).feasible, true);
});

test("M221 flow factor scales actual consumption, per-tool with T", () => {
  // M221 S110 extrudes 10% more filament than commanded E: ignoring it
  // understated the job and a feasible plan ran dry before its pause.
  // S50 reported 10 mm for 5 mm of real filament, S200 also 10 for 20.
  const g = ["M83", "M221 S50", ";LAYER_CHANGE", "G1 X10 E10",
    "M221 S200", "G1 X20 E10", "M221 S100", "G1 X30 E10"].join("\n");
  assert.equal(parseGcode(g).tools[0].filamentMm, 35); // 5 + 20 + 10
  // Marlin form targets one tool; the other head keeps 100%.
  const perTool = ["M83", "M221 T1 S50", ";LAYER_CHANGE",
    "T0", "G1 X10 E10", "T1", "G1 X20 E10"].join("\n");
  const p = parseGcode(perTool);
  assert.equal(p.tools.find((t) => t.tool === 0).filamentMm, 10);
  assert.equal(p.tools.find((t) => t.tool === 1).filamentMm, 5);
  // Absolute E: ePos stays in commanded units under a flow factor.
  const abs = ["M82", "M221 S50", ";LAYER_CHANGE", "G1 X10 E10", "G1 X20 E30"].join("\n");
  assert.equal(parseGcode(abs).tools[0].filamentMm, 15); // (10 + 20) / 2
});

test("M220 speed factor scales move time, not dwell", () => {
  const g = ["M83", ";LAYER_CHANGE", "G1 X60 F3600", // 60 mm at 60 mm/s = 1 s
    "M220 S50", "G1 X120", // same move at half speed = 2 s
    "G4 S10"].join("\n"); // dwell is wall-clock, unscaled
  assert.ok(Math.abs(parseGcode(g).timeSec - 13) < 1e-9, parseGcode(g).timeSec);
});

test("switching relative to absolute E does not recount relative extrusion", () => {
  // The logical E position advances in relative mode too. Leaving it
  // stale made M82/G90 after M83/G91 recount everything relative:
  // 10 + 5 relative then absolute E20 read as 35 mm, not 20 mm, so
  // mixed-mode files (absolute purge, relative print, absolute
  // toolchange prime) planned pauses layers early.
  const relAbs = ["M83", ";LAYER_CHANGE", "G1 X10 E10", "G1 X20 E5",
    "M82", "G1 X30 E20"].join("\n");
  assert.equal(parseGcode(relAbs).tools[0].filamentMm, 20);
  const absRelAbs = ["M82", ";LAYER_CHANGE", "G1 X10 E10", "M83",
    "G1 X20 E5", "M82", "G1 X30 E20"].join("\n");
  assert.equal(parseGcode(absRelAbs).tools[0].filamentMm, 20);
  const g91g90 = ["G91", ";LAYER_CHANGE", "G1 X10 E10",
    "G90", "G1 X20 E15"].join("\n");
  assert.equal(parseGcode(g91g90).tools[0].filamentMm, 15);
  // Arcs advance the E position the same way.
  const arc = ["M83", ";LAYER_CHANGE", "G1 X10 Y0 F6000",
    "G3 X0 Y10 I-10 J0 E10", "M82", "G1 X20 E15"].join("\n");
  assert.equal(parseGcode(arc).tools[0].filamentMm, 15);
});

test("M200 volumetric E is mm3, converted by filament cross-section", () => {
  // Volumetric files command E in mm³: 24.052 mm³ of 1.75 mm
  // filament is 10 mm, but it read as 24.052 mm — consumption
  // overstated ~2.4×, every plan infeasible, pauses layers early.
  const area = Math.PI * (1.75 / 2) ** 2;
  const g = ["M83", "M200 D1.75", ";LAYER_CHANGE",
    `G1 X10 E${10 * area}`, "M200 D0", "G1 X20 E5"].join("\n");
  assert.ok(Math.abs(parseGcode(g).tools[0].filamentMm - 15) < 1e-9);
  // Per-tool form targets one head; D0 in start G-code (volumetric
  // explicitly off) leaves linear E untouched.
  const perTool = ["M83", "M200 T1 D1.75", ";LAYER_CHANGE",
    "T0", "G1 X10 E10", "T1", `G1 X20 E${10 * area}`].join("\n");
  const p = parseGcode(perTool);
  assert.equal(p.tools.find((t) => t.tool === 0).filamentMm, 10);
  assert.ok(Math.abs(p.tools.find((t) => t.tool === 1).filamentMm - 10) < 1e-9);
  const off = ["M200 D0", "M83", ";LAYER_CHANGE", "G1 X10 E10"].join("\n");
  assert.equal(parseGcode(off).tools[0].filamentMm, 10);
});

test("G28 homing resets position so the next move is not charged from afar", () => {
  // 200,200 at 100 mm/s = 2.83 s; after homing, X10 is 0.1 s more.
  // Without the reset the last move was charged from (200,200) and
  // the pause clock drifted ~2.7 s late on this fragment alone.
  const g = ["M83", ";LAYER_CHANGE", "G1 X200 Y200 F6000",
    "G28", "G1 X10 Y0 F6000"].join("\n");
  const expected = Math.hypot(200, 200) / 100 + 0.1;
  assert.ok(Math.abs(parseGcode(g).timeSec - expected) < 1e-9, parseGcode(g).timeSec);
  // Partial home resets only the named axes.
  const partial = ["M83", ";LAYER_CHANGE", "G1 X200 Y200 F6000",
    "G28 X", "G1 X10 Y200 F6000"].join("\n");
  const expectedPartial = Math.hypot(200, 200) / 100 + 0.1;
  assert.ok(Math.abs(parseGcode(partial).timeSec - expectedPartial) < 1e-9);
});

test("Snorca multi-marker layers count once (Kuzuri fixture)", () => {
  // Snapmaker Orca U1 profiles emit BEFORE/AFTER custom G-code around
  // the native LAYER_CHANGE; counting every marker doubled 46 layers
  // to 92. Markers with no extrusion between them are one layer.
  const snorca = ["M83",
    ";BEFORE_LAYER_CHANGE", ";0.2", "G92 E0", ";AFTER_LAYER_CHANGE", ";0.2",
    ";LAYER_CHANGE", ";Z:0.2", "; layer num/total_layer_count: 1/2",
    "G1 X10 E1",
    ";BEFORE_LAYER_CHANGE", ";0.4", "G92 E0", ";AFTER_LAYER_CHANGE", ";0.4",
    ";LAYER_CHANGE", ";Z:0.4", "; layer num/total_layer_count: 2/2",
    "G1 X20 E1"].join("\n");
  const p = parseGcode(snorca);
  assert.equal(p.layerCount, 2);
  assert.equal(p.tools[0].filamentMm, 2);
  const bothKinds = ["M83", "; CHANGE_LAYER", ";LAYER_CHANGE", "G1 X10 E1",
    "; CHANGE_LAYER", ";LAYER_CHANGE", "G1 X20 E1"].join("\n");
  assert.equal(parseGcode(bothKinds).layerCount, 2);
  // Snorca end G-code echoes "; layer 45" (0-based last layer) after the
  // final extrusion; it is not a Simplify3D marker in a LAYER_CHANGE
  // file and must not add a phantom layer (46 read as 47).
  assert.equal(parseGcode(snorca + "\n; layer 1\n; max_layer_z 0.4").layerCount, 2);
});

test("Snorca WIPE_TOWER markers charge prime tower", () => {
  const g = ["M83", ";LAYER_CHANGE", "; WIPE_TOWER_START", "G1 X10 E10",
    "; WIPE_TOWER_END", ";TYPE:Outer wall", "G1 X20 E5"].join("\n");
  const p = parseGcode(g);
  assert.equal(p.primeTowerMm, 10);
  assert.equal(p.tools[0].filamentMm, 15);
});

test("Klipper M83 relative E survives G90 toolchange blocks (Kuzuri)", () => {
  const g = ["M83", ";LAYER_CHANGE", "T1", "G90", "G1 E-2", "G1 E2",
    "G1 X10 E5", "G1 X20 E5"].join("\n");
  assert.equal(parseGcode(g).tools.find((t) => t.tool === 1).filamentMm, 10);
});

test("prime tower ignores E-only unretract straddling its boundary", () => {
  const g = ["M83", ";LAYER_CHANGE", "G1 E-10", ";TYPE:Prime tower",
    "G1 E10", "G1 X10 E5", ";TYPE:Outer wall", "G1 X20 E5"].join("\n");
  const p = parseGcode(g);
  assert.equal(p.primeTowerMm, 5);
  assert.equal(p.tools[0].filamentMm, 10);
});

test("Orca config footer keys are not layer markers", () => {
  const g = ["M83", ";LAYER_CHANGE", "G1 X10 E1", ";LAYER_CHANGE", "G1 X20 E1",
    "; before_layer_change_gcode = G92 E0", "; layer_change_gcode = "].join("\n");
  assert.equal(parseGcode(g).layerCount, 2);
});

test("Kuzuri feedback: settings colours/types/density + slicer grams + unused", async () => {
  const { filamentWarnings } = await import("../assets/core.js");
  const g = ["M83", ";LAYER_CHANGE", "T0", "G1 X10 E431.18", "T1", "G1 X20 E269.79",
    "; filament used [mm] = 443.18, 279.79, 91.28, 0.00",
    "; filament used [g] = 1.41, 0.85, 0.28, 0.00",
    "; extruder_colour = #FFFFFF;#FEC600;#000000;#00C1AE",
    "; filament_colour = #FFFFFF;#FEC600;#000000;#00C1AE",
    "; filament_density = 1.32,1.26,1.26,1.26",
    "; filament_type = PLA;PLA;PLA;PLA"].join("\n");
  const p = parseGcode(g);
  assert.deepEqual(p.tools.map((t) => t.color), ["#FFFFFF", "#FEC600", "#000000", "#00C1AE"]);
  assert.equal(p.tools[0].density, 1.32);
  assert.equal(p.tools[3].used, false); // 0 g = unused, out of relay plan
  assert.ok(Math.abs(consumptionCurve(p, 0).at(-1).grams - 1.41) < 1e-9);
  assert.ok(filamentWarnings(p).some((w) => /remap/.test(w)));
  assert.ok(filamentWarnings(p).some((w) => /T3.*unused/.test(w)));
});

test("5-colour file: T4 parsed and warned to pick its physical head", async () => {
  const { filamentWarnings } = await import("../assets/core.js");
  const g = ["M83", ";LAYER_CHANGE", "T4", "G1 X10 E100",
    "; filament used [g] = 1, 1, 1, 1, 2",
    "; filament_colour = #111111;#222222;#333333;#444444;#555555",
    "; filament_type = PLA;PLA;PLA;PLA;PLA"].join("\n");
  const p = parseGcode(g);
  assert.equal(p.tools.length, 5);
  assert.equal(p.tools[4].used, true);
  assert.ok(filamentWarnings(p).some((w) => /T4/.test(w) && /maps T4–T31/.test(w) && /unassigned/.test(w)));
});

test("park retract never deretracted still counts against the spool (Kuzuri 5-colour)", () => {
  // Snapmaker Orca ends a tool's stint with wipe E-0.3 + park E-9.7.
  // Final net read 10 mm under the slicer footer per parked tool
  // (real 5-colour file: T1 net 160.90 vs footer 170.90 mm); the peak
  // net draw matched the footer exactly. The last tool's end retract
  // (E-0.3 + E-1.2) is likewise not handed back.
  const g = ["M83", ";LAYER_CHANGE", "T0", "G1 X10 E100",
    "G1 X12 E-0.3", "G1 E-9.7", "T1", "G1 X20 E50",
    ";LAYER_CHANGE", "G1 X22 E-0.3", "G1 E-1.2"].join("\n");
  const p = parseGcode(g);
  assert.equal(p.tools[0].filamentMm, 100);
  assert.equal(p.tools[1].filamentMm, 50);
  // Curve is monotonic and ends at the peak, not the parked net.
  const curve = consumptionCurve(p, 0, "PLA");
  assert.ok(curve.every((c, i) => i === 0 || c.grams >= curve[i - 1].grams));
  assert.ok(Math.abs(curve.at(-1).grams - mmToGrams(100)) < 1e-9);
});

test("tool returning after a park retract only draws past its old peak", () => {
  // Deretracting the parked 10 mm repays retract debt; it is not new
  // spool draw. Gross-positive counting would read 115 mm here.
  const g = ["M83", ";LAYER_CHANGE", "T0", "G1 X10 E100", "G1 E-10",
    "T1", "G1 X20 E5", "T0", "G1 E10", "G1 X30 E5"].join("\n");
  const p = parseGcode(g);
  assert.equal(p.tools.find((t) => t.tool === 0).filamentMm, 105);
});

test("firmware lengths: first-use on need, unload off old, purge off new", () => {
  // Firmware v2.2.0 source lengths (not hardware-validated): 20 mm
  // first-use pre-extrude once per filament, 30 mm unload off the
  // old spool, ~130 mm purge off the new spool.
  assert.equal(FIRST_USE_PRE_EXTRUDE_MM, 20);
  assert.equal(UNLOAD_MM_PER_SWAP, 30);
  assert.equal(FIRMWARE_PURGE_MM_PER_SWAP, 130);
  const curve = Array.from({ length: 101 }, (_, l) => ({
    layer: l + 1, line: l * 10, timeSec: l * 60, grams: l,
  }));
  const heads = [{ tool: 0, needGrams: 100, remainingGrams: 60, material: "PLA", color: "Red", tempC: 210, curve }];
  const spare = (g) => [{ id: "s", label: "S" + g, grams: g, material: "PLA", color: "Red", tempC: 210 }];
  // First-use belongs on the need from the start: a spool holding
  // exactly the slicer grams does not cover the job.
  const loadedExact = planRelay([{ ...heads[0], remainingGrams: 100 }], []);
  assert.equal(loadedExact.feasible, false);
  assert.ok(Math.abs(loadedExact.headPlans[0].needGrams - (100 + mmToGrams(20))) < 1e-9);
  assert.ok(Math.abs(loadedExact.headPlans[0].firstUseGrams - mmToGrams(20)) < 1e-9);
  const loaded = planRelay([{ ...heads[0], remainingGrams: 101 }], []);
  assert.equal(loaded.feasible, true);
  assert.equal(loaded.purgeGrams, 0); // no swap, no purge/unload
  // Exact-deficit spare: pause strands ~0.94 g tail, which pays the
  // 30 mm unload off the old spool; uncovered is the stranded gram
  // plus the 130 mm purge off the new spool.
  const exact = planRelay(heads, spare(40));
  assert.equal(exact.feasible, false);
  assert.ok(Math.abs(exact.uncoveredGrams - (1 + mmToGrams(130))) < 1e-9, exact.uncoveredGrams);
  assert.ok(Math.abs(exact.purgeGrams - mmToGrams(130)) < 1e-9);
  assert.ok(Math.abs(exact.pauses[0].unloadGrams - mmToGrams(30)) < 1e-9);
  assert.equal(exact.pauses[0].unloadShortfallGrams, 0);
  assert.ok(exact.warnings.some((w) => w.includes("firmware v2.2.0") &&
    w.includes("not yet weighed") && w.includes("130 mm")));
  assert.equal(planRelay(heads, spare(42)).feasible, true);
  // Explicit 0 disables all firmware allowances (documented opt-out).
  const off = planRelay(heads, spare(40), { purgeMmPerSwap: 0 });
  assert.equal(off.feasible, true);
  assert.equal(off.headPlans[0].firstUseGrams, 0);
  assert.ok(!off.warnings.some((w) => w.includes("firmware v2.2.0")));
  // Unload shortfall: old spool ends exactly at the pause point, so
  // its tail cannot pay the 30 mm unload — that length is deducted
  // from coverage on top of the 130 mm new-spool purge (160 mm
  // total, plus the 20 mm first-use already in the need).
  const coarse = [0, 50, 100].map((grams, i) => ({
    layer: i + 1, line: i * 10, timeSec: i * 60, grams,
  }));
  const tailLess = planRelay(
    [{ tool: 0, needGrams: 100, remainingGrams: 50 + mmToGrams(20), material: "PLA", color: "Red", tempC: 210, curve: coarse }],
    spare(50));
  assert.ok(Math.abs(tailLess.pauses[0].unloadShortfallGrams - mmToGrams(30)) < 1e-9);
  assert.ok(Math.abs(tailLess.uncoveredGrams - mmToGrams(160)) < 1e-9, tailLess.uncoveredGrams);
  // Unused filament gets no first-use pre-extrude.
  const unused = planRelay([{ ...heads[0], needGrams: 0, remainingGrams: 0 }], []);
  assert.equal(unused.headPlans[0].firstUseGrams, 0);
  assert.equal(unused.feasible, true);
});

test("firmware purge is charged per swap and by length, not grams", () => {
  // Two swaps reserve twice the new-spool purge; a denser spare
  // reserves more grams for the same 130 mm.
  const curve = Array.from({ length: 121 }, (_, l) => ({
    layer: l + 1, line: l * 10, timeSec: l * 60, grams: l,
  }));
  const heads = [{ tool: 0, needGrams: 120, remainingGrams: 40, material: "PLA", color: "Red", tempC: 210, curve }];
  const two = planRelay(heads, [
    { id: "a", label: "A", grams: 41, material: "PLA", color: "Red", tempC: 210 },
    { id: "b", label: "B", grams: 41, material: "PLA", color: "Red", tempC: 210 },
  ]);
  assert.equal(two.totalPauses, 2);
  assert.ok(Math.abs(two.purgeGrams - 2 * mmToGrams(130, "PLA")) < 1e-9);
  assert.ok(two.pauses.every((x) => Math.abs(x.unloadGrams - mmToGrams(30, "PLA")) < 1e-9));
  const cf = planRelay(heads, [
    { id: "cf", label: "CF", grams: 90, material: "PLA-CF", color: "Red", tempC: 220 },
  ]);
  assert.ok(Math.abs(cf.pauses[0].purgeGrams - mmToGrams(130, "PLA-CF")) < 1e-9);
  assert.ok(cf.pauses[0].purgeGrams > mmToGrams(130, "PLA"));
});

test("firmware purge: tiny spare never moves pauses backward; bad option falls back", () => {
  const curve = [0, 50, 100].map((grams, i) => ({
    layer: i + 1, line: i * 10, timeSec: i * 60, grams,
  }));
  const heads = [{ tool: 0, needGrams: 100, remainingGrams: 50, material: "PLA", color: "Red", tempC: 210, curve }];
  const plan = planRelay(heads, [
    { id: "tiny", label: "tiny", grams: 0.3, material: "PLA", color: "Red", tempC: 210 },
    { id: "big", label: "big", grams: 60, material: "PLA", color: "Red", tempC: 210 },
  ]);
  assert.deepEqual(plan.pauses.map((p) => p.spareLabel), ["big"]);
  assert.equal(plan.totalPauses, 1);
  assert.equal(planRelay(heads, [], { purgeMmPerSwap: NaN }).purgeMmPerSwap, FIRMWARE_PURGE_MM_PER_SWAP);
});

test("Kuzuri: slicer footer total + prime tower grams are parsed", () => {
  // Displayed 2.4 g / prime 1.2 g vs slicer 2.87 g / 2.25 g: the
  // footer figures must be available so the UI can show them.
  const g = ["M83", ";LAYER_CHANGE", "T0", "G1 X10 E100",
    "; filament used [g] = 1.41, 0.85, 0.28, 0.00, 0.33",
    "; total filament used [g] = 2.87",
    "; prime tower filament used [g] = 2.25"].join("\n");
  const p = parseGcode(g);
  assert.equal(p.slicerTotalGrams, 2.87);
  assert.equal(p.slicerPrimeTowerGrams, 2.25);
  const list = parseGcode(g.replace("= 2.25", "= 1.00, 1.25"));
  assert.equal(list.slicerPrimeTowerGrams, 2.25);
  assert.equal(parseGcode("M83\n;LAYER_CHANGE\nG1 X10 E5").slicerTotalGrams, null);
});

test("Kuzuri: M25 is not written into exported G-code", () => {
  const out = insertPauses("G1 X1\nG1 X2",
    [{ tool: 1, spareLabel: "spare", layer: 1, line: 1 }], { command: "M25" });
  assert.ok(!/^M25$/m.test(out));
  assert.ok(/^PAUSE$/m.test(out));
});

test("head picker: physical head rides plan events and exported pause", () => {
  const curve = [0, 50, 100].map((grams, i) => ({ layer: i + 1, line: i * 10, timeSec: i * 60, grams }));
  const heads = [{ tool: 1, physicalHead: 3, needGrams: 100, remainingGrams: 10, material: "PLA", color: "Red", tempC: 210, curve }];
  const plan = planRelay(heads, [{ id: "s", label: "Red spare", grams: 200, material: "PLA", color: "Red", tempC: 210 }]);
  assert.equal(plan.pauses[0].physicalHead, 3);
  assert.equal(plan.headPlans[0].physicalHead, 3);
  const out = insertPauses("G1 X1\nG1 X2", plan.pauses);
  assert.match(out, /Load spare spool "Red spare" on Head 3 \(T1\)/);
  assert.match(out, /M117 Relay Head 3 \(T1\): load Red spare/);
  assert.match(out, /U1 SpoolRelay: Head 3 \(T1\) spool relay before layer/);
  // Identity default and bogus picker values fall back safely.
  const plain = planRelay([{ ...heads[0], physicalHead: 99 }],
    [{ id: "s", label: "x", grams: 200, material: "PLA", color: "Red", tempC: 210 }]);
  assert.equal(plain.pauses[0].physicalHead, 2);
});

test("Kuzuri: CP TOOLCHANGE prime counts toward prime tower", () => {
  // Snorca primes inside CP TOOLCHANGE segments; missing them read
  // 1.2 g vs the slicer's 2.25 g. E-only -2/+2 inside must not count.
  const g = ["M83", ";LAYER_CHANGE", "T1",
    "; CP TOOLCHANGE START", "G1 E-2", "G1 E2", "G1 X10 Y10 E20",
    ";TYPE:Custom", "G1 X20 Y10 E5",
    "; CP TOOLCHANGE END", ";TYPE:Outer wall", "G1 X30 Y10 E10"].join("\n");
  const p = parseGcode(g);
  assert.equal(p.primeTowerMm, 25);
  // WIPE_END inside a CP segment must not kill CP prime, and a
  // TYPE: non-tower inside WIPE must not kill wipe prime.
  const nested = ["M83", ";LAYER_CHANGE",
    "; WIPE_TOWER_START", "G1 X10 E10", ";TYPE:Custom", "G1 X20 E10",
    "; CP TOOLCHANGE START", "; WIPE_TOWER_END", "G1 X30 E10",
    "; CP TOOLCHANGE END", "G1 X40 E10"].join("\n");
  assert.equal(parseGcode(nested).primeTowerMm, 30);
});

test("prime: EMPTY GRID nesting does not switch WIPE off (and vice versa)", () => {
  // Shared wipe/empty-grid flag read 20 mm for 30 mm of prime.
  const wipeOuter = ["M83", ";LAYER_CHANGE",
    "; WIPE_TOWER_START", "G1 X10 E10",
    "; CP EMPTY GRID START", "G1 X20 E10",
    "; CP EMPTY GRID END", "G1 X30 E10",
    "; WIPE_TOWER_END", "G1 X40 E10"].join("\n");
  assert.equal(parseGcode(wipeOuter).primeTowerMm, 30);
  const gridOuter = ["M83", ";LAYER_CHANGE",
    "; CP EMPTY GRID START", "G1 X10 E10",
    "; WIPE_TOWER_START", "G1 X20 E10",
    "; WIPE_TOWER_END", "G1 X30 E10",
    "; CP EMPTY GRID END", "G1 X40 E10"].join("\n");
  assert.equal(parseGcode(gridOuter).primeTowerMm, 30);
});

test("prime: missing END does not leak into later layers", () => {
  for (const start of ["; CP TOOLCHANGE START", "; WIPE_TOWER_START", "; CP EMPTY GRID START"]) {
    const g = ["M83", ";LAYER_CHANGE", start, "G1 X10 E10",
      ";LAYER_CHANGE", "G1 X20 E10",
      ";LAYER_CHANGE", "G1 X30 E10"].join("\n");
    assert.equal(parseGcode(g).primeTowerMm, 10, start);
  }
});

test("prime: missing END does not leak past a duplicate-suppressed layer marker", () => {
  // E-only prime does not re-arm extrudedSinceLayerMarker, so the
  // marker after it is duplicate-suppressed for layer counting.
  // The tower reset must not be gated on that count: 12 mm of
  // E-only CP prime + a 10 mm model move read 22 mm of prime.
  for (const start of ["; CP TOOLCHANGE START", "; WIPE_TOWER_START",
                       "; CP EMPTY GRID START", ";TYPE:Prime tower"]) {
    const eOnly = ["M83", ";LAYER_CHANGE", "G1 X10 E10", ";LAYER_CHANGE",
      start, "G1 E12", ";LAYER_CHANGE", "G1 X20 E10"].join("\n");
    const p = parseGcode(eOnly);
    assert.equal(p.primeTowerMm, 12, start);
    assert.equal(p.layerCount, 2, start); // duplicate still not counted
    // Empty segment: START, suppressed marker, model move = 0, not 10.
    const empty = ["M83", ";LAYER_CHANGE", "G1 X10 E10", ";LAYER_CHANGE",
      start, ";LAYER_CHANGE", "G1 X20 E10"].join("\n");
    const q = parseGcode(empty);
    assert.equal(q.primeTowerMm, 0, start);
    assert.equal(q.layerCount, 2, start);
  }
  // BEFORE_LAYER_CHANGE is a boundary too, even when LAYER_CHANGE
  // is the counted marker and model extrusion sits between them.
  const before = ["M83", ";LAYER_CHANGE", "G1 X10 E10", ";LAYER_CHANGE",
    "; CP TOOLCHANGE START", "G1 E12", ";BEFORE_LAYER_CHANGE",
    "G1 X20 E10", ";LAYER_CHANGE", "G1 X30 E10"].join("\n");
  assert.equal(parseGcode(before).primeTowerMm, 12);
});

test("prime: underscore CP_TOOLCHANGE variant and E-only prime count", () => {
  const g = ["M83", ";LAYER_CHANGE", "T1",
    "; CP_TOOLCHANGE_START", "G1 E12",
    "; CP_TOOLCHANGE_END", "G1 X10 E5"].join("\n");
  assert.equal(parseGcode(g).primeTowerMm, 12);
  // E-only prime past retract debt counts; the deretract repaying
  // the debt does not (boundary phantom stays excluded).
  const debt = ["M83", ";LAYER_CHANGE", "G1 E-10",
    "; CP TOOLCHANGE START", "G1 E10", "G1 E7",
    "; CP TOOLCHANGE END", "G1 X10 E5"].join("\n");
  assert.equal(parseGcode(debt).primeTowerMm, 7);
});

test("footer: decimal comma, negatives, and inconsistent totals are handled", () => {
  const comma = parseGcode(["M83", ";LAYER_CHANGE", "G1 X10 E100",
    "; total filament used [g] = 2,87"].join("\n"));
  assert.equal(comma.slicerTotalGrams, 2.87); // not 2 + 87 = 89
  const perFilament = parseGcode([
    "; filament_colour = #FFFFFF;#FEC600",
    "; filament used [g] = 1,41, 0,85",
    "M83", ";LAYER_CHANGE", "G1 X10 E100"].join("\n"));
  assert.deepEqual(perFilament.tools.slice(0, 2).map((t) => t.slicerGrams), [1.41, 0.85]);
  // Negative entries are corrupt: figure dropped, never summed.
  assert.equal(parseGcode("M83\n;LAYER_CHANGE\nG1 X10 E100\n; total filament used [g] = -5").slicerTotalGrams, null);
  assert.equal(parseGcode("M83\n;LAYER_CHANGE\nG1 X10 E100\n; prime tower filament used [g] = -1").slicerPrimeTowerGrams, null);
  const negTool = parseGcode("M83\n;LAYER_CHANGE\nG1 X10 E100\n; filament used [g] = -2, 1.00");
  assert.equal(negTool.tools[0].slicerGrams, null);
  // Total below the per-filament sum is stale: dropped for fallback.
  const stale = parseGcode(["M83", ";LAYER_CHANGE", "G1 X10 E100",
    "; filament used [g] = 10.00, 5.00",
    "; total filament used [g] = 3.00"].join("\n"));
  assert.equal(stale.slicerTotalGrams, null);
  // Explicit prime 0 is kept; prime above the job total is dropped.
  assert.equal(parseGcode("M83\n;LAYER_CHANGE\nG1 X10 E100\n; prime tower filament used [g] = 0").slicerPrimeTowerGrams, 0);
  const primeTooBig = parseGcode(["M83", ";LAYER_CHANGE", "G1 X10 E100",
    "; total filament used [g] = 2.87",
    "; prime tower filament used [g] = 9.99"].join("\n"));
  assert.equal(primeTooBig.slicerPrimeTowerGrams, null);
});

test("footer: total far above the per-filament sum is distrusted", () => {
  // Stale trailer: per-filament 1.41 + 1.46 g, total = 100 g used
  // to display 100.00 g with no warning. Dropped, but kept as
  // rejected so the UI can warn and show the parsed sum instead.
  const staleHigh = parseGcode(["M83", ";LAYER_CHANGE",
    "T0", "G1 X10 E100", "T1", "G1 X20 E100",
    "; filament used [g] = 1.41, 1.46",
    "; total filament used [g] = 100"].join("\n"));
  assert.equal(staleHigh.slicerTotalGrams, null);
  assert.equal(staleHigh.slicerTotalGramsRejected, 100);
  // Tolerance is max(0.1 g, 1% of the per-filament sum): rounding
  // of the 2-decimal entries stays trusted, beyond it does not.
  const within = parseGcode(["M83", ";LAYER_CHANGE", "G1 X10 E100",
    "; filament used [g] = 1.41, 1.46",
    "; total filament used [g] = 2.96"].join("\n"));
  assert.equal(within.slicerTotalGrams, 2.96);
  assert.equal(within.slicerTotalGramsRejected, null);
  const beyond = parseGcode(["M83", ";LAYER_CHANGE", "G1 X10 E100",
    "; filament used [g] = 1.41, 1.46",
    "; total filament used [g] = 3.10"].join("\n"));
  assert.equal(beyond.slicerTotalGrams, null);
  assert.equal(beyond.slicerTotalGramsRejected, 3.10);
  // 1% arm on a large job: +4 g on 500 g trusted, +10 g not.
  const large = (total) => parseGcode(["M83", ";LAYER_CHANGE", "G1 X10 E100",
    "; filament used [g] = 300.00, 200.00",
    `; total filament used [g] = ${total}`].join("\n")).slicerTotalGrams;
  assert.equal(large("504.00"), 504);
  assert.equal(large("510.00"), null);
  // No per-filament list: no sum to contradict, total kept (the
  // UI planned-sum check is the guard there).
  const noList = parseGcode("M83\n;LAYER_CHANGE\nG1 X10 E100\n; total filament used [g] = 100");
  assert.equal(noList.slicerTotalGrams, 100);
  assert.equal(noList.slicerTotalGramsRejected, null);
});

test("footer: T4 with large extrusion but 0 g listed still counts as used", () => {
  const p = parseGcode(["M83", ";LAYER_CHANGE",
    "T0", "G1 X10 E100",
    "T4", "G1 X20 E10000",
    "; filament used [g] = 0.30, 0, 0, 0, 0"].join("\n"));
  const t4 = p.tools.find((t) => t.tool === 4);
  assert.equal(t4.used, true);
  assert.ok(t4.filamentMm > 10);
  // A truly unused 0 g filament (no extrusion) stays unused.
  assert.equal(p.tools.find((t) => t.tool === 1).used, false);
});

test("M25 in the source file is commented out on export, not passed through", async () => {
  const { filamentWarnings } = await import("../assets/core.js");
  const src = ["G1 X1", "M25", "m25 ; pause", "N10 M25 *45",
    "M250 S1", "M117 M25 mentioned", "; M25 in a comment", "G1 X2"].join("\n");
  const out = insertPauses(src, [{ tool: 1, spareLabel: "spare", layer: 1, line: 0 }], { command: "M25" });
  assert.ok(!/^\s*(?:N\d+\s*)?M25(?![\d.])/im.test(out), out);
  assert.match(out, /SpoolRelay removed source M25/);
  assert.match(out, /^M250 S1$/m);          // different command, untouched
  assert.match(out, /^M117 M25 mentioned$/m); // display text, untouched
  assert.match(out, /^PAUSE$/m);              // requested M25 falls back
  const p = parseGcode("M83\n;LAYER_CHANGE\nG1 X10 E10\nM25\nM25");
  assert.equal(p.sourceM25Count, 2);
  assert.ok(filamentWarnings(p).some((w) => /does not add new M25/.test(w)));
});

test("Kuzuri prime: rib walls after CP EMPTY GRID END count until WIPE_TOWER_END", () => {
  // Snorca prints prime-tower rib walls after CP EMPTY GRID END, up
  // to WIPE_TOWER_END. A single tower flag ended the tower at the
  // EMPTY GRID END and read 1.2 g where the slicer says 2.25 g.
  // Fixture scaled to those grams: 1.20 g before the END, 1.04 g of
  // rib walls after it, 2.24 g total prime.
  const mmFor = (g) => g / mmToGrams(1);
  const g = ["M83", ";LAYER_CHANGE", "T0",
    "; WIPE_TOWER_START",
    "; CP EMPTY GRID START",
    `G1 X10 Y10 E${mmFor(1.20).toFixed(3)} F1800`,
    "; CP EMPTY GRID END",
    `G1 X20 Y10 E${mmFor(1.04).toFixed(3)} F1800 ; rib wall`,
    "; WIPE_TOWER_END",
    ";TYPE:Outer wall", "G1 X30 Y10 E10 F1800"].join("\n");
  const p = parseGcode(g);
  assert.ok(Math.abs(mmToGrams(p.primeTowerMm) - 2.24) < 0.01,
    `prime ${mmToGrams(p.primeTowerMm)} g, expected ~2.24 g (not 1.20 g)`);
});

test("head picker: T4+ unassigned is not planned; assigned T4 names its head", () => {
  const curve = Array.from({ length: 101 }, (_, l) => ({
    layer: l + 1, line: l * 10, timeSec: l * 60, grams: l,
  }));
  const spare = [{ id: "s", label: "Red spare", grams: 200, material: "PLA", color: "Red", tempC: 210 }];
  const base = { tool: 4, needGrams: 100, remainingGrams: 10, material: "PLA", color: "Red", tempC: 210, curve };
  // No picker value at all: T4+ has no default head.
  const noPick = planRelay([base], spare);
  assert.equal(noPick.headPlans[0].physicalHead, null);
  assert.equal(noPick.totalPauses, 0);
  assert.equal(noPick.feasible, false);
  assert.ok(noPick.warnings.some((w) => /T4 has no physical head picked/.test(w)));
  // Explicit unassigned behaves the same.
  const unassigned = planRelay([{ ...base, physicalHead: null }], spare);
  assert.equal(unassigned.totalPauses, 0);
  assert.equal(unassigned.feasible, false);
  // Picked: planned, and the exported pause names Head 2 (T4).
  const assigned = planRelay([{ ...base, physicalHead: 2 }], spare);
  assert.equal(assigned.feasible, true);
  assert.equal(assigned.pauses[0].physicalHead, 2);
  const out = insertPauses(Array(200).fill("G1 X1").join("\n"), assigned.pauses, { command: "M600" });
  assert.match(out, /Load spare spool "Red spare" on Head 2 \(T4\)/);
  assert.match(out, /M117 Relay Head 2 \(T4\): load Red spare/);
  assert.match(out, /^M600$/m); // M600 (=PAUSE) is the safe option, not M25
  assert.doesNotMatch(out, /^M25$/m);
});

test("Kuzuri prime: wipe retracts are ignored, TYPE flag ends at WIPE_TOWER_END", () => {
  // Snorca counts only positive E on XY tower moves. Signed
  // counting subtracted the wipe retract on the way out of almost
  // every tower block (2.20 g shown vs Snorca 2.25 g), and the
  // TYPE:Prime tower flag stayed on after WIPE_TOWER_END.
  const g = ["M83", ";LAYER_CHANGE", "T0",
    ";TYPE:Prime tower", "; WIPE_TOWER_START",
    "G1 X10 Y10 E10 F1800",
    "G1 X12 Y10 E-0.4 F1800 ; wipe retract inside the tower",
    "; WIPE_TOWER_END",
    ";WIPE_START", "G1 X32.97 Y251.542 E-.4", ";WIPE_END",
    "G1 X40 Y10 E5 F1800 ; model move after the tower",
  ].join("\n");
  assert.equal(parseGcode(g).primeTowerMm, 10);
});

test("parse: exact first/last layer per filament and existing pauses", () => {
  const lines = ["M83"];
  for (let l = 1; l <= 3; l++) {
    lines.push(";LAYER_CHANGE", "T0", `G1 X${l}0 Y10 E10 F1800`);
    if (l === 3) lines.push("T4", "G1 X40 Y10 E10 F1800", "M600");
  }
  const p = parseGcode(lines.join("\n"));
  const t0 = p.tools.find((t) => t.tool === 0);
  const t4 = p.tools.find((t) => t.tool === 4);
  assert.deepEqual([t0.firstLayer, t0.lastLayer], [1, 3]);
  assert.deepEqual([t4.firstLayer, t4.lastLayer], [3, 3]);
  assert.equal(p.existingPauses.length, 1);
  assert.equal(p.existingPauses[0].command, "M600");
});

test("suggestHeadAssignments: sequential fifth filament shares a head", () => {
  // Kuzuri's file shape: white T0 layers 1-16, red T4 layers
  // 25-32, three more filaments throughout. T4 shares Head 1.
  const filaments = [
    { tool: 0, firstLayer: 1, lastLayer: 16 },
    { tool: 1, firstLayer: 1, lastLayer: 32 },
    { tool: 2, firstLayer: 1, lastLayer: 32 },
    { tool: 3, firstLayer: 1, lastLayer: 32 },
    { tool: 4, firstLayer: 25, lastLayer: 32 },
  ];
  assert.deepEqual(suggestHeadAssignments(filaments),
    { 0: 1, 1: 2, 2: 3, 3: 4, 4: 1 });
  // Overlapping fifth filament: no head can take it.
  const overlap = filaments.map((f) => f.tool === 4
    ? { ...f, firstLayer: 10 } : f);
  assert.equal(suggestHeadAssignments(overlap)[4], null);
});

test("shared-head swap: pause in window, purge/unload reserved, export prompts", () => {
  const curveFor = (first, last, total) => Array.from({ length: 34 }, (_, i) => ({
    layer: i + 1, line: i * 10, timeSec: i * 60,
    grams: i + 1 <= first ? 0 : i + 1 > last ? total
      : total * (i + 1 - first) / (last - first + 1),
  }));
  const heads = [
    { tool: 0, physicalHead: 1, needGrams: 10, remainingGrams: 50, material: "PLA",
      color: "#FFFFFF", tempC: 210, firstLayer: 1, lastLayer: 16,
      firstExtrusionLine: 5, lastExtrusionLine: 155, curve: curveFor(1, 16, 10) },
    { tool: 4, physicalHead: 1, needGrams: 5, remainingGrams: 50, material: "PLA",
      color: "#FF0000", tempC: 210, firstLayer: 25, lastLayer: 32,
      firstExtrusionLine: 245, lastExtrusionLine: 315, curve: curveFor(25, 32, 5) },
  ];
  const plan = planRelay(heads, []);
  assert.equal(plan.feasible, true);
  assert.equal(plan.sharedSwaps, 1);
  assert.equal(plan.totalPauses, 1);
  const swap = plan.pauses[0];
  assert.equal(swap.kind, "shared-swap");
  assert.equal(swap.layer, 25);
  assert.deepEqual([swap.windowFirst, swap.windowLast], [17, 25]);
  assert.ok(Math.abs(swap.purgeGrams - mmToGrams(130)) < 1e-9);
  assert.ok(Math.abs(swap.unloadGrams - mmToGrams(30)) < 1e-9);
  assert.ok(plan.warnings.some((w) => /put it on its head by hand/.test(w)));
  const out = insertPauses(Array(400).fill("G1 X1").join("\n"), plan.pauses, { command: "M600" });
  assert.match(out, /shared-head swap on Head 1 \(T4\) before layer 25/);
  assert.match(out, /Unload T0 spool from Head 1 \(T4\), load "#FF0000" \(T4\)/);
  assert.match(out, /^M600$/m);
  // Existing pause in the window is reused: prompt only, no
  // second pause command written.
  const reused = planRelay(heads, [], { existingPauses: [{ layer: 20, line: 200, command: "M600" }] });
  assert.equal(reused.pauses[0].existingPause, true);
  assert.equal(reused.pauses[0].line, 200);
  const out2 = insertPauses(Array(400).fill("G1 X1").join("\n"), reused.pauses, { command: "M600" });
  assert.doesNotMatch(out2, /^M600$/m);
  assert.match(out2, /existing pause in this window is reused/);
  // Overlapping spans on one head: conflict, never feasible.
  const clash = planRelay([heads[0], { ...heads[1], firstLayer: 10 }], []);
  assert.equal(clash.feasible, false);
  assert.equal(clash.sharedConflicts.length, 1);
  assert.ok(clash.warnings.some((w) => /cannot share one head/.test(w)));
});

test("first-use pre-extrude lands at first tool change, not layer 1", () => {
  // Red prints layers 25-32 and its spool is empty: the relay
  // pause belongs before layer 25, not "before layer 1, ~0 min
  // in" (Kuzuri, 20 Dec).
  const curve = Array.from({ length: 34 }, (_, i) => ({
    layer: i + 1, line: i * 10, timeSec: i * 60,
    grams: i + 1 <= 25 ? 0 : Math.min(5, (i + 1 - 25) * 0.8),
  }));
  const plan = planRelay(
    [{ tool: 4, physicalHead: 1, needGrams: 5, remainingGrams: 0, material: "PLA",
       color: "Red", tempC: 210, firstLayer: 25, lastLayer: 32, curve }],
    [{ id: "r", label: "Red spare", grams: 50, material: "PLA", color: "Red", tempC: 210 }]);
  assert.equal(plan.pauses[0].layer, 25);
  assert.equal(plan.feasible, true);
});

test("checker: relay at shared-swap stop is not double-charged purge/unload", () => {
  // Incoming spool empty, spare loaded instead at the swap stop:
  // one physical load purge (already in the incoming need), no
  // unload of a spool that was never loaded.
  const curveFor = (first, last, total) => Array.from({ length: 34 }, (_, i) => ({
    layer: i + 1, line: i * 10, timeSec: i * 60,
    grams: i + 1 <= first ? 0 : i + 1 > last ? total
      : total * (i + 1 - first) / (last - first + 1),
  }));
  const heads = [
    { tool: 0, physicalHead: 1, needGrams: 10, remainingGrams: 50, material: "PLA",
      color: "White", tempC: 210, firstLayer: 1, lastLayer: 16,
      firstExtrusionLine: 5, lastExtrusionLine: 155, curve: curveFor(1, 16, 10) },
    { tool: 4, physicalHead: 1, needGrams: 5, remainingGrams: 0, material: "PLA",
      color: "Red", tempC: 210, firstLayer: 25, lastLayer: 32,
      firstExtrusionLine: 245, lastExtrusionLine: 315, curve: curveFor(25, 32, 5) },
  ];
  const spareGrams = 5 + mmToGrams(20) + mmToGrams(130) + 0.01;
  const plan = planRelay(heads, [
    { id: "r", label: "Red spare", grams: spareGrams, material: "PLA", color: "Red", tempC: 210 },
  ]);
  assert.equal(plan.feasible, true, `uncovered ${plan.uncoveredGrams}`);
  assert.equal(plan.totalPauses, 1);
  assert.equal(plan.pauses[0].sharedSwapOutgoingTool, 0);
});

test("checker: print-by-object gets no swap plan; PAUSE_FOO is not a pause", () => {
  const p = parseGcode([
    "; print_sequence = by object", "M83", ";LAYER_CHANGE",
    "T0", "G1 X10 Y10 E10 F1800", "PAUSE_FOO", "PAUSE",
  ].join("\n"));
  assert.equal(p.printByObject, true);
  assert.equal(p.existingPauses.length, 1);
  assert.ok(filamentWarnings(p).some((w) => /print-by-object/.test(w)));
  const curve = Array.from({ length: 10 }, (_, i) => ({
    layer: i + 1, line: i * 10, timeSec: i * 60, grams: i,
  }));
  const heads = [
    { tool: 0, physicalHead: 1, needGrams: 5, remainingGrams: 50, material: "PLA",
      color: "White", tempC: 210, firstLayer: 1, lastLayer: 3, curve },
    { tool: 4, physicalHead: 1, needGrams: 5, remainingGrams: 50, material: "PLA",
      color: "Red", tempC: 210, firstLayer: 5, lastLayer: 8, curve },
  ];
  const plan = planRelay(heads, [], { printByObject: true });
  assert.equal(plan.feasible, false);
  assert.equal(plan.sharedSwaps, 0);
  assert.ok(plan.warnings.some((w) => /print-by-object/.test(w)));
});

test("double-PAUSE: two heads out at the same layer export one pause command", () => {
  // Kuzuri PM 23 Dec: both prompts belong at the one stop, but a
  // second PAUSE right after the first makes the user resume
  // straight into another pause.
  const curve = Array.from({ length: 11 }, (_, i) => ({
    layer: i + 1, line: i * 10, timeSec: i * 60, grams: i * 10,
  }));
  const heads = [0, 1].map((t) => ({
    tool: t, physicalHead: t + 1, needGrams: 100, remainingGrams: 15,
    material: "PLA", color: "#111111", tempC: 210,
    firstLayer: 1, lastLayer: 11, curve,
  }));
  const spares = [0, 1].map((i) => ({
    id: "s" + i, label: "spare" + i, grams: 200,
    material: "PLA", color: "#111111", tempC: 210,
  }));
  const plan = planRelay(heads, spares);
  assert.equal(plan.totalPauses, 2);
  assert.equal(plan.pauses[0].line, plan.pauses[1].line);
  const out = insertPauses(Array(200).fill("G1 X1").join("\n"), plan.pauses);
  assert.equal(out.split("\n").filter((l) => l === "PAUSE").length, 1);
  assert.match(out, /same stop as the pause above/);
  assert.match(out, /spare0/);
  assert.match(out, /spare1/);
});

test("double-PAUSE: relay reuses a slicer pause already at the swap layer", () => {
  // Snorca writes M600 just after the layer marker where Kuzuri
  // adds a pause; the relay used to insert its own PAUSE one
  // line earlier, so resume ran straight into the M600.
  const g = ["M83", ";LAYER_CHANGE", "T0", "G1 X10 Y10 E300 F1800",
    ";LAYER_CHANGE", "M600", "G1 X20 Y10 E300 F1800",
    ";LAYER_CHANGE", "G1 X30 Y10 E300 F1800"].join("\n");
  const p = parseGcode(g);
  assert.equal(p.existingPauses.length, 1);
  const plan = planRelay(
    [{ tool: 0, physicalHead: 1, needGrams: 30, remainingGrams: 1,
       material: "PLA", color: "#111111", tempC: 210,
       firstLayer: 1, lastLayer: 3, curve: consumptionCurve(p, 0) }],
    [{ id: "s", label: "spare", grams: 100, material: "PLA", color: "#111111", tempC: 210 }],
    { existingPauses: p.existingPauses });
  assert.equal(plan.pauses.length, 1);
  assert.equal(plan.pauses[0].existingPause, true);
  assert.equal(plan.pauses[0].line, p.existingPauses[0].line);
  const out = insertPauses(g, plan.pauses);
  assert.equal(out.split("\n").filter((l) => /^(PAUSE|M600)$/.test(l)).length, 1);
  assert.match(out, /existing pause in this window is reused/);
  // Defence in depth: even unflagged, inserting at a line that
  // already is a pause adds no second command.
  const direct = insertPauses("G1 X1\nPAUSE\nG1 X2",
    [{ tool: 0, spareLabel: "x", layer: 2, line: 1 }]);
  assert.equal(direct.split("\n").filter((l) => l === "PAUSE").length, 1);
});

test("double-PAUSE: mid-layer M600 far from the boundary is NOT reused by a relay", () => {
  // Reviewer 23 Dec: forward reuse had no distance bound, so an
  // M600 deep inside the runout layer was adopted as the relay
  // stop and the spool ran dry ~44 g before the printer paused.
  // Layer 2 spans lines 10–999 and 10→100 g; the loaded spool
  // (15 g) empties early in it, the M600 sits at line 500.
  const curve = [
    { layer: 1, line: 0, timeSec: 0, grams: 0 },
    { layer: 2, line: 10, timeSec: 60, grams: 10 },
    { layer: 3, line: 1000, timeSec: 3600, grams: 100 },
    { layer: 4, line: 1010, timeSec: 3660, grams: 110 },
  ];
  const head = { tool: 0, physicalHead: 1, needGrams: 100, remainingGrams: 15,
    material: "PLA", color: "#111111", tempC: 210,
    firstLayer: 1, lastLayer: 4, curve };
  const spare = { id: "s", label: "spare", grams: 200,
    material: "PLA", color: "#111111", tempC: 210 };

  const far = planRelay([head], [spare],
    { existingPauses: [{ layer: 2, line: 500, command: "M600" }] });
  assert.equal(far.pauses.length, 1);
  assert.ok(!far.pauses[0].existingPause, "far mid-layer M600 must not be reused");
  assert.equal(far.pauses[0].line, 10, "relay PAUSE stays at the layer boundary");
  assert.equal(far.pauses[0].layer, 2);
  const farLines = Array(1010).fill("G1 X1");
  farLines[10] = ";LAYER_CHANGE";
  farLines[500] = "M600";
  const farOut = insertPauses(farLines.join("\n"), far.pauses).split("\n");
  // Two stops, far apart — not a double-pause: the relay's own
  // PAUSE at the boundary, then the file's own M600 much later.
  assert.equal(farOut.filter((l) => l === "PAUSE").length, 1);
  assert.equal(farOut.filter((l) => l === "M600").length, 1);
  assert.ok(farOut.indexOf("PAUSE") < farOut.indexOf(";LAYER_CHANGE"));
  assert.ok(farOut.indexOf("M600") - farOut.indexOf("PAUSE") > 400);

  // One line after the marker is still the same boundary stop:
  // reused, prompt only, exactly one pause command exported.
  const near = planRelay([head], [spare],
    { existingPauses: [{ layer: 2, line: 11, command: "M600" }] });
  assert.equal(near.pauses.length, 1);
  assert.equal(near.pauses[0].existingPause, true);
  assert.equal(near.pauses[0].line, 11);
  assert.equal(near.pauses[0].layer, 2);
  assert.equal(near.pauses[0].timeSec, 60);
  const nearLines = Array(1010).fill("G1 X1");
  nearLines[10] = ";LAYER_CHANGE";
  nearLines[11] = "M600";
  const nearOut = insertPauses(nearLines.join("\n"), near.pauses);
  assert.equal(nearOut.split("\n").filter((l) => /^(PAUSE|M600)$/.test(l)).length, 1);
  assert.match(nearOut, /existing pause in this window is reused/);
});

test("double-PAUSE: backward reuse reports the pause's layer/time; PAUSE spellings recognised", () => {
  const curve = [
    { layer: 1, line: 0, timeSec: 0, grams: 0 },
    { layer: 2, line: 10, timeSec: 60, grams: 10 },
    { layer: 3, line: 1000, timeSec: 3600, grams: 100 },
    { layer: 4, line: 1010, timeSec: 3660, grams: 110 },
  ];
  const head = { tool: 0, physicalHead: 1, needGrams: 100, remainingGrams: 15,
    material: "PLA", color: "#111111", tempC: 210,
    firstLayer: 1, lastLayer: 4, curve };
  const spare = { id: "s", label: "spare", grams: 200,
    material: "PLA", color: "#111111", tempC: 210 };
  // Pause two lines before the layer-2 marker: reused, and
  // reported where it actually is (layer 1, curve time 0),
  // like a shared-head swap — not at the boundary it precedes.
  const back = planRelay([head], [spare],
    { existingPauses: [{ layer: 1, line: 8, command: "PAUSE" }] });
  assert.equal(back.pauses[0].existingPause, true);
  assert.equal(back.pauses[0].line, 8);
  assert.equal(back.pauses[0].layer, 1);
  assert.equal(back.pauses[0].timeSec, 0);

  // Inserting at a line that already pauses adds no second
  // command, whatever the spelling; PAUSE_FOO is not a pause.
  for (const spelling of ["PAUSE; swap now", "N42 PAUSE*17"]) {
    const out = insertPauses(`G1 X1\n${spelling}\nG1 X2`,
      [{ tool: 0, spareLabel: "x", layer: 2, line: 1 }]);
    assert.equal(out.split("\n").filter((l) => l === "PAUSE").length, 0, spelling);
    assert.ok(out.split("\n").includes(spelling), spelling);
  }
  const foo = insertPauses("G1 X1\nPAUSE_FOO\nG1 X2",
    [{ tool: 0, spareLabel: "x", layer: 2, line: 1 }]);
  assert.equal(foo.split("\n").filter((l) => l === "PAUSE").length, 1);
});
