import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newId, nowIso, sha256, truncate } from '../core/util.js';
import { buildStoredZip } from '../pocket/engine.js';
import { parseOperatorAction } from './visual-operator.js';
import { decodePng, encodePng, cropPixels } from './png.js';
import { findTemplateExact } from './template.js';

const MAX_DESKTOP_ACTIONS = 1200;
const MAX_DESKTOP_FRAMES = 120;
const DESKTOP_SENSITIVE_RE = /password|passcode|one[- ]time|otp|verification code|cvv|cvc|card number|ssn|social security|secret|token/i;

const POWERSHELL_BRIDGE = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$nativeSource = @'
using System;
using System.Runtime.InteropServices;
public struct UasInput {
  public uint type;
  public UasInputUnion U;
}
[StructLayout(LayoutKind.Explicit)]
public struct UasInputUnion {
  [FieldOffset(0)] public UasKeybdInput ki;
  [FieldOffset(0)] public UasMouseInput mi;
}
public struct UasMouseInput {
  public int dx;
  public int dy;
  public uint mouseData;
  public uint dwFlags;
  public uint time;
  public UIntPtr dwExtraInfo;
}
public struct UasKeybdInput {
  public ushort wVk;
  public ushort wScan;
  public uint dwFlags;
  public uint time;
  public UIntPtr dwExtraInfo;
}
public static class UasDesktopNative {
  private const uint INPUT_MOUSE = 0;
  private const uint INPUT_KEYBOARD = 1;
  private const uint MOUSEEVENTF_WHEEL = 0x0800;
  private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  private const uint KEYEVENTF_KEYUP = 0x0002;
  private const uint KEYEVENTF_UNICODE = 0x0004;
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool PrintWindow(System.IntPtr hwnd, System.IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(System.IntPtr hWnd, out UasRect lpRect);
  public struct UasRect { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll", SetLastError=true)] private static extern uint SendInput(uint nInputs, UasInput[] pInputs, int cbSize);
  private static UasInput KeyInput(ushort vk, ushort scan, uint flags) {
    UasInput input = new UasInput();
    input.type = INPUT_KEYBOARD;
    input.U.ki.wVk = vk;
    input.U.ki.wScan = scan;
    input.U.ki.dwFlags = flags;
    input.U.ki.time = 0;
    input.U.ki.dwExtraInfo = UIntPtr.Zero;
    return input;
  }
  private static UasInput MouseInput(int dx, int dy, uint flags, int data) {
    UasInput input = new UasInput();
    input.type = INPUT_MOUSE;
    input.U.mi.dx = dx;
    input.U.mi.dy = dy;
    input.U.mi.mouseData = unchecked((uint)data);
    input.U.mi.dwFlags = flags;
    input.U.mi.time = 0;
    input.U.mi.dwExtraInfo = UIntPtr.Zero;
    return input;
  }
  private static void Send(UasInput[] inputs) {
    uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(UasInput)));
    if (sent != inputs.Length) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "SendInput did not send every input event; sent=" + sent + " of " + inputs.Length + " error=" + Marshal.GetLastWin32Error());
  }
  public static void SendMouseMoveExact(int x, int y) {
    SetCursorPos(x, y);
  }
  public static void SendMouseWheel(int x, int y, int delta) {
    SetCursorPos(x, y);
    Send(new[] {
      MouseInput(0, 0, MOUSEEVENTF_WHEEL, delta),
    });
  }
  public static void SendMouseClick(int x, int y, uint downFlags, uint upFlags, int clickCount) {
    int count = System.Math.Max(1, System.Math.Min(2, clickCount));
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(60);
    for (int index = 0; index < count; index++) {
      Send(new[] { MouseInput(0, 0, downFlags, 0), MouseInput(0, 0, upFlags, 0) });
      if (index + 1 < count) System.Threading.Thread.Sleep(45);
    }
  }
  public static void SendMouseEvent(uint flags, int data) {
    mouse_event(flags, 0, 0, data, UIntPtr.Zero);
  }
  public static void SendVirtualKey(ushort vk, bool extended) {
    uint baseFlags = extended ? KEYEVENTF_EXTENDEDKEY : 0;
    keybd_event((byte)vk, 0, baseFlags, UIntPtr.Zero);
    keybd_event((byte)vk, 0, baseFlags | KEYEVENTF_KEYUP, UIntPtr.Zero);
  }
  public static void SendControlChord(ushort vk) {
    const ushort control = 0x11;
    keybd_event((byte)control, 0, 0, UIntPtr.Zero);
    keybd_event((byte)vk, 0, 0, UIntPtr.Zero);
    keybd_event((byte)vk, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    keybd_event((byte)control, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
  }
  public static void SendUnicodeText(string text) {
    var events = new System.Collections.Generic.List<UasInput>();
    foreach (char ch in text) {
      if (ch == '\r') continue;
      if (ch == '\n') {
        events.Add(KeyInput(0x0D, 0, 0));
        events.Add(KeyInput(0x0D, 0, KEYEVENTF_KEYUP));
        continue;
      }
      if (ch == '\t') {
        events.Add(KeyInput(0x09, 0, 0));
        events.Add(KeyInput(0x09, 0, KEYEVENTF_KEYUP));
        continue;
      }
      events.Add(KeyInput(0, ch, KEYEVENTF_UNICODE));
      events.Add(KeyInput(0, ch, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
    }
    if (events.Count > 0) Send(events.ToArray());
  }
}
'@
Add-Type -TypeDefinition $nativeSource -ReferencedAssemblies System.Windows.Forms,System.Drawing

function Send-Result($id, $ok, $data, $errorText) {
  $payload = [ordered]@{ id = $id; ok = $ok; data = $data; error = $errorText }
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress -Depth 8))
  [Console]::Out.Flush()
}

function Get-ScreenGeometry {
  $v = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $p = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  return [ordered]@{
    x = $v.X; y = $v.Y; width = $v.Width; height = $v.Height;
    primary = [ordered]@{ x = $p.X; y = $p.Y; width = $p.Width; height = $p.Height }
  }
}

function Capture-ScreenArea([int]$x, [int]$y, [int]$width, [int]$height) {
  $width = [Math]::Max(1, [Math]::Min(7680, $width))
  $height = [Math]::Max(1, [Math]::Min(4320, $height))
  $bitmap = New-Object System.Drawing.Bitmap $width, $height
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $stream = New-Object System.IO.MemoryStream
  try {
    $graphics.CopyFromScreen($x, $y, 0, 0, $bitmap.Size)
    $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    return [ordered]@{
      x = $x; y = $y; width = $width; height = $height;
      mimeType = 'image/png';
      dataBase64 = [Convert]::ToBase64String($stream.ToArray())
    }
  } finally {
    $stream.Dispose(); $graphics.Dispose(); $bitmap.Dispose()
  }
}

function Capture-VirtualScreen {
  $v = [System.Windows.Forms.SystemInformation]::VirtualScreen
  return Capture-ScreenArea $v.X $v.Y $v.Width $v.Height
}

# Per-window capture through PrintWindow - the window renders into the bitmap regardless of
# z-order, so occlusion by other windows cannot corrupt the pixels. PW_RENDERFULLCONTENT (2)
# asks for the full content including composition visuals. Honest boundary: hardware-accelerated
# or DirectComposition content can render incomplete - the caller verifies content against
# independent ground truth rather than trusting coverage blindly.
function Capture-WindowArea([long]$handleValue) {
  $hwnd = [System.IntPtr]::new($handleValue)
  $rect = New-Object UasDesktopNative+UasRect
  if (-not [UasDesktopNative]::GetWindowRect($hwnd, [ref]$rect)) { throw "GetWindowRect failed for handle $handleValue" }
  $width = [Math]::Max(1, $rect.Right - $rect.Left)
  $height = [Math]::Max(1, $rect.Bottom - $rect.Top)
  if ($width -gt 7680 -or $height -gt 4320) { throw ("window dimensions " + $width + "x" + $height + " exceed capture bounds") }
  $bitmap = New-Object System.Drawing.Bitmap $width, $height
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $stream = New-Object System.IO.MemoryStream
  try {
    $hdc = $graphics.GetHdc()
    try {
      $printed = [UasDesktopNative]::PrintWindow($hwnd, $hdc, 2)
    } finally {
      $graphics.ReleaseHdc($hdc)
    }
    if (-not $printed) { throw "PrintWindow failed for handle $handleValue - window may be invalid" }
    $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    return [ordered]@{
      x = $rect.Left; y = $rect.Top; width = $width; height = $height;
      mimeType = 'image/png';
      windowHandle = $handleValue;
      occlusionImmune = $true;
      dataBase64 = [Convert]::ToBase64String($stream.ToArray())
    }
  } finally {
    $stream.Dispose(); $graphics.Dispose(); $bitmap.Dispose()
  }
}

function Escape-SendKeysText([string]$text) {
  $sb = New-Object System.Text.StringBuilder
  foreach ($ch in $text.ToCharArray()) {
    $s = [string]$ch
    if ('+^%~()[]{}'.Contains($s)) { [void]$sb.Append('{').Append($s).Append('}') }
    elseif ([int][char]$s -eq 13) { }
    elseif ([int][char]$s -eq 10) { [void]$sb.Append('{ENTER}') }
    else { [void]$sb.Append($s) }
  }
  return $sb.ToString()
}

function Send-DesktopKey([string]$key) {
  switch -Regex ($key.ToLowerInvariant()) {
    '^enter$' { [UasDesktopNative]::SendVirtualKey(0x0D, $false); return }
    '^escape$|^esc$' { [UasDesktopNative]::SendVirtualKey(0x1B, $false); return }
    '^tab$' { [UasDesktopNative]::SendVirtualKey(0x09, $false); return }
    '^backspace$' { [UasDesktopNative]::SendVirtualKey(0x08, $false); return }
    '^delete$' { [UasDesktopNative]::SendVirtualKey(0x2E, $true); return }
    '^up$|^arrowup$' { [UasDesktopNative]::SendVirtualKey(0x26, $true); return }
    '^down$|^arrowdown$' { [UasDesktopNative]::SendVirtualKey(0x28, $true); return }
    '^left$|^arrowleft$' { [UasDesktopNative]::SendVirtualKey(0x25, $true); return }
    '^right$|^arrowright$' { [UasDesktopNative]::SendVirtualKey(0x27, $true); return }
    '^home$' { [UasDesktopNative]::SendVirtualKey(0x24, $true); return }
    '^end$' { [UasDesktopNative]::SendVirtualKey(0x23, $true); return }
    '^pageup$' { [UasDesktopNative]::SendVirtualKey(0x21, $true); return }
    '^pagedown$' { [UasDesktopNative]::SendVirtualKey(0x22, $true); return }
    '^ctrl\+a$' { [UasDesktopNative]::SendControlChord(0x41); return }
    '^ctrl\+c$' { [UasDesktopNative]::SendControlChord(0x43); return }
    '^ctrl\+v$' { [UasDesktopNative]::SendControlChord(0x56); return }
    '^ctrl\+x$' { [UasDesktopNative]::SendControlChord(0x58); return }
    '^ctrl\+z$' { [UasDesktopNative]::SendControlChord(0x5A); return }
    '^ctrl\+y$' { [UasDesktopNative]::SendControlChord(0x59); return }
    default {
      if ($key.Length -eq 1) { [UasDesktopNative]::SendUnicodeText($key); return }
      if ($key -match '^f([1-9]|1[0-2])$') {
        $n = [int]$Matches[1]
        [UasDesktopNative]::SendVirtualKey([uint16](0x70 + $n - 1), $false)
        return
      }
      throw "unsupported key $key"
    }
  }
}

function Get-DesktopAutomationInspection([int]$x, [int]$y, [int]$width, [int]$height) {
  if ($width -lt 1 -or $height -lt 1) {
    $v = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $x = $v.X; $y = $v.Y; $width = $v.Width; $height = $v.Height
  }
  $centerX = $x + [int]($width / 2)
  $centerY = $y + [int]($height / 2)
  $point = New-Object System.Windows.Point($centerX, $centerY)
  $hit = $null
  try { $hit = [System.Windows.Automation.AutomationElement]::FromPoint($point) } catch { $hit = $null }
  $root = $hit
  if ($null -ne $hit) {
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $cur = $hit
    while ($null -ne $cur -and $cur.Current.ControlType -ne [System.Windows.Automation.ControlType]::Window) {
      $parent = $walker.GetParent($cur)
      if ($null -eq $parent -or $parent -eq [System.Windows.Automation.AutomationElement]::RootElement) { break }
      $cur = $parent
    }
    if ($null -ne $cur) { $root = $cur }
  }
  if ($null -eq $root) { $root = [System.Windows.Automation.AutomationElement]::RootElement }
  $types = @(
    [System.Windows.Automation.ControlType]::Button,
    [System.Windows.Automation.ControlType]::Edit,
    [System.Windows.Automation.ControlType]::Text,
    [System.Windows.Automation.ControlType]::Hyperlink,
    [System.Windows.Automation.ControlType]::MenuItem,
    [System.Windows.Automation.ControlType]::ListItem,
    [System.Windows.Automation.ControlType]::ComboBox,
    [System.Windows.Automation.ControlType]::CheckBox,
    [System.Windows.Automation.ControlType]::RadioButton,
    [System.Windows.Automation.ControlType]::TabItem,
    [System.Windows.Automation.ControlType]::Document,
    [System.Windows.Automation.ControlType]::Pane
  )
  $conds = @()
  foreach ($controlType in $types) { $conds += New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $controlType) }
  $condition = New-Object System.Windows.Automation.OrCondition($conds)
  $found = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
  $items = New-Object System.Collections.Generic.List[object]
  $limit = [Math]::Min(500, $found.Count)
  for ($i = 0; $i -lt $limit; $i++) {
    $el = $found.Item($i)
    try {
      $r = $el.Current.BoundingRectangle
      $ex = [int]$r.X; $ey = [int]$r.Y; $ew = [int]$r.Width; $eh = [int]$r.Height
      if ($ew -lt 1 -or $eh -lt 1) { continue }
      if (-not (($ex -lt ($x + $width)) -and (($ex + $ew) -gt $x) -and ($ey -lt ($y + $height)) -and (($ey + $eh) -gt $y))) { continue }
      $name = [string]$el.Current.Name
      $value = ''
      $hasValue = $false
      $isReadOnly = $true
      try {
        $pattern = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        if ($null -ne $pattern) {
          $hasValue = $true
          $value = [string]$pattern.Current.Value
          $isReadOnly = [bool]$pattern.Current.IsReadOnly
        }
      } catch { $value = '' }
      $items.Add([ordered]@{
        name = $name
        controlType = [string]$el.Current.ControlType.ProgrammaticName
        automationId = [string]$el.Current.AutomationId
        className = [string]$el.Current.ClassName
        rect = [ordered]@{ x = $ex; y = $ey; width = $ew; height = $eh }
        enabled = [bool]$el.Current.IsEnabled
        offscreen = [bool]$el.Current.IsOffscreen
        value = $value
        hasValue = $hasValue
        isReadOnly = $isReadOnly
      }) | Out-Null
      if ($items.Count -ge 160) { break }
    } catch { }
  }
  $rootRect = $null
  try {
    $rr = $root.Current.BoundingRectangle
    $rootRect = [ordered]@{ x = [int]$rr.X; y = [int]$rr.Y; width = [int]$rr.Width; height = [int]$rr.Height }
  } catch { }
  return [ordered]@{
    clip = [ordered]@{ x = $x; y = $y; width = $width; height = $height }
    point = [ordered]@{ x = $centerX; y = $centerY }
    rootName = if ($null -ne $root) { [string]$root.Current.Name } else { '' }
    rootRect = $rootRect
    count = $items.Count
    elements = $items
  }
}

