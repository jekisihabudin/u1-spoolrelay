# U1 SpoolRelay

**Never lose a 4-colour print to an empty spool.**

SpoolRelay is a browser-local planner for the [Snapmaker U1](https://www.snapmaker.com/) four-toolhead
3D printer. Drop in a sliced `.gcode` file and it tells you **which toolhead runs dry, at which layer,
and which spare spool should relay in** — then exports G-code with the pauses already inserted at clean
layer boundaries, plus a printable job sheet.

![SpoolRelay planner](docs/screenshot-planner.png)

## Why this exists

On a single-nozzle AMS machine, one spool feeds everything, so "total filament" is the number that
matters. On the U1, **four spools drain in parallel at different rates**. A job can need a modest
326 g total while T1 quietly runs dry during layer 82 of 140 — about 35 minutes into an overnight print.
Slicers report totals per filament, but not the *when*. SpoolRelay computes the when for every head
and turns leftover spools from a liability into a plan.

## What it does

1. **Parses** multi-tool G-code (Snapmaker Orca / OrcaSlicer / PrusaSlicer style): net extrusion per
   toolhead with retraction accounting, absolute (M82) and relative (M83) E modes, `G92` resets,
   prime-tower segments, layer markers, tool temperatures and slicer metadata.
2. **Converts** extrusion to grams with per-material densities (PLA, PETG, ABS, ASA, TPU, PA-CF, …)
   and builds a cumulative consumption curve per head.
3. **Optimises** spare-spool assignment across all four heads — exhaustive assignment search over the first
   10 spares (any beyond that are reported as not considered; load order is
   searched over every permutation up to 4 spares per head) minimising, in
   order: uncovered grams (print fails), number of pauses, colour mismatches, leftover waste.
   Compatibility is enforced: same material family, nozzle-temp window within 20 °C, optional
   exact-colour requirement. Incompatible spares are reported, never silently assigned.
   Firmware filament lengths (v2.2.0 source — see Honest limits) are reserved by spool:
   20 mm first-use pre-extrude on every used filament's need, 30 mm unload off the old
   spool per swap, and an estimated ~130 mm purge (~0.39 g PLA) off the new spool, so a
   spare that only just covers the deficit on paper is not called feasible.
4. **Exports** pause-ready G-code (`PAUSE` / `M600`, your choice; SpoolRelay does not add new
   `M25` — a U1 owner reports it is not safe on the U1 — and an `M25` already in the source file
   is commented out on export, with a warning), inserted *before* the layer in which capacity
   runs out — never mid-extrusion — plus a Markdown job sheet naming the head and spool to
   load at each pause. The exported G-code also carries an `M117` line with that instruction,
   but on a real U1 print (see Hardware validation) the touchscreen did **not** display it —
   follow the job sheet, not the screen. Two used filaments may share a physical head when their layer
   spans do not overlap: the swap is planned with a pause in the window between the outgoing
   filament's last layer and the incoming one's first (reusing a pause already in the file
   when one falls there), with the unload/load purge lengths reserved by spool. Overlapping
   filaments on one head block every export until the picker is fixed. The shared-head
   assignment algorithm is adapted from Kuzuri's any2orca `planFilamentSwaps()` (MIT, with
   permission — see `THIRD_PARTY_NOTICES.md`); first/last layers here are exact from the
   G-code. Only filaments the print uses are listed; unused ones are hidden and named in one
   skipped line.

Everything runs locally in the browser. No account, no upload, works offline.

## Try it

**Live demo:** https://jekisihabudin.github.io/u1-spoolrelay/

```bash
npm run serve        # then open http://localhost:8000
```

Or just open `index.html` from any static host. Two demo jobs are built in (a 4-colour print where
T1 and T3 both run dry, and a 2-colour coaster), and the same files live in
[`samples/`](samples/) so you can inspect exactly what the parser sees.

## Demo walkthrough (30 seconds)

