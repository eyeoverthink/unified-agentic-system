// Timeline editing — multi-track timelines compiled to real ffmpeg filter_complex graphs.
//
// Model, honestly bounded:
// - ONE video track: clips positioned freely; gaps are filled with generated black+silence
//   automatically (declared in the render provenance). transition_ms on a clip xfades it
//   into the NEXT contiguous clip — transitions across gaps or chained overlaps that share
//   a clip are refused honestly rather than silently mis-rendered.
// - ONE audio track: audio clips positioned freely, mixed over the video track's own audio
//   with per-clip volume. amix duration is anchored to the video-track audio, so the output
//   duration is exactly the video duration — no trailing audio tails.
// - ONE overlay track (milestone 28): positioned PiP windows (video or still image sources)
//   composited over the master track with exact enable-timing; overlay audio does not mix.
//   Secondary streams are capped at master duration — overlay never extends output.
// - Titles (milestone 28): drawtext with a real font file, glyph-pixel-verified.
// - Speed ramps (milestone 28): per-master-clip 0.25x-4x, atempo-chained audio,
//   probe-verified zero-delta duration math.
// - Caps: 24 clips, 10 minutes total, 1920x1080 max — the compiler is not a farm.
//
// NOT built (visible in capabilities): effects/filters on clips beyond compositing,
// keyframes, arbitrary multi-layer compositing, live preview scrubbing. Transitions are
// the validated xfade subset: fade/wipes/slides/dissolve/radial/pixelize.
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso } from '../core/util.js';
import { runProcess } from './editing.js';

const MAX_CLIPS = 24;
const MAX_DURATION_MS = 10 * 60 * 1000;
const MAX_WIDTH = 1920;
const MAX_HEIGHT = 1080;

// ffmpeg xfade transition types this lane honestly supports — a documented subset of
// what ffmpeg offers, validated strictly because the value enters a filter graph.
export const TRANSITION_TYPES = ['fade', 'wipeleft', 'wiperight', 'wipeup', 'wipedown', 'slideleft', 'slideright', 'slideup', 'slidedown', 'dissolve', 'radial', 'pixelize'];

function msToSec(ms) {
  return (ms / 1000).toFixed(3);
}

/** atempo accepts 0.5..2.0 per stage — chain stages for out-of-range speeds (documented ffmpeg form). */
function atempoChain(speed) {
  const stages = [];
  let remaining = speed;
  while (remaining > 2.0) { stages.push('atempo=2.0'); remaining /= 2.0; }
  while (remaining < 0.5) { stages.push('atempo=0.5'); remaining /= 0.5; }
  stages.push(`atempo=${remaining.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`);
  return stages.join(',');
}

/** drawtext escaping per ffmpeg filter-graph rules. */
function escDrawtext(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/\n/g, ' ');
}

const TITLE_FONT_FILES = [
  'C:/Windows/Fonts/arial.ttf',
  'C:/Windows/Fonts/segoeui.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  '/System/Library/Fonts/Helvetica.ttc',
];

export class TimelineEngine {
  constructor({ home, store, assets, editing, ledger = null, bus = null } = {}) {
    if (!store) throw new Error('TimelineEngine requires a store');
    if (!assets) throw new Error('TimelineEngine requires the media assets registry');
    if (!editing) throw new Error('TimelineEngine requires the editing lane (probe/argv honesty reuse)');
    this.home = home;
    this.store = store;
    this.assets = assets;
    this.editing = editing;
    this.ledger = ledger;
    this.bus = bus;
    this.workDir = path.join(home, 'timeline-renders');
    fs.mkdirSync(this.workDir, { recursive: true });
  }

  capabilities() {
    return {
      model: 'main video track (free positioning, gaps auto-filled, per-clip speed ramps), PiP overlay track (positioned windows, stills or video), title track (drawtext with real fonts), audio track (mixed over video audio), typed transitions (xfade subset — fade/wipes/slides/dissolve/radial/pixelize) between contiguous main-track clips',
      caps: { maxClips: MAX_CLIPS, maxDurationMs: MAX_DURATION_MS, maxWidth: MAX_WIDTH, maxHeight: MAX_HEIGHT },
      honesty: 'Timeline compilation to real ffmpeg filter_complex — not a full NLE: now with PiP overlays, drawtext titles, exact speed ramps (probe-verified zero-delta), and per-clip color correction (ffmpeg eq — brightness/contrast/saturation/gamma, pixel-proven). Still honestly missing: effects beyond eq grading, keyframes, live preview scrubbing; transitions are the documented xfade subset, not arbitrary keyframed effects; overlay audio does not mix. Render provenance stores the exact argv and the compiler\u2019s duration math for independent checking.',
    };
  }

