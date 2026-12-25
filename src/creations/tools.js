// Agent-tool registrations for the creations/export lane.
export function registerCreationTools(registry, { creations, snapshots }) {
  if (!registry || !creations || !snapshots) return;

  registry.register({
    name: 'creations_scan',
    category: 'creations',
    risk: 'approval',
    description: 'Scan a workspace subtree and register every file as a creation with kind detection, format metadata (STL triangles, G-code layers/bounds, image dimensions, OpenSCAD/KiCad stats), and sha256 provenance.',
    params: { type: 'object', properties: { dir: { type: 'string' } } },
    run: ({ dir } = {}) => creations.scan({ dir: dir || '', actor: 'agent' }),
  });

  registry.register({
    name: 'creations_register',
    category: 'creations',
    risk: 'approval',
    description: 'Register one file as a creation: hashes bytes, detects kind, extracts real format metadata. Re-registration tracks versions honestly.',
    params: { type: 'object', properties: { filePath: { type: 'string' }, title: { type: 'string' }, project: { type: 'string' } }, required: ['filePath'] },
    run: ({ filePath, title, project } = {}) => creations.register({ filePath, title, project, source: 'agent', actor: 'agent' }),
  });

  registry.register({
    name: 'creations_list',
    category: 'creations',
    description: 'List registered creations with kind, size, metadata, and version; plus aggregate stats by kind.',
    params: { type: 'object', properties: { kind: { type: 'string' }, project: { type: 'string' } } },
    run: ({ kind, project } = {}) => ({ creations: creations.list({ kind, project }), stats: creations.stats() }),
  });

  registry.register({
    name: 'creations_verify',
    category: 'creations',
    description: 'Verify a registered creation still matches its recorded sha256 on disk — honest intact/modified/missing detection.',
    params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: ({ id } = {}) => creations.verify(id),
  });

  registry.register({
    name: 'snapshots_capture',
    category: 'creations',
    risk: 'approval',
    description: 'Capture a point-in-time workspace snapshot: every file hashed into a signed manifest. Not version control — a verifiable moment.',
    params: { type: 'object', properties: { label: { type: 'string' }, dir: { type: 'string' } } },
    run: ({ label, dir } = {}) => snapshots.capture({ label, dir: dir || '', actor: 'agent' }),
  });

  registry.register({
    name: 'snapshots_list',
    category: 'creations',
    description: 'List workspace snapshots with file counts, bytes, and manifest hashes.',
    params: { type: 'object', properties: {} },
    run: () => ({ snapshots: snapshots.list() }),
  });

  registry.register({
    name: 'snapshots_diff',
    category: 'creations',
    description: 'Diff two snapshots: added/removed/changed files by hash comparison.',
    params: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['a', 'b'] },
    run: ({ a, b } = {}) => snapshots.diff(a, b),
  });

  registry.register({
    name: 'snapshots_export',
    category: 'creations',
    risk: 'approval',
    description: 'Export a snapshot as a real tar.gz with embedded integrity manifest. Archive bytes are read-back verified before finalizing. Only files still matching their snapshot hashes are included.',
    params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: ({ id } = {}) => snapshots.exportSnapshot({ id, actor: 'agent' }),
  });

  registry.register({
    name: 'creations_export',
    category: 'creations',
    risk: 'approval',
    description: 'Export a filtered slice of the creations registry (by kind or project) as a verified tar.gz archive with integrity manifest.',
    params: { type: 'object', properties: { kind: { type: 'string' }, project: { type: 'string' } } },
    run: ({ kind, project } = {}) => snapshots.exportCreations({ registry: creations, kind: kind || null, project: project || null, actor: 'agent' }),
  });
}
