# Skydive Visual Operator — visible browser and real desktop control

**Owner brand:** Vaughn D. Scott · eyeoverthink® Productions LLC  
**Runtime:** Scott OS / Unified Agentic System  
**Boundary:** visible operation, bounded consent, signed evidence, no hidden terminal-only automation

Skydive is the visible-operator surface inside Vaughn IDE / Scott OS. It exists so Vaughn can watch the work instead of receiving only a terminal summary. It has two related lanes:

1. **Browser visual operator** — a managed Edge/Chrome window driven through the Chrome DevTools Protocol.
2. **Real Desktop Control** — actual Windows virtual-screen capture and real cursor/keyboard/mouse input injection.

Neither lane is a general trustworthy autopilot yet. The infrastructure, evidence, consent boundaries, semantic extraction, and manual participation are real. Small local models are still unreliable as unrestricted visual planners.

## Start it

```bash
npm start
```

Open `http://127.0.0.1:8790/`, authenticate locally, then choose **Skydive Operator** in the left navigation.

The local API token is in `data/api-token`. Do not paste it into chat, source control, screenshots, or documentation.

## Browser visual operator

### What is real

- Starts a real Microsoft Edge or Google Chrome process through CDP.
- Can run visible or headless.
- Captures real PNG pixels from the browser viewport.
- Extracts visible interactive elements as stable session-local refs: `v1`, `v2`, …
- Each extracted element carries role, label/text, selector, bounding rectangle, input metadata, editability, disabled state, and sensitive-field marking.
- Supports direct manual participation:
  - click a semantic ref;
  - click pixel coordinates;
  - type into a semantic editable ref;
  - send browser keys;
  - scroll;
  - shift-click the screenshot to act on a real pixel.
- Records a visible action stream with actor, sequence number, timestamp, action summary, and evidence metadata.
- Stops for human intervention on password-like, one-time-code, card/payment-like, and other sensitive-looking fields.
- Exports a ZIP evidence bundle containing the manifest, action JSONL, runs, and PNG frames.

### Bounded browser consent

`skydive_start` is approval-class. One explicit approval creates a bounded session:

- default duration: 45 minutes;
- default interaction budget: 250 input actions;
- low-risk click/type/key/scroll actions inside that budget do not require another approval;
- consent renewal requires another explicit approval;
- the budget is a safety boundary, not permission to bypass payments, sensitive fields, or destructive confirmations.

`skydive_evaluate` remains approval-class because arbitrary page JavaScript is powerful.

### Browser planner truth

The autonomous browser loop is:

1. capture pixels;
2. extract semantic refs and visible text;
3. ask a model for exactly one JSON action;
4. validate and execute that action;
5. record evidence;
6. stop on completion, failure, human need, budget exhaustion, or repeated no-progress behavior.

Measured local-model reality:

- `llama3.2:latest` repeated `type v1` in a simple form task.
- `gemma3:latest` repeated click/type behavior in the same class of task.
- `mistral:latest` repeated `type v1`.
- Those direct planner runs took approximately 68–96 seconds each on this machine.

Because weak local planners can become trapped, two narrow deterministic mechanisms exist:

- a completion verifier for tasks phrased as “finish when the page says/shows X”;
- a deterministic form-submit assist after proven planner error/repetition in a narrow simple-form situation.

Evidence entries annotate these mechanisms. They are not general intelligence and must not be represented as model competence.

Desktop runs have a separate narrow `deterministic-semantic-click-input` terminator for tasks that are only “click/press this one named target.” It verifies only that the selected semantic target matched the requested target and that click input was injected there. It does **not** prove the target application changed internal state unless the application exposes that change separately.

## Real Desktop Control

### What is real

