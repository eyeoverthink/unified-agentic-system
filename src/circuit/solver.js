// Circuit solver core: netlist parsing (SPICE-like subset) and Modified Nodal Analysis.
// Two exact analyses: linear DC operating point (real arithmetic) and AC small-signal
// frequency-domain phasor analysis (complex arithmetic, reactive elements R/L/C).
// The linear algebra is IEEE-double deterministic — identical inputs produce
// byte-identical outputs because the operation order is fixed.
// Honest boundary: DC nonlinear solving covers Shockley diodes and NPN BJTs
// (simplified Ebers-Moll transport: ideal junctions, reverse beta 1, no parasitics)
// via Newton-Raphson companion modeling — byte-deterministic, fixed operation order.
// Transient: backward-Euler companion integration, first-order, dt documented per artifact.
// Newton-Raphson with junction-voltage limiting (max 10 thermal voltages per junction per
// iteration — deterministic damping that shapes the path never the fixed point): mixed
// nonlinear+op-amp feedback topologies (precision rectifier) converge exactly.
// No PNP, no PCB layout. Refuses what it cannot solve exactly.

export class CircuitError extends Error {}

/** Parse a SPICE-like netlist subset.
 *  Lines: R<name> <nodeA> <nodeB> <ohms>
 *         C<name> <nodeA> <nodeB> <farads>  (AC analysis only — DC refuses honestly)
 *         L<name> <nodeA> <nodeB> <henrys>  (AC analysis only — DC refuses honestly)
 *         V<name> <nodeP> <nodeN> <volts>   (independent voltage source; AC: zero-phase phasor amplitude)
 *         I<name> <nodeP> <nodeN> <amps>    (independent current source: positive current flows from nodeP to nodeN through the source)
 *  Node '0'/'gnd'/'GND' is ground. Comments start with '*' or '#'. Case-insensitive.
 *  Values support suffixes: k=1e3, meg=1e6, m=1e-3, u=1e-6, n=1e-9, g=1e9, p=1e-12.
 *  Returns { components: [...], nodes: Set }. Refuses unknown element types honestly. */
export function parseNetlist(text) {
  const components = [];
  const nodes = new Set();
  const lines = String(text ?? '').split(/\r?\n/);
  for (let ln = 0; ln < lines.length; ln++) {
    const raw = lines[ln].trim();
    if (!raw || raw.startsWith('*') || raw.startsWith('#') || raw.startsWith('.')) continue;
    const tok = raw.split(/\s+/);
    const kind = tok[0][0].toUpperCase();
    const name = tok[0];
    if (!'RVICLDQAPM'.includes(kind)) {
      throw new CircuitError(`line ${ln + 1}: element "${name}" — R/V/I/C/L/D/Q/A/P/M are solvable in this lane; other elements honestly refuse`);
    }
    if (tok.length < 4) throw new CircuitError(`line ${ln + 1}: "${raw}" needs two nodes and a value`);
    const [a, b] = [tok[1], tok[2]];
    if (kind === 'A') {
      // ideal op-amp (nullor): A<name> <in+> <in-> <out> — three nodes, no value.
      // infinite input impedance exactly, zero output impedance exactly, no supply rails,
      // no saturation — documented idealization that makes closed-loop gain EXACT (set by
      // the feedback network at machine epsilon, never approximate). open-loop is correctly
      // singular: the output is undefined without feedback, and the solver refuses honestly.
      const out = tok[3];
      if (a === b) throw new CircuitError(`line ${ln + 1}: op-amp ${name} has in+ and in− tied together — degenerate input, refuses honestly`);
      if (out === a || out === b) {
        // output tied to an input is LEGAL — the voltage follower ties out to in−
      }
      for (const nn of [a, b, out]) {
        if (!isGround(nn)) nodes.add(nn);
      }
      // optional supply rails: A<name> in+ in- out [vp vn] — piecewise-exact saturation.
      // without rails the nullor idealization stands byte-for-byte (backward compatible);
      // with rails the op-amp is piecewise-linear: LINEAR region keeps the exact virtual
      // short, SATURATED region pins vout exactly at the rail and the virtual short honestly
      // breaks — region consistency enforced by fixed-point iteration, never approximated.
      let vp = null; let vn = null;
      if (tok.length >= 6) {
        vp = parseValue(tok[4], ln + 1);
        vn = parseValue(tok[5], ln + 1);
        if (!(vp > vn)) throw new CircuitError(`line ${ln + 1}: op-amp ${name} rails must satisfy vp > vn, got ${vp}/${vn}`);
      } else if (tok.length === 5) {
        throw new CircuitError(`line ${ln + 1}: op-amp ${name} rails come in pairs — vp vn both or neither, honestly refused`);
      }
      components.push({ kind, name, a, b, out, value: 0, vp, vn });
      continue;
    }
    const cnode = (kind === 'Q' || kind === 'P' || kind === 'M') ? tok[3] : null;
    const value = parseValue((kind === 'Q' || kind === 'P' || kind === 'M') ? tok[4] : tok[3], ln + 1);
    if (kind === 'R' && !(value > 0)) throw new CircuitError(`line ${ln + 1}: resistance must be positive, got ${value}`);
    if ((kind === 'C' || kind === 'L') && !(value > 0)) throw new CircuitError(`line ${ln + 1}: ${kind === 'C' ? 'capacitance' : 'inductance'} must be positive, got ${value}`);
    if ('VI'.includes(kind) && !Number.isFinite(value)) throw new CircuitError(`line ${ln + 1}: bad value`);
    if (kind === 'Q' || kind === 'P') {
      if (tok.length < 5) throw new CircuitError(`line ${ln + 1}: "${raw}" — transistors need three nodes (collector base emitter) and Is`);
    }
    let emissionN = 1;
    if (kind === 'D') {
      if (!(value > 0)) throw new CircuitError(`line ${ln + 1}: diode saturation current Is must be positive, got ${value}`);
      if (tok.length >= 5) {
        emissionN = parseValue(tok[4], ln + 1);
        if (!(emissionN >= 0.5 && emissionN <= 2)) throw new CircuitError(`line ${ln + 1}: emission coefficient must be 0.5..2 — physical silicon, honestly bounded, got ${emissionN}`);
      }
    }
    if ((kind === 'Q' || kind === 'P') && !(value > 0)) throw new CircuitError(`line ${ln + 1}: transistor Is must be positive, got ${value}`);
    let vt0 = 0;
    let mosPolarity = 'nmos';
    let lambda = 0.02;
    if (kind === 'M') {
      if (tok.length < 6) throw new CircuitError(`line ${ln + 1}: "${raw}" — mosfets need three nodes (drain gate source), transconductance k, and threshold VT0 — an unstated threshold is a hidden assumption, honestly refused`);
      if (!(value > 0)) throw new CircuitError(`line ${ln + 1}: mosfet transconductance k must be positive, got ${value}`);
      vt0 = parseValue(tok[5], ln + 1);
      if (!(vt0 > 0 && vt0 <= 10)) throw new CircuitError(`line ${ln + 1}: threshold VT0 must be 0..10V — physical silicon, honestly bounded, got ${vt0}`);
      if (tok.length >= 7) {
        for (const extra of tok.slice(7 - 1)) {
          const low = extra.toLowerCase();
          if (low === 'pmos' || low === 'nmos') {
            mosPolarity = low;
          } else if (/^[0-9.]/.test(extra)) {
            lambda = parseValue(extra, ln + 1);
            if (!(lambda >= 0 && lambda <= 1)) throw new CircuitError(`line ${ln + 1}: channel-length modulation lambda must be 0..1 /V — physical, honestly bounded, got ${lambda}`);
          } else {
            throw new CircuitError(`line ${ln + 1}: mosfet trailing tokens are lambda (numeric) or the polarity token nmos/pmos — got "${extra}"`);
          }
        }
      }
    }
    let betaF = 100;
    if ((kind === 'Q' || kind === 'P') && tok.length >= 6) {
      betaF = parseValue(tok[5], ln + 1);
      if (!(betaF >= 1 && betaF <= 1000)) throw new CircuitError(`line ${ln + 1}: betaF must be 1..1000 — physical silicon, honestly bounded, got ${betaF}`);
    }
    for (const n of [a, b, cnode].filter(Boolean)) {
      if (!isGround(n)) nodes.add(n);
    }
    // initial conditions on reactive elements: C<..> <v> ic=<volts>, L<..> <i> ic=<amps> —
    // exact physics seeding the transient history state; absent means zero exactly as before
    let ic0 = null;
    if (kind === 'C' || kind === 'L') {
      const icTok = tok.slice(4).find((t) => t.startsWith('ic='));
      if (icTok !== undefined) {
        ic0 = parseValue(icTok.slice(3), ln + 1);
        if (!Number.isFinite(ic0)) throw new CircuitError(`line ${ln + 1}: bad initial condition on ${name}`);
      }
    }
    components.push({ kind, name, a, b, c: cnode, value, emissionN: kind === 'D' ? emissionN : undefined, betaF: (kind === 'Q' || kind === 'P') ? betaF : undefined, vt0: kind === 'M' ? vt0 : undefined, mosPolarity: kind === 'M' ? mosPolarity : undefined, lambda: kind === 'M' ? lambda : undefined, ic0: ic0 != null ? ic0 : undefined });
  }
  if (components.length === 0) throw new CircuitError('empty netlist — nothing to solve');
  return { components, nodes };
}

function isGround(n) {
  return n === '0' || /^gnd$/i.test(n);
}

function parseValue(tok, line) {
  const m = /^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(meg|k|m|u|n|g|p)?$/i.exec(String(tok).trim());
  if (!m) throw new CircuitError(`line ${line}: cannot parse value "${tok}"`);
  let v = parseFloat(m[1]);
  const suffix = (m[2] || '').toLowerCase();
  const mult = { meg: 1e6, k: 1e3, m: 1e-3, u: 1e-6, n: 1e-9, g: 1e9, p: 1e-12 }[suffix];
  if (mult) v *= mult;
  return v;
}

/** Solve a linear system Ax = b by Gaussian elimination with partial pivoting.
 *  Fixed operation order => IEEE-double deterministic. Throws on singular matrices. */
