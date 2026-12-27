# Fabrication Workbench — mesh analysis, parametric generation, G-code statistics

The Fabrication lane is the design-side counterpart of the creations registry's fabrication
file types: real geometry math on real artifacts, with the honest boundary visible.


> Overhang analysis (milestone 47 seed): exact per-facet support detection — n.z vs
> threshold angle arithmetic, IEEE-double deterministic, plate-contact exclusion exact
> (vertex z equal to model minimum bit-for-bit). Detection exact; grid-column support generation
> exact in slice space — pointwise semantics byte-verified at the canonical bridge
> (occupancy termination exact: columns stop on model surfaces, never inside them).
> **Honest scope, visible in the UI: planar slicer (perimeters + scanline infill, honestly scoped), not a CAD kernel, not a circuit designer.**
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
- **Mass properties** (milestone 68) — centroid and the full inertia tensor by closed-form
  polyhedral integration: the mesh is decomposed into signed origin-apex tetrahedra whose
  volume integrals are exact closed forms, so there is no sampling, no quadrature order, and
  no convergence parameter anywhere. Numerator sums accumulate before a single final division
  (the same exactness structure as signed volume), so integer-coordinate meshes yield bit-exact
  results — test-enforced at exactly 432 volume, exactly (4.5, 0, 0) centroid, and exactly
  11340/2592 inertia values on boolean composites, including parallel-axis shifts.
  Centroid-frame inertia is shift-invariant, a physically fundamental property that is
  numerically unforgiving of sloppy integration. Mass and inertia scale exactly linearly with
  the `density` parameter; open or zero-volume meshes refuse honestly rather than integrating
  nonsense. Curved solids are exact for their faceted polyhedron — approximation of the curved
  ideal is the mesh's own boundary, disclosed as such.

## Parametric generation

Primitives — box, cylinder, cone, sphere, **extrude**, **revolve** — with real triangulation
(correct outward winding, watertight cap fans), composed by translation into one binary STL.
Output is written to disk, analyzed against the actual artifact, and registered as a fabrication
creation — so export, snapshot, and integrity verification come from the existing creations lane.

**The CAD kernel seed is exact** (milestones 48–50, 56, 62–63): `extrude` takes a simple 2D profile
(concave correct by exact ear-clipping, self-intersections refusing honestly) plus optional
holes (ray-cast bridging splices holes into the outer contour, winding-number containment exact —
the degenerate ray-casting class eliminated by quantization, void-in-void refusing). `revolve`
sweeps a profile about the z-axis into faceted solids whose volumes match independent
inscribed-N-gon closed forms at machine epsilon; **partial angles end-cap watertight** — each
cap IS the exact profile region embedded in its seam plane through bitwise-identical ring
arithmetic, verified against the polygonal-half-disk closed form (half-cylinder exact), the
wedge identity (half(N) = full(2N)/2 at machine epsilon), and annular profiles. Overlapping
sweeps (>2pi) and non-positive angles refuse honestly. **Revolve holes** (milestone 62)
sweep toroidal voids by exact shell subtraction — the cylindrical-membership pointwise
argument makes sweep(outer \ hole) exactly sweep(outer) minus sweep(hole); void surfaces
face inward by the CW-inversion pattern, validation reuses the extrusion-proven bundle, and
volumes match independent faceted-shell closed forms at machine epsilon (multi-hole exact,
wedge identity extends). Curved primitives are polygonal
approximations with exact closed-form verification per facet count, never vague convergence.
**Box booleans** (milestone 63) are exact by cell decomposition: both operands' boundary
planes partition space into at most 27 cells, every cell classified inside/outside each
operand by exact coordinate comparison (grid planes ARE input coordinates — no epsilon
anywhere), boundary faces emitted at kept/unkept adjacencies. Union/subtract/intersect
volumes match inclusion-exclusion closed forms EXACTLY for integer inputs (all arithmetic
exact, never approximate) and at machine epsilon otherwise; coplanar faces — the degenerate
class of mesh booleans — are exact by construction; empty results refuse honestly; and
edge/corner-only contact pinches produce honestly-detectable non-manifold analysis rather
than silent repair. Honest boundary: axis-aligned boxes only — the kernel has no rotation
transform, so the exact class is closed under system operations; curved-mesh booleans are
the research frontier.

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

## The slicer — exact, deterministic, honestly scoped

`src/fabrication/slicer.js` slices watertight meshes to G-code with **exact contracts**:

- **Layer count is integer arithmetic**: z-range / layerHeight — a 20mm part at 0.2mm slices to exactly 100 layers, never 99.9-rounded.
- **Perimeters are chained triangle-slice intersections**, deduplicated at coincident points; open loops are *reported honestly* (`openLoopLayers`), never silently closed.
- **Infill is alternating scanlines** (±45° per layer parity), clipped to the contour segments.
- **Extrusion is volume conservation**: `ePerMm = (lineWidth × layerHeight) / (π × (filamentØ/2)²)` — the verifier proves E total equals extrude-path-length × ratio within floating tolerance, and the artifacts are **byte-deterministic** (identical sha256 across independent slices, test-enforced).
- **What it does not do** (said in the UI): supports, retraction tuning, brim/raft, adaptive layers, mesh repair. Manifold input is assumed; broken meshes show up as open-loop evidence.

The verify proof chain: generate a 20×10×5 box through the UI → slice it through the UI (exactly 25 layers visible) → closed-contour proof → sha256 equality across two independent server-side slices → exact extrusion arithmetic.
