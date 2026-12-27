// Fabrication workbench engine: composes mesh analysis, parametric generation, and
// G-code analysis with the creations registry. Generated parts are written as real
// binary STL files and registered as creations — one registry, one export path.
import fs from 'node:fs';
import path from 'node:path';
import { analyzeMeshBuffer, parseStl, parseObj, objToTriangles, analyzeMesh, massProperties } from './mesh.js';
import { sliceToGcode } from './slicer.js';
import { buildPart, writeBinaryStl } from './generate.js';
import { analyzeGcode } from './gcode.js';
import { nowIso, newId } from '../core/util.js';

const MESH_EXTS = new Set(['.stl', '.obj']);
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
// preview payloads are downsampled — browsers do not need 2M triangles for a wireframe
const MAX_PREVIEW_TRIANGLES = 4000;

export class FabricationEngine {
  constructor({ home, store = null, creations = null, ledger = null, bus = null } = {}) {
    if (!home) throw new Error('FabricationEngine requires a home');
    this.home = home;
    this.store = store;
    this.creations = creations;
    this.ledger = ledger;
    this.bus = bus;
    this.dir = path.join(home, 'artifacts', 'fabrication');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /**
   * Generate a parametric part: spec-validated primitives composed into a real binary STL,
   * analyzed against analytic expectations, optionally registered as a creation.
   */
  generate({ spec, title = null, register = true, actor = 'operator', density = 1 }) {
    if (!Array.isArray(spec)) throw new Error('spec must be an array of { primitive, params, at? }');
    if (spec.length > 64) throw new Error('spec too large — 64 pieces max (this is a parts generator, not a CAD kernel)');
    const triangles = buildPart(spec);
    if (triangles.length > 200_000) throw new Error(`generated mesh too large (${triangles.length} triangles) — reduce segment counts`);
    const buf = writeBinaryStl(triangles, { name: 'uas-parametric' });
    // analyze the real output — the analysis is of the written artifact, not the spec
    const analysis = analyzeMesh(triangles);
    if (analysis.massProperties && Number(density) !== 1) {
      // density rescaling is exact linear scaling of mass and inertia; geometry unchanged
      analysis.massProperties = massProperties(triangles, { density });
    }
    const id = newId('fab');
    const safeTitle = (title || `part-${id.slice(-6)}`).replace(/[^\w\s.-]+/g, '').slice(0, 80);
    const filePath = path.join(this.dir, `${safeTitle.replace(/\s+/g, '-')}-${id.slice(-6)}.stl`);
    fs.writeFileSync(filePath, buf);

    let creation = null;
    if (register && this.creations) {
      // the registry returns the creation row itself (with `unchanged` on dedupe)
      creation = this.creations.register({
        filePath, title: safeTitle, source: 'fabrication', actor,
      }) || null;
    }
    this.ledger?.append('fabrication.generate', {
      id, title: safeTitle, pieces: spec.length, triangles: triangles.length,
      volume: Math.round(analysis.volume * 100) / 100, watertight: analysis.watertight, filePath,
    }, actor);
    this.bus?.publish('fabrication.generate', { id, title: safeTitle, triangles: triangles.length });
    return {
      id, title: safeTitle, filePath, bytes: buf.length, triangles: triangles.length,
      analysis, creation,
      boundary: 'parametric primitives + exact profile extrusion/revolution + exact box booleans (cell decomposition since milestone 63; curved-mesh booleans remain the frontier) — no constraints; a CAD kernel seed, not a full kernel',
    };
  }

  /** Analyze a mesh or G-code file by path. Honest refusal for unsupported formats. */
  analyze({ filePath, actor = 'operator' }) {
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`file not found: ${filePath}`);
    const stat = fs.statSync(abs);
    if (stat.size > MAX_SOURCE_BYTES) throw new Error(`file too large (${(stat.size / 1024 / 1024).toFixed(1)} MiB) — cap is 64 MiB`);
    const buf = fs.readFileSync(abs);
    const ext = path.extname(abs).toLowerCase();
    let result;
    if (MESH_EXTS.has(ext)) {
      result = analyzeMeshBuffer(buf, ext);
    } else if (ext === '.gcode' || ext === '.gco' || ext === '.g') {
      result = analyzeGcode(buf);
    } else {
      throw new Error(`unsupported fabrication format: ${ext || '(none)'} — .stl/.obj meshes and .gcode toolpaths are analyzable; .3mf/.step/.amf/.kicad are recognized but not parseable here (honest refusal)`);
    }
    this.ledger?.append('fabrication.analyze', { filePath: abs, format: result.format, ext }, actor);
    return { filePath: abs, bytes: stat.size, ext, ...result };
  }

