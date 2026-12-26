// Exact template recognition — pixel-equality matching, the goal's "to the pixel" brick.
// Exactness argument: a match is BYTE EQUALITY of every template pixel at exactly one
// integer position — no scoring, no tolerance, no approximation. Positions are reported
// in strict scan order (row-major, deterministic). The Buffer.indexOf prefilter is a
// performance device only — every candidate is verified byte-exactly, so the prefilter
// can never change the result, only find it faster. Rendering variation (scaling,
// antialiasing differences, theme changes) is NOT recognition and honestly out of scope.

/**
 * Find every pixel-exact occurrence of template inside frame.
 * Both are { width, height, bpp, pixels } (the exact decoder's output shape).
 * Returns positions [{ x, y }, ...] in deterministic row-major scan order.
 */
export function findTemplateExact(frame, template) {
  if (!frame?.pixels || !template?.pixels) throw new Error('frame and template must be decoded pixel objects');
  if (frame.bpp !== template.bpp) {
    throw new Error(`channel layout mismatch — frame bpp ${frame.bpp} vs template ${template.bpp}: comparing across color layouts is meaningless and refuses honestly`);
  }
  const { width: fw, height: fh, bpp } = frame;
  const { width: tw, height: th } = template;
  if (tw <= 0 || th <= 0) throw new Error('template must be non-empty');
  if (tw > fw || th > fh) {
    throw new Error(`template ${tw}x${th} larger than the ${fw}x${fh} frame — cannot occur, refusing honestly`);
  }
  const fstride = fw * bpp;
  const tstride = tw * bpp;
  const firstRow = template.pixels.subarray(0, tstride);

  const matches = [];
  let searchFrom = 0;
  // candidate positions from exact first-row byte hits — indexOf scans in byte order,
  // which is exactly row-major order: deterministic scan order preserved by construction.
  for (;;) {
    const hit = frame.pixels.indexOf(firstRow, searchFrom);
    if (hit === -1) break;
    searchFrom = hit + 1;
    const y = Math.floor(hit / fstride);
    const xByte = hit % fstride;
    if (xByte % bpp !== 0) continue; // not pixel-aligned — cannot be a pixel-exact match
    const x = xByte / bpp;
    if (x + tw > fw || y + th > fh) continue; // occurrence would overflow the frame
    // exact verification: every row byte-equal at stride positions
    let exact = true;
    for (let row = 1; row < th && exact; row++) {
      const fOff = (y + row) * fstride + x * bpp;
      const tOff = row * tstride;
      for (let i = 0; i < tstride; i++) {
        if (frame.pixels[fOff + i] !== template.pixels[tOff + i]) { exact = false; break; }
      }
    }
    // row 0 is byte-equal by the indexOf hit itself — verification covers rows 1..th-1
    if (exact) matches.push({ x, y });
  }
  // indexOf scans byte order = row-major order — but a hit row y may yield x positions
  // out of order relative to later rows only within the same scan; byte order IS scan order exactly.
  return matches;
}
