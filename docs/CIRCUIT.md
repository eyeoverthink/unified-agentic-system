# Circuit Design — exact MNA solving (DC nonlinear / AC phasor / transient), artifacts, KiCad export

The circuit lane is the seed of the goal's circuit-design capability: SPICE-like netlists
solved by exact Modified Nodal Analysis, artifacts written and registered as creations,
KiCad-compatible netlist export. Milestones 30–37.

> **Honest scope, visible in the UI: three exact analyses.**
> DC operating point (real arithmetic, nonlinear-capable), AC small-signal phasor
> analysis (complex arithmetic), and transient time-domain analysis (backward-Euler
> companion integration). Elements: R/L/C/V/I plus Shockley diodes and BJTs of both
> polarities — NPN and PNP (simplified Ebers-Moll transport, the polarity
> sigma-generalization exact: mirror symmetry byte-exact) — plus ideal op-amps by the
> exact nullor model (virtual short exact arithmetic — optional rails saturate piecewise-exactly — linear region virtual-short exact, saturated region pinned exactly, documented
> idealization), and mosfets of both polarities (Shichman-Hodges level-1 with
> channel-length modulation in both regions — continuous at every boundary —
> reverse operation by exact drain/source role swap, deterministic conducting-state
> initialization documented, never a gmin hack that would perturb the answer).
> CMOS logic is exact: inverter transfer symmetry at machine epsilon, logic levels
> restore to the rails exactly. No PCB layout; schematic synthesis exact since milestone 51
> (byte-deterministic netlists from grid schematics, canvas visualization byte-verified, placement/routing/deletion exact — dragging is the remaining gap).
> Small-signal AC linearizes nonlinear elements at the exact operating point —
> the parameters ARE the converged Newton companion coefficients, exact arithmetic;
> the gain equals the large-signal finite-difference truth at machine epsilon.
> Excitation convention: sources are DC bias unless they carry "ac <amplitude>".
> Capacitors in the operating-point path are open at DC exactly (dV/dt = 0 — exact
> steady-state physics, disclosed in the artifact); inductors are exact zero-volt
> MNA branches at DC (V = L·dI/dt = 0 — the branch current IS the exact inductor
> current, never a milliohm hack), substitution disclosed by name. Netlists are text-authored.
> AC is linear-only — nonlinear elements belong to DC/transient and AC refuses them
> by name rather than silently dropping them (a correctness bug caught in milestone 35).

## Netlist format

```
V1 in 0 9        # voltage source: 9V between node 'in' (+) and ground
R1 in out 1k     # resistor: 1000 ohms between 'in' and 'out'
R2 out 0 2k      # node 0 / GND is ground
I1 0 x 2m        # current source: 2mA flowing from node 0 to node x
```

- Elements: `R` resistor, `C` capacitor, `L` inductor, `V` independent voltage source, `I` independent current source, `D` diode (`D<name> <anode> <cathode> <Is> [n]`), `Q` NPN transistor (`Q<name> <collector> <base> <emitter> <Is> [betaF]`, betaF 1..1000), `P` PNP transistor (identical syntax — the polarity sigma-generalization: junction exponentials use sigma-signed forward voltages, current constants carry sigma, conductances and VCCS coupling sigma-invariant as sigma cancels exactly in the derivative; reported junction voltages in the device-forward convention — positive means forward-biased for both polarities), `M` mosfet (`M<name> <drain> <gate> <source> <k> <VT0> [lambda] [nmos|pmos]` — nmos default, lambda default 0.02 /V documented, both polarity regions and reverse operation exact), `A` ideal op-amp (`A<name> <in+> <in-> <out>` — nullor: infinite input impedance exactly, zero output impedance exactly, no supply rails or saturation — the documented idealization that makes closed-loop gain EXACTLY the feedback network ratio; open-loop is correctly singular and refuses honestly).
- Diodes and transistors solve in DC and transient by Newton-Raphson with exact companion linearization — byte-deterministic, verified by substitution truth (KVL/KCL residuals at machine epsilon), never by assertion.
- Reactive elements (C/L) belong to AC analysis — the DC solver refuses them honestly rather than silently substituting capacitor-open/inductor-short.
- AC sources are zero-phase real-amplitude phasors (documented simplification); results carry re/im/magnitude/phaseDeg per node.
- Value suffixes: `k` ×10³, `meg` ×10⁶, `m` ×10⁻³, `u` ×10⁻⁶, `n` ×10⁻⁹, `g` ×10⁹.
- Comments: lines starting with `*` or `#`.