- Windows-only v1 driver.
- Uses PowerShell plus `System.Windows.Forms`, `System.Drawing`, UI Automation, and user32-compatible input injection.
- Captures the actual Windows virtual screen. When `inputBounds` exists, capture defaults to that approved rectangle; an operator can still request an explicit clip.
- Injects real cursor movement, left/right/middle click, double-click, Unicode text, common keys, Ctrl chords, and mouse-wheel scrolling.
- Types Unicode through `SendInput` rather than logging or simulating printable text as a brittle virtual-key sequence.
- Typed text is not logged verbatim. Evidence records length and hash metadata.
- Sessions are explicitly approved, time-bounded, and action-bounded.
- Optional `inputBounds` can confine coordinate input to a rectangle such as:

```json
{ "x": 100, "y": 100, "width": 450, "height": 250 }
```

### Windows UI Automation semantic map

Desktop control is no longer pixels alone. The bridge can inspect the window under the approved capture region through Windows UI Automation and return normalized refs: `d1`, `d2`, …

Each element includes:

- semantic ref;
- control name;
- control type;
- bounding rectangle and absolute center coordinate;
- enabled/offscreen state;
- editable/clickable classification;
- value metadata when exposed;
- sensitive-looking value redaction.

The autonomous planner is instructed to prefer `ref` actions over raw coordinates. The UI exposes the semantic map and lets Vaughn select a control ref for click, double-click, or typing.

This is a foundation, not a complete accessibility model. Win32, WinForms, standard desktop applications, and many Electron/Chromium surfaces expose useful UI Automation data. Canvas-only applications, games, custom-drawn interfaces, some installers, and secure desktop prompts may expose little or nothing.

### Real input proof

`verify:desktop-input` creates a temporary owned WinForms test window with a textbox and button. It proves real OS input against that owned harness only.

Verified behavior includes:

- real focus;
- real Ctrl+A chord delivery;
- real Unicode typing;
- text readback;
- real cursor movement;
- real button click;
- clipped real-screen capture;
- bounded autonomous-loop mechanics using a controlled planner;
- optionally, the same loop driven by the real local neural planner instead of a scripted planner.

The proof does **not** claim control of arbitrary unrelated applications. Ctrl+A reaches the owned harness; individual applications can implement editing shortcuts differently.

Run it manually only when moving the real cursor inside the temporary harness is acceptable:

```bash
node scripts/verify-desktop-input.mjs --i-understand
```

The package script intentionally requires the explicit flag:

```bash
npm run verify:desktop-input -- --i-understand

# Optional real-model owned-window proof; requires the local model and moves the real cursor
npm run verify:desktop-input -- --i-understand --neural
```

## Pixel-exact template recognition

Since milestone 64 the desktop lane recognizes content with no accessibility surface — icons,
images, custom-drawn applications — by exact pixel matching:

- `POST /api/desktop/sessions/:id/crop-capture` crops a screen region into a reusable exact
  PNG template (integer-index copy, codec round-trip byte-exact verification-enforced);
- `POST /api/desktop/sessions/:id/find-template` scans a fresh capture for byte-equal
  occurrences and reports positions in absolute screen coordinates, deterministic scan order.

Exactness: the PNG codec is dependency-free (8-bit RGB/RGBA non-interlaced, all five filter
types, every chunk CRC verified — corrupt input refuses honestly), and a match IS byte
equality of every template pixel at exactly one integer position. The decisive proof is
byte-sensitivity: one flipped bit reduces matches to exactly zero — equality, never similarity.

Honest boundary: recognition is equality, not similarity. Scaling, rotation, antialiasing
variation, and theme changes are NOT recognition here — the template must match the rendering
exactly. That is the correct primitive for "did this exact icon appear exactly here" questions;
recognition-under-variation belongs to model-based vision with its honest uncertainty.

Capture paths: `CopyFromScreen` reads the composited screen (occlusion included — the matrix
caught a real browser window covering the proof region, visually diagnosed). The optional
`windowHandle` parameter captures one window through `PrintWindow` — occlusion-immune by
construction, the right primitive for watching a specific application's content even when
covered; hardware-accelerated content can render incomplete, verified never assumed.

