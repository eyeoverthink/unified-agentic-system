// Agent-tool registration for the capture studio.

export function registerStudioTools(registry, { studio }) {
  if (!registry || !studio) return;
  const reg = (def) => registry.register({ category: 'studio', risk: 'safe', ...def });

  reg({
    name: 'studio_create_scene',
    description: 'Create a capture-studio scene: a named composition of sources (browser, screen, image, text) on a canvas. Sources composite in array order (z-order). Encoding is post-capture; there is no streaming output and no audio.',
    params: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'unique scene name' },
        width: { type: 'number', description: 'canvas width px (default 1280)' },
        height: { type: 'number', description: 'canvas height px (default 720)' },
        fps: { type: 'number', description: 'target capture fps 1-30 (default 10)' },
        sources: {
          type: 'array',
          description: 'ordered source list; each {kind, x, y, width, height, ...kind options}: browser needs url; screen needs sessionId (+optional clip); image needs file; text needs text (+fontSize, color)',
          items: { type: 'object' },
        },
      },
      required: ['name', 'sources'],
    },
    run: (params = {}, ctx = {}) => studio.createScene({ ...params, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'studio_list',
    description: 'List capture-studio scenes and recent recordings with probe metadata and honest capability bounds.',
    params: { type: 'object', properties: {} },
    run: () => ({
      scenes: studio.listScenes(),
      recordings: studio.listRecordings({ limit: 20 }),
      capabilities: studio.capabilities(),
    }),
  });

  reg({
    name: 'studio_start_recording',
    egress: true,
    description: 'Start recording a scene. Frames capture live; encoding happens at stop (post-capture design). Refuses honestly when ffmpeg is absent.',
    params: {
      type: 'object',
      properties: { sceneId: { type: 'string', description: 'scene id' } },
      required: ['sceneId'],
    },
    run: (params = {}, ctx = {}) => studio.startRecording({ sceneId: params.sceneId, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'studio_stop_recording',
    description: 'Stop an active recording and composite+encode it through ffmpeg. Returns probe-verified output metadata.',
    params: {
      type: 'object',
      properties: { recordingId: { type: 'string', description: 'active recording id' } },
      required: ['recordingId'],
    },
    run: (params = {}, ctx = {}) => studio.stopRecording({ recordingId: params.recordingId, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'studio_preview',
    description: 'Live per-source capture stats of an active recording: frame counts and timing.',
    params: {
      type: 'object',
      properties: { recordingId: { type: 'string' } },
      required: ['recordingId'],
    },
    run: (params = {}) => ({ sources: studio.preview(params.recordingId) }),
  });
}
