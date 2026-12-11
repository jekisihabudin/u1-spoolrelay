// U1 SpoolRelay core logic — pure, dependency-free, testable in Node and browser.
//
// Domain model
// ------------
// A Snapmaker U1 print uses up to four toolheads (T0–T3), each fed by its own
// spool. Slicers report how much filament a job needs in total, but not *when*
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

/** Grams for a length of 1.75 mm filament. */
export function mmToGrams(mm, material = "PLA") {
  const density = (MATERIALS[material] || MATERIALS.PLA).density;
  const areaMm2 = Math.PI * (FILAMENT_DIAMETER_MM / 2) ** 2;
  return (mm * areaMm2 * density) / 1000;
}

export function gramsToMm(grams, material = "PLA") {
  const density = (MATERIALS[material] || MATERIALS.PLA).density;
  const areaMm2 = Math.PI * (FILAMENT_DIAMETER_MM / 2) ** 2;
  return (grams * 1000) / (areaMm2 * density);
}

const TOOL_RE = /^T(\d+)\b/;
const MOVE_RE = /^G[01]\b/;
const PARAM_RE = /([A-Z])(-?\d+(?:\.\d+)?)/g;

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
 * Tracks net extrusion per toolhead. Retraction/deretraction cancel out in the
 * net figure, which is what a spool actually loses. Both absolute (M82) and
 * relative (M83) extrusion are supported, including G92 E resets and
 * per-tool E positions.
 *
 * Returns cumulative consumption at every layer boundary so runout points can
 * be located by layer, plus metadata the slicer left in comments.
 */
export function parseGcode(text) {
  const lines = text.split(/\r?\n/);
  const tools = new Map(); // tool -> { netMm, ePos, changes, tempC }
  const toolState = (t) => {
    if (!tools.has(t)) tools.set(t, { netMm: 0, ePos: 0, changes: 0, tempC: null });
    return tools.get(t);
  };

  let currentTool = 0;
  let absoluteE = true;
  let pos = { x: 0, y: 0, z: 0 };
  let feedMmMin = 1500;
  let timeSec = 0;
  let layerIndex = -1;
  let inPrimeTower = false;
  let primeTowerMm = 0;
  const layers = []; // { index, z, line, timeSec, cumMm: {tool: mm} }
  const metadata = {};
  let toolchanges = 0;
  let moves = 0;

  const snapshotLayer = (lineNo) => {
    const cumMm = {};
    for (const [t, s] of tools) cumMm[t] = s.netMm;
    layers.push({ index: layerIndex, z: pos.z, line: lineNo, timeSec, cumMm });
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const semi = raw.indexOf(";");
    const code = (semi >= 0 ? raw.slice(0, semi) : raw).trim().toUpperCase();
    const comment = semi >= 0 ? raw.slice(semi + 1).trim() : "";

    if (comment) {
      const lc = comment.toUpperCase();
      if (lc.startsWith("LAYER_CHANGE") || /^LAYER[:\s]/.test(lc) || lc.startsWith("BEFORE_LAYER_CHANGE")) {
        if (layerIndex >= 0) snapshotLayer(i);
        layerIndex++;
        if (layers.length && layers[layers.length - 1].index === layerIndex) layers.pop();
        // record start of the new layer (cumulative so far)
        const cumMm = {};
        for (const [t, s] of tools) cumMm[t] = s.netMm;
        layers.push({ index: layerIndex, z: pos.z, line: i, timeSec, cumMm, start: true });
      } else if (lc.includes("TYPE:PRIME TOWER") || lc.includes("TYPE:WIPE TOWER") || lc.includes("TYPE:SKIRT/BRIM")) {
        inPrimeTower = lc.includes("TOWER");
      } else if (lc.startsWith("TYPE:")) {
        inPrimeTower = false;
      }
      // slicer metadata, e.g. "; filament used [g] = 12.3, 4.5"
      const meta = comment.match(/^([a-z_ ]+\[[a-z]+\]|[a-z_]+)\s*=\s*(.+)$/i);
      if (meta && /filament|total|estimated/i.test(meta[1])) {
        metadata[meta[1].trim().toLowerCase()] = meta[2].trim();
      }
    }
    if (!code) continue;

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
    if (code.startsWith("M82")) { absoluteE = true; continue; }
    if (code.startsWith("M83")) { absoluteE = false; continue; }
    if (code.startsWith("G92")) {
      const p = parseParams(code);
      if (p.E !== undefined) toolState(currentTool).ePos = p.E;
      if (p.X !== undefined) pos.x = p.X;
      if (p.Y !== undefined) pos.y = p.Y;
      if (p.Z !== undefined) pos.z = p.Z;
      continue;
    }
    if (/^M10[49]\b/.test(code)) {
      const p = parseParams(code);
      const t = p.T !== undefined ? Math.round(p.T) : currentTool;
      if (p.S !== undefined && p.S > 0) toolState(t).tempC = p.S;
      continue;
    }
    if (MOVE_RE.test(code)) {
      moves++;
      const p = parseParams(code);
      if (p.F !== undefined && p.F > 0) feedMmMin = p.F;
      const nx = p.X !== undefined ? p.X : pos.x;
      const ny = p.Y !== undefined ? p.Y : pos.y;
      const nz = p.Z !== undefined ? p.Z : pos.z;
      const dist = Math.hypot(nx - pos.x, ny - pos.y, nz - pos.z);
      if (dist > 0) timeSec += (dist / feedMmMin) * 60;
      pos = { x: nx, y: ny, z: nz };
      if (p.E !== undefined) {
        const s = toolState(currentTool);
        const delta = absoluteE ? p.E - s.ePos : p.E;
        if (absoluteE) s.ePos = p.E;
        s.netMm += delta;
        if (inPrimeTower && delta > 0) primeTowerMm += delta;
      }
      continue;
    }
    if (/^G[23]\b/.test(code)) {
      // arcs: approximate time from E/feed only
      const p = parseParams(code);
      if (p.F !== undefined && p.F > 0) feedMmMin = p.F;
      if (p.E !== undefined) {
        const s = toolState(currentTool);
        const delta = absoluteE ? p.E - s.ePos : p.E;
        if (absoluteE) s.ePos = p.E;
        s.netMm += delta;
      }
    }
  }
  if (layerIndex >= 0) snapshotLayer(lines.length - 1);
  if (layers.length === 0) {
    layerIndex = 0;
    snapshotLayer(0);
  }

  const toolList = [...tools.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([tool, s]) => ({
      tool,
      filamentMm: Math.max(0, s.netMm),
      changes: s.changes,
      tempC: s.tempC,
    }));

  return {
    lines: lines.length,
    moves,
    toolchanges,
    layerCount: layerIndex + 1,
    timeSec,
    primeTowerMm,
    tools: toolList,
    layers,
    metadata,
  };
}

