// Agent-tool registration for media editing.

export function registerEditingTools(registry, { editing }) {
  if (!registry || !editing) return;
  const reg = (def) => registry.register({ category: 'media-editing', risk: 'safe', ...def });

  reg({
    name: 'media_edit',
    description: 'Run a media clip operation through real ffmpeg: trim (start/end or duration seconds), concat (2+ inputs in order), convert (mp4/webm/mp3/wav/ogg/gif), extract-audio, extract-frames, probe. Inputs are media asset ids or file paths. Outputs are probe-verified and registered as assets with input provenance. The exact ffmpeg argv is stored per job. Not a timeline editor — no tracks, transitions, or effects stack.',
    params: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['trim', 'concat', 'convert', 'extract-audio', 'extract-frames', 'probe'] },
        inputs: { type: 'array', items: { type: 'string' }, description: 'asset ids or file paths, in order' },
        params: { type: 'object', description: 'operation params: start/end/duration seconds (trim), format/crf/fps/width (convert), fps/count (extract-frames), title' },
      },
      required: ['operation', 'inputs'],
    },
    run: (params = {}, ctx = {}) => editing.run({ operation: params.operation, inputs: params.inputs, params: params.params || {}, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'media_edit_jobs',
    description: 'List media editing jobs with probe metadata, status, and stored ffmpeg commands.',
    params: { type: 'object', properties: {} },
    run: () => ({ jobs: editing.listJobs({ limit: 20 }), capabilities: editing.capabilities() }),
  });
}
