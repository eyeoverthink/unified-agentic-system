// Kwant 5-Framework SDLC Stage Engine (stage_engine.rs parity):
// Supports: kwant, bmad, openspec, spec-kit, superpowers.
import { newId, nowIso } from '../core/util.js';

export const SDLC_FRAMEWORKS = Object.freeze({
  kwant: {
    name: 'kwant',
    stages: ['brief', 'plan', 'worktree', 'implement', 'verify', 'prepush', 'review', 'merge'],
    requiredArtifacts: {
      brief: ['summary'],
      plan: ['steps'],
      worktree: ['branch'],
      implement: ['changes'],
      verify: ['testsPassed'],
      prepush: ['prepushPassed'],
      review: ['approved'],
      merge: ['merged'],
    },
  },
  bmad: {
    name: 'bmad',
    stages: ['analyst', 'pm', 'architect', 'scrum_master', 'dev', 'qa'],
    requiredArtifacts: {
      analyst: ['research'],
      pm: ['prd'],
      architect: ['architecture'],
      scrum_master: ['stories'],
      dev: ['implementation'],
      qa: ['verification'],
    },
  },
  openspec: {
    name: 'openspec',
    stages: ['proposal', 'spec_delta', 'design', 'tasks', 'apply', 'archive'],
    requiredArtifacts: {
      proposal: ['proposal'],
      spec_delta: ['deltas'],
      design: ['design'],
      tasks: ['tasks'],
      apply: ['diff'],
      archive: ['archived'],
    },
  },
  'spec-kit': {
    name: 'spec-kit',
    stages: ['constitution', 'specify', 'clarify', 'plan', 'tasks', 'implement'],
    requiredArtifacts: {
      constitution: ['principles'],
      specify: ['spec'],
      clarify: ['clarifications'],
      plan: ['technicalPlan'],
      tasks: ['taskList'],
      implement: ['implemented'],
    },
  },
  superpowers: {
    name: 'superpowers',
    stages: ['brainstorm', 'write_plan', 'execute_plan', 'tdd', 'code_review', 'finish_branch'],
    requiredArtifacts: {
      brainstorm: ['designDoc'],
      write_plan: ['plan'],
      execute_plan: ['executionLog'],
      tdd: ['testsPassed'],
      code_review: ['reviewNotes'],
      finish_branch: ['branchFinished'],
    },
  },
});

export class StageEngine {
  constructor({ ledger = null } = {}) {
    this.ledger = ledger;
    this.runs = new Map(); // runId -> state
  }

  listFrameworks() {
    return Object.values(SDLC_FRAMEWORKS).map((f) => ({ name: f.name, stages: [...f.stages] }));
  }

  start(framework, { title = 'Dev Task', meta = {} } = {}) {
    const fw = SDLC_FRAMEWORKS[String(framework || '').toLowerCase()];
    if (!fw) {
      throw new Error(`Unknown SDLC framework "${framework}". Expected one of: ${Object.keys(SDLC_FRAMEWORKS).join(', ')}`);
    }
    const id = newId('sdlc');
    const state = {
      id,
      framework: fw.name,
      title,
      stages: [...fw.stages],
      currentIndex: 0,
      currentStage: fw.stages[0],
      completedStages: [],
      artifacts: {},
      status: 'active',
      meta,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.runs.set(id, state);
    this.ledger?.append('dev.stage.start', { id, framework: fw.name, stage: state.currentStage }, 'dev');
    return structuredClone(state);
  }

  get(runId) {
    const s = this.runs.get(runId);
    return s ? structuredClone(s) : null;
  }

  validateStageArtifacts(framework, stage, artifacts = {}) {
    const fw = SDLC_FRAMEWORKS[framework];
    const req = fw?.requiredArtifacts?.[stage] || [];
    const missing = req.filter((k) => artifacts[k] === undefined || artifacts[k] === null || artifacts[k] === '');
    return { valid: missing.length === 0, missing, required: req };
  }

  advance(runId, artifacts = {}) {
    const state = this.runs.get(runId);
    if (!state) throw new Error(`SDLC run not found: ${runId}`);
    if (state.status === 'completed') throw new Error(`SDLC run ${runId} is already completed`);

    const stage = state.currentStage;
    const mergedArtifacts = { ...(state.artifacts[stage] || {}), ...artifacts };
    const check = this.validateStageArtifacts(state.framework, stage, mergedArtifacts);
    if (!check.valid) {
      throw new Error(`Missing required artifacts for ${state.framework}:${stage}: ${check.missing.join(', ')}`);
    }

    state.artifacts[stage] = mergedArtifacts;
    if (!state.completedStages.includes(stage)) state.completedStages.push(stage);

    if (state.currentIndex + 1 >= state.stages.length) {
      state.status = 'completed';
    } else {
      state.currentIndex += 1;
      state.currentStage = state.stages[state.currentIndex];
    }
    state.updatedAt = nowIso();
    this.ledger?.append('dev.stage.advance', { id: runId, framework: state.framework, from: stage, to: state.currentStage, status: state.status }, 'dev');
    return structuredClone(state);
  }

  revert(runId, targetStage = null) {
    const state = this.runs.get(runId);
    if (!state) throw new Error(`SDLC run not found: ${runId}`);
    const idx = targetStage ? state.stages.indexOf(targetStage) : Math.max(0, state.currentIndex - 1);
    if (idx < 0) throw new Error(`Stage "${targetStage}" not in ${state.framework}`);
    state.currentIndex = idx;
    state.currentStage = state.stages[idx];
    state.status = 'active';
    state.completedStages = state.completedStages.slice(0, idx);
    state.updatedAt = nowIso();
    return structuredClone(state);
  }
}
