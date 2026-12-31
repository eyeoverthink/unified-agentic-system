// Capture Studio — the OBS-like lane. Scenes compose sources (browser tabs via CDP screencast,
// desktop regions via the Windows bridge, static images, text) onto a canvas; recordings capture
// real frames live and composite+encode them through ffmpeg at stop.
//
// Honest architecture, declared in the UI and docs:
// - Encoding is post-capture, not live: frames land on disk during recording and ffmpeg runs at
//   stop. There is no live RTMP/streaming output and no monitor output.
// - Frame timing is honest: per-frame capture timestamps are written into ffmpeg concat manifests
//   with real durations — the output video reflects actual capture jitter instead of a pretend
//   constant fps.
// - No audio in v1: silent video only, declared in every probe result.
// - ffmpeg is a real external dependency: when absent, recording refuses honestly instead of
//   pretending to encode.
// - Screen-region sources go through the desktop bridge and are PowerShell-round-trip bound —
//   honest low frame rates, measured not assumed.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';

const nowIso = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// JPEG SOF ground-truth dimensions — the bytes that would actually reach the encoder,
// never the metadata's claim. Returns null when unparseable (caller treats as unknown).
export function jpegDimensions(buf) {
  if (buf.length < 11 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let off = 2;
  while (off < buf.length - 9) {
    if (buf[off] !== 0xff) { off += 1; continue; }
    const marker = buf[off + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue; }
    off += 2 + buf.readUInt16BE(off + 2);
  }
  return null;
}

// PNG IHDR ground truth — width/height are always bytes 16..24 of a valid PNG.
export function pngDimensions(buf) {
  if (buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const MAX_SOURCES_PER_SCENE = 8;
const MAX_RECORDING_MS = 10 * 60 * 1000;
const MIN_DIMENSION = 16;
const MAX_DIMENSION = 7680;

export const SOURCE_KINDS = Object.freeze(['browser', 'screen', 'image', 'text']);

const DEFAULT_FONT_FILES = [
  'C:/Windows/Fonts/arial.ttf',
  'C:/Windows/Fonts/segoeui.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  '/System/Library/Fonts/Helvetica.ttc',
];

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function validatePlacement(source, index) {
  if (!source || typeof source !== 'object') throw new Error(`source ${index}: must be an object`);
  if (!SOURCE_KINDS.includes(source.kind)) throw new Error(`source ${index}: kind must be one of ${SOURCE_KINDS.join(', ')}`);
  const out = {
    kind: source.kind,
    x: clampInt(source.x, 0, MAX_DIMENSION, 0),
    y: clampInt(source.y, 0, MAX_DIMENSION, 0),
    width: clampInt(source.width, MIN_DIMENSION, MAX_DIMENSION, 0),
    height: clampInt(source.height, MIN_DIMENSION, MAX_DIMENSION, 0),
  };
  if (!out.width || !out.height) throw new Error(`source ${index}: width and height are required (>= ${MIN_DIMENSION})`);
  if (source.kind === 'browser') {
    if (!source.url || !/^https?:\/\//i.test(String(source.url))) throw new Error(`source ${index}: browser sources require an http(s) url`);
    out.url = String(source.url);
  } else if (source.kind === 'screen') {
    if (!source.sessionId) throw new Error(`source ${index}: screen sources require a desktop-control sessionId`);
    out.sessionId = String(source.sessionId);
    out.clip = source.clip && typeof source.clip === 'object' ? {
      x: clampInt(source.clip.x, 0, MAX_DIMENSION, 0),
      y: clampInt(source.clip.y, 0, MAX_DIMENSION, 0),
      width: clampInt(source.clip.width, MIN_DIMENSION, MAX_DIMENSION, out.width),
      height: clampInt(source.clip.height, MIN_DIMENSION, MAX_DIMENSION, out.height),
    } : null;
  } else if (source.kind === 'image') {
    if (!source.file || typeof source.file !== 'string') throw new Error(`source ${index}: image sources require a file path`);
    out.file = source.file;
  } else if (source.kind === 'text') {
    const text = String(source.text || '').trim();
    if (!text) throw new Error(`source ${index}: text sources require text`);
    if (text.length > 500) throw new Error(`source ${index}: text limited to 500 characters`);
    out.text = text;
    out.fontSize = clampInt(source.fontSize, 8, 400, 48);
    out.color = /^#[0-9a-fA-F]{6}$/.test(String(source.color || '')) ? String(source.color) : '#ffffff';
    out.fontFile = source.fontFile ? String(source.fontFile) : null;
  }
  return out;
}

function runProcess(cmd, args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${path.basename(cmd)} failed: ${stderr?.slice(-400) || err.message}`));
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function escConcatPath(file) {
  return file.replace(/\\/g, '/').replace(/'/g, "'\\''");
}

function escDrawtext(text) {
  // drawtext special chars: \ : ' % — escape for filter-graph then for the filter itself
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/,/g, '\\,')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/;/g, '\\;');
}

export class StudioEngine {
  constructor({ home, store, ledger = null, bus = null, desktopBridge = null, browserManager = null, ffmpegPath = null, ffprobePath = null } = {}) {
    if (!home) throw new Error('StudioEngine requires a home directory');
    if (!store) throw new Error('StudioEngine requires a store');
    this.home = home;
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.desktopBridge = desktopBridge;
    this.browserManager = browserManager;
    this.ffmpegPath = ffmpegPath || process.env.UAS_FFMPEG || 'ffmpeg';
    this.ffprobePath = ffprobePath || process.env.UAS_FFPROBE || 'ffprobe';
    this.rootDir = path.join(home, 'studio');
    fs.mkdirSync(this.rootDir, { recursive: true });
    this.active = new Map();
    this._ffmpegAvailable = null;
  }

  capabilities() {
    return {
      sources: [...SOURCE_KINDS],
      compositor: 'ffmpeg filter_complex (real overlay chain, not a mock)',
      encoding: 'post-capture — frames are written live, encoding happens at stop',
      maxRecordingMinutes: MAX_RECORDING_MS / 60000,
      audio: false,
      streaming: false,
      honesty: 'Encoding is post-capture, not live; there is no streaming output and no audio track. Frame timing uses per-frame measured durations, not a pretend constant fps. Screen-region sources are PowerShell-round-trip bound (low fps, measured). ffmpeg is a real external dependency — recording refuses honestly when it is absent.',
    };
  }

  async ffmpegAvailable() {
    if (this._ffmpegAvailable !== null) return this._ffmpegAvailable;
    try {
      const { stdout } = await runProcess(this.ffmpegPath, ['-version'], { timeoutMs: 10000 });
      this._ffmpegAvailable = { ok: true, version: (stdout.match(/ffmpeg version (\S+)/) || [])[1] || 'unknown' };
    } catch {
      this._ffmpegAvailable = { ok: false, version: null };
    }
    return this._ffmpegAvailable;
  }

  // ---- scenes ----

  createScene({ name, width = 1280, height = 720, fps = 10, sources = [], actor = 'operator' } = {}) {
    const clean = String(name || '').trim();
    if (!clean || clean.length > 120) throw new Error('scene name required (1-120 chars)');
    if (this.store.get('SELECT id FROM studio_scenes WHERE name = ?', clean)) throw new Error(`scene "${clean}" already exists`);
    if (!Array.isArray(sources) || sources.length === 0) throw new Error('a scene needs at least one source — an empty composition records nothing');
    if (sources.length > MAX_SOURCES_PER_SCENE) throw new Error(`scenes are bounded to ${MAX_SOURCES_PER_SCENE} sources`);
    const scene = {
      id: newId('scene'),
      name: clean,
      width: clampInt(width, MIN_DIMENSION, MAX_DIMENSION, 1280),
      height: clampInt(height, MIN_DIMENSION, MAX_DIMENSION, 720),
      fps: clampInt(fps, 1, 30, 10),
      sources: sources.map(validatePlacement),
    };
    const now = nowIso();
    this.store.run(
      'INSERT INTO studio_scenes (id, name, width, height, fps, sources_json, created, updated, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      scene.id, scene.name, scene.width, scene.height, scene.fps, JSON.stringify(scene.sources), now, now, actor,
    );
    this.ledger?.append('studio.scene.create', { id: scene.id, name: scene.name, width: scene.width, height: scene.height, sources: scene.sources.length }, actor);
    return { scene: this.getScene(scene.id) };
  }

  getScene(id) {
    const row = this.store.get('SELECT * FROM studio_scenes WHERE id = ?', id);
    if (!row) return null;
    return { ...row, sources: JSON.parse(row.sources_json || '[]') };
  }

  listScenes() {
    return this.store.all('SELECT * FROM studio_scenes ORDER BY created DESC').map((row) => ({ ...row, sources: JSON.parse(row.sources_json || '[]') }));
  }

  deleteScene(id, { actor = 'operator' } = {}) {
    const scene = this.getScene(id);
    if (!scene) throw new Error(`scene not found: ${id}`);
    const activeRecording = this.store.get("SELECT id FROM studio_recordings WHERE scene_id = ? AND status = 'recording'", id);
    if (activeRecording) throw new Error('scene has an active recording — stop it first');
    this.store.run('DELETE FROM studio_scenes WHERE id = ?', id);
    this.ledger?.append('studio.scene.delete', { id, name: scene.name }, actor);
    return { deleted: id };
  }

  // ---- recordings ----

  listRecordings({ limit = 50 } = {}) {
    return this.store.all('SELECT * FROM studio_recordings ORDER BY started DESC LIMIT ?', clampInt(limit, 1, 200, 50));
  }

  getRecording(id) {
    return this.store.get('SELECT * FROM studio_recordings WHERE id = ?', id) || null;
  }

  async startRecording({ sceneId, actor = 'operator' } = {}) {
    const scene = this.getScene(sceneId);
    if (!scene) throw new Error(`scene not found: ${sceneId}`);
    const ffmpeg = await this.ffmpegAvailable();
    if (!ffmpeg.ok) throw new Error('ffmpeg is not available on this machine — the studio does not pretend to encode without it. Install ffmpeg or set UAS_FFMPEG.');
    if ([...this.active.values()].some((r) => r.sceneId === sceneId)) throw new Error(`scene "${scene.name}" is already recording`);

    const id = newId('rec');
    const dir = path.join(this.rootDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const now = nowIso();
    this.store.run(
      'INSERT INTO studio_recordings (id, scene_id, started, status, actor) VALUES (?, ?, ?, ?, ?)',
      id, sceneId, now, 'recording', actor,
    );
    this.ledger?.append('studio.recording.start', { id, scene: scene.name }, actor);

    const rec = {
      id,
      sceneId,
      scene,
      dir,
      startedAt: Date.now(),
      status: 'recording',
      framesCaptured: 0,
      sources: [],
      stopRequested: false,
      error: null,
    };
    this.active.set(id, rec);

    // Wire each dynamic source. Failures here abort the recording honestly — a scene that
    // cannot capture its sources must not produce a silent empty video.
    try {
      for (let i = 0; i < scene.sources.length; i++) {
        const source = scene.sources[i];
        if (source.kind === 'browser') {
          rec.sources.push(await this.#wireBrowserSource(rec, source, i));
        } else if (source.kind === 'screen') {
          rec.sources.push(this.#wireScreenSource(rec, source, i));
        } else {
          rec.sources.push({ index: i, source, kind: source.kind, frames: 0 });
        }
      }
    } catch (err) {
      await this.#teardown(rec);
      this.store.run("UPDATE studio_recordings SET status = 'failed', finished = ?, error = ? WHERE id = ?", nowIso(), `capture wiring failed: ${err.message}`, id);
      throw err;
    }

    rec.timer = setInterval(() => this.#captureTick(rec), Math.max(50, Math.floor(1000 / scene.fps)));
    rec.timer.unref?.();
    rec.watchdog = setTimeout(() => {
      this.stopRecording({ recordingId: id, actor: 'system' }).catch(() => {});
    }, MAX_RECORDING_MS);
    rec.watchdog.unref?.();
    this.bus?.publish('studio.recording.started', { id, sceneId });
    return { recording: this.getRecording(id), scene };
  }

  async #wireBrowserSource(rec, source, index) {
    if (!this.browserManager) throw new Error('browser sources require the managed browser lane');
    const dir = path.join(rec.dir, `src${index}`);
    fs.mkdirSync(dir, { recursive: true });
    const state = {
      index, source, kind: 'browser', dir, frames: 0, framesDropped: 0, manifest: [], lastFrameAt: 0, pending: null, page: null,
    };
    const { cdp, close } = await this.browserManager.openPage(source.url, { width: source.width, height: source.height });
    state.cdp = cdp;
    state.closePage = close;
    await cdp.send('Page.enable', {}, { timeoutMs: 8000 }).catch(() => {});
    const onFrame = async (params) => {
      if (rec.stopRequested) return;
      try {
        const buf = Buffer.from(params.data, 'base64');
        // dimensional honesty: x264 dies mid-stream when input dimensions change, and the concat
        // demuxer cannot reconfigure — so frames at anything but the configured viewport are
        // encode-poison, never content. Chrome races its first screencast frame BEFORE the
        // device-metrics override applies (pre-resize window garbage, observed 837x540 vs 960x540);
        // dropping it is correctness, and the count discloses the drop rather than hiding it.
        const dim = jpegDimensions(buf);
        if (dim && (dim.width !== source.width || dim.height !== source.height)) {
          state.framesDropped += 1;
          await cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }, { timeoutMs: 4000 }).catch(() => {});
          return;
        }
        const seq = ++state.frames;
        const file = path.join(dir, `frame-${String(seq).padStart(5, '0')}.jpg`);
        fs.writeFileSync(file, buf);
        const now = Date.now();
        state.manifest.push({ file, at: now - rec.startedAt });
        state.lastFrameAt = now;
        rec.framesCaptured += 1;
        await cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }, { timeoutMs: 4000 }).catch(() => {});
      } catch { /* frame write errors are non-fatal; the gap lands honestly in the manifest timing */ }
    };
    state.offFrame = cdp.on?.('Page.screencastFrame', onFrame) || null;
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 80, everyNthFrame: 1 }, { timeoutMs: 8000 });
    state.captureMode = 'screencast';
    return state;
  }

  #wireScreenSource(rec, source, index) {
    if (!this.desktopBridge) throw new Error('screen sources require the desktop bridge');
    const session = this.desktopBridge.get(source.sessionId);
    if (!session) throw new Error(`desktop-control session not found: ${source.sessionId}`);
    if (session.status !== 'running') throw new Error(`desktop-control session is ${session.status} — screen sources need a running session`);
    const dir = path.join(rec.dir, `src${index}`);
    fs.mkdirSync(dir, { recursive: true });
    return { index, source, kind: 'screen', dir, frames: 0, framesDropped: 0, frameWidth: 0, frameHeight: 0, manifest: [], lastFrameAt: 0, busy: false };
  }

  async #captureTick(rec) {
    if (rec.stopRequested) return;
    // Screen sources are polled per tick; browser sources self-push through screencast events.
    for (const state of rec.sources) {
      if (state.kind !== 'screen' || state.busy) continue;
      state.busy = true;
      try {
        const capture = await this.desktopBridge.capture(state.source.sessionId, { actor: 'studio', clip: state.source.clip });
        const buf = Buffer.from(capture.dataBase64, 'base64');
        // dimensional honesty, same invariant as browser sources: one source's frames must share
        // dimensions or x264 dies mid-encode. There is no configured viewport here — the window
        // size IS whatever it is — so the first frame establishes the truth and later mismatches
        // (window resized mid-recording) drop with disclosure rather than poisoning the encode.
        const dim = pngDimensions(buf);
        if (dim) {
          if (!state.frameWidth) { state.frameWidth = dim.width; state.frameHeight = dim.height; }
          if (dim.width !== state.frameWidth || dim.height !== state.frameHeight) {
            state.framesDropped += 1;
            state.busy = false;
            continue;
          }
        }
        const seq = ++state.frames;
        const file = path.join(state.dir, `frame-${String(seq).padStart(5, '0')}.png`);
        fs.writeFileSync(file, buf);
        state.manifest.push({ file, at: Date.now() - rec.startedAt });
        state.lastFrameAt = Date.now();
        rec.framesCaptured += 1;
      } catch { /* capture gaps land honestly in the manifest timing */ }
      state.busy = false;
    }
  }

  preview(recordingId) {
    const rec = this.active.get(recordingId);
    if (!rec) throw new Error(`recording not active: ${recordingId}`);
    return rec.sources.map((state) => {
      const last = state.manifest?.[state.manifest.length - 1] || null;
      return {
        index: state.index,
        kind: state.kind,
        frames: state.frames || 0,
        framesDropped: state.framesDropped || 0,
        lastFrameAt: state.lastFrameAt || 0,
        lastFile: last ? path.basename(last.file) : null,
      };
    });
  }

  previewFrame(recordingId, sourceIndex) {
    const rec = this.active.get(recordingId);
    if (!rec) throw new Error(`recording not active: ${recordingId}`);
    const state = rec.sources.find((s) => s.index === sourceIndex);
    const last = state?.manifest?.[state.manifest.length - 1];
    if (!last) return null;
    return { buf: fs.readFileSync(last.file), mime: last.file.endsWith('.png') ? 'image/png' : 'image/jpeg' };
  }

  async stopRecording({ recordingId, actor = 'operator' } = {}) {
    const rec = this.active.get(recordingId);
    if (!rec) throw new Error(`recording not active: ${recordingId}`);
    if (rec.stopRequested) throw new Error('recording is already stopping');
    rec.stopRequested = true;
    clearInterval(rec.timer);
    clearTimeout(rec.watchdog);
    this.store.run("UPDATE studio_recordings SET status = 'encoding' WHERE id = ?", recordingId);
    this.bus?.publish('studio.recording.encoding', { id: recordingId });

    try {
      const result = await this.#encode(rec);
      const probe = await this.#probe(result.file);
      const buf = fs.readFileSync(result.file);
      const finished = nowIso();
      this.store.run(
        "UPDATE studio_recordings SET status = 'done', finished = ?, output_file = ?, bytes = ?, sha256 = ?, duration_ms = ?, frames_captured = ?, probe_json = ? WHERE id = ?",
        finished, result.file, buf.length, sha256(buf), Math.round(probe.durationMs), rec.framesCaptured, JSON.stringify(probe), recordingId,
      );
      this.ledger?.append('studio.recording.done', {
        id: recordingId, scene: rec.scene.name, bytes: buf.length, sha256: sha256(buf).slice(0, 16),
        durationMs: Math.round(probe.durationMs), frames: rec.framesCaptured, codec: probe.videoCodec,
      }, actor);
      this.bus?.publish('studio.recording.done', { id: recordingId });
      return { recording: this.getRecording(recordingId) };
    } catch (err) {
      this.store.run("UPDATE studio_recordings SET status = 'failed', finished = ?, error = ? WHERE id = ?", nowIso(), err.message.slice(0, 500), recordingId);
      this.ledger?.append('studio.recording.failed', { id: recordingId, error: err.message.slice(0, 200) }, actor);
      throw err;
    } finally {
      await this.#teardown(rec);
      this.active.delete(recordingId);
    }
  }

  async #teardown(rec) {
    for (const state of rec.sources || []) {
      if (state.kind === 'browser') {
        try { await state.cdp?.send('Page.stopScreencast', {}, { timeoutMs: 4000 }); } catch { /* page may already be gone */ }
        try { await state.closePage?.(); } catch { /* best effort */ }
      }
    }
  }

  async #encode(rec) {
    const durationMs = Date.now() - rec.startedAt;
    const durationS = Math.max(0.5, durationMs / 1000);
    const { width, height } = rec.scene;
    const args = ['-y', '-hide_banner', '-loglevel', 'error'];
    const inputs = [];

    // Canvas base input is always input 0.
    args.push('-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:d=${durationS}:r=${rec.scene.fps}`);
    inputs.push({ type: 'base' });

    for (const state of rec.sources) {
      const src = state.source;
      if (state.kind === 'browser' || state.kind === 'screen') {
        if (!state.manifest.length) throw new Error(`${state.kind} source ${state.index} captured zero frames — the scene has nothing honest to encode for it`);
        // concat demuxer with measured per-frame durations — timing is real, not assumed.
        const ext = state.kind === 'screen' ? 'png' : 'jpg';
        const listFile = path.join(state.dir, 'concat.txt');
        const lines = [];
        for (let i = 0; i < state.manifest.length; i++) {
          const cur = state.manifest[i];
          const next = state.manifest[i + 1];
          const dur = next ? Math.max(0.02, (next.at - cur.at) / 1000) : 0.05;
          lines.push(`file '${escConcatPath(cur.file)}'`, `duration ${dur.toFixed(3)}`);
        }
        lines.push(`file '${escConcatPath(state.manifest[state.manifest.length - 1].file)}'`);
        fs.writeFileSync(listFile, lines.join('\n'));
        args.push('-f', 'concat', '-safe', '0', '-i', listFile);
        inputs.push({ type: 'video', state, ext });
      } else if (state.kind === 'image') {
        if (!fs.existsSync(src.file)) throw new Error(`image source file not found: ${src.file}`);
        args.push('-loop', '1', '-t', String(durationS), '-i', src.file);
        inputs.push({ type: 'image', state });
      }
    }

    // Build the overlay filter graph in z-order (source order), then drawtext overlays.
    const parts = [];
    let cur = 'base0';
    parts.push(`[0:v]format=yuv420p[${cur}]`);
    let inputIdx = 1;
    const overlays = [];
    for (const input of inputs.slice(1)) {
      const src = input.state.source;
      const scaled = `s${inputIdx}`;
      parts.push(`[${inputIdx}:v]scale=${src.width}:${src.height}[${scaled}]`);
      const next = `ov${inputIdx}`;
      parts.push(`[${cur}][${scaled}]overlay=${src.x}:${src.y}:eof_action=pass[${next}]`);
      cur = next;
      overlays.push(inputIdx);
      inputIdx += 1;
    }
    for (const state of rec.sources) {
      if (state.kind !== 'text') continue;
      const src = state.source;
      const next = `tx${state.index}`;
      const fontcolor = src.color.replace('#', '0x');
      // ffmpeg's fontconfig initialization fails outright on Windows without a config file,
      // so text resolves through an explicit font file. The operator can point elsewhere;
      // absence of every default font is an honest encoding error, not silent missing text.
      const fontFile = src.fontFile || DEFAULT_FONT_FILES.find((f) => fs.existsSync(f));
      if (!fontFile) throw new Error('no usable font file found for text overlay — set fontFile on the text source');
      const fontEsc = escDrawtext(fontFile.replace(/\\/g, '/'));
      parts.push(`[${cur}]drawtext=text='${escDrawtext(src.text)}':fontfile='${fontEsc}':fontsize=${src.fontSize}:fontcolor=${fontcolor}:x=${src.x}:y=${src.y}:borderw=2:bordercolor=black[${next}]`);
      cur = next;
    }
    args.push('-filter_complex', parts.join(';'));
    args.push('-map', `[${cur}]`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart');

    const outFile = path.join(rec.dir, `${rec.id}.mp4`);
    args.push(outFile);
    await runProcess(this.ffmpegPath, args, { timeoutMs: 120000 });
    if (!fs.existsSync(outFile) || fs.statSync(outFile).size < 1000) throw new Error('ffmpeg produced no usable output file');
    return { file: outFile };
  }

  async #probe(file) {
    try {
      const { stdout } = await runProcess(this.ffprobePath, [
        '-v', 'error', '-print_format', 'json',
        '-show_entries', 'format=duration,size:stream=codec_name,codec_type,width,height,nb_frames,avg_frame_rate',
        file,
      ], { timeoutMs: 20000 });
      const data = JSON.parse(stdout);
      const video = (data.streams || []).find((s) => s.codec_type === 'video') || {};
      const audio = (data.streams || []).some((s) => s.codec_type === 'audio');
      return {
        videoCodec: video.codec_name || 'unknown',
        width: video.width || 0,
        height: video.height || 0,
        frames: Number.parseInt(video.nb_frames, 10) || 0,
        avgFrameRate: video.avg_frame_rate || '0/0',
        durationMs: (Number.parseFloat(data.format?.duration) || 0) * 1000,
        bytes: Number.parseInt(data.format?.size, 10) || 0,
        hasAudio: audio,
        audioHonesty: audio ? 'unexpected — v1 composes silent video' : 'silent by design — v1 captures no audio',
      };
    } catch (err) {
      return { probeError: err.message, hasAudio: false, audioHonesty: 'probe failed — audio state unknown' };
    }
  }

  /**
   * Extract a single frame from a finished recording — verification evidence that the
   * composite is real, used by tests and the verification seam.
   */
  async extractFrame(recordingId, { atSeconds = 0.5, outFile = null } = {}) {
    const rec = this.getRecording(recordingId);
    if (!rec) throw new Error(`recording not found: ${recordingId}`);
    if (rec.status !== 'done') throw new Error(`recording is ${rec.status}`);
    const out = outFile || path.join(this.rootDir, `${recordingId}-evidence.png`);
    await runProcess(this.ffmpegPath, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-ss', String(atSeconds), '-i', rec.output_file,
      '-frames:v', '1', out,
    ], { timeoutMs: 30000 });
    if (!fs.existsSync(out)) throw new Error('frame extraction produced no file');
    return { file: out, bytes: fs.statSync(out).size };
  }
}
