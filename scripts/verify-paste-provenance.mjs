// verify-paste-provenance — real-chain proof for milestone 67: provenance-gated paste.
//
// INPUT-ACTIVE and clipboard-active: injects real Ctrl+V chords inside an owned harness
// window and writes exact test images to the real Windows clipboard. Run with --i-understand.
//
// Proof design:
//   1. no-provenance refusal: paste before any session write refuses structurally, budget untouched
//   2. the loop closes: session write -> recognition-grounded click focuses the harness ->
//      provenance-gated paste -> harness receives the chord -> pasted pixels byte-exact in capture
//   3. content-replaced refusal: foreign clipboard replacement after the write refuses
//   4. stale-provenance refusal: writes older than the freshness window refuse
//   5. budget accounting: successful paste consumes exactly one, refusals consume zero
//
// Harness inherits the milestone-65 foreground-lock lesson (AttachThreadInput assertion) and
// the milestone-66 spawn discipline (never windowsHide — STARTUPINFO propagates to the first
// window and blanks PrintWindow).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopBridge } from '../src/skydive/desktop-bridge.js';
import { encodePng, decodePng, cropPixels } from '../src/skydive/png.js';
import { sha256 } from '../src/core/util.js';

if (!process.argv.includes('--i-understand')) {
  console.error('verify-paste-provenance injects real input and writes the real clipboard. Re-run with --i-understand.');
  process.exit(2);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-paste-'));
const harnessFile = path.join(root, 'paste-harness.ps1');
const textWriterFile = path.join(root, 'text-writer.ps1');
const home = path.join(root, 'home');
fs.mkdirSync(home, { recursive: true });

const COLOR_ANCHOR = { r: 200, g: 30, b: 60 };

// pure ASCII — the cp1252 lesson: non-ascii bytes terminate powershell strings.
const harness = String.raw`
param(
  [string]$StateFile,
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
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int idx);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attachTo, uint attach, bool attach3);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  // matrix lesson (milestone 65): lanes that inject input before this lane activate the Windows
  // foreground lock. Under the lock, z-order calls return success yet are silently ignored.
  // the documented countermeasure: attach this thread's input queue to the foreground thread's
  // queue, which makes the z-order assertion legitimate in the eyes of the lock, then detach.
  public static void AssertForegroundTopmost(IntPtr hWnd) {
    IntPtr fg = GetForegroundWindow();
    uint myThread = GetCurrentThreadId();
    uint fgPid = 0;
    uint fgThread = 0;
    if (fg != IntPtr.Zero) fgThread = GetWindowThreadProcessId(fg, out fgPid);
    bool attached = false;
    if (fgThread != 0 && fgThread != myThread) attached = AttachThreadInput(myThread, fgThread, true);
    try {
      SetWindowPos(hWnd, new IntPtr(-1), 0, 0, 0, 0, 0x13);
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    } finally {
      if (attached) AttachThreadInput(myThread, fgThread, false);
    }
  }
}
'@

function Get-Sha256Hex($bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hashBytes = $sha.ComputeHash($bytes)
    $sb = New-Object System.Text.StringBuilder
    foreach ($b in $hashBytes) { [void]$sb.Append($b.ToString('x2')) }
    return $sb.ToString()
  } finally { $sha.Dispose() }
}

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Vaughn IDE paste provenance proof'
$form.Width = 320
$form.Height = 200
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point($X, $Y)
$form.TopMost = $true
$form.FormBorderStyle = 'FixedSingle'
$form.KeyPreview = $true

$anchor = New-Object System.Windows.Forms.Panel
$anchor.Width = 60
$anchor.Height = 60
$anchor.Left = 20
$anchor.Top = 40
$anchor.BackColor = [System.Drawing.Color]::FromArgb(255, 200, 30, 60)
$form.Controls.Add($anchor)

$pasteBox = New-Object System.Windows.Forms.PictureBox
$pasteBox.Width = 64
$pasteBox.Height = 64
$pasteBox.Left = 120
$pasteBox.Top = 40
$pasteBox.BackColor = [System.Drawing.Color]::FromArgb(255, 90, 90, 90)
$pasteBox.SizeMode = 'Normal'
$form.Controls.Add($pasteBox)

$script:pasteEventCount = 0
$script:pasteHash = ''
$script:pastedWidth = 0
$script:pastedHeight = 0
$script:exStyle = 0

# the paste reception proof: the chord arrives as a real key event at this window
$form.Add_KeyDown({
  if ($_.Control -and $_.KeyCode -eq [System.Windows.Forms.Keys]::V) {
    try {
      $img = [System.Windows.Forms.Clipboard]::GetImage()
      if ($img -ne $null) {
        $pasteBox.Image = $img
        $ms = New-Object System.IO.MemoryStream
        $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $script:pasteHash = Get-Sha256Hex ($ms.ToArray())
        $ms.Dispose()
        $script:pastedWidth = $img.Width
        $script:pastedHeight = $img.Height
        $script:pasteEventCount = $script:pasteEventCount + 1
      }
    } catch {}
  }
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 150
$timer.Add_Tick({
  try {
    [HarnessNative]::AssertForegroundTopmost($form.Handle)
    $script:exStyle = [HarnessNative]::GetWindowLong($form.Handle, -20)
    $state = [ordered]@{
      ready = $true
      handle = $form.Handle.ToInt64()
      pasteEventCount = $script:pasteEventCount
      pasteHash = $script:pasteHash
      pastedWidth = $script:pastedWidth
      pastedHeight = $script:pastedHeight
      exStyle = $script:exStyle
      topmostSelf = (($script:exStyle -band 0x8) -ne 0)
    }
    ($state | ConvertTo-Json -Compress) | Set-Content -Path $StateFile -Encoding ascii
  } catch {}
})
$timer.Start()
[void]$form.ShowDialog()
`;

const textWriter = String.raw`
Add-Type -AssemblyName System.Windows.Forms
$ok = $false
for ($i = 0; $i -lt 12 -and -not $ok; $i++) {
  try { [System.Windows.Forms.Clipboard]::SetText('foreign-replacement-probe'); $ok = $true } catch { Start-Sleep -Milliseconds 70 }
}
if (-not $ok) { throw 'clipboard busy' }
`;

fs.writeFileSync(harnessFile, harness, 'utf8');
fs.writeFileSync(textWriterFile, textWriter, 'utf8');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runScript(scriptPath, args = [], timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const proc = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } reject(new Error(`powershell timed out: ${path.basename(scriptPath)}`)); }, timeoutMs);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(scriptPath)} exited ${code}: ${stderr.slice(0, 200)}`));
    });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

function noisePng(width, height, seed) {
  const pixels = Buffer.alloc(width * height * 4);
  let state = seed >>> 0;
  for (let i = 0; i < width * height; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    pixels[i * 4] = state & 0xff;
    pixels[i * 4 + 1] = (state >> 8) & 0xff;
    pixels[i * 4 + 2] = (state >> 5) & 0xff;
    pixels[i * 4 + 3] = 255;
  }
  return { png: encodePng({ width, height, bpp: 4, pixels }), width, height, pixels };
}

function decodePngLabeled(buf, label) {
  try {
    return decodePng(buf);
  } catch (error) {
    throw new Error(`[${label}] ${error.message} — len=${buf?.length}`);
  }
}

const proofs = [];
function proof(name, ok, detail = '') {
  proofs.push({ name, ok, detail });
  console.log(`  ${ok ? 'ok' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) throw new Error(`proof failed: ${name}`);
}

