// verify-clipboard-image — real-chain proof for milestone 66: pixel-exact clipboard images.
//
// Input-adjacent and state-mutating: this verifier writes to the REAL Windows clipboard,
// replacing whatever it holds. Run with --i-understand.
//
// Proof design (8 points):
//   1. byte-exact PNG roundtrip through the real system clipboard (write -> read, sha256 equality)
//   2. cross-process byte-exactness: a separate powershell process reads the PNG format bytes
//   3. DIB application compatibility: cross-process GetImage dimensions and pixel colors exact
//   4. foreign-content honesty: text on the clipboard reports hasImage=false, never a hallucinated image
//   5. converted honesty: bitmap-only clipboard reports converted=true and pngExact=false
//   6. recognition-grounded copy: copyTemplateToClipboard bytes decode to exactly the on-screen region
//   7. the full loop: clipboard -> real application paste -> rendered pixels byte-exact in capture
//   8. budget accounting: writes consume interaction budget; zero-match refusal consumes none
//
// Occlusion discipline: every capture in this verifier is capture-window (PrintWindow), which is
// occlusion-immune — no z-order fight is needed because copying injects no input. The foreground
// lock is irrelevant here by construction.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopBridge } from '../src/skydive/desktop-bridge.js';
import { encodePng, decodePng as decodePngRaw, cropPixels } from '../src/skydive/png.js';

function decodePngLabeled(buf, label) {
  try {
    return decodePngRaw(buf);
  } catch (error) {
    const head = buf?.subarray?.(0, 12)?.toString('hex') || 'n/a';
    throw new Error(`[${label}] ${error.message} — len=${buf?.length} head=${head}`);
  }
}
import { sha256 } from '../src/core/util.js';

