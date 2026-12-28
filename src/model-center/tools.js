// Agent-tool registrations for the Model Command Center.
// The tools expose orchestration truth only: probes, lifecycle, acquisition, endpoint registry,
// and exact backend binding. They do not claim MLX execution, training, GPU management, or
// uncensored-model safety guarantees that the host does not actually provide.
export function registerModelCenterTools(registry, { modelCenter, runtimes }) {
  if (!registry) return;
  const category = 'model-center';

  registry.register({
    name: 'model_center_status',
    category,
    description: 'Read Model Command Center capabilities, runtime rows, endpoint rows, and honest execution boundaries. No inference is inferred from file presence alone.',
    params: { type: 'object', properties: {} },
    run: async () => ({ capabilities: await modelCenter.capabilities(), status: modelCenter.status() }),
  });

  registry.register({
    name: 'model_center_tailscale_status',
    category,
    description: 'Discover this machine\'s Tailscale state and peers through the local tailscale CLI. Read-only; peer hostnames/addresses are runtime operator data.',
    params: { type: 'object', properties: {} },
    run: () => modelCenter.tailscaleStatus(),
  });

  registry.register({
    name: 'model_center_tailscale_probe',
    category,
    risk: 'approval',
    egress: true,
    description: 'Probe a tailnet peer for Ollama/OpenAI-shaped model services on a bounded set of ports. Discovery only: nothing registers automatically and non-tailnet hosts are refused.',
    params: {
      type: 'object', required: ['host'],
      properties: {
        host: { type: 'string', description: 'Tailscale IPv4 address or .ts.net hostname' },
        ports: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 65535 }, maxItems: 8, description: 'optional explicit ports; defaults to 11434, 8080, 1234' },
      },
    },
    run: ({ host, ports } = {}) => modelCenter.probeTailscaleServices({ host, ports, actor: 'agent' }),
  });

  registry.register({
    name: 'model_center_hf_search',
    category,
    egress: true,
    description: 'Search Hugging Face model repositories (GGUF/MLX/safetensors filters) through the HF API. Returns repository metadata only; downloads remain operator-approved.',
    params: {
      type: 'object', required: ['query'],
      properties: {
        query: { type: 'string', minLength: 2, maxLength: 120 },
        format: { type: 'string', enum: ['gguf', 'mlx', 'safetensors', 'all'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        tokenVaultId: { type: 'string' },
      },
    },
    run: (args = {}) => modelCenter.searchHf({ ...args, actor: 'agent' }),
  });

  registry.register({
    name: 'model_center_hf_files',
    category,
    egress: true,
    description: 'List real model artifact files in a Hugging Face repo revision with sizes and LFS sha256 pins when published.',
    params: {
      type: 'object', required: ['repo'],
      properties: { repo: { type: 'string' }, revision: { type: 'string' }, tokenVaultId: { type: 'string' } },
    },
    run: (args = {}) => modelCenter.hfFiles(args),
  });

  registry.register({
    name: 'model_center_hf_download',
    category,
    risk: 'approval',
    egress: true,
    description: 'Start an operator-approved Hugging Face model artifact download. Real network transfer, potentially many GB; sha256 verification uses the HF LFS oid when available.',
    params: {
      type: 'object', required: ['repo', 'file'],
      properties: { repo: { type: 'string' }, file: { type: 'string' }, revision: { type: 'string' }, tokenVaultId: { type: 'string' } },
    },
    run: (args = {}) => modelCenter.downloadHf({ ...args, actor: 'agent' }),
  });

  registry.register({
    name: 'model_center_runtime_start',
    category,
    risk: 'approval',
    description: 'Start a parseable local GGUF as a real llama.cpp server process with an API-key-protected OpenAI-compatible endpoint. Consumes real CPU/GPU/memory; health is proven by HTTP probe.',
    params: {
      type: 'object',
      properties: {
        weightId: { type: 'string' }, modelPath: { type: 'string' }, alias: { type: 'string' },
        port: { type: 'integer' }, ctxSize: { type: 'integer' }, gpuLayers: { type: ['integer', 'string'] },
        device: { type: 'string' }, threads: { type: 'integer' }, exposeTailnet: { type: 'boolean' },
        startupTimeoutMs: { type: 'integer' },
      },
    },
    run: (args = {}) => runtimes.start({ ...args, actor: 'agent' }),
  });

  registry.register({
    name: 'model_center_runtime_stop',
    category,
    risk: 'approval',
    description: 'Stop a managed llama.cpp runtime and disable its router profile. Orphaned pids are not blindly killed after a parent restart.',
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    run: ({ id } = {}) => runtimes.stop(id, { actor: 'agent' }),
  });

  registry.register({
    name: 'model_center_runtime_smoke',
    category,
    description: 'Run one real tiny chat completion against a live managed llama.cpp runtime. This is the proof boundary between process alive and inference actually working.',
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, prompt: { type: 'string' } } },
    run: ({ id, prompt } = {}) => runtimes.smoke(id, { prompt }),
  });

  registry.register({
    name: 'model_center_runtimes',
    category,
    description: 'List managed llama.cpp runtimes with status, endpoint, hardware flags, and bounded log tails on request.',
    params: { type: 'object', properties: { id: { type: 'string' }, logBytes: { type: 'integer' } } },
    run: ({ id, logBytes } = {}) => (id ? { runtime: runtimes.get(id), log: runtimes.logTail(id, { bytes: logBytes || 8192 }) } : { runtimes: runtimes.list({}) }),
  });

  registry.register({
    name: 'model_center_endpoint_register',
    category,
    risk: 'approval',
    egress: true,
    description: 'Register and probe a remote Ollama/OpenAI-compatible model endpoint. Plain HTTP is restricted to loopback/tailnet; agents must reference vault-held API keys by apiKeyRef because raw keys are refused in tool payloads.',
    params: {
      type: 'object', required: ['label', 'url'],
      properties: {
        label: { type: 'string' }, url: { type: 'string' }, driver: { type: 'string', enum: ['llamacpp', 'openai-compat', 'ollama'] },
        model: { type: 'string' }, apiKeyRef: { type: 'string' }, source: { type: 'string' },
      },
    },
    run: (args = {}) => {
      if (args.apiKey) throw new Error('raw API keys are refused in agent tool payloads; store the secret in the vault and pass apiKeyRef');
      return modelCenter.registerEndpoint({ ...args, actor: 'agent' });
    },
  });

  registry.register({
    name: 'model_center_endpoint_probe',
    category,
    egress: true,
    description: 'Probe a registered endpoint and refresh its model list/router profile. Returns honest error status instead of pretending unreachable endpoints are usable.',
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    run: ({ id } = {}) => modelCenter.probeEndpoint(id, { actor: 'agent' }),
  });

  registry.register({
    name: 'model_center_endpoint_delete',
    category,
    risk: 'approval',
    description: 'Delete a remote endpoint registration, disable its exact router profile, and retire only the vault credential owned by that endpoint. Operator-supplied shared vault refs are preserved.',
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    run: ({ id } = {}) => modelCenter.deleteEndpoint(id, { actor: 'agent' }),
  });

  registry.register({
    name: 'model_center_agent_create',
    category,
    risk: 'approval',
    description: 'Create/update an agent bound exactly to one running runtime, probed endpoint, or router profile. No silent cross-provider or cross-model fallback occurs for that agent.',
    params: {
      type: 'object', required: ['name'],
      properties: {
        id: { type: 'string' }, name: { type: 'string' }, role: { type: 'string' }, prompt: { type: 'string' },
        runtimeId: { type: 'string' }, endpointId: { type: 'string' }, profileId: { type: 'string' }, model: { type: 'string' },
        tools: { type: 'array', items: { type: 'string' } }, modelRole: { type: 'string' },
      },
    },
    run: (args = {}) => modelCenter.createAgent({ ...args, actor: 'agent' }),
  });

  registry.register({
    name: 'model_center_crew_create',
    category,
    risk: 'approval',
    description: 'Create a three-agent draft/critique/synthesize workflow bound to an exact model backend. Useful orchestration, not a truth guarantee.',
    params: {
      type: 'object', required: ['name', 'purpose'],
      properties: {
        name: { type: 'string' }, purpose: { type: 'string' },
        runtimeId: { type: 'string' }, endpointId: { type: 'string' }, profileId: { type: 'string' }, model: { type: 'string' },
      },
    },
    run: (args = {}) => modelCenter.createCrew({ ...args, actor: 'agent' }),
  });
}
