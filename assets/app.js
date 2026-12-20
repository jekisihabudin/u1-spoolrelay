import {
  MATERIALS, parseGcode, consumptionCurve, planRelay, insertPauses,
  mmToGrams, gramsToMm, formatDuration, filamentWarnings, suggestHeadAssignments,
} from "./core.js";

const TOOL_COLORS = ["#38bdf8", "#fb923c", "#2dd4bf", "#e7e5e4"];
// Kuzuri polish: T0–T3 indicators use the filament hex from the file
// (e.g. #FFFFFF white, #FEC600 yellow, #000000 black), not fixed
// blue/orange/teal/white. Non-hex colour names keep the fallback.
function toolColor(head) {
  const c = String(head?.color || "").trim();
  const m = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return TOOL_COLORS[head?.tool] || "#9db0d4";
  const hex = m[1].length === 3 ? [...m[1]].map((x) => x + x).join("") : m[1];
  return "#" + hex.toUpperCase();
}
function tagTextColor(hex) {
  const n = parseInt(hex.slice(1), 16);
  const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const lum = 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  // Pick whichever of dark/white text contrasts more (WCAG).
  return (lum + 0.05) / 0.055 > 1.05 / (lum + 0.05) ? "#0b1220" : "#ffffff";
}
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// T is not necessarily the physical head (Snorca/touchscreen remap):
// every operator-facing label names the picked head first.
const headLabel = (tool, physicalHead) =>
  physicalHead >= 1 && physicalHead <= 4 ? `Head ${physicalHead} (T${tool})` : `T${tool}`;

const state = {
  fileName: "sample-4color-dragon-egg.gcode",
  gcodeText: "",
  parsed: null,
  heads: [
    { tool: 0, physicalHead: 1, remainingGrams: 260, material: "PLA", color: "Charcoal", tempC: 210 },
    { tool: 1, physicalHead: 2, remainingGrams: 38, material: "PLA", color: "Sunset Orange", tempC: 215 },
    { tool: 2, physicalHead: 3, remainingGrams: 90, material: "PLA", color: "Teal", tempC: 210 },
    { tool: 3, physicalHead: 4, remainingGrams: 14, material: "PLA", color: "Ivory", tempC: 205 },
  ],
  spares: [
    { id: "s1", label: "Orange leftover", grams: 45, material: "PLA", color: "Sunset Orange", tempC: 215 },
    { id: "s2", label: "Ivory leftover", grams: 30, material: "PLA", color: "Ivory", tempC: 205 },
    { id: "s3", label: "Red PLA (nearly empty)", grams: 18, material: "PLA", color: "Red", tempC: 210 },
    { id: "s4", label: "Black PETG 500 g", grams: 500, material: "PETG", color: "Black", tempC: 245 },
  ],
  plan: null,
  spareSeq: 5,
};