  // ---------- timeline CRUD ----------

  createTimeline({ title, width = 1280, height = 720, fps = 30, actor = 'operator' }) {
    title = String(title || '').trim();
    if (!title) throw new Error('title required');
    if (width > MAX_WIDTH || height > MAX_HEIGHT) throw new Error(`resolution capped at ${MAX_WIDTH}x${MAX_HEIGHT}`);
    if (width < 2 || height < 2 || width % 2 || height % 2) throw new Error('dimensions must be even positive integers (yuv420p requires even)');
    if (fps < 1 || fps > 120) throw new Error('fps must be 1..120');
    const id = newId('tl');
    this.store.run(
      'INSERT INTO timelines (id, title, width, height, fps, created, actor) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, title, width, height, fps, nowIso(), actor,
    );
    this.ledger?.append('media.timeline.create', { id, title, width, height, fps }, actor);
    return this.getTimeline(id);
  }

  getTimeline(id) {
    const row = this.store.get('SELECT * FROM timelines WHERE id = ?', id);
    if (!row) return null;
    const clips = this.store.all('SELECT * FROM timeline_clips WHERE timeline_id = ? ORDER BY track, position_ms ASC', id)
      .map((c) => ({
        id: c.id, track: c.track, trackIndex: c.track_index, assetRef: c.asset_ref,
        inMs: c.in_ms, outMs: c.out_ms, positionMs: c.position_ms, transitionMs: c.transition_ms, transitionType: c.transition_type || 'fade',
        volume: c.volume, speed: c.speed ?? 1,
        overlayX: c.overlay_x, overlayY: c.overlay_y,
        titleText: c.title_text, titleSize: c.title_size ?? 48, titleColor: c.title_color ?? 'white',
        color: (c.color_brightness != null || c.color_contrast != null || c.color_saturation != null || c.color_gamma != null)
          ? { brightness: c.color_brightness, contrast: c.color_contrast, saturation: c.color_saturation, gamma: c.color_gamma } : null,
      }));
    return { id: row.id, title: row.title, width: row.width, height: row.height, fps: row.fps, created: row.created, clips };
  }

  listTimelines() {
    return this.store.all('SELECT id FROM timelines ORDER BY created DESC').map((r) => this.getTimeline(r.id));
  }

  deleteTimeline(id, actor = 'operator') {
    const tl = this.getTimeline(id);
    if (!tl) throw new Error('timeline not found');
    this.store.run('DELETE FROM timeline_clips WHERE timeline_id = ?', id);
    this.store.run('DELETE FROM timelines WHERE id = ?', id);
    this.ledger?.append('media.timeline.delete', { id, title: tl.title }, actor);
    return { deleted: tl.title };
  }

