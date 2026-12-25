// Agent-tool registrations for the Ouroboros measured-change loop.
export function registerOuroborosTools(registry, { ouroboros }) {
  if (!registry || !ouroboros) return;

  registry.register({
    name: 'ouroboros_projects',
    category: 'ouroboros',
    description: 'List managed Ouroboros projects with cycle counts and last verdicts, plus aggregate stats.',
    params: { type: 'object', properties: {} },
    run: () => ({ projects: ouroboros.listProjects(), stats: ouroboros.stats() }),
  });

  registry.register({
    name: 'ouroboros_register',
    category: 'ouroboros',
    risk: 'approval',
    description: 'Register a project directory for measured-change cycles. Requires its verification command — the loop judges mutations by before/after measurement, never by vibes.',
    params: {
      type: 'object',
      properties: {
        path: { type: 'string' }, name: { type: 'string' }, verifyCommand: { type: 'string' },
        passPattern: { type: 'string' }, failPattern: { type: 'string' },
      },
      required: ['path', 'verifyCommand'],
    },
    run: ({ path: p, name, verifyCommand, passPattern, failPattern } = {}) =>
      ouroboros.registerProject({ path: p, name, verifyCommand, passPattern, failPattern, actor: 'agent' }),
  });

  registry.register({
    name: 'ouroboros_measure',
    category: 'ouroboros',
    risk: 'approval',
    description: 'Run a measurement-only cycle: execute the project verification command and record pass/fail honestly. Continuous verification without mutation.',
    params: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
    run: async ({ projectId } = {}) => ouroboros.cycle({ projectId, mutation: null, actor: 'agent' }),
  });

  registry.register({
    name: 'ouroboros_mutate',
    category: 'ouroboros',
    risk: 'approval',
    description: 'Apply a file mutation to a managed project, measure before/after with its own verification command, keep only if no regression — otherwise restore bytes exactly. The loop judges; it does not invent.',
    params: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        label: { type: 'string' },
        files: {
          type: 'array',
          items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
        },
      },
      required: ['projectId', 'files'],
    },
    run: async ({ projectId, label, files } = {}) =>
      ouroboros.cycle({ projectId, mutation: { files }, mutationLabel: label || '', actor: 'agent' }),
  });

  registry.register({
    name: 'ouroboros_cycles',
    category: 'ouroboros',
    description: 'List cycle history with verdicts, reasons, and before/after metrics.',
    params: { type: 'object', properties: { projectId: { type: 'string' } } },
    run: ({ projectId } = {}) => ({ cycles: ouroboros.cycles({ projectId: projectId || null }) }),
  });
}
