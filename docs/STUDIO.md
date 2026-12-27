# Capture Studio — OBS-like composition on real substrate

The Capture Studio records real composited video. Scenes combine sources — browser pages,
desktop regions, images, text — onto a canvas; recordings capture frames live and encode them
through ffmpeg. The output is a probe-verified mp4 you can download from the UI.

> **Honest architecture, declared everywhere:**
> - **Encoding is post-capture, not live.** Frames land on disk during recording; ffmpeg runs
>   when you stop. There is no live encoding pipeline, no streaming output (no RTMP), and no
>   monitor program output.
> - **No audio in v1.** Output is silent video and every probe result says so. Audio capture
>   (microphone/system loopback) does not exist yet.
> - **Frame timing is measured, not assumed.** Per-frame capture timestamps are written into
>   ffmpeg concat manifests with real durations — capture jitter appears in the video as it
>   actually happened, instead of a pretend constant frame rate.
> - **ffmpeg is a real external dependency.** When it is absent, recording refuses honestly
>   instead of pretending to encode. ffmpeg 9.0.2 full build is verified on this machine.

## Sources

| Kind | Substrate | Honest cost |
|---|---|---|
| `browser` | managed headless Edge/Chrome, CDP `Page.startScreencast` push frames | ~10-15 fps real in verification; needs the page to actually load |
| `screen` | desktop bridge region capture through Windows PowerShell `System.Drawing` | round-trip bound — low fps (2-5), measured honestly; **requires a running consented desktop-control session** |
| `image` | static file composited by ffmpeg overlay | none — no capture loop |
| `text` | ffmpeg `drawtext` with explicit font file (fontconfig defaults fail on Windows) | none |

## Compositing

ffmpeg's real `filter_complex` engine: each source scales to its placement rectangle and
overlays in z-order (array order) onto the canvas; text sources draw last. Nothing is faked —
the RUB-STUDIO-02 test records the same scene with and without an overlay and proves the
pixels differ.

## Using it

**UI:** the Capture Studio tab. Quick composer wires a full-canvas browser source plus an
optional text overlay; richer layouts (screen regions, images, multi-source compositions) go
through `studio_create_scene` or `POST /api/studio/scenes` with a full source list:

```json
{
  "name": "my-scene", "width": 1280, "height": 720, "fps": 10,
  "sources": [
    { "kind": "browser", "url": "http://127.0.0.1:8790/", "x": 0, "y": 0, "width": 1280, "height": 720 },
    { "kind": "image", "file": "C:/path/logo.png", "x": 1100, "y": 20, "width": 160, "height": 90 },
    { "kind": "text", "text": "live", "x": 20, "y": 660, "width": 400, "height": 50, "fontSize": 36, "color": "#ffcc00" }
  ]
}
```

During recording the UI shows live per-source frame stats and real captured thumbnails.
Stop triggers encoding; the recording row shows ffprobe metadata: codec, resolution,
duration, captured-vs-output frame counts, and the silent-by-design declaration.

**Agent tools:** `studio_create_scene`, `studio_list`, `studio_start_recording`,
`studio_stop_recording`, `studio_preview` — all safe-risk; start is egress-flagged because
browser sources navigate.

## Dimensional honesty (capture invariant)

x264 dies mid-stream when input dimensions change, and ffmpeg's concat demuxer cannot
reconfigure — so frames at anything but uniform dimensions are encode-poison, never
content. Chrome races its first screencast frame BEFORE the device-metrics override
applies (observed 837x540 pre-resize garbage vs the configured 960x540), and a window
resized mid-recording changes screen-source dimensions the same way. Frames are therefore
dimension-validated against ground truth parsed from their own bytes (JPEG SOF / PNG IHDR —
never metadata claims): browser-source frames must match the configured viewport, and
screen-source frames must match their own first frame. Mismatches drop with the count
disclosed in preview stats (`framesDropped`) rather than hiding. The race was decoded from
a production failure (x264 "Generic error in an external library") and the fix verified
exercised: 3/3 reproduction runs dropped exactly the poison frame and encoded clean.

## Verification

- `node --test test/studio.test.js` — RUB-STUDIO-01/02/03/04: lifecycle on real animated
  fixtures, probe-verified mp4, composite truth (overlay pixels differ), honest refusals
  (ffmpeg absent, zero-frame source, delete-active), dimensional parser exactness on real
  encoded bytes. Ledger evidence asserted.
- `npm run verify:studio` — real-browser smoke: scene composed through the operator UI,
  recording with live preview thumbnails, stop+encode, h264 probe in UI, server-side
  invariants, non-blank evidence frame extraction.

## What it is not

Not OBS Studio: no scene collections, no transitions, no audio mixer, no streaming, no
plugin ecosystem, no hardware encoder use. Not a screen recorder for other applications
unless they are inside a consented desktop-control session. Not real-time: encoding latency
is proportional to recording length.