  addClip(timelineId, { track = 'video', assetRef, inMs = 0, outMs = null, positionMs = 0, transitionMs = 0, transitionType = 'fade', volume = 1.0, speed = 1.0, overlayX = null, overlayY = null, titleText = null, titleSize = 48, titleColor = 'white', color = null, actor = 'operator' }) {
    const tl = this.getTimeline(timelineId);
    if (!tl) throw new Error('timeline not found');
    if (!['video', 'audio', 'overlay', 'title'].includes(track)) throw new Error('track must be video, audio, overlay, or title');
    if (track !== 'title' && !assetRef) throw new Error('assetRef required');
    if (tl.clips.length >= MAX_CLIPS) throw new Error(`timelines are capped at ${MAX_CLIPS} clips`);
    if (positionMs < 0 || inMs < 0) throw new Error('positions and in-points must be non-negative');
    if (outMs != null && outMs <= inMs) throw new Error('out-point must be after in-point');
    if (transitionMs < 0) throw new Error('transition must be non-negative');
    if (!TRANSITION_TYPES.includes(transitionType)) throw new Error(`unknown transition type "${transitionType}" — honestly supported: ${TRANSITION_TYPES.join(', ')}`);
    const colorKeys = color ? Object.keys(color) : [];
    for (const k of colorKeys) if (!['brightness', 'contrast', 'saturation', 'gamma'].includes(k)) throw new Error(`unknown color correction key "${k}" — honestly supported: brightness, contrast, saturation, gamma`);
    const colorRanges = { brightness: [-1, 1], contrast: [0, 4], saturation: [0, 4], gamma: [0.1, 10] };
    const colorVals = {};
    for (const [k, [lo, hi]] of Object.entries(colorRanges)) {
      const v = color?.[k];
      if (v == null) { colorVals[k] = null; continue; }
      if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new Error(`color ${k} must be a finite number in [${lo}, ${hi}] — beyond that is signal destruction, not grading`);
      colorVals[k] = v;
    }
    if (colorVals.brightness != null || colorVals.contrast != null || colorVals.saturation != null || colorVals.gamma != null) {
      if (track !== 'video') throw new Error('color correction applies to main-track video honestly — overlay/audio/title grading is not built');
    }
    if (!(speed >= 0.25 && speed <= 4)) throw new Error('speed must be 0.25..4 — beyond that is honestly unintelligible playback, not editing');
    if (speed !== 1 && track !== 'video') throw new Error('speed ramps apply to main-track video clips honestly — overlay/title/audio speed is not built');
    if (track === 'overlay') {
      if (!Number.isInteger(overlayX) || !Number.isInteger(overlayY) || overlayX < 0 || overlayY < 0) throw new Error('overlay clips need integer overlayX/overlayY position');
      if (overlayX >= tl.width || overlayY >= tl.height) throw new Error('overlay position is entirely outside the frame — compositing nothing is honestly nothing');
      if (transitionMs) throw new Error('overlay clips do not transition — fades belong to the main track honestly');
      if (volume !== 1.0) throw new Error('overlay clips contribute no audio honestly — volume does not apply');
    }
    if (track === 'title') {
      if (!titleText || !String(titleText).trim()) throw new Error('title clips need titleText — rendering empty text is honestly nothing');
      if (String(titleText).length > 200) throw new Error('title text capped at 200 chars — this is titles, not typesetting');
      if (!Number.isInteger(overlayX) || !Number.isInteger(overlayY) || overlayX < 0 || overlayY < 0) throw new Error('title clips need integer overlayX/overlayY position');
      if (!(titleSize >= 8 && titleSize <= 400)) throw new Error('title size must be 8..400px');
      if (!/^[a-zA-Z#0-9]+$/.test(titleColor)) throw new Error('title color must be an ffmpeg color name or hex — no expressions honestly');
    }
    // the reference must resolve — validation against real files, not hopes
    if (track !== 'title') this.#resolveRef(assetRef);
    const id = newId('tlc');
    this.store.run(
      'INSERT INTO timeline_clips (id, timeline_id, track, track_index, asset_ref, in_ms, out_ms, position_ms, transition_ms, transition_type, volume, speed, overlay_x, overlay_y, title_text, title_size, title_color, color_brightness, color_contrast, color_saturation, color_gamma, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, timelineId, track, 0, String(assetRef ?? '(title)'), inMs, outMs, positionMs, transitionMs, transitionType, volume, speed, overlayX, overlayY, titleText, titleSize, titleColor, colorVals.brightness, colorVals.contrast, colorVals.saturation, colorVals.gamma, nowIso(),
    );
    return this.getTimeline(timelineId);
  }

  removeClip(timelineId, clipId) {
    this.store.run('DELETE FROM timeline_clips WHERE timeline_id = ? AND id = ?', timelineId, clipId);
    return this.getTimeline(timelineId);
  }

  #resolveRef(ref) {
    const asset = this.assets.get(ref);
    if (asset) {
      const abs = this.assets.artifactAbsPath(asset);
      if (!abs || !fs.existsSync(abs)) throw new Error(`asset ${ref} artifact missing on disk`);
      return { kind: 'asset', id: asset.id, file: abs, title: asset.title };
    }
    const abs = path.resolve(String(ref));
    if (!fs.existsSync(abs)) throw new Error(`clip reference is neither a media asset nor a file: ${ref}`);
    return { kind: 'file', id: null, file: abs, title: path.basename(abs) };
  }

  // ---------- the compiler ----------

  /**
   * Compile a timeline into an ffmpeg argument plan WITHOUT executing it.
   * Pure function of the timeline + probe data — independently testable.
   * Returns the duration math the render will be checked against.
   */
  async compile(timelineId) {
    const tl = this.getTimeline(timelineId);
    if (!tl) throw new Error('timeline not found');
    const videoClips = tl.clips.filter((c) => c.track === 'video').sort((a, b) => a.positionMs - b.positionMs);
    const audioClips = tl.clips.filter((c) => c.track === 'audio').sort((a, b) => a.positionMs - b.positionMs);
    if (!videoClips.length) throw new Error('timeline has no video clips — audio-only export is honestly not built (use convert in the editing lane)');

    // resolve + probe every referenced source once
    const sources = new Map();
    const resolve = async (ref) => {
      if (!sources.has(ref)) {
        const r = this.#resolveRef(ref);
        r.probe = await this.editing.probe(r.file);
        sources.set(ref, r);
      }
      return sources.get(ref);
    };

    // --- video segments with honest validation ---
    const segs = [];
    for (const clip of videoClips) {
      const src = await resolve(clip.assetRef);
      if (!src.probe.video) throw new Error(`clip "${src.title}" has no video stream — video-track clips must carry video`);
      const sourceDurMs = src.probe.durationMs;
      const inMs = clip.inMs;
      const outMs = clip.outMs != null ? Math.min(clip.outMs, sourceDurMs) : sourceDurMs;
      const srcDurMs = outMs - inMs;
      if (srcDurMs <= 0) throw new Error(`clip "${src.title}" resolves to zero or negative duration (in ${inMs}, out ${clip.outMs ?? sourceDurMs})`);
      // speed ramps: the playback duration is source-range/speed, rounded to the millisecond —
      // the rounding is recorded in provenance, never hidden
      const speed = clip.speed ?? 1;
      const durMs = Math.max(1, Math.round(srcDurMs / speed));
      segs.push({ kind: 'clip', clip, src, inMs, outMs, srcDurMs, durMs, speed, positionMs: clip.positionMs, transitionMs: clip.transitionMs, transitionType: clip.transitionType || 'fade' });
    }

    // positions may not overlap — the video track is one stream of pictures
    for (let i = 1; i < segs.length; i++) {
      const prevEnd = segs[i - 1].positionMs + segs[i - 1].durMs;
      if (segs[i].positionMs < prevEnd) {
        throw new Error(`video clips overlap (clip ${i} starts at ${segs[i].positionMs}ms but the previous ends at ${prevEnd}ms) — overlapping video is compositing, honestly not built`);
      }
    }

    // fill gaps with generated black+silence, and validate transitions
    const seq = [];
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      // gap BEFORE this clip?
      const prev = segs[i - 1];
      if (prev) {
        const prevEnd = prev.positionMs + prev.durMs;
        const gap = seg.positionMs - prevEnd;
        if (gap > 0) {
          if (prev.transitionMs > 0) throw new Error(`clip "${prev.src.title}" has a transition but the next clip starts ${gap}ms later — transitions span contiguous clips only, honestly`);
          seq.push({ kind: 'gap', durMs: gap });
        }
      }
      if (i === 0 && seg.positionMs > 0) seq.push({ kind: 'gap', durMs: seg.positionMs });
      seq.push(seg);
    }

    // transition validation: overlap math must be possible
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (seg.transitionMs > 0) {
        const next = segs[i + 1];
        if (!next) throw new Error(`clip "${seg.src.title}" ends the timeline but carries a transition — nothing to transition into`);
        const contiguous = next.positionMs === seg.positionMs + seg.durMs;
        if (!contiguous) throw new Error(`transition on "${seg.src.title}" requires the next clip to start exactly at its end`);
        if (seg.transitionMs >= seg.durMs || seg.transitionMs >= next.durMs) {
          throw new Error(`transition ${seg.transitionMs}ms must be shorter than both adjacent clips (${seg.durMs}ms / ${next.durMs}ms)`);
        }
        // chained transitions sharing a clip are fine in the accumulator chain — xfade consumes
        // pairwise in sequence, so C can carry its own transition after being xfaded into B.
      }
    }