const ANCHORS = [[900, 300], [140, 140], [1500, 320]];
const stateFile = path.join(root, 'harness-state.json');

let bridge = null;
let sessionId = null;
let harnessProcess = null;

try {
  bridge = new DesktopBridge({ home });
  const caps = bridge.capabilities();
  if (!caps.available) throw new Error(`desktop bridge unavailable: ${caps.honesty}`);
  const session = await bridge.start({ consentMinutes: 4, actionBudget: 40, actor: 'paste-proof' });
  sessionId = session.id;

  // harness with anchor rotation — compositing contention is real machine state
  let state = null;
  let settledAnchor = null;
  for (const [anchorX, anchorY] of ANCHORS) {
    if (harnessProcess) {
      try { harnessProcess.kill(); } catch { /* ignore */ }
      if (harnessProcess.pid) { try { spawn('taskkill', ['/PID', String(harnessProcess.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ } }
      await sleep(400);
    }
    try { fs.rmSync(stateFile, { force: true }); } catch { /* ignore */ }
    harnessProcess = spawn('powershell', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', harnessFile, stateFile, String(anchorX), String(anchorY)], { stdio: 'ignore' });
    const readyDeadline = Date.now() + 10000;
    let candidate = null;
    while (Date.now() < readyDeadline) {
      if (fs.existsSync(stateFile)) {
        try { candidate = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { candidate = null; }
        if (candidate?.ready && candidate?.handle) break;
      }
      await sleep(180);
    }
    if (!candidate?.ready) continue;
    state = candidate;
    settledAnchor = { x: anchorX, y: anchorY };
    break;
  }
  if (!state?.ready) throw new Error('harness window never became ready at any anchor');
  console.log(`  harness ready at (${settledAnchor.x},${settledAnchor.y}) topmost-self=${state.topmostSelf}`);

  const budgetStart = bridge.get(sessionId).interactionUsed;

  // -- proof 1: no-provenance refusal
  let refused = null;
  try {
    await bridge.pasteOwnClipboardImage(sessionId, { actor: 'paste-proof' });
  } catch (error) {
    refused = error.message;
  }
  const budgetAfterNoProv = bridge.get(sessionId).interactionUsed;
  proof(
    'no-provenance refusal structural: paste before any session write never injects',
    /has not written the clipboard/.test(refused || '') && budgetAfterNoProv === budgetStart,
    `budget ${budgetStart} -> ${budgetAfterNoProv}`,
  );

  // -- establish provenance + focus the harness with a recognition-grounded click
  const noise = noisePng(48, 32, 0x66ca7e);
  await bridge.clipboardWriteImage(sessionId, { pngBase64: noise.png.toString('base64'), actor: 'paste-proof' });

  // click the anchor panel through the recognition path — the triad composing
  const winCap = await bridge.capture(sessionId, { windowHandle: state.handle, actor: 'paste-proof' });
  const winFrame = decodePngLabeled(Buffer.from(winCap.dataBase64, 'base64'), 'winCap-focus');
  let anchorFound = null;
  outer: for (let y = 0; y < winFrame.height - 60; y++) {
    for (let x = 0; x < winFrame.width - 60; x++) {
      const idx = (y * winFrame.width + x) * winFrame.bpp;
      if (winFrame.pixels[idx] === COLOR_ANCHOR.r && winFrame.pixels[idx + 1] === COLOR_ANCHOR.g && winFrame.pixels[idx + 2] === COLOR_ANCHOR.b) {
        let solid = true;
        for (let dy = 0; dy < 60 && solid; dy += 20) {
          for (let dx = 0; dx < 60 && solid; dx += 20) {
            const j = ((y + dy) * winFrame.width + (x + dx)) * winFrame.bpp;
            if (!(winFrame.pixels[j] === COLOR_ANCHOR.r && winFrame.pixels[j + 1] === COLOR_ANCHOR.g && winFrame.pixels[j + 2] === COLOR_ANCHOR.b)) solid = false;
          }
        }
        if (solid) { anchorFound = { x, y }; break outer; }
      }
    }
  }
  if (!anchorFound) throw new Error('anchor panel not found in window capture');
  const templateFrame = cropPixels(winFrame, { x: anchorFound.x, y: anchorFound.y, width: 60, height: 60 });
  const templatePng = encodePng(templateFrame);
  await bridge.actOnTemplate(sessionId, { templateBase64: templatePng.toString('base64'), windowHandle: state.handle, actor: 'paste-proof' });
  await sleep(300);

  // -- proof 2: the paste loop closes
  const pasteEventsBefore = (() => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')).pasteEventCount || 0; } catch { return 0; } })();
  await bridge.pasteOwnClipboardImage(sessionId, { actor: 'paste-proof' });
  const pasteDeadline = Date.now() + 6000;
  let pasteState = null;
  while (Date.now() < pasteDeadline) {
    try { pasteState = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { pasteState = null; }
    if (pasteState?.pasteEventCount > pasteEventsBefore) break;
    await sleep(180);
  }
  proof(
    'paste chord arrived at the target window as a real key event',
    Boolean(pasteState?.pasteEventCount > pasteEventsBefore && pasteState?.pastedWidth === 48 && pasteState?.pastedHeight === 32),
    `events ${pasteEventsBefore} -> ${pasteState?.pasteEventCount}, pasted ${pasteState?.pastedWidth}x${pasteState?.pastedHeight}`,
  );

  // rendered pixels byte-exact in capture — the full visual loop
  await sleep(400);
  const winCap2 = await bridge.capture(sessionId, { windowHandle: state.handle, actor: 'paste-proof' });
  const winFrame2 = decodePngLabeled(Buffer.from(winCap2.dataBase64, 'base64'), 'winCap-render');
  const sig = [];
  for (let x = 0; x < 8; x++) sig.push([noise.pixels[x * 4], noise.pixels[x * 4 + 1], noise.pixels[x * 4 + 2]]);
  let pasteOrigin = null;
  outer2: for (let y = 0; y < winFrame2.height; y++) {
    for (let x = 0; x < winFrame2.width - 48; x++) {
      let match = true;
      for (let sx = 0; sx < 8; sx++) {
        const j = (y * winFrame2.width + x + sx) * winFrame2.bpp;
        if (!(winFrame2.pixels[j] === sig[sx][0] && winFrame2.pixels[j + 1] === sig[sx][1] && winFrame2.pixels[j + 2] === sig[sx][2])) { match = false; break; }
      }
      if (match) { pasteOrigin = { x, y }; break outer2; }
    }
  }
  if (!pasteOrigin) throw new Error('pasted image not found in rendered capture — paste did not complete visually');
  const rendered = cropPixels(winFrame2, { x: pasteOrigin.x, y: pasteOrigin.y, width: 48, height: 32 });
  proof(
    'the full loop exact: write -> click -> paste -> rendered pixels byte-exact in capture',
    rendered.pixels.equals(noise.pixels),
    `48x32 = ${noise.pixels.length} bytes compared at (${pasteOrigin.x},${pasteOrigin.y})`,
  );

  // -- proof 3: foreign replacement refusal
  await bridge.clipboardWriteImage(sessionId, { pngBase64: noise.png.toString('base64'), actor: 'paste-proof' });
  await runScript(textWriterFile);
  await sleep(250);
  refused = null;
  try {
    await bridge.pasteOwnClipboardImage(sessionId, { actor: 'paste-proof' });
  } catch (error) {
    refused = error.message;
  }
  proof(
    'content-replaced refusal: foreign clipboard replacement never pasted',
    /content changed since this session wrote it/.test(refused || ''),
    `refusal: ${String(refused).slice(0, 70)}`,
  );

  // -- proof 4: stale provenance refusal
  await bridge.clipboardWriteImage(sessionId, { pngBase64: noise.png.toString('base64'), actor: 'paste-proof' });
  await sleep(300);
  refused = null;
  try {
    await bridge.pasteOwnClipboardImage(sessionId, { actor: 'paste-proof', freshnessMs: 1 });
  } catch (error) {
    refused = error.message;
  }
  proof(
    'stale-provenance refusal: writes beyond the freshness window refuse',
    /freshness window/.test(refused || ''),
    `refusal: ${String(refused).slice(0, 70)}`,
  );

  // -- proof 5: budget accounting
  const budgetEnd = bridge.get(sessionId).interactionUsed;
  // expected consumption: write(1) + actOnTemplate click(1) + paste(1) + write(1) + write(1) = 5
  // reads and all three refusals consume nothing
  const expected = 5;
  proof(
    'budget accounting exact: paste and writes consume, refusals and reads do not',
    budgetEnd - budgetStart === expected,
    `${budgetEnd - budgetStart} consumed, ${expected} expected`,
  );

  console.log(`\nverify-paste-provenance PASS — ${proofs.length} proof points`);
} catch (error) {
  console.error(`\nverify-paste-provenance FAIL: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (harnessProcess) {
    try { harnessProcess.kill(); } catch { /* ignore */ }
    if (harnessProcess.pid) { try { spawn('taskkill', ['/PID', String(harnessProcess.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ } }
  }
  if (bridge && sessionId) { await bridge.stop(sessionId).catch(() => {}); }
  await sleep(400);
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      break;
    } catch {
      await sleep(500);
    }
  }
}
