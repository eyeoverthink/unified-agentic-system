# Simulation Lane — rigid-body dynamics kernel (milestone 69 seed)

> Honest boundary: **free rigid bodies only** — no contact, no collision, no constraints,
> no friction. Bodies fall and tumble forever. Worlds are in-memory; persistence is a
> later milestone. Visualization is wireframe-only — real mesh edges posed by real server
> state, never shaded or smoothed.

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
