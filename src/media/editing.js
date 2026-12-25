// Media editing — clip operations on the ffmpeg substrate, not a timeline NLE.
// Every job runs a real ffmpeg command (the exact argv is stored and visible), outputs are
// probe-verified and registered as media assets with a provenance chain back to their inputs.
//
// Honest scope, declared in the UI and docs:
// - one-shot clip transforms (trim, concat, convert, extract-audio, extract-frames), not a
//   multi-track timeline editor: no tracks, no transitions, no effects stack, no project format
// - no preview-before-execute rendering: probe metadata is what you get before committing
// - operations execute synchronously in the request; large files take real time
// - ffmpeg is a hard dependency, same honesty as the capture studio

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';

const nowIso = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;

export const EDIT_OPERATIONS = Object.freeze(['trim', 'concat', 'convert', 'extract-audio', 'extract-frames', 'probe']);

const MAX_INPUTS = 12;
const MAX_DURATION_S = 4 * 3600;
const MAX_FRAMES_EXTRACT = 200;

export function runProcess(cmd, args, { timeoutMs = 300000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${path.basename(cmd)} failed: ${(stderr || err.message).slice(-500)}`));
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function seconds(value, name, { required = false, max = MAX_DURATION_S } = {}) {
  if (value == null || value === '') {
    if (required) throw new Error(`${name} is required`);
    return null;
  }
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n) || n < 0 || n > max) throw new Error(`${name} must be a number of seconds (0-${max})`);
  return n;
}

export class MediaEditing {
  constructor({ home, store, assets, ledger = null, bus = null, ffmpegPath = null, ffprobePath = null } = {}) {
    if (!home) throw new Error('MediaEditing requires a home directory');
    if (!store) throw new Error('MediaEditing requires a store');
    if (!assets) throw new Error('MediaEditing requires the media asset registry');
    this.home = home;
    this.store = store;
    this.assets = assets;
    this.ledger = ledger;
    this.bus = bus;
    this.ffmpegPath = ffmpegPath || process.env.UAS_FFMPEG || 'ffmpeg';
    this.ffprobePath = ffprobePath || process.env.UAS_FFPROBE || 'ffprobe';
    this.workDir = path.join(home, 'media', 'editing');
    fs.mkdirSync(this.workDir, { recursive: true });
  }

  capabilities() {
    return {
      operations: [...EDIT_OPERATIONS],
      honesty: 'One-shot clip transforms, not a timeline editor: no tracks, no transitions, no effects stack, no preview rendering. Every job stores the exact ffmpeg argv. Outputs are probe-verified and registered as assets with input provenance.',
    };
  }

  listJobs({ limit = 40 } = {}) {
    return this.store.all('SELECT * FROM edit_jobs ORDER BY created DESC LIMIT ?', Math.max(1, Math.min(200, limit)));
  }

  getJob(id) {
    return this.store.get('SELECT * FROM edit_jobs WHERE id = ?', id) || null;
  }

  /** Resolve an input reference: media asset id or an absolute file path inside allowed roots. */
  #resolveInput(ref) {
    const clean = String(ref || '').trim();
    if (!clean) throw new Error('input reference is empty');
    const asset = this.assets.get(clean);
    if (asset) {
      const abs = this.assets.artifactAbsPath(asset);
      if (!abs || !fs.existsSync(abs)) throw new Error(`asset ${clean} artifact missing on disk`);
      return { kind: 'asset', id: asset.id, file: abs, title: asset.title };
    }
    const abs = path.resolve(clean);
    if (!fs.existsSync(abs)) throw new Error(`input not found as asset id or file: ${clean}`);
    if (!fs.statSync(abs).isFile()) throw new Error(`input is not a file: ${clean}`);
    return { kind: 'file', id: null, file: abs, title: path.basename(abs) };
  }

  async probe(file) {
    const { stdout } = await runProcess(this.ffprobePath, [
      '-v', 'error', '-print_format', 'json',
      '-show_entries', 'format=duration,size,bit_rate:stream=index,codec_name,codec_type,width,height,avg_frame_rate,sample_rate,channels',
      file,
    ], { timeoutMs: 30000 });
    const data = JSON.parse(stdout);
    const video = (data.streams || []).find((s) => s.codec_type === 'video') || null;
    const audio = (data.streams || []).find((s) => s.codec_type === 'audio') || null;
    return {
      durationMs: Math.round((Number.parseFloat(data.format?.duration) || 0) * 1000),
      bytes: Number.parseInt(data.format?.size, 10) || 0,
      bitRate: Number.parseInt(data.format?.bit_rate, 10) || 0,
      video: video ? { codec: video.codec_name, width: video.width, height: video.height, frameRate: video.avg_frame_rate } : null,
      audio: audio ? { codec: audio.codec_name, sampleRate: audio.sample_rate, channels: audio.channels } : null,
      streams: (data.streams || []).length,
    };
  }

  /**
   * Run an editing job. Synchronous and honest: the caller waits for ffmpeg.
   * Returns the job row with probe + output asset references.
   */
  async run({ operation, inputs = [], params = {}, actor = 'operator' } = {}) {
    if (!EDIT_OPERATIONS.includes(operation)) throw new Error(`unknown operation: ${operation} — valid: ${EDIT_OPERATIONS.join(', ')}`);
    if (!Array.isArray(inputs) || inputs.length === 0) throw new Error('at least one input is required');
    if (inputs.length > MAX_INPUTS) throw new Error(`operations are bounded to ${MAX_INPUTS} inputs`);
    const resolved = inputs.map((ref) => this.#resolveInput(ref));

    const id = newId('edit');
    const jobDir = path.join(this.workDir, id);
    fs.mkdirSync(jobDir, { recursive: true });
    this.store.run(
      'INSERT INTO edit_jobs (id, operation, inputs_json, params_json, status, created, actor) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, operation, JSON.stringify(resolved.map((r) => ({ kind: r.kind, id: r.id, file: r.file, title: r.title }))),
      JSON.stringify(params), 'running', nowIso(), actor,
    );
    this.ledger?.append('media.edit.start', { id, operation, inputs: resolved.length }, actor);

    try {
      const result = await this.#execute(id, operation, resolved, params, jobDir);
      // every output file becomes a registered asset with the input provenance chain;
      // the first is the job's primary output
      const assetIds = [];
      for (const file of result.outputFiles) {
        if (!fs.existsSync(file)) continue;
        const reg = this.assets.importFile(file, {
          title: params.title || `${operation} of ${resolved.map((r) => r.title).join('+')}`.slice(0, 180) + (result.outputFiles.length > 1 ? ` — ${path.basename(file)}` : ''),
          provenance: {
            operation,
            editJob: id,
            inputAssets: resolved.filter((r) => r.id).map((r) => r.id),
            inputFiles: resolved.filter((r) => !r.id).map((r) => r.file),
          },
          meta: { operation, params },
          actor,
        });
        assetIds.push(reg.asset.id);
      }
      const assetId = assetIds[0] || null;
      if (assetIds.length) result.probe.outputAssetIds = assetIds;
      this.store.run(
        "UPDATE edit_jobs SET status = 'done', finished = ?, output_asset_id = ?, output_files_json = ?, probe_json = ?, command_json = ? WHERE id = ?",
        nowIso(), assetId, JSON.stringify(result.outputFiles), JSON.stringify(result.probe), JSON.stringify(result.command), id,
      );
      this.ledger?.append('media.edit.done', {
        id, operation, outputAsset: assetId, durationMs: result.probe?.durationMs, bytes: result.probe?.bytes,
      }, actor);
      this.bus?.publish('media.edit.done', { id, operation });
      return { job: this.getJob(id) };
    } catch (err) {
      this.store.run(
        "UPDATE edit_jobs SET status = 'failed', finished = ?, error = ?, command_json = ? WHERE id = ?",
        nowIso(), err.message.slice(0, 500), JSON.stringify(err.argv || []), id,
      );
      this.ledger?.append('media.edit.failed', { id, operation, error: err.message.slice(0, 200) }, actor);
      throw err;
    }
  }

  async #execute(id, operation, inputs, params, jobDir) {
    const ff = this.ffmpegPath;
    const first = inputs[0].file;

    if (operation === 'probe') {
      const probe = await this.probe(first);
      return { outputFiles: [], primaryFile: null, probe, command: ['ffprobe', first] };
    }

    if (operation === 'trim') {
      if (inputs.length !== 1) throw new Error('trim takes exactly one input');
      const start = seconds(params.start, 'start') ?? 0;
      const end = seconds(params.end, 'end');
      const duration = seconds(params.duration, 'duration');
      if (!end && !duration) throw new Error('trim needs an end time or a duration — unbounded trim is a copy, not an edit');
      const ext = path.extname(first) || '.mp4';
      const out = path.join(jobDir, `trimmed${ext}`);
      const args = ['-y', '-hide_banner', '-loglevel', 'error'];
      if (start) args.push('-ss', String(start));
      args.push('-i', first);
      // -ss before -i resets the output timeline, so -to would measure from the seek point,
      // not the source — a silent 2x-duration lie. Translate end into an honest duration.
      const effectiveDuration = duration ?? (end != null ? Math.max(0.05, end - start) : null);
      if (effectiveDuration) args.push('-t', String(effectiveDuration));
      // re-encode by default: stream-copy trims snap to keyframes and lie about exact times;
      // the honest default costs CPU and says so in docs
      if (params.streamCopy === true) args.push('-c', 'copy');
      else args.push('-c:v', 'libx264', '-crf', '20', '-preset', 'fast', '-c:a', 'aac');
      args.push(out);
      await this.#exec(ff, args);
      return { outputFiles: [out], primaryFile: out, probe: await this.probe(out), command: args };
    }

    if (operation === 'concat') {
      if (inputs.length < 2) throw new Error('concat needs at least two inputs');
      const listFile = path.join(jobDir, 'concat.txt');
      fs.writeFileSync(listFile, inputs.map((r) => `file '${r.file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
      const out = path.join(jobDir, `concat${path.extname(first) || '.mp4'}`);
      const args = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile];
      // re-encode: inputs with mismatched codecs/parameters fail honestly at encode time otherwise
      if (params.streamCopy === true) args.push('-c', 'copy');
      else args.push('-c:v', 'libx264', '-crf', '20', '-preset', 'fast', '-c:a', 'aac');
      args.push(out);
      await this.#exec(ff, args);
      return { outputFiles: [out], primaryFile: out, probe: await this.probe(out), command: args };
    }

    if (operation === 'convert') {
      if (inputs.length !== 1) throw new Error('convert takes exactly one input');
      const format = String(params.format || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
      if (!['mp4', 'webm', 'mp3', 'wav', 'ogg', 'gif'].includes(format)) throw new Error('convert format must be one of mp4, webm, mp3, wav, ogg, gif');
      const out = path.join(jobDir, `converted.${format}`);
      const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', first];
      if (format === 'mp4') args.push('-c:v', 'libx264', '-crf', String(Math.min(51, Math.max(0, Number(params.crf) || 23))), '-preset', 'fast', '-c:a', 'aac');
      else if (format === 'webm') args.push('-c:v', 'libvpx-vp9', '-crf', String(Math.min(63, Math.max(0, Number(params.crf) || 32))), '-b:v', '0', '-c:a', 'libopus');
      else if (format === 'mp3') args.push('-vn', '-c:a', 'libmp3lame', '-q:a', '4');
      else if (format === 'wav') args.push('-vn', '-c:a', 'pcm_s16le');
      else if (format === 'ogg') args.push('-vn', '-c:a', 'libvorbis', '-q:a', '5');
      else if (format === 'gif') {
        const fps = Math.min(30, Math.max(1, Number(params.fps) || 10));
        const width = Math.min(1280, Math.max(16, Number(params.width) || 480));
        args.push('-vf', `fps=${fps},scale=${width}:-1:flags=lanczos`, '-loop', '0');
      }
      args.push(out);
      await this.#exec(ff, args);
      return { outputFiles: [out], primaryFile: out, probe: await this.probe(out), command: args };
    }

    if (operation === 'extract-audio') {
      if (inputs.length !== 1) throw new Error('extract-audio takes exactly one input');
      const format = params.format === 'wav' ? 'wav' : 'mp3';
      const out = path.join(jobDir, `audio.${format}`);
      const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', first, '-vn'];
      args.push(...(format === 'wav' ? ['-c:a', 'pcm_s16le'] : ['-c:a', 'libmp3lame', '-q:a', '3']));
      args.push(out);
      await this.#exec(ff, args);
      const probe = await this.probe(out);
      if (probe.video) throw new Error('audio extraction produced a video stream — refusing dishonest output');
      return { outputFiles: [out], primaryFile: out, probe, command: args };
    }

    if (operation === 'extract-frames') {
      if (inputs.length !== 1) throw new Error('extract-frames takes exactly one input');
      const fps = seconds(params.fps, 'fps') || 1;
      const count = Math.min(MAX_FRAMES_EXTRACT, Math.max(1, Number.parseInt(params.count, 10) || 10));
      const pattern = path.join(jobDir, 'frame-%04d.png');
      const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', first, '-vf', `fps=${fps}`, '-frames:v', String(count), pattern];
      await this.#exec(ff, args);
      const frames = fs.readdirSync(jobDir).filter((f) => f.startsWith('frame-')).sort().map((f) => path.join(jobDir, f));
      if (!frames.length) throw new Error('frame extraction produced no frames');
      return {
        outputFiles: frames, primaryFile: frames[0],
        probe: { frameCount: frames.length, note: 'frames registered as individual image assets' },
        command: args,
      };
    }

    throw new Error(`operation ${operation} has no executor — this is a bug, not a user error`);
  }

  async #exec(ff, args) {
    try {
      await runProcess(ff, args);
    } catch (err) {
      err.argv = args;
      throw err;
    }
  }
}
