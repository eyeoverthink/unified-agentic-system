# Fabrication Workbench — mesh analysis, parametric generation, G-code statistics

The Fabrication lane is the design-side counterpart of the creations registry's fabrication
file types: real geometry math on real artifacts, with the honest boundary visible.

> **Honest scope, visible in the UI: not a slicer, not a CAD kernel, not a circuit designer.**
> No toolpath generation (no infill/supports/toolpath planning of any kind), no boolean
> operations, no sketches/constraints/fillets, and no KiCad editing anywhere — `.kicad_pcb`
> and friends are recognized by type in the creations registry but there is no schematic or
> PCB editor in this system.

## Mesh analysis (.stl / .obj)

Measured from the actual geometry, exact where the math is exact:

- **Volume** — signed-volume method (`Σ a·(b×c)/6`), exact for closed meshes. Test-enforced:
  a generated 20×10×5 box probes at exactly 1000 mm³, surface area exactly 700 mm².
- **Watertightness** — edge-manifold validation: every edge must be shared by exactly two
  triangles. Boundary edges and non-manifold edges are counted separately and reported —
  broken meshes are described, never silently repaired. Inverted winding is detected by
  volume sign and reported as `invertedNormals` rather than hidden.
- Degenerate triangles, bounding box, surface area.

## Parametric generation

Primitives — box, cylinder, cone, sphere — with real triangulation (correct outward winding,
watertight cap fans), composed by translation into one binary STL. Output is written to disk,
analyzed against the actual artifact, and registered as a fabrication creation — so export,
snapshot, and integrity verification come from the existing creations lane. Curved primitives
are polygonal approximations: cylinder/sphere volumes converge to analytic within
discretization error, and the tests enforce that convergence honestly (within 2% at
64/48 segments) instead of claiming exactness.

## G-code statistics (.gcode)

Measured from the actual moves: extrusion/travel/retraction counts, bounds, layer count,
temperature profiles. Filament usage is measured from E-axis deltas, with slicer-comment
values parsed when present and labeled as slicer-reported. Print time is a trapezoidal
feedrate approximation that ignores acceleration and jerk — the method is named in the
output, and the slicer's own embedded estimate is reported separately as the authoritative
figure. PLA weight is estimated at 1.24 g/cm³ for standard 1.75 mm filament.

## Wireframe preview

The preview is drawn in the browser from real triangle edge data extracted server-side,
orthographically projected at classic isometric angles. Large meshes are downsampled with
the stride declared in the UI — never smoothed, shaded, or replaced with a stock render.
The browser verification reads the canvas bitmap back and counts lit pixels as proof.

## Verification

- `node --test test/fabrication.test.js` — RUB-FAB-01/02/03: analytic exactness, watertightness
  detection of deliberately broken meshes, OBJ tetrahedron volume, G-code measurement,
  honest refusals.
- `npm run verify:fabrication` — real-browser smoke including canvas bitmap readback proof.
