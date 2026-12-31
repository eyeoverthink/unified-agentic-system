// Schematic canvas rendering — the view layer over the exact connectivity kernel.
// Geometry arrives from the server (layoutSchematic): pins and wire segments are exact
// kernel positions, never re-derived in the view. Symbols are correct-by-construction
// IEEE-style forms drawn around the exact pin positions. Deterministic rasterization:
// same layout + same canvas size = same pixels, verified by readback hashing.
//
// Honest boundary: visualization only — no editing interactions yet (the capture milestone);
// symbols are correct-but-minimal forms, not drafting-quality artwork.

/**
 * Exact fit transform for a layout on a W x H canvas — uniform scale, centered, y-up to y-down.
 * Exported because editing inverts exactly this arithmetic: same input, same pixels, same inverse.
 */
export function fitTransform(layout, W, H) {
  const b = layout.bounds;
  const spanX = Math.max(1e-9, b.maxX - b.minX);
  const spanY = Math.max(1e-9, b.maxY - b.minY);
  const margin = 24;
  const scale = Math.min((W - margin * 2) / spanX, (H - margin * 2) / spanY);
  return {
    scale, margin, spanX, spanY, W, H,
    minX: b.minX, minY: b.minY,
    padX: (W - margin * 2 - spanX * scale) / 2,
    padY: (H - margin * 2 - spanY * scale) / 2,
  };
}

/** Forward: schematic grid (x, y) -> canvas pixels. */
export function forwardTransform(t, x, y) {
  return [
    t.margin + (x - t.minX) * t.scale + t.padX,
    t.H - (t.margin + (y - t.minY) * t.scale + t.padY),
  ];
}

/**
 * Inverse: canvas pixels -> schematic grid coordinates (floating point).
 * Exact inverse arithmetic of forwardTransform: forward then inverse round-trips
 * to within machine epsilon, and integer grid points snap exactly by rounding.
 */
export function invertTransform(t, pxX, pxY) {
  const x = (pxX - t.margin - t.padX) / t.scale + t.minX;
  const y = (t.H - pxY - t.margin - t.padY) / t.scale + t.minY;
  return [x, y];
}

/** Snap floating grid coordinates to the integer grid — exact for positions within half a cell. */
export function snapToGrid(x, y) {
  return [Math.round(x), Math.round(y)];
}