## Exactness claims — what is proven and how

1. **Analytic truth within IEEE epsilon**: solutions match hand-derived values within
   1e-9 relative — the verifier checks the divider (out = 6V), parallel networks,
   stacked sources, and a mixed-source nodal derivation (x = 9.9V) server-side.
2. **Bit-exactness across the wire**: the DOM voltage display IS the solver's own bytes —
   verifier-enforced (`domVoltage !== serverSolution` is a failure, not a rounding note).
3. **Byte determinism**: identical netlists produce byte-identical solution JSON because
   the elimination operation order is fixed. Artifact files carry a provenance timestamp,
   so the determinism claim is scoped to the solution math — said plainly in the tests.
4. **Source currents in SPICE passive sign convention**: positive current enters the
   positive terminal — negative means the source delivers power.
5. **AC exactness against analytic impedance truth**: an RC low-pass at its cutoff
   frequency measures magnitude 1/√2 within 1e-9 and phase exactly −45°; a series RLC
   at resonance measures source current exactly V/R; a purely resistive network in AC
   reproduces the DC operating point bit-exactly at any frequency.
6. **Nonlinear exactness by substitution truth**: exact nonlinear terminal currents
   substituted back satisfy KVL/KCL at machine epsilon (diode KVL residual 1.2e-14;
   BJT base 3.4e-20, collector 1.1e-17). Active-mode gain is emergent physics:
   Ic/Ib = 100.0000000024 for βF=100 — never hardcoded. Saturation and cutoff emerge
   from the two-junction model on their own.
7. **Transient exactness with documented integration error**: backward Euler is
   first-order — halving dt halves the error, ratio exactly 2.0 in the limit
   (test-enforced, verifier-measured 2.0066 at practical step sizes). The method
   undershoots exponentials with the correct sign. The artifact records dt and the
   integration honesty beside the data — the error scale is never hidden.
   Nonlinear transients satisfy KCL per step at machine epsilon: the diode current
   equals the capacitor's discrete constitutive current (C/dt)·ΔV at every step
   (worst residual 3.9e-16 over 100 steps, test-enforced).

## Artifacts

Every solve writes three files to `artifacts/circuit/` and registers the solution as a
creation: the original `.cir` netlist, `.solution.json` (sha256-ledgered), and a
KiCad-compatible `.net` export with structural components/nets — reference designators
and node names preserved exactly. AC solves write `.ac-solution.json`; transient solves
write `.tran-solution.json` with the solver method, dt, and first-order integration
honesty recorded in the artifact itself.

## Agent tools

`circuit_solve`, `circuit_solve_ac`, `circuit_solve_transient`, `circuit_solve_ssac`, `circuit_analyze` (no artifacts),
`circuit_solve_schematic` (synthesize + solve in all four analyses), `circuit_layout_schematic` (exact drawing geometry),
`circuit_capabilities` — category `circuit`, risk `safe`, boundary in every description.

## Verification

`npm run verify:circuit` — 45 browser proof points. Lane in the full matrix.

## Ideal op-amps (milestone 38)

`A<name> <in+> <in-> <out>` stamps the exact nullor: output-current unknown plus the
constraint row v(in+) − v(in−) = 0 in the MNA matrix, in all three analyses. The virtual
short is exact arithmetic — never a finite-gain approximation — so closed-loop gain is
EXACTLY the feedback network ratio at machine epsilon: inverting −Rf/Rin bit-exact,
non-inverting 1+Rf/R1, follower output bit-identical to input with exactly zero input
current (infinite input impedance exact). Summing-amplifier superposition exact;
first-order active-filter cutoff exact vs analytic 1/√2; the transient integrator is
exact-by-structure (backward Euler integrates a constant-derivative ramp exactly —
pinned against the RC first-order convergence proof, the two together pinning the
integration physics). Open-loop is correctly singular: output undefined without
feedback, refused honestly. Optional supply rails (`A name in+ in− out vp vn`,
milestone 43) saturate piecewise-exactly: the linear region keeps the exact virtual
short; the saturated region pins the output exactly at the rail and the virtual short
honestly breaks — region consistency enforced by exact fixed-point iteration over the
finite region space, oscillation (positive-feedback degenerate input) refused honestly.
Small-signal linearizes per-region exactly: saturated outputs have exactly zero
small-signal response (a pinned output cannot move). Transient switches regions per timestep exactly
(milestone 44) — the same complementarity fixed-point, regions persisting across
steps as the deterministic initial guess. Remaining documented idealization: no input bias currents, no finite gain,
no output impedance — the nullor within each region.