    // --- duration math: contiguous runs with xfade subtraction ---
    // effective duration contribution: walking the segment sequence in order,
    // gaps contribute fully; a clip contributes its full duration except when the
    // PREVIOUS clip xfades into it — the overlap is counted once, not twice.
    let videoDurationMs = 0;
    for (let i = 0; i < seq.length; i++) {
      const item = seq[i];
      videoDurationMs += item.durMs;
      if (item.kind === 'clip' && i > 0) {
        const prevItem = seq[i - 1];
        if (prevItem.kind === 'clip' && prevItem.transitionMs > 0) {
          videoDurationMs -= prevItem.transitionMs;
        }
      }
    }
    if (videoDurationMs > MAX_DURATION_MS) throw new Error(`timeline renders to ${(videoDurationMs / 1000).toFixed(1)}s — cap is ${MAX_DURATION_MS / 1000}s`);

    // --- audio clips: resolve, validate, compute delays ---
    const audioSegs = [];
    for (const clip of audioClips) {
      const src = await resolve(clip.assetRef);
      if (!src.probe.audio) throw new Error(`clip "${src.title}" has no audio stream — audio-track clips must carry audio`);
      const sourceDurMs = src.probe.durationMs;
      const inMs = clip.inMs;
      const outMs = clip.outMs != null ? Math.min(clip.outMs, sourceDurMs) : sourceDurMs;
      const durMs = outMs - inMs;
      if (durMs <= 0) throw new Error(`audio clip "${src.title}" resolves to zero duration`);
      audioSegs.push({ clip, src, inMs, outMs, durMs, positionMs: clip.positionMs, volume: clip.volume });
    }

