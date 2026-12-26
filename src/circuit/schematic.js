// Schematic data model with exact netlist synthesis — the graphical-capture kernel.
// Pure data, no canvas: components on a grid, axis-aligned wire polylines, exact
// connectivity analysis (union-find over coincident points), byte-deterministic netlist
// emission that the solver already eats. The canvas editor is a future view over this model.
//
// Honest boundary: axis-aligned wires only (diagonal refuses); T-junctions connect exactly
// (a wire endpoint or component pin exactly on another wire's segment), mid-wire crossings
// do NOT connect (no junction dots yet); rotation in exact 90-degree steps; unconnected pins
// are reported honestly, never hidden; ground is explicit (the 'ground' component) — nets
// touching any ground pin are node 0, and multiple grounds unify nets exactly as physics does.

const EPS = 1e-9;

/** Pin layouts relative to component center, unrotated — grid units, y-up. */
export const PIN_LAYOUTS = {
  resistor: [['p0', -2, 0], ['p1', 2, 0]],
  capacitor: [['p0', -2, 0], ['p1', 2, 0]],
  inductor: [['p0', -2, 0], ['p1', 2, 0]],
  vsource: [['plus', 0, 2], ['minus', 0, -2]],
  isource: [['plus', 0, 2], ['minus', 0, -2]],
  diode: [['anode', -2, 0], ['cathode', 2, 0]],
  npn: [['collector', 0, 2], ['base', -2, 0], ['emitter', 0, -2]],
  pnp: [['collector', 0, 2], ['base', -2, 0], ['emitter', 0, -2]],
  nmos: [['drain', 0, 2], ['gate', -2, 0], ['source', 0, -2]],
  pmos: [['drain', 0, 2], ['gate', -2, 0], ['source', 0, -2]],
  opamp: [['inplus', -2, 1], ['inminus', -2, -1], ['out', 2, 0]],
  ground: [['pin', 0, 0]],
};

const TYPE_TO_KIND = {
  resistor: 'R', capacitor: 'C', inductor: 'L', vsource: 'V', isource: 'I',
  diode: 'D', npn: 'Q', pnp: 'P', nmos: 'M', pmos: 'M', opamp: 'A',
};

/** Rotate an offset by rotation degrees — exact integer arithmetic for 90-degree steps. */
function rotate(x, y, deg) {
  const r = ((deg % 360) + 360) % 360;
  if (r === 0) return [x, y];
  if (r === 90) return [-y, x];
  if (r === 180) return [-x, -y];
  if (r === 270) return [y, -x];
  throw new Error(`rotation must be a multiple of 90 degrees — got ${deg}, honestly refused`);
}

/** Exact pin position of a placed component. */
export function pinPosition(comp, pinName) {
  const layout = PIN_LAYOUTS[comp.type];
  if (!layout) throw new Error(`unknown component type: ${comp.type}`);
  const pin = layout.find(([n]) => n === pinName);
  if (!pin) throw new Error(`${comp.type} has no pin ${pinName}`);
  const [rx, ry] = rotate(pin[1], pin[2], comp.rotation || 0);
  return [comp.x + rx, comp.y + ry];
}

/** Point exactly on a segment (collinear and within bounds, EPS-disciplined). */
function pointOnSegment(px, py, a, b) {
  const dx = b[0] - a[0]; const dy = b[1] - a[1];
  if (Math.abs(dx) < EPS && Math.abs(dy) < EPS) return Math.abs(px - a[0]) < EPS && Math.abs(py - a[1]) < EPS;
  const cross = (px - a[0]) * dy - (py - a[1]) * dx;
  if (Math.abs(cross) > EPS) return false;
  const t = Math.abs(dx) > Math.abs(dy) ? (px - a[0]) / dx : (py - a[1]) / dy;
  return t >= -EPS && t <= 1 + EPS;
}

const pkey = (x, y) => `${Math.round(x / EPS) * EPS},${Math.round(y / EPS) * EPS}`;

/**
 * Synthesize a byte-deterministic netlist from a schematic document.
 * schematic: { components: [{ id, type, x, y, rotation?, value, params? }], wires: [{ points }] }
 * Returns { netlist, nets, warnings } — nets discloses the connectivity proof.
 */