// ---------- demo G-code (same recipe as tools/make-samples.mjs) ----------
function demoGcode(kind) {
  const cfg = kind === "2color"
    ? { layers: 48, targets: [44, 15], profiles: [(f) => 1.1 - 0.4 * f, (f) => (f < 0.7 ? 0.08 : 2.2)] }
    : { layers: 140, targets: [196, 58, 37, 24], profiles: [
        (f) => 1.15 - 0.5 * f,
        (f) => (f < 0.12 ? 0.15 : Math.sin(f * Math.PI) * 1.4),
        (f) => (f < 0.35 ? 0.1 : f * 1.3),
        (f) => (f < 0.62 ? 0 : (f - 0.62) * 3.2),
      ] };
  const temps = [210, 215, 210, 205];
  const out = ["; synthetic SpoolRelay demo (Orca-style structure; not a printable slice)",
    "; printer_model = Snapmaker U1", "M83 ; relative extrusion",
    ...cfg.targets.map((_, t) => `M104 S${temps[t]} T${t}`),
    "M140 S60", "G28", "G1 Z0.2 F1200"];
  const perLayer = cfg.targets.map((g, t) => {
    const w = Array.from({ length: cfg.layers }, (_, l) => cfg.profiles[t](l / cfg.layers));
    const sum = w.reduce((a, b) => a + b, 0);
    return w.map((x) => (x / sum) * gramsToMm(g, "PLA"));
  });
  let current = -1;
  for (let l = 0; l < cfg.layers; l++) {
    const z = (0.2 * (l + 1)).toFixed(2);
    out.push(";LAYER_CHANGE", `;Z:${z}`, `G1 Z${z} F1200`);
    for (let t = 0; t < cfg.targets.length; t++) {
      const mm = perLayer[t][l];
      if (mm < 2) continue;
      if (t !== current) {
        if (current >= 0) out.push("G1 E-0.8 F1800 ; retract for tool change");
        out.push(`T${t} ; tool change`, ";TYPE:Prime tower",
          `G1 X${18 + t * 4} Y18 F9000`, `G1 X${34 + t * 4} Y18 E${(6 + (l % 5)).toFixed(3)} F1800`,
          ";TYPE:Inner wall", "G1 E0.8 F1800 ; deretract");
        current = t;
      }
      const lines = 14, per = mm / lines, x0 = 45 + t * 42, x1 = x0 + 38;
      const yb = 45 + ((l * 7 + t * 31) % 150);
      out.push(`G1 X${x0} Y${yb} F9000`);
      for (let k = 0; k < lines; k++) {
        out.push(`G1 X${(k % 2 ? x0 : x1).toFixed(1)} Y${(yb + k * 1.6).toFixed(1)} E${per.toFixed(4)} F${4200 + (k % 4) * 600}`);
      }
    }
  }
  out.push("M104 S0", "M140 S0", "M84 ; motors off");
  return out.join("\n") + "\n";
}

// ---------- controls ----------
function materialOptions(selected) {
  return Object.keys(MATERIALS).map((m) =>
    `<option ${m === selected ? "selected" : ""}>${m}</option>`).join("");
}

function renderHeads() {
  // Only filaments the print uses get a row (Kuzuri, 20 Dec): a
  // file can list 10 filaments with 5 used, and unused T0–T3 rows
  // at 0 g buried the real ones. Skipped filaments are named in
  // one line under the list instead.
  $("heads").innerHTML = state.heads.map((h) => `
    <div class="head-row">
      <div class="head-tag" data-tag="${h.tool}" style="background:${toolColor(h)};color:${tagTextColor(toolColor(h))}">${headLabel(h.tool, h.physicalHead)}</div>
      <div class="mini-grid">
        <label>Colour<input data-head="${h.tool}" data-field="color" value="${esc(h.color)}"></label>
        <label>Material<select data-head="${h.tool}" data-field="material">${materialOptions(h.material)}</select></label>
        <label>Physical head<select data-head="${h.tool}" data-field="physicalHead"><option value="" ${h.physicalHead === null ? "selected" : ""}>Unassigned</option>${[1,2,3,4].map((n) => `<option value="${n}" ${n === h.physicalHead ? "selected" : ""}>Head ${n}</option>`).join("")}</select></label>
        <label>Left on its spool (g)<input type="number" min="0" step="1" data-head="${h.tool}" data-field="remainingGrams" value="${h.remainingGrams}"></label>
      </div>
    </div>`).join("") +
    (state.skippedTools?.length
      ? `<p class="hint skipped">Skipped unused filaments: ${state.skippedTools.map((t) => "T" + t).join(", ")} (0 g in this G-code).</p>`
      : "");
  document.querySelectorAll("[data-head]").forEach((el) => {
    el.addEventListener("input", () => {
      const h = state.heads.find((x) => x.tool === Number(el.dataset.head));
      const f = el.dataset.field;
      h[f] = f === "remainingGrams" ? Math.max(0, Number(el.value) || 0)
        : f === "physicalHead" ? (el.value === "" ? null : Number(el.value)) : el.value;
      if (f === "color" || f === "physicalHead") {
        const tag = document.querySelector(`[data-tag="${h.tool}"]`);
        if (tag) {
          tag.style.background = toolColor(h);
          tag.style.color = tagTextColor(toolColor(h));
          tag.textContent = headLabel(h.tool, h.physicalHead);
        }
      }
      update();
    });
  });
}