export function solveLinear(A, b) {
  const n = A.length;
  // augmented copy — never mutate caller memory
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    // partial pivot
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-300) throw new CircuitError('circuit matrix is singular — check for floating nodes or shorted voltage sources');
    if (piv !== col) [M[piv], M[col]] = [M[col], M[piv]];
    const d = M[col][col];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / d;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  const x = new Array(n);
  for (let i = 0; i < n; i++) x[i] = M[i][n] / M[i][i];
  return x;
}

/** Modified Nodal Analysis DC operating point.
 *  Returns { nodeVoltages: {node: volts}, sourceCurrents: {vsource: amps}, determinant-free proof shape }.
 *  Node voltages are absolute w.r.t. ground. Current positive INTO the voltage source's positive terminal. */
export function solveDc(netlistText, opts = {}) {
  const { components: parsedComponents, nodes } = parseNetlist(netlistText);
  // capacitor-open-at-DC is EXACT steady-state physics (dV/dt = 0 means exactly zero
  // current — an open circuit, no approximation) — but it is only honest where the
  // semantics are unambiguous: the small-signal path, where the netlist is the full
  // circuit and the disclosure rides in the result. Bare solveDc keeps the milestone-32
  // refusal — a user handing caps to the DC solver gets educated, not silently served.
  let components = parsedComponents;
  let capsOpened = null;
  let inductorsShorted = null;
  if (opts.capsOpen) {
    const caps = parsedComponents.filter((c) => c.kind === 'C');
    const inductors = parsedComponents.filter((c) => c.kind === 'L');
    // inductor-short-at-DC is EXACT steady-state physics: V = L*dI/dt = 0 means exactly
    // zero volts across the inductor — a voltage constraint, not a small resistance.
    // the exact MNA representation: a zero-volt voltage source between the same nodes —
    // the branch constraint v(a)-v(b) = 0 is exact arithmetic, and the branch current
    // unknown IS the exact DC inductor current. never a milliohm hack that perturbs
    // the answer — the substitution is exact, and it is disclosed.
    if (caps.length > 0 || inductors.length > 0) {
      components = parsedComponents
        .filter((c) => c.kind !== 'C' && c.kind !== 'L')
        .concat(inductors.map((l) => ({ kind: 'V', name: l.name, a: l.a, b: l.b, value: 0, dcShortFor: 'L' })));
      if (caps.length > 0) capsOpened = caps.map((c) => c.name);
      if (inductors.length > 0) inductorsShorted = inductors.map((c) => c.name);
    }
  } else {
    const reactive = components.find((c) => c.kind === 'C' || c.kind === 'L');
    if (reactive) {
      throw new CircuitError(`${reactive.name}: reactive elements belong to AC analysis — the DC operating point of this lane does not model capacitor-open/inductor-short substitution, stated honestly rather than approximated silently. Use the AC solver.`);
    }
  }
  const nodeList = [...nodes].sort(); // fixed order — determinism
  const nodeIndex = new Map(nodeList.map((n, i) => [n, i]));
  const vsrcs = components.filter((c) => c.kind === 'V');
  const opamps = components.filter((c) => c.kind === 'A');
  const n = nodeList.length;
  const m = vsrcs.length;
  const p = opamps.length;
  const size = n + m + p;
  if (n === 0) throw new CircuitError('no non-ground nodes — nothing to solve');

  const A = Array.from({ length: size }, () => new Array(size).fill(0));
  const z = new Array(size).fill(0);
  const idx = (node) => (isGround(node) ? -1 : nodeIndex.get(node));
  // op-amp piecewise region state — only railed op-amps participate; unrailed keep the
  // exact nullor byte-for-byte. Initial region deterministic: all-linear. The stamp is
  // exact in both modes: LINEAR keeps the virtual-short constraint exactly; SATURATED
  // replaces the constraint row with v(out) = rail exactly (the output-current unknown
  // stays — the op-amp still sources whatever current the network draws at the rail).
  const opRegions = new Map(opamps.filter((c) => c.vp != null).map((c) => [c.name, 'lin']));

  for (const c of components) {
    const ia = idx(c.a);
    const ib = idx(c.b);
    if (c.kind === 'R') {
      const g = 1 / c.value;
      if (ia >= 0) A[ia][ia] += g;
      if (ib >= 0) A[ib][ib] += g;
      if (ia >= 0 && ib >= 0) { A[ia][ib] -= g; A[ib][ia] -= g; }
    } else if (c.kind === 'I') {
      // current source: positive value flows FROM a TO b through the source — injects into b... SPICE convention: positive current flows out of node a through the source into node b? Standard MNA: current source from a to b means current leaves a, enters b.
      if (ia >= 0) z[ia] -= c.value;
      if (ib >= 0) z[ib] += c.value;
    } else if (c.kind === 'V') {
      const k = n + vsrcs.indexOf(c);
      if (ia >= 0) { A[ia][k] += 1; A[k][ia] += 1; }
      if (ib >= 0) { A[ib][k] -= 1; A[k][ib] -= 1; }
      z[k] += c.value;
    } else if (c.kind === 'A') {
      // ideal op-amp nullor: output current unknown at column n+m+k (passive sign at the
      // output terminal, same convention as voltage sources); constraint row v(in+)−v(in−)=0
      // exactly — the virtual short is exact arithmetic, not a large finite gain approximation.
      const k = n + m + opamps.indexOf(c);
      const io = idx(c.out);
      const region = opRegions.get(c.name) ?? 'lin';
      if (io >= 0) A[io][k] += 1;
      if (c.vp != null && region !== 'lin') {
        if (io >= 0) A[k][io] += 1;
        z[k] += region === 'high' ? c.vp : c.vn;
      } else {
        if (ia >= 0) A[k][ia] += 1;
        if (ib >= 0) A[k][ib] -= 1;
      }
    }
  }

  const diodes = components.filter((c) => c.kind === 'D');

  const solveStamped = (diodeState, tranState, mosState) => {
    // fresh matrices each iteration — stamping is additive, never incremental
    const Ai = Array.from({ length: size }, () => new Array(size).fill(0));
    const zi = new Array(size).fill(0);
    for (const c of components) {
      const ia = idx(c.a);
      const ib = idx(c.b);
      if (c.kind === 'R') {
        const g = 1 / c.value;
        if (ia >= 0) Ai[ia][ia] += g;
        if (ib >= 0) Ai[ib][ib] += g;
        if (ia >= 0 && ib >= 0) { Ai[ia][ib] -= g; Ai[ib][ia] -= g; }
      } else if (c.kind === 'I') {
        if (ia >= 0) zi[ia] -= c.value;
        if (ib >= 0) zi[ib] += c.value;
      } else if (c.kind === 'V') {
        const k = n + vsrcs.indexOf(c);
        if (ia >= 0) { Ai[ia][k] += 1; Ai[k][ia] += 1; }
        if (ib >= 0) { Ai[ib][k] -= 1; Ai[k][ib] -= 1; }
        zi[k] += c.value;
      } else if (c.kind === 'A') {
        const k = n + m + opamps.indexOf(c);
        const io = idx(c.out);
        const region = opRegions.get(c.name) ?? 'lin';
        if (io >= 0) Ai[io][k] += 1;
        if (c.vp != null && region !== 'lin') {
          if (io >= 0) Ai[k][io] += 1;
          zi[k] += region === 'high' ? c.vp : c.vn;
        } else {
          if (ia >= 0) Ai[k][ia] += 1;
          if (ib >= 0) Ai[k][ib] -= 1;
        }
      } else if (c.kind === 'D') {
        // Shockley companion model at the iteration's operating point:
        // exact tangent conductance Gd plus equivalent current source Ieq = I(Vd) - Gd*Vd.
        // exponent limited at 40 — beyond it the exp is physically meaningless (junction
        // limiting), stated honestly here rather than silently producing Inf/NaN.
        const vd = diodeState.get(c.name) ?? 0;
        const nvt = c.emissionN * VT;
        const arg = Math.min(vd / nvt, 40);
        const ev = Math.exp(arg);
        const gd = (c.value / nvt) * ev;
        const id = c.value * (ev - 1);
        const ieq = id - gd * vd;
        if (ia >= 0) Ai[ia][ia] += gd;
        if (ib >= 0) Ai[ib][ib] += gd;
        if (ia >= 0 && ib >= 0) { Ai[ia][ib] -= gd; Ai[ib][ia] -= gd; }
        // companion current source: Ieq flows from anode to cathode internally — same stamp as I
        if (ia >= 0) zi[ia] -= ieq;
        if (ib >= 0) zi[ib] += ieq;
      } else if (c.kind === 'Q' || c.kind === 'P') {
        // Ebers-Moll transport model (simplified, honest scope: no parasitic resistances,
        // ideal junctions n=1, reverse beta fixed at 1 — documented in the boundary).
        //   Vbe = Vb-Ve, Vbc = Vb-Vc (nodes: a=collector, b=base, c=emitter — NPN)
        //   Ibe = Is/betaF (exp(Vbe/Vt)-1)   flowing B->E
        //   Ibc = Is/1     (exp(Vbc/Vt)-1)   flowing B->C
        //   It  = Is (exp(Vbe/Vt) - exp(Vbc/Vt))  transport current flowing C->E
        // NR companion linearization at the iteration operating point — exactly like the diode.
        const st = tranState.get(c.name) ?? { vbe: 0, vbc: 0 };
        // polarity sigma: +1 NPN, -1 PNP. Junction exponentials use the sigma-signed
        // forward voltage; current constants carry sigma; conductances and the VCCS
        // coupling are sigma-invariant (sigma cancels exactly in the derivative) —
        // derivation documented in docs/CIRCUIT.md.
        const sig = c.kind === 'P' ? -1 : 1;
        const argF = Math.min((sig * st.vbe) / VT, 40);
        const argR = Math.min((sig * st.vbc) / VT, 40);
        const ef = Math.exp(argF);
        const er = Math.exp(argR);
        const is = c.value;
        const betaF = c.betaF ?? 100;
        const gbe = (is / (betaF * VT)) * ef;
        const gbc = (is / VT) * er; // betaR = 1 documented
        const ibe0 = sig * (is / betaF) * (ef - 1);
        const ibc0 = sig * is * (er - 1);
        const it0 = sig * is * (ef - er);
        const gmf = (is / VT) * ef;
        const gmr = (is / VT) * er;
        const ieqbe = ibe0 - gbe * st.vbe;
        const ieqbc = ibc0 - gbc * st.vbc;
        const ieqt = it0 - gmf * st.vbe + gmr * st.vbc;
        const nc = idx(c.a); // collector
        const nb = idx(c.b); // base
        const ne = idx(c.c); // emitter
        // B-E junction: conductance gbe between base/emitter + source ieqbe flowing B->E
        if (nb >= 0) Ai[nb][nb] += gbe;
        if (ne >= 0) Ai[ne][ne] += gbe;
        if (nb >= 0 && ne >= 0) { Ai[nb][ne] -= gbe; Ai[ne][nb] -= gbe; }
        if (nb >= 0) zi[nb] -= ieqbe;
        if (ne >= 0) zi[ne] += ieqbe;
        // B-C junction: conductance gbc between base/collector + source ieqbc flowing B->C
        if (nb >= 0) Ai[nb][nb] += gbc;
        if (nc >= 0) Ai[nc][nc] += gbc;
        if (nb >= 0 && nc >= 0) { Ai[nb][nc] -= gbc; Ai[nc][nb] -= gbc; }
        if (nb >= 0) zi[nb] -= ieqbc;
        if (nc >= 0) zi[nc] += ieqbc;
        // transport VCCS flowing C->E: It = gmf*Vbe - gmr*Vbc + ieqt
        //   = (gmf-gmr)Vb - gmf*Ve + gmr*Vc + ieqt ; stamped as derived in the design notes
        if (nc >= 0) {
          if (nb >= 0) Ai[nc][nb] += gmf - gmr;
          if (ne >= 0) Ai[nc][ne] -= gmf;
          Ai[nc][nc] += gmr;
          zi[nc] -= ieqt;
        }
        if (ne >= 0) {
          if (nb >= 0) Ai[ne][nb] += -gmf + gmr;
          Ai[ne][ne] += gmf;
          if (nc >= 0) Ai[ne][nc] -= gmr;
          zi[ne] += ieqt;
        }
      } else if (c.kind === 'M') {
        // Shichman-Hodges level-1, simplified honest scope: no body effect, no channel-length
        // modulation (lambda = 0), ideal symmetric device — reverse operation swaps the
        // drain/source roles computationally exactly as SPICE does. The model is C1-continuous
        // at every region boundary (gds -> 0 continuously at triode/saturation, gm -> 0 at
        // cutoff), which is what makes undamped Newton converge on it.
        //   nodes: a = drain, b = gate, c = source. sigma: +1 nmos, -1 pmos.
        //   forward voltages: vgs_f = sigma*(vg-vs), vds_f = sigma*(vd-vs)
        //   effective frame at the iteration point (reverse swaps drain/source roles):
        //     vov = vgs_eff - vt0
        //     cutoff      vov <= 0:        ids = 0
        //     triode      0 < vd < vov:    ids = k*(vov*vd - vd^2/2), gm = k*vd, gds = k*(vov-vd)
        //     saturation  vd >= vov > 0:   ids = (k/2)*vov^2,         gm = k*vov, gds = 0
        //   companion: ids ~= ids0 + gm*d(vgs) + gds*d(vds) — exact linearization, fixed order.
        const st = mosState?.get(c.name) ?? { vgs: 0, vds: 0 };
        const sig = c.mosPolarity === 'pmos' ? -1 : 1;
        const k = c.value;
        const vt0 = c.vt0;
        // raw physical signed quantities at the iteration point
        const vgsRaw = st.vgs; // physical vg - vs
        const vdsRaw = st.vds; // physical vd - vs
        const vdsF = sig * vdsRaw;
        // effective frame: reverse operation swaps the drain/source roles exactly
        const reverse = vdsF < 0;
        const vdsEff = reverse ? -vdsF : vdsF;
        // gate relative to the effective source: physical source in normal mode,
        // physical drain in reverse — vgsEff_fwd = sigma*(vg - v_effsrc)
        // normal: sigma*vgsRaw ; reverse: sigma*(vg - vd) = sigma*vgsRaw - sigma*vdsRaw = sigma*vgsRaw - vdsF
        const vgsEff = reverse ? sig * vgsRaw - vdsF : sig * vgsRaw;
        const lam = c.lambda ?? 0.02;
        const vov = vgsEff - vt0;
        let ids0 = 0; let gm = 0; let gds = 0;
        if (vov > 0) {
          // channel-length modulation in BOTH regions — continuous at the boundary exactly;
          // lambda=0 is the documented idealization that makes saturated output nodes genuinely
          // indeterminate (infinite gain) — the singular refusal there is correct physics
          if (vdsEff < vov) {
            const clm = 1 + lam * vdsEff;
            ids0 = k * (vov * vdsEff - (vdsEff * vdsEff) / 2) * clm;
            gm = k * vdsEff * clm;
            gds = k * (vov - vdsEff) * clm + k * (vov * vdsEff - (vdsEff * vdsEff) / 2) * lam;
          } else {
            const clm = 1 + lam * vdsEff;
            ids0 = (k / 2) * vov * vov * clm;
            gm = k * vov * clm;
            gds = (k / 2) * vov * vov * lam;
          }
        }
        // physical-terminal stamps. The device-forward current ids flows into the effective
        // drain and out of the effective source; the physical terminal current carries sigma
        // exactly like the BJT polarity generalization. Derivatives mapped through the swap:
        // normal:  dIds(into physDrain) = sigma*(gm*d(vg-vs)f + gds*d(vd-vs)f)
        //          with d(vg-vs)f = sigma*d(vg-vs), d(vd-vs)f = sigma*d(vd-vs) — sigma cancels.
        // reverse: effective drain = physical source — rows swap and derivative signs follow
        //          the chain rule through vgsEff = sigma*vgs - vdsF, vdsEff = -vdsF.
        // rows: nd = drain (a), ng = gate (b), nsrc = source (c)
        const nd = idx(c.a);
        const ng = idx(c.b);
        const nsrc = idx(c.c);
        // companion constant: ieq = ids0 - gm*vgsEffAtLinearization - gds*vdsEffAtLinearization
        // evaluated in the effective frame, then stamped as a current source between the
        // effective drain/source terminals scaled by sigma into physical terminals.
        const ieq = ids0 - gm * vgsEff - gds * vdsEff;
        // derivative coefficients wrt PHYSICAL node voltages (chain rule through the frame):
        // normal mode, physical drain row (current into drain = sigma*ids):
        //   d/d(vg): +gm ; d/d(vd): +gds ; d/d(vs): -(gm+gds)  — sigma cancels as shown
        //   physical source row: exact negation.
        // reverse mode, current into effective drain (phys source) = sigma*ids:
        //   ids depends on vgsEff = sigma*vgsRaw - vdsF and vdsEff = -vdsF:
        //   d(ids)/d(vg) = gm*sigma*sigma hmm — vgsRaw = vg-vs so d(vgsEff)/d(vg) = sigma;
        //   the sigma factors: current into phys terminal = sigma*ids, and
        //   sigma*gm*d(vgsEff)/d(vg) = sigma*gm*sigma = gm. sigma*gm*d(vgsEff)/d(vd): vdsF = sigma*(vd-vs)
        //   so d(vgsEff)/d(vd) = -sigma thus sigma*gm*(-sigma) = -gm; similarly gds terms.
        if (!reverse) {
          if (nd >= 0) {
            if (ng >= 0) Ai[nd][ng] += gm;
            Ai[nd][nd] += gds;
            if (nsrc >= 0) Ai[nd][nsrc] += -(gm + gds);
            zi[nd] -= sig * ieq;
          }
          if (nsrc >= 0) {
            if (ng >= 0) Ai[nsrc][ng] += -gm;
            if (nd >= 0) Ai[nsrc][nd] += -gds;
            Ai[nsrc][nsrc] += gm + gds;
            zi[nsrc] += sig * ieq;
          }
        } else {
          // effective drain is the physical source, effective source is the physical drain
          if (nsrc >= 0) {
            if (ng >= 0) Ai[nsrc][ng] += gm;
            if (nd >= 0) Ai[nsrc][nd] += -(gm + gds);
            Ai[nsrc][nsrc] += gds;
            zi[nsrc] -= sig * ieq;
          }
          if (nd >= 0) {
            if (ng >= 0) Ai[nd][ng] += -gm;
            if (nsrc >= 0) Ai[nd][nsrc] += -gds;
            Ai[nd][nd] += gm + gds;
            zi[nd] += sig * ieq;
          }
        }
      }
    }
    return solveLinear(Ai, zi);
  };

  let x;
  let iterations = 0;
  const railed = opamps.filter((c) => c.vp != null);
  const regionSigs = new Set(railed.length ? [railed.map(() => 'lin').join(',')] : []); // the all-linear start is already a visited state — a flip returning to it would re-solve the identical first system forever
  const hasQ = components.some((c) => c.kind === 'Q' || c.kind === 'P' || c.kind === 'M');
  for (let regionRound = 0; ; regionRound++) {
    iterations = 0; // per-round iteration count — a region flip re-solves from scratch
  if (diodes.length === 0 && !hasQ) {
    // pure-linear path — still through solveStamped: op-amp region state affects the
    // stamp, so every region round needs freshly stamped matrices, never the stale
    // pre-loop ones (that was the saturating-amp bug caught by the smoke test)
    x = solveStamped(new Map(), new Map(), new Map());
  } else {
    // Newton-Raphson: fixed operation order per iteration, fixed initial state —
    // byte-deterministic on the same IEEE-double platform, exactly like the linear solve.
    const state = new Map(diodes.map((d) => [d.name, 0]));
    const transistors = components.filter((c) => c.kind === 'Q' || c.kind === 'P');
    const tstate = new Map(transistors.map((q) => [q.name, { vbe: 0, vbc: 0 }]));
    const mosfets = components.filter((c) => c.kind === 'M');
    // deterministic conducting-state initialization: all-zero state leaves every mosfet in
    // cutoff — zero conductance everywhere — floating-node singular matrices at iteration 0
    // (the classic mosfet startup problem SPICE solves with gmin hacks that PERTURB the
    // answer). Fixed deterministic initial state instead: gate forward-biased past threshold
    // in the device's own polarity — the converged fixed point is independent of the start,
    // and byte-determinism is preserved because the start itself is fixed arithmetic.
    const mstate = new Map(mosfets.map((m) => {
      const sig = m.mosPolarity === 'pmos' ? -1 : 1;
      return [m.name, { vgs: sig * 1.5 * m.vt0, vds: sig * m.vt0 }];
    }));
    let prev = null;
    const MAX_ITER = 1000;
    // junction-voltage limiting (the deterministic simplification of SPICE's pnjlim):
    // per iteration, no junction voltage may move more than 10 thermal voltages — the
    // exponential's curvature beyond that scale makes undamped Newton overshoot into
    // oscillation, the classical instability. The clamp is inactive near convergence
    // (steps shrink quadratically), so the fixed point is exactly the undamped one —
    // damping shapes the path, never the answer. Fixed operation order, byte-deterministic.
    const limitStep = (raw, old, scale) => {
      const lim = 10 * scale;
      const delta = raw - old;
      if (delta > lim) return old + lim;
      if (delta < -lim) return old - lim;
      return raw;
    };
    let lastDelta = Infinity;
    for (; iterations < MAX_ITER; iterations++) {
      x = solveStamped(state, tstate, mstate);
      for (const q of transistors) {
        const vb = isGround(q.b) ? 0 : x[nodeIndex.get(q.b)];
        const ve = isGround(q.c) ? 0 : x[nodeIndex.get(q.c)];
        const vc = isGround(q.a) ? 0 : x[nodeIndex.get(q.a)];
        const prev2 = tstate.get(q.name) ?? { vbe: 0, vbc: 0 };
        tstate.set(q.name, {
          vbe: limitStep(vb - ve, prev2.vbe, VT),
          vbc: limitStep(vb - vc, prev2.vbc, VT),
        });
      }
      for (const m of mosfets) {
        const vg = isGround(m.b) ? 0 : x[nodeIndex.get(m.b)];
        const vs = isGround(m.c) ? 0 : x[nodeIndex.get(m.c)];
        const vd = isGround(m.a) ? 0 : x[nodeIndex.get(m.a)];
        const prev3 = mstate.get(m.name) ?? { vgs: 0, vds: 0 };
        mstate.set(m.name, {
          vgs: limitStep(vg - vs, prev3.vgs, m.vt0),
          vds: limitStep(vd - vs, prev3.vds, m.vt0),
        });
      }
      let maxDelta = 0;
      const next = new Map();
      for (const d of diodes) {
        const va = isGround(d.a) ? 0 : x[nodeIndex.get(d.a)];
        const vb = isGround(d.b) ? 0 : x[nodeIndex.get(d.b)];
        const raw = va - vb;
        next.set(d.name, limitStep(raw, state.get(d.name) ?? 0, d.emissionN * VT));
      }
      if (prev != null) {
        for (let i = 0; i < n; i++) maxDelta = Math.max(maxDelta, Math.abs(x[i] - prev[i]));
        lastDelta = maxDelta;
        if (maxDelta < 1e-9) { iterations++; break; }
      }
      for (const [k, v] of next) state.set(k, v);
      prev = x;
    }
    if (iterations >= MAX_ITER) {
      // the honest residual is the final node-voltage movement — the actual convergence
      // metric — never a vacuous self-consistency of the last state update
      throw new CircuitError(`nonlinear solve did not converge in ${MAX_ITER} iterations (final node-voltage movement ${lastDelta} — the true convergence metric) — honest refusal rather than an approximate operating point presented as exact`);
    }
  }

    if (railed.length === 0) break;
    // complementarity consistency — the exact piecewise-ideal semantics: LINEAR requires
    // vn <= vout <= vp (inclusive — the exact boundary is measure-zero, treated as linear);
    // SAT-HIGH requires vd = v(in+) - v(in-) >= 0 (the input polarity driving the output up);
    // SAT-LOW requires vd <= 0. An offender flips one region step toward consistency and the
    // whole circuit re-solves — exact fixed-point over a finite region space, byte-deterministic.
    let flipped = false;
    for (const c of railed) {
      const region = opRegions.get(c.name);
      const vout = isGround(c.out) ? 0 : x[nodeIndex.get(c.out)];
      const vp = isGround(c.a) ? 0 : x[nodeIndex.get(c.a)];
      const vm = isGround(c.b) ? 0 : x[nodeIndex.get(c.b)];
      const vd = vp - vm;
      if (region === 'lin') {
        if (vout > c.vp) { opRegions.set(c.name, 'high'); flipped = true; }
        else if (vout < c.vn) { opRegions.set(c.name, 'low'); flipped = true; }
      } else if (region === 'high') {
        if (vd < 0) { opRegions.set(c.name, 'lin'); flipped = true; }
      } else if (vd > 0) { opRegions.set(c.name, 'lin'); flipped = true; }
    }
    if (!flipped) break;
    const sig = railed.map((c) => opRegions.get(c.name)).join(',');
    if (regionSigs.has(sig)) {
      throw new CircuitError(`op-amp region assignment oscillates (${sig} revisited) — positive-feedback degenerate input: the piecewise model has no unique consistent state here, honestly refused rather than arbitrarily resolved`);
    }
    regionSigs.add(sig);
    if (regionRound > 24) {
      throw new CircuitError('op-amp region search exceeded 24 rounds — degenerate feedback topology, honestly refused');
    }
  }

  const nodeVoltages = {};
  for (const node of nodeList) nodeVoltages[node] = x[nodeIndex.get(node)];
  const sourceCurrents = {};
  vsrcs.forEach((c, i) => { sourceCurrents[c.name] = x[n + i]; });
  const diodeStates = {};
  for (const d of diodes) {
    const va = isGround(d.a) ? 0 : x[nodeIndex.get(d.a)];
    const vb = isGround(d.b) ? 0 : x[nodeIndex.get(d.b)];
    const vd = va - vb;
    const nvt = d.emissionN * VT;
    diodeStates[d.name] = { vd, id: d.value * (Math.exp(Math.min(vd / nvt, 40)) - 1) };
  }
  const transistorStates = {};
  for (const q of components.filter((c) => c.kind === 'Q' || c.kind === 'P')) {
    const sig = q.kind === 'P' ? -1 : 1;
    const vb = isGround(q.b) ? 0 : x[nodeIndex.get(q.b)];
    const ve = isGround(q.c) ? 0 : x[nodeIndex.get(q.c)];
    const vc = isGround(q.a) ? 0 : x[nodeIndex.get(q.a)];
    const vbe = sig * (vb - ve); // device-forward convention: positive means forward-biased
    const vbc = sig * (vb - vc);
    const ef = Math.exp(Math.min(vbe / VT, 40));
    const er = Math.exp(Math.min(vbc / VT, 40));
    const betaF = q.betaF ?? 100;
    const ibe = sig * (q.value / betaF) * (ef - 1);
    const ibc = sig * q.value * (er - 1);
    const it = sig * q.value * (ef - er);
    transistorStates[q.name] = { vbe, vbc, ib: ibe + ibc, ic: it - ibc, ie: -(it + ibe), vce: sig * (vc - ve), polarity: q.kind === 'P' ? 'pnp' : 'npn' };
  }
  const mosfetStates = {};
  for (const m of components.filter((c) => c.kind === 'M')) {
    const sig = m.mosPolarity === 'pmos' ? -1 : 1;
    const vg = isGround(m.b) ? 0 : x[nodeIndex.get(m.b)];
    const vs = isGround(m.c) ? 0 : x[nodeIndex.get(m.c)];
    const vd = isGround(m.a) ? 0 : x[nodeIndex.get(m.a)];
    const vdsF = sig * (vd - vs);
    const reverse = vdsF < 0;
    const vdsEff = reverse ? -vdsF : vdsF;
    const vgsEff = reverse ? sig * (vg - vs) - vdsF : sig * (vg - vs);
    const lam = m.lambda ?? 0.02;
    const vov = vgsEff - m.vt0;
    let ids = 0; let region = 'cutoff';
    if (vov > 0) {
      if (vdsEff < vov) {
        ids = m.value * (vov * vdsEff - (vdsEff * vdsEff) / 2) * (1 + lam * vdsEff);
        region = 'triode';
      } else {
        ids = (m.value / 2) * vov * vov * (1 + lam * vdsEff);
        region = 'saturation';
      }
    }
    // signed terminal currents, passive convention (positive INTO the terminal):
    // into physical drain = +/-sig*ids (normal/reverse), into source the negation, gate zero.
    const iDrain = sig * ids * (reverse ? -1 : 1);
    mosfetStates[m.name] = {
      polarity: m.mosPolarity, region, reverse,
      vgs: sig * (vg - vs), vds: sig * (vd - vs), // device-forward convention like the BJT
      id: iDrain, is: -iDrain, ig: 0, lambda: lam,
    };
  }
  const opampStates = {};
  opamps.forEach((c, k) => {
    const vout = isGround(c.out) ? 0 : x[nodeIndex.get(c.out)];
    opampStates[c.name] = {
      vout,
      iout: x[n + m + k],
      region: c.vp != null ? opRegions.get(c.name) : 'unrailed-nullor',
      note: 'passive sign at the output terminal — positive iout means current flows into the op-amp (sinking), negative means it delivers current to the node',
    };
  });
  return {
    nodeVoltages,
    transistorStates,
    mosfetStates,
    opampStates,
    capsOpenedAtDc: capsOpened,
    inductorsShortedAtDc: inductorsShorted,
    sourceCurrents,
    diodeStates,
    nonlinearIterations: (diodes.length || hasQ) ? iterations : 0,
    nodeCount: n,
    voltageSourceCount: m,
    componentCount: components.length,
  };
}