function Get-Sha256Hex($bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hashBytes = $sha.ComputeHash($bytes)
    $sb = New-Object System.Text.StringBuilder
    foreach ($b in $hashBytes) { [void]$sb.Append($b.ToString('x2')) }
    return $sb.ToString()
  } finally { $sha.Dispose() }
}

function Write-ClipboardImage([string]$pngBase64) {
  # clipboard write replaces whatever the clipboard held - the bridge budgets and records it
  # as a mutation. the PNG registered format carries the exact written bytes; the Bitmap copy
  # serves applications that paste a bitmap. contention retry: the clipboard is a shared
  # resource and other processes may hold it open briefly.
  $pngBytes = [Convert]::FromBase64String($pngBase64)
  if ($pngBytes.Length -lt 8 -or $pngBytes.Length -gt 8388608) { throw "clipboard image png must be 8..8388608 bytes, got $($pngBytes.Length)" }
  $decodeStream = New-Object System.IO.MemoryStream(,$pngBytes)
  $bmp = $null
  try {
    $bmp = New-Object System.Drawing.Bitmap($decodeStream)
  } catch {
    throw "clipboard image png did not decode as an image: $($_.Exception.Message)"
  }
  if ($bmp.Width -lt 1 -or $bmp.Width -gt 7680 -or $bmp.Height -lt 1 -or $bmp.Height -gt 4320) { throw "clipboard image dimensions out of range: $($bmp.Width)x$($bmp.Height)" }
  $dataObj = New-Object System.Windows.Forms.DataObject
  $dataObj.SetData('PNG', $false, (New-Object System.IO.MemoryStream(,$pngBytes)))
  $dataObj.SetImage($bmp)
  $written = $false
  $lastError = ''
  for ($i = 0; $i -lt 12 -and -not $written; $i++) {
    try { [System.Windows.Forms.Clipboard]::SetDataObject($dataObj, $true); $written = $true } catch { $lastError = $_.Exception.Message; Start-Sleep -Milliseconds 70 }
  }
  if (-not $written) { throw "clipboard busy after retries: $lastError" }
  $result = [ordered]@{
    written = $true
    bytes = $pngBytes.Length
    width = $bmp.Width
    height = $bmp.Height
    sha256 = (Get-Sha256Hex $pngBytes)
  }
  $bmp.Dispose()
  $decodeStream.Dispose()
  return $result
}

