// Flight School: progressive autonomy tiers (observe -> sandbox -> act)
// promoted/demoted from verified scorecard observations.
import { newId, nowIso } from '../core/util.js';

export const TIERS = Object.freeze(['observe', 'sandbox', 'act']);

export class FlightSchool {
  constructor({ store, ledger = null, bus = null, promoteStreak = 3, demoteStreak = 2, minPassRate = 0.8, minAvgScore = 0.7 } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.promoteStreak = promoteStreak;
    this.demoteStreak = demoteStreak;
    this.minPassRate = minPassRate;
    this.minAvgScore = minAvgScore;
  }

  getPolicy(agentId, taskClass = 'general') {
    const row = this.store.get('SELECT * FROM capability_policies WHERE agent_id = ? AND task_class = ?', agentId, taskClass);
    if (!row) {
      return {
        agentId,
        taskClass,
        tier: 'observe',
        stats: { runs: 0, passes: 0, failures: 0, consecutivePasses: 0, consecutiveFailures: 0, avgScore: 0, avgLatencyMs: 0 },
        updated: null,
      };
    }
    return {
      agentId: row.agent_id,
      taskClass: row.task_class,
      tier: row.tier,
      stats: JSON.parse(row.stats_json || '{}'),
      updated: row.updated,
    };
  }

  listPolicies(agentId = null) {
    const rows = agentId
      ? this.store.all('SELECT * FROM capability_policies WHERE agent_id = ? ORDER BY updated DESC', agentId)
      : this.store.all('SELECT * FROM capability_policies ORDER BY updated DESC');
    return rows.map((r) => ({ agentId: r.agent_id, taskClass: r.task_class, tier: r.tier, stats: JSON.parse(r.stats_json || '{}'), updated: r.updated }));
  }

  setTier(agentId, taskClass, toTier, reason = 'manual') {
    if (!TIERS.includes(toTier)) throw new Error(`Invalid tier: ${toTier}`);
    const cur = this.getPolicy(agentId, taskClass);
    const now = nowIso();
    this.store.tx(() => {
      this.store.run(
        `INSERT INTO capability_policies (agent_id, task_class, tier, stats_json, updated)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, task_class) DO UPDATE SET tier = excluded.tier, updated = excluded.updated`,
        agentId, taskClass, toTier, JSON.stringify(cur.stats), now,
      );
      if (cur.tier !== toTier) {
        this.store.run(
          'INSERT INTO capability_events (id, agent_id, task_class, from_tier, to_tier, reason, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
          newId('cev'), agentId, taskClass, cur.tier, toTier, String(reason || ''), now,
        );
      }
    });
    if (cur.tier !== toTier) {
      this.ledger?.append('flight_school.tier_change', { agentId, taskClass, from: cur.tier, to: toTier, reason }, 'flight_school');
      this.bus?.publish('flight_school.tier_change', { agentId, taskClass, fromTier: cur.tier, toTier, reason });
    }
    return this.getPolicy(agentId, taskClass);
  }