// thermal voltage fixed at the documented 300K reference — not temperature-variable in this lane
export const VT = 25.85e-3;

/** Series/parallel sanity helpers for verification and UI display. */
export function voltageDivider(vin, r1, r2) {
  return vin * (r2 / (r1 + r2));
}

// ---------- AC small-signal phasor analysis (complex arithmetic) ----------
// Complex values are [re, im] pairs. Every arithmetic helper has a fixed operation
// order, so results are IEEE-double byte-deterministic exactly like the DC solver.

function cadd(x, y) { return [x[0] + y[0], x[1] + y[1]]; }
function csub(x, y) { return [x[0] - y[0], x[1] - y[1]]; }
function cmul(x, y) { return [x[0] * y[0] - x[1] * y[1], x[0] * y[1] + x[1] * y[0]]; }
function cdiv(x, y) {
  const d = y[0] * y[0] + y[1] * y[1];
  return [(x[0] * y[0] + x[1] * y[1]) / d, (x[1] * y[0] - x[0] * y[1]) / d];
}
function cabs(x) { return Math.hypot(x[0], x[1]); }

/** Complex Gaussian elimination with partial pivoting — fixed operation order. */
export function solveLinearComplex(A, b) {
  const n = A.length;
  const M = A.map((row, i) => [...row.map((v) => [v[0], v[1]]), [b[i][0], b[i][1]]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (cabs(M[r][col]) > cabs(M[piv][col])) piv = r;
    }
    if (cabs(M[piv][col]) < 1e-300) throw new CircuitError('circuit matrix is singular at this frequency — check for floating nodes, open capacitors isolating a node, or shorted voltage sources');
    if (piv !== col) [M[piv], M[col]] = [M[col], M[piv]];
    const d = M[col][col];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = cdiv(M[r][col], d);
      if (f[0] === 0 && f[1] === 0) continue;
      for (let c = col; c <= n; c++) M[r][c] = csub(M[r][c], cmul(f, M[col][c]));
    }
  }
  const x = new Array(n);
  for (let i = 0; i < n; i++) x[i] = cdiv(M[i][n], M[i][i]);
  return x;
}