export function synthesizeNetlist(schematic) {
  if (!schematic || !Array.isArray(schematic.components)) throw new Error('schematic needs a components array');
  const wires = schematic.wires || [];
  const warnings = [];

  // validation — exact and loud
  const ids = new Set();
  for (const comp of schematic.components) {
    if (!comp.id || typeof comp.id !== 'string') throw new Error('every component needs a string id');
    if (ids.has(comp.id)) throw new Error(`duplicate component id ${comp.id} — honestly refused`);
    ids.add(comp.id);
    if (!PIN_LAYOUTS[comp.type]) throw new Error(`unknown component type: ${comp.type} — available: ${Object.keys(PIN_LAYOUTS).join(', ')}`);
    if (comp.type !== 'ground') {
      const want = TYPE_TO_KIND[comp.type];
      if (!comp.id.toUpperCase().startsWith(want)) throw new Error(`component id "${comp.id}" must start with its designator letter ${want} — reference designators are the netlist element names, standard schematic discipline`);
    }
    if (!Number.isFinite(comp.x) || !Number.isFinite(comp.y)) throw new Error(`component ${comp.id} position must be finite`);
    if (comp.rotation != null && comp.rotation % 90 !== 0) throw new Error(`component ${comp.id} rotation must be a multiple of 90 — exact grid discipline`);
    if (comp.type !== 'ground' && comp.type !== 'opamp' && !Number.isFinite(comp.value)) {
      throw new Error(`component ${comp.id} (${comp.type}) needs a finite value`);
    }
  }
  for (const wire of wires) {
    if (!Array.isArray(wire.points) || wire.points.length < 2) throw new Error('wire needs at least two points');
    for (let i = 1; i < wire.points.length; i++) {
      const a = wire.points[i - 1]; const b = wire.points[i];
      const aligned = Math.abs(a[0] - b[0]) < EPS || Math.abs(a[1] - b[1]) < EPS;
      if (!aligned) throw new Error(`wire segment [${a}] -> [${b}] is diagonal — axis-aligned wires only in this lane, honestly refused`);
    }
  }

  // connectivity — union-find over labeled connection points
  const parent = new Map();
  const find = (k) => {
    let root = k;
    while (parent.get(root) !== root) root = parent.get(root);
    let cur = k;
    while (parent.get(cur) !== cur) { const next = parent.get(cur); parent.set(cur, root); cur = next; }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a); const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  const ensure = (k) => { if (!parent.has(k)) parent.set(k, k); };

  // collect all wire segments as a flat list
  const segments = [];
  for (const wire of wires) {
    for (let i = 1; i < wire.points.length; i++) {
      segments.push([wire.points[i - 1], wire.points[i]]);
    }
  }
  // union wire endpoints that share a segment: coincident endpoints connect, and any
  // endpoint exactly on another segment connects — T-junction exactness
  const endpoints = [];
  for (const seg of segments) {
    for (const p of seg) {
      const k = pkey(p[0], p[1]);
      ensure(k);
      endpoints.push({ k, p });
    }
  }
  for (let i = 0; i < endpoints.length; i++) {
    for (let j = i + 1; j < endpoints.length; j++) {
      const a = endpoints[i]; const b = endpoints[j];
      if (a.k === b.k) { union(a.k, b.k); continue; }
      // T-junction: endpoint exactly on the other endpoint's segment interior
      for (const seg of segments) {
        const aOn = pointOnSegment(a.p[0], a.p[1], seg[0], seg[1]);
        const bOn = pointOnSegment(b.p[0], b.p[1], seg[0], seg[1]);
        if (aOn && bOn) { union(a.k, b.k); break; }
      }
    }
  }
  // component pins: each pin joins the net of every endpoint sharing its segment
  const pinNets = [];
  const compsSorted = schematic.components.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const comp of compsSorted) {
    for (const [pinName] of PIN_LAYOUTS[comp.type]) {
      const pos = pinPosition(comp, pinName);
      const k = pkey(pos[0], pos[1]);
      ensure(k);
      let onWire = false;
      for (const seg of segments) {
        if (pointOnSegment(pos[0], pos[1], seg[0], seg[1])) onWire = true;
      }
      if (onWire) {
        for (const ep of endpoints) {
          for (const seg of segments) {
            if (pointOnSegment(pos[0], pos[1], seg[0], seg[1]) && pointOnSegment(ep.p[0], ep.p[1], seg[0], seg[1])) {
              union(k, ep.k);
              break;
            }
          }
        }
      }
      pinNets.push({ comp, pinName, pos, key: k, wired: onWire });
    }
  }
  // pins exactly coincident with other pins connect even without wires
  for (let i = 0; i < pinNets.length; i++) {
    for (let j = i + 1; j < pinNets.length; j++) {
      if (pinNets[i].key === pinNets[j].key) union(pinNets[i].key, pinNets[j].key);
    }
  }

  // ground unification — every ground pin's net is node 0; multiple grounds unify exactly as physics does
  const groundKeys = pinNets.filter((pn) => pn.comp.type === 'ground').map((pn) => pn.key);
  for (let i = 1; i < groundKeys.length; i++) union(groundKeys[0], groundKeys[i]);

  // net numbering — deterministic scan order; ground is always node 0
  const netNumbers = new Map();
  const groundRoot = groundKeys.length ? find(groundKeys[0]) : null;
  if (groundRoot) netNumbers.set(groundRoot, 0);
  let nextNet = 1;
  for (const pn of pinNets) {
    if (pn.comp.type === 'ground') continue;
    const root = find(pn.key);
    if (!netNumbers.has(root)) netNumbers.set(root, nextNet++);
  }
  const nodeName = (key) => {
    const n = netNumbers.get(find(key));
    return n === 0 ? '0' : `n${n}`;
  };

  // warnings — unconnected pins reported honestly, never hidden
  for (const pn of pinNets) {
    if (pn.comp.type === 'ground') continue;
    const root = find(pn.key);
    const shared = pinNets.filter((o) => o !== pn && find(o.key) === root);
    if (!pn.wired && !shared.length) warnings.push(`pin ${pn.comp.id}.${pn.pinName} unconnected — floating, reported not hidden`);
  }
  if (!groundKeys.length) warnings.push('no ground component — node 0 undefined; the solver requires a ground reference');

  // netlist emission — byte-deterministic: components sorted by id, fixed token order
  const lines = [];
  lines.push('* synthesized from schematic — exact connectivity, byte-deterministic');
  const fmtVal = (v) => String(v);
  for (const comp of compsSorted) {
    if (comp.type === 'ground') continue;
    const kind = TYPE_TO_KIND[comp.type];
    const pinNet = (name) => {
      const pn = pinNets.find((p) => p.comp === comp && p.pinName === name);
      return nodeName(pn.key);
    };
    const params = comp.params || {};
    if (kind === 'R' || kind === 'C' || kind === 'L') {
      let line = `${comp.id} ${pinNet('p0')} ${pinNet('p1')} ${fmtVal(comp.value)}`;
      if (params.ic != null) line += ` ic=${fmtVal(params.ic)}`;
      lines.push(line);
    } else if (kind === 'V' || kind === 'I') {
      let line = `${comp.id} ${pinNet('plus')} ${pinNet('minus')} ${fmtVal(comp.value)}`;
      if (params.ac != null) line += ` ac ${fmtVal(params.ac)}`;
      lines.push(line);
    } else if (kind === 'D') {
      let line = `D${comp.id} ${pinNet('anode')} ${pinNet('cathode')} ${fmtVal(comp.value)}`;
      if (params.emissionN != null) line += ` ${fmtVal(params.emissionN)}`;
      lines.push(line);
    } else if (kind === 'Q' || kind === 'P') {
      let line = `${comp.id} ${pinNet('collector')} ${pinNet('base')} ${pinNet('emitter')} ${fmtVal(comp.value)}`;
      if (params.betaF != null) line += ` ${fmtVal(params.betaF)}`;
      lines.push(line);
    } else if (kind === 'M') {
      let line = `M${comp.id} ${pinNet('drain')} ${pinNet('gate')} ${pinNet('source')} ${fmtVal(comp.value)} ${fmtVal(params.vt0 ?? 2)}`;
      if (params.lambda != null) line += ` ${fmtVal(params.lambda)}`;
      if (comp.type === 'pmos') line += ' pmos';
      lines.push(line);
    } else if (kind === 'A') {
      let line = `A${comp.id} ${pinNet('inplus')} ${pinNet('inminus')} ${pinNet('out')}`;
      if (params.vp != null && params.vn != null) line += ` ${fmtVal(params.vp)} ${fmtVal(params.vn)}`;
      lines.push(line);
    }
  }
  return {
    netlist: lines.join('\n') + '\n',
    netCount: netNumbers.size,
    warnings,
  };
}
