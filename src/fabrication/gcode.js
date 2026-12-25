// Deep G-code analysis: move statistics, bounds, layer profile, extrusion volume,
// filament usage, temperature profile, print-time estimation.
//
// Honest boundary: time estimation is a trapezoidal-feedrate approximation that ignores
// acceleration, jerks, and firmware-specific behavior — reported as an estimate with its
// method named, never as a slicer-exact figure. When the slicer embedded its own estimate
// in comments, that figure is reported separately as authoritative-source data.

const MOVE_RE = /^(G0|G1)\b/i;

function parseWords(line) {
  const words = {};
  const re = /([A-Z])(-?\d*\.?\d+)/gi;
  let m;
  while ((m = re.exec(line)) !== null) {
    words[m[1].toUpperCase()] = Number.parseFloat(m[2]);
  }
  return words;
}

/**
 * Analyze a G-code buffer. Returns honest stats — everything measured from the actual
 * moves, slicer comments parsed when present but labeled as slicer-reported.
 */
export function analyzeGcode(buf) {
  const text = buf.toString('latin1');
  const lines = text.split(/\r?\n/);

  const meta = {
    format: 'gcode',
    lines: lines.length,
    moves: 0,
    travelMoves: 0,
    extrusionMoves: 0,
    retractionCount: 0,
    bounds: null,
    maxZ: 0,
    layers: null,
    filamentMm: null,
    filamentMm3: null,
    estimatedGramsPLA: null,
    temperatures: { hotend: [], bed: [] },
    slicer: null,
    slicerTimeSeconds: null,
    estimatedTimeSeconds: null,
    timeMethod: null,
  };

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, maxZv = 0;
  let layerChanges = 0;
  let maxE = 0;
  let absoluteE = true;
  let curE = 0;
  let totalExtrudedMm = 0;
  let timeSeconds = 0;
  let last = null; // {x,y,z,e,f}
  const layerZ = new Set();

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    // slicer comments — labeled as slicer-reported, not measured
    if (line.startsWith(';')) {
      const fil = line.match(/^;\s*filament used \[mm\]\s*=\s*([\d.]+)/i);
      if (fil) meta.filamentMm = Number.parseFloat(fil[1]);
      const time = line.match(/^;\s*TIME:\s*(\d+)/i) || line.match(/^;\s*estimated printing time.*=\s*(\d+)/i);
      if (time) meta.slicerTimeSeconds = Number.parseInt(time[1], 10);
      const slicer = line.match(/^;\s*generated with\s+(.+)/i) || line.match(/^;\s*(prusaslicer|cura|orcaslicer|superSlicer|bambu)/i);
      if (slicer && !meta.slicer) meta.slicer = slicer[1] || slicer[0].replace(/^;\s*/, '');
      if (/^;\s*LAYER_CHANGE/i.test(line) || /^;LAYER:/.test(line)) layerChanges++;
      const zc = line.match(/^;Z:\s*([\d.]+)/i);
      if (zc) layerZ.add(Number.parseFloat(zc[1]));
      continue;
    }

    if (/^M83\b/i.test(line)) absoluteE = false;
    if (/^M82\b/i.test(line)) absoluteE = true;

    const tempHotend = line.match(/^M10[49]\s+S([\d.]+)/i);
    if (tempHotend) meta.temperatures.hotend.push(Number.parseFloat(tempHotend[1]));
    const tempBed = line.match(/^M14[09]\s+S([\d.]+)/i);
    if (tempBed) meta.temperatures.bed.push(Number.parseFloat(tempBed[1]));

    if (!MOVE_RE.test(line)) continue;
    const w = parseWords(line);
    meta.moves++;
    const x = w.X ?? last?.x ?? 0;
    const y = w.Y ?? last?.y ?? 0;
    const z = w.Z ?? last?.z ?? 0;
    const f = w.F ?? last?.f ?? 0; // mm/min
    let eDelta = 0;
    if (w.E !== undefined) {
      eDelta = absoluteE ? w.E - curE : w.E;
      curE = absoluteE ? w.E : curE + w.E;
      if (eDelta > 0) {
        meta.extrusionMoves++;
        totalExtrudedMm += eDelta;
      } else if (eDelta < 0) {
        meta.retractionCount++;
      } else {
        meta.travelMoves++;
      }
    } else {
      meta.travelMoves++;
    }
    maxE = Math.max(maxE, curE);

    const dx = x - (last?.x ?? x);
    const dy = y - (last?.y ?? y);
    const dz = z - (last?.z ?? z);
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dist > 0 && f > 0) timeSeconds += (dist / f) * 60;
    if (dist > 0) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      maxZv = Math.max(maxZv, z);
    }
    last = { x, y, z, e: curE, f };
  }

  if (minX !== Infinity) {
    meta.bounds = {
      min: [minX, minY, 0],
      max: [maxX, maxY, maxZv],
      size: [maxX - minX, maxY - minY, maxZv],
    };
  }
  meta.maxZ = maxZv;
  meta.layers = layerZ.size || layerChanges || null;
  if (!meta.filamentMm && totalExtrudedMm > 0) meta.filamentMm = Math.round(totalExtrudedMm * 100) / 100;
  // volume: pi * (1.75/2)^2 mm² cross-section for standard filament
  if (meta.filamentMm) {
    meta.filamentMm3 = Math.round(meta.filamentMm * Math.PI * (1.75 / 2) ** 2 * 10) / 10;
    meta.estimatedGramsPLA = Math.round(meta.filamentMm3 / 1000 * 1.24 * 100) / 100; // 1.24 g/cm³ PLA
  }
  if (timeSeconds > 0) {
    meta.estimatedTimeSeconds = Math.round(timeSeconds);
    meta.timeMethod = 'trapezoidal-feedrate approximation ignoring acceleration/jerk — expect real prints to run longer; slicer-reported time, when present, is the authoritative figure';
  }
  return meta;
}
