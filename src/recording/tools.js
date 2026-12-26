// Tool registrations for session recording assembly.
export function registerRecordingTools(registry, recording) {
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
    name: 'recording_capabilities',
    category: 'recording',
    description: 'Report recording assembly capabilities and honest limits (assembly only, no streaming/audio/hardware encoding).',
    params: { type: 'object', properties: {} },
    run: () => recording.capabilities(),
  });
}
