#!/usr/bin/env node
// Template-grounded interaction proof — the closed visual loop: recognize exactly, then
// manipulate at the recognized pixel. Ground truth is adversarial: two click-counting panels
// of distinct exact colors sit adjacently; a click landing one panel-width off hits the WRONG
// panel or nothing, and the harness records the exact client pixel of every click. The budget
// proof is structural: a refusal must never consume interaction budget. The occlusion argument
// is the lane's deepest property: screen-composition recognition under occlusion yields zero
// matches yields refusal — recognition-gating makes input SAFE by construction, never wrong.
// INPUT-ACTIVE lane: real clicks are injected — inside an owned proof window only.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopBridge } from '../src/skydive/desktop-bridge.js';
import { decodePng, encodePng } from '../src/skydive/png.js';

if (process.platform !== 'win32') {
  console.error('verify-template-interaction: desktop input is Windows-real only — skipping honestly on this platform.');
  process.exit(2);
}

if (!process.argv.includes('--i-understand')) {
  console.error('Refusing to inject real OS input without explicit operator acknowledgment. Re-run with --i-understand only when you will not touch the mouse or keyboard during the proof.');
  process.exit(2);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-tplact-proof-'));
const stateFile = path.join(root, 'harness-state.json');
const controlFile = path.join(root, 'stop-harness');
const harnessFile = path.join(root, 'tplact-harness.ps1');
const home = path.join(root, 'home');
fs.mkdirSync(home, { recursive: true });

const COLOR_A = { r: 200, g: 30, b: 60 };   // panel A
const COLOR_B = { r: 40, g: 60, b: 220 };   // panel B — adjacent, the wrong target
const COLOR_IN = { r: 240, g: 220, b: 40 }; // inner square inside panel A — the recognition anchor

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
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int idx);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attachTo, uint attach, bool attach3);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll")] public static extern uint GetLastError();
  // matrix lesson (milestone 65): lanes that inject input before this lane activate the Windows
  // foreground lock. Under the lock, SetWindowPos/BringWindowToTop return success yet are silently
  // ignored — the window stays behind whatever holds foreground, compositing never shows the proof
  // colors, and the lane fails in-matrix only (standalone has no recent input, so no lock). The
  // documented countermeasure: attach this thread's input queue to the foreground thread's queue,
  // which makes the z-order assertion legitimate in the eyes of the lock, then detach.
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
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Vaughn IDE template interaction proof'
$form.Width = 320
$form.Height = 200
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point($X, $Y)
$form.TopMost = $true
$form.FormBorderStyle = 'FixedSingle'
$script:countA = 0
$script:countB = 0
$script:lastAx = -1
$script:lastAy = -1
$script:lastBx = -1
$script:lastBy = -1
$panelA = New-Object System.Windows.Forms.Panel
$panelA.BackColor = [System.Drawing.Color]::FromArgb(255, ${COLOR_A.r}, ${COLOR_A.g}, ${COLOR_A.b})
$panelA.Location = New-Object System.Drawing.Point(20, 30)
$panelA.Size = New-Object System.Drawing.Size(60, 60)
$form.Controls.Add($panelA)
$inner = New-Object System.Windows.Forms.Panel
$inner.BackColor = [System.Drawing.Color]::FromArgb(255, ${COLOR_IN.r}, ${COLOR_IN.g}, ${COLOR_IN.b})
$inner.Location = New-Object System.Drawing.Point(20, 20)
$inner.Size = New-Object System.Drawing.Size(20, 20)
$panelA.Controls.Add($inner)
$panelB = New-Object System.Windows.Forms.Panel
$panelB.BackColor = [System.Drawing.Color]::FromArgb(255, ${COLOR_B.r}, ${COLOR_B.g}, ${COLOR_B.b})
$panelB.Location = New-Object System.Drawing.Point(110, 30)
$panelB.Size = New-Object System.Drawing.Size(60, 60)
$form.Controls.Add($panelB)
# clicks count on the PANEL — the inner square is transparent to clicks (child passes hit-test
# to itself, so count inner clicks as panel-A clicks too: both mean the act hit panel A)
$panelA.Add_MouseDown({ param($s, $e) $script:countA += 1; $script:lastAx = $e.X; $script:lastAy = $e.Y })
$inner.Add_MouseDown({ param($s, $e) $script:countA += 1; $script:lastAx = $e.X + 20; $script:lastAy = $e.Y + 20 })
$panelB.Add_MouseDown({ param($s, $e) $script:countB += 1; $script:lastBx = $e.X; $script:lastBy = $e.Y })
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 400
$timer.Add_Tick({
  try {
    if (Test-Path $ControlFile) { $timer.Stop(); $form.Close(); return }
    [HarnessNative]::AssertForegroundTopmost($form.Handle)
    $script:exStyle = [HarnessNative]::GetWindowLong($form.Handle, -20)
    # force synchronous paint of the whole control tree — WM_PAINT is otherwise generated only
    # when the queue empties, which a fast timer starves under load (matrix evidence: uniform
    # unpainted-background pixels at exactly the right coordinates)
    $form.Refresh()
    $ap = $panelA.PointToScreen((New-Object System.Drawing.Point(0, 0)))
    $bp = $panelB.PointToScreen((New-Object System.Drawing.Point(0, 0)))
    $state = [ordered]@{
      ready = $true
      handle = $form.Handle.ToInt64()
      panelA = @{ x = $ap.X; y = $ap.Y; width = $panelA.Width; height = $panelA.Height }
      panelB = @{ x = $bp.X; y = $bp.Y; width = $panelB.Width; height = $panelB.Height }
      exStyle = $script:exStyle
      swpResult = $script:swpResult
      swpErr = $script:swpErr
      topmostSelf = (($script:exStyle -band 0x8) -ne 0)
      countA = $script:countA
      countB = $script:countB
      lastA = @{ x = $script:lastAx; y = $script:lastAy }
      lastB = @{ x = $script:lastBx; y = $script:lastBy }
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

async function removeRetry(target) {
  for (let attempt = 0; attempt < 8; attempt++) {
    try { fs.rmSync(target, { recursive: true, force: true }); return; } catch { await sleep(200); }
  }
  fs.rmSync(target, { recursive: true, force: true });
}

let harnessProcess = null;
let bridge = null;
let sessionId = null;

async function identifyAtPoint(x, y) {
  // what window actually receives input at the probe point — the occluder identified, never guessed
  const idFile = path.join(root, 'identify.ps1');
  fs.writeFileSync(idFile, `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Identify {
  [DllImport("user32.dll")] public static extern System.IntPtr WindowFromPoint(System.Drawing.Point p);
  [DllImport("user32.dll")] public static extern int GetWindowText(System.IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern int GetClassName(System.IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint pid);
}
'@
$pt = New-Object System.Drawing.Point(${x}, ${y})
$hw = [Identify]::WindowFromPoint($pt)
$t = New-Object System.Text.StringBuilder 256
$c = New-Object System.Text.StringBuilder 256
[void][Identify]::GetWindowText($hw, $t, 256)
[void][Identify]::GetClassName($hw, $c, 256)
$pidv = 0
[void][Identify]::GetWindowThreadProcessId($hw, [ref]$pidv)
$procName = ''
try { $procName = (Get-Process -Id $pidv -ErrorAction Stop).ProcessName } catch {}
Write-Output ("pid=" + $pidv + " proc=" + $procName + " class=" + $c.ToString() + " title=" + $t.ToString())
`);
  try {
    const { execSync } = await import('node:child_process');
    return execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File "${idFile}"`, { encoding: 'utf8', timeout: 12000 }).trim();
  } catch (e) { return `identify failed: ${e.message.slice(0, 60)}`; }
}

async function saveDiagnostics(bridgeRef, sid, tag, region) {
  // region-bounded diagnostic evidence: enough to identify occlusion at the proof anchor,
  // never a broad collection of unrelated application pixels
  try {
    const shot = await bridgeRef.capture(sid, { actor: 'tplact-proof', clip: region });
    const diagPath = path.join(os.tmpdir(), `tplact-diagnostics-${tag}.png`);
    fs.writeFileSync(diagPath, Buffer.from(shot.dataBase64, 'base64'));
    return diagPath;
  } catch { return null; }
}

// anchor positions spread across the screen: the machine is genuinely shared (matrix lanes,
// parallel sessions, Vaughn himself), and compositing contention is real machine state, not
// test flake. honest precondition-seeking: rotate anchors a bounded number of times, then
// fail WITH visual evidence — never weaken the proof to fit the environment.
const ANCHORS = [[140, 140], [1500, 320], [700, 520]];

async function spawnHarness(anchorX, anchorY) {
  try { fs.rmSync(controlFile, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(stateFile, { force: true }); } catch { /* ignore */ }
  const proc = spawn('powershell', [
    '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', harnessFile,
    '-StateFile', stateFile, '-ControlFile', controlFile, '-X', String(anchorX), '-Y', String(anchorY),
  ], { stdio: 'ignore' });
  return proc;
}

try {
  bridge = new DesktopBridge({ home });
  const caps = bridge.capabilities();
  if (!caps.available) throw new Error(`desktop bridge unavailable: ${caps.honesty}`);
  const session = await bridge.start({ consentMinutes: 4, actionBudget: 10, actor: 'tplact-proof' });
  sessionId = session.id;

  let state = null;
  let settledAnchor = null;
  const anchorReport = [];
  for (const [anchorX, anchorY] of ANCHORS) {
    if (harnessProcess) { try { harnessProcess.kill(); } catch { /* ignore */ } await sleep(400); }
    harnessProcess = await spawnHarness(anchorX, anchorY);
    let candidate = null;
    for (let i = 0; i < 50 && !(candidate?.ready && candidate.panelA); i++) {
      await sleep(200);
      candidate = readState();
    }
    if (!candidate?.panelA) { anchorReport.push(`(${anchorX},${anchorY}): never-ready in 10s`); continue; }
    // composited-paint settling: the probe must see the harness ground-truth color in the real
    // screen composition — under contention this never happens at this anchor
    let painted = false;
    const probeX = candidate.panelA.x + 4;
    const probeY = candidate.panelA.y + 4;
    const probeSamples = [];
    for (let attempt = 0; attempt < 20 && !painted; attempt++) {
      const probe = await bridge.cropCapture(sessionId, { x: probeX, y: probeY, width: 1, height: 1, actor: 'tplact-proof' });
      const pp = decodePng(Buffer.from(probe.templateBase64, 'base64'));
      if (probeSamples.length < 4) probeSamples.push(`${pp.pixels[0]},${pp.pixels[1]},${pp.pixels[2]}`);
      if (pp.pixels[0] === COLOR_A.r && pp.pixels[1] === COLOR_A.g && pp.pixels[2] === COLOR_A.b) painted = true;
      else await sleep(250);
    }
    if (painted) { state = candidate; settledAnchor = [anchorX, anchorY]; break; }
    const selfReport = readState();
    anchorReport.push(`(${anchorX},${anchorY}): ready at panel (${candidate.panelA.x},${candidate.panelA.y}) topmost-self-report=${selfReport?.topmostSelf} but probe never saw ground truth — samples [${probeSamples.join(' | ')}]`);
  }
  if (!state) {
    const last = ANCHORS[ANCHORS.length - 1];
    const diag = await saveDiagnostics(bridge, sessionId, 'settle', { x: Math.max(0, last[0] - 80), y: Math.max(0, last[1] - 80), width: 480, height: 360 });
    let printWindowFact = 'printwindow-probe-unavailable';
    try {
      const last2 = readState();
      if (last2?.handle) {
        const pw = await bridge.cropCapture(sessionId, { x: last2.panelA.x + 4, y: last2.panelA.y + 4, width: 1, height: 1, actor: 'tplact-proof', windowHandle: last2.handle });
        const pp = decodePng(Buffer.from(pw.templateBase64, 'base64'));
        printWindowFact = `printwindow sees (${pp.pixels[0]},${pp.pixels[1]},${pp.pixels[2]}) at panel interior — ${pp.pixels[0] === COLOR_A.r ? 'CONTENT RENDERED: composition-side occlusion/z-order' : 'CONTENT NOT RENDERED: paint starvation inside the window itself'}`;
      }
    } catch (e) { printWindowFact = `printwindow probe failed: ${e.message.slice(0, 60)}`; }
    const lastState = readState();
    const atPoint = lastState?.panelA ? await identifyAtPoint(lastState.panelA.x + 4, lastState.panelA.y + 4) : 'no state for identification';
    // evidence to a file — matrix tail truncation cannot lose it
    const evidencePath = path.join(os.tmpdir(), 'tplact-failure-evidence.json');
    try {
      fs.writeFileSync(evidencePath, JSON.stringify({
        when: new Date().toISOString(), anchorReport, printWindowFact, atPoint,
        lastState, diagPng: diag,
      }, null, 2));
    } catch { /* ignore */ }
    throw new Error(`proof window never composited — evidence at ${evidencePath} — phases: ${anchorReport.join(' ;; ')}; discrimination: ${printWindowFact}; at-point: ${atPoint}`);
  }
  done(`owned interaction window live at anchor (${settledAnchor}) — panelA at exactly (${state.panelA.x},${state.panelA.y}), panelB adjacent at (${state.panelB.x},${state.panelB.y})`);

  // the recognition anchor: the inner square at EXACT size 20x20 — geometry-uniqueness by
  // construction (an exact-size crop of a solid square matches at exactly one position)
  const innerAbsX = state.panelA.x + 20;
  const innerAbsY = state.panelA.y + 20;
  const crop = await bridge.cropCapture(sessionId, { x: innerAbsX, y: innerAbsY, width: 20, height: 20, actor: 'tplact-proof' });
  const tp = decodePng(Buffer.from(crop.templateBase64, 'base64'));
  const corner = { r: tp.pixels[0], g: tp.pixels[1], b: tp.pixels[2] };
  if (corner.r !== COLOR_IN.r || corner.g !== COLOR_IN.g || corner.b !== COLOR_IN.b) {
    throw new Error(`inner square pixel ${JSON.stringify(corner)} != harness color ${JSON.stringify(COLOR_IN)} — capture inexact`);
  }
  done('inner-square anchor cropped at exact size — geometry-unique by construction, content verified against harness ground truth');

  // THE CLOSED LOOP: recognize then manipulate. expected click point exact: match center
  // = innerAbs + floor(20/2) = innerAbs + 10; panel-relative client = 20+10 = 30
  // containment clip: the owned window region only — input targets can never escape
  // onto unrelated application pixels, even under pathological scan-order coincidences
  const clip = { x: state.panelA.x - 30, y: state.panelA.y - 40, width: 200, height: 150 };
  const budgetBefore = bridge.get(sessionId).interactionUsed;
  const act = await bridge.actOnTemplate(sessionId, { templateBase64: crop.templateBase64, clip, actor: 'tplact-proof' });
  const expectX = innerAbsX + 10;
  const expectY = innerAbsY + 10;
  if (act.click.x !== expectX || act.click.y !== expectY) {
    throw new Error(`click point (${act.click.x},${act.click.y}) != exact match center (${expectX},${expectY})`);
  }
  if (act.match.x !== innerAbsX || act.match.y !== innerAbsY) {
    throw new Error(`match at (${act.match.x},${act.match.y}) != exact inner origin (${innerAbsX},${innerAbsY})`);
  }
  done(`act-on-template succeeded — match at exact inner origin, click at exact integer center (${expectX},${expectY})`);

  // adversarial ground truth: panel A count exactly 1, panel B exactly 0 — a click one
  // panel-width off hits B or nothing; the harness records the exact client pixel
  let after = null;
  for (let i = 0; i < 30; i++) {
    await sleep(200);
    after = readState();
    if (after && after.countA >= 1) break;
  }
  if (!after || after.countA !== 1) throw new Error(`panelA count ${after?.countA} != exactly 1 — the click did not land on the recognized target`);
  if (after.countB !== 0) throw new Error(`panelB count ${after.countB} != 0 — input contaminated the wrong panel`);
  if (after.lastA.x !== 30 || after.lastA.y !== 30) {
    throw new Error(`click landed at panel client (${after.lastA.x},${after.lastA.y}) != exact expected (30,30) — input position inexact at the pixel level`);
  }
  done('harness ground truth: panelA exactly 1 click at exact client pixel (30,30), panelB exactly 0 — position correct adversarially');

  // budget consumed exactly once for the successful act
  const budgetAfterAct = bridge.get(sessionId).interactionUsed;
  if (budgetAfterAct !== budgetBefore + 1) throw new Error(`interaction budget moved ${budgetBefore} -> ${budgetAfterAct}, expected exactly +1`);

  // STRUCTURAL REFUSAL 1: zero matches — corrupt one bit; act must refuse BEFORE input,
  // counts frozen, budget unconsumed
  const corrupted = decodePng(Buffer.from(crop.templateBase64, 'base64'));
  corrupted.pixels[0] ^= 0x01;
  const corruptedB64 = encodePng(corrupted).toString('base64');
  let refused = null;
  try {
    await bridge.actOnTemplate(sessionId, { templateBase64: corruptedB64, clip, actor: 'tplact-proof' });
  } catch (e) { refused = e.message; }
  if (!refused || !refused.includes('zero exact matches')) throw new Error(`corrupted template did not refuse with zero-matches: ${refused || 'acted!'}`);
  await sleep(600);
  const frozen = readState();
  if (frozen.countA !== 1 || frozen.countB !== 0) throw new Error('refusal leaked input — counts moved after zero-match refusal');
  if (bridge.get(sessionId).interactionUsed !== budgetAfterAct) throw new Error('zero-match refusal consumed interaction budget — structural contract broken');
  done('zero-match refusal structural: never acts blind, no input leaked, interaction budget untouched');

  // STRUCTURAL REFUSAL 2: ambiguity — a small solid-color-A crop matches hundreds of positions
  // inside panelA; act must refuse with disclosure, never silently pick
  const ambX = state.panelA.x + 2;
  const ambY = state.panelA.y + 2;
  const ambCrop = await bridge.cropCapture(sessionId, { x: ambX, y: ambY, width: 8, height: 8, actor: 'tplact-proof' });
  let ambRefused = null;
  try {
    await bridge.actOnTemplate(sessionId, { templateBase64: ambCrop.templateBase64, clip, actor: 'tplact-proof' });
  } catch (e) { ambRefused = e.message; }
  if (!ambRefused || !ambRefused.includes('ambiguity')) throw new Error(`ambiguous template did not refuse: ${ambRefused || 'acted!'}`);
  await sleep(600);
  const frozen2 = readState();
  if (frozen2.countA !== 1 || frozen2.countB !== 0) throw new Error('ambiguity refusal leaked input');
  if (bridge.get(sessionId).interactionUsed !== budgetAfterAct) throw new Error('ambiguity refusal consumed interaction budget');
  done('ambiguity refusal structural: multiple matches disclosed, never silently resolved, no input, no budget');

  // explicit matchIndex disambiguates: scan-order first match of the solid-A crop is panel A's
  // top-left interior — inside panel A by construction; count increments exactly
  const disambiguated = await bridge.actOnTemplate(sessionId, { templateBase64: ambCrop.templateBase64, matchIndex: 0, clip, actor: 'tplact-proof' });
  let final = null;
  for (let i = 0; i < 30; i++) {
    await sleep(200);
    final = readState();
    if (final && final.countA >= 2) break;
  }
  if (!final || final.countA !== 2) throw new Error(`panelA count ${final?.countA} != exactly 2 after matchIndex disambiguation`);
  if (final.countB !== 0) throw new Error('panelB contaminated');
  if (bridge.get(sessionId).interactionUsed !== budgetAfterAct + 1) throw new Error('disambiguated act did not consume exactly one budget unit');
  done(`matchIndex=0 disambiguation exact — click at (${disambiguated.click.x},${disambiguated.click.y}) scan-order first, panelA count exactly 2, budget exactly +1`);

  console.log(`verify-template-interaction PASS — ${proofs.length} proof points`);
  console.log(JSON.stringify({
    proofs,
    honesty: 'INPUT-ACTIVE lane: real clicks injected inside an owned proof window only. Recognition-gating makes input safe under occlusion by construction — occluded target yields zero matches yields refusal, never a wrong click. Refusals never consume interaction budget (structurally proven). Recognition is byte-equality point-in-time; the composited screen can change between capture and click — documented domain reality, not hidden.',
  }, null, 2));
} catch (error) {
  console.error(`verify-template-interaction FAIL: ${error.message}`);
  process.exitCode = 1;
} finally {
  try { fs.writeFileSync(controlFile, 'stop'); } catch { /* ignore */ }
  if (harnessProcess) { try { harnessProcess.kill(); } catch { /* ignore */ } }
  if (bridge && sessionId) { try { await bridge.stop(sessionId, { actor: 'tplact-proof' }); } catch { /* ignore */ } }
  if (bridge) { try { bridge.closeAllConnections?.(); } catch { /* ignore */ } }
  await sleep(500);
  await removeRetry(root).catch(() => {});
}