1. The 4-colour demo loads automatically: T0 needs 199.4 g (260 g loaded ✅), T1 needs 61.4 g
   (38 g loaded ⛔), T3 needs 25.3 g (14 g loaded ⛔) — needs include the 20 mm first-use
   pre-extrude per filament.
2. SpoolRelay assigns the orange leftover to T1 (pause **before layer 82**, the layer it would
   run dry in) and the ivory leftover to T3 (pause **before layer 127**), and rejects the 500 g
   PETG spool as incompatible with PLA heads.
3. **Export pause-ready G-code** — diff it against the original and you'll find exactly two
   commented pause blocks at layer boundaries.

## Tests

```bash
npm test             # 101 tests, node:test, zero dependencies
```

Covered: parser totals vs. the slicer metadata trailer, retraction cancellation, absolute-E/G92
handling, G91/E-format parsing, layer-marker variants, pause-before-runout-layer placement (including a start-G-code purge
before layer 1),
assignment optimality (fewest pauses, colour before waste), infeasibility and spare-cap reporting,
strict-colour mode, dotted arc-mode subcommands (`G90.1`/`G91.1`) not flipping E mode,
cross-density spare credit (a PLA-CF spare on a PLA head is credited by volume, not grams),
`M221` flow / `M220` speed override percentages scaling consumption and pause-clock time,
relative→absolute E mode switches not recounting relative extrusion, `M200` volumetric
(mm³) E converted by filament cross-section, `G28` homing resetting the position clock,
pause-block sanitisation, an end-to-end plan on the bundled demo file,
the UI verdict never claiming success while a filament is unassigned,
and real Snapmaker Orca marker order from a U1 owner's file: duplicate layer markers
(`;LAYER_CHANGE` + `;BEFORE/AFTER_LAYER_CHANGE`) count once, Klipper `M83` relative E
survives `G90` toolchange blocks, and `; WIPE_TOWER_START/END` bounds the prime tower.
Also covered: prime-segment nesting (`CP EMPTY GRID` inside `WIPE_TOWER` and vice versa),
a missing segment END not leaking into later layers (including past a duplicate-suppressed
layer marker after E-only or empty prime), underscore marker variants
(`CP_TOOLCHANGE_START`), E-only prime past retract debt, footer validation (decimal-comma
totals, negative/stale figures dropped — including a total far above the per-filament sum,
which falls back to the parsed sum with a warning — explicit prime 0 honoured, T4 extrusion
with 0 g listed still counted), source-file `M25` commented out on export, and the UI blocking all
exports on a duplicated physical head (including a ≤0.05 g filament) with the picker
resetting on each new file, prime rib walls after `CP EMPTY GRID END` counting until
`WIPE_TOWER_END` (1.20 g → 2.24 g on a scaled fixture), prime counting positive E only on
XY moves with wipe retracts ignored (Kuzuri: 2.20 g shown vs Snorca 2.25 g), suggested
heads from exact layer spans with shared-head swaps planned in their pause window (existing
M600 reused, overlapping spans blocked), unused filaments hidden with a skipped line, an
unassigned filament's card never reading "covered", first-use pre-extrude landing at the
first tool change (a layer-25 filament on 0 g pauses before layer 25, not layer 1), and the
firmware-length attribution (20 mm first-use on every used filament's need, 30 mm unload
off the old spool, ~130 mm purge off the new spool).

## Hardware validation

I don't own a U1. **Kuzuri**, a U1 owner, ran a real print with SpoolRelay's shared-head swap
plan in Dec 2026: white (T0) and teal (T3) shared head 1, the print paused after layer 36 for
the spool swap, and the swap worked — about 3 minutes of printer time plus the human swap time.
Videos: https://youtu.be/n8rMVGPZgnI and https://youtu.be/Ef6pDGhfy0I . One finding from that
print: the `M117` prompt is **not shown on the U1 touchscreen**, so the job sheet in the app is
the instruction to follow at each pause. Thank you, Kuzuri — the planner also adapts his
any2orca `planFilamentSwaps()` (MIT, see `THIRD_PARTY_NOTICES.md`).

## Honest limits