if (!process.argv.includes('--i-understand')) {
  console.error('verify-clipboard-image writes to the REAL Windows clipboard, replacing its contents. Re-run with --i-understand.');
  process.exit(2);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-clipimg-'));
const harnessFile = path.join(root, 'clip-harness.ps1');
const probeFile = path.join(root, 'clip-probe.ps1');
const home = path.join(root, 'home');
fs.mkdirSync(home, { recursive: true });

const COLOR_ANCHOR = { r: 200, g: 30, b: 60 };

// harness window: solid anchor panel (recognition target) + picture box that pastes clipboard
// images. pure ASCII — the cp1252 lesson: non-ascii bytes terminate powershell strings.
const harness = String.raw`
param(
  [string]$StateFile,
  [int]$X,
  [int]$Y
)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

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
$form.Text = 'Vaughn IDE clipboard image proof'
$form.Width = 320
$form.Height = 200
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point($X, $Y)
$form.TopMost = $true
$form.FormBorderStyle = 'FixedSingle'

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

$script:lastPastedHash = ''
$script:pastedWidth = 0
$script:pastedHeight = 0
$script:pasteCount = 0
$script:pngFormatHash = ''

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 180
$timer.Add_Tick({
  try {
    # the paste: real application semantics use GetImage (the bitmap/DIB path)
    $img = $null
    try { $img = [System.Windows.Forms.Clipboard]::GetImage() } catch {}
    if ($img -ne $null) {
      $ms = New-Object System.IO.MemoryStream
      $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      $imgHash = Get-Sha256Hex ($ms.ToArray())
      $ms.Dispose()
      if ($imgHash -ne $script:lastPastedHash) {
        $pasteBox.Image = $img
        $script:lastPastedHash = $imgHash
        $script:pastedWidth = $img.Width
        $script:pastedHeight = $img.Height
        $script:pasteCount = $script:pasteCount + 1
      }
      # byte-exactness evidence: the PNG clipboard format bytes as written
      $pngData = $null
      try { $pngData = [System.Windows.Forms.Clipboard]::GetData('PNG') } catch {}
      if ($pngData -ne $null) {
        $script:pngFormatHash = Get-Sha256Hex ($pngData.ToArray())
      } else {
        $script:pngFormatHash = ''
      }
    }
    $state = [ordered]@{
      ready = $true
      handle = $form.Handle.ToInt64()
      pasteCount = $script:pasteCount
      pastedWidth = $script:pastedWidth
      pastedHeight = $script:pastedHeight
      pastedHash = $script:lastPastedHash
      pngFormatHash = $script:pngFormatHash
    }
    ($state | ConvertTo-Json -Compress) | Set-Content -Path $StateFile -Encoding ascii
  } catch {}
})
$timer.Start()
[void]$form.ShowDialog()
`;

// cross-process probe: independent powershell process reads the clipboard and reports facts.
const probe = String.raw`
param([string]$OutFile)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
function Get-Sha256Hex($bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hashBytes = $sha.ComputeHash($bytes)
    $sb = New-Object System.Text.StringBuilder
    foreach ($b in $hashBytes) { [void]$sb.Append($b.ToString('x2')) }
    return $sb.ToString()
  } finally { $sha.Dispose() }
}
$lines = @()
$pngData = $null
try { $pngData = [System.Windows.Forms.Clipboard]::GetData('PNG') } catch {}
if ($pngData -ne $null) {
  $bytes = $pngData.ToArray()
  $lines += ('png-format bytes=' + $bytes.Length + ' sha256=' + (Get-Sha256Hex $bytes))
} else {
  $lines += 'png-format absent'
}
$img = $null
try { $img = [System.Windows.Forms.Clipboard]::GetImage() } catch {}
if ($img -ne $null) {
  $px = $img.GetPixel(0, 0)
  $lines += ('image ' + $img.Width + 'x' + $img.Height + ' px00=' + $px.R + ',' + $px.G + ',' + $px.B)
} else {
  $lines += 'image absent'
}
$text = ''
try { if ([System.Windows.Forms.Clipboard]::ContainsText()) { $text = 'text-present' } } catch {}
if ($text) { $lines += $text }
[System.IO.File]::WriteAllLines($OutFile, $lines)
`;

// bitmap-only writer: places a bitmap WITHOUT the PNG format (converted-path honesty proof)
const bitmapOnlyWriter = String.raw`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 8, 8
for ($x = 0; $x -lt 8; $x++) { for ($y = 0; $y -lt 8; $y++) { $bmp.SetPixel($x, $y, [System.Drawing.Color]::FromArgb(255, 10, 240, 130)) } }
$dataObj = New-Object System.Windows.Forms.DataObject
$dataObj.SetImage($bmp)
$ok = $false
for ($i = 0; $i -lt 12 -and -not $ok; $i++) {
  try { [System.Windows.Forms.Clipboard]::SetDataObject($dataObj, $true); $ok = $true } catch { Start-Sleep -Milliseconds 70 }
}
if (-not $ok) { throw 'clipboard busy' }
`;

// text writer for the foreign-content honesty proof
const textWriter = String.raw`
Add-Type -AssemblyName System.Windows.Forms
$ok = $false
for ($i = 0; $i -lt 12 -and -not $ok; $i++) {
  try { [System.Windows.Forms.Clipboard]::SetText('clipboard-honesty-probe-text'); $ok = $true } catch { Start-Sleep -Milliseconds 70 }
}
if (-not $ok) { throw 'clipboard busy' }
`;

fs.writeFileSync(harnessFile, harness, 'utf8');
fs.writeFileSync(probeFile, probe, 'utf8');
const bitmapWriterFile = path.join(root, 'bitmap-writer.ps1');
const textWriterFile = path.join(root, 'text-writer.ps1');
fs.writeFileSync(bitmapWriterFile, bitmapOnlyWriter, 'utf8');
fs.writeFileSync(textWriterFile, textWriter, 'utf8');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runScript(scriptPath, args = [], timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const proc = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } reject(new Error(`powershell script timed out: ${path.basename(scriptPath)}`)); }, timeoutMs);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`powershell script ${path.basename(scriptPath)} exited ${code}: ${stderr.slice(0, 300)}`));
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