function phasorOut(pair) {
  return {
    re: pair[0],
    im: pair[1],
    magnitude: Math.hypot(pair[0], pair[1]),
    phaseDeg: (Math.atan2(pair[1], pair[0]) * 180) / Math.PI,
  };
}

/** AC small-signal phasor analysis at a single frequency (Hz, must be positive).
 *  Sources are zero-phase real-amplitude phasors — an honest, documented simplification.
 *  R: admittance 1/R. C: admittance jωC. L: admittance 1/(jωL) = -j/(ωL).
 *  Returns { frequencyHz, omega, nodeVoltages: {node: {re,im,magnitude,phaseDeg}}, sourceCurrents } */
export function solveAc(netlistText, frequencyHz) {
  if (!Number.isFinite(frequencyHz) || frequencyHz <= 0) {
    throw new CircuitError(`AC analysis needs a positive frequency in Hz, got ${frequencyHz} — frequency zero is the DC problem, and this lane keeps DC and AC separate honestly`);
  }
  const { components, nodes } = parseNetlist(netlistText);
  const nonlinear = components.find((c) => c.kind === 'D' || c.kind === 'Q' || c.kind === 'P' || c.kind === 'M');
  if (nonlinear) {
    throw new CircuitError(`${nonlinear.name}: nonlinear elements (diodes/transistors) have no phasor meaning — small-signal analysis of a nonlinear element without an operating-point linearization is physically meaningless, not an approximation. Solve the DC operating point honestly, or remove the nonlinear element.`);
  }
  const omega = 2 * Math.PI * frequencyHz;
  const nodeList = [...nodes].sort();
  const nodeIndex = new Map(nodeList.map((n, i) => [n, i]));
  const vsrcs = components.filter((c) => c.kind === 'V');
  const opamps = components.filter((c) => c.kind === 'A');
  const n = nodeList.length;
  const m = vsrcs.length;
  const p = opamps.length;
  const size = n + m + p;
  if (n === 0) throw new CircuitError('no non-ground nodes — nothing to solve');

  const zero = () => [0, 0];
  const A = Array.from({ length: size }, () => Array.from({ length: size }, zero));
  const z = Array.from({ length: size }, zero);
  const idx = (node) => (isGround(node) ? -1 : nodeIndex.get(node));

  const stampAdmittance = (ia, ib, y) => {
    if (ia >= 0) A[ia][ia] = cadd(A[ia][ia], y);
    if (ib >= 0) A[ib][ib] = cadd(A[ib][ib], y);
    if (ia >= 0 && ib >= 0) {
      A[ia][ib] = csub(A[ia][ib], y);
      A[ib][ia] = csub(A[ib][ia], y);
    }
  };

  for (const c of components) {
    const ia = idx(c.a);
    const ib = idx(c.b);
    if (c.kind === 'R') {
      stampAdmittance(ia, ib, [1 / c.value, 0]);
    } else if (c.kind === 'C') {
      stampAdmittance(ia, ib, [0, omega * c.value]);
    } else if (c.kind === 'L') {
      stampAdmittance(ia, ib, [0, -1 / (omega * c.value)]);
    } else if (c.kind === 'I') {
      if (ia >= 0) z[ia] = csub(z[ia], [c.value, 0]);
      if (ib >= 0) z[ib] = cadd(z[ib], [c.value, 0]);
    } else if (c.kind === 'V') {
      const k = n + vsrcs.indexOf(c);
      if (ia >= 0) { A[ia][k] = cadd(A[ia][k], [1, 0]); A[k][ia] = cadd(A[k][ia], [1, 0]); }
      if (ib >= 0) { A[ib][k] = csub(A[ib][k], [1, 0]); A[k][ib] = csub(A[k][ib], [1, 0]); }
      z[k] = cadd(z[k], [c.value, 0]);
    } else if (c.kind === 'A') {
      // ideal op-amp nullor — frequency-independent exact constraint v(in+)−v(in−)=0
      const k = n + m + opamps.indexOf(c);
      const io = idx(c.out);
      if (io >= 0) A[io][k] = cadd(A[io][k], [1, 0]);
      if (ia >= 0) A[k][ia] = cadd(A[k][ia], [1, 0]);
      if (ib >= 0) A[k][ib] = csub(A[k][ib], [1, 0]);
    }
  }

  const x = solveLinearComplex(A, z);
  const nodeVoltages = {};
  for (const node of nodeList) nodeVoltages[node] = phasorOut(x[nodeIndex.get(node)]);
  const sourceCurrents = {};
  vsrcs.forEach((c, i) => { sourceCurrents[c.name] = phasorOut(x[n + i]); });
  const mosfetStates = {};
  for (const m of components.filter((c) => c.kind === 'M')) {
    const sig = m.mosPolarity === 'pmos' ? -1 : 1;
    const vg = isGround(m.b) ? 0 : x[nodeIndex.get(m.b)];
    const vs = isGround(m.c) ? 0 : x[nodeIndex.get(m.c)];
    const vd = isGround(m.a) ? 0 : x[nodeIndex.get(m.a)];
    const vdsF = sig * (vd - vs);
    const reverse = vdsF < 0;
    const vdsEff = reverse ? -vdsF : vdsF;
    const vgsEff = reverse ? sig * (vg - vs) - vdsF : sig * (vg - vs);
    const lam = m.lambda ?? 0.02;
    const vov = vgsEff - m.vt0;
    let ids = 0; let region = 'cutoff';
    if (vov > 0) {
      if (vdsEff < vov) {
        ids = m.value * (vov * vdsEff - (vdsEff * vdsEff) / 2) * (1 + lam * vdsEff);
        region = 'triode';
      } else {
        ids = (m.value / 2) * vov * vov * (1 + lam * vdsEff);
        region = 'saturation';
      }
    }
    // signed terminal currents, passive convention (positive INTO the terminal):
    // into physical drain = +/-sig*ids (normal/reverse), into source the negation, gate zero.
    const iDrain = sig * ids * (reverse ? -1 : 1);
    mosfetStates[m.name] = {
      polarity: m.mosPolarity, region, reverse,
      vgs: sig * (vg - vs), vds: sig * (vd - vs), // device-forward convention like the BJT
      id: iDrain, is: -iDrain, ig: 0, lambda: lam,
    };
  }
  const opampStates = {};
  opamps.forEach((c, k) => {
    opampStates[c.name] = {
      vout: isGround(c.out) ? { re: 0, im: 0, magnitude: 0, phaseDeg: 0 } : phasorOut(x[nodeIndex.get(c.out)]),
      iout: phasorOut(x[n + m + k]),
    };
  });
  return {
    frequencyHz,
    omega,
    nodeVoltages,
    opampStates,
    sourceCurrents,
    nodeCount: n,
    voltageSourceCount: m,
    componentCount: components.length,
  };
}

