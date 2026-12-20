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
// Head-picker inputs, downloads, alerts and clipboard are recorded
// so export-blocking behaviour can be tested through the real UI
// handlers, not by poking app state.
let headEls = [];
const tagEls = {};
const downloads = [];
const alerts = [];
const clipboardWrites = [];
globalThis.alert = (msg) => alerts.push(String(msg));
Object.defineProperty(globalThis, "navigator", {
  value: { clipboard: { writeText: async (t) => clipboardWrites.push(t) } },
  configurable: true,
});
URL.createObjectURL = (blob) => { downloads.blob = blob; return "blob:stub"; };
URL.revokeObjectURL = () => {};
globalThis.document = {
  getElementById: el,
  querySelectorAll: (sel) => {
    if (sel !== "[data-head]") return [];
    const html = el("heads").innerHTML;
    headEls = [...html.matchAll(/data-head="(\d+)" data-field="(\w+)"(?: value="([^"]*)")?/g)]
      .map((m) => {
        const ahead = html.slice(m.index, m.index + 600);
        const selected = ahead.match(/<option value="([^"]*)" selected>/) ||
          ahead.match(/<option selected>([^<]*)<\/option>/);
        return {
          dataset: { head: m[1], field: m[2] },
          value: m[3] ?? selected?.[1] ?? "",
          handlers: {},
          addEventListener(ev, fn) { this.handlers[ev] = fn; },
        };
      });
    return headEls;
  },
  querySelector: (sel) => {
    const m = sel.match(/data-tag="(\d+)"/);
    return m ? (tagEls[m[1]] ??= { style: {}, textContent: "" }) : null;
  },
  createElement: () => ({ click() { downloads.push(this); } }),
};
globalThis.addEventListener = () => {};

function setRemaining(tool, grams) {
  const input = headEls.find((e) => e.dataset.head === String(tool) && e.dataset.field === "remainingGrams");
  assert.ok(input, `remaining-grams input for T${tool}`);
  input.value = String(grams);
  input.handlers.input();
}
function setPhysicalHead(tool, head) {
  const input = headEls.find((e) => e.dataset.head === String(tool) && e.dataset.field === "physicalHead");
  assert.ok(input, `physical-head picker for T${tool}`);
  input.value = String(head);
  input.handlers.input();
}
await import("../assets/app.js");

async function load(name, text) {
  await el("file-input").handlers.change({
    target: { files: [{ name, text: async () => text }] },
  });
  return el("verdict");
}

test("verdict never claims success while a filament is unassigned", async () => {
  // Five filaments all print layer 1: no head can take T4, so it
  // stays unassigned (firmware maps T4-T31 at print start) and
  // must never read as covered.
  const v = await load("t4.gcode", [
    "M83", ";LAYER_CHANGE",
    "T0", "G1 X10 Y10 E100 F1800",
    "T1", "G1 X20 Y10 E100 F1800",
    "T2", "G1 X30 Y10 E100 F1800",
    "T3", "G1 X40 Y10 E100 F1800",
    "T4", "G1 X50 Y10 E50000 F1800",
  ].join("\n"));
  assert.equal(v.className, "bad");
  assert.match(v.innerHTML, /T4 has no physical head picked/);
  assert.match(v.innerHTML, /NOT covered/);
  assert.doesNotMatch(v.innerHTML, /✅|No relays needed|Every loaded spool covers/);
  assert.match(el("heads").innerHTML, /data-head="4" data-field="physicalHead"><option value="" selected>Unassigned<\/option>/);
  assert.match(el("head-cards").innerHTML, /No head picked — not planned, not covered/);
  assert.doesNotMatch(el("head-cards").innerHTML.split("T4")[1] || "", /Covers it/);
  assert.match(el("warnings").innerHTML, /T4 unassigned/);
  downloads.length = 0; alerts.length = 0;
  el("btn-export-gcode").handlers.click();
  assert.equal(downloads.length, 0);
  assert.match(alerts[0], /T4 has no physical head picked/);
});

