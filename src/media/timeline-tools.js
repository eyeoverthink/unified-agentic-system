// Agent-tool registration for timeline editing.

export function registerTimelineTools(registry, { timeline }) {
  if (!registry || !timeline) return;
  const reg = (def) => registry.register({ category: 'media', risk: 'safe', ...def });

  reg({
    name: 'timeline_create',
    description: 'Create a video timeline. Model: ONE video track (free positioning, gaps auto-filled with black+silence) + ONE audio track (mixed over video audio). Typed transitions (xfade subset: fade/wipes/slides/dissolve/radial/pixelize) between contiguous clips only. Not a full NLE: no effects beyond compositing, no keyframes, no live scrubbing.',
    params: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        width: { type: 'number' }, height: { type: 'number' }, fps: { type: 'number' },
      },
      required: ['title'],
    },
    run: (params = {}, ctx = {}) => timeline.createTimeline({ ...params, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'timeline_add_clip',
    description: 'Add a clip to a timeline. assetRef is a media asset id or absolute file path. inMs/outMs select the source segment; positionMs is where it sits on the timeline; transitionMs (video only) transitions into the NEXT contiguous clip with transitionType (fade default; wipeleft/wiperight/wipeup/wipedown/slideleft/slideright/slideup/slidedown/dissolve/radial/pixelize); volume applies to audio clips.',
    params: {
      type: 'object',
      properties: {
        timeline: { type: 'string' },
        track: { type: 'string', enum: ['video', 'audio'] },
        assetRef: { type: 'string' },
        inMs: { type: 'number' }, outMs: { type: 'number' },
        positionMs: { type: 'number' },
        transitionMs: { type: 'number' },
        transitionType: { type: 'string' },
        color: { type: 'object', description: 'per-clip color correction (ffmpeg eq passthrough): brightness [-1,1], contrast [0,4], saturation [0,4] — 0 is grayscale, gamma [0.1,10]. Exact per-pixel arithmetic, pixel-proven. Main-track video only.' },
        volume: { type: 'number' },
      },
      required: ['timeline', 'assetRef'],
    },
    run: (params = {}, ctx = {}) => timeline.addClip(params.timeline, { ...params, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'timeline_render',
    description: 'Render a timeline to a real mp4 through one ffmpeg filter_complex graph. Probe-verified against the compiler duration math; exact argv and graph returned; output registered as a media asset with full provenance. Synchronous — waits for ffmpeg.',
    params: {
      type: 'object',
      properties: { timeline: { type: 'string' }, title: { type: 'string' } },
      required: ['timeline'],
    },
    run: async (params = {}, ctx = {}) => {
      const result = await timeline.render(params.timeline, { title: params.title, actor: ctx.agentId || 'agent' });
      return {
        outputAsset: result.outputAsset,
        probe: result.probe,
        durationMath: result.durationMath,
        argv: result.argv,
      };
    },
  });

  reg({
    name: 'timeline_list',
    description: 'List timelines with their clips, or fetch one in full.',
    params: { type: 'object', properties: { timeline: { type: 'string' } } },
    run: (params = {}) => (params.timeline ? timeline.getTimeline(params.timeline) : { timelines: timeline.listTimelines(), capabilities: timeline.capabilities() }),
  });

  reg({
    name: 'timeline_compile',
    description: 'Dry-run the timeline compiler: duration math, segment sequence with gap fillers, validation errors — without rendering. Use this to check a timeline before paying the render cost.',
    params: { type: 'object', properties: { timeline: { type: 'string' } }, required: ['timeline'] },
    run: async (params = {}) => {
      const plan = await timeline.compile(params.timeline);
      return {
        videoDurationMs: plan.videoDurationMs,
        segments: plan.seq.map((s) => (s.kind === 'gap' ? { kind: 'gap', durMs: s.durMs } : {
          kind: 'clip', title: s.src.title, durMs: s.durMs, positionMs: s.positionMs, transitionMs: s.transitionMs,
        })),
        audioOverlays: plan.audioSegs.map((a) => ({ title: a.src.title, durMs: a.durMs, positionMs: a.positionMs, volume: a.volume })),
      };
    },
  });
}