function renderSpares() {
  $("spares").innerHTML = state.spares.map((s) => `
    <div class="spare-row">
      <div class="mini-grid">
        <label>Label<input data-spare="${s.id}" data-field="label" value="${esc(s.label)}"></label>
        <label>Material<select data-spare="${s.id}" data-field="material">${materialOptions(s.material)}</select></label>
        <label>Colour<input data-spare="${s.id}" data-field="color" value="${esc(s.color)}"></label>
        <label>Temp °C<input type="number" data-spare="${s.id}" data-field="tempC" value="${s.tempC ?? ""}" placeholder="unknown"></label>
      </div>
      <label>Grams<input type="number" min="0" step="1" data-spare="${s.id}" data-field="grams" value="${s.grams}"></label>
      <button class="icon-btn" data-remove="${s.id}" title="Remove spare" aria-label="Remove ${esc(s.label)}">✕</button>
    </div>`).join("");
  document.querySelectorAll("[data-spare]").forEach((el) => {
    el.addEventListener("input", () => {
      const s = state.spares.find((x) => x.id === el.dataset.spare);
      const f = el.dataset.field;
      // Cleared Temp = unknown (null), not 0 °C: 0 made compatibility
      // reject the spare against any real head temperature.
      s[f] = f === "tempC"
        ? (el.value.trim() === "" || !(Number(el.value) > 0) ? null : Number(el.value))
        : f === "grams" ? Math.max(0, Number(el.value) || 0) : el.value;
      update();
    });
  });
  document.querySelectorAll("[data-remove]").forEach((el) => {
    el.addEventListener("click", () => {
      state.spares = state.spares.filter((s) => s.id !== el.dataset.remove);
      renderSpares(); update();
    });
  });
}

// ---------- results ----------
function buildHeads() {
  return state.heads.map((h) => {
    const toolInfo = state.parsed.tools.find((t) => t.tool === h.tool);
    // Slicer grams win over assumed density (Kuzuri: 1.41 g, not 1.3 g);
    // a filament the slicer lists at 0 g is unused — no relay for it.
    const needGrams = !toolInfo || toolInfo.used === false ? 0
      : toolInfo.slicerGrams > 0 ? toolInfo.slicerGrams
      : mmToGrams(toolInfo.filamentMm, h.material, toolInfo.density);
    // Compatibility must use the temperature the file was sliced at,
    // not the demo defaults. Head temp is not editable in the UI, so
    // when the file carries no M104/M109 for this head the honest
    // value is unknown (null skips the temp check), not a stale demo
    // default that could reject a compatible spare.
    const tempC = toolInfo ? toolInfo.tempC : h.tempC;
    return { ...h, tempC, needGrams, density: toolInfo?.density ?? null,
      firstLayer: toolInfo?.firstLayer ?? null, lastLayer: toolInfo?.lastLayer ?? null,
      firstExtrusionLine: toolInfo?.firstExtrusionLine ?? null,
      lastExtrusionLine: toolInfo?.lastExtrusionLine ?? null,
      curve: consumptionCurve(state.parsed, h.tool, h.material) };
  });
}