  recordObservation({ agentId, taskClass = 'general', taskId = null, passed, score = null, latencyMs = 0, autoPromote = true }) {
    if (!agentId) throw new Error('agentId is required');
    const ok = Boolean(passed);
    const s = score !== null ? Number(score) : (ok ? 1 : 0);
    const lat = Math.max(0, Math.round(Number(latencyMs) || 0));
    const now = nowIso();
    const obsId = newId('obs');

    const cur = this.getPolicy(agentId, taskClass);
    const prevStats = cur.stats || {};
    const runs = (prevStats.runs || 0) + 1;
    const passes = (prevStats.passes || 0) + (ok ? 1 : 0);
    const failures = (prevStats.failures || 0) + (ok ? 0 : 1);
    const consecutivePasses = ok ? (prevStats.consecutivePasses || 0) + 1 : 0;
    const consecutiveFailures = ok ? 0 : (prevStats.consecutiveFailures || 0) + 1;
    const avgScore = Math.round((((prevStats.avgScore || 0) * (runs - 1)) + s) / runs * 1000) / 1000;
    const avgLatencyMs = Math.round((((prevStats.avgLatencyMs || 0) * (runs - 1)) + lat) / runs);
    const nextStats = { runs, passes, failures, consecutivePasses, consecutiveFailures, avgScore, avgLatencyMs };

    this.store.tx(() => {
      this.store.run(
        'INSERT INTO performance_observations (id, agent_id, task_class, task_id, passed, score, latency_ms, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        obsId, agentId, taskClass, taskId, ok ? 1 : 0, s, lat, now,
      );
      this.store.run(
        `INSERT INTO capability_policies (agent_id, task_class, tier, stats_json, updated)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, task_class) DO UPDATE SET stats_json = excluded.stats_json, updated = excluded.updated`,
        agentId, taskClass, cur.tier, JSON.stringify(nextStats), now,
      );
    });

    const tierIdx = TIERS.indexOf(cur.tier);
    const passRate = passes / runs;
    let proposal = null;
    let transition = null;

    if (consecutiveFailures >= this.demoteStreak && tierIdx > 0) {
      const nextTier = TIERS[tierIdx - 1];
      this.setTier(agentId, taskClass, nextTier, `demoted after ${consecutiveFailures} consecutive failures`);
      transition = { from: cur.tier, to: nextTier, direction: 'demote' };
    } else if (
      consecutivePasses >= this.promoteStreak &&
      passRate >= this.minPassRate &&
      avgScore >= this.minAvgScore &&
      tierIdx < TIERS.length - 1
    ) {
      const nextTier = TIERS[tierIdx + 1];
      if (autoPromote) {
        this.setTier(agentId, taskClass, nextTier, `promoted after ${consecutivePasses} consecutive verified passes (avgScore=${avgScore})`);
        transition = { from: cur.tier, to: nextTier, direction: 'promote' };
      } else {
        proposal = this.proposeTier(agentId, taskClass, nextTier);
      }
    }

    return {
      observation: { id: obsId, agentId, taskClass, taskId, passed: ok, score: s, latencyMs: lat, created: now },
      policy: this.getPolicy(agentId, taskClass),
      transition,
      proposal,
    };
  }

  proposeTier(agentId, taskClass, proposedTier) {
    if (!TIERS.includes(proposedTier)) throw new Error(`Invalid proposed tier: ${proposedTier}`);
    const id = newId('tpr');
    const created = nowIso();
    this.store.run(
      "INSERT INTO tier_proposals (id, agent_id, task_class, proposed_tier, status, created) VALUES (?, ?, ?, ?, 'pending', ?)",
      id, agentId, taskClass, proposedTier, created,
    );
    this.bus?.publish('flight_school.proposal', { id, agentId, taskClass, proposedTier });
    return { id, agentId, taskClass, proposedTier, status: 'pending', created };
  }

  decideProposal(proposalId, approve, by = 'operator') {
    const p = this.store.get('SELECT * FROM tier_proposals WHERE id = ?', proposalId);
    if (!p) throw new Error(`tier proposal ${proposalId} not found`);
    if (p.status !== 'pending') throw new Error(`tier proposal ${proposalId} already ${p.status}`);
    const status = approve ? 'approved' : 'rejected';
    this.store.run('UPDATE tier_proposals SET status = ? WHERE id = ?', status, proposalId);
    if (approve) {
      this.setTier(p.agent_id, p.task_class, p.proposed_tier, `proposal ${proposalId} approved by ${by}`);
    }
    return { id: proposalId, status, policy: this.getPolicy(p.agent_id, p.task_class) };
  }

  listProposals(status = null) {
    return this.store.all('SELECT * FROM tier_proposals WHERE (? IS NULL OR status = ?) ORDER BY created DESC LIMIT 200', status, status);
  }

  listEvents(agentId = null, limit = 100) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(`SELECT * FROM capability_events WHERE (? IS NULL OR agent_id = ?) ORDER BY created DESC LIMIT ${lim}`, agentId, agentId);
  }

  observations(agentId = null, taskClass = null, limit = 100) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(
      `SELECT * FROM performance_observations WHERE (? IS NULL OR agent_id = ?) AND (? IS NULL OR task_class = ?) ORDER BY created DESC LIMIT ${lim}`,
      agentId, agentId, taskClass, taskClass,
    );
  }
}
