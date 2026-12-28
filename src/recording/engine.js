// Session recording assembly: frame sequences -> video artifacts, exact.
// Exactness discipline: frames are ordered numerically by trailing digits (never lexically —
// frame-2 sorts before frame-10), assembled through the concat demuxer with explicit per-frame
// durations so the output frame count equals the input count BY CONSTRUCTION, then probe-verified
// independently (counted frames, dimensions, duration). PNG dimensions are parsed exactly from
// IHDR bytes 16-24 — no image library. Dimension mismatch refuses honestly with the offenders.
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso, sha256 } from '../core/util.js';
import { runProcess } from '../media/editing.js';

const MAX_FRAMES = 20000;
const MAX_FPS = 120;

/** Parse PNG dimensions exactly: IHDR width/height are big-endian uint32 at bytes 16-24. */
export function pngDimensions(buffer) {
  if (buffer.length < 24) throw new Error('not a png: too short');
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('not a png: bad signature');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** Numeric frame key: trailing digit run of the basename, exact ordering semantics. */
function frameKey(fileName) {
  const match = path.basename(fileName, path.extname(fileName)).match(/(\d+)$/);
  return match ? Number.parseInt(match[1], 10) : null;
}

export class RecordingEngine {
  constructor({ home, assets, store = null, ledger = null, bus = null, ffmpegPath = null, ffprobePath = null } = {}) {
    if (!home) throw new Error('RecordingEngine requires a home directory');
    if (!assets) throw new Error('RecordingEngine requires the media asset registry');
    this.home = home;
    this.assets = assets;
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.ffmpegPath = ffmpegPath || process.env.UAS_FFMPEG || 'ffmpeg';
    this.ffprobePath = ffprobePath || process.env.UAS_FFPROBE || 'ffprobe';
    this.workDir = path.join(home, 'recordings');
    fs.mkdirSync(this.workDir, { recursive: true });
    this.loops = new Map();
  }

  async #probe(file) {
    const { stdout } = await runProcess(this.ffprobePath, [
      '-v', 'error', '-print_format', 'json', '-count_frames',
      '-show_entries', 'format=duration,size:stream=codec_name,codec_type,width,height,avg_frame_rate,nb_read_frames,nb_frames',
      file,
    ], { timeoutMs: 60000 });
    const data = JSON.parse(stdout);
    const video = (data.streams || []).find((s) => s.codec_type === 'video') || null;
    return {
      durationS: Number.parseFloat(data.format?.duration) || 0,
      bytes: Number.parseInt(data.format?.size, 10) || 0,
      video: video ? {
        codec: video.codec_name,
        width: video.width,
        height: video.height,
        frameRate: video.avg_frame_rate,
        countedFrames: Number.parseInt(video.nb_read_frames, 10) || 0,
        declaredFrames: Number.parseInt(video.nb_frames, 10) || 0,
      } : null,
    };
  }

  /**
   * Assemble a directory of PNG frames into an mp4 recording.
   * Exact contract: output frame count === input frame count (concat demuxer, explicit per-frame
   * duration 1/fps), dimensions exact and uniform, duration within one frame quantum of frames/fps.
   */
  async assemble({ framesDir, fps = 10, title = null, actor = 'operator', register = true } = {}) {
    const dir = path.resolve(String(framesDir || ''));
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`frames directory not found: ${framesDir}`);
    const rate = Number(fps);
    if (!Number.isFinite(rate) || rate <= 0 || rate > MAX_FPS) throw new Error(`fps must be a number in (0, ${MAX_FPS}]`);

    const all = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.png')).sort((a, b) => {
      const ka = frameKey(a);
      const kb = frameKey(b);
      if (ka !== null && kb !== null && ka !== kb) return ka - kb;
      if (ka !== null && kb === null) return -1;
      if (ka === null && kb !== null) return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    if (all.length === 0) throw new Error('no png frames in directory');
    if (all.length > MAX_FRAMES) throw new Error(`too many frames (${all.length} > ${MAX_FRAMES})`);

    // dimension uniformity — exact IHDR parsing, offenders named honestly
    const dims = [];
    const offenders = [];
    let expected = null;
    for (const f of all) {
      const buf = fs.readFileSync(path.join(dir, f));
      const d = pngDimensions(buf.subarray(0, 64));
      if (!expected) expected = d;
      else if (d.width !== expected.width || d.height !== expected.height) offenders.push(`${f} (${d.width}x${d.height})`);
      dims.push(d);
    }
    if (offenders.length) {
      throw new Error(`frame dimensions not uniform — expected ${expected.width}x${expected.height}, offenders: ${offenders.slice(0, 5).join(', ')}${offenders.length > 5 ? ` (+${offenders.length - 5} more)` : ''}`);
    }
    if (expected.width % 2 || expected.height % 2) {
      throw new Error(`frame dimensions ${expected.width}x${expected.height} not even — yuv420p requires even dimensions (crop or pad upstream)`);
    }

    // concat demuxer list: explicit ordering + per-frame duration — the exactness mechanism
    const jobId = newId('rec');
    const jobDir = path.join(this.workDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const frameDuration = 1 / rate;
    const listPath = path.join(jobDir, 'frames.txt');
    const lines = [];
    for (const f of all) {
      const abs = path.join(dir, f).replace(/\\/g, '/');
      lines.push(`file '${abs.replace(/'/g, "'\\''")}'`);
      lines.push(`duration ${frameDuration}`);
    }
    // exactly N frames: every entry carries an explicit duration and there is NO trailing
    // repeat — the repeat materializes an extra frame at t = N/fps (caught by the
    // verification at first solve: 25 != 24). The last frame's stream duration is zero,
    // which the duration check absorbs within its one-quantum tolerance — frame count is
    // the exact property.
    fs.writeFileSync(listPath, lines.join('\n'));

    const outFile = path.join(jobDir, `${jobId}.mp4`);
    const argv = [
      '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
      // passthrough frame mode: input frames carry exact uniform timestamps by construction,
      // so duplication/drop is never needed — and version-dependent cfr inference can never
      // materialize phantom frames (ffmpeg 6.1 counted 74 frames from 24 inputs in cfr mode
      // where 9.x counts exactly; fleet director review). exactness by construction, not luck.
      '-fps_mode', 'passthrough',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-threads', '1',
      '-movflags', '+faststart',
      outFile,
    ];
    await runProcess(this.ffmpegPath, argv, { timeoutMs: Math.max(60000, all.length * 250) });
    if (!fs.existsSync(outFile)) throw new Error('ffmpeg completed but produced no output file');

    const probe = await this.#probe(outFile);
    const bytes = fs.readFileSync(outFile);
    const artifact = {
      sha256: sha256(bytes),
      bytes: bytes.length,
      frames: all.length,
      fps: rate,
      width: expected.width,
      height: expected.height,
      probe,
    };

    // exact verification — the assembly contract enforced, not assumed
    const errors = [];
    if (!probe.video) errors.push('no video stream in output');
    else {
      if (probe.video.width !== expected.width || probe.video.height !== expected.height) {
        errors.push(`dimensions ${probe.video.width}x${probe.video.height} != frames ${expected.width}x${expected.height}`);
      }
      const counted = probe.video.countedFrames || probe.video.declaredFrames;
      if (counted !== all.length) errors.push(`frame count ${counted} != input ${all.length}`);
      const expectedDuration = all.length / rate;
      if (Math.abs(probe.durationS - expectedDuration) > frameDuration * 1.5) {
        errors.push(`duration ${probe.durationS}s deviates from exact ${expectedDuration}s beyond one frame quantum`);
      }
    }
    if (errors.length) throw new Error(`assembly verification failed: ${errors.join('; ')}`);

    let assetId = null;
    if (register) {
      const reg = this.assets.importFile(outFile, {
        title: title || `recording ${all.length}f@${rate}fps`.slice(0, 180),
        provenance: { operation: 'recording-assemble', framesDir: dir, frames: all.length, fps: rate },
        meta: { operation: 'recording', frames: all.length, fps: rate, width: expected.width, height: expected.height },
        actor,
      });
      assetId = reg.asset.id;
    }
    this.ledger?.append('recording.assemble', { actor, frames: all.length, fps: rate, sha256: artifact.sha256, assetId });
    return { ...artifact, assetId, file: outFile, argv: argv.join(' ') };
  }

  /**
   * Start a capture loop: frameProducer() -> png buffer, serialized (no overlapping captures),
   * frames written zero-padded sequential — ordering exact by construction regardless of source.
   * Consent composition: the producer is injected — production wires an already-consented
   * desktop session; the recorder never escalates capture authority itself.
   */
  async startCaptureLoop({ frameProducer, intervalMs = 500, fps = 2, maxFrames = 1200, actor = 'operator', title = null } = {}) {
    if (typeof frameProducer !== 'function') throw new Error('frameProducer required — the recorder never captures on its own authority');
    const interval = Math.max(100, Math.min(10000, Number(intervalMs) || 500));
    const rate = Number(fps);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 120) throw new Error('fps must be a number in (0, 120]');
    const cap = Math.max(2, Math.min(MAX_FRAMES, Number(maxFrames) || 1200));
    const active = [...this.loops.values()].find((l) => l.status === 'recording');
    if (active) throw new Error(`capture loop ${active.id} already recording — stop it before starting another`);

    const id = newId('recloop');
    const framesDir = path.join(this.workDir, id, 'frames');
    fs.mkdirSync(framesDir, { recursive: true });
    const loop = {
      id,
      status: 'recording',
      framesDir,
      fps: rate,
      intervalMs: interval,
      maxFrames: cap,
      title,
      actor,
      startedAt: nowIso(),
      framesWritten: 0,
      captureErrors: 0,
      lastError: null,
      timer: null,
      inFlight: null,
      stopped: null,
    };
    this.loops.set(id, loop);

    const tick = async () => {
      if (loop.status !== 'recording') return;
      if (loop.framesWritten >= loop.maxFrames) {
        this.ledger?.append('recording.loop.autostop', { actor, id, frames: loop.framesWritten, reason: 'maxFrames' });
        loop.status = 'stopping';
        return;
      }
      const flight = (async () => {
        try {
          const buf = await frameProducer();
          if (!Buffer.isBuffer(buf) || buf.length < 24) throw new Error('producer returned no png buffer');
          pngDimensions(buf.subarray(0, 64)); // validates the frame is a real png — exact IHDR parse
          const seq = loop.framesWritten + 1;
          const name = `frame-${String(seq).padStart(5, '0')}.png`;
          fs.writeFileSync(path.join(framesDir, name), buf);
          loop.framesWritten = seq;
        } catch (error) {
          loop.captureErrors += 1;
          loop.lastError = error.message;
        }
      })();
      loop.inFlight = flight;
      try { await flight; } catch { /* errors counted on the loop */ }
      loop.inFlight = null;
    };

    loop.stopped = new Promise((resolve) => {
      const schedule = () => {
        if (loop.status !== 'recording') { resolve(); return; }
        loop.timer = setTimeout(async () => {
          await tick();
          schedule();
        }, interval);
        loop.timer.unref?.();
      };
      schedule();
    });
    this.ledger?.append('recording.loop.start', { actor, id, intervalMs: interval, fps: rate, maxFrames: cap });
    return this.publicLoop(loop);
  }

  /** Stop a capture loop: halt scheduling, await in-flight capture, assemble exactly. */
  async stopCaptureLoop(id, { assemble = true, actor = 'operator' } = {}) {
    const loop = this.loops.get(id);
    if (!loop) throw new Error(`capture loop not found: ${id}`);
    if (loop.status === 'assembled' || loop.status === 'stopped') throw new Error(`capture loop ${id} already ${loop.status}`);
    loop.status = 'stopping';
    if (loop.timer) clearTimeout(loop.timer);
    if (loop.inFlight) { try { await loop.inFlight; } catch { /* counted */ } }
    loop.status = 'stopped';
    this.ledger?.append('recording.loop.stop', { actor, id, frames: loop.framesWritten, captureErrors: loop.captureErrors });
    const result = { loop: null, assembly: null };
    if (assemble) {
      if (loop.framesWritten < 2) {
        result.assemblyError = `too few frames to assemble (${loop.framesWritten} < 2) — recording discarded honestly, frames kept at ${loop.framesDir}`;
      } else {
        result.assembly = await this.assemble({
          framesDir: loop.framesDir,
          fps: loop.fps,
          title: loop.title || `capture ${id}`,
          actor,
        });
        loop.status = 'assembled';
      }
    }
    // snapshot after the status mutation — never publish pre-assembly state (test-caught ordering)
    result.loop = this.publicLoop(loop);
    return result;
  }

  publicLoop(loop) {
    return {
      id: loop.id,
      status: loop.status,
      fps: loop.fps,
      intervalMs: loop.intervalMs,
      maxFrames: loop.maxFrames,
      title: loop.title,
      startedAt: loop.startedAt,
      framesWritten: loop.framesWritten,
      captureErrors: loop.captureErrors,
      lastError: loop.lastError,
      framesDir: loop.framesDir,
    };
  }

  listLoops() {
    return [...this.loops.values()].map((l) => this.publicLoop(l));
  }

  capabilities() {
    return {
      assembly: 'png frame sequences -> mp4, exact: output frame count equals input count by construction (concat demuxer, explicit per-frame durations), probe-verified independently',
      ordering: 'numeric by trailing digits — frame-2 before frame-10, never lexical',
      dimensions: 'uniformity enforced by exact PNG IHDR parsing (bytes 16-24), offenders named; even dimensions required for yuv420p',
      determinism: 'single-threaded x264 — byte-determinism empirically verified in tests or disclosed',
      captureLoops: 'interval-driven serialized capture through an injected producer — production wires an already-consented desktop session, the recorder never escalates capture authority itself. Frames zero-padded sequential, ordering exact by construction. Wall-time-to-video-time is approximate (capture latency varies); the artifact frame count and duration are exact.',
      honesty: 'not streaming, no audio track, no hardware encoding. Desktop capture is real on Windows only.',
    };
  }
}