function chartSvg(heads, plan) {
  const W = 720, H = 300, padL = 46, padR = 14, padT = 14, padB = 34;
  const maxLayer = Math.max(1, state.parsed.layerCount);
  const maxG = Math.max(10, ...heads.map((h) => h.needGrams)) * 1.12;
  const x = (layer) => padL + (layer / maxLayer) * (W - padL - padR);
  const y = (g) => H - padB - (g / maxG) * (H - padT - padB);
  let svg = `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">`;
  for (let i = 0; i <= 4; i++) {
    const g = (maxG / 4) * i;
    svg += `<line x1="${padL}" x2="${W - padR}" y1="${y(g)}" y2="${y(g)}" stroke="#24365c"/>` +
      `<text x="${padL - 6}" y="${y(g) + 4}" fill="#9db0d4" font-size="11" text-anchor="end">${g.toFixed(0)}g</text>`;
  }
  svg += `<text x="${W - padR}" y="${H - 8}" fill="#9db0d4" font-size="11" text-anchor="end">layer ${maxLayer}</text>`;
  for (const h of heads) {
    if (h.needGrams <= 0.05) continue;
    const pts = h.curve.filter((_, i) => i % 2 === 0 || i === h.curve.length - 1)
      .map((p) => `${x(p.layer).toFixed(1)},${y(p.grams).toFixed(1)}`).join(" ");
    svg += `<polyline points="${pts}" fill="none" stroke="#e8eefc" stroke-opacity=".45" stroke-width="4.6"/>` +
      `<polyline points="${pts}" fill="none" stroke="${toolColor(h)}" stroke-width="2.4"/>`;
    if (h.remainingGrams < h.needGrams) {
      svg += `<line x1="${padL}" x2="${W - padR}" y1="${y(h.remainingGrams)}" y2="${y(h.remainingGrams)}" stroke="#e8eefc" stroke-opacity=".45" stroke-width="3.4" stroke-dasharray="5 5"/>` +
        `<line x1="${padL}" x2="${W - padR}" y1="${y(h.remainingGrams)}" y2="${y(h.remainingGrams)}" stroke="${toolColor(h)}" stroke-dasharray="5 5" opacity=".9"/>`;
    }
  }
  for (const p of plan.pauses) {
    if (p.layer == null) continue;
    svg += `<circle cx="${x(p.layer)}" cy="${y(p.atGrams)}" r="6" fill="#f59e0b" stroke="#0b1220" stroke-width="2">` +
      `<title>${headLabel(p.tool, p.physicalHead)} relay before layer ${p.layer}: load ${esc(p.spareLabel)}</title></circle>`;
  }
  return svg + "</svg>";
}