  /**
   * Extract a downsampled wireframe preview: real triangle edges from the actual mesh,
   * reduced honestly when over budget. The client projects and draws them — no rendering
   * claims beyond wireframe.
   */
  preview({ filePath }) {
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs)) throw new Error(`file not found: ${filePath}`);
    const ext = path.extname(abs).toLowerCase();
    if (!MESH_EXTS.has(ext)) throw new Error(`preview requires a mesh (.stl/.obj), not ${ext || '(none)'}`);
    const buf = fs.readFileSync(abs);
    const parsed = ext === '.stl'
      ? parseStl(buf)
      : { format: 'obj', triangles: objToTriangles(parseObj(buf)) };
    const total = parsed.triangles.length;
    const stride = Math.max(1, Math.ceil(total / MAX_PREVIEW_TRIANGLES));
    const tris = [];
    for (let i = 0; i < total; i += stride) tris.push(parsed.triangles[i]);
    return {
      filePath: abs,
      format: parsed.format,
      totalTriangles: total,
      previewTriangles: tris.length,
      downsampled: stride > 1,
      stride,
      triangles: tris.map((t) => [...t.a, ...t.b, ...t.c]),
      note: 'wireframe preview of real geometry — downsampled when large, never smoothed or shaded; not a slicer preview',
    };
  }

  /**
   * Slice a mesh file to deterministic G-code through the planar slicer.
   * Exact contracts: layer count is z-range / layerHeight; extrusion is volume
   * conservation; output is byte-deterministic. Open loops are reported honestly.
   */
  slice({ filePath, layerHeight = 0.2, infillSpacing = 0, supportSpacing = 0, supportAngleDeg = 45, nozzleTemp = 205, bedTemp = 60, printSpeed = 40, title = null, register = true, actor = 'operator' } = {}) {
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`file not found: ${filePath}`);
    const stat = fs.statSync(abs);
    if (stat.size > MAX_SOURCE_BYTES) throw new Error(`file too large (${(stat.size / 1024 / 1024).toFixed(1)} MiB) — cap is 64 MiB`);
    if (!(layerHeight > 0 && layerHeight <= 1)) throw new Error('layerHeight must be in (0, 1] mm — finer than 1mm layers are not honest slicing');
    if (infillSpacing < 0 || infillSpacing > 20) throw new Error('infillSpacing must be 0..20 mm (0 = perimeters only)');
    const buf = fs.readFileSync(abs);
    const ext = path.extname(abs).toLowerCase();
    if (!MESH_EXTS.has(ext)) throw new Error(`slicing needs a mesh (${[...MESH_EXTS].join('/')}) — got ${ext || 'no extension'}`);
    const parsed = ext === '.stl' ? parseStl(buf) : objToTriangles(parseObj(buf));
    if (parsed.triangles.length > 200_000) throw new Error(`mesh too large to slice honestly (${parsed.triangles.length} triangles) — cap 200k`);
    if (infillSpacing > 0 && infillSpacing < 0.5) throw new Error('infillSpacing below 0.5mm is denser than the nozzle — refuse dishonest geometry');
    if (supportSpacing < 0 || supportSpacing > 20) throw new Error('supportSpacing must be 0..20 mm (0 = no supports)');
    if (supportSpacing > 0 && supportSpacing < 0.5) throw new Error('supportSpacing below 0.5mm is denser than the nozzle — refuse dishonest geometry');
    if (!(supportAngleDeg > 0 && supportAngleDeg < 90)) throw new Error('supportAngleDeg must be in (0, 90) degrees from vertical');

    const started = Date.now();
    const result = sliceToGcode(parsed.triangles, { layerHeight, infillSpacing, supportSpacing, supportAngleDeg, nozzleTemp, bedTemp, printSpeed });
    const id = newId('slice');
    const safeTitle = (title || `slice-${path.basename(abs, ext)}`).replace(/[^\w\s.-]+/g, '').slice(0, 80);
    const outPath = path.join(this.dir, `${safeTitle.replace(/\s+/g, '-')}-${id.slice(-6)}.gcode`);
    fs.writeFileSync(outPath, result.gcode);

    let creation = null;
    if (register && this.creations) {
      creation = this.creations.register({ filePath: outPath, title: safeTitle, source: 'fabrication-slice', actor }) || null;
    }
    this.ledger?.append('fabrication.slice', {
      id, source: abs, output: outPath, layerCount: result.stats.layerCount,
      openLoopLayers: result.stats.openLoopLayers.length, extrusionE: Math.round(result.stats.totalExtrusionE * 100) / 100,
      deterministic: true, ms: Date.now() - started,
    }, actor);
    this.bus?.publish('fabrication.slice', { id, layerCount: result.stats.layerCount });
    return {
      id, title: safeTitle, filePath: outPath, bytes: result.gcode.length, creation,
      stats: result.stats,
      boundary: 'planar slicing with perimeters + alternating scanline infill + exact grid-column supports — no retraction tuning, no brim/raft, no adaptive layers, no mesh repair; manifold input assumed, open loops are reported not hidden',
    };
  }

  capabilities() {
    return {
      primitives: ['box', 'cylinder', 'cone', 'sphere', 'extrude', 'revolve', 'boolean'],
      analyzable: ['.stl', '.obj', '.gcode'],
      recognizedOnly: ['.3mf', '.step', '.stp', '.amf', '.dxf', '.kicad_pcb', '.kicad_sch', '.brd', '.gerber'],
      boundary: 'mesh analysis + parametric generation + G-code statistics + planar slicing (perimeters + alternating scanline infill + exact grid-column supports, deterministic byte-identical output, exact extrusion math). NOT a full slicer: no retraction tuning, brim/raft, adaptive layers, or mesh repair. NOT a full CAD kernel (box booleans exact since milestone 63 — curved-mesh booleans, sketches and constraints remain open). circuit design is the circuit lane — no PCB layout in fabrication',
    };
  }
}
