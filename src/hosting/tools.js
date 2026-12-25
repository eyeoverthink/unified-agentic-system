// Agent-tool registration for service hosting.

export function registerHostingTools(registry, { hosting }) {
  if (!registry || !hosting) return;
  const reg = (def) => registry.register({ category: 'hosting', risk: 'safe', ...def });

  reg({
    name: 'host_service_register',
    description: 'Register a long-running service for supervised hosting: a command, args, working directory, optional port+health path, and a restart policy (never|on-failure). Honest boundary: the service runs UNSANDBOXED as the operator user — supervision is lifecycle convenience, not a security boundary. No TLS, no internet exposure, no boot resurrection.',
    params: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'lowercase alphanumeric with dashes' },
        command: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } },
        cwd: { type: 'string' },
        env: { type: 'object', description: 'extra environment variables' },
        port: { type: 'number', description: 'declared port — probed for health; conflicts refuse honestly' },
        healthPath: { type: 'string' },
        restartPolicy: { type: 'string', enum: ['never', 'on-failure'] },
        maxRestarts: { type: 'number' },
      },
      required: ['name', 'command', 'cwd'],
    },
    run: (params = {}, ctx = {}) => hosting.register({ ...params, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'host_service_start',
    description: 'Start a registered service as a supervised child process. Refuses honestly if the declared port is already in use.',
    params: { type: 'object', properties: { service: { type: 'string', description: 'service id or name' } }, required: ['service'] },
    run: (params = {}, ctx = {}) => hosting.start(params.service, ctx.agentId || 'agent'),
  });

  reg({
    name: 'host_service_stop',
    description: 'Stop a running service. SIGTERM first, SIGKILL escalation after 3s — stop means stop.',
    params: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'] },
    run: (params = {}, ctx = {}) => hosting.stop(params.service, ctx.agentId || 'agent'),
  });

  reg({
    name: 'host_service_restart',
    description: 'Stop then start a service, waiting for the exit before respawning.',
    params: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'] },
    run: (params = {}, ctx = {}) => hosting.restart(params.service, ctx.agentId || 'agent'),
  });

  reg({
    name: 'host_service_logs',
    description: 'Read the bounded live log tail of a running service. Logs of exited services are honestly gone — they are in-memory only.',
    params: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'] },
    run: (params = {}) => hosting.logs(params.service),
  });

  reg({
    name: 'host_services',
    description: 'List hosted services with state, pid, restart counts, and the honesty boundary.',
    params: { type: 'object', properties: {} },
    run: () => ({ services: hosting.list(), capabilities: hosting.capabilities() }),
  });

  reg({
    name: 'host_service_unregister',
    description: 'Remove a stopped service registration.',
    params: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'] },
    run: (params = {}, ctx = {}) => hosting.unregister(params.service, ctx.agentId || 'agent'),
  });
}