function update() {
  if (!state.parsed) return;
  const heads = buildHeads();
  // Empty purge field (mid-retype) must not read as 0 = no allowance:
  // pass NaN so the core falls back to the firmware v2.2.0 lengths.
  // Only an explicit 0 disables all firmware allowances.
  const purgeRaw = String($("opt-purge").value ?? "").trim();
  const plan = planRelay(heads, state.spares, { strictColor: $("opt-strict-color").checked, purgeMmPerSwap: purgeRaw === "" ? NaN : Number(purgeRaw), existingPauses: state.parsed.existingPauses || [], printByObject: Boolean(state.parsed.printByObject) });
  state.plan = plan;
  state.currentHeads = heads;
  const price = Math.max(0, Number($("opt-price").value) || 0);
  const totalG = heads.reduce((s, h) => s + h.needGrams, 0);
  // Displayed total must be the whole job, not just T0–T3: Kuzuri's
  // 5-colour file read 2.4 g where the slicer says 2.87 g because
  // T4 was left out. Every used filament now has a row (T4+ included,
  // assigned or not), so totalG is already whole-job; prefer the
  // slicer footer total when present and consistent.
  const extraG = heads.filter((h) => h.tool > 3)
    .reduce((sum, h) => sum + h.needGrams, 0);
  const t0t3G = totalG - extraG;
  // Footer total is preferred, but not blindly: core already drops
  // a total inconsistent with the per-filament sum (either
  // direction, keeping it in slicerTotalGramsRejected); here a
  // total far from the planned+extra sum in either direction
  // (stale trailer) falls back to the parsed sum with a warning
  // instead of misstating the job. The planned sum is an estimate
  // (assumed densities where the footer gives none), so this
  // window is wider than core's footer-vs-footer bound:
  // max(0.1 g, 5% of the planned sum) each way.
  const plannedTotalG = totalG;
  const footerTotalG = state.parsed.slicerTotalGrams;
  const rejectedFooterTotalG = state.parsed.slicerTotalGramsRejected ?? null;
  const perFilamentSumG = state.parsed.tools
    .reduce((sum, t) => sum + (t.slicerGrams || 0), 0);
  const footerToleranceG = Math.max(0.1, plannedTotalG * 0.05);
  const footerTotalTrusted = footerTotalG !== null && footerTotalG !== undefined &&
    footerTotalG >= plannedTotalG - footerToleranceG &&
    footerTotalG <= plannedTotalG + footerToleranceG + 1e-9;
  state.footerTotalDistrusted = rejectedFooterTotalG !== null ||
    (footerTotalG !== null && footerTotalG !== undefined && !footerTotalTrusted);
  const displayTotalG = footerTotalTrusted ? footerTotalG : plannedTotalG;
  // Explicit footer prime 0 is data, not absence. Normally Snorca
  // trailers carry no prime key, so this is the parsed segment sum
  // (labelled as an estimate, unproven vs the slicer's figure).
  const primeFromFooter = state.parsed.slicerPrimeTowerGrams !== null &&
    state.parsed.slicerPrimeTowerGrams !== undefined;
  const primeG = primeFromFooter
    ? state.parsed.slicerPrimeTowerGrams
    : Object.entries(state.parsed.primeTowerMmByTool || {})
        .reduce((sum, [t, mm]) => sum + mmToGrams(mm, heads.find((h) => h.tool === Number(t))?.material || "PLA", state.parsed.tools.find((x) => x.tool === Number(t))?.density), 0);

  $("job-stats").innerHTML = [
    ["File", state.fileName],
    ["Layers", state.parsed.layerCount],
    ["Tool changes", state.parsed.toolchanges],
    ["Est. print time", formatDuration(state.parsed.timeSec)],
    ["Filament total", `${displayTotalG.toFixed(2)} g${extraG > 0 ? ` (incl. T4+; T0–T3 ${t0t3G.toFixed(2)} g)` : ""}`],
    [primeFromFooter ? "Prime tower (slicer footer)" : "Prime tower (parsed est.)", `${primeG.toFixed(2)} g`],
    ["Filament cost", price ? `$${(displayTotalG / 1000 * price).toFixed(2)}` : "—"],
  ].map(([k, v]) => `<div class="stat"><b>${esc(v)}</b>${k}</div>`).join("");

  // T4+ filaments are real filaments the firmware maps to a head
  // at print start: assigned ones are planned like any other;
  // unassigned used ones are warned about, never planned, and must
  // never let a feasible-looking plan read as "can finish".
  const extraTools = heads.filter((h) => h.tool > 3 && h.needGrams > 0);
  state.extraTools = extraTools;
  const unassigned = heads.filter((h) => h.needGrams > 0 && h.physicalHead === null);
  state.unassignedTools = unassigned;
  const unassignedLabel = unassigned.map((h) => "T" + h.tool).join(", ");
  const noExtrusion = totalG <= 0.05;
  // Every export (G-code, job sheet, copy) checks these reasons, so
  // the alert always names the actual blocker.
  state.exportBlockReasons = [
    ...(noExtrusion ? ["No extrusion in the loaded file — nothing to export."] : []),
    ...(unassigned.length ? [`${unassignedLabel} ${unassigned.length > 1 ? "have" : "has"} no physical head picked — pick the head the firmware maps ${unassigned.length > 1 ? "them" : "it"} to before exporting.`] : []),
  ];
  state.planValid = state.exportBlockReasons.length === 0;
  const firstPause = plan.pauses[0];
  $("verdict").className = plan.feasible && !noExtrusion && !unassigned.length ? "good" : "bad";
  $("verdict").innerHTML = noExtrusion
    ? `<b>⚠️ No extrusion found in this file.</b> It may not be sliced G-code
       (or it is binary G-code). Load a text .gcode file sliced for the U1.`
    : unassigned.length
    ? `<b>⚠️ ${unassignedLabel} ${unassigned.length > 1 ? "have" : "has"} no physical head picked, so ${unassigned.length > 1 ? "they are" : "it is"} NOT covered by this plan.</b>
       The firmware maps T4–T31 to a head at print start — pick that head in the
       head picker (and enter the grams left on that spool) and ${unassignedLabel}
       will be planned like any other filament. Until then this plan does
       <strong>not</strong> prove the print can finish.`
    : plan.totalPauses === 0 && plan.feasible
    ? `<b>✅ No relays needed.</b> Every loaded spool covers this job with room to spare.`
    : plan.feasible
      ? `<b>✅ This print can finish — with ${plan.totalPauses} planned relay${plan.totalPauses > 1 ? "s" : ""}.</b>
         First swap: <strong>${headLabel(firstPause.tool, firstPause.physicalHead)}</strong> before <strong>layer ${firstPause.layer}</strong>
         (~${formatDuration(firstPause.timeSec)} in), load “${esc(firstPause.spareLabel)}”.
         Export the pause-ready G-code below and the printer will ask you at exactly the right layer.`
      : `<b>⚠️ This print cannot finish with the spools listed.</b>
         ${plan.uncoveredGrams.toFixed(1)} g short after every compatible spare.
         Add a spare spool (same material family) or load a fuller spool before starting.`;

  $("head-cards").innerHTML = `<div class="head-cards">` + plan.headPlans.map((hp) => {
    const h = heads.find((x) => x.tool === hp.tool);
    const need = Math.max(hp.needGrams, 0.01);
    const loadedPct = Math.min(100, (hp.remainingGrams / need) * 100);
    const sparePct = Math.min(100 - loadedPct, (hp.suppliedGrams / need) * 100);
    const status = hp.physicalHead === null && hp.needGrams > 0
      ? "⚠️ No head picked — not planned, not covered"
      : hp.needGrams <= 0.05 ? "Not used in this job"
      : hp.deficitGrams <= 0 ? `✅ Covers it · ${hp.leftoverGrams.toFixed(0)} g left after`
      : hp.uncoveredGrams > 0.05 ? `⛔ Runs dry during layer ${hp.firstRunout?.layer ?? "?"} · ${hp.uncoveredGrams.toFixed(1)} g short`
      : `🔁 Runs dry during layer ${hp.firstRunout?.layer ?? "?"} · relay pauses before it`;
    return `<div class="card"><h4><span class="dot" style="background:${toolColor(h)}"></span>${headLabel(hp.tool, hp.physicalHead)} · ${esc(h.color)}</h4>
      <div class="bar"><i style="width:${loadedPct}%;background:${toolColor(h)}"></i><i style="width:${sparePct}%;background:#f59e0b"></i></div>
      <p>Needs <b>${hp.needGrams.toFixed(1)} g</b>${hp.firstUseGrams ? ` (incl. first-use pre-extrude)` : ""} · loaded <b>${hp.remainingGrams.toFixed(0)} g</b>${hp.suppliedGrams ? ` · spares <b>+${hp.suppliedGrams.toFixed(0)} g net</b>` : ""}</p>
      <p>${status}</p></div>`;
  }).join("") + `</div>`;

  $("chart").innerHTML = chartSvg(heads, plan);
  $("legend").innerHTML = heads.filter((h) => h.needGrams > 0.05).map((h) =>
    `<span><span class="dot" style="background:${toolColor(h)}"></span>${headLabel(h.tool, h.physicalHead)} ${esc(h.color)} (${h.needGrams.toFixed(1)} g)</span>`).join("") +
    (plan.pauses.length ? `<span><span class="dot" style="background:#f59e0b"></span>relay pause</span>` : "");

  $("pause-table").innerHTML = plan.pauses.length
    ? `<table><thead><tr><th>#</th><th>When</th><th>Head</th><th>Load this spool</th><th>Consumed by then</th><th>Est. purge (new spool)</th></tr></thead><tbody>` +
      plan.pauses.map((p, i) => `<tr><td>${i + 1}</td><td>Before layer <b>${p.layer}</b> · ~${formatDuration(p.timeSec)} in</td>
        <td><span class="dot" style="background:${toolColor(heads.find((h) => h.tool === p.tool))}"></span>${headLabel(p.tool, p.physicalHead)}</td>
        <td>${esc(p.spareLabel)}</td><td>${p.atGrams.toFixed(1)} g</td><td>~${p.purgeGrams.toFixed(2)} g</td></tr>`).join("") + `</tbody></table>`
    : `<p class="hint">No pauses required for this job with the current spools.</p>`;

  const allWarnings = [...plan.warnings, ...filamentWarnings(state.parsed)];
  if (rejectedFooterTotalG !== null) {
    // A rejected 0 g total contradicts the extrusion itself, not
    // (only) the per-filament sum, which may also read 0/absent.
    allWarnings.push(rejectedFooterTotalG === 0
      ? `Slicer footer total (0.00 g) contradicts the extrusion in this file, so it was ignored and the parsed sum (${plannedTotalG.toFixed(2)} g) is shown instead.`
      : `Slicer footer total (${rejectedFooterTotalG.toFixed(2)} g) is inconsistent with the per-filament sum (${perFilamentSumG.toFixed(2)} g), so it was ignored and the parsed sum (${plannedTotalG.toFixed(2)} g) is shown instead.`);
  } else if (state.footerTotalDistrusted) {
    const direction = footerTotalG < plannedTotalG ? "below" : "above";
    allWarnings.push(`Slicer footer total (${footerTotalG.toFixed(2)} g) is ${direction} the planned filament sum (${plannedTotalG.toFixed(2)} g), so it was ignored and the parsed sum is shown instead.`);
  }
  // Two filaments on one head are fine when their layer spans do
  // not overlap (shared-head swap, Kuzuri 20 Dec); overlapping
  // spans cannot load at once, however small the filament, so
  // that blocks every export until the picker is fixed.
  state.sharedConflicts = plan.sharedConflicts || [];
  if (state.sharedConflicts.length) {
    const names = state.sharedConflicts.map((c) => `Head ${c.head} (T${c.outTool} + T${c.inTool})`).join(", ");
    state.exportBlockReasons.push(
      `Filaments picked for the same physical head overlap in layers (${names}) — fix the head picker before exporting.`);
    state.planValid = false;
    $("verdict").className = "bad";
    $("verdict").innerHTML = `<b>⚠️ Filaments on the same physical head overlap in layers (${names}).</b>
       They print at the same heights, so no spool swap can separate them — fix the head picker before trusting or exporting this plan.`;
  }
  if (unassigned.length) {
    allWarnings.push(`${unassignedLabel} unassigned — pick a physical head for ${unassigned.length > 1 ? "each" : "it"} in the head picker; unassigned filaments are not planned and exports are blocked.`);
  }
  $("warnings").innerHTML = allWarnings.length
    ? `<div class="warn">${allWarnings.map(esc).join("<br>")}</div>` : "";
}