test("file extruding only on T4+ is not reported as 'no extrusion'", async () => {
  const v = await load("only-t4.gcode", [
    "M83", ";LAYER_CHANGE", "T4", "G1 X20 Y10 E50000 F1800",
  ].join("\n"));
  assert.doesNotMatch(v.innerHTML, /No extrusion found/);
  // A head is suggested from the layer span; with 0 g entered the
  // verdict is an honest cannot-finish, not unassigned.
  assert.match(el("head-cards").innerHTML, /Head 1 \(T4\)/);
  assert.doesNotMatch(v.innerHTML, /no physical head picked/);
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
  // T3 is listed at 0 g: hidden everywhere, named as skipped.
  assert.doesNotMatch(el("head-cards").innerHTML, /#00C1AE/);
  assert.match(el("heads").innerHTML, /Skipped unused filaments: T3/);
  assert.match(el("legend").innerHTML, /background:#000000/);
  assert.doesNotMatch(el("legend").innerHTML, /#38bdf8|#fb923c|#2dd4bf/);
});

test("empty purge field keeps the estimate; explicit 0 disables it", async () => {
  // T1 needs ~60 g, 38 g loaded, orange spare covers the deficit, so a
  // relay pause exists and the purge warning must show. The stub's
  // opt-purge value is "" (field cleared mid-retype): that must fall
  // back to the firmware v2.2.0 lengths, not silently become 0.
  el("opt-purge").value = "";
  await load("purge.gcode", [
    "M83", ";LAYER_CHANGE", "T1", "G1 X10 Y10 E10000 F1800",
    ";LAYER_CHANGE", "T1", "G1 X10 Y20 E10000 F1800",
  ].join("\n"));
  assert.match(el("warnings").innerHTML, /firmware v2\.2\.0 source, not yet weighed/);
  assert.match(el("warnings").innerHTML, /20 mm first-use pre-extrude/);
  assert.match(el("warnings").innerHTML, /30 mm unload off the old spool/);
  assert.match(el("warnings").innerHTML, /~130 mm purge/);
  assert.match(el("pause-table").innerHTML, /Est\. purge \(new spool\)/);
  // Explicit 0 is the documented opt-out: warning and charge vanish.
  el("opt-purge").value = "0";
  el("opt-purge").handlers.input();
  assert.doesNotMatch(el("warnings").innerHTML, /firmware v2\.2\.0/);
  el("opt-purge").value = "";
});

test("Kuzuri: filament total includes T4+ and head picker renders", async () => {
  await load("kuzuri-total.gcode", [
    "; filament used [g] = 1.41, 0.85, 0.20, 0.00, 0.41",
    "; total filament used [g] = 2.87",
    "; prime tower filament used [g] = 2.25",
    "M83", ";LAYER_CHANGE",
    "T0", "G1 X10 Y10 E100 F1800",
    "T4", "G1 X20 Y10 E100 F1800",
  ].join("\n"));
  const stats = el("job-stats").innerHTML;
  assert.match(stats, /2\.87 g \(incl\. T4\+; T0–T3 2\.46 g\)/);
  assert.match(stats, /2\.25 g/);
  assert.match(el("heads").innerHTML, /Physical head/);
  assert.match(el("heads").innerHTML, /<option value="3" selected>Head 3<\/option>/);
  assert.match(el("head-cards").innerHTML, /Head 1 \(T0\)/);
  // T3 (0.00 g) is hidden and named as skipped; T4 gets a
  // suggested head instead of starting unassigned.
  assert.match(el("heads").innerHTML, /Skipped unused filaments: T3/);
  assert.doesNotMatch(el("heads").innerHTML, /data-head="3"/);
  assert.doesNotMatch(el("verdict").innerHTML, /no physical head picked/);
});
test("overlapping filaments on one head block exports; reset on new file", async () => {
  // T0 and T1 both print layer 1, so picking both onto Head 1
  // overlaps: no swap can separate them, however small T1 is.
  const gcode = [
    "; filament used [g] = 3.00, 0.03, 0, 0",
    "M83", ";LAYER_CHANGE",
    "T0", "G1 X10 Y10 E1000 F1800",
    "T1", "G1 X20 Y10 E10 F1800",
  ].join("\n");
  await load("dup.gcode", gcode);
  assert.match(el("heads").innerHTML, />Head 2 \(T1\)</);
  setPhysicalHead(1, 1);
  assert.equal(tagEls[1].textContent, "Head 1 (T1)");
  assert.match(el("verdict").innerHTML, /overlap in layers \(Head 1 \(T0 \+ T1\)\)/);
  downloads.length = 0; alerts.length = 0; clipboardWrites.length = 0;
  el("btn-export-gcode").handlers.click();
  el("btn-export-sheet").handlers.click();
  await el("btn-copy").handlers.click({ target: { textContent: "" } });
  assert.equal(downloads.length, 0, "no G-code or job sheet download");
  assert.equal(clipboardWrites.length, 0, "nothing copied");
  assert.equal(alerts.length, 3);
  for (const a of alerts) assert.match(a, /overlap in layers \(Head 1 \(T0 \+ T1\)\)/);
  setPhysicalHead(1, 2);
  el("btn-export-sheet").handlers.click();
  await el("btn-copy").handlers.click({ target: { textContent: "" } });
  assert.equal(downloads.length, 1);
  assert.equal(clipboardWrites.length, 1);
  assert.match(clipboardWrites[0], /Head 2 \(T1\)/);
  setPhysicalHead(1, 1);
  assert.match(el("verdict").innerHTML, /overlap in layers/);
  await load("dup2.gcode", gcode);
  assert.doesNotMatch(el("verdict").innerHTML, /overlap in layers/);
  assert.match(el("heads").innerHTML, />Head 2 \(T1\)</);
  downloads.length = 0;
  el("btn-export-gcode").handlers.click();
  assert.equal(downloads.length, 1);
});
test("total falls back to planned+T4+ without footer; prime 0 honoured", async () => {
  const base = [
    "; filament used [g] = 1.41, 0.85, 0.20, 0.00, 0.41",
    "M83", ";LAYER_CHANGE",
    "T0", "G1 X10 Y10 E100 F1800",
    "T4", "G1 X20 Y10 E100 F1800",
  ];
  await load("no-footer-total.gcode", base.join("\n"));
  assert.match(el("job-stats").innerHTML, /2\.87 g \(incl\. T4\+; T0–T3 2\.46 g\)/);
  assert.match(el("job-stats").innerHTML, /Prime tower \(parsed est\.\)/);
  // Explicit footer prime 0 wins over a parsed prime segment.
  await load("prime-zero.gcode", [
    ...base.slice(0, 3),
    "; CP TOOLCHANGE START", "G1 X15 Y10 E1000 F1800", "; CP TOOLCHANGE END",
    ...base.slice(3),
    "; prime tower filament used [g] = 0",
  ].join("\n"));
  assert.match(el("job-stats").innerHTML, /Prime tower \(slicer footer\)/);
  assert.match(el("job-stats").innerHTML, /<b>0\.00 g<\/b>Prime tower/);
  // Decimal-comma footer total reads 2.87 g, not 89 g.
  await load("decimal-comma.gcode", [...base, "; total filament used [g] = 2,87"].join("\n"));
  assert.match(el("job-stats").innerHTML, /2\.87 g \(incl\. T4\+/);
  assert.doesNotMatch(el("job-stats").innerHTML, /89\.00 g/);
  // Footer total far below the planned sum is ignored with a warning.
  await load("stale-total.gcode", [
    "M83", ";LAYER_CHANGE", "T0", "G1 X10 Y10 E10000 F1800",
    "; total filament used [g] = 2.87",
  ].join("\n"));
  assert.doesNotMatch(el("job-stats").innerHTML, /<b>2\.87 g<\/b>Filament total/);
  assert.match(el("warnings").innerHTML, /footer total \(2\.87 g\) is below the planned/);
});

test("stale footer total far above the per-filament sum falls back with a warning", async () => {
  // Per-filament 1.41 + 1.46 g, total = 100 g: used to display
  // 100.00 g with no warning. Now the parsed sum (2.87 g) shows.
  await load("stale-high-total.gcode", [
    "M83", ";LAYER_CHANGE",
    "T0", "G1 X10 Y10 E100 F1800",
    "T1", "G1 X20 Y10 E100 F1800",
    "; filament used [g] = 1.41, 1.46",
    "; total filament used [g] = 100",
  ].join("\n"));
  assert.match(el("job-stats").innerHTML, /<b>2\.87 g<\/b>Filament total/);
  assert.doesNotMatch(el("job-stats").innerHTML, /100\.00 g/);
  assert.match(el("warnings").innerHTML,
    /footer total \(100\.00 g\) is inconsistent with the per-filament sum \(2\.87 g\)/);
  assert.match(el("warnings").innerHTML, /parsed sum \(2\.87 g\) is shown instead/);
  // No per-filament list: a total far above the planned sum is
  // distrusted by the UI check instead (~0.30 g planned here).
  await load("stale-high-no-list.gcode", [
    "M83", ";LAYER_CHANGE", "T0", "G1 X10 Y10 E100 F1800",
    "; total filament used [g] = 100",
  ].join("\n"));
  assert.doesNotMatch(el("job-stats").innerHTML, /100\.00 g/);
  assert.match(el("warnings").innerHTML, /footer total \(100\.00 g\) is above the planned/);
  // Within the UI window (max(0.1 g, 5% of planned ~29.83 g)) a
  // footer total above the planned sum is still trusted.
  await load("footer-within-window.gcode", [
    "M83", ";LAYER_CHANGE", "T0", "G1 X10 Y10 E10000 F1800",
    "; total filament used [g] = 31.00",
  ].join("\n"));
  assert.match(el("job-stats").innerHTML, /<b>31\.00 g<\/b>Filament total/);
  assert.doesNotMatch(el("warnings").innerHTML, /footer total/);
  // A 0 g footer total on an extruding file is rejected with a
  // warning naming the extrusion, not a 0.00 g per-filament sum.
  await load("zero-total.gcode", [
    "M83", ";LAYER_CHANGE", "T0", "G1 X10 Y10 E10000 F1800",
    "; total filament used [g] = 0",
  ].join("\n"));
  assert.doesNotMatch(el("job-stats").innerHTML, /<b>0\.00 g<\/b>Filament total/);
  assert.match(el("warnings").innerHTML, /footer total \(0\.00 g\) contradicts the extrusion/);
});

test("assigned T4 is planned and its pause prompt names the picked head", async () => {
  await load("t4-assigned.gcode", [
    "; filament_colour = #FFFFFF;#FEC600;#000000;#00C1AE;#FF7A00",
    "; filament_type = PLA;PLA;PLA;PLA;PLA",
    "; filament used [g] = 1.00, 0, 0, 0, 60.00",
    "M83", "M104 S210 T0", "M104 S215 T4", ";LAYER_CHANGE",
    "T0", "G1 X10 Y10 E100 F1800",
    "T4", "G1 X20 Y10 E10000 F1800",
    ";LAYER_CHANGE", "T4", "G1 X30 Y10 E10000 F1800",
  ].join("\n"));
  // Head 2 is suggested for T4 from the layer spans.
  assert.match(el("heads").innerHTML, /data-head="4" data-field="physicalHead"><option value="" >Unassigned<\/option><option value="1" >Head 1<\/option><option value="2" selected>Head 2<\/option>/);
  setRemaining(4, 20);
  setPhysicalHead(4, 2);
  assert.doesNotMatch(el("verdict").innerHTML, /no physical head picked/);
  assert.match(el("pause-table").innerHTML, /Head 2 \(T4\)/);
  assert.match(el("head-cards").innerHTML, /Head 2 \(T4\)/);
  // Exported pause names the picked head; M600 is offered, M25 is not.
  el("opt-command").value = "M600";
  downloads.length = 0;
  el("btn-export-gcode").handlers.click();
  assert.equal(downloads.length, 1);
  const out = await downloads.blob.text();
  assert.match(out, /M117 Relay Head 2 \(T4\): load/);
  assert.match(out, /^M600$/m);
  assert.doesNotMatch(out, /^M25$/m);
  el("opt-command").value = "PAUSE";
  // Job sheet carries the spool attribution, honestly labelled.
  clipboardWrites.length = 0;
  await el("btn-copy").handlers.click({ target: { textContent: "" } });
  assert.match(clipboardWrites[0], /Head 2 \(T4\)/);
  assert.match(clipboardWrites[0], /purge off the new spool/);
  assert.match(clipboardWrites[0], /unload off the old spool/);
  assert.match(clipboardWrites[0], /not hardware-validated/);
});

test("shared-head swap end to end: suggested head, swap pause, export", async () => {
  // T0 prints layer 1 only; T4 starts at layer 3. T4 is suggested
  // onto Head 1 with a planned spool-swap pause before layer 3.
  await load("shared.gcode", [
    "; filament_colour = #FFFFFF;#FEC600;#000000;#00C1AE;#FF0000",
    "; filament_type = PLA;PLA;PLA;PLA;PLA",
    "M83", ";LAYER_CHANGE",
    "T0", "G1 X10 Y10 E100 F1800",
    "T1", "G1 X20 Y10 E100 F1800",
    "T2", "G1 X30 Y10 E100 F1800",
    "T3", "G1 X40 Y10 E100 F1800",
    ";LAYER_CHANGE",
    "T1", "G1 X20 Y20 E100 F1800",
    ";LAYER_CHANGE",
    "T4", "G1 X50 Y10 E100 F1800",
    "T1", "G1 X20 Y30 E100 F1800",
  ].join("\n"));
  assert.match(el("heads").innerHTML, />Head 1 \(T4\)</);
  setRemaining(4, 100);
  assert.match(el("pause-table").innerHTML, /Before layer <b>3<\/b>/);
  assert.match(el("pause-table").innerHTML, /Head 1 \(T4\)/);
  assert.match(el("warnings").innerHTML, /put it on its head by hand/);
  downloads.length = 0;
  el("btn-export-gcode").handlers.click();
  assert.equal(downloads.length, 1);
  const out = await downloads.blob.text();
  assert.match(out, /shared-head swap on Head 1 \(T4\) before layer 3/);
  assert.match(out, /Unload T0 spool/);
  assert.match(out, /M117 Swap Head 1: load T4/);
});

test("left column is wide enough to read (Kuzuri squished column)", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../assets/styles.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /grid-template-columns:400px/);
  assert.match(css, /grid-template-columns:minmax\(500px,580px\)/);
  assert.match(css, /\.wrap\{max-width:1440px/);
  // Spare rows keep their Grams column (checker regression).
  assert.match(css, /\.spare-row\{grid-template-columns:minmax\(0,1fr\) 92px 34px\}/);
});
