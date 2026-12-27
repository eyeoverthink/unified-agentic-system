# Simulation Lane — rigid-body dynamics kernel (milestone 69 seed, contact since 71, mesh contact since 72-73, friction since 74)

> Honest boundary: **spheres + convex polyhedra, all pairs exact** — every shape pair
> resolves at exact event times, impulse with full angular coupling, exact impulse-domain
> Coulomb friction when modeled in (opt-in per body/plane, default frictionless).
> Non-convex meshes honestly refused (decomposition future work), no constraints,
> no sustained-contact friction force (impulse model — resting solver future),
> no mesh-mesh positional correction. Worlds are in-memory; persistence is a later milestone.
> Visualization is wireframe-only — real mesh edges posed by real server state.

## Coulomb friction (milestone 74) — exact stick/slip in the impulse domain

Contact is instantaneous in the event model, so friction acts at impact events exactly —
never as a sustained force. What exists is exact for what it models: oblique impacts,
spin-surface coupling (the superball class), stick/slip transitions.
- **stick** solved exactly: the 3x3 effective-mass system K J = v' - v in closed cofactor
  form, K carrying full rotational coupling of both bodies. Target exact: tangential
  contact velocity zero, normal velocity -e vn. Accepted inside the Coulomb cone |jt| <= mu jn.
- **slip** closed-form: direction fixed opposite pre-impact slip (disclosed modeling choice),
  the coupled scalar solve keeps the rotational normal-tangent coupling term exactly —
  engines that drop it are approximate; this kernel is not.
- **the rolling constraint emerges**: stick zeroes the CONTACT-POINT velocity, not the
  center velocity — spheres and crates roll after oblique stick impacts, verified bit-exact
  against hand-derived closed-form anchors (5/7, 98/5, 10/7, 4.8 families).
- **bit-compat stratification**: mu = 0 or exact normal incidence takes the pre-friction
  scalar path byte-for-byte — every pre-friction exactness proof untouched.
- **mixing** sqrt(muA muB) — disclosed, not derived (no physical theory governs mixing).
- energy honesty: friction dissipates, never creates — verified.

## Sphere-mesh contact (milestone 73) — exact feature quadratics, the pass-through hole closed

In the mesh-relative scan frame the sphere center moves exactly linearly (relative
acceleration exactly zero in uniform gravity), so contact against every feature class
is closed form — zero iteration anywhere:
- **face**: linear equation exactly — validated by exact point-in-loop containment,
  rim features govern when the projection falls outside the polygon.
- **edge**: quadratic in the perpendicular plane exactly — validated parameter in [0,1].
- **vertex**: quadratic exactly, the sphere-sphere degenerate.
Verified: face/edge/vertex TOIs machine-exact against independent analytic truth,
the 1D elastic solution exact for both bodies through the engine, off-center strikes
torque the mesh with kinetic energy BIT-EXACT conserved at e=1, byte-determinism holds.
Feature kinds are counted and disclosed per world (contactFeatureKinds).

## Mesh contact (milestone 72) — exact predicates, honestly numeric TOI

- **Convex extraction — verified, never assumed.** Triangle soups become polyhedra by
  bitwise vertex dedup and exact plane merging; every vertex is then halfspace-tested
  against every face in exact IEEE arithmetic. Non-convex meshes refuse AT CREATION —
  the boolean union artifacts of the fabrication lane itself prove the refusal path.
- **SAT predicate — exact.** Separating axes (face normals + edge cross products) are
  closed-form; projections and comparisons are exact IEEE branch points. No iteration,
  no epsilon tuning inside the predicate.
- **Mesh-mesh TOI — honestly numeric.** Bisection with a FIXED 48 iterations on the exact
  predicate: bracket error dt·2^-48 (~1e-14 s at dt=0.01), deterministic by construction,
  disclosed — unlike the sphere/plane exact quadratics. Orientations freeze during the
  scan (the omega·dt error is bounded and disclosed); non-rotating scenarios exact end-to-end.
  Mesh-plane TOI is exact per-vertex quadratic — closed form, zero iteration.
- **Response — exact angular coupling.** Frictionless impulse at the contact point:
  L += r x J exactly, composing with the kernel's L-first architecture (omega re-derives
  from updated momentum). Verified: energy machine-epsilon conserved through corner
  impacts at e=1 (relative drift ~7e-15); momentum structurally exact.
- **The crown: symmetric contact is exact contact.** Flat face-landings collapse the
  contact vertices to their centroid — the face center — so the impulse line passes
  through the center of mass: zero torque, and the box bounces EXACTLY like a point mass
  (machine-epsilon vs the piecewise analytic parabola, orientation bit-exact identity).
  The degenerate 45-degree edge landing is exactly torque-free — correct physics, test-enforced.
- **Resting — positionally exact, honestly approximate.** The box settles exactly at
  z=halfheight; corrections counted, never fired in impact scenarios (test-enforced).

## Contact (milestone 71) — exact time-of-impact events

Contact is event-driven, never penalty-based: collisions are solved at the exact impact
instant inside the step, not detected as penetration at step boundaries.

- **Time of impact — closed form, zero iteration.** In uniform gravity, sphere-sphere
  RELATIVE acceleration is exactly zero (both bodies share g), so relative motion is
  exactly linear and contact time is a quadratic with closed-form roots. Sphere-plane
  motion along the normal is accelerated but still exactly quadratic. Both TOIs are
  solved exactly — the first draft's sign error in the plane quadratic was caught by
  the smoke test before integration, exactly what smoke tests are for.