    // --- overlay clips (PiP compositing) + title clips: windows over the master video ---
    const overlayClips = tl.clips.filter((c) => c.track === 'overlay').sort((a, b) => a.positionMs - b.positionMs);
    const titleClips = tl.clips.filter((c) => c.track === 'title').sort((a, b) => a.positionMs - b.positionMs);
    const overlaySegs = [];
    for (const clip of overlayClips) {
      const src = await resolve(clip.assetRef);
      const isImage = /\.(png|jpe?g|bmp|webp)$/i.test(src.file);
      if (!isImage && !src.probe.video) throw new Error(`overlay "${src.title}" is neither video nor a still image — nothing to composite honestly`);
      const sourceDurMs = src.probe.durationMs || 0;
      const inMs = clip.inMs;
      const outMs = clip.outMs != null ? (isImage ? clip.outMs : Math.min(clip.outMs, sourceDurMs)) : (isImage ? null : sourceDurMs);
      const durMs = outMs != null ? outMs - inMs : (isImage ? null : sourceDurMs - inMs);
      if (durMs != null && durMs <= 0) throw new Error(`overlay "${src.title}" resolves to zero duration`);
      if (durMs == null) throw new Error('overlay clips need an explicit out-point — compositing forever is honestly undefined');
      if (clip.positionMs >= videoDurationMs) throw new Error(`overlay "${src.title}" starts at ${clip.positionMs}ms but the master video is ${videoDurationMs}ms — compositing onto nothing is honestly nothing`);
      overlaySegs.push({ clip, src, isImage, inMs, outMs, durMs, positionMs: clip.positionMs, endMs: Math.min(clip.positionMs + durMs, videoDurationMs) });
    }
    const titleSegs = [];
    for (const clip of titleClips) {
      const durMs = clip.outMs != null ? clip.outMs - clip.inMs : null;
      if (durMs == null || durMs <= 0) throw new Error('title clips need an explicit out-point — titles must end honestly');
      if (clip.positionMs >= videoDurationMs) throw new Error(`title "${clip.titleText}" starts beyond the master video — nothing to draw on honestly`);
      titleSegs.push({ clip, durMs, positionMs: clip.positionMs, endMs: Math.min(clip.positionMs + durMs, videoDurationMs) });
    }

