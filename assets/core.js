// U1 SpoolRelay core logic — pure, dependency-free, testable in Node and browser.
//
// Domain model
// ------------
// A Snapmaker U1 print uses four toolheads; filaments T0–T31 map onto them
// at print start. Slicers report how much filament a job needs in total, but not *when*
// each head's spool will run dry. SpoolRelay parses the sliced G-code, builds a
// cumulative consumption curve per head, then plans "relays": which spare spool
// takes over on which head, and at which layer the printer must pause for the
// swap. The exported G-code has those pauses inserted at layer boundaries.

export const MATERIALS = {
  PLA:   { density: 1.24, tempMin: 190, tempMax: 230, family: "PLA" },
  "PLA-CF": { density: 1.30, tempMin: 200, tempMax: 240, family: "PLA" },
  PETG:  { density: 1.27, tempMin: 220, tempMax: 260, family: "PETG" },
  "PETG-CF": { density: 1.32, tempMin: 230, tempMax: 270, family: "PETG" },
  ABS:   { density: 1.04, tempMin: 230, tempMax: 280, family: "ABS" },
  ASA:   { density: 1.07, tempMin: 235, tempMax: 280, family: "ASA" },
  TPU:   { density: 1.21, tempMin: 200, tempMax: 240, family: "TPU" },
  "PA-CF": { density: 1.22, tempMin: 260, tempMax: 300, family: "PA" },
  PVA:   { density: 1.23, tempMin: 180, tempMax: 220, family: "PVA" },
  HIPS:  { density: 1.04, tempMin: 220, tempMax: 260, family: "HIPS" },
};

export const FILAMENT_DIAMETER_MM = 1.75;

// U1 firmware filament lengths, from the firmware v2.2.0 source
// (not weighed or hardware-validated by us — the planner reserves
// them and labels them as estimates wherever shown). Attribution
// matters, because each length comes off a different spool:
//  - FIRST_USE: 20 mm pre-extrude, once per filament per print, at
//    that filament's first tool change (not layer 1 — Kuzuri,
//    20 Dec: shifting the whole curve from the start paused a
//    layer-25 filament "before layer 1");
//  - UNLOAD: 30 mm extruded off the OLD spool when it is swapped out;
//  - PURGE: ~130 mm off the NEW spool on a relay swap before
//    printing resumes (≈0.39 g for PLA).
// Lengths (mm), not grams, so denser materials reserve
// proportionally more grams.
export const FIRST_USE_PRE_EXTRUDE_MM = 20;
export const UNLOAD_MM_PER_SWAP = 30;
export const FIRMWARE_PURGE_MM_PER_SWAP = 130;

/** Grams for a length of 1.75 mm filament. */
export function mmToGrams(mm, material = "PLA", densityOverride = null) {
  const density = densityOverride > 0 ? densityOverride : (MATERIALS[material] || MATERIALS.PLA).density;
  const areaMm2 = Math.PI * (FILAMENT_DIAMETER_MM / 2) ** 2;
  return (mm * areaMm2 * density) / 1000;
}

export function gramsToMm(grams, material = "PLA") {
  const density = (MATERIALS[material] || MATERIALS.PLA).density;
  const areaMm2 = Math.PI * (FILAMENT_DIAMETER_MM / 2) ** 2;
  return (grams * 1000) / (areaMm2 * density);
}

// A toolchange is a bare integer tool number, optionally followed by
// space-separated params. "T1.5" / "T2x" are not toolchanges: \b let
// "T1.5" switch to T1 and charge its extrusion to the wrong head
// (the M104 T1.5 phantom-tool fix, one command over).
const TOOL_RE = /^T(\d+)(?:\s|$)/;
// Command dispatch must not match dotted subcommands: \b let
// "G90.1"/"G91.1" (arc-centre mode, emitted by arc-welder style
// output) flip XYZ/E positioning, halving or doubling every later
// extrusion total. Glued params are normalized to a space above,
// so rejecting a digit/dot suffix loses no real command spelling.
const MOVE_RE = /^G[01](?![\d.])/;
// Scientific notation ("E1e-1", uppercased to E1E-1 before parsing)
// needs the exponent arm, or the value is read as E1 then overwritten
// by a phantom E-1 param. The exponent sign is required and must not
// be followed by ".<digit>", so glued params stay unambiguous:
// "G1X10Y10E5" is X10 Y10 E5 (no sign), and "G1X10E-0.8" is X10 with
// a glued E-0.8 retract, not X=10e-0.
const PARAM_RE = /([A-Z])([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]\d+(?!\.\d))?)/g;

function parseParams(code) {
  const out = {};
  let m;
  PARAM_RE.lastIndex = 0;
  while ((m = PARAM_RE.exec(code)) !== null) out[m[1]] = parseFloat(m[2]);
  return out;
}

/**
 * Parse multi-tool G-code (OrcaSlicer / Snapmaker Orca / PrusaSlicer style).
 *
 * Tracks net extrusion per toolhead and reports its peak: retraction/
 * deretraction pairs cancel in the net figure, but a park retract that is
 * never deretracted (Snapmaker Orca ends a tool's stint with wipe E-0.3 +
 * E-9.7) must not hand filament back to the spool — it stays in the head's
 * path, so the spool had to supply the peak draw. On a real 5-colour U1
 * file the peak matched the slicer footer mm exactly for T1–T4, where the
 * final net read 10 mm low per parked tool. Both absolute (M82) and
 * relative (M83) extrusion are supported, including G92 E resets and
 * per-tool E positions.
 *
 * Returns cumulative consumption at every layer boundary so runout points can
 * be located by layer, plus metadata the slicer left in comments.
 */
