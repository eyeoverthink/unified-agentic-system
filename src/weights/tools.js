// Agent-tool registrations for the weights & training lane.
// Contract follows src/tools/registry.js: { name, category, params, risk: 'safe'|'approval', run(args, ctx) }.
// Network transfers, file writes, and trainer execution are 'approval' risk — real resources, real side effects.
import { huggingFaceUrl } from './downloads.js';
import { TRAINING_BOUNDARY } from './training.js';

export function registerWeightTools(registry, { inventory, downloads, training }) {
  if (!registry) return;

  registry.register({
    name: 'weights_scan_dirs',
    category: 'weights',
    description: 'Scan directories for local weight files (.safetensors/.gguf/.bin/.onnx/.pt). Reads headers only — never hashes during scan.',
    params: {
      type: 'object', required: ['dirs'],
      properties: { dirs: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8 } },
    },
    run: ({ dirs } = {}) => {
      if (!Array.isArray(dirs) || !dirs.length || dirs.length > 8) throw new Error('dirs: 1-8 directory paths required');
      return inventory.scanDirectories(dirs, { actor: 'agent' });
    },
  });

  registry.register({
    name: 'weights_scan_ollama',
    category: 'weights',
    description: 'Inventory the Ollama server: served tags plus manifest-to-blob resolution. Blob sha256 comes free from content addressing.',
    params: { type: 'object', properties: {} },
    run: () => inventory.scanOllama({ actor: 'agent' }),
  });

  registry.register({
    name: 'weights_list',
    category: 'weights',
    description: 'List inventoried weight files with format, size, architecture, and hash state, plus registry stats.',
    params: { type: 'object', properties: { format: { type: 'string' }, source: { type: 'string' }, limit: { type: 'integer' } } },
    run: (args = {}) => ({ weights: inventory.list(args), stats: inventory.stats() }),
  });

  registry.register({
    name: 'weights_hash',
    category: 'weights',
    risk: 'approval',
    description: 'Compute the full streaming sha256 of one inventoried weight file. Real I/O cost on multi-GB files — use deliberately.',
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    run: ({ id } = {}) => inventory.hashWeight(id, { actor: 'agent' }),
  });

  registry.register({
    name: 'weights_download',
    category: 'weights',
    risk: 'approval',
    description: 'Start a real HTTP/HTTPS weight download with progress, sha256 verification, and ledger evidence. Potentially many GB of network transfer.',
    params: {
      type: 'object',
      properties: {
        url: { type: 'string' }, destPath: { type: 'string' }, sha256: { type: 'string' },
        hfRepo: { type: 'string' }, hfFile: { type: 'string' }, hfRevision: { type: 'string' },
      },
    },
    run: ({ url, destPath, sha256, hfRepo, hfFile, hfRevision } = {}) => {
      const finalUrl = url || (hfRepo && hfFile ? huggingFaceUrl(hfRepo, hfFile, hfRevision) : null);
      if (!finalUrl) throw new Error('provide url, or hfRepo+hfFile');
      return downloads.start({ url: finalUrl, destPath, sha256, actor: 'agent' });
    },
  });

  registry.register({
    name: 'weights_downloads',
    category: 'weights',
    description: 'List download jobs with progress bytes and status.',
    params: { type: 'object', properties: { status: { type: 'string' } } },
    run: ({ status } = {}) => ({ downloads: downloads.list({ status }) }),
  });

  registry.register({
    name: 'weights_download_cancel',
    category: 'weights',
    risk: 'approval',
    description: 'Cancel a running download. Partial bytes are deleted.',
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    run: ({ id } = {}) => downloads.cancel(id, { actor: 'agent' }),
  });

  registry.register({
    name: 'training_build_dataset',
    category: 'training',
    risk: 'approval',
    description: 'Build a JSONL instruction dataset from active user-centric teachings. Rows are real lessons the operator taught or confirmed.',
    params: {
      type: 'object', required: ['name'],
      properties: { name: { type: 'string' }, kinds: { type: 'array', items: { type: 'string' } }, minConfidence: { type: 'number' } },
    },
    run: ({ name, kinds, minConfidence } = {}) => training.buildDataset({ name, kinds, minConfidence, actor: 'agent' }),
  });

  registry.register({
    name: 'training_validate',
    category: 'training',
    description: 'Validate a training job spec (method/rank/lr/epochs/batch bounds) without submitting.',
    params: { type: 'object', required: ['spec'], properties: { spec: { type: 'object' } } },
    run: ({ spec } = {}) => training.validate(spec),
  });

  registry.register({
    name: 'training_submit',
    category: 'training',
    risk: 'approval',
    description: `Submit a validated training job — runs the OPERATOR-CONFIGURED trainer command as a managed subprocess with real compute cost. Boundary: ${TRAINING_BOUNDARY}`,
    params: {
      type: 'object', required: ['name', 'spec', 'datasetId'],
      properties: { name: { type: 'string' }, spec: { type: 'object' }, datasetId: { type: 'string' } },
    },
    run: ({ name, spec, datasetId } = {}) => training.submit({ name, spec, datasetId, actor: 'agent' }),
  });

  registry.register({
    name: 'training_status',
    category: 'training',
    description: 'List training jobs with status, exit codes, and output artifacts. Includes the orchestration-only boundary statement.',
    params: { type: 'object', properties: { status: { type: 'string' } } },
    run: ({ status } = {}) => ({ jobs: training.listJobs({ status }), boundary: TRAINING_BOUNDARY }),
  });

  registry.register({
    name: 'training_log',
    category: 'training',
    description: 'Read the bounded tail of a training job log.',
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, bytes: { type: 'integer' } } },
    run: ({ id, bytes } = {}) => training.logTail(id, { bytes }),
  });

  registry.register({
    name: 'training_cancel',
    category: 'training',
    risk: 'approval',
    description: 'Cancel a queued/running training job. Kills the trainer process tree.',
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    run: ({ id } = {}) => training.cancel(id, { actor: 'agent' }),
  });
}
