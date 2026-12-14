// Generates the bundled demo G-code files. Synthetic but structurally faithful
// to Snapmaker Orca output: layer markers, tool changes with retract/prime,
// prime-tower segments, relative extrusion (M83), slicer metadata trailer.
import { writeFileSync } from "node:fs";
import { mmToGrams, gramsToMm } from "../assets/core.js";

function makePrint({ name, layers, targetsG, profiles }) {
  const out = [];
  out.push(`; synthetic SpoolRelay demo file: ${name} (Orca-style structure; not a printable slice)`);
  out.push("; printer_model = Snapmaker U1");
  out.push("; filament_diameter = 1.75");
  out.push("M83 ; relative extrusion");
  const temps = [210, 215, 210, 205];
  targetsG.forEach((_, t) => out.push(`M104 S${temps[t]} T${t}`));
  out.push("M140 S60", "G28", "G1 Z0.2 F1200");
  let currentTool = -1;
  const totalsMm = targetsG.map(() => 0);

  // normalise each tool's layer profile to its target filament length
  const perLayerMm = targetsG.map((g, t) => {
    const weights = Array.from({ length: layers }, (_, l) => profiles[t](l / layers));
    const sum = weights.reduce((a, b) => a + b, 0);
    const totalMm = gramsToMm(g, "PLA");
    return weights.map((w) => (w / sum) * totalMm);
  });

  for (let l = 0; l < layers; l++) {
    const z = (0.2 * (l + 1)).toFixed(2);
    out.push(";LAYER_CHANGE", `;Z:${z}`, `G1 Z${z} F1200`);
    for (let t = 0; t < targetsG.length; t++) {
      const mm = perLayerMm[t][l];
      if (mm < 2) continue;
      if (t !== currentTool) {
        if (currentTool >= 0) out.push("G1 E-0.8 F1800 ; retract for tool change");
        out.push(`T${t} ; tool change`);
        out.push(";TYPE:Prime tower");
        const prime = 6 + (l % 5);
        out.push(`G1 X${18 + t * 4} Y18 F9000`, `G1 X${34 + t * 4} Y18 E${prime.toFixed(3)} F1800`);
        totalsMm[t] += prime;
        out.push(";TYPE:Inner wall");
        out.push("G1 E0.8 F1800 ; deretract");
        currentTool = t;
      }
      // zig-zag infill-ish segment block for this tool on this layer
      const lines = 14;
      const perLine = mm / lines;
      const x0 = 45 + t * 42, x1 = x0 + 38;
      const yBase = 45 + ((l * 7 + t * 31) % 150);
      out.push(`G1 X${x0} Y${yBase} F9000`);
      for (let k = 0; k < lines; k++) {
        const y = yBase + k * 1.6;
        const x = k % 2 === 0 ? x1 : x0;
        out.push(`G1 X${x.toFixed(1)} Y${y.toFixed(1)} E${perLine.toFixed(4)} F${4200 + (k % 4) * 600}`);
        totalsMm[t] += perLine;
      }
    }
  }
  out.push(";TYPE:Custom", "M104 S0", "M140 S0", "M84 ; motors off");
  const grams = totalsMm.map((mm) => mmToGrams(mm, "PLA"));
  out.push(`; filament used [mm] = ${totalsMm.map((v) => v.toFixed(1)).join(", ")}`);
  out.push(`; filament used [g] = ${grams.map((v) => v.toFixed(2)).join(", ")}`);
  out.push(`; total filament used [g] = ${grams.reduce((a, b) => a + b, 0).toFixed(2)}`);
  return { text: out.join("\n") + "\n", grams };
}

const four = makePrint({
  name: "four-colour dragon egg (demo)",
  layers: 140,
  targetsG: [196, 58, 37, 24],
  profiles: [
    (f) => 1.15 - 0.5 * f,                       // base colour, tapers
    (f) => (f < 0.12 ? 0.15 : Math.sin(f * Math.PI) * 1.4), // mid band
    (f) => (f < 0.35 ? 0.1 : f * 1.3),           // grows toward top
    (f) => (f < 0.62 ? 0 : (f - 0.62) * 3.2),    // accent, top only
  ],
});
writeFileSync(new URL("../samples/sample-4color-dragon-egg.gcode", import.meta.url), four.text);
console.log("4color grams:", four.grams.map((g) => g.toFixed(1)).join(", "));

const two = makePrint({
  name: "two-colour coaster (demo)",
  layers: 48,
  targetsG: [44, 15],
  profiles: [(f) => 1.1 - 0.4 * f, (f) => (f < 0.7 ? 0.08 : 2.2)],
});
writeFileSync(new URL("../samples/sample-2color-coaster.gcode", import.meta.url), two.text);
console.log("2color grams:", two.grams.map((g) => g.toFixed(1)).join(", "));