- **Impulse — frictionless, restitution in (0,1].** Equal-and-opposite impulse pairs
  along the contact normal — linear momentum conservation is structural. At e=1 kinetic
  energy is bit-exact conserved in the test configurations (unequal masses included).
  e=0 is honestly refused: perfectly inelastic persistent contact needs a solver,
  not events.
- **Exactness verified bit-for-bit.** Equal-mass head-on: velocities exchange exactly,
  positions exact, total momentum bit-exact zero. Gravity-invariance: contact physics
  is unchanged under gravity, both bodies fall in exact lockstep.
- **Zeno is the honest boundary.** A resting bounce is an infinite event series in
  finite time; the per-step event cap (64, counted as contactCapHits) plus positional
  correction is the documented resting-contact approximation — penetrating contacts
  project back to exact contact at step end, velocities untouched so momentum/energy
  diagnostics honestly measure the approximation's cost. Positional correction NEVER
  fires in exact impact scenarios (test-enforced) — impact exactness is structurally
  preserved. Resting contact is exact in position: the ball rests at exactly z=radius.
- **Byte-determinism with collisions — enforced.** Event ordering is total (earliest
  TOI, ties by insertion order), so collision-heavy trajectories export byte-identical
  sha256 across independent engines.
- **Spheres visualize honestly.** Collision spheres tessellate (16x10 UV, 288 real
  triangles, vertices on-sphere at machine epsilon) with the tessellation disclosed —
  the collision shape remains the exact analytic sphere, never the tessellation.
  Non-sphere contact shapes refuse honestly — mesh contact is GJK/EPA research.

## The exactness frame — honest numerics, never fake exactness

Simulation is numerically approximate by nature, so the lane's exactness culture is
structural: whatever CAN be exact IS exact, and what cannot is measured and disclosed.

- **Translation — exact.** Velocity Verlet is exact for uniform acceleration: position
  and velocity match the analytic parabola at step times up to float rounding.
  Test-enforced at machine epsilon over hundreds of steps.
- **Angular momentum — structurally conserved.** Torque-free angular momentum in world
  frame is constant physically, so the kernel never integrates it: momentum is fixed at
  body creation and angular velocity is *derived* from orientation via the inverse
  inertia tensor. An entire numerical error channel is closed by construction —
  momentum drift is bit-exact zero forever.
- **Symmetric rotation — exact.** For symmetric inertia the angular velocity is exactly
  constant and the per-step orientation update is the closed-form exponential map.
  Bit-exact constancy test-enforced.
- **Asymmetric tumble — honestly numeric.** Orientation integration is second-order
  midpoint. The error measure is kinetic-energy drift: measured ~4×10⁻⁷ relative over
  1000 steps at dt=0.01 (four orders of magnitude better than the naive semi-implicit
  integrator the first draft used — the conserving formulation was the architectural fix).
  Disclosed, never claimed exact.
- **Byte-determinism — enforced.** All arithmetic is IEEE double in code-fixed evaluation
  order. Trajectory exports are byte-identical across independent engines and worlds,
  sha256-enforced; random identifiers are excluded from the proof surface — bodies
  serialize in deterministic insertion order.

## Analytic verification targets (non-circular)

1. Free fall: exact parabola `x0 + v0t + ½gt²` — machine epsilon.
2. Symmetric spin: omega bit-exact constant.
3. Principal-axis spin: exact fixed point even for asymmetric inertia — bit-exact.
4. **Symmetric-top free precession**: body-frame omega precesses at exactly
   `Ω = ωz(Izz−Ixx)/Ixx` — measured period matches analytic π-period within
   zero-crossing time resolution (disclosed).
5. Inverse-tensor roundtrip with products of inertia: machine-exact.

## The fabrication coupling (milestone 68)

Bodies derive exact mass properties from fabrication mesh artifacts — full symmetric
inertia tensor by closed-form polyhedral integration, density-scaled, products of
inertia first-class (the diagonal-only restriction of early drafts was removed as an
unnecessary approximation: the 3×3 inverse is closed-form cofactors, exact arithmetic).

## API

| Route | Purpose |
| --- | --- |
| `GET /api/simulation` | capabilities with honest boundary |
| `POST /api/simulation/worlds` | create world (uniform gravity) |
| `POST /api/simulation/bodies` | add body — explicit mass/inertia or `meshFilePath`/`meshTriangles` |
| `POST /api/simulation/step` | fixed-step advance |
| `POST /api/simulation/state` | observe with conservation diagnostics |
| `POST /api/simulation/export` | byte-deterministic trajectory export with sha256 |

Agent tools mirror the routes: `simulation_create_world`, `simulation_add_body`,
`simulation_step`, `simulation_state`, `simulation_render_state`, `simulation_export_trajectory`.

## Visualization (milestone 70)

The workbench Simulation tab renders real wireframe bodies: every drawn edge is a real
mesh triangle edge transformed by the body's actual simulated pose — quaternion rotation
plus centroid translation — then isometric projection with a FIXED world extent, so pixel
positions are analytic consequences of simulation state rather than cosmetic framing.
Meshes are retained centroid-centered at body creation (the body frame origin IS the
centroid — inertia is about it and position tracks it), downsampled honestly when over
the render cap, never smoothed. Verified from real canvas bitmap readback: a body at the
world origin renders within 1px of canvas center measured, and motion shifts the lit-pixel
centroid in the analytically-predicted projection direction.
