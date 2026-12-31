// Tool registrations for session recording assembly.
export function registerRecordingTools(registry, recording, { startCaptureForSession = null } = {}) {
  if (!registry || !recording) return;

  registry.register({
    name: 'recording_assemble',
    category: 'recording',
    description: 'Assemble a directory of PNG frames into an mp4 recording — exact: output frame count equals input count by construction (concat demuxer, explicit per-frame durations), probe-verified independently, dimensions uniform-enforced by exact PNG IHDR parsing, byte-deterministic single-threaded x264.',
    params: {
      type: 'object',
      properties: {
        framesDir: { type: 'string' },
        fps: { type: 'number' },
        title: { type: 'string' },
      },
      required: ['framesDir'],
    },
    run: async ({ framesDir, fps = 10, title = null } = {}) => await recording.assemble({ framesDir, fps, title, actor: 'agent' }),
  });

  registry.register({
    name: 'recording_start_capture',
    category: 'recording',
    description: 'Start a capture loop harvesting an ALREADY-CONSENTED running desktop session — consent composition structural: the recorder never starts desktop sessions itself. Frames written zero-padded sequential, ordering exact.',
    params: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        intervalMs: { type: 'integer' },
        fps: { type: 'number' },
        maxFrames: { type: 'integer' },
        title: { type: 'string' },
      },
      required: ['sessionId'],
    },
    run: async ({ sessionId, intervalMs = 500, fps = 2, maxFrames = 1200, title = null } = {}) => {
      if (!startCaptureForSession) throw new Error('desktop composition not wired');
      return await startCaptureForSession(sessionId, { intervalMs, fps, maxFrames, title, actor: 'agent' });
    },
  });

  registry.register({
    name: 'recording_stop_capture',
    category: 'recording',
    description: 'Stop a capture loop and assemble exact mp4 — output frame count equals written count by construction, probe-verified.',
    params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: async ({ id } = {}) => await recording.stopCaptureLoop(id, { actor: 'agent' }),
  });

  registry.register({
    name: 'recording_loops',
    category: 'recording',
    description: 'List capture loops with status, frames written, error counts.',
    params: { type: 'object', properties: {} },
    run: () => recording.listLoops(),
  });

  registry.register({
    name: 'recording_capabilities',
    category: 'recording',
    description: 'Report recording assembly capabilities and honest limits (assembly only, no streaming/audio/hardware encoding).',
    params: { type: 'object', properties: {} },
    run: () => recording.capabilities(),
  });
}
