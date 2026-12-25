// Tool registrations for the bounded Absorb capture/download/knowledge pipeline.
export function registerAbsorbTools(registry, absorb) {
  if (!registry || !absorb) return;

  registry.register({
    name: 'absorb_capabilities',
    category: 'absorb',
    description: 'Report the bounded web capture, downloader, crawler, and knowledge-absorption capabilities and limits.',
    params: { type: 'object', properties: {} },
    run: () => absorb.capabilities(),
  });

  registry.register({
    name: 'absorb_documents',
    category: 'absorb',
    description: 'List captured web/download documents with hashes, MIME types, artifact paths, and extraction status.',
    params: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } } },
    run: ({ limit = 50 } = {}) => absorb.listDocuments({ limit }),
  });

  registry.register({
    name: 'absorb_jobs',
    category: 'absorb',
    description: 'List bounded capture, download, crawl, and knowledge-absorption jobs.',
    params: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } } },
    run: ({ limit = 50 } = {}) => absorb.listJobs({ limit }),
  });

  registry.register({
    name: 'absorb_fetch',
    category: 'absorb',
    untrusted: true,
    egress: true,
    timeoutMs: 30000,
    description: 'Capture one web page or text document as a hashed local artifact and extract readable text. No login state or cookies.',
    params: {
      type: 'object',
      required: ['url'],
      properties: { url: { type: 'string', minLength: 8, maxLength: 2000 } },
    },
    run: async ({ url }, ctx) => {
      const result = await absorb.fetchPage(url, { actor: ctx.agentId || 'agent' });
      return { document: result.document, textPreview: result.text.slice(0, 4000), links: result.links };
    },
  });

  registry.register({
    name: 'absorb_download',
    category: 'absorb',
    risk: 'approval',
    untrusted: true,
    egress: true,
    timeoutMs: 45000,
    description: 'Download one URL into a hashed quarantined artifact (max 25 MB). Downloaded files are never executed by this subsystem.',
    params: {
      type: 'object',
      required: ['url'],
      properties: { url: { type: 'string', minLength: 8, maxLength: 2000 } },
    },
    run: async ({ url }, ctx) => {
      const result = await absorb.download(url, { actor: ctx.agentId || 'agent' });
      if (result.ok === false) throw new Error(result.error);
      return result;
    },
  });

  registry.register({
    name: 'absorb_crawl',
    category: 'absorb',
    risk: 'approval',
    untrusted: true,
    egress: true,
    timeoutMs: 90000,
    description: 'Bounded same-origin crawl of at most five HTML/text pages, saved as hashed artifacts. Not a general web crawler.',
    params: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', minLength: 8, maxLength: 2000 },
        maxPages: { type: 'integer', minimum: 1, maximum: 5 },
      },
    },
    run: async ({ url, maxPages = 3 }, ctx) => {
      const result = await absorb.crawl(url, { actor: ctx.agentId || 'agent', maxPages });
      if (result.ok === false) throw new Error(result.error);
      return result;
    },
  });

  registry.register({
    name: 'absorb_knowledge',
    category: 'absorb',
    risk: 'approval',
    untrusted: true,
    egress: true,
    timeoutMs: 90000,
    description: 'Capture a page and use the configured model to extract provenance-cited outside-trust fact proposals. Facts are never auto-confirmed. Extraction is local-only unless allowRemote is explicitly true.',
    params: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', minLength: 8, maxLength: 2000 },
        extractFacts: { type: 'boolean' },
        maxFacts: { type: 'integer', minimum: 1, maximum: 8 },
        model: { type: 'string', maxLength: 160 },
        allowRemote: { type: 'boolean' },
      },
    },
    run: async ({ url, extractFacts = true, maxFacts = 6, model = null, allowRemote = false }, ctx) => {
      const result = await absorb.absorb(url, { actor: ctx.agentId || 'agent', extractFacts, maxFacts, model, allowRemote });
      if (result.ok === false) throw new Error(result.error);
      return result;
    },
  });
}
