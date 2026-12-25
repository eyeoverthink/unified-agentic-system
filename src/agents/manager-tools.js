// Tool registrations for agent spawning/lifecycle management and the user-centric teaching loop.
export function registerAgentManagerTools(registry, { manager, teaching }) {
  if (!registry) return;

  if (manager) {
    registry.register({
      name: 'agent_list',
      category: 'agency',
      description: 'List managed agents with lineage, lifecycle status, generation, and assignment counts.',
      params: { type: 'object', properties: { includeRetired: { type: 'boolean' } } },
      run: ({ includeRetired = true } = {}) => manager.list({ includeRetired }),
    });

    registry.register({
      name: 'agent_lineage',
      category: 'agency',
      description: 'Show the spawn lineage tree for an agent: parents, children, lifecycle states.',
      params: { type: 'object', required: ['agentId'], properties: { agentId: { type: 'string' } } },
      run: ({ agentId }) => ({ tree: manager.tree(agentId), events: manager.spawnEvents(agentId) }),
    });

    registry.register({
      name: 'agent_spawn',
      category: 'agency',
      risk: 'approval',
      timeoutMs: 120000,
      description: 'Spawn a bounded child agent. Depth <= 2, lifetime child caps, approval-risk tools never auto-granted. Lineage is ledger-recorded.',
      params: {
        type: 'object',
        properties: {
          parentId: { type: 'string', description: 'Parent agent id; defaults to the calling agent when run by an agent.' },
          name: { type: 'string' },
          role: { type: 'string' },
          prompt: { type: 'string', description: 'System prompt for the child (20+ chars).' },
          description: { type: 'string', description: 'Natural-language design brief if no explicit spec.' },
          purpose: { type: 'string' },
          modelRole: { type: 'string', enum: ['reason', 'fast', 'code', 'plan', 'vision'] },
          tools: { type: 'array', items: { type: 'string' } },
          canSpawn: { type: 'boolean', description: 'Allow the child to spawn its own children (still approval-gated).' },
          maxChildren: { type: 'integer', minimum: 0, maximum: 8 },
        },
      },
      run: async (args, ctx) => {
        const parentId = args.parentId || (ctx.agentId && manager.agents.get(ctx.agentId) ? ctx.agentId : null);
        const hasSpec = args.name && args.role && args.prompt;
        const out = await manager.spawn({
          parentId,
          spec: hasSpec ? {
            name: args.name, role: args.role, prompt: args.prompt,
            description: args.description, modelRole: args.modelRole, tools: args.tools,
          } : null,
          description: args.description,
          purpose: args.purpose,
          actor: ctx.agentId || 'operator',
          canSpawn: Boolean(args.canSpawn),
          maxChildren: args.maxChildren ?? undefined,
        });
        return {
          agent: { id: out.agent.id, name: out.agent.name, role: out.agent.role, tools: out.agent.tools },
          lifecycle: out.lifecycle,
          designModel: out.designModel,
        };
      },
    });

    registry.register({
      name: 'agent_assign',
      category: 'agency',
      risk: 'approval',
      timeoutMs: 300000,
      description: 'Assign a task to a managed agent. Runs synchronously through the runtime; ledger-recorded.',
      params: {
        type: 'object',
        required: ['agentId', 'task'],
        properties: {
          agentId: { type: 'string' },
          task: { type: 'string', minLength: 4 },
        },
      },
      run: async ({ agentId, task }, ctx) => {
        const out = await manager.assign(agentId, task, { actor: ctx.agentId || 'operator', privacy: ctx.privacy || 'private' });
        return {
          status: out.result.status,
          final: out.result.final,
          model: out.result.model,
          steps: out.result.steps?.length || 0,
          assignments: out.lifecycle.assignment_count,
        };
      },
    });

    registry.register({
      name: 'agent_pause',
      category: 'agency',
      risk: 'approval',
      description: 'Pause a managed agent (reversible). Paused agents refuse assignments.',
      params: { type: 'object', required: ['agentId'], properties: { agentId: { type: 'string' }, reason: { type: 'string' } } },
      run: ({ agentId, reason = '' }, ctx) => manager.pause(agentId, { actor: ctx.agentId || 'operator', reason }),
    });

    registry.register({
      name: 'agent_resume',
      category: 'agency',
      risk: 'approval',
      description: 'Resume a paused agent.',
      params: { type: 'object', required: ['agentId'], properties: { agentId: { type: 'string' } } },
      run: ({ agentId }, ctx) => manager.resume(agentId, { actor: ctx.agentId || 'operator' }),
    });

    registry.register({
      name: 'agent_retire',
      category: 'agency',
      risk: 'approval',
      description: 'Permanently retire an agent. Requires a reason; retirement is recorded in lineage.',
      params: { type: 'object', required: ['agentId', 'reason'], properties: { agentId: { type: 'string' }, reason: { type: 'string', minLength: 4 } } },
      run: ({ agentId, reason }, ctx) => manager.retire(agentId, { actor: ctx.agentId || 'operator', reason }),
    });
  }

  if (teaching) {
    registry.register({
      name: 'teaching_list',
      category: 'teaching',
      description: 'List teachings with status, kind, confidence, and feedback counts.',
      params: { type: 'object', properties: { status: { type: 'string' }, agentId: { type: 'string' } } },
      run: ({ status = null, agentId = null } = {}) => ({ teachings: teaching.list({ status, agentId }), stats: teaching.stats() }),
    });

    registry.register({
      name: 'teaching_teach',
      category: 'teaching',
      risk: 'approval',
      timeoutMs: 30000,
      description: 'Teach an active lesson (preference, correction, fact, procedure, style, constraint). Injected into prompts, mirrored as signed memory.',
      params: {
        type: 'object',
        required: ['statement'],
        properties: {
          statement: { type: 'string', minLength: 8, maxLength: 2000 },
          kind: { type: 'string', enum: ['preference', 'correction', 'fact', 'procedure', 'style', 'constraint'] },
          context: { type: 'string' },
          agentId: { type: 'string', description: 'Scope to one agent; omit for global.' },
          examples: { type: 'array', items: { type: 'string' } },
          counterexamples: { type: 'array', items: { type: 'string' } },
          allowRemote: { type: 'boolean', description: 'Allow injection into runs that may use cloud models. Default private-only.' },
          importance: { type: 'number', minimum: 0, maximum: 1 },
        },
      },
      run: async (args, ctx) => teaching.teach({ ...args, actor: ctx.agentId || 'operator' }),
    });

    registry.register({
      name: 'teaching_propose',
      category: 'teaching',
      timeoutMs: 30000,
      description: 'Propose a lesson learned from experience. Never active until a human confirms it.',
      params: {
        type: 'object',
        required: ['statement'],
        properties: {
          statement: { type: 'string', minLength: 8, maxLength: 2000 },
          kind: { type: 'string', enum: ['preference', 'correction', 'fact', 'procedure', 'style', 'constraint'] },
          context: { type: 'string' },
          agentId: { type: 'string' },
          examples: { type: 'array', items: { type: 'string' } },
        },
      },
      run: async (args, ctx) => teaching.propose({ ...args, actor: ctx.agentId || 'agent' }),
    });

    registry.register({
      name: 'teaching_feedback',
      category: 'teaching',
      risk: 'approval',
      description: 'Record positive or negative feedback on a teaching; adjusts confidence without auto-retiring.',
      params: {
        type: 'object',
        required: ['id', 'positive'],
        properties: { id: { type: 'string' }, positive: { type: 'boolean' }, note: { type: 'string' } },
      },
      run: ({ id, positive, note = '' }, ctx) => teaching.feedback(id, Boolean(positive), { actor: ctx.agentId || 'operator', note }),
    });

    registry.register({
      name: 'teaching_evaluate',
      category: 'teaching',
      risk: 'approval',
      timeoutMs: 300000,
      description: 'Measure a teaching: retrieval mode (deterministic) or model mode (runs the agent; optional baseline comparison).',
      params: {
        type: 'object',
        required: ['id', 'task'],
        properties: {
          id: { type: 'string' },
          agentId: { type: 'string' },
          task: { type: 'string', minLength: 8 },
          expected: { type: 'string' },
          match: { type: 'string', enum: ['number', 'text', 'yesno'] },
          mode: { type: 'string', enum: ['retrieval', 'model'] },
          compare: { type: 'boolean' },
        },
      },
      run: async (args, ctx) => teaching.evaluate(args.id, { ...args, actor: ctx.agentId || 'operator', privacy: ctx.privacy || 'private' }),
    });

    registry.register({
      name: 'teaching_exam',
      category: 'teaching',
      risk: 'approval',
      description: 'Convert an active teaching into an exam curriculum item the Evolution engine trains and measures against.',
      params: {
        type: 'object',
        required: ['id', 'agentId', 'task', 'answer'],
        properties: {
          id: { type: 'string' },
          agentId: { type: 'string' },
          task: { type: 'string', minLength: 15 },
          answer: { type: 'string' },
          match: { type: 'string', enum: ['number', 'text', 'yesno'] },
          split: { type: 'string', enum: ['train', 'holdout'] },
        },
      },
      run: (args, ctx) => teaching.createExam(args.id, { ...args, actor: ctx.agentId || 'operator' }),
    });
  }
}