function Read-ClipboardImage {
  # pngExact=true means the bytes ARE the exact PNG clipboard-format bytes as written.
  # when only a bitmap is present the pixels are converted through System.Drawing, which
  # is honest non-exactness and flagged converted=true.
  $result = [ordered]@{ hasImage = $false; pngExact = $false; converted = $false; formats = @() }
  $dataObj = $null
  for ($i = 0; $i -lt 8 -and $dataObj -eq $null; $i++) {
    try { $dataObj = [System.Windows.Forms.Clipboard]::GetDataObject() } catch { Start-Sleep -Milliseconds 60 }
  }
  if ($dataObj -ne $null) { $result.formats = @($dataObj.GetFormats()) }
  $pngData = $null
  for ($i = 0; $i -lt 8 -and $pngData -eq $null; $i++) {
    try { $pngData = [System.Windows.Forms.Clipboard]::GetData('PNG') } catch { Start-Sleep -Milliseconds 60 }
  }
  if ($pngData -ne $null) {
    $bytes = $pngData.ToArray()
    $result.hasImage = $true
    $result.pngExact = $true
    $result.pngBase64 = [Convert]::ToBase64String($bytes)
    $result.sha256 = (Get-Sha256Hex $bytes)
    $result.bytes = $bytes.Length
    return $result
  }
  $img = $null
  for ($i = 0; $i -lt 8 -and $img -eq $null; $i++) {
    try { $img = [System.Windows.Forms.Clipboard]::GetImage() } catch { Start-Sleep -Milliseconds 60 }
  }
  if ($img -ne $null) {
    $stream = New-Object System.IO.MemoryStream
    try {
      $img.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
      $bytes = $stream.ToArray()
      $result.hasImage = $true
      $result.pngExact = $false
      $result.converted = $true
      $result.width = $img.Width
      $result.height = $img.Height
      $result.pngBase64 = [Convert]::ToBase64String($bytes)
      $result.sha256 = (Get-Sha256Hex $bytes)
      $result.bytes = $bytes.Length
    } finally { $stream.Dispose(); $img.Dispose() }
    return $result
  }
  return $result
}

function Invoke-DesktopRequest($req) {
  switch ($req.type) {
    'ready' { return [ordered]@{ ready = $true; screen = (Get-ScreenGeometry) } }
    'screen_size' { return Get-ScreenGeometry }
    'capture' {
      if ($req.width -and $req.height) { return Capture-ScreenArea ([int]$req.x) ([int]$req.y) ([int]$req.width) ([int]$req.height) }
      return Capture-VirtualScreen
    }
    'capture-window' {
      return Capture-WindowArea ([long]$req.handle)
    }
    'move' {
      [UasDesktopNative]::SendMouseMoveExact([int]$req.x, [int]$req.y)
      return [ordered]@{ x = [int]$req.x; y = [int]$req.y }
    }
    'click' {
      $button = [string]$req.button
      if ($button -eq 'right') { $down = 0x0008; $up = 0x0010 }
      elseif ($button -eq 'middle') { $down = 0x0020; $up = 0x0040 }
      else { $down = 0x0002; $up = 0x0004 }
      $count = [int]$req.clickCount
      [UasDesktopNative]::SendMouseClick([int]$req.x, [int]$req.y, [uint32]$down, [uint32]$up, $count)
      return [ordered]@{ x = [int]$req.x; y = [int]$req.y; button = $button; clickCount = $count }
    }
    'type' {
      [UasDesktopNative]::SendUnicodeText([string]$req.text)
      return [ordered]@{ length = ([string]$req.text).Length }
    }
    'key' {
      Send-DesktopKey ([string]$req.key)
      return [ordered]@{ key = [string]$req.key }
    }
    'scroll' {
      $delta = [int]$req.dy
      [UasDesktopNative]::SendMouseWheel([int]$req.x, [int]$req.y, $delta)
      return [ordered]@{ x = [int]$req.x; y = [int]$req.y; dy = $delta }
    }
    'inspect' {
      return Get-DesktopAutomationInspection ([int]$req.x) ([int]$req.y) ([int]$req.width) ([int]$req.height)
    }
    'clipboard-write-image' {
      return Write-ClipboardImage ([string]$req.pngBase64)
    }
    'clipboard-read-image' {
      return Read-ClipboardImage
    }
    default { throw "unknown desktop bridge request $($req.type)" }
  }
}