- Built without a physical U1 of my own, against Snapmaker Orca-style G-code structure and
  bundled demo files; the shared-head swap above is the one real-hardware print so far, not a
  blanket guarantee for every file/profile. The bundled demos are **synthetic planner
  fixtures, not printable slices** (extrusion geometry is not realistic) — validate on a small
  file you sliced yourself, and please report the result.
- Colours, material types and densities are read from the file's settings block, and gram totals
  prefer the slicer's own footer figures (curve scaled to end exactly there); a filament listed
  at 0 g is marked unused and excluded from the relay plan. Consumption is each head's peak net
  draw, so the park retract Snapmaker Orca ends a tool's stint with (wipe E-0.3 + E-9.7, never
  deretracted) is not handed back to the spool: on a real 5-colour U1 file from a U1 owner
  (Dec 2026) parsed length then matched the slicer footer mm exactly for T1–T4, with T0 2 mm
  (0.45%) under — the start G-code's E-2 after its pre-extrude macro, which the footer scaling
  absorbs.
- Tool numbers are as sliced and T is not necessarily the physical head: Snapmaker Orca / the
  touchscreen may remap filaments to different physical heads (Fluidd reportedly does not, and
  T4+ there prints from head 1). The firmware maps T0–T31 to heads at print start: every used
  filament gets a picker row with a head suggested from its exact layer span (shared
  heads included); a filament no head can take stays unassigned — warned about, not planned,
  and blocking export until a head is picked. Two filaments sharing a head get a planned
  spool-swap pause, but the incoming filament is not loaded at print start, so it must be
  put on its head by hand when sending the print (the send screen matches by loaded spool
  colours), and print-by-object files get no swap plan. Pause labels, the job sheet and exported
  G-code name the picked head — verify the mapping before printing. Displayed filament total is the whole job (slicer footer total when present and
  consistent with the per-filament sum, T4+ included; otherwise the parsed planned+T4+ sum),
  not just the planned T0–T3 sum. Prime tower is a parsed estimate from the file's prime
  segments (`WIPE_TOWER` / `CP EMPTY GRID` / `CP TOOLCHANGE` / `TYPE:`): no Snapmaker Orca
  trailer we have seen carries a prime-tower grams figure (likely total only), so the prime
  number is **not proven** against the slicer's own prime figure until an owner reruns a real
  file and confirms it. Real consumption also depends on
  your purge/prime settings already being in the file (they are, if you sliced with them).
  Layer numbers are 1-based, matching slicer previews; a relay pauses before the layer in
  which the spool would run dry, so a few tenths of a gram may remain on the old spool.
- Print-time estimates derive from feedrates and ignore acceleration, so treat "≈35 min in" as a
  planning guide, not a promise.
- Firmware filament lengths are taken from the U1 firmware v2.2.0 source and have not yet
  been weighed by us (the validated swap print did not weigh purge); your firmware/profile
  may purge more or less.
  Attribution: 20 mm first-use pre-extrude once per filament per print (in every used
  filament's need, consumed at its first tool change), 30 mm unload off the old spool per swap (paid from
  the stranded tail at the layer-boundary pause first; only a shortfall beyond that tail is
  deducted from coverage), and ~130 mm purge off the new spool per swap. Lengths are charged
  by filament length, so denser materials reserve more grams. Clearing the purge field in
  the UI restores the ~130 mm estimate; only an explicit 0 disables all firmware allowances.
- Weigh your spools. The plan is only as good as the remaining-grams numbers you enter; leave a
  few grams of margin on overnight jobs.

## Project layout

```
index.html            the app (static, no build step)
assets/core.js        parser + planner (pure, dependency-free, unit-tested)
assets/app.js         UI wiring
assets/styles.css
samples/              demo G-code files
tools/make-samples.mjs  regenerates the samples
tests/core.test.mjs
tests/app.test.mjs
```

## License

MIT — see [LICENSE](LICENSE). Independent community project; not affiliated with Snapmaker.
Built for the Snapmaker U1 Innovation Fund, Phase 2.