/** Frequency sweep — solveAc at each frequency in order, byte-deterministic. */
export function solveAcSweep(netlistText, frequencies) {
  if (!Array.isArray(frequencies) || frequencies.length === 0) throw new CircuitError('sweep needs a non-empty frequency list');
  if (frequencies.length > 1000) throw new CircuitError('sweep capped at 1000 points — documented bound, not a limit of the math');
  return frequencies.map((f) => solveAc(netlistText, f));
}

/** Transient analysis — backward-Euler time stepping with exact companion models.
 *  Capacitor: I(t+dt) = C/dt·(V(t+dt) − V(t)) → conductance C/dt + history current source.
 *  Inductor:  I(t+dt) = I(t) + dt/L·V(t+dt)   → conductance dt/L + history current source.
 *  Sources step on at t=0 (documented): the classic step response. Capacitors start at 0V,
 *  inductors at 0A — initial-condition injection is honestly not built yet.
 *  Nonlinear elements (D/Q) solve per-timestep by the same Newton-Raphson companion
 *  machinery as the DC solver, continuing from the previous timestep as initial guess —
 *  fixed operation order throughout, byte-deterministic on the same IEEE-double platform.
 *  Backward Euler is first-order implicit and unconditionally stable — the documented
 *  integration honesty: not trapezoidal (no second-order accuracy claim), timestep error
 *  is real and the caller chooses dt; the solver never hides it. */