## Template-grounded interaction

Since milestone 65 the recognition loop closes: `POST /api/desktop/sessions/:id/act-on-template`
(and the `desktop_act_on_template` agent tool) recognize exactly, then click the match center
(integer-exact `x + floor(width/2)`). The refusal contract is structural, never advisory:

- zero matches refuse — acting blind is the catastrophic failure class of visual automation;
- multiple matches refuse unless `matchIndex` is passed — ambiguity disclosed, never silently
  resolved by picking the first hit;
- refusals happen BEFORE input, so they never consume the interaction budget (test-proven).

The occlusion argument is the composition's deepest property: with screen-composition capture
an occluded target yields zero matches yields refusal — recognition-gating makes input SAFE
under occlusion by construction, never wrong. Input positioning is pixel-exact through
`SetCursorPos` (milestone 65 verifier caught the normalized SendInput move channel one pixel
off at client level — the lossy roundtrip is replaced by the OS-exact primitive for every
mouse positioning path: move, click, wheel).

Honest boundary: recognition is point-in-time — the composited screen can change between
capture and click. Clicks are global screen coordinates by OS construction: `windowHandle`
capture proves content regardless of z-order but does not move the input target.

## Pixel-exact clipboard images

Since milestone 66 the copy verb closes: the operator can move exact pixels through the real
Windows clipboard. Three operations, all inside the consented session envelope:

- `POST /api/desktop/sessions/:id/clipboard-write-image` (agent tool `desktop_clipboard_write_image`)
  writes exact PNG bytes to the clipboard. The PNG clipboard format carries the exact bytes;
  a bitmap copy is placed alongside for applications that paste bitmaps. This is a user-visible
  mutation — it REPLACES whatever the clipboard held — so it consumes interaction budget through
  the standard consent path, exactly like input.
- `POST /api/desktop/sessions/:id/clipboard-read-image` (`desktop_clipboard_read_image`) reads
  image content. Observation, never budgeted — but every read is audit-recorded metadata-only
  (hashes, never content) because clipboard content can be sensitive. `pngExact=true` means the
  bytes are exactly what was written to the PNG clipboard format; `converted=true` means only a
  bitmap was present and pixels were re-encoded honestly — never passed off as the original bytes.
- `POST /api/desktop/sessions/:id/copy-template-to-clipboard` (`desktop_copy_template_to_clipboard`)
  composes recognition with copying: find the exact template, copy its pixels. Because matching is
  byte-equality, the copied bytes equal the on-screen match region exactly — the exactness argument
  is definitional, not empirical. Same structural refusals as act-on-template: zero matches refuse,
  ambiguity refuses without explicit matchIndex, refusals never consume budget.

The measured facts behind the design: the PNG clipboard format roundtrips byte-identically across
processes (write in one process, read the identical sha256 in another); the bitmap path serves real
application paste with exact pixel colors. The clipboard is a shared resource — writes and reads
retry briefly under contention rather than failing on first touch.

Since milestone 67 the paste half closes with structural consent: `pasteOwnClipboardImage`
(route `/api/desktop/sessions/:id/paste-own-clipboard-image`, tool `desktop_paste_own_clipboard_image`)
injects Ctrl+V only when the session itself wrote the clipboard within a freshness window AND the
current clipboard content re-verifies byte-exact against the write hash immediately before injection.
The catastrophic failure class of autonomous paste is exfiltration — a blind chord carries whatever
the clipboard holds — and the gate makes it structurally impossible: the agent can paste exactly
what it copied and nothing else, ever. Foreign replacement refuses, missing provenance refuses,
stale provenance refuses, and refusals never consume the interaction budget. The chord lands in
the focused window — recognition-grounded click first, then paste. Operators wanting free paste
use `key('ctrl+v')` directly, as before. Copy can only move what is already visible on the
approved desktop, and every write/read/paste is in the signed action log.

