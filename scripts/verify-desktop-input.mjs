// Real Windows desktop input verification.
// This intentionally creates a small temporary top-most test window, clicks inside it,
// types text, uses Ctrl+A, clicks its button, and closes it. It does not drive unrelated apps.
// Run manually only when the operator is not using the mouse or keyboard:
//   node scripts/verify-desktop-input.mjs --i-understand

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

import { DesktopBridge } from '../src/skydive/desktop-bridge.js';
import { ModelRouter } from '../src/llm/router.js';

if (!process.argv.includes('--i-understand')) {
  console.error('Refusing to inject real OS input without explicit operator acknowledgment. Re-run with --i-understand only when you will not touch the mouse or keyboard during the proof.');
  process.exit(2);
}

if (process.platform !== 'win32') {
  console.error('This verification is Windows-only because DesktopBridge v1 is Windows-only.');
  process.exit(2);
}

const useNeuralPlanner = process.argv.includes('--neural');
const neuralPlannerModel = process.env.UAS_DESKTOP_PROOF_MODEL || 'qwen3:8b';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaughn-desktop-proof-'));
const stateFile = path.join(root, 'harness-state.json');
const controlFile = path.join(root, 'stop-harness');
const harnessFile = path.join(root, 'input-harness.ps1');
const home = path.join(root, 'home');
fs.mkdirSync(home, { recursive: true });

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
$form.Text = 'Vaughn IDE desktop input proof'
$form.Width = 390
$form.Height = 185
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point($X, $Y)
$form.TopMost = $true
$text = New-Object System.Windows.Forms.TextBox
$text.Location = New-Object System.Drawing.Point(20, 28)
$text.Size = New-Object System.Drawing.Size(330, 34)
$button = New-Object System.Windows.Forms.Button
$button.Text = 'proof button'
$button.Location = New-Object System.Drawing.Point(20, 83)
$button.Size = New-Object System.Drawing.Size(330, 36)
$form.Controls.Add($text)
$form.Controls.Add($button)
$script:clicks = 0
$button.Add_Click({ $script:clicks += 1; $button.Text = "proof clicked $script:clicks" })
$script:textMouseDowns = 0
$script:formMouseDowns = 0
$text.Add_KeyDown({
  if ($_.Control -and $_.KeyCode -eq [System.Windows.Forms.Keys]::A) {
    $text.SelectAll()
    $_.SuppressKeyPress = $true
  }
})
$text.Add_MouseDown({ $script:textMouseDowns += 1 })
$form.Add_MouseDown({ $script:formMouseDowns += 1 })
$form.Add_Shown({ [void][HarnessNative]::BringWindowToTop($form.Handle); [void][HarnessNative]::SetForegroundWindow($form.Handle); $form.Activate(); $text.Focus() })
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 150
$timer.Add_Tick({
  try {
    if (Test-Path $ControlFile) { $timer.Stop(); $form.Close(); return }
    if (-not $text.Focused) {
      [void][HarnessNative]::BringWindowToTop($form.Handle)
      [void][HarnessNative]::SetForegroundWindow($form.Handle)
      $form.Activate()
      [void]$text.Focus()
    }
    $tp = $text.PointToScreen((New-Object System.Drawing.Point(0, 0)))
    $bp = $button.PointToScreen((New-Object System.Drawing.Point(0, 0)))
    $state = [ordered]@{
      ready = $true
      text = $text.Text
      clicks = $script:clicks
      buttonText = $button.Text
      focused = $text.Focused
      textMouseDowns = $script:textMouseDowns
      formMouseDowns = $script:formMouseDowns
      cursor = @{ x = [System.Windows.Forms.Cursor]::Position.X; y = [System.Windows.Forms.Cursor]::Position.Y }
      formBounds = @{ x = $form.Bounds.X; y = $form.Bounds.Y; width = $form.Bounds.Width; height = $form.Bounds.Height }
      textbox = @{ x = $tp.X; y = $tp.Y; width = $text.Width; height = $text.Height }
      button = @{ x = $bp.X; y = $bp.Y; width = $button.Width; height = $button.Height }
    }
    [System.IO.File]::WriteAllText($StateFile, ($state | ConvertTo-Json -Compress))
  } catch { }
})
$timer.Start()
[void]$form.ShowDialog()
$timer.Dispose()
`;

fs.writeFileSync(harnessFile, harness, 'utf8');

function readState() {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; }
}

// patience scales with measured event-loop lag — patience is not the proven property
let SCALE = 1;
let scaleMeasuredAt = 0;
async function measureScale() {
  const start = process.hrtime.bigint();
  await delay(120);
  const lagMs = Number(process.hrtime.bigint() - start) / 1e6 - 120;
  SCALE = Math.min(3, Math.max(1, 1 + lagMs / 60));
}

async function waitFor(predicate, label, timeoutMs = 8000) {
  if (Date.now() - scaleMeasuredAt > 5000) { scaleMeasuredAt = Date.now(); await measureScale(); }
  const start = Date.now();
  while (Date.now() - start < timeoutMs * SCALE) {
    const state = readState();
    if (state && predicate(state)) return state;
    await delay(120);
  }
  throw new Error(`Timed out waiting for ${label}; lastState=${JSON.stringify(readState())}`);
}

const center = (box) => ({ x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) });
let harnessProcess = null;
let bridge = null;
let sessionId = null;

try {
  const caps = new DesktopBridge({ home }).capabilities();
  if (!caps.available) throw new Error(`Desktop bridge unavailable: ${caps.honesty}`);
  const anchorX = 120;
  const anchorY = 120;
  harnessProcess = spawn('powershell', [
    '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', harnessFile,
    '-StateFile', stateFile, '-ControlFile', controlFile, '-X', String(anchorX), '-Y', String(anchorY),
  ], { stdio: 'ignore' });

  const initial = await waitFor((s) => s.ready && s.textbox && s.button, 'test window readiness');
  await delay(500);
  bridge = new DesktopBridge({ home, router: useNeuralPlanner ? new ModelRouter({}) : null });
  const session = await bridge.start({ consentMinutes: 3, actionBudget: 12, inputBounds: { x: 100, y: 100, width: 450, height: 250 }, actor: 'desktop-proof' });
  sessionId = session.id;

  const initialInspection = await bridge.inspect(sessionId, { actor: 'desktop-proof', clip: session.inputBounds });
  const semanticButton = initialInspection.elements.find((el) => el.name === 'proof button' && el.clickable);
  const semanticEdit = initialInspection.elements.find((el) => el.editable);
  if (!semanticButton || !semanticEdit) throw new Error(`UI Automation did not expose the owned proof controls: ${JSON.stringify(initialInspection.elements)}`);
  if (Math.abs(semanticButton.center.x - center(initial.button).x) > 2 || Math.abs(semanticButton.center.y - center(initial.button).y) > 2) {
    throw new Error(`UI Automation button center mismatch: semantic=${JSON.stringify(semanticButton.center)} harness=${JSON.stringify(center(initial.button))}`);
  }

  let target = center(initial.textbox);
  await bridge.click(sessionId, { ...target, actor: 'desktop-proof' });
  await delay(250);
  await bridge.click(sessionId, { ...target, actor: 'desktop-proof' });
  await delay(250);
  await waitFor((s) => s.focused === true, 'textbox focus after real click');
  await bridge.type(sessionId, { text: 'VAUGHN', actor: 'desktop-proof' });
  await waitFor((s) => s.text === 'VAUGHN', 'typed text');

  await bridge.key(sessionId, { key: 'ctrl+a', actor: 'desktop-proof' });
  await delay(200);
  await bridge.type(sessionId, { text: 'PROOF', actor: 'desktop-proof' });
  const replaced = await waitFor((s) => s.text === 'PROOF', 'Ctrl+A replacement text');

  target = center(replaced.button);
  await delay(250);
  await bridge.click(sessionId, { ...target, actor: 'desktop-proof' });
  await delay(250);
  const clicked = await waitFor((s) => s.clicks >= 1, 'proof button click');
  if (clicked.buttonText !== 'proof clicked 1') throw new Error(`visible button feedback did not update: ${clicked.buttonText}`);
  const clickedInspection = await bridge.inspect(sessionId, { actor: 'desktop-proof', clip: session.inputBounds });
  if (!clickedInspection.elements.some((el) => el.name === 'proof clicked 1' && el.clickable)) {
    throw new Error(`UI Automation did not expose visible click feedback: ${JSON.stringify(clickedInspection.elements)}`);
  }

  const shot = await bridge.capture(sessionId, {
    actor: 'desktop-proof',
    clip: { x: clicked.textbox.x, y: clicked.textbox.y, width: 24, height: 12 },
  });
  if (!shot.dataBase64 || shot.width !== 24 || shot.height !== 12) throw new Error('Clipped pixel capture did not return the requested region');

  const clicksBeforeRun = readState()?.clicks || 0;
  const runOptions = {
    task: 'click the proof button inside the bounded harness and finish when the button feedback changes',
    maxSteps: useNeuralPlanner ? 4 : 3,
    stepDelayMs: useNeuralPlanner ? 150 : 100,
    assist: false,
  };
  if (useNeuralPlanner) {
    runOptions.model = neuralPlannerModel;
    runOptions.vision = false;
  } else {
    runOptions.planner = async (observation, { run: currentRun }) => {
      const state = readState();
      if ((state?.clicks || 0) > clicksBeforeRun) return { action: 'done', summary: 'proof button click observed by the autonomous desktop loop' };
      if (currentRun.steps.length === 0) {
        const targetControl = observation.elements.find((el) => el.clickable && /^proof/.test(el.name));
        if (!targetControl) throw new Error(`planner observation did not contain the semantic proof control: ${JSON.stringify(observation.elements)}`);
        return { action: 'click', ref: targetControl.ref };
      }
      return { action: 'done', summary: 'no second input needed' };
    };
  }
  const run = await bridge.runTask(sessionId, runOptions);
  if (run.status !== 'completed') throw new Error(`Autonomous bounded desktop loop did not complete: ${run.summary}; steps=${JSON.stringify(run.steps)}`);
  if ((readState()?.clicks || 0) <= clicksBeforeRun) throw new Error(`Autonomous bounded desktop loop did not produce a real button click; steps=${JSON.stringify(run.steps)}`);

  await bridge.stop(sessionId, { actor: 'desktop-proof' });
  fs.writeFileSync(controlFile, 'stop', 'utf8');
  await delay(400);

  console.log(JSON.stringify({
    ok: true,
    driver: caps.driver,
    inputBounds: session.inputBounds,
    textVerified: 'PROOF',
    buttonClicks: readState()?.clicks || clicked.clicks,
    autonomousLoop: { status: run.status, steps: run.steps.length, mode: useNeuralPlanner ? `neural:${neuralPlannerModel}` : 'controlled-planner' },
    clippedCapture: { width: shot.width, height: shot.height, bytes: shot.bytes, sha256: shot.sha256 },
    semanticControls: { initial: initialInspection.elements.length, afterClick: clickedInspection.elements.length, buttonFeedback: clicked.buttonText },
    honesty: 'Real OS input and Windows UI Automation semantics were verified only inside a temporary owned test window. Unrelated application control was not exercised.',
  }, null, 2));
} finally {
  try { if (sessionId && bridge) await bridge.stop(sessionId, { actor: 'desktop-proof-cleanup' }); } catch { }
  try { fs.writeFileSync(controlFile, 'stop', 'utf8'); } catch { }
  try { if (harnessProcess && !harnessProcess.killed) harnessProcess.kill(); } catch { }
  await delay(200);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { }
}
