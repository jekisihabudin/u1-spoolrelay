import test from "node:test";
import assert from "node:assert/strict";

// Minimal DOM stub: app.js wires the UI at import time. Elements are
// plain objects recording innerHTML/className/handlers, which is all
// the verdict logic touches.
const els = {};
const el = (id) => (els[id] ??= {
  id, innerHTML: "", className: "", checked: false, handlers: {},
  value: id === "opt-price" ? "0" : id === "opt-command" ? "PAUSE" : "",
  addEventListener(ev, fn) { this.handlers[ev] = fn; },
});
globalThis.document = {
  getElementById: el,
  querySelectorAll: () => [],
  createElement: () => ({}),
};
globalThis.addEventListener = () => {};
await import("../assets/app.js");

async function load(name, text) {
  await el("file-input").handlers.change({
    target: { files: [{ name, text: async () => text }] },
  });
  return el("verdict");
}

test("verdict never claims success when the file also extrudes on T4+", async () => {
  // T0 needs a covered ~0.3 g; T4 extrudes ~300 g the planner ignores.
  const v = await load("t4.gcode", [
    "M83", "M104 S210 T0", "M104 S210 T4", ";LAYER_CHANGE",
    "T0", "G1 X10 Y10 E100 F1800",
    "T4", "G1 X20 Y10 E50000 F1800",
    ";LAYER_CHANGE", "T4", "G1 X30 Y10 E50000 F1800",
  ].join("\n"));
  assert.equal(v.className, "bad");
  assert.match(v.innerHTML, /T4/);
  assert.match(v.innerHTML, /NOT covered/);
  assert.doesNotMatch(v.innerHTML, /✅|No relays needed|Every loaded spool covers/);
});

test("file extruding only on T4+ is not reported as 'no extrusion'", async () => {
  const v = await load("only-t4.gcode", [
    "M83", ";LAYER_CHANGE", "T4", "G1 X20 Y10 E50000 F1800",
  ].join("\n"));
  assert.equal(v.className, "bad");
  assert.match(v.innerHTML, /only on T4/);
  assert.doesNotMatch(v.innerHTML, /No extrusion found/);
});

test("T0-T3 indicators use filament hex colours from the file (Kuzuri)", async () => {
  await load("kuzuri.gcode", [
    "; filament_colour = #FFFFFF;#FEC600;#000000;#00C1AE",
    "; filament_type = PLA;PLA;PLA;PLA",
    "M83", ";LAYER_CHANGE",
    "T0", "G1 X10 Y10 E100 F1800",
    "T1", "G1 X20 Y10 E100 F1800",
    "T2", "G1 X30 Y10 E100 F1800",
    ";LAYER_CHANGE", "T0", "G1 X10 Y20 E100 F1800",
  ].join("\n"));
  const cards = el("head-cards").innerHTML;
  const legend = el("legend").innerHTML;
  const chart = el("chart").innerHTML;
  const heads = el("heads").innerHTML;
  for (const hex of ["#FFFFFF", "#FEC600", "#000000"]) {
    assert.match(cards, new RegExp(hex));
    assert.match(legend, new RegExp(hex));
    assert.match(chart, new RegExp(`stroke="${hex}"`));
    assert.match(heads, new RegExp(`background:${hex}`));
  }
  // Fixed blue/orange/teal defaults must not paint these heads.
  assert.doesNotMatch(cards, /#38bdf8|#fb923c|#2dd4bf/);
  // White tag gets dark text, black tag gets white text.
  assert.match(heads, /background:#FFFFFF;color:#0b1220/);
  assert.match(heads, /background:#000000;color:#ffffff/);
});

test("black filament stays visible: dashed halo, teal card, legend backgrounds", async () => {
  // T2 black needs far more than loaded -> dashed remaining line + pause.
  await load("kuzuri2.gcode", [
    "; filament_colour = #FFFFFF;#FEC600;#000000;#00C1AE",
    "; filament_type = PLA;PLA;PLA;PLA",
    "; filament used [g] = 1.41, 0.85, 500, 0",
    "M83", ";LAYER_CHANGE",
    "T0", "G1 X10 Y10 E100 F1800",
    "T2", "G1 X30 Y10 E100 F1800",
    ";LAYER_CHANGE", "T2", "G1 X30 Y20 E100 F1800",
  ].join("\n"));
  assert.match(el("chart").innerHTML, /stroke="#e8eefc"[^>]*stroke-dasharray/);
  assert.match(el("chart").innerHTML, /stroke="#000000" stroke-dasharray/);
  assert.match(el("head-cards").innerHTML, /background:#00C1AE/);
  assert.match(el("legend").innerHTML, /background:#000000/);
  assert.doesNotMatch(el("legend").innerHTML, /#38bdf8|#fb923c|#2dd4bf/);
});