function loadGcode(name, text) {
  state.fileName = name;
  state.gcodeText = text;
  state.parsed = parseGcode(text);
  // One row per USED filament (Kuzuri, 20 Dec): unused filaments
  // are hidden and named in one skipped line. Colours/materials
  // come from the file's settings block, not demo defaults;
  // remaining grams carry over by tool, but head mapping is
  // per-file and resets to a suggestion from the layer spans
  // (shared heads included); filaments no head can take start
  // unassigned — warned, not planned, export blocked.
  const previous = new Map(state.heads.map((h) => [h.tool, h]));
  const usedTools = state.parsed.tools.filter((t) => t.used);
  state.skippedTools = state.parsed.tools.filter((t) => !t.used).map((t) => t.tool);
  const suggested = suggestHeadAssignments(usedTools);
  state.heads = usedTools.map((info) => {
    const tool = info.tool;
    const prev = previous.get(tool);
    return {
      tool,
      physicalHead: suggested[tool] ?? null,
      remainingGrams: prev?.remainingGrams ?? 0,
      material: info?.materialType && MATERIALS[info.materialType]
        ? info.materialType : prev?.material || "PLA",
      color: info?.color || prev?.color || "",
      tempC: prev?.tempC ?? 210,
    };
  });
  renderHeads();
  update();
}