export function solveTransient(netlistText, { dt, steps } = {}) {
  if (!(dt > 0) || !Number.isFinite(dt)) throw new CircuitError(`transient needs a positive finite timestep in seconds, got ${dt}`);
  if (!Number.isInteger(steps) || steps < 1) throw new CircuitError('transient needs a positive integer step count');
  if (steps > 100000) throw new CircuitError('transient capped at 100000 steps — documented bound, not a limit of the math');
  if (dt * steps > 1e6) throw new CircuitError('transient total time capped at 1e6 seconds — documented bound');
  const { components, nodes } = parseNetlist(netlistText);

  const nodeList = [...nodes].sort();
  const nodeIndex = new Map(nodeList.map((n, i) => [n, i]));
  const vsrcs = components.filter((c) => c.kind === 'V');
  const opamps = components.filter((c) => c.kind === 'A');
  const n = nodeList.length;
  const m = vsrcs.length;
  const p = opamps.length;
  const size = n + m + p;
  if (n === 0) throw new CircuitError('no non-ground nodes — nothing to solve');
  const idx = (node) => (isGround(node) ? -1 : nodeIndex.get(node));

  // history state: capacitor voltages and inductor currents, zero initial conditions documented
  const caps = components.filter((c) => c.kind === 'C');
  const inductors = components.filter((c) => c.kind === 'L');
  const diodes = components.filter((c) => c.kind === 'D');
  const transistors = components.filter((c) => c.kind === 'Q' || c.kind === 'P');
  const mosfets = components.filter((c) => c.kind === 'M');
  const mState = new Map(mosfets.map((m) => {
    const sig = m.mosPolarity === 'pmos' ? -1 : 1;
    return [m.name, { vgs: sig * 1.5 * m.vt0, vds: sig * m.vt0 }];
  }));
  const opRegions = new Map(opamps.filter((c) => c.vp != null).map((c) => [c.name, 'lin']));
  const capV = new Map(caps.map((c) => [c.name, c.ic0 ?? 0]));
  const indI = new Map(inductors.map((c) => [c.name, c.ic0 ?? 0]));
  const dState = new Map(diodes.map((d) => [d.name, 0]));
  const tState = new Map(transistors.map((q) => [q.name, { vbe: 0, vbc: 0 }]));

  const stampAndSolve = () => {
    const A = Array.from({ length: size }, () => new Array(size).fill(0));
    const z = new Array(size).fill(0);
    for (const c of components) {
      const ia = idx(c.a);
      const ib = idx(c.b);
      if (c.kind === 'R') {
        const g = 1 / c.value;
        if (ia >= 0) A[ia][ia] += g;
        if (ib >= 0) A[ib][ib] += g;
        if (ia >= 0 && ib >= 0) { A[ia][ib] -= g; A[ib][ia] -= g; }
      } else if (c.kind === 'I') {
        if (ia >= 0) z[ia] -= c.value;
        if (ib >= 0) z[ib] += c.value;
      } else if (c.kind === 'V') {
        const k = n + vsrcs.indexOf(c);
        if (ia >= 0) { A[ia][k] += 1; A[k][ia] += 1; }
        if (ib >= 0) { A[ib][k] -= 1; A[k][ib] -= 1; }
        z[k] += c.value;
      } else if (c.kind === 'A') {
        // ideal op-amp nullor — time-invariant exact constraint; railed op-amps stamp
        // per-region exactly as in the DC solver: linear keeps the virtual short,
        // saturated pins v(out) = rail exactly
        const k = n + m + opamps.indexOf(c);
        const io = idx(c.out);
        const region = opRegions.get(c.name) ?? 'lin';
        if (io >= 0) A[io][k] += 1;
        if (c.vp != null && region !== 'lin') {
          if (io >= 0) A[k][io] += 1;
          z[k] += region === 'high' ? c.vp : c.vn;
        } else {
          if (ia >= 0) A[k][ia] += 1;
          if (ib >= 0) A[k][ib] -= 1;
        }
      } else if (c.kind === 'C') {
        // backward-Euler companion: conductance C/dt; history constant current
        // source value -(C/dt)·V_prev flowing a→b → z[ia] += (C/dt)·V_prev, z[ib] -= it
        const g = c.value / dt;
        const vprev = capV.get(c.name) ?? 0;
        const iconst = -g * vprev;
        if (ia >= 0) A[ia][ia] += g;
        if (ib >= 0) A[ib][ib] += g;
        if (ia >= 0 && ib >= 0) { A[ia][ib] -= g; A[ib][ia] -= g; }
        if (ia >= 0) z[ia] -= iconst;
        if (ib >= 0) z[ib] += iconst;
      } else if (c.kind === 'L') {
        // backward-Euler companion: conductance dt/L; history constant current
        // source value I_prev flowing a→b
        const g = dt / c.value;
        const iprev = indI.get(c.name) ?? 0;
        if (ia >= 0) A[ia][ia] += g;
        if (ib >= 0) A[ib][ib] += g;
        if (ia >= 0 && ib >= 0) { A[ia][ib] -= g; A[ib][ia] -= g; }
        if (ia >= 0) z[ia] -= iprev;
        if (ib >= 0) z[ib] += iprev;
      } else if (c.kind === 'D') {
        const vd = dState.get(c.name) ?? 0;
        const nvt = c.emissionN * VT;
        const arg = Math.min(vd / nvt, 40);
        const ev = Math.exp(arg);
        const gd = (c.value / nvt) * ev;
        const id = c.value * (ev - 1);
        const ieq = id - gd * vd;
        if (ia >= 0) A[ia][ia] += gd;
        if (ib >= 0) A[ib][ib] += gd;
        if (ia >= 0 && ib >= 0) { A[ia][ib] -= gd; A[ib][ia] -= gd; }
        if (ia >= 0) z[ia] -= ieq;
        if (ib >= 0) z[ib] += ieq;
      } else if (c.kind === 'Q' || c.kind === 'P') {
        const st = tState.get(c.name) ?? { vbe: 0, vbc: 0 };
        // polarity sigma exactly as in the DC stamper — derivation in docs/CIRCUIT.md
        const sig = c.kind === 'P' ? -1 : 1;
        const ef = Math.exp(Math.min((sig * st.vbe) / VT, 40));
        const er = Math.exp(Math.min((sig * st.vbc) / VT, 40));
        const is = c.value;
        const betaF = c.betaF ?? 100;
        const gbe = (is / (betaF * VT)) * ef;
        const gbc = (is / VT) * er;
        const ibe0 = sig * (is / betaF) * (ef - 1);
        const ibc0 = sig * is * (er - 1);
        const it0 = sig * is * (ef - er);
        const gmf = (is / VT) * ef;
        const gmr = (is / VT) * er;
        const ieqbe = ibe0 - gbe * st.vbe;
        const ieqbc = ibc0 - gbc * st.vbc;
        const ieqt = it0 - gmf * st.vbe + gmr * st.vbc;
        const nc = idx(c.a);
        const nb = idx(c.b);
        const ne = idx(c.c);
        if (nb >= 0) A[nb][nb] += gbe;
        if (ne >= 0) A[ne][ne] += gbe;
        if (nb >= 0 && ne >= 0) { A[nb][ne] -= gbe; A[ne][nb] -= gbe; }
        if (nb >= 0) z[nb] -= ieqbe;
        if (ne >= 0) z[ne] += ieqbe;
        if (nb >= 0) A[nb][nb] += gbc;
        if (nc >= 0) A[nc][nc] += gbc;
        if (nb >= 0 && nc >= 0) { A[nb][nc] -= gbc; A[nc][nb] -= gbc; }
        if (nb >= 0) z[nb] -= ieqbc;
        if (nc >= 0) z[nc] += ieqbc;
        if (nc >= 0) {
          if (nb >= 0) A[nc][nb] += gmf - gmr;
          if (ne >= 0) A[nc][ne] -= gmf;
          A[nc][nc] += gmr;
          z[nc] -= ieqt;
        }
        if (ne >= 0) {
          if (nb >= 0) A[ne][nb] += -gmf + gmr;
          A[ne][ne] += gmf;
          if (nc >= 0) A[ne][nc] -= gmr;
          z[ne] += ieqt;
        }
      } else if (c.kind === 'M') {
        // mosfet companion stamping identical in derivation to the DC solver — the same
        // reverse-aware sigma-general frame, lambda modulation, and stamp structure
        const st = mState.get(c.name) ?? { vgs: 0, vds: 0 };
        const sig = c.mosPolarity === 'pmos' ? -1 : 1;
        const k = c.value;
        const vt0 = c.vt0;
        const lam = c.lambda ?? 0.02;
        const vgsRaw = st.vgs;
        const vdsRaw = st.vds;
        const vdsF = sig * vdsRaw;
        const reverse = vdsF < 0;
        const vdsEff = reverse ? -vdsF : vdsF;
        const vgsEff = reverse ? sig * vgsRaw - vdsF : sig * vgsRaw;
        const vov = vgsEff - vt0;
        let ids0 = 0; let gm = 0; let gds = 0;
        if (vov > 0) {
          if (vdsEff < vov) {
            const clm = 1 + lam * vdsEff;
            ids0 = k * (vov * vdsEff - (vdsEff * vdsEff) / 2) * clm;
            gm = k * vdsEff * clm;
            gds = k * (vov - vdsEff) * clm + k * (vov * vdsEff - (vdsEff * vdsEff) / 2) * lam;
          } else {
            const clm = 1 + lam * vdsEff;
            ids0 = (k / 2) * vov * vov * clm;
            gm = k * vov * clm;
            gds = (k / 2) * vov * vov * lam;
          }
        }
        const ieq = ids0 - gm * vgsEff - gds * vdsEff;
        const nd = idx(c.a);
        const ng = idx(c.b);
        const nsrc = idx(c.c);
        if (!reverse) {
          if (nd >= 0) {
            if (ng >= 0) A[nd][ng] += gm;
            A[nd][nd] += gds;
            if (nsrc >= 0) A[nd][nsrc] += -(gm + gds);
            z[nd] -= sig * ieq;
          }
          if (nsrc >= 0) {
            if (ng >= 0) A[nsrc][ng] += -gm;
            if (nd >= 0) A[nsrc][nd] += -gds;
            A[nsrc][nsrc] += gm + gds;
            z[nsrc] += sig * ieq;
          }
        } else {
          if (nsrc >= 0) {
            if (ng >= 0) A[nsrc][ng] += gm;
            if (nd >= 0) A[nsrc][nd] += -(gm + gds);
            A[nsrc][nsrc] += gds;
            z[nsrc] -= sig * ieq;
          }
          if (nd >= 0) {
            if (ng >= 0) A[nd][ng] += -gm;
            if (nsrc >= 0) A[nd][nsrc] += -gds;
            A[nd][nd] += gm + gds;
            z[nd] += sig * ieq;
          }
        }
      }
    }
    return solveLinear(A, z);
  };

  const times = [];
  const series = {};
  for (const node of nodeList) series[node] = [];
  const deviceSeries = {};
  const iterationsPerStep = [];
  let totalIterations = 0;

  for (let step = 0; step < steps; step++) {
    // Newton-Raphson per timestep — converges linearly-stamped system with nonlinear companions
    let x = null;
    let prev = null;
    let iterations = 0;
    const MAX_ITER = 1000;
    for (let regionRound = 0; ; regionRound++) {
      iterations = 0;
      prev = null;
    for (; iterations < MAX_ITER; iterations++) {
      x = stampAndSolve();
      if (diodes.length === 0 && transistors.length === 0 && mosfets.length === 0) { iterations++; break; }
      let maxDelta = 0;
      if (prev != null) {
        for (let i = 0; i < n; i++) maxDelta = Math.max(maxDelta, Math.abs(x[i] - prev[i]));
      }
      // update nonlinear state from this iteration before the convergence verdict —
      // the next iteration (if any) linearizes at the newest point, fixed order.
      // junction-voltage limiting exactly as in the DC solver: max 10 thermal voltages
      // of movement per junction per iteration — path damping, fixed point untouched.
      for (const d of diodes) {
        const va = isGround(d.a) ? 0 : x[nodeIndex.get(d.a)];
        const vb = isGround(d.b) ? 0 : x[nodeIndex.get(d.b)];
        const raw = va - vb;
        const old = dState.get(d.name) ?? 0;
        const lim = 10 * d.emissionN * VT;
        const delta = raw - old;
        dState.set(d.name, delta > lim ? old + lim : delta < -lim ? old - lim : raw);
      }
      for (const q of transistors) {
        const vb = isGround(q.b) ? 0 : x[nodeIndex.get(q.b)];
        const ve = isGround(q.c) ? 0 : x[nodeIndex.get(q.c)];
        const vc = isGround(q.a) ? 0 : x[nodeIndex.get(q.a)];
        const prev2 = tState.get(q.name) ?? { vbe: 0, vbc: 0 };
        const limT = 10 * VT;
        const cl = (raw, old) => {
          const delta = raw - old;
          return delta > limT ? old + limT : delta < -limT ? old - limT : raw;
        };
        tState.set(q.name, { vbe: cl(vb - ve, prev2.vbe), vbc: cl(vb - vc, prev2.vbc) });
      }
      for (const m of mosfets) {
        const vg = isGround(m.b) ? 0 : x[nodeIndex.get(m.b)];
        const vs = isGround(m.c) ? 0 : x[nodeIndex.get(m.c)];
        const vd = isGround(m.a) ? 0 : x[nodeIndex.get(m.a)];
        const prev3 = mState.get(m.name) ?? { vgs: 0, vds: 0 };
        const limM = 10 * m.vt0;
        const clm2 = (raw, old) => {
          const delta = raw - old;
          return delta > limM ? old + limM : delta < -limM ? old - limM : raw;
        };
        mState.set(m.name, { vgs: clm2(vg - vs, prev3.vgs), vds: clm2(vd - vs, prev3.vds) });
      }
      if (prev != null && maxDelta < 1e-9) { iterations++; break; }
      prev = x;
    }
    if (iterations >= MAX_ITER) {
      throw new CircuitError(`transient step ${step} (t=${step * dt}s) did not converge in ${MAX_ITER} iterations — honest refusal rather than a wrong waveform presented as exact`);
    }
    // op-amp region consistency at this timestep — the same exact complementarity as the
    // DC solver. regions persist across steps as the deterministic initial guess; a flip
    // re-solves the step entirely. nonlinear junction state mutation across an aborted
    // round is sound: the converged fixed point is independent of the NR path exactly.
    const railedT = opamps.filter((c) => c.vp != null);
    if (railedT.length === 0) break;
    let flippedT = false;
    for (const c of railedT) {
      const region = opRegions.get(c.name);
      const vout = isGround(c.out) ? 0 : x[nodeIndex.get(c.out)];
      const vplus = isGround(c.a) ? 0 : x[nodeIndex.get(c.a)];
      const vminus = isGround(c.b) ? 0 : x[nodeIndex.get(c.b)];
      const vdiff = vplus - vminus;
      if (region === 'lin') {
        if (vout > c.vp) { opRegions.set(c.name, 'high'); flippedT = true; }
        else if (vout < c.vn) { opRegions.set(c.name, 'low'); flippedT = true; }
      } else if (region === 'high') {
        if (vdiff < 0) { opRegions.set(c.name, 'lin'); flippedT = true; }
      } else if (vdiff > 0) { opRegions.set(c.name, 'lin'); flippedT = true; }
    }
    if (!flippedT) break;
    if (regionRound > 12) {
      throw new CircuitError(`transient step ${step} (t=${step * dt}s): op-amp region search exceeded 12 rounds — degenerate feedback at this timestep, honestly refused`);
    }
    }
    totalIterations += iterations;
    iterationsPerStep.push(iterations);

    // record and advance history in fixed order
    times.push(step * dt + dt); // backward-Euler solution addresses the END of each step
    for (const node of nodeList) series[node].push(x[nodeIndex.get(node)]);
    for (const c of caps) {
      const va = isGround(c.a) ? 0 : x[nodeIndex.get(c.a)];
      const vb = isGround(c.b) ? 0 : x[nodeIndex.get(c.b)];
      capV.set(c.name, va - vb);
    }
    for (const c of inductors) {
      const va = isGround(c.a) ? 0 : x[nodeIndex.get(c.a)];
      const vb = isGround(c.b) ? 0 : x[nodeIndex.get(c.b)];
      indI.set(c.name, (indI.get(c.name) ?? 0) + (dt / c.value) * (va - vb));
    }
    for (const d of diodes) {
      const va = isGround(d.a) ? 0 : x[nodeIndex.get(d.a)];
      const vb = isGround(d.b) ? 0 : x[nodeIndex.get(d.b)];
      const vd = va - vb;
      const nvt = d.emissionN * VT;
      (deviceSeries[d.name] ??= { vd: [], id: [] }).vd.push(vd);
      deviceSeries[d.name].id.push(d.value * (Math.exp(Math.min(vd / nvt, 40)) - 1));
    }
    for (const q of transistors) {
      const sig = q.kind === 'P' ? -1 : 1;
      const vb = isGround(q.b) ? 0 : x[nodeIndex.get(q.b)];
      const ve = isGround(q.c) ? 0 : x[nodeIndex.get(q.c)];
      const vc = isGround(q.a) ? 0 : x[nodeIndex.get(q.a)];
      const vbe = sig * (vb - ve);
      const vbc = sig * (vb - vc);
      const ef = Math.exp(Math.min(vbe / VT, 40));
      const er = Math.exp(Math.min(vbc / VT, 40));
      const betaF = q.betaF ?? 100;
      const ibe = sig * (q.value / betaF) * (ef - 1);
      const ibc = sig * q.value * (er - 1);
      const it = sig * q.value * (ef - er);
      const rec = (deviceSeries[q.name] ??= { vbe: [], ic: [], ie: [] });
      rec.vbe.push(vbe);
      rec.ic.push(it - ibc);
      rec.ie.push(-(it + ibe));
    }
    for (const m of mosfets) {
      const sig = m.mosPolarity === 'pmos' ? -1 : 1;
      const vg = isGround(m.b) ? 0 : x[nodeIndex.get(m.b)];
      const vs = isGround(m.c) ? 0 : x[nodeIndex.get(m.c)];
      const vd = isGround(m.a) ? 0 : x[nodeIndex.get(m.a)];
      const vdsF = sig * (vd - vs);
      const reverse = vdsF < 0;
      const vdsEff = reverse ? -vdsF : vdsF;
      const vgsEff = reverse ? sig * (vg - vs) - vdsF : sig * (vg - vs);
      const lam = m.lambda ?? 0.02;
      const vov = vgsEff - m.vt0;
      let ids = 0;
      if (vov > 0) {
        if (vdsEff < vov) ids = m.value * (vov * vdsEff - (vdsEff * vdsEff) / 2) * (1 + lam * vdsEff);
        else ids = (m.value / 2) * vov * vov * (1 + lam * vdsEff);
      }
      const iDrain = sig * ids * (reverse ? -1 : 1);
      const rec = (deviceSeries[m.name] ??= { vgs: [], vds: [], id: [] });
      rec.vgs.push(sig * (vg - vs));
      rec.vds.push(sig * (vd - vs));
      rec.id.push(iDrain);
    }
  }

  return {
    times,
    series,
    deviceSeries,
    dt,
    steps,
    iterationsPerStep,
    totalIterations,
    nodeCount: n,
    componentCount: components.length,
    integration: 'backward-euler',
  };
}

