// Agent-tool registrations for continuous deployment.
export function registerDeployTools(registry, { deploy }) {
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
}