export function parseGcode(text) {
  const lines = text.split(/\r?\n/);
  const tools = new Map(); // tool -> { netMm, peakMm, ePos, changes, tempC }
  const toolState = (t) => {
    if (!tools.has(t)) tools.set(t, { netMm: 0, peakMm: 0, ePos: 0, changes: 0, tempC: null,
      firstLayer: null, lastLayer: null, firstExtrusionLine: null, lastExtrusionLine: null });
    return tools.get(t);
  };

  let currentTool = 0;
  // Klipper (U1 firmware): M83 forces relative E even under G90, and
  // G90 in U1 toolchange blocks does not cancel it. Marlin semantics
  // (G90 -> absolute E) telescoped every relative model extrusion
  // after the first toolchange (Kuzuri fixture: total 2.53 g, prime
  // tower 1.91 g of it). M82/M83 set an explicit E override; G90/G91
  // only move XYZ, and with no override E follows XYZ (G91 relative).
  let eOverrideRelative = null;
  let absoluteXYZ = true;
  const absoluteE = () => eOverrideRelative === null ? absoluteXYZ : !eOverrideRelative;
  let pos = { x: 0, y: 0, z: 0 };
  let feedMmMin = 1500;
  let timeSec = 0;
  // M220/M221 override percentages: speed factor scales every move's
  // duration, flow factor scales the filament actually extruded for a
  // commanded E. Ignoring M221 S110 understated consumption by 10% —
  // a plan could read feasible while the spool ran dry before its
  // pause. M221 without T is global (Klipper); with T it targets that
  // tool only (Marlin).
  let speedFactor = 1;
  let flowGlobal = 1;
  const flowByTool = {};
  const flowFactor = (t) => flowByTool[t] ?? flowGlobal;
  // M200 volumetric extrusion: E values are mm³, not mm of filament.
  // Treating them as mm overstates consumption by the filament
  // cross-section (~2.4× for 1.75 mm), so every plan read infeasible
  // and pauses landed layers early. M200 D0 disables it again (some
  // start G-code emits exactly that); without T it is global, with T
  // it targets that tool, mirroring M221 above. Null = linear E.
  let volumetricAreaGlobal = null;
  const volumetricAreaByTool = {};
  const volumetricArea = (t) =>
    t in volumetricAreaByTool ? volumetricAreaByTool[t] : volumetricAreaGlobal;
  // Layer numbers are 1-based, matching slicer previews: the first
  // LAYER_CHANGE starts layer 1. `layers` holds one start-of-layer
  // snapshot per layer (cumulative consumption *before* that layer)
  // plus one final end-of-print snapshot. A spool that runs dry
  // during layer N must pause before layer N starts, so runoutPoint
  // needs the start snapshot of N, not the end snapshot of N.
  let layerIndex = 0;
  const hasPrimaryLayerMarker = lines.some((l) =>
    /^\s*;\s*(?:LAYER_CHANGE|CHANGE_LAYER)(?![_A-Z])/i.test(l));
  // Prime-tower segment flags, one per marker system (Kuzuri,
  // 18 Dec: prime read 1.2 g vs slicer 2.25 g — the per-toolchange
  // prime lives in CP TOOLCHANGE segments the parser did not know,
  // and one shared boolean let a TYPE: marker inside a WIPE/CP
  // segment switch the whole tower off). CP EMPTY GRID gets its own
  // flag too: sharing WIPE's let an EMPTY GRID END inside a WIPE
  // segment (or vice versa) switch the outer segment off early
  // (30 mm of prime read as 20 mm). OR of the four.
  const towerFlags = { wipe: false, emptyGrid: false, cp: false, type: false };
  const inPrimeTower = () =>
    towerFlags.wipe || towerFlags.emptyGrid || towerFlags.cp || towerFlags.type;
  let primeTowerMm = 0;
  const primeTowerMmByTool = {};
  // Retract debt per tool, for E-only prime accounting below.
  const retractDebtByTool = {};
  let sourceM25Count = 0;
  // Pauses already in the file (M600 / PAUSE): a shared-head swap
  // whose window contains one reuses it instead of adding another
  // (Kuzuri, 20 Dec — Snorca writes M600 wherever he adds a pause).
  const existingPauses = [];
  const layers = []; // { index, z, line, timeSec, cumMm: {tool: mm} }
  const metadata = {};
  let toolchanges = 0;
  let moves = 0;
  // Snorca/Orca U1 profiles can emit several layer markers for one
  // layer (BEFORE/AFTER custom G-code plus native LAYER_CHANGE, or
  // CHANGE_LAYER plus LAYER_CHANGE) with only travel/temp/toolchange
  // lines between them. Counting each doubled the reported layers
  // (Kuzuri fixture, Snorca v2.4.2: 92 shown for 46 layers). A marker
  // with no extrusion since the previous marker is the same layer.
  let extrudedSinceLayerMarker = true;

  const snapshotLayer = (lineNo, end = false) => {
    const cumMm = {};
    // Peak draw so far, not current net: consumption never goes
    // backwards when a head parks with a long retract.
    for (const [t, s] of tools) cumMm[t] = s.peakMm;
    layers.push({ index: layerIndex, z: pos.z, line: lineNo, timeSec, cumMm, ...(end ? { end: true } : { start: true }) });
  };

  // Start G-code often extrudes a purge line BEFORE the first layer
  // marker, so the layer-1 snapshot already includes that consumption.
  // A spool with less than the purge on it then "ran dry during
  // layer 1" and the pause was inserted at the marker — after the
  // purge had already starved. Record a zero-consumption point at the
  // first pre-layer extrusion line so the pause lands before the purge.
  const notePreLayerExtrusion = (lineNo, delta) => {
    if (layerIndex === 0 && delta > 0 && layers.length === 0) {
      layers.push({ index: 1, z: pos.z, line: lineNo, timeSec, cumMm: {}, start: true });
    }
  };

  // Apply one commanded E delta (straight move or arc): the spool
  // loses delta × flow factor, while ePos stays in commanded units.
  // Prime-tower accounting follows Orca/Snorca (Kuzuri, 20 Dec):
  // only positive E on XY moves counts; wipe retracts on travel
  // moves are ignored, not subtracted. Signed counting read his
  // tower as 2.20 g against Snorca's 2.25 g.
  const applyExtrusion = (lineNo, delta, dist, xyDist = dist) => {
    const area = volumetricArea(currentTool);
    const actual = (delta * flowFactor(currentTool)) / (area || 1);
    // E-only moves (retract/deretract/prime) take real time at the
    // feedrate; with XYZ distance 0 they used to add none, so the
    // pause clock drifted early on retract-heavy files.
    if (dist === 0 && actual !== 0) timeSec += (Math.abs(actual) / (feedMmMin * speedFactor)) * 60;
    if (actual > 0 && (dist > 0 || !hasPrimaryLayerMarker)) extrudedSinceLayerMarker = true; // E-only deretract between duplicate markers must not re-arm
    notePreLayerExtrusion(lineNo, actual);
    const st = toolState(currentTool);
    st.netMm += actual;
    if (st.netMm > st.peakMm) st.peakMm = st.netMm;
    if (actual > 0) {
      // Exact first/last layer per filament (we have the G-code, so
      // unlike any2orca's 3MF estimate these are not guesses) —
      // the shared-head swap planner keys off them.
      const layer = Math.max(1, layerIndex);
      if (st.firstLayer === null) { st.firstLayer = layer; st.firstExtrusionLine = lineNo; }
      st.lastLayer = layer;
      st.lastExtrusionLine = lineNo;
    }
    // E-only prime: a CP TOOLCHANGE prime can be a pure E move at
    // the park position, so excluding every E-only move undercounts
    // prime. But an E-only unretract straddling the tower boundary
    // is retract debt being repaid, not new tower filament —
    // counting it credited ~10 mm of phantom tower per toolchange.
    // So E-only extrusion counts as prime only past the tool's
    // outstanding retract debt (an E-only retract/deretract pair
    // inside the tower still cancels; an XY pair does not, which
    // matches Orca's positive-only XY accounting); XY tower moves
    // count positive E only, Z-only moves are not tower moves.
    const debt = retractDebtByTool[currentTool] || 0;
    if (actual < 0) retractDebtByTool[currentTool] = debt - actual;
    else if (actual > 0) retractDebtByTool[currentTool] = Math.max(0, debt - actual);
    if (inPrimeTower() && actual !== 0) {
      const primeMm = xyDist > 0 ? Math.max(0, actual) : Math.max(0, actual - debt);
      if (primeMm !== 0) {
        primeTowerMm += primeMm;
        primeTowerMmByTool[currentTool] = (primeTowerMmByTool[currentTool] || 0) + primeMm;
      }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const semi = raw.indexOf(";");
    // Normalize command spelling before dispatch: host-processed files
    // carry "N123 ... *45" line numbers/checksums, some slicers emit
    // zero-padded "G01" or glue params to the command ("G1X10Y10E5",
    // "G92E0", "M104S210T1"). Unnormalized, those lines silently parse
    // as nothing and extrusion is undercounted with no warning.
    const code = (semi >= 0 ? raw.slice(0, semi) : raw).trim().toUpperCase()
      .replace(/^N\d+\s*/, "")
      .replace(/\*\d+\s*$/, "")
      .replace(/^G0+(\d)/, "G$1")
      .replace(/^([GM]\d+)(?=[A-Z])/, "$1 ");
    // Orca/Snorca settings lists are ';'-separated themselves
    // ("; filament_colour = #FFFFFF;#FEC600;..."), so a settings
    // comment must be read whole, not cut at its first ';'.
    const wholeComment = raw.trimStart().startsWith(";") ? raw.trimStart().slice(1).trim() : "";
    const isSettings = /^(filament_colour|extruder_colour|filament_type|filament_density|filament_diameter|filament_settings_id|print_sequence)\s*=/.test(wholeComment);
    const comment = isSettings ? wholeComment : (semi >= 0 ? raw.slice(semi + 1).trim() : "");

    if (comment) {
      const lc = comment.toUpperCase();
      // A layer marker is LAYER_CHANGE (Orca/Prusa), CHANGE_LAYER
      // (Bambu Studio), LAYER:<n> (Cura), or "layer <n>" (Simplify3D).
      // Missing CHANGE_LAYER collapsed a Bambu slice to one layer, so
      // every runout paused at the top of the file. Anything looser
      // also matches Orca's per-layer info line
      // "; layer num/total_layer_count: 1/140" sitting right under
      // LAYER_CHANGE, counting every layer twice and doubling every
      // reported runout layer number. "layer <n>" only counts when no
      // primary marker exists: Snorca end G-code echoes "; layer 45"
      // (0-based last layer) after the final extrusion, which added a
      // phantom 47th layer to Kuzuri's 46-layer fixture.
      const isLayerMarker = (s) =>
        /^(?:LAYER_CHANGE|CHANGE_LAYER)(?![_A-Z])/.test(s) ||
        /^LAYER:\s*\d/.test(s) ||
        (!hasPrimaryLayerMarker && /^LAYER\s+\d+\b/.test(s));
      // PrusaSlicer emits BEFORE_LAYER_CHANGE as its layer marker, but
      // some profiles emit it before a LAYER_CHANGE marker, with
      // toolchange/temperature/travel lines in between. Only count
      // BEFORE_LAYER_CHANGE when no real marker follows before the
      // layer's content starts, otherwise every layer counts twice.
      // (A fixed 10-line lookahead double-counted when custom
      // toolchange G-code pushed LAYER_CHANGE further down.) Content
      // starting — a TYPE/FEATURE segment or a printing move — means
      // BEFORE was the marker; retracts (E-only) do not count.
      let isBeforeMarker = false;
      if (/^BEFORE_LAYER_CHANGE(?![_A-Z])/.test(lc) && !hasPrimaryLayerMarker) {
        isBeforeMarker = true;
        for (let j = i + 1; j < Math.min(lines.length, i + 101); j++) {
          const aheadRaw = lines[j];
          const aheadSemi = aheadRaw.indexOf(";");
          const ahead = (aheadSemi >= 0 ? aheadRaw.slice(aheadSemi + 1) : "").trim().toUpperCase();
          if (isLayerMarker(ahead)) { isBeforeMarker = false; break; }
          if (/^(?:AFTER|BEFORE)_LAYER_CHANGE(?![_A-Z])/.test(ahead)) break;
          if (/^(?:TYPE|FEATURE):/.test(ahead)) break;
          const aheadCode = (aheadSemi >= 0 ? aheadRaw.slice(0, aheadSemi) : aheadRaw)
            .trim().toUpperCase().replace(/^N\d+\s*/, "").replace(/^G0+(\d)/, "G$1");
          if (/^G[0-3]\b/.test(aheadCode)) {
            const eMatch = aheadCode.match(/E([+-]?(?:\d+(?:\.\d*)?|\.\d+))/);
            if (eMatch && parseFloat(eMatch[1]) > 0 && /[XY][+-]?[\d.]/.test(aheadCode)) break;
          }
        }
      }
      // BEFORE_LAYER_CHANGE is a layer-boundary token even when a
      // following LAYER_CHANGE is the one counted; AFTER_ is not
      // (it can sit between LAYER_CHANGE and that layer's prime).
      const isBeforeToken = /^BEFORE_LAYER_CHANGE(?![_A-Z])/.test(lc);
      if (isLayerMarker(lc) || isBeforeMarker || isBeforeToken) {
        // No prime segment spans a layer boundary, and a START whose
        // END is missing (truncated/custom G-code) must not charge
        // later extrusion to the tower (CP START without END read
        // 30 mm of prime for 10 mm). Reset every flag on *every*
        // layer marker, not only a counted one: an E-only prime
        // (or an empty segment) does not re-arm
        // extrudedSinceLayerMarker, so the next marker is
        // duplicate-suppressed for layer counting — gating the
        // reset on that count leaked the segment past it (E-only
        // CP prime 12 mm + next model move read 22 mm; an empty
        // CP segment read 10 mm for 0). The new layer's own
        // markers re-arm what applies.
        towerFlags.wipe = towerFlags.emptyGrid = towerFlags.cp = towerFlags.type = false;
        if ((isLayerMarker(lc) || isBeforeMarker) && extrudedSinceLayerMarker) {
          extrudedSinceLayerMarker = false;
          layerIndex++;
          snapshotLayer(i);
        }
      } else if (/^WIPE[ _]TOWER[ _]START\b/.test(lc)) {
        // Snapmaker Orca marks tower segments with WIPE_TOWER_START/END
        // (and CP EMPTY GRID for sparse-layer upkeep) instead of, or as
        // well as, TYPE:Prime tower. Space/underscore spellings both
        // occur (CP_TOOLCHANGE_START), so separators are flexible.
        towerFlags.wipe = true;
      } else if (/^WIPE[ _]TOWER[ _]END\b/.test(lc)) {
        towerFlags.wipe = false;
        // The TYPE:Prime tower flag must not outlive the tower:
        // the wipe on the way out (WIPE_START, G1 X.. Y.. E-.4)
        // was charged to the tower on almost every block of
        // Kuzuri's file (~105 lines, ~0.04 g). A later TYPE:
        // marker re-arms it if another tower segment follows.
        towerFlags.type = false;
      } else if (/^CP[ _]EMPTY[ _]GRID[ _]START\b/.test(lc)) {
        towerFlags.emptyGrid = true;
      } else if (/^CP[ _]EMPTY[ _]GRID[ _]END\b/.test(lc)) {
        towerFlags.emptyGrid = false;
      } else if (/^CP[ _]TOOLCHANGE[ _]START\b/.test(lc)) {
        // Snorca primes the incoming filament inside CP TOOLCHANGE
        // segments (~prime_volume per change); missing these read
        // prime tower 1.2 g where the slicer says 2.25 g (Kuzuri) —
        // still unconfirmed on the real file, see README.
        towerFlags.cp = true;
      } else if (/^CP[ _]TOOLCHANGE[ _]END\b/.test(lc)) {
        towerFlags.cp = false;
      } else if (/^(?:TYPE|FEATURE):/.test(lc)) {
        // Prusa marks segments ";TYPE:Prime tower"; Orca/Bambu use
        // "; FEATURE: Prime tower" for the same thing. Reading only
        // TYPE: reported 0 g prime tower for real Orca slices. This
        // only drives the TYPE flag: a TYPE:Custom inside a WIPE/CP
        // segment must not switch that segment's tower off.
        towerFlags.type = lc.includes("TOWER");
      }
      // slicer metadata, e.g. "; filament used [g] = 12.3, 4.5"
      const meta = comment.match(/^([a-z_ ]+\[[a-z]+\]|[a-z_]+)\s*=\s*(.+)$/i);
      if (meta && /filament|total|estimated|extruder_colour|prime|wipe|print_sequence/i.test(meta[1])) {
        metadata[meta[1].trim().toLowerCase()] = meta[2].trim();
      }
    }
    if (!code) continue;
    // Source-file M25 (owner reports it unsafe on the U1): counted
    // here so the UI can warn, and commented out on export by
    // insertPauses — SpoolRelay never adds a new M25, and must not
    // silently pass an existing one through either.
    if (/^M25(?![\d.])/.test(code)) sourceM25Count++;
    if (/^(?:M600(?![\d.])|PAUSE(?:\s|$))/.test(code)) {
      existingPauses.push({ layer: Math.max(1, layerIndex), line: i, command: code.split(/\s/)[0] });
    }

    const toolMatch = code.match(TOOL_RE);
    if (toolMatch) {
      const t = parseInt(toolMatch[1], 10);
      if (t !== currentTool) {
        toolchanges++;
        toolState(t).changes++;
      }
      currentTool = t;
      toolState(t);
      continue;
    }
    if (/^G4(?![\d.])/.test(code)) {
      // Dwell: G4 S<seconds> / P<milliseconds>. Ignoring it undercounts
      // print time, so every pause clock after a dwell (heat-soak,
      // colour-change waits) read early.
      const p = parseParams(code);
      const dwell = p.S !== undefined ? p.S : (p.P || 0) / 1000;
      if (dwell > 0) timeSec += dwell;
      continue;
    }
    if (/^M200(?![\d.])/.test(code)) {
      const p = parseParams(code);
      // D is the filament diameter in mm; D0 turns volumetric off.
      // An implausible diameter (typo'd D175) is ignored rather than
      // shrinking consumption toward zero and faking feasibility.
      if (p.D !== undefined && (p.D === 0 || (p.D >= 0.5 && p.D <= 5))) {
        const area = p.D === 0 ? null : Math.PI * (p.D / 2) ** 2;
        if (p.T === undefined) {
          volumetricAreaGlobal = area;
          for (const t in volumetricAreaByTool) delete volumetricAreaByTool[t];
        } else if (Number.isInteger(p.T) && p.T >= 0) {
          volumetricAreaByTool[p.T] = area;
        }
      }
      continue;
    }
    if (/^M22[01](?![\d.])/.test(code)) {
      const p = parseParams(code);
      if (p.S !== undefined && p.S > 0) {
        if (code.startsWith("M220")) speedFactor = p.S / 100;
        else if (p.T === undefined) { flowGlobal = p.S / 100; for (const t in flowByTool) delete flowByTool[t]; }
        else if (Number.isInteger(p.T) && p.T >= 0) flowByTool[p.T] = p.S / 100;
      }
      continue;
    }
    if (/^M82(?![\d.])/.test(code)) { eOverrideRelative = false; continue; }
    if (/^M83(?![\d.])/.test(code)) { eOverrideRelative = true; continue; }
    if (/^G90(?![\d.])/.test(code)) { absoluteXYZ = true; continue; }
    if (/^G91(?![\d.])/.test(code)) { absoluteXYZ = false; continue; }
    if (/^G92(?![\d.])/.test(code)) {
      const p = parseParams(code);
      if (p.E !== undefined) toolState(currentTool).ePos = p.E;
      if (p.X !== undefined) pos.x = p.X;
      if (p.Y !== undefined) pos.y = p.Y;
      if (p.Z !== undefined) pos.z = p.Z;
      continue;
    }
    if (/^G28(?![\d.])/.test(code)) {
      // Homing resets the logical position of the named axes (all of
      // them when none are named). Leaving pos stale charged the
      // first move after a home for the distance back from wherever
      // the head was before it, drifting every later pause clock.
      const axes = code.slice(3);
      if (!/[XYZ]/.test(axes)) pos = { x: 0, y: 0, z: 0 };
      else {
        if (axes.includes("X")) pos.x = 0;
        if (axes.includes("Y")) pos.y = 0;
        if (axes.includes("Z")) pos.z = 0;
      }
      continue;
    }
    if (/^M10[49](?![\d.])/.test(code)) {
      const p = parseParams(code);
      // T must be a plain non-negative integer: rounding "T1.5" stole
      // T2's temperature, and "T-1" created a phantom tool -1 in the
      // tool list. An invalid T assigns the setpoint nowhere.
      const t = p.T === undefined ? currentTool
        : Number.isInteger(p.T) && p.T >= 0 ? p.T : null;
      // Keep the hottest setpoint seen: multi-tool slicers drop inactive
      // heads to a standby temp (e.g. M104 S160 T1 after S215), and taking
      // the last value would make a compatible spare look 55 °C off.
      // M109 may wait with R instead of S ("M109 R215 T1"); S wins
      // when both are present.
      const setpoint = p.S !== undefined ? p.S : p.R;
      if (t !== null && setpoint !== undefined && setpoint > 0) {
        const s = toolState(t);
        s.tempC = Math.max(s.tempC ?? 0, setpoint);
      }
      continue;
    }
    if (MOVE_RE.test(code)) {
      moves++;
      const p = parseParams(code);
      if (p.F !== undefined && p.F > 0) feedMmMin = p.F;
      const nx = p.X !== undefined ? (absoluteXYZ ? p.X : pos.x + p.X) : pos.x;
      const ny = p.Y !== undefined ? (absoluteXYZ ? p.Y : pos.y + p.Y) : pos.y;
      const nz = p.Z !== undefined ? (absoluteXYZ ? p.Z : pos.z + p.Z) : pos.z;
      const dist = Math.hypot(nx - pos.x, ny - pos.y, nz - pos.z);
      const xyDist = Math.hypot(nx - pos.x, ny - pos.y);
      if (dist > 0) timeSec += (dist / (feedMmMin * speedFactor)) * 60;
      pos = { x: nx, y: ny, z: nz };
      if (p.E !== undefined) {
        const s = toolState(currentTool);
        const delta = absoluteE() ? p.E - s.ePos : p.E;
        // The logical E position advances in relative mode too:
        // leaving ePos stale made a later switch to absolute E
        // (M82/G90 after M83/G91) recount the relative extrusion —
        // 15 mm relative then absolute E20 read as 35 mm, not 20.
        if (absoluteE()) s.ePos = p.E; else s.ePos += p.E;
        applyExtrusion(i, delta, dist, xyDist);
      }
      continue;
    }
    if (/^G[23](?![\d.])/.test(code)) {
      // Arcs (arc-welder output is mostly G2/G3): extrusion counts
      // like a move, and position/time must advance too — leaving
      // pos stale charged the *next* straight move for the arc's
      // displacement and the arc itself no time at all, so pause
      // times drifted on arc-heavy files and layer Z snapshots
      // missed helical-arc height.
      const p = parseParams(code);
      if (p.F !== undefined && p.F > 0) feedMmMin = p.F;
      const nx = p.X !== undefined ? (absoluteXYZ ? p.X : pos.x + p.X) : pos.x;
      const ny = p.Y !== undefined ? (absoluteXYZ ? p.Y : pos.y + p.Y) : pos.y;
      const nz = p.Z !== undefined ? (absoluteXYZ ? p.Z : pos.z + p.Z) : pos.z;
      const chord = Math.hypot(nx - pos.x, ny - pos.y);
      let arcLen = chord;
      if (p.I !== undefined || p.J !== undefined) {
        // I/J are centre offsets from the start point (always
        // relative). Sweep direction: G2 clockwise, G3 counter-.
        const cx = pos.x + (p.I || 0), cy = pos.y + (p.J || 0);
        const r = Math.hypot(p.I || 0, p.J || 0);
        if (r > 0) {
          const a0 = Math.atan2(pos.y - cy, pos.x - cx);
          const a1 = Math.atan2(ny - cy, nx - cx);
          let sweep = /^G2(?![\d.])/.test(code) ? a0 - a1 : a1 - a0;
          sweep = ((sweep % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
          if (sweep === 0) sweep = 2 * Math.PI; // full circle
          arcLen = r * sweep;
        }
      } else if (p.R !== undefined && chord > 0 && Math.abs(p.R) >= chord / 2) {
        let angle = 2 * Math.asin(chord / (2 * Math.abs(p.R)));
        if (p.R < 0) angle = 2 * Math.PI - angle; // major arc
        arcLen = Math.abs(p.R) * angle;
      }
      const dist = Math.hypot(arcLen, nz - pos.z);
      if (dist > 0) timeSec += (dist / (feedMmMin * speedFactor)) * 60;
      pos = { x: nx, y: ny, z: nz };
      if (p.E !== undefined) {
        const s = toolState(currentTool);
        const delta = absoluteE() ? p.E - s.ePos : p.E;
        // The logical E position advances in relative mode too:
        // leaving ePos stale made a later switch to absolute E
        // (M82/G90 after M83/G91) recount the relative extrusion —
        // 15 mm relative then absolute E20 read as 35 mm, not 20.
        if (absoluteE()) s.ePos = p.E; else s.ePos += p.E;
        applyExtrusion(i, delta, dist, arcLen);
      }
    }
  }
  if (layerIndex === 0) {
    // No layer markers at all: treat the whole file as one layer so a
    // runout still pauses at the top instead of never. (A pre-layer
    // extrusion point, when present, already anchors layer 1 at the
    // first extrusion line.)
    layerIndex = 1;
    if (layers.length === 0) snapshotLayer(0);
  }
  snapshotLayer(lines.length - 1, true);

  // Slicer settings/footer (Kuzuri, U1 owner): colours/materials come
  // from the settings block, grams from the slicer footer — a single
  // assumed density read T0 as 1.3 g where Snorca said 1.41 g
  // (density 1.32, not PLA-default 1.24). A filament listed at 0 g
  // is unused and must stay out of the relay plan.
  const splitList = (v, sep) => v ? v.split(sep).map((x) => x.trim().replace(/^"|"$/g, "")) : [];
  // Numeric footer lists: Orca separates with ", " and decimal
  // points, but a decimal-comma locale writes "2,87" — splitting
  // that on commas and summing read an 89 g job. ", " (or ";") is
  // the list separator; a bare comma inside a token is a decimal
  // comma. Without spaces, decimal points mark the list form
  // ("1.32,1.26"); all-integer tokens pair up as decimal commas
  // only when the expected count says so (colours/types length, or
  // a single expected total).
  const numericList = (v, expectedCount = null) => {
    if (v === undefined || v === null || String(v).trim() === "") return [];
    const raw = String(v).trim();
    const toNum = (tok) => Number(tok.trim().replace(/^"|"$/g, "").replace(",", "."));
    if (/[,;]\s/.test(raw) || raw.includes(";")) {
      return raw.split(/;\s*|,\s+/).filter((x) => x.trim() !== "").map(toNum);
    }
    const parts = raw.split(",").map((x) => x.trim());
    if (parts.length === 1) return [toNum(parts[0])];
    if (parts.some((p) => p.includes("."))) return parts.map(Number);
    if (expectedCount === 1 && parts.length === 2) return [Number(parts.join("."))];
    if (expectedCount && parts.length === 2 * expectedCount &&
        parts.every((p) => /^[+-]?\d+$/.test(p))) {
      const out = [];
      for (let i = 0; i < parts.length; i += 2) out.push(Number(parts[i] + "." + parts[i + 1]));
      return out;
    }
    return parts.map(Number);
  };
  const colours = splitList(metadata["filament_colour"] || metadata["extruder_colour"], ";");
  const types = splitList(metadata["filament_type"], ";");
  const filamentCount = Math.max(colours.length, types.length) || null;
  const densities = numericList(metadata["filament_density"], filamentCount);
  const slicerGrams = numericList(metadata["filament used [g]"], filamentCount);
  const slicerMm = numericList(metadata["filament used [mm]"], filamentCount);
  const settingCount = Math.max(colours.length, types.length, slicerGrams.length);
  for (let t = 0; t < settingCount; t++) toolState(t);
  const toolList = [...tools.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([tool, s]) => {
      const filamentMm = Math.max(0, s.peakMm);
      // A negative footer figure is corrupt, not data: treat as absent.
      const sg = Number.isFinite(slicerGrams[tool]) && slicerGrams[tool] >= 0
        ? slicerGrams[tool] : null;
      return {
        tool, filamentMm, changes: s.changes, tempC: s.tempC,
        firstLayer: s.firstLayer, lastLayer: s.lastLayer,
        firstExtrusionLine: s.firstExtrusionLine, lastExtrusionLine: s.lastExtrusionLine,
        color: colours[tool] || null,
        materialType: types[tool] || null,
        density: densities[tool] > 0 ? densities[tool] : null,
        slicerGrams: sg,
        slicerMm: Number.isFinite(slicerMm[tool]) && slicerMm[tool] >= 0 ? slicerMm[tool] : null,
        // 0 g listed = unused, UNLESS the file plainly extrudes on
        // that tool (>10 mm cannot round to 0.00 g): a T4 with large
        // extrusion and 0 g in the footer was dropped from the
        // whole-job total. Real extrusion wins over a stale 0.
        used: sg !== null ? (sg > 0 || filamentMm > 10) : filamentMm > 0,
      };
    });

  // Slicer-reported totals win over our parsed sums where the footer
  // carries them (Kuzuri, 18 Dec: displayed total 2.4 g vs slicer
  // 2.87 g — the T4+ filament was excluded from the T0–T3 sum).
  // Values may be a single number or a per-filament list; sum
  // either form. But the footer is not trusted blindly: negative
  // entries, a total inconsistent with the per-filament sum in
  // either direction, or a prime figure above the job total are
  // corrupt/stale, so the figure is dropped (null, with the
  // rejected total kept in slicerTotalGramsRejected so the UI can
  // warn instead of silently swapping numbers) and the UI falls
  // back to parsed sums. An explicit prime 0 is kept as 0 — it is
  // data, not absence.
  // NOTE: no Snorca trailer we have seen carries a prime-tower
  // grams key (likely total only), so slicerPrimeTowerGrams is
  // normally null and the displayed prime is the parsed segment
  // sum — unproven against Kuzuri's 2.25 g until his file confirms.
  const metaGrams = (keys) => {
    for (const k of keys) {
      if (metadata[k] === undefined) continue;
      const vals = numericList(metadata[k], 1);
      if (!vals.length || vals.some((x) => !Number.isFinite(x) || x < 0)) return null;
      return vals.reduce((s, v) => s + v, 0);
    }
    return null;
  };
  const perFilamentSum = toolList.reduce((s, t) => s + (t.slicerGrams || 0), 0);
  const hasPerFilament = toolList.some((t) => t.slicerGrams !== null);
  let slicerTotalGrams = metaGrams(["total filament used [g]"]);
  let slicerTotalGramsRejected = null;
  // Upper bound, symmetric in spirit to the lower one: total and
  // per-filament figures are the same slicer arithmetic, so they
  // should agree within rounding of the 2-decimal entries. Allow
  // max(0.1 g, 1% of the per-filament sum) for that rounding (and
  // any minor unallocated flush/purge accounting) — generous for
  // a 2.87 g job, still far below a stale trailer (per-filament
  // 1.41 + 1.46 g with total = 100 g displayed 100.00 g with no
  // warning). Only applied when a per-filament list is present:
  // with none, there is no sum to be inconsistent with, and the
  // UI's planned-sum check is the guard. A total rejected here
  // may also mean the per-filament list is incomplete (a tool
  // listed at 0 g that plainly extrudes); the parsed-sum fallback
  // covers that tool from its extrusion, and the warning says
  // "inconsistent", not which figure is wrong.
  const totalUpperTolerance = Math.max(0.1, perFilamentSum * 0.01);
  if (slicerTotalGrams !== null &&
      (slicerTotalGrams < perFilamentSum - 0.05 ||
       (hasPerFilament &&
        slicerTotalGrams > perFilamentSum + totalUpperTolerance + 1e-9) ||
       (slicerTotalGrams === 0 && toolList.some((t) => t.filamentMm > 10)))) {
    slicerTotalGramsRejected = slicerTotalGrams;
    slicerTotalGrams = null;
  }
  let slicerPrimeTowerGrams = metaGrams([
    "prime tower filament used [g]", "wipe tower filament used [g]",
    "filament used for prime tower [g]", "filament used for wipe tower [g]",
    "prime tower used [g]", "wipe tower used [g]",
    "total prime tower filament used [g]", "total wipe tower filament used [g]",
  ]);
  const jobTotalForPrime = slicerTotalGrams ?? (perFilamentSum > 0 ? perFilamentSum : null);
  if (slicerPrimeTowerGrams !== null && jobTotalForPrime !== null &&
      slicerPrimeTowerGrams > jobTotalForPrime + 0.05) {
    slicerPrimeTowerGrams = null;
  }

  return {
    lines: lines.length,
    moves,
    toolchanges,
    layerCount: layerIndex,
    timeSec,
    slicerTotalGrams,
    slicerTotalGramsRejected,
    slicerPrimeTowerGrams,
    sourceM25Count,
    existingPauses,
    // Print-by-object: the slicer applies no pauses there, so a
    // shared-head swap cannot be planned (Kuzuri, 20 Dec).
    printByObject: /by[ _]?object/i.test(metadata["print_sequence"] || ""),
    primeTowerMm: Math.max(0, primeTowerMm),
    primeTowerMmByTool: Object.fromEntries(
      Object.entries(primeTowerMmByTool).map(([t, mm]) => [t, Math.max(0, mm)])
    ),
    tools: toolList,
    layers,
    metadata,
  };
}

/** Cumulative grams consumed by `tool` at each recorded layer point. */
export function consumptionCurve(parsed, tool, material = "PLA") {
  const info = parsed.tools?.find((t) => t.tool === tool);
  // Prefer the slicer's own gram total: scale the parsed curve so it
  // ends exactly there (shape from extrusion, total from Snorca).
  const scale = info?.slicerGrams > 0 && info.filamentMm > 0
    ? info.slicerGrams / mmToGrams(info.filamentMm, material, info.density) : 1;
  return parsed.layers.map((l) => ({
    layer: l.index,
    line: l.line,
    timeSec: l.timeSec,
    grams: mmToGrams(Math.max(0, l.cumMm[tool] || 0), material, info?.density) * scale,
  }));
}

/** Warnings a U1 owner flagged: T numbers may be remapped to
 * physical heads by Snorca/touchscreen (Fluidd reportedly does not
 * remap, and T4+ there prints from head 1), so a plan keyed to T
 * numbers must say so instead of assuming T = physical head. */
export function filamentWarnings(parsed) {
  const warnings = [];
  const used = (parsed.tools || []).filter((t) => t.used);
  if (used.length) warnings.push(
    "Tool numbers are as sliced, and T is not necessarily the physical head: Snapmaker Orca / the touchscreen may remap filaments to different heads (Fluidd reportedly does not remap). Set each filament's physical head with the head picker and verify the mapping before printing.");
  const extra = used.filter((t) => t.tool > 3);
  if (extra.length) warnings.push(
    `This file uses ${extra.map((t) => "T" + t.tool).join(", ")} beyond the U1's four heads. ` +
    `The firmware maps T4–T31 to a physical head at print start, so check each such ` +
    `filament's head in the picker (a suggested head is pre-filled when the layer spans ` +
    `allow one; unassigned filaments are warned about and not planned) and set the same ` +
    `mapping on the printer (via Fluidd, T4+ reportedly prints from head 1 instead).`);
  const unused = (parsed.tools || []).filter((t) => !t.used && t.slicerGrams === 0);
  if (unused.length) warnings.push(
    `${unused.map((t) => "T" + t.tool).join(", ")} listed at 0 g by the slicer — marked unused and excluded from the relay plan.`);
  if (parsed.printByObject) warnings.push(
    `This file is sliced print-by-object (print_sequence), where the slicer applies no ` +
    `pauses — shared-head spool swaps cannot be planned for it.`);
  if (parsed.sourceM25Count > 0) warnings.push(
    `This source file contains ${parsed.sourceM25Count} M25 command${parsed.sourceM25Count > 1 ? "s" : ""}, ` +
    `which a U1 owner reports is not safe on the U1. SpoolRelay does not add new M25, and exported ` +
    `G-code comments the existing M25 out instead of passing it through — check that pause was not intentional.`);
  return warnings;
}

/**
 * Pause point for a spool with `capacityGrams` on it.
 *
 * Curve points are cumulative consumption at the *start* of each layer
 * (plus a final end-of-print point). Capacity is exhausted during the
 * first layer whose end-of-layer consumption exceeds it — that is the
 * layer before the first curve point above capacity. (Exact equality at
 * a boundary means that layer just completes: the pause belongs before
 * the next layer, and capacity exactly covering the job needs no pause.)
 * The pause must
 * happen *before* that layer starts (pausing after it would starve its
 * tail), so this returns that layer's start line/time, plus the
 * interpolated moment inside the layer when the spool would have run
 * dry (`runoutTimeSec`, `fraction`). Null if capacity covers the job.
 */
export function runoutPoint(curve, capacityGrams) {
  if (!curve.length) return null;
  // !(x > 0), not x <= 0: a NaN capacity (bad input upstream) must
  // pause at the top, not silently read as "covers the whole job".
  if (!(capacityGrams > 0)) {
    // Empty spool: pause before the layer where consumption first
    // rises, not blindly at layer 1 — a filament that first prints
    // at layer 25 (first-use pre-extrude included) pauses before
    // layer 25 (Kuzuri, 20 Dec). NaN capacity lands here too.
    const i = curve.findIndex((pt) => pt.grams > 0);
    const start = i > 0 ? curve[i - 1] : curve[0];
    return { layer: start.layer, fraction: 0, timeSec: start.timeSec, runoutTimeSec: start.timeSec, line: start.line, startGrams: start.grams };
  }
  for (let i = 0; i < curve.length; i++) {
    if (curve[i].grams > capacityGrams) {
      if (i === 0) {
        // Already at/over capacity before layer 1 (e.g. start purge):
        // the earliest possible pause is the top of the file.
        return { layer: curve[0].layer, fraction: 0, timeSec: curve[0].timeSec, runoutTimeSec: curve[0].timeSec, line: curve[0].line, startGrams: curve[0].grams };
      }
      const start = curve[i - 1]; // start of the layer that runs dry
      const end = curve[i];       // start of next layer / end of print
      const span = end.grams - start.grams;
      const fraction = span > 0 ? Math.min(1, Math.max(0, (capacityGrams - start.grams) / span)) : 0;
      return {
        layer: start.layer,
        fraction,
        timeSec: start.timeSec,
        runoutTimeSec: start.timeSec + fraction * (end.timeSec - start.timeSec),
        line: start.line,
        startGrams: start.grams,
      };
    }
  }
  return null;
}

/** Can `spare` take over from the spool loaded on `head`? */
export function compatibility(spare, head, { strictColor = false, maxTempDeltaC = 20 } = {}) {
  const reasons = [];
  const a = MATERIALS[spare.material];
  const b = MATERIALS[head.material];
  if (!a || !b) {
    reasons.push(`unknown material ${!a ? spare.material : head.material}`);
  } else if (a.family !== b.family) {
    reasons.push(`material ${spare.material} ≠ ${head.material}`);
  }
  // A cleared Temp field arrives as 0/null/NaN = "unknown", never a
  // real 0 °C nozzle: treating it as real rejected every spare.
  const knownTemp = (t) => (Number.isFinite(t) && t > 0 ? t : null);
  const spareTemp = knownTemp(spare.tempC);
  const headTemp = knownTemp(head.tempC);
  if (spareTemp != null && headTemp != null && Math.abs(spareTemp - headTemp) > maxTempDeltaC) {
    reasons.push(`nozzle temp ${spare.tempC}°C vs ${head.tempC}°C`);
  }
  if (strictColor) {
    if (!spare.color || !head.color) reasons.push("colour unknown (strict colour mode)");
    else if (spare.color.trim().toLowerCase() !== head.color.trim().toLowerCase()) {
      reasons.push(`colour ${spare.color} ≠ ${head.color}`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Suggest a physical head (1–4) for every used filament, or null
 * when more than four print at once and no assignment exists.
 *
 * Algorithm adapted from Kuzuri's any2orca `planFilamentSwaps()`
 * (packages/core, MIT — see THIRD_PARTY_NOTICES.md), with his
 * permission (forum PM, 20 Dec 2026): take filaments by first
 * layer; the first four get a head each; each later one goes to
 * the head whose filament finished earliest, as long as it
 * finished before this one starts. We have the G-code, so first/
 * last layers are exact. One local tweak: a filament prefers its
 * identity head (T0→Head 1 …) while that head is still free, so
 * ordinary ≤4-colour files keep the mapping users expect.
 *
 * filaments: [{ tool, firstLayer, lastLayer }] (used only).
 * Returns { [tool]: headOrNull }.
 */
export function suggestHeadAssignments(filaments) {
  const spans = (filaments || []).map((f) => ({
    tool: f.tool,
    first: Number.isInteger(f.firstLayer) && f.firstLayer >= 1 ? f.firstLayer : 1,
    last: Number.isInteger(f.lastLayer) && f.lastLayer >= 1 ? f.lastLayer : Infinity,
  })).sort((a, b) => a.first - b.first || a.tool - b.tool);
  const heads = [null, null, null, null]; // head-1 -> last span on it
  const out = {};
  for (const span of spans) {
    let pick = -1;
    const identity = span.tool >= 0 && span.tool <= 3 ? span.tool : -1;
    if (identity >= 0 && heads[identity] === null) pick = identity;
    else if (heads.some((h) => h === null)) pick = heads.indexOf(null);
    else {
      // Shared head: earliest-finishing filament that ended before
      // this one starts (widest pause window), as in any2orca.
      let bestEnd = Infinity;
      heads.forEach((last, i) => {
        if (last && last.last < span.first && last.last < bestEnd) {
          bestEnd = last.last; pick = i;
        }
      });
    }
    if (pick < 0) { out[span.tool] = null; continue; }
    heads[pick] = span;
    out[span.tool] = pick + 1;
  }
  return out;
}

/**
 * Plan spare-spool relays for all heads.
 *
 * heads:  [{ tool, needGrams, remainingGrams, material, color, tempC, curve }]
 * spares: [{ id, label, grams, material, color, tempC }]
 *
 * Searches assignments of spares to heads (each spare used at most once, in
 * load order per head) minimising, in order: uncovered grams (print fails),
 * number of pauses, colour mismatches, leftover waste locked into the job.
 * A head only receives spares if it actually runs out.
 */
export function planRelay(heads, spares, options = {}) {
  const { strictColor = false } = options;
  // Firmware lengths (v2.2.0 source, not hardware-validated by us):
  // purgeMmPerSwap is the ~130 mm off the NEW spool per relay swap;
  // firstUseMm is the 20 mm pre-extrude once per filament per print;
  // unloadMm is the 30 mm off the OLD spool per swap. An explicit
  // purgeMmPerSwap of 0 is the documented opt-out and disables all
  // three allowances unless firstUseMm/unloadMm are set explicitly.
  // A non-finite or negative value must not silently drop an
  // allowance: NaN falls back to the firmware length, negative
  // clamps to 0.
  const lengthOption = (value, fallback) => Number.isFinite(value)
    ? Math.min(10000, Math.max(0, value)) : fallback;
  const purgeMmPerSwap = lengthOption(options.purgeMmPerSwap, FIRMWARE_PURGE_MM_PER_SWAP);
  const allowancesOff = options.purgeMmPerSwap === 0;
  const firstUseMm = lengthOption(options.firstUseMm,
    allowancesOff ? 0 : FIRST_USE_PRE_EXTRUDE_MM);
  const unloadMm = lengthOption(options.unloadMm,
    allowancesOff ? 0 : UNLOAD_MM_PER_SWAP);
  // T is not necessarily the physical head (firmware remaps T0–T31
  // to heads at print start): a valid picked head wins, an explicit
  // null is unassigned (T4+ until picked — warned, not planned),
  // and no picker value at all defaults T0–T3 to Heads 1–4.
  const resolveHead = (h) =>
    Number.isInteger(h.physicalHead) && h.physicalHead >= 1 && h.physicalHead <= 4
      ? h.physicalHead
      : h.physicalHead === null ? null
      : (h.tool >= 0 && h.tool <= 3 ? h.tool + 1 : null);
  // Non-finite grams must not poison the plan: NaN remaining made the
  // deficit NaN (no pause planned, feasible=false, no warning), and an
  // Infinity spare (typing 1e999 in the grams field) produced Infinity
  // waste/leftover in the UI. NaN reads as 0 (an unknown remaining is
  // an empty spool — fail-safe, pause at the top); Infinity clamps.
  const grams = (v) => (Number.isNaN(v) ? 0 : Math.min(1e6, Math.max(0, v || 0)));
  // Shared-head swaps (Kuzuri, 20 Dec): two used filaments picked
  // onto one physical head are plannable when their layer spans do
  // not overlap — the outgoing filament finishes, a pause swaps
  // the spool, the incoming one prints. Overlapping spans on one
  // head are a hard conflict (more than four filaments at once).
  // Swap cost, firmware lengths: unloadMm off the outgoing spool,
  // and the purgeMmPerSwap estimate off the incoming spool
  // (~110 mm load + 20 mm resume purge; the resume may in fact
  // come off whichever head was printing at the pause, so charging
  // it to the incoming spool is the conservative side). The
  // incoming filament's first-use pre-extrude is already in its
  // need, on top of this.
  const spanOf = (h) => ({
    first: Number.isInteger(h.firstLayer) && h.firstLayer >= 1 ? h.firstLayer : 1,
    last: Number.isInteger(h.lastLayer) && h.lastLayer >= 1 ? h.lastLayer : Infinity,
  });
  const sharedGroups = new Map();
  heads.forEach((h, i) => {
    const head = resolveHead(h);
    if (head === null || grams(h.needGrams) <= 0) return;
    if (!sharedGroups.has(head)) sharedGroups.set(head, []);
    sharedGroups.get(head).push(i);
  });
  const swapPairs = []; // { head, outIdx, inIdx, windowFirst, windowLast }
  const sharedConflicts = [];
  for (const [head, idxs] of sharedGroups) {
    if (idxs.length < 2) continue;
    const ordered = [...idxs].sort((a, b) =>
      spanOf(heads[a]).first - spanOf(heads[b]).first || heads[a].tool - heads[b].tool);
    for (let k = 1; k < ordered.length; k++) {
      const outIdx = ordered[k - 1], inIdx = ordered[k];
      const outSpan = spanOf(heads[outIdx]), inSpan = spanOf(heads[inIdx]);
      if (inSpan.first > outSpan.last && !options.printByObject) {
        swapPairs.push({ head, outIdx, inIdx,
          windowFirst: outSpan.last + 1, windowLast: inSpan.first });
      } else {
        sharedConflicts.push({ head, outTool: heads[outIdx].tool, inTool: heads[inIdx].tool,
          outLast: outSpan.last, inFirst: inSpan.first,
          printByObject: Boolean(options.printByObject) && inSpan.first > outSpan.last });
      }
    }
  }
  const sharedLoadGrams = heads.map((h, i) =>
    swapPairs.some((sp) => sp.inIdx === i)
      ? mmToGrams(purgeMmPerSwap, h.material, h.density) : 0);
  const sharedUnloadGrams = heads.map((h, i) =>
    swapPairs.some((sp) => sp.outIdx === i)
      ? mmToGrams(unloadMm, h.material, h.density) : 0);

  // First-use pre-extrude belongs on every used filament's need
  // (once per filament per print, not per swap), but it is
  // consumed at the filament's first tool change, not at layer 1
  // (Kuzuri, 20 Dec): the curve shifts only from the first point
  // where consumption has actually risen, so a layer-25 filament
  // on 0 g pauses before layer 25. Unused filaments (need 0) get
  // no pre-extrude. Shared-swap load/unload shift likewise: load
  // from the incoming filament's first consumption, unload at the
  // end of the outgoing filament's span.
  const firstUseGrams = heads.map((h) => grams(h.needGrams) > 0
    ? mmToGrams(firstUseMm, h.material, h.density) : 0);
  const needs = heads.map((h, i) => grams(h.needGrams) + firstUseGrams[i]
    + sharedLoadGrams[i] + sharedUnloadGrams[i]);
  const curves = heads.map((h, i) => {
    const raw = h.curve || [];
    const span = spanOf(h);
    return raw.map((pt, idx) => {
      let g = pt.grams;
      if (pt.grams > 0) g += firstUseGrams[i] + sharedLoadGrams[i];
      else if (sharedLoadGrams[i] && pt.layer > span.first) g += sharedLoadGrams[i];
      if (sharedUnloadGrams[i] && (pt.layer > span.last || idx === raw.length - 1)) {
        g += sharedUnloadGrams[i];
      }
      return { ...pt, grams: g };
    });
  });
  const remainings = heads.map((h) => grams(h.remainingGrams));
  const deficits = heads.map((h, i) => Math.max(0, needs[i] - remainings[i]));
  // Normalize every spare through grams(), not just non-finite ones:
  // a string "90" slipped through as-is and simulate()'s
  // startGrams + spare.grams concatenated ("0" + "90" = "090"),
  // under-crediting the spare by 80 g.
  const positive = spares
    .filter((s) => s.grams > 0)
    .map((s) => ({ ...s, grams: grams(s.grams) }));
  // Exhaustive search is capped so a long spare list cannot hang the
  // browser; anything past the cap is reported, never silently dropped.
  const usable = positive.slice(0, 10);
  const ignoredSpares = positive.slice(10);

  // candidate spares per head (compatible only), as indices into `usable`
  // Unassigned filaments get no spares: a pause prompt cannot name
  // a head nobody picked. Their deficit stays uncovered/warned.
  const candidates = heads.map((h, i) =>
    deficits[i] > 0 && resolveHead(h) !== null
      ? usable.filter((s) => compatibility(s, h, options).ok)
      : []
  );
  const candidateIdx = heads.map((h, i) =>
    deficits[i] > 0 && resolveHead(h) !== null
      ? usable.map((s, j) => j).filter((j) => compatibility(usable[j], h, options).ok)
      : []
  );

  const better = (a, b) => {
    for (let i = 0; i < a.length; i++) {
      if (Math.abs(a[i] - b[i]) > 1e-9) return a[i] < b[i];
    }
    return false;
  };

  // Exact search, memoised on (headIdx, usedSpareMask). The naive
  // head-by-head subset walk revisits the same suffix problem for every
  // way of reaching it: 4 deficit heads + 10 small compatible spares
  // took ~5.6 s (a frozen tab on every keystroke in the UI). With the
  // mask memo there are at most heads × 2^10 states, same optimum and
  // same first-found tie-breaking (subsets are still tried in spare
  // order, and a subset stops growing once the deficit is covered —
  // more spares then only add pauses and waste).

  // Simulate loading `spares` (in order) on one head. A relay pause
  // lands BEFORE the layer in which the running spool empties, so the
  // grams still on that spool at the layer start are stranded — they
  // are swapped out, not printed. Crediting the full remaining+spare
  // sum therefore overstates coverage: a spare of exactly the deficit
  // ran dry stranded-grams before the end while the plan said
  // feasible, and two spares whose pauses fell on the same line were
  // both credited although the first is replaced before printing a
  // single gram. The running spool empties at cumulative
  // startGrams + its grams; a same-line successor simply overwrites
  // that, and its pause replaces the earlier one (only the last spare
  // of a same-line cluster is ever loaded).
  const simulateOrder = (headIdx, spares) => {
    const h = heads[headIdx];
    let emptyAt = remainings[headIdx];
    const events = [];
    const loaded = [];
    // Spool being swapped OUT at the current pause (for unload
    // attribution): the loaded spool first, then each spare in
    // turn. A same-line successor replaces a never-loaded spare, so
    // the old spool (and its tail) stays the original one.
    let currentMaterial = h.material;
    let currentDensity = h.density;
    let oldSupplyAt = null;
    let oldMaterial = h.material;
    let oldDensity = h.density;
    let lastPauseLine = null;
    for (const spare of spares) {
      if (emptyAt >= needs[headIdx]) break; // covered; no swap, no unload
      const at = runoutPoint(curves[headIdx], emptyAt);
      if (!at) break; // already covered; spare never loaded
      // Unload extrudes unloadMm off the OLD spool at the swap. At a
      // layer-boundary pause the old spool still holds its stranded
      // tail (emptyAt - at.startGrams), which pays the unload first;
      // only a shortfall beyond that tail is deducted from coverage
      // (conservative: the new spool must make it up). Charging the
      // whole unload to the new spool, or moving the pause a layer
      // earlier to reserve it, would double-count the stranded tail.
      if (at.line !== lastPauseLine) {
        oldSupplyAt = emptyAt;
        oldMaterial = currentMaterial;
        oldDensity = currentDensity;
        lastPauseLine = at.line;
      }
      const unloadHeadGrams = mmToGrams(unloadMm, h.material, h.density);
      const tailGrams = Math.max(0, oldSupplyAt - at.startGrams);
      // Relay at a shared-head swap stop: the spare is loaded
      // INSTEAD of the incoming spool, so the load/resume purge
      // already reserved in this filament's need (sharedLoadGrams)
      // is the one physical purge — deducting it again from the
      // spare, plus an unload shortfall for a spool that was never
      // loaded, double-charged ~160 mm (checker, 20 Dec). The
      // outgoing spool's unload is reserved on its own need.
      const atSwapStop = sharedLoadGrams[headIdx] > 0 && events.length === 0 &&
        at.layer === spanOf(h).first;
      const unloadShortfallGrams = atSwapStop ? 0
        : Math.max(0, unloadHeadGrams - tailGrams);
      const event = {
        kind: "relay",
        tool: h.tool,
        // Carry the user-picked physical head so every label/export
        // names the head to actually load (T may be remapped).
        physicalHead: resolveHead(h),
        spareId: spare.id,
        spareLabel: spare.label,
        layer: at.layer,
        timeSec: at.timeSec,
        line: at.line,
        atGrams: at.startGrams,
        purgeMm: purgeMmPerSwap,
        // Actual grams off this (new) spare, capped at what it
        // holds; coverage/uncovered use head-equivalent grams.
        purgeGrams: Math.min(spare.grams, mmToGrams(purgeMmPerSwap, spare.material)),
        unloadMm,
        // Grams off the old spool for the unload (its own density).
        unloadGrams: mmToGrams(unloadMm, oldMaterial, oldDensity),
        unloadShortfallGrams,
      };
      if (events.length && events[events.length - 1].line === at.line) {
        events[events.length - 1] = event;
        loaded[loaded.length - 1] = spare;
      } else {
        events.push(event);
        loaded.push(spare);
      }
      // Credit the spare in head-material grams: need/curve grams
      // use the head material's density, but a denser same-family
      // spare (PLA-CF on a PLA head) yields fewer mm per gram.
      // Gram-for-gram credit called a 100 g PLA-CF spare feasible
      // for a 100 g PLA job it actually finishes 4.6 g short.
      // The firmware purge eats the first purgeMmPerSwap of the new
      // spool before printing resumes, so only the length beyond it
      // can cover the job. A spare smaller than the purge contributes
      // nothing (emptyAt stays at the pause point; a successor pauses
      // on the same line and replaces it, purging only once — the
      // replaced spare is never actually loaded). Crediting by length
      // also keeps the cross-density case right: a denser spare
      // yields fewer mm per gram, purge included. The unload
      // shortfall (old tail too small to pay the unload) is deducted
      // here; a same-line successor replaces this event, so its own
      // shortfall is recomputed against the same old spool.
      const spareMm = gramsToMm(spare.grams, spare.material);
      const usableMm = Math.max(0, spareMm - (atSwapStop ? 0 : purgeMmPerSwap));
      emptyAt = at.startGrams + mmToGrams(usableMm, h.material, h.density)
        - unloadShortfallGrams;
      currentMaterial = spare.material;
      currentDensity = null;
    }
    return {
      events,
      loaded,
      emptyAt,
      uncovered: Math.max(0, needs[headIdx] - emptyAt),
      waste: Math.max(0, emptyAt - needs[headIdx]),
    };
  };

  // Load order matters because of the stranded tail: the same two
  // spares listed small-first could both pause on the same line (the
  // small one replaced before printing a gram, plan 40 g short)
  // while big-first covered the job. The user lists spares in shelf
  // order, not load order, so feasibility must not depend on it.
  // Listed/largest-first/smallest-first was still not enough: with
  // three spares the covering order can be a middle permutation
  // none of those three tries (dummy-proved: 43 g short reported
  // where another order of the same spares was 19 g short). Try
  // every permutation up to 4 spares per head (24 orders, cheap
  // inside the subset search); larger sets keep the three heuristic
  // orders so a 10-spare list cannot freeze the UI. Keep the best
  // by the planner's own score (uncovered, pauses, colour
  // mismatches, waste) — never worse than the listed order.
  const simulate = (headIdx, spares) => {
    if (spares.length < 2) return simulateOrder(headIdx, spares);
    const h = heads[headIdx];
    const headColour = (h.color || "").trim().toLowerCase();
    const scoreOf = (sim) => [
      sim.uncovered,
      sim.events.length,
      sim.loaded.filter((s) => {
        const c = (s.color || "").trim().toLowerCase();
        return c && headColour && c !== headColour;
      }).length,
      sim.waste,
    ];
    const permutations = (arr) => arr.length < 2 ? [arr]
      : arr.flatMap((s, i) =>
          permutations([...arr.slice(0, i), ...arr.slice(i + 1)])
            .map((rest) => [s, ...rest]));
    const orders = spares.length <= 4
      ? permutations(spares)
      : [
          spares,
          [...spares].sort((a, b) => b.grams - a.grams),
          [...spares].sort((a, b) => a.grams - b.grams),
        ];
    let best = null;
    const seen = new Set();
    for (const order of orders) {
      const key = order.map((s) => usable.indexOf(s)).join(",");
      if (seen.has(key)) continue;
      seen.add(key);
      const sim = simulateOrder(headIdx, order);
      if (!best || better(scoreOf(sim), scoreOf(best))) best = sim;
    }
    return best;
  };

  const simCache = new Map();
  const simulateMask = (headIdx, mask) => {
    const key = headIdx * 1024 + mask;
    if (!simCache.has(key)) {
      simCache.set(key, simulate(headIdx,
        usable.filter((_, j) => mask & (1 << j))));
    }
    return simCache.get(key);
  };
  const memo = new Map();
  const solve = (headIdx, usedMask) => {
    if (headIdx === heads.length) return { score: [0, 0, 0, 0], assignment: [] };
    const key = headIdx * 1024 + usedMask; // usable.length <= 10
    const hit = memo.get(key);
    if (hit) return hit;
    let result;
    if (deficits[headIdx] <= 0) {
      const sub = solve(headIdx + 1, usedMask);
      result = { score: sub.score, assignment: [[], ...sub.assignment] };
    } else {
      const h = heads[headIdx];
      const pool = candidateIdx[headIdx].filter((j) => !(usedMask & (1 << j)));
      const chosen = [];
      let chosenMask = 0;
      let bestLocal = null;
      const visit = (start) => {
        const sub = solve(headIdx + 1, usedMask | chosenMask);
        const sim = simulateMask(headIdx, chosenMask);
        const colourMismatch = sim.loaded.filter((s) => {
          // Trim like compatibility() does: a spare colour typed with
          // stray spaces (" Orange ") is the same colour, and counting
          // it as a mismatch made the planner pick a wrong-colour
          // spare over the exact match to save a little waste.
          const spareColour = (s.color || "").trim().toLowerCase();
          const headColour = (h.color || "").trim().toLowerCase();
          return spareColour && headColour && spareColour !== headColour;
        }).length;
        const total = [
          sim.uncovered + sub.score[0],
          sim.events.length + sub.score[1],
          colourMismatch + sub.score[2],
          sim.waste + sub.score[3],
        ];
        if (!bestLocal || better(total, bestLocal.score)) {
          bestLocal = {
            score: total,
            assignment: [chosen.map((j) => usable[j]), ...sub.assignment],
          };
        }
        if (sim.uncovered <= 0) return; // covered; more only adds waste
        for (let i = start; i < pool.length; i++) {
          chosen.push(pool[i]);
          chosenMask |= 1 << pool[i];
          visit(i + 1);
          chosen.pop();
          chosenMask &= ~(1 << pool[i]);
        }
      };
      visit(0);
      result = bestLocal;
    }
    memo.set(key, result);
    return result;
  };
  const best = solve(0, 0);

  // Turn the winning assignment into concrete pause events. Each relay swap
  // happens when the running capacity (loaded spool + spares loaded so far)
  // is exhausted; the pause is scheduled at that layer boundary.
  const pauses = [];
  const headPlans = heads.map((h, i) => {
    const sim = simulate(i, best.assignment[i]);
    pauses.push(...sim.events);
    return {
      tool: h.tool,
      physicalHead: resolveHead(h),
      needGrams: needs[i],
      firstUseGrams: firstUseGrams[i],
      remainingGrams: remainings[i],
      deficitGrams: deficits[i],
      assignedSpares: sim.loaded,
      purgeGrams: sim.events.reduce((s, e) => s + e.purgeGrams, 0),
      suppliedGrams: Math.max(0, sim.emptyAt - remainings[i]),
      uncoveredGrams: sim.uncovered,
      leftoverGrams: sim.waste,
      firstRunout: deficits[i] > 0 ? runoutPoint(curves[i], remainings[i]) : null,
      events: sim.events,
    };
  });

  // Shared-head swap pauses: one per sequential pair, in its
  // window (after the outgoing filament's last layer, up to the
  // incoming one's first). An existing M600/PAUSE between the
  // outgoing filament's last extrusion and the incoming one's
  // first is reused (prompt only, no second pause command);
  // otherwise the pause lands before the incoming first layer.
  const existingPauses = Array.isArray(options.existingPauses) ? options.existingPauses : [];
  for (const sp of swapPairs) {
    const outH = heads[sp.outIdx], inH = heads[sp.inIdx];
    const label = inH.label || inH.color || `T${inH.tool} filament`;
    const reuse = existingPauses.find((ep) =>
      Number.isInteger(ep.line) &&
      (outH.lastExtrusionLine == null || ep.line > outH.lastExtrusionLine) &&
      (inH.firstExtrusionLine == null || ep.line < inH.firstExtrusionLine));
    const curvePt = (curves[sp.inIdx] || []).find((pt) => pt.layer === sp.windowLast)
      || (curves[sp.inIdx] || [])[0] || {};
    // Report the reused pause where it actually is in the file,
    // not at the end of the window.
    const reusePt = reuse
      ? (curves[sp.inIdx] || []).find((pt) => pt.layer === reuse.layer) : null;
    const event = {
      kind: "shared-swap",
      tool: inH.tool,
      outgoingTool: outH.tool,
      physicalHead: sp.head,
      spareLabel: label,
      layer: reuse ? reuse.layer : sp.windowLast,
      windowFirst: sp.windowFirst,
      windowLast: sp.windowLast,
      timeSec: (reusePt || curvePt).timeSec ?? 0,
      line: reuse ? reuse.line : (curvePt.line ?? 0),
      atGrams: 0,
      purgeMm: purgeMmPerSwap,
      purgeGrams: sharedLoadGrams[sp.inIdx],
      unloadMm,
      unloadGrams: sharedUnloadGrams[sp.outIdx],
      unloadShortfallGrams: 0,
      existingPause: Boolean(reuse),
    };
    // A relay pause on the same line+head supersedes the swap
    // pause: the spare is loaded instead of the incoming spool,
    // at the same stop (unload the outgoing spool first).
    const relaySameStop = pauses.find((p) =>
      p.kind === "relay" && p.layer === sp.windowLast && p.physicalHead === sp.head);
    if (relaySameStop) {
      relaySameStop.sharedSwapOutgoingTool = outH.tool;
      if (reuse) {
        // Stop at the pause already in the file and load the
        // spare there; prompt only, no second pause command.
        relaySameStop.line = event.line;
        relaySameStop.layer = event.layer;
        relaySameStop.timeSec = event.timeSec;
        relaySameStop.existingPause = true;
      }
    } else {
      pauses.push(event);
    }
  }
  // Relay pauses reuse a pause already in the file at the same
  // layer boundary, exactly as shared-head swaps do above: a
  // slicer pause added at the swap layer (Snorca writes M600
  // just after the layer marker) otherwise sat one line after
  // the inserted PAUSE, so the printer paused, the user resumed,
  // and it immediately paused again (double-PAUSE, Kuzuri PM
  // 23 Dec). The prompt moves to the existing pause's line and
  // no second pause command is written. A pause a few lines
  // before the marker is the same boundary from the other side.
  // The forward side is bounded the same way (≤3 lines): an
  // M600 deep inside the layer is NOT the boundary stop — the
  // spool would run dry long before reaching it (reviewer,
  // 23 Dec: ~44 g past empty), so the relay keeps its own
  // PAUSE at the boundary and the mid-layer pause stays a
  // separate, later stop.
  for (const p of pauses) {
    if (p.kind !== "relay" || p.existingPause) continue;
    const reuse = existingPauses.find((ep) =>
      Number.isInteger(ep.line) &&
      ((ep.layer === p.layer && ep.line >= p.line && ep.line - p.line <= 3) ||
       (ep.layer >= p.layer - 1 && ep.line < p.line && p.line - ep.line <= 3)));
    if (reuse) {
      p.line = reuse.line;
      p.existingPause = true;
      // Report the reused pause where it actually is, as the
      // shared-head swap above does — but only from data we
      // have: the pause's own layer/time if recorded, else the
      // head's consumption curve point for that layer. Never
      // invent a time the file did not give us.
      if (Number.isInteger(reuse.layer) && reuse.layer >= 1) {
        p.layer = reuse.layer;
        if (Number.isFinite(reuse.timeSec)) {
          p.timeSec = reuse.timeSec;
        } else {
          let headIdx = headPlans.findIndex((hp) => hp.events.includes(p));
          if (headIdx < 0) headIdx = heads.findIndex((h) => h.tool === p.tool);
          const reusePt = headIdx >= 0
            ? (curves[headIdx] || []).find((pt) => pt.layer === reuse.layer) : null;
          if (reusePt && Number.isFinite(reusePt.timeSec)) p.timeSec = reusePt.timeSec;
        }
      } else if (Number.isFinite(reuse.timeSec)) {
        p.timeSec = reuse.timeSec;
      }
    }
  }
  pauses.sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity)
    || (a.timeSec ?? Infinity) - (b.timeSec ?? Infinity));
  const warnings = [];
  if ((firstUseMm > 0 || unloadMm > 0 || purgeMmPerSwap > 0) &&
      headPlans.some((hp) => hp.needGrams > 0)) {
    warnings.push(
      `Firmware lengths from the U1 firmware v2.2.0 source, not yet weighed or ` +
      `hardware-validated by us: ${firstUseMm} mm first-use pre-extrude once per ` +
      `filament (included in each need), ${unloadMm} mm unload off the old spool ` +
      `per swap, and an estimated ~${purgeMmPerSwap} mm purge ` +
      `(~${mmToGrams(purgeMmPerSwap, "PLA").toFixed(2)} g PLA) off the new spool ` +
      `per swap — a spare that only just covers the deficit on paper is not ` +
      `called feasible; if your machine purges more, raise the allowance.`);
  }
  for (const hp of headPlans) {
    if (hp.physicalHead === null && hp.needGrams > 0) {
      warnings.push(
        `T${hp.tool} has no physical head picked — the firmware maps T4–T31 to a ` +
        `head at print start, so pick that head in the head picker; until then ` +
        `T${hp.tool} is not planned and no pause can name its head.`);
    }
  }
  for (const c of sharedConflicts) {
    warnings.push(c.printByObject
      ? `Head ${c.head}: T${c.outTool} and T${c.inTool} would need a shared-head swap, but ` +
        `this file is sliced print-by-object, where the slicer applies no pauses — no swap plan exists.`
      : `Head ${c.head}: T${c.outTool} (prints to layer ${c.outLast === Infinity ? "?" : c.outLast}) and ` +
        `T${c.inTool} (starts layer ${c.inFirst}) overlap, so they cannot share one head — ` +
        `more than four filaments print at once here and no swap plan exists.`);
  }
  if (swapPairs.length) {
    warnings.push(
      `Shared-head swap planned: at print start the incoming filament is not loaded yet, ` +
      `so put it on its head by hand when sending the print (the send screen matches ` +
      `filaments by the loaded spools' colours). Print-by-object files get no swap plan, ` +
      `since the slicer applies no pauses there.`);
  }
  for (const hp of headPlans) {
    if (hp.uncoveredGrams > 0.05) {
      warnings.push(
        `${hp.physicalHead ? "Head " + hp.physicalHead + " (T" + hp.tool + ")" : "T" + hp.tool} still runs out: ${hp.uncoveredGrams.toFixed(1)} g short after all compatible spares.`
      );
    }
  }
  headPlans.forEach((hp, i) => {
    if (hp.uncoveredGrams > 0.05 && sharedUnloadGrams[i] > 0 &&
        hp.uncoveredGrams <= sharedUnloadGrams[i] + 0.05 && hp.events.length === 0) {
      warnings.push(
        `${hp.physicalHead ? "Head " + hp.physicalHead + " (T" + hp.tool + ")" : "T" + hp.tool} ` +
        `covers its print; it is short only for the ${unloadMm} mm unload at the shared-head ` +
        `swap (${hp.uncoveredGrams.toFixed(2)} g) — load a slightly fuller spool or accept ` +
        `the unload may run the spool dry.`);
    }
  });
  for (const s of ignoredSpares) {
    warnings.push(`Spare "${s.label}" was not considered: only the first 10 spares are searched. Move it up the list to include it.`);
  }
  const incompatible = usable.filter(
    (s) => deficits.some((d) => d > 0) && !candidates.some((c) => c.includes(s))
  );
  for (const s of incompatible) {
    warnings.push(`Spare "${s.label}" (${s.material}) is not compatible with any head that runs out — left unused.`);
  }

  return {
    headPlans,
    pauses,
    warnings,
    totalPauses: pauses.length,
    purgeMmPerSwap,
    firstUseMm,
    unloadMm,
    purgeGrams: pauses.reduce((s, p) => s + p.purgeGrams, 0),
    sharedSwaps: swapPairs.length,
    sharedConflicts,
    uncoveredGrams: best.score[0],
    wasteGrams: best.score[3],
    feasible: best.score[0] <= 0.05 && sharedConflicts.length === 0,
  };
}

/**
 * Insert pause blocks into G-code at the recorded layer-start lines.
 * pauses: [{ tool, spareLabel, layer, line }] — inserted *before* that line,
 * so the swap happens at a clean layer boundary, never mid-extrusion.
 */
export function insertPauses(text, pauses, { command = "PAUSE" } = {}) {
  const lines = text.split(/\r?\n/);
  // Only known pause commands may be written into exported G-code, and
  // spool labels are flattened so a label can never inject extra lines
  // or comment-out the M117 prompt.
  // M25 is deliberately NOT offered: a U1 owner (Kuzuri, 18 Dec)
  // reports it is not safe on the U1. Anything unlisted falls back
  // to Klipper PAUSE rather than writing an unvetted command.
  // SpoolRelay never adds a new M25 — and an M25 already in the
  // source file is commented out on export (with a note), not
  // passed through silently. Only a bare M25 command at line start
  // (optional N-number/checksum) is touched; M117 text or comments
  // mentioning M25, and M250+, are left alone.
  const safeCommand = ["PAUSE", "M600"].includes(command) ? command : "PAUSE";
  const cleanLabel = (label) => String(label ?? "spare spool").replace(/[\r\n;]+/g, " ").replace(/\s+/g, " ").trim() || "spare spool";
  const byLine = new Map();
  for (const p of pauses) {
    // tool/layer are interpolated into the exported G-code, so they
    // must be plain integers: a string like "1\nM104 S300" would
    // otherwise inject arbitrary commands (labels/command are
    // already flattened/whitelisted above). A fractional or string
    // line would silently never match and drop the pause.
    if (!Number.isInteger(p.tool) || p.tool < 0) continue;
    if (!Number.isInteger(p.layer) || p.layer < 1) continue;
    // line == lines.length is a pause at EOF (append); beyond that is bogus.
    if (!Number.isInteger(p.line) || p.line < 0 || p.line > lines.length) continue;
    if (!byLine.has(p.line)) byLine.set(p.line, []);
    byLine.get(p.line).push(p);
  }
  const out = [];
  for (let i = 0; i <= lines.length; i++) {
    if (byLine.has(i)) {
      // One physical stop per line, however many swaps land on
      // it (two heads running out at the same layer, a relay
      // beside a shared-head swap): every prompt is written,
      // but only one pause command — a second PAUSE right after
      // the first makes the user resume straight into another
      // pause (double-PAUSE, Kuzuri PM 23 Dec). If any prompt
      // reuses a pause already in the file, or the line at the
      // insertion point is itself a PAUSE/M600, that existing
      // command is the stop and none is added.
      const group = byLine.get(i);
      // "PAUSE; comment" and host-numbered/checksummed
      // "N42 PAUSE*17" are the same stop too (the parser
      // already normalises both spellings); PAUSE_FOO is not.
      const lineIsPause = i < lines.length &&
        /^\s*(?:N\d+\s*)?(?:M600(?![\d.])|PAUSE(?:[\s;*]|$))/i.test(lines[i]);
      let commandWritten = lineIsPause || group.some((p) => p.existingPause);
      for (const p of group) {
        const writeCommand = !commandWritten;
        commandWritten = true;
        const pauseLines = p.existingPause
          ? [`; (existing pause in this window is reused)`]
          : writeCommand
            ? [safeCommand]
            : [`; (same stop as the pause above — load this spool too, then resume once)`];
        const label = cleanLabel(p.spareLabel);
        // Physical head (user-picked, T may be remapped) is what the
        // operator must load; only a plain 1–4 integer is written.
        const head = Number.isInteger(p.physicalHead) && p.physicalHead >= 1 && p.physicalHead <= 4
          ? p.physicalHead : null;
        const where = head ? `Head ${head} (T${p.tool})` : `toolhead T${p.tool}`;
        if (p.kind === "shared-swap") {
          // Two filaments share this head: unload the outgoing
          // spool, load the incoming filament's spool. When the
          // file already pauses in the swap window, only the
          // prompt is added — no second pause command.
          const outTool = Number.isInteger(p.outgoingTool) && p.outgoingTool >= 0
            ? p.outgoingTool : null;
          out.push(
            `; --- U1 SpoolRelay: shared-head swap on ${where} before layer ${p.layer} ---`,
            `; Unload T${outTool} spool from ${where}, load "${label}" (T${p.tool}), then resume.`,
            `M117 Swap ${head ? `Head ${head}` : "T" + p.tool}: load T${p.tool} ${label}`.slice(0, 60),
            ...pauseLines,
            `; --- end SpoolRelay pause ---`
          );
        } else {
          const swapNote = Number.isInteger(p.sharedSwapOutgoingTool)
            ? ` Unload the T${p.sharedSwapOutgoingTool} spool from this head first (shared-head swap).`
            : "";
          out.push(
            `; --- U1 SpoolRelay: ${where} spool relay before layer ${p.layer} ---`,
            `; Load spare spool "${label}" on ${where}, then resume.${swapNote}`,
            `M117 Relay ${head ? `Head ${head} (T${p.tool})` : "T" + p.tool}: load ${label}`.slice(0, 60),
            ...pauseLines,
            `; --- end SpoolRelay pause ---`
          );
        }
      }
    }
    if (i < lines.length) {
      const line = lines[i];
      if (/^\s*(?:N\d+\s*)?M25(?![\d.])/i.test(line)) {
        out.push(`; SpoolRelay removed source M25 (reported not safe on the U1): ${line.trim()}`);
      } else {
        out.push(line);
      }
    }
  }
  return out.join("\n");
}

export function formatDuration(sec) {
  if (!isFinite(sec) || sec == null || sec < 0) return "—";
  const totalMin = Math.round(sec / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m} min`;
  return `${h} h ${String(m).padStart(2, "0")} min`;
}
