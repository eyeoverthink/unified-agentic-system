#!/usr/bin/env node
// Pixel-exact template recognition proof: an owned window with solid-color panels of EXACT
// known color at harness-reported positions. Crop straddles two colors — the template's pixel
// content is verified against the HARNESS-SPECIFIED colors (non-circular: content checked
// against independent ground truth, never against itself). The byte-sensitivity proof is
// decisive: exactly one flipped byte must reduce matches to zero — exactness, not similarity.
// Observation-only lane: no input is ever injected — no input acknowledgment needed.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopBridge } from '../src/skydive/desktop-bridge.js';
import { decodePng, encodePng } from '../src/skydive/png.js';

if (process.platform !== 'win32') {
  console.error('verify-template: desktop capture is Windows-real only — skipping honestly on this platform.');
  process.exit(2);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-template-proof-'));
const stateFile = path.join(root, 'harness-state.json');
const controlFile = path.join(root, 'stop-harness');
const harnessFile = path.join(root, 'template-harness.ps1');
const home = path.join(root, 'home');
fs.mkdirSync(home, { recursive: true });

const COLOR_A = { r: 200, g: 30, b: 60 };
const COLOR_B = { r: 30, g: 200, b: 90 };

const harness = String.raw`
param(
  [string]$StateFile,
  [string]$ControlFile,
  [int]$X,
  [int]$Y
)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HarnessNative {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
}
'@
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Vaughn IDE template proof'
$form.Width = 300
$form.Height = 200
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point($X, $Y)
$form.TopMost = $true
$form.FormBorderStyle = 'FixedSingle'
$outer = New-Object System.Windows.Forms.Panel
$outer.BackColor = [System.Drawing.Color]::FromArgb(255, ${COLOR_A.r}, ${COLOR_A.g}, ${COLOR_A.b})
$outer.Location = New-Object System.Drawing.Point(30, 30)
$outer.Size = New-Object System.Drawing.Size(80, 50)
$form.Controls.Add($outer)
$inner = New-Object System.Windows.Forms.Panel
$inner.BackColor = [System.Drawing.Color]::FromArgb(255, ${COLOR_B.r}, ${COLOR_B.g}, ${COLOR_B.b})
$inner.Location = New-Object System.Drawing.Point(20, 10)
$inner.Size = New-Object System.Drawing.Size(30, 20)
$outer.Controls.Add($inner)
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 150
$timer.Add_Tick({
  try {
    if (Test-Path $ControlFile) { $timer.Stop(); $form.Close(); return }
    [void][HarnessNative]::BringWindowToTop($form.Handle)
    [void][HarnessNative]::SetForegroundWindow($form.Handle)
    $op = $outer.PointToScreen((New-Object System.Drawing.Point(0, 0)))
    $state = [ordered]@{
      ready = $true
      handle = $form.Handle.ToInt64()
      outer = @{ x = $op.X; y = $op.Y; width = $outer.Width; height = $outer.Height }
    } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($StateFile, $state)
  } catch {}
})
$timer.Start()
[void]$form.ShowDialog()
`;
fs.writeFileSync(harnessFile, harness);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const proofs = [];
function done(msg) { proofs.push(msg); console.log(`  ok ${msg}`); }

function readState() {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; }
}

let harnessProcess = null;
let bridge = null;
let sessionId = null;