/** Small-signal AC analysis: the nonlinear elements are linearized at the exact DC
 *  operating point — the small-signal parameters ARE the converged Newton companion
 *  coefficients evaluated at the solved voltages, exact arithmetic never an approximation.
 *  Excitation convention, documented honestly: independent sources are pure DC bias
 *  unless they carry the `ac <amplitude>` trailing tokens — the amplitude is the
 *  zero-phase phasor excitation for the small-signal solve. Linear elements behave
 *  exactly as in solveAc. */
export function parseAcTokens(netlistText) {
  // second pass over the text: map source name -> ac amplitude. Kept separate from the
  // core parser so the DC syntax is unchanged — small-signal is an analysis-layer concern.
  const acMap = new Map();
  for (const raw of netlistText.split('\n')) {
    const line = raw.replace(/[;#].*$/, '').trim();
    if (!line) continue;
    const tok = line.split(/\s+/);
    const kind = tok[0][0].toUpperCase();
    if (!'VI'.includes(kind)) continue;
    const acIdx = tok.findIndex((t) => t.toLowerCase() === 'ac');
    if (acIdx >= 0) {
      if (acIdx + 1 >= tok.length) throw new CircuitError(`source ${tok[0]}: "ac" needs an amplitude — ac <amplitude>`);
      const amp = parseValue(tok[acIdx + 1], 0);
      if (!(amp >= 0)) throw new CircuitError(`source ${tok[0]}: ac amplitude must be non-negative, got ${amp}`);
      acMap.set(tok[0], amp);
    }
  }
  return acMap;
}

export function solveSmallSignalAc(netlistText, frequencyHz, preSolvedDc = null) {
  if (!Number.isFinite(frequencyHz) || frequencyHz <= 0) {
    throw new CircuitError(`small-signal AC needs a positive frequency in Hz, got ${frequencyHz}`);
  }
  // the exact DC operating point first — the linearization base
  const dc = preSolvedDc ?? solveDc(netlistText, { capsOpen: true });
  const acMap = parseAcTokens(netlistText);
  if (acMap.size === 0) throw new CircuitError('no excitation: mark at least one source with "ac <amplitude>" — a small-signal analysis without an excitation measures nothing, honestly refused');

  const { components, nodes } = parseNetlist(netlistText);
  const omega = 2 * Math.PI * frequencyHz;
  const nodeList = [...nodes].sort();
  const nodeIndex = new Map(nodeList.map((n, i) => [n, i]));
  const vsrcs = components.filter((c) => c.kind === 'V');
  const opamps = components.filter((c) => c.kind === 'A');
  const n = nodeList.length;
  const m = vsrcs.length;
  const p = opamps.length;
  const size = n + m + p;
  if (n === 0) throw new CircuitError('no non-ground nodes — nothing to solve');

  const zero = () => [0, 0];
  const A = Array.from({ length: size }, () => Array.from({ length: size }, zero));
  const z = Array.from({ length: size }, zero);
  const idx = (node) => (isGround(node) ? -1 : nodeIndex.get(node));
  const addRe = (row, col, v) => { if (row >= 0 && col >= 0) A[row][col] = [A[row][col][0] + v, A[row][col][1]]; };
  const stampAdmittance = (ia, ib, y) => {
    if (ia >= 0) A[ia][ia] = cadd(A[ia][ia], y);
    if (ib >= 0) A[ib][ib] = cadd(A[ib][ib], y);
    if (ia >= 0 && ib >= 0) {
      A[ia][ib] = csub(A[ia][ib], y);
      A[ib][ia] = csub(A[ib][ia], y);
    }
  };

  for (const c of components) {
    const ia = idx(c.a);
    const ib = idx(c.b);
    if (c.kind === 'R') {
      stampAdmittance(ia, ib, [1 / c.value, 0]);
    } else if (c.kind === 'C') {
      stampAdmittance(ia, ib, [0, omega * c.value]);
    } else if (c.kind === 'L') {
      stampAdmittance(ia, ib, [0, -1 / (omega * c.value)]);
    } else if (c.kind === 'D') {
      // exact small-signal conductance at the operating point: g = (Is/nVT)·exp(vd/nVT)
      const vd = dc.diodeStates[c.name].vd;
      const nvt = c.emissionN * VT;
      const g = (c.value / nvt) * Math.exp(Math.min(vd / nvt, 700));
      stampAdmittance(ia, ib, [g, 0]);
    } else if (c.kind === 'Q' || c.kind === 'P') {
      // exact linearization of the Ebers-Moll transport equations at the operating point —
      // the same coefficients as the converged Newton companion. sigma polarity exactly
      // as in DC: conductances sigma-invariant, transport coupling sigma-invariant —
      // the small-signal VCCS stamps carry NO sigma exactly as the NR stamps do.
      const st = dc.transistorStates[c.name];
      const sig = c.kind === 'P' ? -1 : 1;
      const is = c.value;
      const betaF = c.betaF ?? 100;
      const ef = Math.exp(Math.min(st.vbe / VT, 700));
      const er = Math.exp(Math.min(st.vbc / VT, 700));
      const gbe = (is / (betaF * VT)) * ef;
      const gbc = (is / VT) * er;
      const gmf = (is / VT) * ef;
      const gmr = (is / VT) * er;
      const nc = idx(c.a); const nb = idx(c.b); const ne = idx(c.c);
      // junction conductances — symmetric real admittances
      if (nb >= 0) addRe(nb, nb, gbe);
      if (ne >= 0) addRe(ne, ne, gbe);
      if (nb >= 0 && ne >= 0) { addRe(nb, ne, -gbe); addRe(ne, nb, -gbe); }
      if (nb >= 0) addRe(nb, nb, gbc);
      if (nc >= 0) addRe(nc, nc, gbc);
      if (nb >= 0 && nc >= 0) { addRe(nb, nc, -gbc); addRe(nc, nb, -gbc); }
      // transport VCCS — the same structure as the NR stamp, minus the constant (the
      // operating point itself): small-signal current into collector = gmf*vbe - gmr*vbc
      if (nc >= 0) {
        if (nb >= 0) addRe(nc, nb, gmf - gmr);
        if (ne >= 0) addRe(nc, ne, -gmf);
        addRe(nc, nc, gmr);
      }
      if (ne >= 0) {
        if (nb >= 0) addRe(ne, nb, -gmf + gmr);
        addRe(ne, ne, gmf);
        if (nc >= 0) addRe(ne, nc, -gmr);
      }
      void sig;
    } else if (c.kind === 'M') {
      // exact linearization of the level-1 equations at the operating point, reverse-aware
      const ms = dc.mosfetStates[c.name];
      const sig = c.mosPolarity === 'pmos' ? -1 : 1;
      const k = c.value;
      const lam = c.lambda ?? 0.02;
      const vdsF = ms.vds;
      const reverse = vdsF < 0;
      const vdsEff = reverse ? -vdsF : vdsF;
      const vgsEff = reverse ? ms.vgs - vdsF : ms.vgs;
      const vov = vgsEff - c.vt0;
      let gm = 0; let gds = 0;
      if (vov > 0) {
        if (vdsEff < vov) {
          const clm = 1 + lam * vdsEff;
          gm = k * vdsEff * clm;
          gds = k * (vov - vdsEff) * clm + k * (vov * vdsEff - (vdsEff * vdsEff) / 2) * lam;
        } else {
          const clm = 1 + lam * vdsEff;
          gm = k * vov * clm;
          gds = (k / 2) * vov * vov * lam;
        }
      }
      const nd = idx(c.a); const ng = idx(c.b); const nsrc = idx(c.c);
      if (!reverse) {
        if (nd >= 0) {
          if (ng >= 0) addRe(nd, ng, gm);
          addRe(nd, nd, gds);
          if (nsrc >= 0) addRe(nd, nsrc, -(gm + gds));
        }
        if (nsrc >= 0) {
          if (ng >= 0) addRe(nsrc, ng, -gm);
          if (nd >= 0) addRe(nsrc, nd, -gds);
          addRe(nsrc, nsrc, gm + gds);
        }
      } else {
        if (nsrc >= 0) {
          if (ng >= 0) addRe(nsrc, ng, gm);
          if (nd >= 0) addRe(nsrc, nd, -(gm + gds));
          addRe(nsrc, nsrc, gds);
        }
        if (nd >= 0) {
          if (ng >= 0) addRe(nd, ng, -gm);
          if (nsrc >= 0) addRe(nd, nsrc, -gds);
          addRe(nd, nd, gm + gds);
        }
      }
    } else if (c.kind === 'V') {
      const row = n + vsrcs.indexOf(c);
      if (ia >= 0) { A[ia][row] = [A[ia][row][0] + 1, A[ia][row][1]]; A[row][ia] = [A[row][ia][0] + 1, A[row][ia][1]]; }
      if (ib >= 0) { A[ib][row] = [A[ib][row][0] - 1, A[ib][row][1]]; A[row][ib] = [A[row][ib][0] - 1, A[row][ib][1]]; }
      const amp = acMap.get(c.name) ?? 0;
      z[row] = cadd(z[row], [amp, 0]);
    } else if (c.kind === 'I') {
      const amp = acMap.get(c.name) ?? 0;
      if (amp > 0) {
        if (ia >= 0) z[ia] = csub(z[ia], [amp, 0]);
        if (ib >= 0) z[ib] = cadd(z[ib], [amp, 0]);
      }
    } else if (c.kind === 'A') {
      const row = n + m + opamps.indexOf(c);
      const io = idx(c.out);
      const region = c.vp != null ? (dc.opampStates?.[c.name]?.region ?? 'lin') : 'lin';
      if (io >= 0) A[io][row] = [A[io][row][0] + 1, A[io][row][1]];
      if (c.vp != null && region !== 'lin') {
        // saturated at the operating point: the output is pinned at the rail — exact
        // small-signal consequence: v(out) = 0 for ANY small input (an ideal voltage
        // source is an AC short). small-signal gain exactly zero, no approximation.
        if (io >= 0) A[row][io] = [A[row][io][0] + 1, A[row][io][1]];
      } else {
        // linear region: the exact virtual short, same constraint as the plain AC solver
        if (ia >= 0) A[row][ia] = [A[row][ia][0] + 1, A[row][ia][1]];
        if (ib >= 0) A[row][ib] = [A[row][ib][0] - 1, A[row][ib][1]];
      }
    }
  }

  const x = solveLinearComplex(A, z);
  const nodeVoltages = {};
  for (const node of nodeList) {
    const [re, im] = x[nodeIndex.get(node)];
    nodeVoltages[node] = { re, im, magnitude: Math.hypot(re, im), phaseDeg: (Math.atan2(im, re) * 180) / Math.PI };
  }
  return {
    frequencyHz,
    nodeVoltages,
    operatingPoint: {
      nodeVoltages: dc.nodeVoltages,
      diodeStates: dc.diodeStates,
      transistorStates: dc.transistorStates,
      mosfetStates: dc.mosfetStates,
      opampStates: dc.opampStates,
      sourceCurrents: dc.sourceCurrents,
      capsOpenedAtDc: dc.capsOpenedAtDc,
      inductorsShortedAtDc: dc.inductorsShortedAtDc,
    },
    excitations: Object.fromEntries(acMap),
    honesty: 'small-signal phasors are exact linearized arithmetic at the DC operating point — valid while the excursion keeps the linearization honest, which this solver cannot know; large-signal truth belongs to the transient solver',
  };
}

export function solveSmallSignalAcSweep(netlistText, frequencies) {
  if (!Array.isArray(frequencies) || frequencies.length === 0) throw new CircuitError('frequencies array required');
  if (frequencies.length > 1000) throw new CircuitError('max 1000 frequency points — bounded computation honestly');
  const dc = solveDc(netlistText, { capsOpen: true }); // one operating point, reused byte-exactly — the linearization base never depends on frequency
  return frequencies.map((f) => solveSmallSignalAc(netlistText, f, dc));
}