// ---------- export ----------
function download(name, content, type = "text/plain") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

function jobSheet() {
  const plan = state.plan, heads = state.currentHeads;
  const lines = [
    `# U1 SpoolRelay job sheet`, ``,
    `File: ${state.fileName} · ${state.parsed.layerCount} layers · est. ${formatDuration(state.parsed.timeSec)}`, ``,
    `## Heads`, ``,
    ...plan.headPlans.map((hp) => { const h = heads.find((x) => x.tool === hp.tool); return `- ${headLabel(hp.tool, hp.physicalHead)} ${h.color} (${h.material}): needs ${hp.needGrams.toFixed(1)} g${hp.firstUseGrams ? " (incl. first-use pre-extrude)" : ""}, loaded ${hp.remainingGrams.toFixed(0)} g` +
      (hp.assignedSpares.length ? `, relays: ${hp.assignedSpares.map((s) => s.label).join(" → ")}` : "") +
      (hp.uncoveredGrams > 0.05 ? ` — ⚠️ ${hp.uncoveredGrams.toFixed(1)} g SHORT` : ""); }),
    ``, `## Pause schedule`, ``,
    ...(plan.pauses.length
      ? plan.pauses.map((p, i) => p.kind === "shared-swap"
        ? `${i + 1}. Before layer ${p.layer} (~${formatDuration(p.timeSec)} in): shared-head swap on Head ${p.physicalHead} — unload T${p.outgoingTool}, load "${p.spareLabel}" (T${p.tool})${p.existingPause ? " at the pause already in the file" : ""} (est. ~${p.purgeGrams.toFixed(2)} g load/resume purge off the incoming spool, ~${p.unloadGrams.toFixed(2)} g unload off the outgoing spool; firmware v2.2.0 lengths, not hardware-validated)`
        : `${i + 1}. Before layer ${p.layer} (~${formatDuration(p.timeSec)} in): load "${p.spareLabel}" on ${headLabel(p.tool, p.physicalHead)} (est. ~${p.purgeGrams.toFixed(2)} g purge off the new spool, ~${p.unloadGrams.toFixed(2)} g unload off the old spool; firmware v2.2.0 lengths, not hardware-validated)`)
      : ["No pauses needed."]),
    ...(state.sharedConflicts?.length
      ? [``, `⚠️ Filaments on the same physical head overlap in layers (${state.sharedConflicts.map((c) => `Head ${c.head}: T${c.outTool} + T${c.inTool}`).join(", ")}) — this plan cannot be executed as picked.`]
      : []),
    ...(state.unassignedTools?.length
      ? [``, `⚠️ ${state.unassignedTools.map((t) => "T" + t.tool).join(", ")} unassigned — no physical head picked, NOT covered by this plan.`]
      : []),
    ``, ...filamentWarnings(state.parsed).map((w) => `⚠️ ${w}`),
    ``, `Generated locally by U1 SpoolRelay. Test on a short print before trusting an overnight job.`,
  ];
  return lines.join("\n");
}

