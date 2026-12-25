# Media Editing — clip operations on the ffmpeg substrate

The Media Editing lane runs one-shot clip transforms through real ffmpeg. It is the editing
counterpart of the Capture Studio: record or import media, then trim, join, convert, or
extract — every output probe-verified and registered as a media asset with its input
provenance chain.

> **Honest scope, visible in the UI: this is not a timeline editor.** No tracks, no
> transitions, no effects stack, no project format, no preview-before-execute rendering.
> What you get before committing is probe metadata. Every job stores the exact ffmpeg argv,
> inspectable in the UI — nothing is a black box.

## Operations

| Operation | What it does | Honest notes |
|---|---|---|
| `trim` | cut a clip to start/end or duration (seconds) | re-encodes by default: stream-copy snaps to keyframes and **lies about exact times**; `streamCopy: true` opts into that tradeoff knowingly |
| `concat` | join 2+ clips in the order given | re-encodes so mismatched inputs still produce valid output |
| `convert` | transcode to mp4/webm/mp3/wav/ogg/gif | real codecs: h264/aac, vp9/opus, lame mp3, pcm wav, vorbis, lanczos-scaled gif |
| `extract-audio` | video → mp3 or wav | verified: output has **no video stream**, test-enforced |
| `extract-frames` | video → PNG frames at N fps, count-bounded | each frame registers as its own image asset (max 200) |
| `probe` | deep metadata only | free, instant, no output file |

## Duration honesty, test-enforced

`-ss` before `-i` resets ffmpeg's output timeline, so `-to` would measure from the seek point
and silently double durations. The engine translates `end` into an honest computed duration —
RUB-EDIT-01 asserts a 1s→2.5s trim probes at ~1.5s, and a concat of 4s+4s probes at ~8s.

## Provenance

Every output registers in the media registry with `provenance.operation`, the exact
`editJob` id, and `inputAssets`/`inputFiles` linkage. Outputs appear in the Media Hub like
any other asset. The job row stores the full ffmpeg argv; expand it in the UI to see exactly
what ran.

## Inputs

Asset ids from the media registry (`med_…`) or absolute file paths, mixed freely. Missing
inputs fail before ffmpeg runs; corrupt inputs surface ffmpeg's real error in the job row.

## Verification

- `node --test test/editing.test.js` — RUB-EDIT-01/02/03 on ffmpeg-generated source media:
  duration honesty, stream composition, provenance chain, honest refusals and real ffmpeg
  error surfacing.
- `npm run verify:editing` — real-browser smoke: trim through the operator UI, probe metadata
  in the jobs list, inspectable argv, server-side invariants, ledger evidence.

## What it is not

Not a nonlinear editor (no timeline, tracks, keyframes, transitions, color grading, titles
beyond what ffmpeg drawtext does in the capture studio). Not a DAW — audio operations are
clip-level only. Not a batch queue — jobs run synchronously in the request; large files take
real time and the UI says so.
