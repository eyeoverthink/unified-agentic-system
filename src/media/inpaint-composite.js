// inpaint-composite.js — exact mask-weighted compositing for the inpaint lane (milestone 84).
//
// The honesty problem this solves: the server re-renders the WHOLE image through the VAE,
// so even unmasked regions come back lossy-recompressed. The operator's stated intent in
// inpainting is "only this region changes" — so the IDE composites: opaque-mask pixels are
// the source image BYTE-EXACT, transparent-mask pixels are the generation exactly, and
// feathered boundaries blend proportionally. Everything is integer arithmetic through the
// IDE's own exact PNG codec — no dependencies, no approximation anywhere but the blend
// rounding, which is disclosed and exact-round-half-up.
//
// Refusals are features: non-PNG inputs, dimension mismatches, or codec-unsupported PNG
// classes refuse with exact reasons — the engine falls back to the raw render with the
// refusal disclosed, never silent degradation.

import { decodePng, encodePng } from '../skydive/png.js';

function fail(problems) {
  const list = Array.isArray(problems) ? problems : [problems];
  const err = new Error(`inpaint composite refused: ${list.join('; ')}`);
  err.problems = list;
  return err;
}

/**
 * composite an inpaint render onto its source, exact per-pixel.
 * @param {Buffer} sourcePng - the original image bytes (png)
 * @param {Buffer} renderPng - the server-rendered inpaint output bytes (png)
 * @param {Buffer} maskPng - the mask bytes (rgba png — alpha 0 = regenerated region)
 * @returns {{ bytes: Buffer, stats: object }} the composited png and exact per-class pixel counts
 */
export function compositeInpaint(sourcePng, renderPng, maskPng) {
  const problems = [];
  let src = null; let ren = null; let msk = null;
  try { src = decodePng(sourcePng); } catch (e) { problems.push(`source undecodable: ${e.message}`); }
  try { ren = decodePng(renderPng); } catch (e) { problems.push(`render undecodable: ${e.message}`); }
  try { msk = decodePng(maskPng); } catch (e) { problems.push(`mask undecodable: ${e.message}`); }
  if (problems.length) throw fail(problems);

  if (src.width !== ren.width || src.height !== ren.height) {
    throw fail(`render dimensions ${ren.width}x${ren.height} != source ${src.width}x${src.height} — the server re-rendered at unexpected geometry, compositing impossible`);
  }
  if (msk.width !== src.width || msk.height !== src.height) {
    throw fail(`mask dimensions ${msk.width}x${msk.height} != source ${src.width}x${src.height} — masks are never rescaled silently`);
  }
  if (msk.bpp !== 4) throw fail(`mask bpp ${msk.bpp} — the alpha channel is the mask semantics, rgba required exactly`);

  const { width, height } = src;
  const count = width * height;
  const out = Buffer.allocUnsafe(count * 3);
  let preserved = 0; let regenerated = 0; let blended = 0;

  for (let i = 0; i < count; i++) {
    const alpha = msk.pixels[i * 4 + 3];
    const so = i * src.bpp;
    const ro = i * ren.bpp;
    const oo = i * 3;
    if (alpha === 255) {
      // opaque — preserve byte-exact from the source
      out[oo] = src.pixels[so]; out[oo + 1] = src.pixels[so + 1]; out[oo + 2] = src.pixels[so + 2];
      preserved++;
    } else if (alpha === 0) {
      // transparent — the generation exactly
      out[oo] = ren.pixels[ro]; out[oo + 1] = ren.pixels[ro + 1]; out[oo + 2] = ren.pixels[ro + 2];
      regenerated++;
    } else {
      // feathered boundary — proportional blend, round-half-up exact, disclosed
      const keep = alpha; const gen = 255 - alpha;
      out[oo] = (src.pixels[so] * keep + ren.pixels[ro] * gen + 127) / 255 | 0;
      out[oo + 1] = (src.pixels[so + 1] * keep + ren.pixels[ro + 1] * gen + 127) / 255 | 0;
      out[oo + 2] = (src.pixels[so + 2] * keep + ren.pixels[ro + 2] * gen + 127) / 255 | 0;
      blended++;
    }
  }

  const bytes = encodePng({ width, height, bpp: 3, pixels: out });
  return {
    bytes,
    stats: {
      width, height, preserved, regenerated, blended,
      preservedPct: Math.round((preserved / count) * 1000) / 10,
      regeneratedPct: Math.round((regenerated / count) * 1000) / 10,
      honesty: 'opaque-mask pixels byte-exact from source; transparent-mask pixels the generation exactly; feathered alpha blends proportional round-half-up — the hard seam at full-opaque boundaries is disclosed',
    },
  };
}