// One guard for every export path: a duplicated head (or an
// unplannable file) blocks the job sheet and copied summary too,
// not just the G-code, and the alert names the real reason.
function exportBlocked() {
  if (state.planValid) return false;
  alert((state.exportBlockReasons || []).join("\n") ||
    "No extrusion in the loaded file — nothing to export.");
  return true;
}
$("btn-export-gcode").addEventListener("click", () => {
  if (exportBlocked()) return;
  const out = insertPauses(state.gcodeText, state.plan.pauses, { command: $("opt-command").value });
  download(state.fileName.replace(/\.gcode$/i, "") + "-spoolrelay.gcode", out);
});
$("btn-export-sheet").addEventListener("click", () => {
  if (exportBlocked()) return;
  download("spoolrelay-job-sheet.md", jobSheet(), "text/markdown");
});
$("btn-copy").addEventListener("click", async (e) => {
  if (exportBlocked()) return;
  await navigator.clipboard.writeText(jobSheet());
  e.target.textContent = "Copied ✓";
  setTimeout(() => (e.target.textContent = "Copy summary"), 1600);
});
$("btn-add-spare").addEventListener("click", () => {
  state.spares.push({ id: "s" + state.spareSeq++, label: "New spare", grams: 100, material: "PLA", color: "", tempC: 210 });
  renderSpares(); update();
});
$("btn-sample4").addEventListener("click", () => loadGcode("sample-4color-dragon-egg.gcode", demoGcode("4color")));
$("btn-sample2").addEventListener("click", () => loadGcode("sample-2color-coaster.gcode", demoGcode("2color")));
$("opt-command").addEventListener("change", update);
$("opt-strict-color").addEventListener("change", update);
$("opt-price").addEventListener("input", update);
$("opt-purge").addEventListener("input", update);
$("file-input").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  if (f) loadGcode(f.name, await f.text());
});
for (const ev of ["dragenter", "dragover"]) addEventListener(ev, (e) => { e.preventDefault(); document.body.classList.add("dragging"); });
for (const ev of ["dragleave", "drop"]) addEventListener(ev, (e) => { e.preventDefault(); document.body.classList.remove("dragging"); });
addEventListener("drop", async (e) => {
  const f = e.dataTransfer.files[0];
  if (f) loadGcode(f.name, await f.text());
});

renderHeads();
renderSpares();
loadGcode(state.fileName, demoGcode("4color"));