## Newton convergence robustness (milestone 39)

Nonlinear solving uses junction-voltage limiting — the deterministic simplification of
SPICE's pnjlim: no junction voltage may move more than 10 thermal voltages per iteration.
Undamped Newton oscillates forever on exponential curvature in mixed nonlinear+op-amp
feedback topologies (the precision rectifier — a diode as the sole feedback element —
was the canonical impossible case); the clamp is inactive near convergence where steps
shrink quadratically, so **damping shapes the path, never the answer**: the standard
rectifier fixed point is preserved within 1e-9 of the pre-damping evidence value
(test-enforced), KVL/KCL substitution truth holds at machine epsilon, and convergence
is dramatically faster as a side effect (173 → 11 iterations on the standard rectifier,
since the clamp avoids the exp(40)-saturation recovery wander). The non-convergence
refusal now reports the true convergence metric — final node-voltage movement — never
the vacuous self-consistency of the final step (a cosmetic flaw latent since milestone
35, corrected). Byte-determinism preserved: fixed operation order throughout.

## Schematic capture (milestones 51-52)

Schematic documents are JSON: `components: [{ id, type, x, y, rotation?, value }]` on a grid
plus `wires: [{ points: [[x,y]...] }]` as axis-aligned polylines. **Synthesis is exact
connectivity** (milestone 51): union-find net merging over coincident grid points — T-junctions
exact, mid-wire crossings honestly non-connecting, rotation in exact 90-degree steps, reference
designators ARE the element names (no double-lettering). Emission is byte-deterministic;
same-element-order handwritten netlists produce byte-identical operating points (proven at the
CE stage — reordering noise is Newton-Raphson path sensitivity at machine epsilon, honestly
bounded, never synthesis error). Floating pins and missing ground are disclosed warnings,
never hidden.

**Visualization is byte-verified** (milestone 52): `POST /api/circuit/layout-schematic` (and the
`circuit_layout_schematic` tool) expose exact drawing geometry — pin positions through the kernel,
wires flattened to segments, grid bounds. The canvas renderer in the fabrication workbench consumes
exactly this data; geometry is never re-derived in the view layer, so what is drawn IS what solves.
Symbols are correct-by-construction IEEE-style forms around exact pin positions; pins draw as dots —
where they land on wire vertices, connectivity is visible, never assumed. The bitmap is deterministic
across renders (hash-verified in the browser chain); the canonical divider solves to exactly 5V at the midpoint through the canvas
workflow (pixel counts are per-environment evidence, the determinism is the invariant).

**Click-to-place is exact** (milestone 53): the canvas is a live input device — clicks invert exactly
the render transform (round-trip deviation zero, test-enforced), snap to the integer grid by exact
quantization, append the component to the JSON document (the single source of truth — no parallel
state), and re-render through the server layout path. Reference designators generate with exact
prefix discipline (R/C/L/V/I/D/Q/P/M/A/G, lowest unused integer). Verified through real canvas clicks:
independent test-side arithmetic targets grid points in bitmap pixels and the snap returns exactly
the integer positions — non-circular.

**Wire routing is exact** (milestone 54): wire mode draws click-sequence polylines on the same exact
grid arithmetic. Diagonal clicks insert a deterministic horizontal-first bend at (newX, prevY) — order
disclosed, connectivity identical either way. In-progress wires are view-transient overlay state, never
document state (leak-tested); ending commits to the document, Escape cancels byte-honestly, a
single-vertex wire refuses with the reason. Verified non-circularly end-to-end: placing a resistor and
wiring it parallel to the divider's lower leg shifts the midpoint from exactly 5 to exactly 10/3 —
editing interactions produce correct physics or nothing.

**Deletion is exact** (milestone 55): delete mode hit-tests in grid space at sub-cell precision —
wires within tight tolerance (0.35 cells) win first because thin precise targets demand precision
and a click exactly on a segment intends the wire; component pin-extent boxes catch coarse clicks.
Verified non-circularly by physics restoration: deleting the parallel-link wire at its segment
midpoint returns the divider midpoint to exactly 5; component deletion is precise (R4 dies, R3
untouched); empty-space clicks disclose and mutate nothing.

Remaining gap, honestly: dragging. Placement, routing and deletion are exact.