/** Draw a schematic layout onto a canvas. Returns stroke statistics for verification. */
export function renderSchematicView(canvas, layout) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.lineCap = 'round';
  if (!layout || !layout.pins) return { strokes: 0, segments: 0 };

  // fit: uniform scale with margin, schematic y-up mapped to canvas y-down
  const t = fitTransform(layout, W, H);
  const cellPx = t.scale; // one grid unit in pixels — symbol sizing derives from it
  const px = (x, y) => forwardTransform(t, x, y);

  let strokes = 0;
  // wires first — beneath symbols
  ctx.strokeStyle = '#0f3d2e';
  ctx.lineWidth = 2;
  for (const seg of layout.segments) {
    const [x0, y0] = px(seg[0][0], seg[0][1]);
    const [x1, y1] = px(seg[1][0], seg[1][1]);
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
    strokes++;
  }

  // component symbols — correct-by-construction forms around exact pin positions
  for (const comp of layout.pins) {
    const [cx, cy] = px(comp.x, comp.y);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((-comp.rotation * Math.PI) / 180); // canvas y-down inverts the rotation sense
    const u = cellPx; // one grid unit in px
    ctx.strokeStyle = '#134e4a';
    ctx.fillStyle = '#134e4a';
    ctx.lineWidth = 2;
    const line = (x0, y0, x1, y1) => {
      ctx.beginPath();
      ctx.moveTo(x0 * u, -y0 * u);
      ctx.lineTo(x1 * u, -y1 * u);
      ctx.stroke();
      strokes++;
    };
    switch (comp.type) {
      case 'resistor': {
        // leads to a rectangular body — pins at (-2,0)/(2,0) unrotated
        line(-2, 0, -0.9, 0);
        line(0.9, 0, 2, 0);
        ctx.strokeRect(-0.9 * u, -0.3 * u, 1.8 * u, 0.6 * u);
        strokes++;
        break;
      }
      case 'capacitor': {
        line(-2, 0, -0.35, 0);
        line(0.35, 0, 2, 0);
        line(-0.35, -0.7, -0.35, 0.7);
        line(0.35, -0.7, 0.35, 0.7);
        break;
      }
      case 'inductor': {
        line(-2, 0, -1.2, 0);
        line(1.2, 0, 2, 0);
        for (let i = 0; i < 4; i++) {
          ctx.beginPath();
          ctx.arc((-0.9 + i * 0.6) * u, 0, 0.3 * u, Math.PI, 0, false);
          ctx.stroke();
          strokes++;
        }
        break;
      }
      case 'vsource':
      case 'isource': {
        line(0, 2, 0, 0.8);
        line(0, -0.8, 0, -2);
        ctx.beginPath();
        ctx.arc(0, 0, 0.8 * u, 0, Math.PI * 2);
        ctx.stroke();
        strokes++;
        line(-0.25, 0.45, 0.25, 0.45); // plus bar
        if (comp.type === 'vsource') line(0, 0.2, 0, 0.7); // plus stem
        break;
      }
      case 'diode': {
        line(-2, 0, -0.6, 0);
        line(0.6, 0, 2, 0);
        ctx.beginPath();
        ctx.moveTo(-0.6 * u, -0.5 * u);
        ctx.lineTo(-0.6 * u, 0.5 * u);
        ctx.lineTo(0.6 * u, 0);
        ctx.closePath();
        ctx.fill();
        strokes++;
        line(0.6, -0.5, 0.6, 0.5); // cathode bar
        break;
      }
      case 'npn':
      case 'pnp': {
        // collector (0,2) base (-2,0) emitter (0,-2)
        line(0, 2, 0, 0.9);
        line(0, 0.9, -0.5, 0.3);
        line(-2, 0, -0.5, 0);
        ctx.beginPath();
        ctx.moveTo(-0.5 * u, 0.45 * u);
        ctx.lineTo(-0.5 * u, -0.45 * u);
        ctx.stroke();
        strokes++;
        line(-0.5, 0, 0, -0.9);
        line(0, -0.9, 0, -2);
        // emitter arrow — out for npn, in for pnp
        const dir = comp.type === 'npn' ? 1 : -1;
        ctx.beginPath();
        ctx.moveTo((-0.5 + 0.25 * (dir === 1 ? 1 : 0.4)) * u, -(-0.45 * (dir === 1 ? 1 : 0.4)) * u);
        ctx.lineTo((dir === 1 ? 0.0 : -0.35) * u, -(dir === 1 ? -0.9 : -0.15) * u);
        ctx.stroke();
        strokes++;
        break;
      }
      case 'nmos':
      case 'pmos': {
        line(0, 2, 0, 0.8);
        line(0, -0.8, 0, -2);
        line(0, 0.8, 0.4, 0.8);
        line(0, -0.8, 0.4, -0.8);
        line(0.4, 0.8, 0.4, -0.8); // channel bar
        line(-2, 0, -0.1, 0);       // gate lead
        line(-0.1, -0.55, -0.1, 0.55); // gate plate
        break;
      }
      case 'opamp': {
        // triangle pointing at out (+2,0); inputs at (-2,±1)
        line(-2, 1, -1.2, 1);
        line(-2, -1, -1.2, -1);
        ctx.beginPath();
        ctx.moveTo(-1.2 * u, 1.4 * u);
        ctx.lineTo(-1.2 * u, -1.4 * u);
        ctx.lineTo(1.2 * u, 0);
        ctx.closePath();
        ctx.stroke();
        strokes++;
        line(1.2, 0, 2, 0);
        line(-1.0, 0.85, -0.6, 0.85); // in+ plus-mark
        line(-1.0, -0.85, -0.6, -0.85); // in- minus-mark
        break;
      }
      case 'ground': {
        line(0, 0, 0, -0.5);
        line(-0.6, -0.5, 0.6, -0.5);
        line(-0.35, -0.75, 0.35, -0.75);
        line(-0.12, -1.0, 0.12, -1.0);
        break;
      }
      default:
        break;
    }
    ctx.restore();

    // pin dots — exact positions, the connectivity made visible
    ctx.fillStyle = '#b91c1c';
    for (const pin of comp.pins) {
      const [pxx, pyy] = px(pin.pos[0], pin.pos[1]);
      ctx.beginPath();
      ctx.arc(pxx, pyy, 2.5, 0, Math.PI * 2);
      ctx.fill();
      strokes++;
    }
    // reference designator label — drawn, never assumed
    ctx.fillStyle = '#334155';
    ctx.font = '10px ui-monospace, monospace';
    const [lx, ly] = px(comp.x, comp.y);
    ctx.fillText(comp.id, lx + 6, ly - 6);
    strokes++;
  }
  return { strokes, segments: layout.segments.length, components: layout.pins.length };
}

/** Hash a canvas bitmap — deterministic readback for byte-level verification. */
export function hashCanvas(canvas) {
  const ctx = canvas.getContext('2d');
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  let h = 2166136261 >>> 0;
  let lit = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] || data[i + 1] || data[i + 2]) lit++;
    h ^= (data[i] + (data[i + 1] << 8) + (data[i + 2] << 16) + data[i + 3]) >>> 0;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return { hash: h >>> 0, lit };
}
