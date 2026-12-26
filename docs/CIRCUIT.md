# Circuit Design — MNA DC solver, netlist artifacts, KiCad export

The circuit lane is the seed of the goal's circuit-design capability: SPICE-like netlists
solved by exact Modified Nodal Analysis, artifacts written and registered as creations,
KiCad-compatible netlist export. Milestone 30.

> **Honest scope, visible in the UI: linear elements only, two exact analyses.**
> DC operating point (real arithmetic) and AC small-signal phasor analysis (complex
> arithmetic) with R/L/C/V/I elements. No transient analysis, no nonlinear elements
> (diodes/transistors/op-amps — they refuse loudly by name), no PCB layout, no graphical
> schematic capture. Netlists are text-authored.

## Netlist format

```
V1 in 0 9        # voltage source: 9V between node 'in' (+) and ground
R1 in out 1k     # resistor: 1000 ohms between 'in' and 'out'
R2 out 0 2k      # node 0 / GND is ground
I1 0 x 2m        # current source: 2mA flowing from node 0 to node x
```

- Elements: `R` resistor, `C` capacitor, `L` inductor, `V` independent voltage source, `I` independent current source.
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

## Artifacts

Every solve writes three files to `artifacts/circuit/` and registers the solution as a
creation: the original `.cir` netlist, `.solution.json` (sha256-ledgered), and a
KiCad-compatible `.net` export with structural components/nets — reference designators
and node names preserved exactly.

## Agent tools

`circuit_solve`, `circuit_solve_ac`, `circuit_analyze` (no artifacts), `circuit_capabilities` — category
`circuit`, risk `safe`, boundary in every description.

## Verification

`npm run verify:circuit` — 10 browser proof points. Lane in the full matrix.