/** Cumulative grams consumed by `tool` at each recorded layer point. */
export function consumptionCurve(parsed, tool, material = "PLA") {
  return parsed.layers.map((l) => ({
    layer: l.index,
    line: l.line,
    timeSec: l.timeSec,
    grams: mmToGrams(Math.max(0, l.cumMm[tool] || 0), material),
  }));
}

/**
 * First layer at which cumulative consumption reaches `capacityGrams`
 * (i.e. the spool runs dry during that layer), or null if it never does.
 * Interpolates inside the layer for a fractional estimate.
 */
export function runoutPoint(curve, capacityGrams) {
  if (capacityGrams <= 0) return curve.length ? { layer: curve[0].layer, fraction: 0, timeSec: curve[0].timeSec, line: curve[0].line } : null;
  for (let i = 0; i < curve.length; i++) {
    if (curve[i].grams >= capacityGrams) {
      const prev = i > 0 ? curve[i - 1] : { grams: 0, layer: curve[i].layer, timeSec: 0 };
      const span = curve[i].grams - prev.grams;
      const fraction = span > 0 ? (capacityGrams - prev.grams) / span : 0;
      return {
        layer: curve[i].layer,
        fraction,
        timeSec: prev.timeSec + fraction * (curve[i].timeSec - prev.timeSec),
        line: curve[i].line,
      };
    }
  }
  return null;
}

