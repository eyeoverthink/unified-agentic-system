# Timeline editing — multi-track compilation to real ffmpeg filter_complex

The Timeline lane is the NLE surface the Media Editing lane honestly declared it was not:
clips positioned on tracks, crossfade transitions, audio overlay mixing, rendered to real
mp4 files through one compiled ffmpeg graph — probe-verified against the compiler's own
duration math, with the exact argv inspectable.

## The model — honestly bounded

- **One video track.** Clips positioned freely in milliseconds. Gaps are filled with
  generated black+silence automatically — the fillers are real segments in the compiled
  graph and are shown in the UI layout, not hidden. Overlapping video positions are
  **refused with the reason** (overlap compositing is honestly not built).
- **Transitions.** `transitionMs` on a clip crossfades it into the *next contiguous*
  clip using ffmpeg `xfade`/`acrossfade` pairs chained through the accumulator.
  Transitions must be shorter than both neighbors, must connect contiguous clips
  (no gaps), and the only type is `fade` — declared, not papered over.
- **One audio track.** Audio clips positioned freely, per-clip volume, delayed with
  `adelay` and mixed over the video track's own audio with `amix` (normalize off —
  levels are what the operator set, not auto-correction theatre). The mix is anchored
  to the video-track audio, so output duration is exactly the video duration.
- **Caps**: 24 clips, 10 minutes, 1920×1080, even dimensions (yuv420p requires it).

## Why the verification is strong

Most "video editor" verification is screenshot-level. This lane is byte-level:

1. **Exact duration math.** The compiler computes the output duration from positions,
   durations, and transition overlaps. The render is then probe-verified against that
   math, and the delta/tolerance verdict is stored in the asset provenance and the
   signed ledger. In tests: 2+2+1s contiguous with a 0.5s crossfade compiles to exactly
   4500ms and ffprobe agrees exactly.
2. **Frame color proof.** Test fixtures are solid-color clips (red/blue/green). Frames
   extracted from the rendered mp4 at mathematically exact timeline positions are
   byte-verified: pure red before the transition, a **purple blend at the exact
   crossfade midpoint** ((117,0,134) — both channels present, neither at full strength),
   pure blue after, green in the hard-cut segment. This proves real compositing, not
   concatenation-shaped output.
3. **Honest refusals are test-enforced**: overlapping video, transitions across gaps,
   tail transitions with nothing to transition into, oversized transitions, audio-only
   files on the video track, zero-length segments, missing references.

## Honest boundary — what this is not

- **Not a full NLE.** No effects/filters on clips beyond compositing, no keyframes,
  no color grading. (Speed ramps, drawtext titles, and one PiP overlay track DO exist
  since milestone 28 — see the depth section below.)
- **One master video track plus one overlay track.** PiP overlay compositing exists
  (positioned windows, exact timing, video or still image sources) — but there is no
  arbitrary multi-layer compositing, and overlay audio does not mix. Overlapping
  positions on the master track are refused, not blended.
- **No live preview scrubbing.** The track visualization is the compiler's own output
  (proportional blocks at true positions, gaps shown as hatched black segments), not a
  playback surface. Preview means rendering.
- **Transitions are the validated xfade subset.** fade, wipeleft/wiperight/wipeup/wipedown, slideleft/slideright/slideup/slidedown, dissolve, radial, pixelize — twelve types, allowlist-validated (the validation is also the filter-graph injection defense). Wipe directional geometry is pixel-proven: at mid-transition the unwiped side is purely the outgoing clip, distinct from fade's uniform blend. Arbitrary keyframed effects are not transitions and remain unbuilt.
- **Synchronous renders.** The operator waits for ffmpeg. Long timelines are bounded
  by the caps above, not by a render farm that does not exist.

## Using it

1. Open the **Timeline** tab, create a timeline (WxH@fps, default 1280×720@30).
2. Add clips: media asset ids (from the Media Hub) or absolute file paths, with in/out
   points in the source and a position on the timeline. `xfade ms` on a video clip
   crossfades into the next contiguous clip.
3. **Compile** — the dry run: exact duration math, the segment sequence including gap
   fillers, or the honest refusal reason.
4. **Render mp4** — synchronous. The output shows probe-vs-compiler duration math and
   the exact ffmpeg argv. The render registers as a media asset with full provenance
   (every segment, overlay, and the duration-math verdict).

Agent tools: `timeline_create`, `timeline_add_clip`, `timeline_compile`,
`timeline_render`, `timeline_list`.

## Verification

```
npm run verify:timeline
```

Real-browser flow plus server-side byte proof: UI creation, UI clip adds, exact compile
math visible, render through the UI, then frame extraction against the rendered mp4
verifying colors at exact positions including the crossfade midpoint, independent
ffprobe duration confirmation, honest-refusal visibility, and signed-ledger lifecycle.

## NLE depth (milestone 28): PiP overlays, titles, speed ramps

The depth extension is real compositing, byte-proven:

- **PiP overlay track**: positioned windows (`overlayX`/`overlayY`) compositing video or still
  images over the master track with exact `enable=between(t,start,end)` timing. Pixel proof:
  blue overlay at (20,20) probes blue inside the window and red before/after it — the window
  timing is exact, not approximate. Overlay audio does not mix — stated in the boundary.
- **Title track**: drawtext with a real font file (Arial/DejaVu fallback chain, the studio
  lane's proven substrate), honest escaping, pixel-proofed by counting white glyph pixels in
  the text region — present inside the window, absent before it.
- **Speed ramps**: per-main-track-clip 0.25x-4x. Video timestamps divide exactly; audio chains
  atempo stages (the documented ffmpeg form for out-of-range factors). Compiler math is
  probe-verified zero-delta: 4s at 2x renders exactly 2000ms; 2s at 0.5x exactly 4000ms.

**Still honestly missing** (visible in the UI boundary): effects beyond eq color correction (per-clip brightness/contrast/saturation/gamma, pixel-proven grayscale),
keyframes, live preview scrubbing.