try {
  const anchorX = 140;
  const anchorY = 140;
  harnessProcess = spawn('powershell', [
    '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', harnessFile,
    '-StateFile', stateFile, '-ControlFile', controlFile, '-X', String(anchorX), '-Y', String(anchorY),
  ], { stdio: 'ignore' });

  let state = null;
  for (let i = 0; i < 60 && !(state?.ready && state.outer); i++) {
    await sleep(200);
    state = readState();
  }
  if (!state?.outer) throw new Error(`template-proof window never became ready; lastState=${JSON.stringify(state)}`);

  bridge = new DesktopBridge({ home });
  const caps = bridge.capabilities();
  if (!caps.available) throw new Error(`desktop bridge unavailable: ${caps.honesty}`);
  const session = await bridge.start({ consentMinutes: 3, actionBudget: 5, actor: 'template-proof' });
  sessionId = session.id;

  // paint settling: the harness state file reports window geometry the moment the timer ticks —
  // BEFORE Windows necessarily paints the panels, and matrix load delays painting further
  // (the matrix-caught failure mode: white unpainted pixels at exactly the right coordinates).
  // settle = capture and check the harness ground-truth color at the panel's interior until
  // the paint lands. environmental waiting, never circular: the assertion is still against
  // harness-specified colors, and every proof below re-verifies content independently.
  {
    const probeX = state.outer.x + 4;
    const probeY = state.outer.y + 4;
    let painted = false;
    for (let attempt = 0; attempt < 40 && !painted; attempt++) {
      const probe = await bridge.cropCapture(sessionId, { x: probeX, y: probeY, width: 1, height: 1, actor: 'template-proof', windowHandle: state.handle });
      const pp = decodePng(Buffer.from(probe.templateBase64, 'base64'));
      if (pp.pixels[0] === COLOR_A.r && pp.pixels[1] === COLOR_A.g && pp.pixels[2] === COLOR_A.b) painted = true;
      else await sleep(250);
    }
    if (!painted) {
      // diagnostics-first: report what the screen ACTUALLY shows around the expected position —
      // occlusion, wrong geometry, and capture failure are different diseases with one symptom
      try {
        const wide = await bridge.cropCapture(sessionId, { x: Math.max(0, state.outer.x - 140), y: Math.max(0, state.outer.y - 140), width: 420, height: 340, actor: 'template-proof', windowHandle: state.handle });
        const wp = decodePng(Buffer.from(wide.templateBase64, 'base64'));
        const sample = [];
        for (const [sx, sy] of [[40, 40], [44, 44], [80, 60], [20, 20], [120, 100]]) {
          const off = (sy * wp.width + sx) * wp.bpp;
          sample.push(`(${sx},${sy})=${wp.pixels[off]},${wp.pixels[off + 1]},${wp.pixels[off + 2]}`);
        }
        const colors = new Set();
        for (let i = 0; i < wp.pixels.length; i += wp.bpp * 997) colors.add(`${wp.pixels[i]},${wp.pixels[i + 1]},${wp.pixels[i + 2]}`);
        const diagPath = path.join(os.tmpdir(), 'template-proof-diagnostics.png');
        try { fs.copyFileSync(path.join(os.tmpdir(), 'template-proof-diagnostics.png'), diagPath); } catch { /* ignore */ }
        fs.writeFileSync(diagPath, Buffer.from(wide.templateBase64, 'base64'));
        throw new Error(`proof window never painted its ground-truth color — diagnostics saved to ${diagPath}: samples ${sample.join(' ')}; distinct colors in wide capture: ${[...colors].slice(0, 6).join(' | ')}; capture geometry ${wp.width}x${wp.height}`);
      } catch (e) {
        if (e.message.includes('diagnostics')) throw e;
        throw new Error(`proof window never painted and diagnostic capture failed: ${e.message}`);
      }
    }
  }
  done(`owned proof window live and painted — outer panel at exactly (${state.outer.x},${state.outer.y}) per the harness itself`);

  // crop straddles both colors: from outer origin +10,+5, size 40x30 — inner panel starts at
  // outer-relative (20,10) size 30x20, so the crop covers outer-only pixels AND inner pixels
  const cropX = state.outer.x + 10;
  const cropY = state.outer.y + 5;
  const crop = await bridge.cropCapture(sessionId, { x: cropX, y: cropY, width: 40, height: 30, actor: 'template-proof', windowHandle: state.handle });
  if (crop.width !== 40 || crop.height !== 30) throw new Error('crop dimensions wrong');
  done('exact template cropped from the real screen — codec round-trip enforced');

  // NON-CIRCULAR content proof: the template pixels are checked against the harness-specified
  // exact colors, never against themselves. crop-relative inner panel begins at (20-10, 10-5) = (10,5)
  const tplPixels = decodePng(Buffer.from(crop.templateBase64, 'base64'));
  const px = (x, y) => {
    const off = (y * tplPixels.width + x) * tplPixels.bpp;
    return { r: tplPixels.pixels[off], g: tplPixels.pixels[off + 1], b: tplPixels.pixels[off + 2] };
  };
  const outerPx = px(2, 2);   // outer-only region of the crop
  const innerPx = px(15, 10); // inside the inner panel region of the crop
  if (outerPx.r !== COLOR_A.r || outerPx.g !== COLOR_A.g || outerPx.b !== COLOR_A.b) {
    throw new Error(`outer pixel ${JSON.stringify(outerPx)} != harness color ${JSON.stringify(COLOR_A)} — capture pipeline inexact`);
  }
  if (innerPx.r !== COLOR_B.r || innerPx.g !== COLOR_B.g || innerPx.b !== COLOR_B.b) {
    throw new Error(`inner pixel ${JSON.stringify(innerPx)} != harness color ${JSON.stringify(COLOR_B)} — capture pipeline inexact`);
  }
  done(`template content verified against harness ground truth — exact colors (${COLOR_A.r},${COLOR_A.g},${COLOR_A.b}) and (${COLOR_B.r},${COLOR_B.g},${COLOR_B.b}) at exact positions`);

  // find in a SECOND independent capture — position must be byte-exact absolute
  const found = await bridge.findTemplate(sessionId, { templateBase64: crop.templateBase64, actor: 'template-proof', windowHandle: state.handle });
  if (found.totalMatches !== 1) throw new Error(`expected exactly 1 match, got ${found.totalMatches}`);
  const m = found.matches[0];
  if (m.x !== cropX || m.y !== cropY) {
    throw new Error(`match at (${m.x},${m.y}) != exact crop origin (${cropX},${cropY}) — position inexact`);
  }
  done(`independent-capture match at exactly (${m.x},${m.y}) — the crop origin, absolute coordinates byte-exact`);

  // DECISIVE byte-sensitivity proof: exactly one flipped byte must reduce matches to zero —
  // recognition is equality, not similarity
  const corruptedPixels = decodePng(Buffer.from(crop.templateBase64, 'base64'));
  corruptedPixels.pixels[0] ^= 0x01; // one bit in the first pixel
  const corruptedB64 = encodePng(corruptedPixels).toString('base64');
  const neg = await bridge.findTemplate(sessionId, { templateBase64: corruptedB64, actor: 'template-proof', windowHandle: state.handle });
  if (neg.totalMatches !== 0) throw new Error(`one-bit-corrupted template still matched ${neg.totalMatches} times — recognition is not exact`);
  done('byte-sensitivity decisive — one flipped bit reduces matches to exactly zero: equality, never similarity');

  // zero-match honesty: a foreign template finds nothing, reports empty honestly
  const foreignTpl = encodePng({ width: 4, height: 4, bpp: tplPixels.bpp, pixels: Buffer.alloc(4 * 4 * tplPixels.bpp, 1) }).toString('base64');
  const foreign = await bridge.findTemplate(sessionId, { templateBase64: foreignTpl, actor: 'template-proof', windowHandle: state.handle });
  if (foreign.totalMatches !== 0) throw new Error('foreign template matched — impossible unless recognition broken');
  done('zero matches reported honestly — empty, never error');

  console.log(`\nverify-template PASS — ${proofs.length} proof points`);
  proofs.forEach((p, i) => console.log(`  ${i + 1}. ${p}`));
  console.log(JSON.stringify({
    honesty: 'Real OS desktop capture in an owned window only — no input injected anywhere in this lane; unrelated application pixels were never inspected. Capture is occlusion-immune per-window rendering (PrintWindow) — the matrix taught that screen-composition capture is contested by real desktop activity (a browser window covering the proof region was caught visually in diagnostics). Recognition is pixel byte-equality exactly: rendering variation (scaling, antialiasing differences, themes) is honestly not recognition.',
  }, null, 2));
} catch (error) {
  console.error(`verify-template FAIL: ${error.message}`);
  process.exitCode = 1;
} finally {
  try { fs.writeFileSync(controlFile, 'stop'); } catch { /* ignore */ }
  if (sessionId && bridge) { try { await bridge.stop(sessionId, { actor: 'template-proof' }); } catch { /* ignore */ } }
  if (harnessProcess) { try { harnessProcess.kill(); } catch { /* ignore */ } }
  // Windows file handles release asynchronously after process kill — retry, documented lesson
  for (let i = 0; i < 3; i++) {
    try { fs.rmSync(root, { recursive: true, force: true }); break; } catch { await sleep(300); }
  }
}