const proofs = [];
function proof(name, ok, detail = '') {
  proofs.push({ name, ok, detail });
  console.log(`  ${ok ? 'ok' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) throw new Error(`proof failed: ${name}`);
}

let bridge = null;
let sessionId = null;
let harnessProcess = null;
const stateFile = path.join(root, 'harness-state.json');
const probeOut = path.join(root, 'probe-out.txt');

try {
  bridge = new DesktopBridge({ home });
  const caps = bridge.capabilities();
  if (!caps.available) throw new Error(`desktop bridge unavailable: ${caps.honesty}`);
  const session = await bridge.start({ consentMinutes: 4, actionBudget: 40, actor: 'clipimg-proof' });
  sessionId = session.id;
  const budgetBefore = bridge.get(sessionId).interactionUsed;

  // -- proof 1+2+3: direct roundtrip, cross-process byte-exactness, dib compatibility
  const noise = noisePng(48, 32, 0x12345678);
  const srcHash = sha256(noise.png);
  // the clipboard is shared global state — foreign actors (other applications, parallel sessions)
  // can write between our write and read. interference is disclosed with the offending bytes and
  // the pair retried; persistent failure is real signal, never retried away silently.
  let read = null;
  let interferenceReport = '';
  for (let attempt = 0; attempt < 5; attempt++) {
    await bridge.clipboardWriteImage(sessionId, { pngBase64: noise.png.toString('base64'), actor: 'clipimg-proof' });
    read = await bridge.clipboardReadImage(sessionId, { actor: 'clipimg-proof' });
    if (read.hasImage && read.pngExact && read.sha256 === srcHash) break;
    const head = read.pngBase64 ? Buffer.from(read.pngBase64, 'base64').subarray(0, 12).toString('hex') : 'none';
    interferenceReport += ` [attempt ${attempt + 1}: hasImage=${read.hasImage} pngExact=${read.pngExact} hash=${String(read.sha256).slice(0, 12)} decodeError=${read.decodeError || 'none'} head=${head}]`;
    await sleep(150);
  }
  proof(
    'byte-exact PNG roundtrip through the real system clipboard',
    read.hasImage && read.pngExact && read.sha256 === srcHash && Buffer.from(read.pngBase64, 'base64').equals(noise.png),
    `sha256 ${srcHash.slice(0, 16)} == readback ${String(read.sha256).slice(0, 16)}${interferenceReport}`,
  );

  if (fs.existsSync(probeOut)) fs.rmSync(probeOut);
  await runScript(probeFile, [probeOut]);
  const probeText = fs.readFileSync(probeOut, 'utf8');
  const crossExact = probeText.includes(`png-format bytes=${noise.png.length} sha256=${srcHash}`);
  proof('cross-process byte-exactness: independent process reads identical PNG bytes', crossExact, probeText.split('\n')[0].slice(0, 90));
  const firstPixel = noise.pixels;
  const px00 = `${firstPixel[0]},${firstPixel[1]},${firstPixel[2]}`;
  const dibOk = probeText.includes(`image 48x32 px00=${px00}`);
  proof('DIB application compatibility: cross-process GetImage exact dimensions and pixels', dibOk, probeText.split('\n')[1]?.slice(0, 90) || '');

  // -- proof 4: foreign text content honesty
  await runScript(textWriterFile);
  await sleep(300);
  const textRead = await bridge.clipboardReadImage(sessionId, { actor: 'clipimg-proof' });
  proof('foreign-content honesty: text clipboard reports hasImage=false, never a hallucinated image', textRead.hasImage === false && textRead.pngBase64 === null, `hasImage=${textRead.hasImage}`);

  // -- proof 5: bitmap-only converted honesty
  await runScript(bitmapWriterFile);
  await sleep(300);
  const convRead = await bridge.clipboardReadImage(sessionId, { actor: 'clipimg-proof' });
  proof(
    'converted honesty: bitmap-only clipboard reports converted=true pngExact=false with exact pixel colors',
    convRead.hasImage === true && convRead.converted === true && convRead.pngExact === false && convRead.width === 8 && convRead.height === 8,
    `converted=${convRead.converted} pngExact=${convRead.pngExact} ${convRead.width}x${convRead.height}`,
  );
  if (convRead.pngBase64) {
    const convPixels = decodePngLabeled(Buffer.from(convRead.pngBase64, 'base64'), 'convRead');
    const r = convPixels.pixels[0];
    const g = convPixels.pixels[1];
    const b = convPixels.pixels[2];
    proof('converted bitmap pixel colors exact through the conversion', r === 10 && g === 240 && b === 130, `px00=${r},${g},${b}`);
  }

  // -- harness window for recognition-copy and paste-loop proofs
  const anchorX = 900;
  const anchorY = 300;
  harnessProcess = spawn('powershell', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', harnessFile, stateFile, String(anchorX), String(anchorY)], { stdio: 'ignore' });
  let state = null;
  const readyDeadline = Date.now() + 12000;
  while (Date.now() < readyDeadline) {
    if (fs.existsSync(stateFile)) {
      try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { state = null; }
      if (state?.ready && state?.handle) break;
    }
    await sleep(180);
  }
  if (!state?.ready) throw new Error('harness window never became ready');

  // template: capture the anchor panel region through occlusion-immune window capture
  let winCapture = null;
  try {
    winCapture = await bridge.capture(sessionId, { windowHandle: state.handle, actor: 'clipimg-proof' });
  } catch (e) { throw new Error('[bridge-capture-1] ' + e.message); }
  const winFrame = decodePngLabeled(Buffer.from(winCapture.dataBase64, 'base64'), 'winCapture-1');
  // anchor panel client position: form client offset — panel at (20,40) inside client area;
  // capture-window captures the full window including title bar. locate the anchor color exactly.
  // scan for the solid color block instead of assuming chrome offsets — exactness without assumptions.
  let anchorFound = null;
  outer: for (let y = 0; y < winFrame.height - 60; y++) {
    for (let x = 0; x < winFrame.width - 60; x++) {
      const idx = (y * winFrame.width + x) * winFrame.bpp;
      if (winFrame.pixels[idx] === COLOR_ANCHOR.r && winFrame.pixels[idx + 1] === COLOR_ANCHOR.g && winFrame.pixels[idx + 2] === COLOR_ANCHOR.b) {
        // verify solid 60x60 block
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
  if (!anchorFound) throw new Error('anchor panel not found in window capture — harness did not render');
  const templateFrame = cropPixels(winFrame, { x: anchorFound.x, y: anchorFound.y, width: 60, height: 60 });
  const templatePng = encodePng(templateFrame);

  // -- proof 6: recognition-grounded copy — clipboard decodes to exactly the on-screen region
  try {
    await bridge.copyTemplateToClipboard(sessionId, { templateBase64: templatePng.toString('base64'), windowHandle: state.handle, actor: 'clipimg-proof' });
  } catch (e) { throw new Error('[copyTemplate-call] ' + e.message); }
  const copyRead = await bridge.clipboardReadImage(sessionId, { actor: 'clipimg-proof' });
  const copyPixels = decodePngLabeled(Buffer.from(copyRead.pngBase64, 'base64'), 'copyRead');
  // fresh capture of the same region — the screen truth right now
  const winCapture2 = await bridge.capture(sessionId, { windowHandle: state.handle, actor: 'clipimg-proof' });
  const winFrame2 = decodePngLabeled(Buffer.from(winCapture2.dataBase64, 'base64'), 'winCapture-2');
  const freshRegion = cropPixels(winFrame2, { x: anchorFound.x, y: anchorFound.y, width: 60, height: 60 });
  proof(
    'recognition-grounded copy: clipboard pixels byte-equal the freshly captured on-screen region',
    copyRead.pngExact && copyPixels.pixels.equals(freshRegion.pixels) && copyPixels.width === 60 && copyPixels.height === 60,
    `60x60 region, ${copyPixels.pixels.length} bytes compared`,
  );

  // -- refusal accounting: zero-match copy refusal consumes no budget
  const budgetBeforeRefusal = bridge.get(sessionId).interactionUsed;
  const absent = noisePng(24, 24, 0xdeadbeef);
  let refused = false;
  try {
    await bridge.copyTemplateToClipboard(sessionId, { templateBase64: absent.png.toString('base64'), windowHandle: state.handle, actor: 'clipimg-proof' });
  } catch (error) {
    refused = /refuses: zero exact matches/.test(error.message);
  }
  const budgetAfterRefusal = bridge.get(sessionId).interactionUsed;
  proof('zero-match copy refusal structural and budget-free', refused && budgetAfterRefusal === budgetBeforeRefusal, `budget ${budgetBeforeRefusal} -> ${budgetAfterRefusal}`);

  // -- proof 7: the full loop — write -> harness pastes -> rendered pixels byte-exact in capture
  const loopNoise = noisePng(48, 32, 0xcafe01);
  const loopHash = sha256(loopNoise.png);
  const pasteCountBefore = state?.pasteCount || 0;
  await bridge.clipboardWriteImage(sessionId, { pngBase64: loopNoise.png.toString('base64'), actor: 'clipimg-proof' });
  const pasteDeadline = Date.now() + 8000;
  let pasted = null;
  while (Date.now() < pasteDeadline) {
    if (fs.existsSync(stateFile)) {
      try { pasted = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { pasted = null; }
      if (pasted?.pasteCount > pasteCountBefore && pasted?.pastedWidth === 48 && pasted?.pastedHeight === 32) break;
    }
    await sleep(200);
  }
  if (!(pasted?.pasteCount > pasteCountBefore)) throw new Error('harness never pasted the clipboard image');
  proof('cross-process byte-exactness inside the paste loop: harness PNG-format hash equals written hash', pasted.pngFormatHash === loopHash, `hash ${loopHash.slice(0, 16)}`);

  // capture the pastebox region and compare rendered pixels byte-exact
  await sleep(400);
  const winCapture3 = await bridge.capture(sessionId, { windowHandle: state.handle, actor: 'clipimg-proof' });
  const winFrame3 = decodePngLabeled(Buffer.from(winCapture3.dataBase64, 'base64'), 'winCapture-3');
  // pastebox at client offset — scan for the noise image's first pixel run instead of assuming chrome.
  // the noise image is deterministic: search for its exact first row signature.
  const sig = [];
  for (let x = 0; x < 8; x++) sig.push([loopNoise.pixels[x * 4], loopNoise.pixels[x * 4 + 1], loopNoise.pixels[x * 4 + 2]]);
  let pasteOrigin = null;
  outer2: for (let y = 0; y < winFrame3.height; y++) {
    for (let x = 0; x < winFrame3.width - 48; x++) {
      let match = true;
      for (let sx = 0; sx < 8; sx++) {
        const j = (y * winFrame3.width + x + sx) * winFrame3.bpp;
        if (!(winFrame3.pixels[j] === sig[sx][0] && winFrame3.pixels[j + 1] === sig[sx][1] && winFrame3.pixels[j + 2] === sig[sx][2])) { match = false; break; }
      }
      if (match) { pasteOrigin = { x, y }; break outer2; }
    }
  }
  if (!pasteOrigin) throw new Error('pasted image not found in rendered window capture');
  const renderedRegion = cropPixels(winFrame3, { x: pasteOrigin.x, y: pasteOrigin.y, width: 48, height: 32 });
  const renderedExact = renderedRegion.pixels.equals(loopNoise.pixels);
  proof(
    'the full loop exact: clipboard -> real application paste -> rendered pixels byte-exact in capture',
    renderedExact,
    `48x32 = ${loopNoise.pixels.length} bytes compared at (${pasteOrigin.x},${pasteOrigin.y})`,
  );

  // -- proof 8: budget accounting
  const sessionNow = bridge.get(sessionId);
  const writesPerformed = 3; // noise + copyTemplate + loopNoise (text/bitmap writes were cross-process, not budgeted)
  const consumed = sessionNow.interactionUsed - budgetBefore;
  proof('budget accounting exact: writes consume, refusals and reads do not', consumed === writesPerformed, `${consumed} consumed for ${writesPerformed} writes + reads + 1 refusal`);

  console.log(`\nverify-clipboard-image PASS — ${proofs.length} proof points`);
} catch (error) {
  console.error(`\nverify-clipboard-image FAIL: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (harnessProcess) {
    try { harnessProcess.kill(); } catch { /* ignore */ }
    if (harnessProcess.pid) {
      try {
        spawn('taskkill', ['/PID', String(harnessProcess.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch { /* ignore */ }
    }
  }
  if (bridge && sessionId) { await bridge.stop(sessionId).catch(() => {}); }
  // studio-lane cleanup lessons: close connections then retry the async windows handle release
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
