export function registerSkydiveTools(registry, { skydive, desktop }) {
  const sessionIdParam = { type: 'string', maxLength: 80 };

  registry.register({
    name: 'skydive_capabilities',
    category: 'visual',
    description: 'Report real visual-operator capabilities and honest limits.',
    run: () => skydive.capabilities(),
  });

  registry.register({
    name: 'skydive_list',
    category: 'visual',
    description: 'List visible browser operator sessions, action history, runs, frames, and human-step requests.',
    run: () => skydive.list(),
  });

  registry.register({
    name: 'skydive_start',
    category: 'visual',
    risk: 'approval',
    description: 'Launch a real Chromium/Edge visual session. One approval creates a bounded session where low-risk click/type/scroll actions can run without repeated approval; payment and sensitive fields still stop for the human.',
    params: {
      type: 'object',
      properties: {
        url: { type: 'string', maxLength: 1200 },
        headless: { type: 'boolean' },
        width: { type: 'number' },
        height: { type: 'number' },
        profileKey: { type: 'string', maxLength: 40 },
        isolated: { type: 'boolean' },
        allowInteraction: { type: 'boolean' },
        consentMinutes: { type: 'number' },
        actionBudget: { type: 'number' },
      },
    },
    timeoutMs: 45000,
    run: async (args) => skydive.start(args),
  });

  registry.register({
    name: 'skydive_renew_consent',
    category: 'visual',
    risk: 'approval',
    description: 'Renew bounded interaction consent for an existing visual session after its time or action budget expires.',
    params: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: sessionIdParam,
        minutes: { type: 'number' },
        actionBudget: { type: 'number' },
      },
    },
    run: ({ sessionId, minutes, actionBudget }) => skydive.renewConsent(sessionId, { minutes, actionBudget }),
  });

  registry.register({
    name: 'skydive_stop',
    category: 'visual',
    description: 'Stop a visual operator browser session.',
    params: { type: 'object', required: ['sessionId'], properties: { sessionId: sessionIdParam } },
    run: async ({ sessionId }) => skydive.stop(sessionId),
  });

  registry.register({
    name: 'skydive_navigate',
    category: 'visual',
    egress: true,
    description: 'Navigate the managed visible browser to an approved http(s), loopback, about, or data URL.',
    params: {
      type: 'object',
      required: ['sessionId', 'url'],
      properties: { sessionId: sessionIdParam, url: { type: 'string', maxLength: 1200 } },
    },
    run: async ({ sessionId, url }) => skydive.navigate(sessionId, url, { actor: 'agent' }),
  });

  registry.register({
    name: 'skydive_screenshot',
    category: 'visual',
    description: 'Capture the current real browser pixels as a PNG frame and store it in the session artifact log.',
    params: { type: 'object', required: ['sessionId'], properties: { sessionId: sessionIdParam } },
    run: async ({ sessionId }) => skydive.screenshot(sessionId, { actor: 'agent' }),
  });

  registry.register({
    name: 'skydive_extract',
    category: 'visual',
    description: 'Extract semantic visible page elements with stable vN refs, bounding boxes, field labels, and honest sensitive-field flags.',
    params: { type: 'object', required: ['sessionId'], properties: { sessionId: sessionIdParam } },
    run: async ({ sessionId }) => skydive.extract(sessionId, { actor: 'agent' }),
  });

  registry.register({
    name: 'skydive_click',
    category: 'visual',
    description: 'Click a semantic ref or pixel coordinate inside the consented visible browser session.',
    params: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: sessionIdParam,
        ref: { type: 'string', maxLength: 20 },
        x: { type: 'number' },
        y: { type: 'number' },
        double: { type: 'boolean' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
      },
    },
    run: async (args) => skydive.click(args.sessionId, { ...args, actor: 'agent' }),
  });

  registry.register({
    name: 'skydive_type',
    category: 'visual',
    description: 'Type non-secret text into a semantic field or focused location inside the consented visible browser session.',
    params: {
      type: 'object',
      required: ['sessionId', 'text'],
      properties: {
        sessionId: sessionIdParam,
        ref: { type: 'string', maxLength: 20 },
        x: { type: 'number' },
        y: { type: 'number' },
        text: { type: 'string', maxLength: 8000 },
      },
    },
    run: async (args) => skydive.type(args.sessionId, { ...args, actor: 'agent' }),
  });

  registry.register({
    name: 'skydive_key',
    category: 'visual',
    description: 'Send a keyboard key inside the consented visible browser session.',
    params: {
      type: 'object',
      required: ['sessionId', 'key'],
      properties: { sessionId: sessionIdParam, key: { type: 'string', maxLength: 32 } },
    },
    run: async ({ sessionId, key }) => skydive.key(sessionId, { key, actor: 'agent' }),
  });

  registry.register({
    name: 'skydive_scroll',
    category: 'visual',
    description: 'Scroll inside the consented visible browser session.',
    params: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: sessionIdParam,
        x: { type: 'number' },
        y: { type: 'number' },
        dx: { type: 'number' },
        dy: { type: 'number' },
      },
    },
    run: async (args) => skydive.scroll(args.sessionId, { ...args, actor: 'agent' }),
  });

  registry.register({
    name: 'skydive_evaluate',
    category: 'visual',
    risk: 'approval',
    description: 'Evaluate JavaScript inside the visible browser page. Always requires exact approval because it is arbitrary page control.',
    params: {
      type: 'object',
      required: ['sessionId', 'expression'],
      properties: { sessionId: sessionIdParam, expression: { type: 'string', maxLength: 20000 } },
    },
    run: async ({ sessionId, expression }) => skydive.evaluate(sessionId, expression, { actor: 'agent' }),
  });

  registry.register({
    name: 'skydive_run_task',
    category: 'visual',
    description: 'Run a bounded visual task loop in the consented browser: observe pixels and semantic refs, choose one action, execute it visibly, and log every step.',
    params: {
      type: 'object',
      required: ['sessionId', 'task'],
      properties: {
        sessionId: sessionIdParam,
        task: { type: 'string', maxLength: 6000 },
        maxSteps: { type: 'number' },
        model: { type: 'string', maxLength: 120 },
        visionModel: { type: 'string', maxLength: 120 },
        vision: { type: 'boolean' },
        privacy: { type: 'string', enum: ['normal', 'private', 'sealed'] },
      },
    },
    timeoutMs: 240000,
    run: async (args) => skydive.runTask(args.sessionId, args),
  });

  registry.register({
    name: 'skydive_export',
    category: 'visual',
    description: 'Export a visual session as a zip containing manifest, action JSONL, run history, and captured PNG frames.',
    params: { type: 'object', required: ['sessionId'], properties: { sessionId: sessionIdParam } },
    run: async ({ sessionId }) => skydive.exportSession(sessionId),
  });

  registry.register({
    name: 'skydive_resolve_human_step',
    category: 'visual',
    description: 'Mark a Skydive human-intervention request completed or cancelled after the operator acts in the visible browser.',
    params: {
      type: 'object',
      required: ['sessionId', 'stepId'],
      properties: {
        sessionId: sessionIdParam,
        stepId: { type: 'string', maxLength: 80 },
        resolution: { type: 'string', enum: ['completed', 'cancelled'] },
      },
    },
    run: ({ sessionId, stepId, resolution }) => skydive.resolveHumanStep(sessionId, stepId, resolution || 'completed'),
  });
  registry.register({
    name: 'desktop_capabilities',
    category: 'desktop',
    description: 'Report real OS desktop capture/input capabilities and honest platform limits.',
    run: () => desktop.capabilities(),
  });

  registry.register({
    name: 'desktop_list',
    category: 'desktop',
    description: 'List bounded real desktop control sessions, action history, frames, and consent use.',
    run: () => desktop.list(),
  });

  registry.register({
    name: 'desktop_start',
    category: 'desktop',
    risk: 'approval',
    description: 'Start real OS desktop cursor/click/keyboard control. One explicit approval grants a short time- and action-bounded consent window; every input is logged and captured.',
    params: {
      type: 'object',
      properties: {
        consentMinutes: { type: 'number' },
        actionBudget: { type: 'number' },
        inputBounds: {
          type: 'object',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
          },
        },
      },
    },
    timeoutMs: 20000,
    run: async (args) => desktop.start(args),
  });

  registry.register({
    name: 'desktop_renew_consent',
    category: 'desktop',
    risk: 'approval',
    description: 'Renew the short consent window for an existing real desktop control session.',
    params: {
      type: 'object',
      required: ['sessionId'],
      properties: { sessionId: sessionIdParam, minutes: { type: 'number' }, actionBudget: { type: 'number' } },
    },
    run: ({ sessionId, minutes, actionBudget }) => desktop.renewConsent(sessionId, { minutes, actionBudget }),
  });

  registry.register({
    name: 'desktop_capture',
    category: 'desktop',
    description: 'Capture the real virtual desktop pixels as a PNG frame inside a started desktop-control session.',
    params: { type: 'object', required: ['sessionId'], properties: { sessionId: sessionIdParam, clip: { type: 'object' } } },
    timeoutMs: 20000,
    run: async ({ sessionId, clip }) => desktop.capture(sessionId, { actor: 'agent', clip }),
  });

  registry.register({
    name: 'desktop_find_template',
    category: 'desktop',
    description: 'Pixel-exact template recognition inside the consented desktop session: find every byte-equal occurrence of a PNG template in a fresh capture. Exactness: byte equality per pixel, positions in absolute screen coordinates, deterministic scan order — no scoring, no tolerance; rendering variation is honestly not recognition. Observation only, never input.',
    params: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        templateBase64: { type: 'string', description: 'PNG-encoded exact template (from desktop_crop_capture or any 8-bit RGB/RGBA PNG)' },
        clip: { type: 'object', description: 'optional capture region {x,y,width,height}' },
      },
      required: ['sessionId', 'templateBase64'],
    },
    run: ({ sessionId, templateBase64, clip }) => desktop.findTemplate(sessionId, { templateBase64, clip: clip || null, actor: 'agent' }),
  });

  registry.register({
    name: 'desktop_crop_capture',
    category: 'desktop',
    description: 'Prepare an exact reusable template by cropping a screen region: integer-index copy, codec round-trip byte-exact verification-enforced. Observation only.',
    params: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' },
      },
      required: ['sessionId', 'x', 'y', 'width', 'height'],
    },
    run: ({ sessionId, x, y, width, height }) => desktop.cropCapture(sessionId, { x, y, width, height, actor: 'agent' }),
  });

  registry.register({
    name: 'desktop_act_on_template',
    category: 'desktop',
    description: 'Recognize-then-manipulate in one bounded action: find the exact template and click its match center (integer-exact x+floor(w/2)). Structural refusals: zero matches refuse (never acting blind), multiple matches refuse unless matchIndex is passed — ambiguity is disclosed, never silently resolved. A refusal never consumes the interaction budget. Input flows through the same consent/budget path as desktop_click. Honest boundary: recognition is point-in-time — the composited screen can change between capture and click, and an occluding window at that pixel receives the click instead.',
    params: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        templateBase64: { type: 'string', description: 'PNG-encoded exact template' },
        clip: { type: 'object' },
        matchIndex: { type: 'number', description: 'explicit match selection when multiple matches are expected' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        double: { type: 'boolean' },
      },
      required: ['sessionId', 'templateBase64'],
    },
    run: ({ sessionId, templateBase64, clip, matchIndex, button, double }) => desktop.actOnTemplate(sessionId, { templateBase64, clip: clip || null, matchIndex: matchIndex ?? null, button: button || 'left', double: Boolean(double), actor: 'agent' }),
  });

  registry.register({
    name: 'desktop_clipboard_write_image',
    category: 'desktop',
    description: 'Write exact PNG pixels to the real Windows clipboard as an image. The PNG clipboard format carries the exact bytes you pass; a bitmap copy is placed alongside for applications that paste bitmaps. This is a user-visible mutation: it REPLACES whatever the clipboard currently holds, so it consumes interaction budget through the same consent path as input. Byte-exact roundtrip is verifiable with desktop_clipboard_read_image.',
    params: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        pngBase64: { type: 'string', description: 'exact PNG bytes to place on the clipboard' },
      },
      required: ['sessionId', 'pngBase64'],
    },
    run: ({ sessionId, pngBase64 }) => desktop.clipboardWriteImage(sessionId, { pngBase64, actor: 'agent' }),
  });

  registry.register({
    name: 'desktop_clipboard_read_image',
    category: 'desktop',
    risk: 'read',
    description: 'Read image content from the real Windows clipboard. pngExact=true means the bytes are exactly what was written to the PNG clipboard format; converted=true means only a bitmap was present and pixels were re-encoded honestly (not the original bytes). Observation only — but every read is audit-recorded with hashes because clipboard content can be sensitive.',
    params: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string' } } },
    run: ({ sessionId }) => desktop.clipboardReadImage(sessionId, { actor: 'agent' }),
  });

  registry.register({
    name: 'desktop_copy_template_to_clipboard',
    category: 'desktop',
    description: 'Recognize-then-copy in one bounded action: find the exact template on screen and copy its pixels to the clipboard. Because matching is byte-exact equality, the copied bytes equal the on-screen match region exactly. Same structural refusals as desktop_act_on_template: zero matches refuse, ambiguity refuses without explicit matchIndex, refusals never consume budget. The clipboard write does consume budget — it replaces clipboard content.',
    params: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        templateBase64: { type: 'string', description: 'PNG-encoded exact template' },
        clip: { type: 'object' },
        matchIndex: { type: 'number' },
      },
      required: ['sessionId', 'templateBase64'],
    },
    run: ({ sessionId, templateBase64, clip, matchIndex }) => desktop.copyTemplateToClipboard(sessionId, { templateBase64, clip: clip || null, matchIndex: matchIndex ?? null, actor: 'agent' }),
  });

  registry.register({
    name: 'desktop_paste_own_clipboard_image',
    category: 'desktop',
    description: 'Paste with structural provenance consent: injects Ctrl+V only when THIS session wrote the clipboard within the freshness window AND the current clipboard content still matches the write hash byte-exactly. Foreign replacement refuses, missing provenance refuses, stale provenance refuses — the agent can paste exactly what it copied and nothing else, ever. Refusals never consume the interaction budget. The chord goes to the focused window — click the target first (desktop_act_on_template) so paste lands where intended.',
    params: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        freshnessMs: { type: 'number', description: 'override the 120s provenance freshness window' },
      },
      required: ['sessionId'],
    },
    run: ({ sessionId, freshnessMs }) => desktop.pasteOwnClipboardImage(sessionId, { freshnessMs: freshnessMs || undefined, actor: 'agent' }),
  });

  registry.register({
    name: 'desktop_inspect',
    category: 'desktop',
    risk: 'read',
    description: 'Extract Windows UI Automation semantic controls inside the active desktop session or approved input rectangle. Sensitive-looking control values are redacted.',
    params: { type: 'object', required: ['sessionId'], properties: { sessionId: sessionIdParam, clip: { type: 'object' } } },
    run: async (args) => desktop.inspect(args.sessionId, { actor: 'agent', clip: args.clip || null }),
  });

  registry.register({
    name: 'desktop_move',
    category: 'desktop',
    description: 'Move the real OS cursor inside a consented desktop-control session.',
    params: { type: 'object', required: ['sessionId', 'x', 'y'], properties: { sessionId: sessionIdParam, x: { type: 'number' }, y: { type: 'number' } } },
    run: async (args) => desktop.move(args.sessionId, { ...args, actor: 'agent' }),
  });

  registry.register({
    name: 'desktop_click',
    category: 'desktop',
    description: 'Click a semantic desktop control ref or real OS pixel coordinates inside a consented desktop-control session.',
    params: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: sessionIdParam,
        ref: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        double: { type: 'boolean' },
      },
    },
    run: async (args) => desktop.click(args.sessionId, { ...args, actor: 'agent' }),
  });

  registry.register({
    name: 'desktop_type',
    category: 'desktop',
    description: 'Type text through the real OS keyboard inside a consented desktop-control session. The typed value itself is never written to the action log.',
    params: { type: 'object', required: ['sessionId', 'text'], properties: { sessionId: sessionIdParam, ref: { type: 'string' }, text: { type: 'string', maxLength: 4000 } } },
    run: async (args) => desktop.type(args.sessionId, { ...args, actor: 'agent' }),
  });

  registry.register({
    name: 'desktop_key',
    category: 'desktop',
    description: 'Send a real OS keyboard key or supported Ctrl shortcut inside a consented desktop-control session.',
    params: { type: 'object', required: ['sessionId', 'key'], properties: { sessionId: sessionIdParam, key: { type: 'string', maxLength: 32 } } },
    run: async (args) => desktop.key(args.sessionId, { ...args, actor: 'agent' }),
  });

  registry.register({
    name: 'desktop_scroll',
    category: 'desktop',
    description: 'Scroll at real OS pixel coordinates inside a consented desktop-control session.',
    params: { type: 'object', required: ['sessionId'], properties: { sessionId: sessionIdParam, x: { type: 'number' }, y: { type: 'number' }, dy: { type: 'number' } } },
    run: async (args) => desktop.scroll(args.sessionId, { ...args, actor: 'agent' }),
  });

  registry.register({
    name: 'desktop_run_task',
    category: 'desktop',
    description: 'Run a bounded autonomous real-desktop visual task loop: capture pixels and semantic controls, choose one ref/coordinate/key action, execute it visibly, and log every step within the session consent budget.',
    params: {
      type: 'object',
      required: ['sessionId', 'task'],
      properties: {
        sessionId: sessionIdParam,
        task: { type: 'string', maxLength: 6000 },
        maxSteps: { type: 'number' },
        model: { type: 'string', maxLength: 120 },
        visionModel: { type: 'string', maxLength: 120 },
        vision: { type: 'boolean' },
        privacy: { type: 'string', enum: ['normal', 'private', 'sealed'] },
      },
    },
    timeoutMs: 240000,
    run: async (args) => desktop.runTask(args.sessionId, args),
  });

  registry.register({
    name: 'desktop_export',
    category: 'desktop',
    description: 'Export a desktop-control session as a zip containing manifest, action JSONL, and captured PNG frames.',
    params: { type: 'object', required: ['sessionId'], properties: { sessionId: sessionIdParam } },
    run: async ({ sessionId }) => desktop.exportSession(sessionId),
  });

  registry.register({
    name: 'desktop_stop',
    category: 'desktop',
    description: 'Stop a real desktop control session and close its native input bridge.',
    params: { type: 'object', required: ['sessionId'], properties: { sessionId: sessionIdParam } },
    run: async ({ sessionId }) => desktop.stop(sessionId, { actor: 'agent' }),
  });

}