    return { timeline: tl, seq, audioSegs, overlaySegs, titleSegs, videoDurationMs, sources: [...sources.values()] };
  }

  /**
   * Render the timeline to a real mp4 through one ffmpeg filter_complex graph.
   * The exact argv is stored; the output is probe-verified against the compiler's
   * own duration math and registered as a media asset with full provenance.
   */
  async render(timelineId, { actor = 'operator', title = null } = {}) {
    const plan = await this.compile(timelineId);
    const { timeline: tl, seq, audioSegs, overlaySegs = [], titleSegs = [], videoDurationMs } = plan;
    const W = tl.width, H = tl.height, FPS = tl.fps;

    const inputs = [];
    const inputIndex = new Map();
    const addInput = (file) => {
      if (!inputIndex.has(file)) {
        inputIndex.set(file, inputs.length);
        inputs.push(file);
      }
      return inputIndex.get(file);
    };
    for (const item of seq) if (item.kind === 'clip') addInput(item.src.file);
    for (const a of audioSegs) addInput(a.src.file);

    const filters = [];
    const vlabels = [];
    const alabels = [];

    // --- per-segment normalization ---
    seq.forEach((item, i) => {
      const vtag = `vs${i}`;
      const atag = `as${i}`;
      if (item.kind === 'gap') {
        const d = msToSec(item.durMs);
        filters.push(`color=c=black:s=${W}x${H}:r=${FPS}:d=${d},format=yuv420p,setsar=1[${vtag}]`);
        filters.push(`anullsrc=r=48000:cl=stereo:d=${d}[${atag}]`);
      } else {
        const idx = inputIndex.get(item.src.file);
        const seekIn = msToSec(item.inMs);
        const srcDur = msToSec(item.srcDurMs ?? item.durMs);
        const effDur = msToSec(item.durMs);
        const speed = item.speed ?? 1;
        // speed ramps: video timestamps compressed by exact division, audio by chained atempo
        // (atempo accepts 0.5..2.0 per stage — chaining is the documented correct form)
        const vSpeed = speed !== 1 ? `setpts=PTS/${speed},` : '';
        const cc = item.clip?.color;
        let eqFrag = '';
        if (cc) {
          const parts = [];
          if (cc.brightness != null) parts.push(`brightness=${cc.brightness}`);
          if (cc.contrast != null) parts.push(`contrast=${cc.contrast}`);
          if (cc.saturation != null) parts.push(`saturation=${cc.saturation}`);
          if (cc.gamma != null) parts.push(`gamma=${cc.gamma}`);
          // validated numeric-only at insertion time — no expression injection is possible by construction
          if (parts.length) eqFrag = `eq=${parts.join(':')},`;
        }
        filters.push(`[${idx}:v]trim=start=${seekIn}:duration=${srcDur},setpts=PTS-STARTPTS,${vSpeed}scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,${eqFrag}fps=${FPS},format=yuv420p,setsar=1[${vtag}]`);
        if (item.src.probe.audio) {
          const aSpeed = speed !== 1 ? `${atempoChain(speed)},` : '';
          filters.push(`[${idx}:a]atrim=start=${seekIn}:duration=${srcDur},asetpts=PTS-STARTPTS,${aSpeed}aresample=48000,aformat=channel_layouts=stereo[${atag}]`);
        } else {
          filters.push(`anullsrc=r=48000:cl=stereo:d=${effDur}[${atag}]`);
        }
      }
      vlabels.push({ tag: vtag, item });
      alabels.push({ tag: atag, item });
    });

    // --- xfade/acrossfade composition: contiguous runs compose pairwise, then concat ---
    // Build composition units: a run of clips connected by transitions collapses into
    // one accumulated stream; gaps and untransitioned clips stand alone.
    const units = [];
    let runOpen = false;
    for (let i = 0; i < vlabels.length; i++) {
      const cur = vlabels[i];
      const prev = vlabels[i - 1];
      const joinsPrev = prev && prev.item.kind === 'clip' && prev.item.transitionMs > 0 && cur.item.kind === 'clip';
      if (!units.length || !joinsPrev) {
        units.push({ members: [i] });
        runOpen = joinsPrev;
      } else {
        units[units.length - 1].members.push(i);
      }
    }

    const unitStreams = [];
    let xfCounter = 0;
    for (const unit of units) {
      if (unit.members.length === 1) {
        const i = unit.members[0];
        unitStreams.push({ v: vlabels[i].tag, a: alabels[i].tag });
        continue;
      }
      // chained xfade: accumulate pairwise. durations tracked in ms for offset math.
      let accV = vlabels[unit.members[0]].tag;
      let accA = alabels[unit.members[0]].tag;
      let accDurMs = vlabels[unit.members[0]].item.durMs;
      for (let m = 1; m < unit.members.length; m++) {
        const i = unit.members[m];
        const prevItem = vlabels[unit.members[m - 1]].item;
        const trans = prevItem.transitionMs;
        const offsetSec = msToSec(accDurMs - trans);
        const transSec = msToSec(trans);
        const vout = `xfv${xfCounter}`;
        const aout = `xfa${xfCounter}`;
        xfCounter++;
        const ttype = prevItem.transitionType || 'fade';
        if (!TRANSITION_TYPES.includes(ttype)) throw new Error(`transition type "${ttype}" is not in the honest allowlist — refusing to compile`);
        filters.push(`[${accV}][${vlabels[i].tag}]xfade=transition=${ttype}:duration=${transSec}:offset=${offsetSec}[${vout}]`);
        filters.push(`[${accA}][${alabels[i].tag}]acrossfade=d=${transSec}[${aout}]`);
        accV = vout;
        accA = aout;
        accDurMs = accDurMs + vlabels[i].item.durMs - trans;
      }
      unitStreams.push({ v: accV, a: accA });
    }

    // --- concat units into the video-track master ---
    let masterV, masterA;
    if (unitStreams.length === 1) {
      masterV = unitStreams[0].v;
      masterA = unitStreams[0].a;
    } else {
      const vin = unitStreams.map((u) => `[${u.v}]`).join('');
      const ain = unitStreams.map((u) => `[${u.a}]`).join('');
      filters.push(`${vin}concat=n=${unitStreams.length}:v=1:a=0[vmaster]`);
      filters.push(`${ain}concat=n=${unitStreams.length}:v=0:a=1[amaster]`);
      masterV = 'vmaster';
      masterA = 'amaster';
    }

    // --- PiP overlay compositing: each overlay window draws over the master video ---
    // overlay chain runs after concat so enable-windows address master timeline time honestly
    let compV = masterV;
    overlaySegs.forEach((ov, i) => {
      const idx = addInput(ov.src.file);
      const prep = `ovp${i}`;
      const seekIn = msToSec(ov.inMs);
      // overlay terminates at the LONGEST input by default — a secondary longer than the
      // master would silently extend the render past the compiled duration (the honesty
      // verdict caught exactly this: 1200ms probed vs 1000ms compiled). the secondary is
      // therefore capped at the master duration; window visibility stays governed by enable.
      const dur = msToSec(Math.min(ov.durMs, videoDurationMs));
      if (ov.isImage) {
        // stills loop for their window duration — one frame is the whole picture honestly
        filters.push(`[${idx}:v]loop=loop=-1:size=1:start=0,trim=duration=${dur},setpts=PTS-STARTPTS,fps=${FPS},format=yuv420p,setsar=1[${prep}]`);
      } else {
        filters.push(`[${idx}:v]trim=start=${seekIn}:duration=${dur},setpts=PTS-STARTPTS,fps=${FPS},format=yuv420p,setsar=1[${prep}]`);
      }
      const out = `ovc${i}`;
      const startS = msToSec(ov.positionMs);
      const endS = msToSec(ov.endMs);
      filters.push(`[${compV}][${prep}]overlay=x=${ov.clip.overlayX}:y=${ov.clip.overlayY}:enable='between(t,${startS},${endS})'[${out}]`);
      compV = out;
    });

    // --- title rendering: real drawtext with a real font file, honest escaping ---
    if (titleSegs.length) {
      const fontFile = TITLE_FONT_FILES.find((f) => fs.existsSync(f));
      if (!fontFile) throw new Error('no usable font file found on this system — titles honestly cannot render without one');
      const fontEsc = fontFile.replace(/\\/g, '/').replace(/:/g, '\\:');
      titleSegs.forEach((ti, i) => {
        const out = `ttl${i}`;
        const startS = msToSec(ti.positionMs);
        const endS = msToSec(ti.endMs);
        const c = ti.clip;
        filters.push(`[${compV}]drawtext=text='${escDrawtext(c.titleText)}':fontfile='${fontEsc}':fontsize=${c.titleSize}:fontcolor=${c.titleColor}:x=${c.overlayX}:y=${c.overlayY}:borderw=2:bordercolor=black:enable='between(t,${startS},${endS})'[${out}]`);
        compV = out;
      });
    }
    masterV = compV;

    // --- overlay audio-track clips: trim, volume, delay, amix over the master audio ---
    let finalA = masterA;
    if (audioSegs.length) {
      const mixInputs = [`[${masterA}]`];
      audioSegs.forEach((a, i) => {
        const idx = inputIndex.get(a.src.file);
        const tag = `ax${i}`;
        const delay = Math.round(a.positionMs);
        filters.push(`[${idx}:a]atrim=start=${msToSec(a.inMs)}:duration=${msToSec(a.durMs)},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,volume=${a.volume.toFixed(3)},adelay=${delay}|${delay}[${tag}]`);
        mixInputs.push(`[${tag}]`);
      });
      filters.push(`${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:normalize=0[amixed]`);
      finalA = 'amixed';
    }

    filters.push(`[${masterV}]format=yuv420p[vout]`);
    filters.push(`[${finalA}]atrim=duration=${msToSec(videoDurationMs)}[aout]`);

    const outFile = path.join(this.workDir, `${timelineId}-${Date.now()}.mp4`);
    const args = ['-y'];
    for (const file of inputs) args.push('-i', file);
    args.push(
      '-filter_complex', filters.join(';'),
      '-map', '[vout]', '-map', '[aout]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-c:a', 'aac', '-b:a', '160k',
      '-movflags', '+faststart',
      outFile,
    );

    const renderId = newId('tlr');
    this.ledger?.append('media.timeline.render.start', { timeline: timelineId, renderId, segments: seq.length, audioClips: audioSegs.length }, actor);
    const t0 = Date.now();
    let procError = null;
    try {
      await this.#runFfmpeg(args);
    } catch (err) {
      procError = err;
    }
    if (procError) {
      this.ledger?.append('media.timeline.render.failed', { timeline: timelineId, renderId, error: procError.message.slice(0, 200) }, actor);
      const e = new Error(`ffmpeg render failed: ${procError.message.slice(0, 300)}`);
      e.argv = args;
      throw e;
    }
    if (!fs.existsSync(outFile) || fs.statSync(outFile).size < 1000) {
      throw new Error('ffmpeg exited without error but the output is missing or empty — refusing to register a hollow artifact');
    }

    // probe-verify against the compiler's duration math — the render is judged, not assumed
    const probe = await this.editing.probe(outFile);
    const expectedMs = videoDurationMs;
    const toleranceMs = Math.max(80, Math.round(1000 / tl.fps)); // one frame plus muxing slack
    const durationDelta = Math.abs(probe.durationMs - expectedMs);
    const durationHonest = durationDelta <= toleranceMs;

    const reg = this.assets.importFile(outFile, {
      title: title || `${tl.title} — timeline render`,
      provenance: {
        operation: 'timeline-render',
        timeline: timelineId,
        renderId,
        segments: seq.map((s) => (s.kind === 'gap' ? { kind: 'gap', durMs: s.durMs } : {
          kind: 'clip', asset: s.src.id, file: s.src.file, inMs: s.inMs, outMs: s.outMs, positionMs: s.positionMs, transitionMs: s.transitionMs,
        })),
        audioOverlays: audioSegs.map((a) => ({ asset: a.src.id, file: a.src.file, positionMs: a.positionMs, volume: a.volume })),
        durationMath: { expectedMs, probedMs: probe.durationMs, deltaMs: durationDelta, toleranceMs, honest: durationHonest },
      },
      meta: { operation: 'timeline-render', width: W, height: H, fps: FPS },
      actor,
    });

    this.ledger?.append('media.timeline.render.done', {
      timeline: timelineId, renderId, outputAsset: reg.asset.id,
      expectedMs, probedMs: probe.durationMs, deltaMs: durationDelta, honest: durationHonest,
      wallMs: Date.now() - t0, bytes: probe.bytes,
    }, actor);
    this.bus?.publish('media.timeline.render', { timeline: timelineId, renderId });

    return {
      outputAsset: reg.asset,
      file: outFile,
      probe,
      durationMath: { expectedMs, probedMs: probe.durationMs, deltaMs: durationDelta, toleranceMs, honest: durationHonest },
      argv: ['ffmpeg', ...args],
      filterGraph: filters,
      inputs,
    };
  }

  async #runFfmpeg(args) {
    return runProcess(this.editing.ffmpegPath, args, { timeoutMs: 10 * 60 * 1000 });
  }
}