/** Can `spare` take over from the spool loaded on `head`? */
export function compatibility(spare, head, { strictColor = false, maxTempDeltaC = 20 } = {}) {
  const reasons = [];
  const a = MATERIALS[spare.material] || MATERIALS.PLA;
  const b = MATERIALS[head.material] || MATERIALS.PLA;
  if (a.family !== b.family) reasons.push(`material ${spare.material} ≠ ${head.material}`);
  if (spare.tempC != null && head.tempC != null && Math.abs(spare.tempC - head.tempC) > maxTempDeltaC) {
    reasons.push(`nozzle temp ${spare.tempC}°C vs ${head.tempC}°C`);
  }
  if (strictColor && spare.color && head.color && spare.color.toLowerCase() !== head.color.toLowerCase()) {
    reasons.push(`colour ${spare.color} ≠ ${head.color}`);
  }
  return { ok: reasons.length === 0, reasons };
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
  const deficits = heads.map((h) => Math.max(0, h.needGrams - h.remainingGrams));
  const usable = spares.filter((s) => s.grams > 0).slice(0, 10);

  // candidate spares per head (compatible only)
  const candidates = heads.map((h, i) =>
    deficits[i] > 0
      ? usable.filter((s) => compatibility(s, h, options).ok)
      : []
  );

  let best = null;
  const assignment = heads.map(() => []); // headIdx -> [spare,...] in order
  const used = new Set();

  const score = () => {
    let uncovered = 0, pauses = 0, waste = 0, colourMismatch = 0;
    heads.forEach((h, i) => {
      if (deficits[i] <= 0) return;
      const supplied = assignment[i].reduce((sum, s) => sum + s.grams, 0);
      uncovered += Math.max(0, deficits[i] - supplied);
      pauses += assignment[i].length;
      waste += Math.max(0, supplied - deficits[i]);
      colourMismatch += assignment[i].filter(
        (s) => s.color && h.color && s.color.toLowerCase() !== h.color.toLowerCase()
      ).length;
    });
    return [uncovered, pauses, colourMismatch, waste];
  };
  const better = (a, b) => {
    for (let i = 0; i < a.length; i++) {
      if (Math.abs(a[i] - b[i]) > 1e-9) return a[i] < b[i];
    }
    return false;
  };

  // Depth-first over heads; for each head try every subset (in spare order)
  // of its compatible, still-unused spares that is not obviously wasteful:
  // stop extending a subset once the deficit is covered.
  const dfsHead = (headIdx) => {
    if (headIdx === heads.length) {
      const s = score();
      if (!best || better(s, best.score)) {
        best = { score: s, assignment: assignment.map((a) => [...a]) };
      }
      return;
    }
    if (deficits[headIdx] <= 0) { dfsHead(headIdx + 1); return; }
    const pool = candidates[headIdx].filter((s) => !used.has(s.id));
    const chosen = [];
    const dfsSubset = (start, supplied) => {
      assignment[headIdx] = [...chosen];
      dfsHead(headIdx + 1);
      if (supplied >= deficits[headIdx]) return; // covered; more only adds waste
      for (let i = start; i < pool.length; i++) {
        const s = pool[i];
        if (used.has(s.id)) continue;
        used.add(s.id);
        chosen.push(s);
        dfsSubset(i + 1, supplied + s.grams);
        chosen.pop();
        used.delete(s.id);
      }
    };
    dfsSubset(0, 0);
    assignment[headIdx] = [];
  };
  dfsHead(0);

  // Turn the winning assignment into concrete pause events. Each relay swap
  // happens when the running capacity (loaded spool + spares loaded so far)
  // is exhausted; the pause is scheduled at that layer boundary.
  const pauses = [];
  const headPlans = heads.map((h, i) => {
    const assigned = best.assignment[i];
    let capacity = h.remainingGrams;
    const events = [];
    for (const spare of assigned) {
      const at = runoutPoint(h.curve, capacity);
      const event = {
        tool: h.tool,
        spareId: spare.id,
        spareLabel: spare.label,
        layer: at ? at.layer : null,
        timeSec: at ? at.timeSec : null,
        line: at ? at.line : null,
        atGrams: capacity,
      };
      events.push(event);
      pauses.push(event);
      capacity += spare.grams;
    }
    const supplied = assigned.reduce((sum, s) => sum + s.grams, 0);
    return {
      tool: h.tool,
      needGrams: h.needGrams,
      remainingGrams: h.remainingGrams,
      deficitGrams: deficits[i],
      assignedSpares: assigned,
      suppliedGrams: supplied,
      uncoveredGrams: Math.max(0, deficits[i] - supplied),
      leftoverGrams: Math.max(0, h.remainingGrams + supplied - h.needGrams),
      firstRunout: deficits[i] > 0 ? runoutPoint(h.curve, h.remainingGrams) : null,
      events,
    };
  });

  pauses.sort((a, b) => (a.timeSec ?? Infinity) - (b.timeSec ?? Infinity));
  const warnings = [];
  for (const hp of headPlans) {
    if (hp.uncoveredGrams > 0.05) {
      warnings.push(
        `T${hp.tool} still runs out: ${hp.uncoveredGrams.toFixed(1)} g short after all compatible spares.`
      );
    }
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
    uncoveredGrams: best.score[0],
    wasteGrams: best.score[3],
    feasible: best.score[0] <= 0.05,
  };
}

/**
 * Insert pause blocks into G-code at the recorded layer-start lines.
 * pauses: [{ tool, spareLabel, layer, line }] — inserted *before* that line,
 * so the swap happens at a clean layer boundary, never mid-extrusion.
 */
export function insertPauses(text, pauses, { command = "PAUSE" } = {}) {
  const lines = text.split(/\r?\n/);
  const byLine = new Map();
  for (const p of pauses) {
    if (p.line == null) continue;
    if (!byLine.has(p.line)) byLine.set(p.line, []);
    byLine.get(p.line).push(p);
  }
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (byLine.has(i)) {
      for (const p of byLine.get(i)) {
        out.push(
          `; --- U1 SpoolRelay: T${p.tool} spool relay at layer ${p.layer} ---`,
          `; Load spare spool "${p.spareLabel}" on toolhead T${p.tool}, then resume.`,
          `M117 Relay T${p.tool}: load ${p.spareLabel}`.slice(0, 60),
          command,
          `; --- end SpoolRelay pause ---`
        );
      }
    }
    out.push(lines[i]);
  }
  return out.join("\n");
}

export function formatDuration(sec) {
  if (!isFinite(sec) || sec == null) return "—";
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  if (h === 0) return `${m} min`;
  return `${h} h ${String(m).padStart(2, "0")} min`;
}