while (($line = [Console]::In.ReadLine()) -ne $null) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $requestId = ''
  try {
    $req = $line | ConvertFrom-Json
    $requestId = [string]$req.id
    $data = Invoke-DesktopRequest $req
    Send-Result $requestId $true $data $null
  } catch {
    Send-Result $requestId $false $null $_.Exception.Message
  }
}
`;

function powershellExecutable() {
  if (process.platform !== 'win32') return null;
  return process.env.UAS_POWERSHELL || 'powershell.exe';
}

function normalizeInputBounds(value) {
  if (value == null) return null;
  const bounds = {
    x: Math.round(Number(value.x)),
    y: Math.round(Number(value.y)),
    width: Math.round(Number(value.width)),
    height: Math.round(Number(value.height)),
  };
  if (!Number.isFinite(bounds.x) || !Number.isFinite(bounds.y) || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height) || bounds.width < 1 || bounds.height < 1) {
    throw new Error('inputBounds requires finite x/y and positive width/height');
  }
  if (bounds.width > 7680 || bounds.height > 4320) throw new Error('inputBounds is larger than the supported virtual desktop');
  return bounds;
}

class PowerShellDesktopDriver {
  constructor({ workDir }) {
    this.workDir = workDir;
    this.scriptPath = path.join(workDir, 'desktop-bridge.ps1');
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
  }

  async start() {
    if (process.platform !== 'win32') throw new Error('Desktop bridge v1 is Windows-only because it uses PowerShell, System.Windows.Forms, System.Drawing, and user32 SendInput-compatible mouse control');
    fs.mkdirSync(this.workDir, { recursive: true });
    fs.writeFileSync(this.scriptPath, POWERSHELL_BRIDGE, 'utf8');
    this.proc = spawn(powershellExecutable(), [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', this.scriptPath,
    ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stderr.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this.#onStdout(chunk));
    this.proc.stderr.on('data', (chunk) => { this.stderr = truncate(this.stderr + chunk, 4000); });
    this.proc.on('exit', (code) => this.#failAll(new Error(`desktop bridge exited with code ${code}`)));
    this.proc.on('error', (error) => this.#failAll(error));
    const ready = await this.request('ready', {}, 10000);
    return ready;
  }

  #onStdout(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const pending = this.pending.get(String(msg.id));
      if (!pending) continue;
      this.pending.delete(String(msg.id));
      clearTimeout(pending.timer);
      if (msg.ok) pending.resolve(msg.data);
      else pending.reject(new Error(msg.error || 'desktop bridge request failed'));
    }
  }

  #failAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(type, params = {}, timeoutMs = 10000) {
    if (!this.proc || this.proc.killed) return Promise.reject(new Error('desktop bridge is not running'));
    const id = `d${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`desktop bridge request timed out: ${type}${this.stderr ? `; stderr: ${this.stderr}` : ''}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify({ id, type, ...params })}\n`, (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  async stop() {
    if (!this.proc) return;
    try { this.proc.stdin.end(); } catch { /* ignore */ }
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (!this.proc.killed) {
      try { this.proc.kill(); } catch { /* ignore */ }
    }
    this.proc = null;
  }
}

function desktopTokenSet(text) {
  const stop = new Set(['the', 'a', 'an', 'and', 'then', 'please', 'large', 'small', 'visible', 'current', 'real', 'inside', 'in', 'on', 'of', 'to', 'it', 'when', 'finish', 'done', 'complete', 'after', 'you', 'your']);
  return new Set(String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(/\s+/).filter((token) => token && token.length > 1 && !stop.has(token)));
}

export function deterministicDesktopSingleActionCompletion(task, planned, result) {
  if (!planned || planned.action !== 'click' || result?.ok === false) return null;
  const rawTask = String(task || '').trim();
  let firstEnd = rawTask.length;
  for (const terminator of ['.', '!', String.fromCharCode(10)]) {
    const index = rawTask.indexOf(terminator);
    if (index >= 0 && index < firstEnd) firstEnd = index;
  }
  const lower = rawTask.slice(0, firstEnd).toLowerCase().trim();
  const prefixes = ['please click the ', 'please click ', 'click the ', 'click ', 'please press the ', 'please press ', 'press the ', 'press '];
  const prefix = prefixes.find((candidate) => lower.startsWith(candidate));
  if (!prefix) return null;
  const words = desktopTokenSet(lower);
  const otherActions = ['type', 'write', 'open', 'launch', 'scroll', 'drag', 'copy', 'paste', 'save', 'delete', 'close', 'navigate', 'double'];
  if (lower.includes('enter text') || otherActions.some((word) => words.has(word))) return null;
  let targetPhrase = lower.slice(prefix.length).trim();
  for (const marker of [', then finish', ' then finish', ', then complete', ' then complete', ', and finish', ' and finish', ' finish', ' complete']) {
    const index = targetPhrase.indexOf(marker);
    if (index >= 0) targetPhrase = targetPhrase.slice(0, index);
  }
  while (targetPhrase.endsWith(',') || targetPhrase.endsWith(' ')) targetPhrase = targetPhrase.slice(0, -1);
  const targetTokens = desktopTokenSet(targetPhrase);
  if (!targetTokens.size) return null;
  const targetName = String(result?.detail?.name || '').trim();
  if (!targetName) return null;
  const nameTokens = desktopTokenSet(targetName);
  const overlap = [...targetTokens].filter((token) => nameTokens.has(token));
  const distinctive = overlap.filter((token) => !['button', 'window', 'control', 'field', 'input'].includes(token) && token.length >= 4);
  if (!distinctive.length) return null;
  return {
    summary: `semantic click input injected at "${targetName}"`,
    verifier: 'deterministic-semantic-click-input',
    target: targetName,
  };
}

export class DesktopBridge {
  constructor({ home, router = null, ledger = null, bus = null } = {}) {
    if (!home) throw new Error('DesktopBridge requires a home directory');
    this.home = home;
    this.router = router;
    this.ledger = ledger;
    this.bus = bus;
    this.rootDir = path.join(home, 'desktop-control');
    this.sessions = new Map();
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  capabilities() {
    const available = process.platform === 'win32' && Boolean(powershellExecutable());
    return {
      available,
      platform: process.platform,
      driver: available ? 'windows-powershell-user32' : null,
      realDesktopPixels: available,
      realDesktopInput: available,
      multiMonitor: 'virtual-screen-capture; absolute virtual coordinates',
      honesty: 'Windows desktop capture/input is real when available. It is not yet implemented for macOS or Linux. Content-aware payment/credential detection is weaker than the managed browser lane, so desktop input remains time-, budget-, and optionally screen-region-bounded.',
    };
  }

  publicSession(session) {
    return {
      id: session.id,
      status: session.status,
      createdAt: session.createdAt,
      closedAt: session.closedAt || null,
      screen: session.screen,
      inputBounds: session.inputBounds || null,
      consentExpiresAt: session.consentExpiresAt,
      interactionBudget: session.interactionBudget,
      interactionUsed: session.interactionUsed,
      actions: session.actions.slice(-100),
      frames: session.frames.slice(-30),
      runs: (session.runs || []).map((run) => ({ ...run, steps: run.steps.slice(-30) })),
      running: Boolean(session.running),
      elementCount: session.elements?.size || 0,
      lastError: session.lastError || null,
    };
  }

  list() {
    return [...this.sessions.values()].map((session) => this.publicSession(session));
  }

  get(sessionId) {
    const session = this.sessions.get(sessionId);
    return session ? this.publicSession(session) : null;
  }

  #session(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Desktop control session not found: ${sessionId}`);
    return session;
  }

  #live(sessionId) {
    const session = this.#session(sessionId);
    if (session.status !== 'running') throw new Error(`Desktop control session is ${session.status}`);
    return session;
  }

  #record(session, action, detail = {}, { actor = 'operator', ok = true } = {}) {
    const entry = {
      seq: session.actions.length + 1,
      id: newId('dact'),
      ts: nowIso(),
      actor,
      action,
      ok,
      detail,
    };
    session.actions.push(entry);
    if (session.actions.length > MAX_DESKTOP_ACTIONS) session.actions.splice(0, session.actions.length - MAX_DESKTOP_ACTIONS);
    this.bus?.publish('desktop.action', { sessionId: session.id, entry });
    return entry;
  }

  #requireConsent(session) {
    if (Date.parse(session.consentExpiresAt) <= Date.now()) throw new Error('Desktop control consent expired. Renew it with explicit approval.');
    if (session.interactionUsed >= session.interactionBudget) throw new Error(`Desktop interaction budget exhausted (${session.interactionBudget}). Renew consent to continue.`);
  }

  #consume(session) {
    this.#requireConsent(session);
    session.interactionUsed += 1;
  }

  async start(opts = {}) {
    if (!this.capabilities().available) throw new Error('Real desktop control is currently available only on Windows');
    const active = [...this.sessions.values()].find((session) => session.status === 'running');
    if (active) throw new Error(`Desktop control session ${active.id} is already active; stop it before starting another`);
    const id = newId('desk');
    const sessionDir = path.join(this.rootDir, id);
    fs.mkdirSync(path.join(sessionDir, 'frames'), { recursive: true });
    const driver = new PowerShellDesktopDriver({ workDir: sessionDir });
    const session = {
      id,
      status: 'starting',
      driver,
      sessionDir,
      createdAt: nowIso(),
      screen: null,
      inputBounds: normalizeInputBounds(opts.inputBounds || opts.bounds || null),
      consentExpiresAt: new Date(Date.now() + Math.max(5, Math.min(120, Number(opts.consentMinutes) || 20)) * 60000).toISOString(),
      interactionBudget: Math.max(5, Math.min(300, Number(opts.actionBudget) || 80)),
      interactionUsed: 0,
      actions: [],
      frames: [],
      runs: [],
      elements: new Map(),
      lastInspection: null,
      running: false,
      nextFrameSeq: 1,
    };
    this.sessions.set(id, session);
    try {
      const ready = await driver.start();
      session.screen = ready.screen;
      session.status = 'running';
      this.#record(session, 'start', { screen: session.screen, inputBounds: session.inputBounds, consentExpiresAt: session.consentExpiresAt, interactionBudget: session.interactionBudget });
      this.ledger?.append('desktop.start', { sessionId: id, screen: session.screen, interactionBudget: session.interactionBudget }, 'desktop');
      return this.publicSession(session);
    } catch (error) {
      session.status = 'error';
      session.lastError = error.message;
      await driver.stop().catch(() => null);
      throw error;
    }
  }

  renewConsent(sessionId, { minutes = 20, actionBudget = 80 } = {}) {
    const session = this.#session(sessionId);
    session.consentExpiresAt = new Date(Date.now() + Math.max(5, Math.min(120, Number(minutes) || 20)) * 60000).toISOString();
    session.interactionBudget = Math.max(5, Math.min(300, Number(actionBudget) || 80));
    session.interactionUsed = 0;
    this.#record(session, 'renew_consent', { consentExpiresAt: session.consentExpiresAt, interactionBudget: session.interactionBudget });
    this.ledger?.append('desktop.renew_consent', { sessionId, consentExpiresAt: session.consentExpiresAt }, 'desktop');
    return this.publicSession(session);
  }

  async capture(sessionId, { actor = 'operator', clip = null, windowHandle = null } = {}) {
    const session = this.#live(sessionId);
    const effectiveClip = clip || session.inputBounds || null;
    const normalizedClip = effectiveClip ? normalizeInputBounds(effectiveClip) : null;
    const captureParams = {};
    if (normalizedClip) {
      captureParams.x = normalizedClip.x;
      captureParams.y = normalizedClip.y;
      captureParams.width = normalizedClip.width;
      captureParams.height = normalizedClip.height;
    }
    let capture;
    if (windowHandle) {
      // occlusion-immune per-window capture — pixels render regardless of z-order
      capture = await session.driver.request('capture-window', { handle: windowHandle }, 12000);
    } else {
      capture = await session.driver.request('capture', captureParams, 12000);
    }
    const buffer = Buffer.from(capture.dataBase64, 'base64');
    const seq = session.nextFrameSeq++;
    const fileName = `desktop-${String(seq).padStart(4, '0')}.png`;
    const filePath = path.join(session.sessionDir, 'frames', fileName);
    fs.writeFileSync(filePath, buffer);
    const frame = {
      seq,
      file: path.relative(this.rootDir, filePath),
      bytes: buffer.length,
      sha256: sha256(buffer),
      width: capture.width,
      height: capture.height,
      x: capture.x,
      y: capture.y,
      ts: nowIso(),
    };
    session.frames.push(frame);
    if (session.frames.length > MAX_DESKTOP_FRAMES) {
      const removed = session.frames.splice(0, session.frames.length - MAX_DESKTOP_FRAMES);
      for (const oldFrame of removed) {
        try { fs.rmSync(path.join(this.rootDir, oldFrame.file), { force: true }); } catch { /* ignore */ }
      }
    }
    this.#record(session, 'capture', { sha256: frame.sha256, bytes: frame.bytes, width: frame.width, height: frame.height }, { actor });
    return { sessionId, ...capture, sha256: frame.sha256, bytes: frame.bytes, frame };
  }

  /**
   * Pixel-exact template recognition — the goal's "to the pixel" brick. Observation only:
   * a fresh capture is decoded exactly and scanned for byte-equal occurrences of the
   * template. Positions come back in ABSOLUTE screen coordinates (capture origin added by
   * exact integer arithmetic) in deterministic row-major scan order. No scoring, no
   * tolerance — rendering variation is honestly not recognition.
   */
  async findTemplate(sessionId, { templateBase64, actor = 'operator', clip = null, maxMatches = 64, windowHandle = null } = {}) {
    const session = this.#live(sessionId);
    if (typeof templateBase64 !== 'string' || !templateBase64) throw new Error('findTemplate requires templateBase64 — a PNG encoded exact template');
    const template = decodePng(Buffer.from(templateBase64, 'base64'));
    const capture = await this.capture(sessionId, { actor, clip, windowHandle });
    const frame = decodePng(Buffer.from(capture.dataBase64, 'base64'));
    const matches = findTemplateExact(frame, template);
    const originX = capture.x || 0;
    const originY = capture.y || 0;
    const absolute = matches.slice(0, maxMatches).map((m) => ({ x: m.x + originX, y: m.y + originY }));
    this.#record(session, 'find-template', {
      templateSha256: sha256(Buffer.from(templateBase64, 'base64')), templateWidth: template.width, templateHeight: template.height,
      matches: absolute.length, totalMatches: matches.length, captureSha256: capture.sha256,
    }, { actor });
    return {
      sessionId,
      matches: absolute,
      totalMatches: matches.length,
      truncated: matches.length > absolute.length,
      template: { width: template.width, height: template.height },
      capture: { sha256: capture.sha256, x: originX, y: originY, width: frame.width, height: frame.height },
      exactness: 'pixel byte-equality — no scoring, no tolerance; rendering variation is honestly not recognition',
    };
  }

  /**
   * Exact template preparation — crop a screen region into a reusable exact PNG template.
   * Integer-index copy, no interpolation anywhere; the output round-trips byte-exactly
   * through the codec (verification-enforced).
   */
  async cropCapture(sessionId, { x, y, width, height, actor = 'operator', clip = null, windowHandle = null } = {}) {
    const session = this.#live(sessionId);
    for (const [k, v] of Object.entries({ x, y, width, height })) {
      if (!Number.isInteger(v)) throw new Error(`cropCapture ${k} must be an exact integer, got ${v}`);
    }
    const capture = await this.capture(sessionId, { actor, clip, windowHandle });
    const frame = decodePng(Buffer.from(capture.dataBase64, 'base64'));
    // absolute screen coordinates -> frame-local exact integer arithmetic
    const originX = capture.x || 0;
    const originY = capture.y || 0;
    const cropped = cropPixels(frame, { x: x - originX, y: y - originY, width, height });
    const png = encodePng(cropped);
    const roundtrip = decodePng(png);
    if (!roundtrip.pixels.equals(cropped.pixels)) throw new Error('codec roundtrip broken — refusing to emit an inexact template');
    this.#record(session, 'crop-capture', { x, y, width, height, templateSha256: sha256(png), captureSha256: capture.sha256 }, { actor });
    return {
      sessionId,
      templateBase64: png.toString('base64'),
      templateSha256: sha256(png),
      width, height,
      capture: { sha256: capture.sha256, x: originX, y: originY },
    };
  }

  /**
   * Template-grounded interaction — the closed visual loop: recognize exactly, then manipulate
   * at the recognized pixel. The refusal contract is structural, never advisory:
   *   - zero matches refuse — acting blind is the catastrophic failure class of visual automation
   *   - multiple matches refuse unless matchIndex is explicit — ambiguity is disclosed, never
   *     silently resolved by picking the first hit
   *   - refusals happen BEFORE input, so a refused act never consumes interaction budget
   * Click point exactness: the match center, x + floor(width/2), y + floor(height/2) — integer
   * arithmetic, no rounding ambiguity. The input itself flows through the same consent/budget
   * path as every other injection. Honest domain boundary: between capture and click the
   * composited screen can change — recognition is a point-in-time fact, and with screen-composition
   * capture an occluding window at that pixel receives the click instead. windowHandle capture
   * proves content regardless of z-order but does not move the input target: clicks are global
   * screen coordinates by OS construction.
   */
  async actOnTemplate(sessionId, { templateBase64, actor = 'operator', clip = null, windowHandle = null, matchIndex = null, button = 'left', double = false, maxMatches = 64 } = {}) {
    const session = this.#live(sessionId);
    if (!['left', 'right', 'middle'].includes(button)) throw new Error('button must be left, right, or middle');
    const found = await this.findTemplate(sessionId, { templateBase64, actor, clip, windowHandle, maxMatches });
    if (found.totalMatches === 0) {
      this.#record(session, 'act-on-template-refused', { reason: 'zero-matches', templateSha256: sha256(Buffer.from(templateBase64, 'base64')) }, { actor, ok: false });
      throw new Error('act-on-template refuses: zero exact matches — never acting blind');
    }
    let match;
    if (matchIndex === null || matchIndex === undefined) {
      if (found.totalMatches !== 1) {
        this.#record(session, 'act-on-template-refused', { reason: 'ambiguous-matches', totalMatches: found.totalMatches, templateSha256: sha256(Buffer.from(templateBase64, 'base64')) }, { actor, ok: false });
        throw new Error(`act-on-template refuses: ${found.totalMatches} exact matches — ambiguity disclosed; pass matchIndex explicitly or make the template more specific`);
      }
      match = found.matches[0];
    } else {
      if (!Number.isInteger(matchIndex) || matchIndex < 0 || matchIndex >= found.matches.length) {
        throw new Error(`matchIndex ${matchIndex} out of range — ${found.matches.length} matches returned in scan order`);
      }
      match = found.matches[matchIndex];
    }
    // exact integer center arithmetic — documented convention, no rounding ambiguity
    const cx = match.x + Math.floor(found.template.width / 2);
    const cy = match.y + Math.floor(found.template.height / 2);
    const result = await this.click(sessionId, { x: cx, y: cy, button, double, actor });
    this.#record(session, 'act-on-template', {
      match, click: { x: cx, y: cy }, templateWidth: found.template.width, templateHeight: found.template.height,
      totalMatches: found.totalMatches, matchIndex: matchIndex ?? 0,
    }, { actor });
    return {
      ...result,
      match,
      click: { x: cx, y: cy },
      template: found.template,
      totalMatches: found.totalMatches,
      exactness: 'recognition byte-exact; click point exact integer match-center; input through the standard consent/budget path',
    };
  }

  async clipboardWriteImage(sessionId, { pngBase64, actor = 'operator' } = {}) {
    const value = String(pngBase64 || '');
    if (!value) throw new Error('clipboard write requires pngBase64 — the exact PNG bytes to place on the clipboard');
    const decoded = decodePng(Buffer.from(value, 'base64'));
    if (decoded.width < 1 || decoded.width > 7680 || decoded.height < 1 || decoded.height > 4320) {
      throw new Error(`clipboard image dimensions out of range: ${decoded.width}x${decoded.height}`);
    }
    // clipboard write is a user-visible mutation — it replaces whatever the clipboard held —
    // so it consumes interaction budget through the standard consent path, exactly like input.
    const writtenHash = sha256(Buffer.from(value, 'base64'));
    const result = await this.#input(sessionId, 'clipboard-write-image', { pngBase64: value }, {
      width: decoded.width,
      height: decoded.height,
      sha256: writtenHash,
    }, { actor, captureAfter: false });
    // paste provenance: the structural consent foundation of pasteOwnClipboardImage. recorded
    // only after the write resolves — a provenance without a completed write would be a lie.
    const session = this.#live(sessionId);
    session.clipboardProvenance = { sha256: writtenHash, ts: Date.now(), width: decoded.width, height: decoded.height };
    return result;
  }

  async clipboardReadImage(sessionId, { actor = 'operator' } = {}) {
    const session = this.#live(sessionId);
    const result = await session.driver.request('clipboard-read-image', {}, 8000);
    // observation, never budgeted — but recorded metadata-only (hashes, never content) so the
    // audit trail shows every clipboard read, since clipboard content can be sensitive.
    this.#record(session, 'clipboard-read', {
      hasImage: Boolean(result.hasImage),
      pngExact: Boolean(result.pngExact),
      converted: Boolean(result.converted),
      sha256: result.sha256 || null,
      bytes: result.bytes || 0,
    }, { actor });
    let width = null;
    let height = null;
    let decodeError = null;
    if (result.pngExact && result.pngBase64) {
      try {
        const decoded = decodePng(Buffer.from(result.pngBase64, 'base64'));
        width = decoded.width;
        height = decoded.height;
      } catch (error) {
        // the PNG clipboard format is a public format any process can write — foreign content
        // is not guaranteed valid PNG. honest disclosure, never a raw throw through the API.
        decodeError = error.message;
      }
    } else if (result.converted) {
      width = result.width ?? null;
      height = result.height ?? null;
    }
    return {
      ok: true,
      sessionId,
      hasImage: Boolean(result.hasImage),
      pngExact: Boolean(result.pngExact),
      converted: Boolean(result.converted),
      width,
      height,
      bytes: result.bytes || 0,
      sha256: result.sha256 || null,
      pngBase64: result.pngBase64 || null,
      decodeError,
      exactness: result.pngExact
        ? 'bytes are the exact PNG clipboard-format bytes as written — no conversion'
        : result.converted
          ? 'pixels converted through System.Drawing — honest non-exactness; encoding is not the original'
          : 'no image on the clipboard',
    };
  }

  async copyTemplateToClipboard(sessionId, { templateBase64, actor = 'operator', clip = null, windowHandle = null, matchIndex = null, maxMatches = 64 } = {}) {
    const session = this.#live(sessionId);
    const found = await this.findTemplate(sessionId, { templateBase64, actor, clip, windowHandle, maxMatches });
    const templateHash = sha256(Buffer.from(templateBase64, 'base64'));
    if (found.totalMatches === 0) {
      this.#record(session, 'copy-template-refused', { reason: 'zero-matches', templateSha256: templateHash }, { actor, ok: false });
      throw new Error('copy-template refuses: zero exact matches — never copying blind');
    }
    let match;
    if (matchIndex === null || matchIndex === undefined) {
      if (found.totalMatches !== 1) {
        this.#record(session, 'copy-template-refused', { reason: 'ambiguous-matches', totalMatches: found.totalMatches, templateSha256: templateHash }, { actor, ok: false });
        throw new Error(`copy-template refuses: ${found.totalMatches} exact matches — ambiguity disclosed; pass matchIndex explicitly or make the template more specific`);
      }
      match = found.matches[0];
    } else {
      if (!Number.isInteger(matchIndex) || matchIndex < 0 || matchIndex >= found.matches.length) {
        throw new Error(`matchIndex ${matchIndex} out of range — ${found.matches.length} matches returned in scan order`);
      }
      match = found.matches[matchIndex];
    }
    // the recognized region is byte-equal to the template by the definition of exact matching —
    // copying the template bytes copies exactly the pixels that are on screen at the match.
    const written = await this.clipboardWriteImage(sessionId, { pngBase64: templateBase64, actor });
    this.#record(session, 'copy-template', {
      match, templateSha256: templateHash, totalMatches: found.totalMatches, matchIndex: matchIndex ?? 0,
    }, { actor });
    return {
      ...written,
      match,
      template: found.template,
      totalMatches: found.totalMatches,
      exactness: 'recognition byte-exact — the copied bytes equal the on-screen match region exactly',
    };
  }

  /**
   * Provenance-gated paste — the structural consent completion of the copy-paste loop.
   * The catastrophic failure class of autonomous paste is exfiltration: a blind Ctrl+V carries
   * whatever the clipboard holds, which may be user content copied anywhere. The gate is
   * structural, never advisory:
   *   1. the session must itself have written the clipboard within the freshness window;
   *   2. the CURRENT clipboard content is re-read and its hash must equal the provenance hash —
   *      any foreign replacement since the write refuses the paste;
   *   3. only then is the chord injected, budgeted like any input.
   * The result: an agent can paste exactly what it copied and nothing else, ever.
   * Operators wanting free paste use key('ctrl+v') directly, as before — this method is the
   * provenance path for every actor, uniform by design.
   */
  async pasteOwnClipboardImage(sessionId, { actor = 'operator', freshnessMs = 120000 } = {}) {
    const session = this.#live(sessionId);
    const provenance = session.clipboardProvenance;
    if (!provenance) {
      this.#record(session, 'paste-refused', { reason: 'no-provenance' }, { actor, ok: false });
      throw new Error('paste refuses: this session has not written the clipboard — provenance-gated paste can only carry what the session itself wrote');
    }
    const age = Date.now() - provenance.ts;
    if (age > freshnessMs) {
      this.#record(session, 'paste-refused', { reason: 'stale-provenance', ageMs: age }, { actor, ok: false });
      throw new Error(`paste refuses: clipboard write provenance is ${Math.round(age / 1000)}s old — beyond the ${Math.round(freshnessMs / 1000)}s freshness window; copy again before pasting`);
    }
    const current = await this.clipboardReadImage(sessionId, { actor });
    if (!current.hasImage || !current.pngExact || current.sha256 !== provenance.sha256) {
      this.#record(session, 'paste-refused', {
        reason: 'content-replaced',
        provenanceSha256: provenance.sha256,
        currentSha256: current.sha256 || null,
      }, { actor, ok: false });
      throw new Error('paste refuses: clipboard content changed since this session wrote it — never pasting foreign content');
    }
    const result = await this.#input(sessionId, 'key', { key: 'ctrl+v' }, {
      chord: 'ctrl+v',
      provenanceSha256: provenance.sha256,
      provenanceAgeMs: age,
    }, { actor });
    this.#record(session, 'paste-own-clipboard-image', {
      provenanceSha256: provenance.sha256, width: provenance.width, height: provenance.height, provenanceAgeMs: age,
    }, { actor });
    return {
      ...result,
      provenance: { sha256: provenance.sha256, width: provenance.width, height: provenance.height, ageMs: age },
      exactness: 'content verified byte-exact against session provenance immediately before injection',
    };
  }

  async inspect(sessionId, { actor = 'operator', clip = null } = {}) {
    const session = this.#live(sessionId);
    const region = normalizeInputBounds(clip || session.inputBounds || session.screen || null);
    if (!region) throw new Error('desktop inspect requires screen geometry or a clip');
    const raw = await session.driver.request('inspect', region, 8000);
    const rawElements = Array.isArray(raw.elements) ? raw.elements : [];
    const elements = rawElements
      .map((el) => {
        const controlType = String(el.controlType || '').replace(/^ControlType\./, '');
        const kind = controlType.toLowerCase();
        const rect = {
          x: Math.round(Number(el.rect?.x)),
          y: Math.round(Number(el.rect?.y)),
          width: Math.round(Number(el.rect?.width)),
          height: Math.round(Number(el.rect?.height)),
        };
        const className = String(el.className || '');
        const classKind = className.toLowerCase();
        const semanticKind = kind === 'pane' && classKind.includes('button') ? 'button'
          : kind === 'pane' && classKind.includes('edit') ? 'edit'
          : kind;
        const sensitiveText = [el.name, el.automationId, el.className, controlType, semanticKind].filter(Boolean).join(' ');
        const sensitive = DESKTOP_SENSITIVE_RE.test(sensitiveText);
        const center = { x: rect.x + Math.round(rect.width / 2), y: rect.y + Math.round(rect.height / 2) };
        return {
          ref: null,
          name: String(el.name || '').slice(0, 240),
          controlType,
          semanticKind,
          automationId: String(el.automationId || '').slice(0, 160),
          className: className.slice(0, 160),
          rect,
          center,
          enabled: el.enabled !== false,
          offscreen: el.offscreen === true,
          sensitive,
          editable: ['edit', 'combobox'].includes(semanticKind) || (semanticKind === 'document' && el.hasValue === true && el.isReadOnly !== true),
          clickable: ['button', 'hyperlink', 'menuitem', 'listitem', 'checkbox', 'radiobutton', 'tabitem'].includes(semanticKind),
          value: sensitive ? '' : String(el.value || '').slice(0, 180),
        };
      })
      .filter((el) => Number.isFinite(el.rect.x) && Number.isFinite(el.rect.y) && el.rect.width > 0 && el.rect.height > 0 && !el.offscreen)
      .sort((a, b) => (a.rect.y - b.rect.y) || (a.rect.x - b.rect.x))
      .slice(0, 120)
      .map((el, index) => ({ ...el, ref: `d${index + 1}` }));
    session.elements = new Map(elements.map((el) => [el.ref, el]));
    session.lastInspection = {
      clip: raw.clip || region,
      point: raw.point || null,
      rootName: raw.rootName || '',
      rootRect: raw.rootRect || null,
      count: elements.length,
      ts: nowIso(),
    };
    this.#record(session, 'inspect', { rootName: session.lastInspection.rootName, elements: elements.length, clip: region }, { actor });
    return { sessionId, ...raw, elements };
  }

  #resolveDesktopElement(session, ref) {
    const key = String(ref || '').trim();
    const direct = session.elements?.get(key);
    if (direct) return direct;
    const wanted = key.replace(/\s+/g, ' ').toLowerCase();
    const elements = [...(session.elements?.values() || [])];
    const exact = elements.filter((element) => element.name.replace(/\s+/g, ' ').toLowerCase() === wanted);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) throw new Error(`Desktop element name is ambiguous: ${ref}. Use its semantic ref instead.`);
    if (wanted.length >= 3) {
      const partial = elements.filter((element) => element.name.replace(/\s+/g, ' ').toLowerCase().includes(wanted));
      if (partial.length === 1) return partial[0];
      if (partial.length > 1) throw new Error(`Desktop element name is ambiguous: ${ref}. Use its semantic ref instead.`);
    }
    throw new Error(`Desktop element ref is stale or unknown: ${ref}. Run inspect again.`);
  }

  #assertPointAllowed(session, x, y) {
    const bounds = session.inputBounds;
    if (!bounds) return;
    if (x < bounds.x || y < bounds.y || x >= bounds.x + bounds.width || y >= bounds.y + bounds.height) {
      throw new Error(`point ${x},${y} is outside this desktop session's approved input bounds (${bounds.x},${bounds.y} ${bounds.width}×${bounds.height})`);
    }
  }

  async #input(sessionId, type, params, detail, { actor = 'operator', captureAfter = true } = {}) {
    const session = this.#live(sessionId);
    if (['move', 'click', 'scroll'].includes(type)) this.#assertPointAllowed(session, Math.round(Number(params.x)), Math.round(Number(params.y)));
    this.#consume(session);
    const result = await session.driver.request(type, params, 12000);
    this.#record(session, type, detail, { actor });
    let frame = null;
    if (captureAfter) frame = await this.capture(sessionId, { actor, clip: session.inputBounds || null }).catch(() => null);
    return { ok: true, sessionId, result, detail, interactionUsed: session.interactionUsed, frame: frame?.frame || null };
  }

  async move(sessionId, { x, y, actor = 'operator' } = {}) {
    const px = Math.round(Number(x));
    const py = Math.round(Number(y));
    if (!Number.isFinite(px) || !Number.isFinite(py)) throw new Error('desktop move requires finite x/y');
    return this.#input(sessionId, 'move', { x: px, y: py }, { x: px, y: py }, { actor, captureAfter: false });
  }

  async click(sessionId, { x, y, ref = null, button = 'left', double = false, actor = 'operator' } = {}) {
    if (!['left', 'right', 'middle'].includes(button)) throw new Error('button must be left, right, or middle');
    const session = this.#live(sessionId);
    const element = ref ? this.#resolveDesktopElement(session, ref) : null;
    if (element?.sensitive && actor === 'agent') {
      throw new Error(`desktop ref ${ref} appears sensitive; Vaughn must operate it directly`);
    }
    const px = Math.round(Number(element ? element.center.x : x));
    const py = Math.round(Number(element ? element.center.y : y));
    if (!Number.isFinite(px) || !Number.isFinite(py)) throw new Error('desktop click requires ref or finite x/y');
    return this.#input(sessionId, 'click', { x: px, y: py, button, clickCount: double ? 2 : 1 }, { ref: ref || null, name: element?.name || null, x: px, y: py, button, double: Boolean(double) }, { actor });
  }

  async type(sessionId, { text, ref = null, actor = 'operator' } = {}) {
    const value = String(text ?? '');
    if (!value) throw new Error('type requires non-empty text');
    if (value.length > 4000) throw new Error('desktop type is limited to 4000 characters per action');
    if (actor === 'agent' && !ref) {
      throw new Error('autonomous desktop typing requires a semantic editable ref; raw-focus typing is reserved for Vaughn');
    }
    if (ref) {
      const session = this.#live(sessionId);
      const element = this.#resolveDesktopElement(session, ref);
      if (!element.editable) throw new Error(`desktop ref ${ref} is not an editable text target${element.name ? ` (${element.name})` : ''}`);
      if (element.sensitive) throw new Error(`desktop ref ${ref} appears sensitive; type it yourself`);
      await this.click(sessionId, { ref, actor });
    }
    return this.#input(sessionId, 'type', { text: value }, { ref: ref || null, length: value.length, sha256: sha256(value) }, { actor });
  }

  async key(sessionId, { key, actor = 'operator' } = {}) {
    const value = String(key || '').slice(0, 32);
    if (!value) throw new Error('key requires a key name');
    if (actor === 'agent' && !/^(enter|escape|esc|tab|backspace|delete|up|down|left|right|arrowup|arrowdown|arrowleft|arrowright|home|end|pageup|pagedown|f([1-9]|1[0-2]))$/i.test(value)) {
      throw new Error('autonomous desktop keys are limited to navigation/control keys; printable characters and clipboard chords are reserved for Vaughn');
    }
    return this.#input(sessionId, 'key', { key: value }, { key: value }, { actor });
  }

  async scroll(sessionId, { x, y, dy = 420, actor = 'operator' } = {}) {
    const session = this.#live(sessionId);
    const fallback = session.inputBounds
      ? { x: session.inputBounds.x + Math.round(session.inputBounds.width / 2), y: session.inputBounds.y + Math.round(session.inputBounds.height / 2) }
      : { x: Math.round((session.screen?.x || 0) + (session.screen?.width || 1) / 2), y: Math.round((session.screen?.y || 0) + (session.screen?.height || 1) / 2) };
    const px = x === undefined || x === null ? fallback.x : Math.round(Number(x));
    const py = y === undefined || y === null ? fallback.y : Math.round(Number(y));
    const delta = Math.round(Number(dy));
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(delta)) throw new Error('desktop scroll requires finite x/y/dy');
    return this.#input(sessionId, 'scroll', { x: px, y: py, dy: delta }, { x: px, y: py, dy: delta }, { actor });
  }

  #desktopObservation(session, capture, run, inspection = null) {
    return {
      screen: {
        x: capture.x,
        y: capture.y,
        width: capture.width,
        height: capture.height,
      },
      inputBounds: session.inputBounds || null,
      coordinateFrame: {
        system: 'absolute-virtual-screen',
        captureOrigin: { x: capture.x, y: capture.y },
        note: 'Element center coordinates are already absolute. Use them directly for x/y actions, or preferably use the ref.',
      },
      inspection: inspection ? {
        rootName: inspection.rootName || '',
        clip: inspection.clip || null,
        count: inspection.elements?.length || 0,
        error: inspection.error || null,
      } : null,
      elements: (inspection?.elements || []).map((el) => ({
        ref: el.ref,
        name: el.name,
        controlType: el.controlType,
        semanticKind: el.semanticKind,
        rect: el.rect,
        center: el.center,
        value: el.value,
        editable: el.editable,
        clickable: el.clickable,
        sensitive: el.sensitive,
      })),
      interactionUsed: session.interactionUsed,
      interactionBudget: session.interactionBudget,
      consentExpiresAt: session.consentExpiresAt,
      recentActions: run.steps.slice(-8).map((step) => ({
        action: step.planned?.action || null,
        ref: step.planned?.ref || null,
        x: step.planned?.x ?? null,
        y: step.planned?.y ?? null,
        key: step.planned?.key || null,
        summary: step.summary,
        ok: step.ok,
        error: step.error || null,
      })),
      screenshotBase64: capture.dataBase64,
      screenshotSha256: capture.sha256,
    };
  }

  async #defaultDesktopPlanner(observation, opts = {}) {
    if (!this.router) throw new Error('No model router is configured for autonomous desktop operation');
    const instructions = [
      'You are Vaughn\'s visible real desktop operator. Choose exactly one next OS action from the pixels.',
      'Coordinates are absolute virtual-screen coordinates. The capture origin and dimensions are supplied. The screenshot may be cropped; never answer with screenshot-local pixels.',
      'If inputBounds is present, every x/y action must remain inside that approved rectangle.',
      'Prefer semantic ref actions when a listed element matches the target. Use raw x/y only when no suitable ref exists.',
      'Return JSON only, no markdown. Schema:',
      '{"action":"move","x":100,"y":200}',
      '{"action":"click","ref":"d1"}',
      '{"action":"click","x":100,"y":200}',
      '{"action":"double_click","x":100,"y":200}',
      '{"action":"type","ref":"d2","text":"text into a semantic editable control"}',
      '{"action":"key","key":"enter"} — navigation/control keys only',
      '{"action":"scroll","x":100,"y":200,"dy":420}',
      '{"action":"done","summary":"what is complete"}',
      '{"action":"ask_human","reason":"why Vaughn must act"}',
      'If you see a password, payment, checkout, card, one-time-code, destructive confirmation, or credential prompt, choose ask_human. Do not type secrets.',
      'Do not repeat the same click/key/scroll when the screen did not change. Choose the missing next action instead.',
      'Recent actions are authoritative evidence that input was injected. If the task only asked you to perform that action and a matching successful action is already in recentActions, choose done unless the current screen clearly shows failure.',
    ].join('\n');
    const promptObservation = { ...observation, screenshotBase64: undefined };
    const user = {
      role: 'user',
      content: `TASK:\n${opts.task}\n\nDESKTOP OBSERVATION:\n${JSON.stringify(promptObservation)}\n\nReturn the single next desktop action as JSON.`,
    };
    const req = {
      role: opts.role || 'reason',
      privacy: opts.privacy || 'normal',
      json: true,
      temperature: 0.1,
      maxTokens: 700,
      think: false,
      messages: [
        { role: 'system', content: instructions },
        user,
      ],
    };
    const preferred = opts.visionModel === undefined ? 'gemma3:latest' : opts.visionModel;
    const fallbackVision = preferred === 'llava:latest' ? null : 'llava:latest';
    const visionModel = opts.vision === false ? null : [preferred, fallbackVision].filter(Boolean).find((model) => this.router?.ollama?.has?.(model));
    if (visionModel) {
      req.model = visionModel;
      user.images = [observation.screenshotBase64];
    } else if (opts.model) {
      req.model = opts.model;
    } else {
      const semanticPlanner = ['qwen3:8b', 'llama3.2:latest'].find((model) => this.router?.ollama?.has?.(model));
      if (semanticPlanner) req.model = semanticPlanner;
    }
    const res = await this.router.chat(req);
    try {
      return parseOperatorAction(res.text);
    } catch (firstError) {
      const repair = await this.router.chat({
        role: opts.role || 'reason',
        privacy: opts.privacy || 'normal',
        json: true,
        temperature: 0,
        maxTokens: 320,
        think: false,
        ...(req.model ? { model: req.model } : {}),
        messages: [
          { role: 'system', content: 'Convert the operator reply into exactly one valid JSON desktop action. Return JSON only. Allowed actions: move, click, double_click, type, key, scroll, done, ask_human.' },
          { role: 'user', content: `OPERATOR REPLY:\n${truncate(res.text, 4000)}\n\nReturn only the corrected JSON action.` },
        ],
      });
      try {
        return parseOperatorAction(repair.text);
      } catch {
        throw firstError;
      }
    }
  }

  #validateDesktopAction(action) {
    const kind = String(action?.action || '').trim();
    if (!['move', 'click', 'double_click', 'type', 'key', 'scroll', 'done', 'ask_human'].includes(kind)) {
      throw new Error(`unsupported desktop planner action: ${kind || 'missing'}`);
    }
    if (['move', 'scroll'].includes(kind) && (!Number.isFinite(Number(action.x)) || !Number.isFinite(Number(action.y)))) {
      throw new Error(`${kind} requires numeric x/y`);
    }
    if (['click', 'double_click'].includes(kind) && !action.ref && (!Number.isFinite(Number(action.x)) || !Number.isFinite(Number(action.y)))) {
      throw new Error(`${kind} requires ref or numeric x/y`);
    }
    if (kind === 'type' && typeof action.text !== 'string') throw new Error('type requires text');
    if (kind === 'key' && !action.key) throw new Error('key requires key');
    return { ...action, action: kind };
  }

  async #executeDesktopAction(session, action) {
    if (action.action === 'move') return this.move(session.id, { x: action.x, y: action.y, actor: 'agent' });
    if (action.action === 'click') return this.click(session.id, { x: action.x, y: action.y, ref: action.ref, actor: 'agent' });
    if (action.action === 'double_click') return this.click(session.id, { x: action.x, y: action.y, ref: action.ref, double: true, actor: 'agent' });
    if (action.action === 'type') return this.type(session.id, { text: action.text, ref: action.ref, actor: 'agent' });
    if (action.action === 'key') return this.key(session.id, { key: action.key, actor: 'agent' });
    if (action.action === 'scroll') return this.scroll(session.id, { x: action.x, y: action.y, dy: action.dy || 420, actor: 'agent' });
    throw new Error(`terminal desktop action cannot be executed: ${action.action}`);
  }

  async runTask(sessionId, opts = {}) {
    const session = this.#live(sessionId);
    this.#requireConsent(session);
    if (session.running) throw new Error('This desktop session is already running a task');
    const task = String(opts.task || '').trim();
    if (!task) throw new Error('desktop runTask requires a task');
    const maxSteps = Math.max(1, Math.min(12, Number(opts.maxSteps) || 8));
    const run = {
      id: newId('deskrun'),
      task,
      status: 'running',
      createdAt: nowIso(),
      completedAt: null,
      steps: [],
      summary: null,
    };
    session.runs.push(run);
    session.running = true;
    this.bus?.publish('desktop.run', { sessionId, run });
    try {
      const observationClip = opts.captureClip || session.inputBounds || null;
      for (let index = 0; index < maxSteps; index += 1) {
        const capture = await this.capture(sessionId, { actor: 'agent', clip: observationClip });
        const inspection = await this.inspect(sessionId, { actor: 'agent', clip: observationClip }).catch((error) => ({ error: error.message, elements: [] }));
        const observation = this.#desktopObservation(session, capture, run, inspection);
        const plannedRaw = opts.planner
          ? await opts.planner(observation, { index, run, session: this.publicSession(session) })
          : await this.#defaultDesktopPlanner(observation, { ...opts, task });
        const planned = this.#validateDesktopAction(typeof plannedRaw === 'string' ? parseOperatorAction(plannedRaw) : plannedRaw);
        const fingerprint = JSON.stringify({ action: planned.action, ref: planned.ref || null, x: planned.ref ? null : planned.x || null, y: planned.ref ? null : planned.y || null, key: planned.key || null, dy: planned.dy || null, textSha256: planned.text ? sha256(planned.text) : null });
        const repeats = run.steps.filter((step) => step.fingerprint === fingerprint).length;
        if (repeats >= 2 && !['done', 'ask_human'].includes(planned.action)) {
          run.status = 'failed';
          run.summary = `Desktop planner repeated the same action three times without progress: ${planned.action}`;
          run.completedAt = nowIso();
          this.bus?.publish('desktop.run', { sessionId, run });
          return { ...run, session: this.publicSession(session) };
        }
        const step = {
          index,
          fingerprint,
          planned: { ...planned, text: planned.text ? `[${planned.text.length} chars]` : undefined },
          startedAt: nowIso(),
          summary: `${planned.action}${Number.isFinite(Number(planned.x)) ? ` ${Math.round(Number(planned.x))},${Math.round(Number(planned.y))}` : ''}`,
        };
        if (planned.action === 'done') {
          step.result = { ok: true };
          step.summary = `done: ${truncate(planned.summary || 'task complete', 120)}`;
          run.steps.push(step);
          run.status = 'completed';
          run.summary = String(planned.summary || 'task complete');
          run.completedAt = nowIso();
          this.bus?.publish('desktop.run', { sessionId, run });
          return { ...run, session: this.publicSession(session) };
        }
        if (planned.action === 'ask_human') {
          step.result = { ok: false, needsHuman: true, reason: String(planned.reason || 'The desktop agent asked for human help.') };
          step.summary = `ask_human: ${truncate(planned.reason || 'help needed', 120)}`;
          run.steps.push(step);
          run.status = 'needs_human';
          run.summary = step.result.reason;
          run.completedAt = nowIso();
          this.bus?.publish('desktop.run', { sessionId, run });
          return { ...run, session: this.publicSession(session) };
        }
        try {
          const result = await this.#executeDesktopAction(session, planned);
          step.result = { ...result, frame: result.frame ? { ...result.frame } : null };
          step.ok = result.ok !== false;
          const deterministicDone = opts.assist === false ? null : deterministicDesktopSingleActionCompletion(task, planned, result);
          if (step.ok && deterministicDone) {
            step.result.verifier = deterministicDone.verifier;
            step.summary = `done: ${deterministicDone.summary}`;
            run.steps.push(step);
            run.status = 'completed';
            run.summary = `${deterministicDone.summary} (${deterministicDone.verifier})`;
            run.completedAt = nowIso();
            this.bus?.publish('desktop.run', { sessionId, run });
            return { ...run, session: this.publicSession(session) };
          }
        } catch (error) {
          step.ok = false;
          step.error = error.message;
          run.status = 'failed';
          run.summary = step.error;
          run.steps.push(step);
          run.completedAt = nowIso();
          throw error;
        }
        step.finishedAt = nowIso();
        run.steps.push(step);
        this.bus?.publish('desktop.run_step', { sessionId, runId: run.id, step });
        await new Promise((resolve) => setTimeout(resolve, Math.max(150, Number(opts.stepDelayMs) || 600)));
      }
      run.status = 'max_steps';
      run.summary = `Reached ${maxSteps} desktop steps before completion`;
      run.completedAt = nowIso();
      return { ...run, session: this.publicSession(session) };
    } catch (error) {
      if (run.status === 'running') {
        run.status = 'failed';
        run.summary = error.message;
        run.completedAt = nowIso();
      }
      this.bus?.publish('desktop.run', { sessionId, run });
      throw error;
    } finally {
      session.running = false;
    }
  }

  async exportSession(sessionId) {
    const session = this.#session(sessionId);
    const manifest = {
      exportedAt: nowIso(),
      product: 'Vaughn Desktop Visual Operator',
      session: this.publicSession(session),
      actions: session.actions,
      frames: session.frames,
      runs: session.runs || [],
    };
    const entries = [
      { name: 'manifest.json', data: JSON.stringify(manifest, null, 2) },
      { name: 'actions.jsonl', data: session.actions.map((entry) => JSON.stringify(entry)).join('\n') + '\n' },
    ];
    for (const frame of session.frames) {
      const abs = path.join(this.rootDir, frame.file);
      if (fs.existsSync(abs)) entries.push({ name: `frames/${path.basename(frame.file)}`, data: fs.readFileSync(abs) });
    }
    const zip = buildStoredZip(entries);
    return { sessionId, bytes: zip.length, sha256: sha256(zip), zipBase64: zip.toString('base64'), manifest };
  }

  async stop(sessionId, { actor = 'operator' } = {}) {
    const session = this.#session(sessionId);
    if (session.status !== 'running') return this.publicSession(session);
    this.#record(session, 'stop', {}, { actor });
    await session.driver.stop();
    session.status = 'stopped';
    session.closedAt = nowIso();
    this.ledger?.append('desktop.stop', { sessionId }, 'desktop');
    return this.publicSession(session);
  }

  async closeAll() {
    for (const session of [...this.sessions.values()]) {
      if (session.status === 'running') await this.stop(session.id).catch(() => null);
    }
  }
}