## Measured desktop planner reality

Controlled owned-window smoke results on this machine:

- `qwen3:8b`, using the UI Automation semantic map without image input, selected `d2` (`proof button`), injected one real click, observed the visible `proof clicked 1` feedback, and completed in approximately 15.4 seconds in the first smoke. The repeatable `--neural` proof also passed with a two-step real-model run: click `d2`, then `done`.
- `gemma3:latest`, using image input, repeatedly chose the same correct `d2`/coordinate click even after visible feedback and was stopped by the repeat guard in approximately 39.6 seconds. It is therefore useful as an experimental visual perceiver, not yet as a trusted autonomous desktop planner.
- Earlier raw browser planner runs with `llama3.2:latest`, `gemma3:latest`, and `mistral:latest` repeated simple form actions rather than completing them.

For that reason the desktop UI defaults to the semantic planner (`qwen3:8b` when installed) and leaves image-based planning explicitly marked experimental. The semantic result is a controlled proof of loop mechanics and target selection, not evidence of general desktop intelligence across arbitrary applications.

## Security and consent boundaries

- Desktop startup and renewal are approval-class.
- Browser startup and renewal are approval-class.
- Desktop capture/inspection are passive reads but stay inside the authenticated loopback runtime.
- Coordinate input is checked against optional `inputBounds` before execution.
- Invalid or out-of-bounds input does not consume consent.
- Sensitive-looking desktop control values are redacted from inspection output.
- Autonomous desktop typing requires a semantic editable ref; raw-focus typing remains manual/operator-only.
- Autonomous desktop keys are limited to navigation/control keys. Printable-character key events and clipboard chords are reserved for Vaughn because they could bypass sensitive-field typing protection.
- The agent cannot intentionally click a control ref marked sensitive; Vaughn must operate that control directly.
- Autonomous browser typing likewise requires a semantic editable ref. Printable-character key events and clipboard chords are reserved for Vaughn in both browser and desktop lanes.
- Password/payment/credential prompts still require Vaughn. UI Automation cannot reliably recognize every visual-only or custom-rendered danger.
- Evidence exports can include screenshots. Do not export or share a session while private information is visible.
- macOS and Linux desktop input are explicitly not implemented.

## Verification commands

```bash
# Browser visual-operator API integration
node --test test/skydive.test.js

# Desktop bridge approval/consent/input-boundary/semantic-ref test
node --test test/desktop-bridge.test.js

# Consent grants and approval tiers
node --test test/consent-grants.test.js

# Real browser UI smoke; requires Edge/Chrome
npm run verify:skydive

# Vaughn IDE browser smoke, including bounded consent behavior
npm run verify:ide

# Real owned-window Windows input proof; moves the real cursor inside the temporary harness
npm run verify:desktop-input -- --i-understand

# Optional real-model version of the same proof
npm run verify:desktop-input -- --i-understand --neural

# Full checks
npm test
npm run selftest
npm run rubric
```

## Honest current limits

- Browser pixel streaming is periodic PNG capture/polling, not low-latency video.
- Browser autonomous planning is only reliable for narrow simple cases and may depend on deterministic recovery.
- Desktop autonomous planning is experimental. Semantic UI Automation improves targeting, but model quality remains unproven.
- Raw `gemma3:latest` desktop vision behavior can target a semantic control yet still fail to recognize completion; do not treat vision output as trustworthy without independent evidence.
- No semantic payment/password recognition exists for arbitrary image-only desktop interfaces; pixel-exact templates recognize pixel-identical content (since milestone 64) but do not understand variation.
- No macOS or Linux desktop driver exists.
- No persistent interactive PTY, debugger, LSP, Monaco editor, mobile mirror, media-generation graph, or continuous deployment loop is part of this milestone.
- Approval prompts in the Skydive UI still use browser `confirm()` rather than a polished in-app approval center.
