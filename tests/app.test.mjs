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
