// Fabrication workbench engine: composes mesh analysis, parametric generation, and
// G-code analysis with the creations registry. Generated parts are written as real
// binary STL files and registered as creations — one registry, one export path.
import fs from 'node:fs';
import path from 'node:path';
import { analyzeMeshBuffer, parseStl, parseObj, objToTriangles, analyzeMesh } from './mesh.js';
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
  generate({ spec, title = null, register = true, actor = 'operator' }) {
    if (!Array.isArray(spec)) throw new Error('spec must be an array of { primitive, params, at? }');
    if (spec.length > 64) throw new Error('spec too large — 64 pieces max (this is a parts generator, not a CAD kernel)');
    const triangles = buildPart(spec);
    if (triangles.length > 200_000) throw new Error(`generated mesh too large (${triangles.length} triangles) — reduce segment counts`);
    const buf = writeBinaryStl(triangles, { name: 'uas-parametric' });
    // analyze the real output — the analysis is of the written artifact, not the spec
    const analysis = analyzeMesh(triangles);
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
      boundary: 'parametric primitives only — no booleans, sweeps, sketches, or constraints; not a CAD kernel',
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

  capabilities() {
    return {
      primitives: ['box', 'cylinder', 'cone', 'sphere'],
      analyzable: ['.stl', '.obj', '.gcode'],
      recognizedOnly: ['.3mf', '.step', '.stp', '.amf', '.dxf', '.kicad_pcb', '.kicad_sch', '.brd', '.gerber'],
      boundary: 'mesh analysis + parametric generation + G-code statistics — NOT a slicer (no toolpath generation, no infill/supports), NOT a CAD kernel (no booleans/sketches/constraints), NOT a circuit designer (kicad files are recognized by type but there is no schematic or PCB editor anywhere in this system)',
    };
  }
}
