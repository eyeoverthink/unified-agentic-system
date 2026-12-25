// Agent-tool registrations for continuous deployment.
export function registerDeployTools(registry, { deploy, transport = null, deployClient = null }) {
  if (!registry || !deploy) return;

  registry.register({
    name: 'deploy_targets',
    category: 'deploy',
    description: 'List continuous-deployment targets with cycle counts, last verdicts, and aggregate stats.',
    params: { type: 'object', properties: {} },
    run: () => ({ targets: deploy.listTargets(), stats: deploy.stats() }),
  });

  registry.register({
    name: 'deploy_register',
    category: 'deploy',
    risk: 'approval',
    description: 'Register a deployment target: a directory with its own verification command plus an update source (git ref or file tree). Deployment without measurement is not deployment.',
    params: {
      type: 'object',
      properties: {
        path: { type: 'string' }, name: { type: 'string' }, verifyCommand: { type: 'string' },
        sourceKind: { type: 'string', enum: ['git', 'files'] }, sourceRef: { type: 'string' },
        restartCommand: { type: 'string' }, passPattern: { type: 'string' }, failPattern: { type: 'string' },
      },
      required: ['path', 'verifyCommand', 'sourceKind'],
    },
    run: ({ path: p, name, verifyCommand, sourceKind, sourceRef, restartCommand, passPattern, failPattern } = {}) =>
      deploy.registerTarget({ path: p, name, verifyCommand, sourceKind, sourceRef, restartCommand, passPattern, failPattern, actor: 'agent' }),
  });

  registry.register({
    name: 'deploy_now',
    category: 'deploy',
    risk: 'approval',
    description: 'Run a deployment cycle: apply the update source, verify with the target\'s own command, keep on green or roll back (git ref or byte-for-byte tree). Restart is never automatic.',
    params: { type: 'object', properties: { targetId: { type: 'string' } }, required: ['targetId'] },
    run: async ({ targetId } = {}) => deploy.deploy({ targetId, actor: 'agent' }),
  });

  registry.register({
    name: 'deploy_cycles',
    category: 'deploy',
    description: 'Inspect deployment cycle history with verdicts, metrics, and rollback evidence.',
    params: { type: 'object', properties: { targetId: { type: 'string' }, limit: { type: 'number' } } },
    run: ({ targetId, limit } = {}) => ({ cycles: deploy.cycles({ targetId, limit }) }),
  });

  registry.register({
    name: 'deploy_restart',
    category: 'deploy',
    risk: 'approval',
    description: 'Restart a deployed target\'s service using its registered restart command. Explicit and approval-backed — never automatic, even after a green deploy.',
    params: { type: 'object', properties: { targetId: { type: 'string' } }, required: ['targetId'] },
    run: async ({ targetId } = {}) => {
      const target = deploy.getTarget(targetId);
      if (!target) throw new Error(`deploy target ${targetId} not found`);
      if (!target.restartCommand) throw new Error('target has no restart command registered');
      const { runCommand } = await import('../ouroboros/loop.js');
      const res = await runCommand(target.restartCommand, { cwd: target.path, timeoutMs: 60000 });
      deploy.ledger?.append('deploy.restart', { targetId, exitCode: res.exitCode }, 'agent');
      return { targetId, exitCode: res.exitCode, outputTail: res.output.slice(-600) };
    },
  });

  if (transport && deployClient) {
    registry.register({
      name: 'deploy_transport_start',
      category: 'deploy',
      description: "Start the mTLS deployment receiver: mutual-TLS artifact transport trusted only by this system's own CA. Certless and foreign-CA clients are refused at the handshake. Loopback/LAN only — not internet exposure.",
      params: { type: 'object', properties: {} },
      run: async () => await transport.start(),
    });

    registry.register({
      name: 'deploy_transport_status',
      category: 'deploy',
      description: 'Deployment transport status: listening port, verified deployments, live bytes, rollback availability, honest boundary.',
      params: { type: 'object', properties: {} },
      run: () => transport.status(),
    });

    registry.register({
      name: 'deploy_transport_push',
      category: 'deploy',
      risk: 'approval',
      description: 'Push files to a remote deployment receiver over mutual TLS. Every artifact sha256-verified byte-for-byte on the receiving side — mismatches are honest rejections. activate=true swaps the live directory atomically with rollback available.',
      params: {
        type: 'object',
        properties: {
          host: { type: 'string' }, port: { type: 'number' },
          files: { type: 'array', items: { type: 'string' } },
          id: { type: 'string' }, activate: { type: 'boolean' },
        },
        required: ['host', 'port', 'files'],
      },
      run: async ({ host, port, files, id, activate } = {}) => await deployClient.deploy({ host, port, files, id, activate }),
    });

    registry.register({
      name: 'deploy_transport_rollback',
      category: 'deploy',
      risk: 'approval',
      description: 'Roll back the live deployment to the previous verified one. Bytes, not hope.',
      params: { type: 'object', properties: {} },
      run: () => transport.rollback({ actor: 'agent' }),
    });

    registry.register({
      name: 'deploy_transport_stop',
      category: 'deploy',
      description: 'Stop the mTLS deployment receiver.',
      params: { type: 'object', properties: {} },
      run: async () => { await transport.stop(); return { stopped: true }; },
    });
  }
}
