// SQLite persistence via Node's built-in node:sqlite (no native npm dependency).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const MIGRATIONS = [
  // v1 — core agency schema
  `
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated TEXT NOT NULL);

  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, description TEXT DEFAULT '',
    model_role TEXT NOT NULL DEFAULT 'reason', tools TEXT NOT NULL DEFAULT '[]', system_prompt TEXT NOT NULL,
    genome TEXT NOT NULL, traits TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL DEFAULT 'builtin',
    generation INTEGER NOT NULL DEFAULT 0, fitness REAL, runs INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1, public_key TEXT, created TEXT NOT NULL, updated TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS missions (
    id TEXT PRIMARY KEY, goal TEXT NOT NULL, status TEXT NOT NULL, plan TEXT, result TEXT, error TEXT,
    options TEXT NOT NULL DEFAULT '{}', checkpoint TEXT, replans INTEGER NOT NULL DEFAULT 0,
    score REAL, created TEXT NOT NULL, updated TEXT NOT NULL, finished TEXT
  );
  CREATE INDEX IF NOT EXISTS missions_status ON missions(status);

  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, agent_id TEXT NOT NULL, title TEXT NOT NULL,
    instructions TEXT NOT NULL, deps TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, output TEXT,
    attempts INTEGER NOT NULL DEFAULT 0, score REAL, critique TEXT, model TEXT, privacy TEXT DEFAULT 'normal',
    started TEXT, finished TEXT, created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tasks_mission ON tasks(mission_id);

  CREATE TABLE IF NOT EXISTS spans (
    id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL, kind TEXT NOT NULL,
    agent_id TEXT, status TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER, attrs TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS spans_trace ON spans(trace_id);

  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY, agent_id TEXT, scope TEXT NOT NULL DEFAULT 'agency', kind TEXT NOT NULL,
    content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', importance REAL NOT NULL DEFAULT 0.5,
    embedding TEXT, embed_model TEXT, source TEXT, hash TEXT NOT NULL, sig TEXT,
    access_count INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, accessed TEXT, archived INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS memories_kind ON memories(kind, archived);
  CREATE UNIQUE INDEX IF NOT EXISTS memories_hash ON memories(hash);

  CREATE TABLE IF NOT EXISTS edges (
    id TEXT PRIMARY KEY, src TEXT NOT NULL, rel TEXT NOT NULL, dst TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1,
    memory_id TEXT, created TEXT NOT NULL, updated TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS edges_triple ON edges(src, rel, dst);
  CREATE INDEX IF NOT EXISTS edges_dst ON edges(dst);

  CREATE TABLE IF NOT EXISTS ledger (
    seq INTEGER PRIMARY KEY, ts TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, data TEXT NOT NULL,
    prev TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, sig TEXT NOT NULL, signer TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY, mission_id TEXT, task_id TEXT, agent_id TEXT, tool TEXT NOT NULL, args TEXT NOT NULL,
    reason TEXT, status TEXT NOT NULL DEFAULT 'pending', created TEXT NOT NULL, decided TEXT, decided_by TEXT
  );

  CREATE TABLE IF NOT EXISTS workflows (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT DEFAULT '', def TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
    api_key_hash TEXT, created TEXT NOT NULL, updated TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workflow_runs (
    id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, status TEXT NOT NULL, input TEXT, output TEXT, node_states TEXT,
    error TEXT, created TEXT NOT NULL, finished TEXT
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY, channel TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT, type TEXT NOT NULL,
    body TEXT NOT NULL, sig TEXT, verified INTEGER NOT NULL DEFAULT 0, ts TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel, ts);

  CREATE TABLE IF NOT EXISTS peers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, public_key TEXT NOT NULL,
    trust TEXT NOT NULL DEFAULT 'known', last_seen TEXT, created TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mesh_nonces (nonce TEXT PRIMARY KEY, ts INTEGER NOT NULL);

  CREATE TABLE IF NOT EXISTS evolution (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, generation INTEGER NOT NULL, genome TEXT NOT NULL,
    fitness REAL, parent_a TEXT, parent_b TEXT, promoted INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dreams (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, summary TEXT NOT NULL, inputs TEXT NOT NULL DEFAULT '[]',
    stats TEXT NOT NULL DEFAULT '{}', sig TEXT NOT NULL, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bench_runs (
    id TEXT PRIMARY KEY, suite TEXT NOT NULL, results TEXT NOT NULL, score REAL NOT NULL, models TEXT, created TEXT NOT NULL
  );
  `,

  // v2 — full-text index over memories for keyword recall
  `
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(content, tags, content='memories', content_rowid='rowid');
  CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, content, tags) VALUES (new.rowid, new.content, new.tags);
  END;
  CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content, tags) VALUES('delete', old.rowid, old.content, old.tags);
  END;
  CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF content, tags ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content, tags) VALUES('delete', old.rowid, old.content, old.tags);
    INSERT INTO memories_fts(rowid, content, tags) VALUES (new.rowid, new.content, new.tags);
  END;
  `,

  // v3 — evolution evidence
  `ALTER TABLE evolution ADD COLUMN detail TEXT NOT NULL DEFAULT '{}';`,

  // v4 — Red Queen exams
  `CREATE TABLE IF NOT EXISTS exam_items (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, task TEXT NOT NULL, answer TEXT NOT NULL, match TEXT NOT NULL,
    split TEXT NOT NULL DEFAULT 'train', status TEXT NOT NULL, origin TEXT NOT NULL, program TEXT,
    stats TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL, updated TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS exam_items_agent ON exam_items(agent_id, status);`,

  // v5 — crystallized skills
  `CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL, params TEXT NOT NULL, code TEXT NOT NULL,
    code_sha256 TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, verification TEXT NOT NULL DEFAULT '{}',
    uses INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, updated TEXT NOT NULL
  );`,

  // v6 — learned binders
  `CREATE TABLE IF NOT EXISTS skill_examples (
    id TEXT PRIMARY KEY, skill TEXT NOT NULL, task TEXT NOT NULL, input TEXT, label TEXT NOT NULL, created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS skill_examples_skill ON skill_examples(skill, label);
  CREATE TABLE IF NOT EXISTS skill_binders (
    id TEXT PRIMARY KEY, skill TEXT NOT NULL, code TEXT NOT NULL, code_sha256 TEXT NOT NULL, status TEXT NOT NULL,
    verification TEXT NOT NULL DEFAULT '{}', examples INTEGER NOT NULL DEFAULT 0, uses INTEGER NOT NULL DEFAULT 0,
    created TEXT NOT NULL, updated TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS skill_binders_skill ON skill_binders(skill, status);`,

  // v7 — capability gaps
  `CREATE TABLE IF NOT EXISTS skill_gaps (
    id TEXT PRIMARY KEY, skill TEXT NOT NULL, task TEXT NOT NULL, answer REAL NOT NULL, markers TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open', resolved_by TEXT, created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS skill_gaps_skill ON skill_gaps(skill, status);`,

  // v8 — skill composition
  `CREATE TABLE IF NOT EXISTS skill_chains (
    id TEXT PRIMARY KEY, signature TEXT NOT NULL, task TEXT NOT NULL, steps TEXT NOT NULL, out REAL, label TEXT NOT NULL,
    composed TEXT, created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS skill_chains_sig ON skill_chains(signature, label);`,

  // v9 — Devin session forest, attribution & enterprise policies
  `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, working_directory TEXT, backend_type TEXT DEFAULT 'local', model TEXT,
    permission_mode TEXT NOT NULL DEFAULT 'ask', created_at TEXT NOT NULL, last_activity_at TEXT NOT NULL,
    total_tokens INTEGER NOT NULL DEFAULT 0, current_epoch INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS message_nodes (
    row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, node_id TEXT NOT NULL,
    parent_node_id TEXT, chat_message TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE(session_id, node_id)
  );
  CREATE INDEX IF NOT EXISTS message_nodes_session ON message_nodes(session_id, parent_node_id);

  CREATE TABLE IF NOT EXISTS session_messages (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, sequence_number INTEGER NOT NULL, role TEXT NOT NULL,
    content TEXT NOT NULL, tool_call_id TEXT, tool_calls_json TEXT, timestamp TEXT NOT NULL,
    compaction_epoch INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS session_messages_sess ON session_messages(session_id, sequence_number);

  CREATE VIRTUAL TABLE IF NOT EXISTS session_messages_fts USING fts5(content, role, content='session_messages', content_rowid='rowid');
  CREATE TRIGGER IF NOT EXISTS session_messages_ai AFTER INSERT ON session_messages BEGIN
    INSERT INTO session_messages_fts(rowid, content, role) VALUES (new.rowid, new.content, new.role);
  END;
  CREATE TRIGGER IF NOT EXISTS session_messages_ad AFTER DELETE ON session_messages BEGIN
    INSERT INTO session_messages_fts(session_messages_fts, rowid, content, role) VALUES('delete', old.rowid, old.content, old.role);
  END;
  CREATE TRIGGER IF NOT EXISTS session_messages_au AFTER UPDATE OF content, role ON session_messages BEGIN
    INSERT INTO session_messages_fts(session_messages_fts, rowid, content, role) VALUES('delete', old.rowid, old.content, old.role);
    INSERT INTO session_messages_fts(rowid, content, role) VALUES (new.rowid, new.content, new.role);
  END;

  CREATE TABLE IF NOT EXISTS tool_call_state (
    session_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, tool_call_json TEXT NOT NULL,
    tool_call_update_json TEXT, PRIMARY KEY (session_id, tool_call_id)
  );

  CREATE TABLE IF NOT EXISTS subagent_heads (
    session_id TEXT NOT NULL, agent_id TEXT NOT NULL, chain_node_id TEXT NOT NULL,
    updated_at TEXT NOT NULL, PRIMARY KEY (session_id, agent_id)
  );

  CREATE TABLE IF NOT EXISTS prompt_history (
    id TEXT PRIMARY KEY, content TEXT NOT NULL, timestamp TEXT NOT NULL, session_id TEXT
  );

  CREATE TABLE IF NOT EXISTS code_attributions (
    id TEXT PRIMARY KEY, file_path TEXT NOT NULL, commit_sha TEXT, total_lines INTEGER NOT NULL DEFAULT 0,
    agent_lines INTEGER NOT NULL DEFAULT 0, human_lines INTEGER NOT NULL DEFAULT 0,
    hunks_json TEXT NOT NULL DEFAULT '[]', created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS code_attributions_file ON code_attributions(file_path);

  CREATE TABLE IF NOT EXISTS policy_audit_log (
    id TEXT PRIMARY KEY, policy_key TEXT NOT NULL, subject TEXT NOT NULL, decision TEXT NOT NULL,
    reason TEXT, ts TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS policy_audit_ts ON policy_audit_log(ts);
  `,

  // v10 — Kwant mission verdicts, audits, flight school, knowledge facts, goals, parallel scenarios & watchdog
  `
  CREATE TABLE IF NOT EXISTS task_contracts (
    task_id TEXT PRIMARY KEY, criteria_json TEXT NOT NULL DEFAULT '[]',
    checks_json TEXT NOT NULL DEFAULT '[]', risk_tier TEXT NOT NULL DEFAULT 'normal'
  );

  CREATE TABLE IF NOT EXISTS outcome_checks (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, spec_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending', output TEXT, created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS outcome_checks_task ON outcome_checks(task_id);

  CREATE TABLE IF NOT EXISTS task_verdicts (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, mission_id TEXT, verdict TEXT NOT NULL,
    confidence REAL, author_model TEXT, verifier_model TEXT, evidence_json TEXT NOT NULL DEFAULT '{}',
    created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS task_verdicts_task ON task_verdicts(task_id);
  CREATE TRIGGER IF NOT EXISTS task_verdicts_no_delete BEFORE DELETE ON task_verdicts BEGIN
    SELECT RAISE(ABORT, 'task_verdicts is append-only and cannot be deleted');
  END;

  CREATE TABLE IF NOT EXISTS task_audits (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, mission_id TEXT, trigger_reason TEXT NOT NULL,
    owner_agent TEXT NOT NULL, challenger_agent TEXT NOT NULL, risks_json TEXT NOT NULL DEFAULT '[]',
    rebuttal TEXT, status TEXT NOT NULL DEFAULT 'open', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS task_checkpoints (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, label TEXT NOT NULL, snapshot_json TEXT NOT NULL DEFAULT '{}',
    git_ref TEXT, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS autofix_attempts (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, failure_class TEXT NOT NULL, strategy TEXT NOT NULL,
    status TEXT NOT NULL, detail TEXT, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS capability_policies (
    agent_id TEXT NOT NULL, task_class TEXT NOT NULL, tier TEXT NOT NULL DEFAULT 'observe',
    stats_json TEXT NOT NULL DEFAULT '{}', updated TEXT NOT NULL, PRIMARY KEY(agent_id, task_class)
  );

  CREATE TABLE IF NOT EXISTS capability_events (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, task_class TEXT NOT NULL,
    from_tier TEXT NOT NULL, to_tier TEXT NOT NULL, reason TEXT, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tier_proposals (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, task_class TEXT NOT NULL,
    proposed_tier TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS performance_observations (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, task_class TEXT NOT NULL, task_id TEXT,
    passed INTEGER NOT NULL, score REAL, latency_ms INTEGER, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS knowledge_facts (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT NOT NULL, subject TEXT NOT NULL,
    predicate TEXT NOT NULL, object TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 0.7,
    trust TEXT NOT NULL DEFAULT 'bot', source TEXT, provenance_json TEXT NOT NULL DEFAULT '{}',
    citations_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'proposed',
    created TEXT NOT NULL, updated TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS knowledge_facts_scope ON knowledge_facts(scope, scope_id, subject);

  CREATE TABLE IF NOT EXISTS fact_evidence (
    id TEXT PRIMARY KEY, fact_id TEXT NOT NULL, source_type TEXT NOT NULL,
    source_ref TEXT, excerpt TEXT, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS fact_disputes (
    id TEXT PRIMARY KEY, fact_a TEXT NOT NULL, fact_b TEXT NOT NULL,
    reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS skill_recordings (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, steps_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'recording', skill_name TEXT, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS goals (
    id TEXT PRIMARY KEY, goal TEXT NOT NULL, check_spec_json TEXT NOT NULL DEFAULT '{}',
    every_minutes INTEGER NOT NULL DEFAULT 15, confirm_failures INTEGER NOT NULL DEFAULT 2,
    consecutive_failures INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
    last_run TEXT, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS goal_checks (
    id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, kind TEXT NOT NULL,
    spec_json TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS goal_observations (
    id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, ok INTEGER NOT NULL,
    metric_json TEXT NOT NULL DEFAULT '{}', error TEXT, ts TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS goal_mission_links (
    goal_id TEXT NOT NULL, mission_id TEXT NOT NULL, created TEXT NOT NULL,
    PRIMARY KEY(goal_id, mission_id)
  );

  CREATE TABLE IF NOT EXISTS pu_scenarios (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, branches_json TEXT NOT NULL DEFAULT '[]',
    load_profile_json TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pu_runs (
    id TEXT PRIMARY KEY, scenario_id TEXT NOT NULL, results_json TEXT NOT NULL DEFAULT '{}',
    winner TEXT, status TEXT NOT NULL, created TEXT NOT NULL, finished TEXT
  );

  CREATE TABLE IF NOT EXISTS work_ahead_runs (
    id TEXT PRIMARY KEY, channel_id TEXT, agent_id TEXT NOT NULL, prompt TEXT NOT NULL,
    result TEXT, status TEXT NOT NULL, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS hire_proposals (
    id TEXT PRIMARY KEY, proposer_agent_id TEXT, role TEXT NOT NULL, spec_json TEXT NOT NULL DEFAULT '{}',
    policy TEXT NOT NULL DEFAULT 'manual', status TEXT NOT NULL DEFAULT 'pending', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bot_plans (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL,
    steps_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'draft', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bot_actions (
    id TEXT PRIMARY KEY, plan_id TEXT, agent_id TEXT NOT NULL, action_type TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}', undo_json TEXT, status TEXT NOT NULL DEFAULT 'applied',
    created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS watchdog_findings (
    id TEXT PRIMARY KEY, rule TEXT NOT NULL, severity TEXT NOT NULL, agent_id TEXT,
    detail_json TEXT NOT NULL DEFAULT '{}', acknowledged INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL
  );
  `,

  // v11 — OpenBot / Kwant providers, MCP, vault, routines & dev mode
  `
  CREATE TABLE IF NOT EXISTS llm_profiles (
    id TEXT PRIMARY KEY, driver TEXT NOT NULL, name TEXT NOT NULL, endpoint TEXT, protocol TEXT,
    api_key_ref TEXT, priority INTEGER NOT NULL DEFAULT 100, limited_until INTEGER,
    budget_usd REAL, spent_usd REAL NOT NULL DEFAULT 0, config_json TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1, updated TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS llm_profile_endpoints (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, url TEXT NOT NULL, model TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 100, enabled INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS model_usage (
    id TEXT PRIMARY KEY, profile_id TEXT, model TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0, ts TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bot_budgets (
    agent_id TEXT PRIMARY KEY, daily_usd REAL, monthly_usd REAL,
    spent_today_usd REAL NOT NULL DEFAULT 0, reset_day TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS mcp_servers (
    name TEXT PRIMARY KEY, transport TEXT NOT NULL, command TEXT, args_json TEXT NOT NULL DEFAULT '[]',
    url TEXT, env_json TEXT NOT NULL DEFAULT '{}', oauth_json TEXT NOT NULL DEFAULT '{}',
    safe_tools_json TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1, updated TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS mcp_grants (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, token_sha256 TEXT NOT NULL,
    agent_ids_json TEXT NOT NULL DEFAULT '[]', budget_usd REAL, spent_usd REAL NOT NULL DEFAULT 0,
    max_concurrent INTEGER NOT NULL DEFAULT 4, active_calls INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS agent_connections (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, token_sha256 TEXT NOT NULL,
    spaces_json TEXT NOT NULL DEFAULT '[]', bots_json TEXT NOT NULL DEFAULT '[]',
    calls_ok INTEGER NOT NULL DEFAULT 0, calls_refused INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS agent_connection_calls (
    id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, method TEXT NOT NULL,
    status TEXT NOT NULL, detail TEXT, ts TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS vault_secrets (
    id TEXT PRIMARY KEY, source TEXT NOT NULL DEFAULT 'local', kind TEXT NOT NULL,
    label TEXT NOT NULL, origin TEXT, username TEXT, ciphertext TEXT NOT NULL,
    iv TEXT NOT NULL, tag TEXT NOT NULL, kdf_algo TEXT, kdf_salt TEXT,
    kdf_params_json TEXT, meta_json TEXT NOT NULL DEFAULT '{}', updated TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS routines (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, agent_id TEXT NOT NULL, cron TEXT NOT NULL,
    tz TEXT NOT NULL DEFAULT 'UTC', prompt TEXT NOT NULL, reuse_conversation INTEGER NOT NULL DEFAULT 0,
    sidecar_id TEXT, enabled INTEGER NOT NULL DEFAULT 0, check_script TEXT,
    webhook_key_hash TEXT, last_run TEXT, next_run TEXT, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS routine_runs (
    id TEXT PRIMARY KEY, routine_id TEXT NOT NULL, status TEXT NOT NULL,
    output TEXT, error TEXT, started TEXT NOT NULL, finished TEXT
  );

  CREATE TABLE IF NOT EXISTS routine_suggestions (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, cron TEXT NOT NULL, prompt TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'pending', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dev_repos (
    id TEXT PRIMARY KEY, path TEXT NOT NULL, remote_url TEXT, forge_type TEXT,
    branch TEXT, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dev_worktrees (
    id TEXT PRIMARY KEY, repo_id TEXT, branch TEXT NOT NULL, path TEXT NOT NULL,
    task_id TEXT, status TEXT NOT NULL DEFAULT 'active', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dev_prepush_cards (
    id TEXT PRIMARY KEY, repo_id TEXT, branch TEXT, findings_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dev_line_notes (
    id TEXT PRIMARY KEY, repo_id TEXT, pr_ref TEXT, file_path TEXT NOT NULL,
    line INTEGER NOT NULL, severity TEXT NOT NULL, note TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dev_fix_items (
    id TEXT PRIMARY KEY, repo_id TEXT, note_id TEXT, title TEXT NOT NULL,
    patch TEXT, status TEXT NOT NULL DEFAULT 'open', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dev_project_maps (
    id TEXT PRIMARY KEY, repo_id TEXT, graph_json TEXT NOT NULL DEFAULT '{}',
    mermaid TEXT, updated TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dev_tickets (
    id TEXT PRIMARY KEY, site TEXT NOT NULL, external_key TEXT NOT NULL,
    title TEXT NOT NULL, brief_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'open', pr_url TEXT, updated TEXT NOT NULL
  );
  `,

  // v12 — Channels, Email, CRM, Pocket Apps, Life, Zombie & Sites
  `
  CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, config_json TEXT NOT NULL DEFAULT '{}',
    members_json TEXT NOT NULL DEFAULT '[]', instructions TEXT DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
    updated TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS channel_messages (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT,
    body TEXT NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}', direction TEXT NOT NULL DEFAULT 'inbound',
    ts TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS channel_messages_ch ON channel_messages(channel_id, ts);

  CREATE TABLE IF NOT EXISTS channel_memories (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, content TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS mailboxes (
    id TEXT PRIMARY KEY, email TEXT NOT NULL, preset TEXT, config_json TEXT NOT NULL DEFAULT '{}',
    signature TEXT DEFAULT '', rules_json TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1,
    updated TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS emails (
    id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL, folder TEXT NOT NULL DEFAULT 'inbox',
    sender TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
    headers_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'received',
    send_after TEXT, ts TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS emails_mailbox ON emails(mailbox_id, folder, ts);

  CREATE TABLE IF NOT EXISTS crm_customers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT, status TEXT NOT NULL DEFAULT 'lead',
    tags_json TEXT NOT NULL DEFAULT '[]', plan TEXT, ltv_cents INTEGER NOT NULL DEFAULT 0,
    private_json TEXT NOT NULL DEFAULT '{}', source TEXT, updated TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS crm_statuses (
    id TEXT PRIMARY KEY, label TEXT NOT NULL, color TEXT, sort_order INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS crm_tags (
    id TEXT PRIMARY KEY, label TEXT NOT NULL, color TEXT
  );

  CREATE TABLE IF NOT EXISTS crm_plans (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL DEFAULT 0,
    interval TEXT NOT NULL DEFAULT 'month'
  );

  CREATE TABLE IF NOT EXISTS crm_private_fields (
    id TEXT PRIMARY KEY, table_name TEXT NOT NULL, field_name TEXT NOT NULL,
    mask_mode TEXT NOT NULL DEFAULT 'redact'
  );

  CREATE TABLE IF NOT EXISTS crm_activity (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, kind TEXT NOT NULL,
    summary TEXT NOT NULL, actor TEXT, ts TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS crm_proposals (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, agent_id TEXT,
    patch_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'pending', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS crm_payments (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'USD', external_id TEXT, ts TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pocket_apps (
    code TEXT PRIMARY KEY, kit TEXT NOT NULL, title TEXT NOT NULL, pin_hash TEXT,
    state_json TEXT NOT NULL DEFAULT '{}', version INTEGER NOT NULL DEFAULT 1,
    created TEXT NOT NULL, updated TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pocket_app_versions (
    id TEXT PRIMARY KEY, code TEXT NOT NULL, version INTEGER NOT NULL,
    state_json TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS made_kits (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL,
    lint_json TEXT NOT NULL DEFAULT '{}', version INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS life_moments (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, at_ts TEXT,
    location TEXT, source TEXT, meta_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'active', created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS life_receipts (
    id TEXT PRIMARY KEY, action TEXT NOT NULL, snapshot_json TEXT NOT NULL DEFAULT '{}',
    undone INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS zombie_cases (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, external_id TEXT, subject TEXT NOT NULL,
    summary TEXT, draft_reply TEXT, status TEXT NOT NULL DEFAULT 'open',
    detected_at TEXT NOT NULL, updated TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS hosted_sites (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, files_json TEXT NOT NULL DEFAULT '{}',
    url TEXT, expires_at TEXT, created TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS custom_widgets (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL,
    layout_json TEXT NOT NULL DEFAULT '{}', data_source TEXT, updated TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS near_intents (
    id TEXT PRIMARY KEY, recipient TEXT NOT NULL, amount_near TEXT NOT NULL,
    memo TEXT, status TEXT NOT NULL DEFAULT 'pending', tx_hash TEXT, created TEXT NOT NULL
  );
  `,

  `
  CREATE TABLE IF NOT EXISTS consent_grants (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    tool TEXT,
    category TEXT,
    constraints_json TEXT NOT NULL DEFAULT '{}',
    max_uses INTEGER NOT NULL,
    uses INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    reason TEXT,
    created_by TEXT NOT NULL DEFAULT 'operator',
    signature TEXT NOT NULL,
    created TEXT NOT NULL,
    revoked TEXT
  );
  CREATE INDEX IF NOT EXISTS consent_grants_active ON consent_grants(status, expires_at);
  CREATE INDEX IF NOT EXISTS consent_grants_scope ON consent_grants(scope, tool);
  `,

  `
  CREATE TABLE IF NOT EXISTS absorb_documents (
    id TEXT PRIMARY KEY,
    job_id TEXT,
    url TEXT NOT NULL,
    final_url TEXT NOT NULL,
    kind TEXT NOT NULL,
    mime TEXT NOT NULL,
    title TEXT,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    artifact_path TEXT NOT NULL,
    text_sha256 TEXT,
    text_length INTEGER NOT NULL DEFAULT 0,
    text_preview TEXT,
    links_json TEXT NOT NULL DEFAULT '[]',
    meta_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    error TEXT,
    created TEXT NOT NULL,
    updated TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS absorb_documents_created ON absorb_documents(created);
  CREATE INDEX IF NOT EXISTS absorb_documents_sha ON absorb_documents(sha256);
  CREATE INDEX IF NOT EXISTS absorb_documents_url ON absorb_documents(final_url);
  CREATE TABLE IF NOT EXISTS absorb_jobs (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    url TEXT NOT NULL,
    status TEXT NOT NULL,
    actor TEXT NOT NULL,
    max_pages INTEGER NOT NULL DEFAULT 1,
    pages INTEGER NOT NULL DEFAULT 0,
    documents_json TEXT NOT NULL DEFAULT '[]',
    facts_json TEXT NOT NULL DEFAULT '[]',
    detail_json TEXT NOT NULL DEFAULT '{}',
    error TEXT,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    completed TEXT
  );
  CREATE INDEX IF NOT EXISTS absorb_jobs_created ON absorb_jobs(created);
  CREATE INDEX IF NOT EXISTS absorb_jobs_status ON absorb_jobs(status);
  `,

  // Agent spawning lineage/lifecycle + user-centric teaching loop
  `
  CREATE TABLE IF NOT EXISTS agent_lifecycle (
    agent_id TEXT PRIMARY KEY,
    parent_id TEXT,
    generation INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    purpose TEXT NOT NULL DEFAULT '',
    max_children INTEGER NOT NULL DEFAULT 3,
    child_count INTEGER NOT NULL DEFAULT 0,
    assignment_count INTEGER NOT NULL DEFAULT 0,
    last_assigned TEXT,
    retired_reason TEXT,
    created TEXT NOT NULL,
    updated TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_lifecycle_parent ON agent_lifecycle(parent_id);
  CREATE INDEX IF NOT EXISTS agent_lifecycle_status ON agent_lifecycle(status);

  CREATE TABLE IF NOT EXISTS agent_spawn_events (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    child_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    reason TEXT,
    spec_json TEXT NOT NULL DEFAULT '{}',
    created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_spawn_events_parent ON agent_spawn_events(parent_id);
  CREATE INDEX IF NOT EXISTS agent_spawn_events_child ON agent_spawn_events(child_id);

  CREATE TABLE IF NOT EXISTS teachings (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    statement TEXT NOT NULL,
    context TEXT NOT NULL DEFAULT '',
    agent_id TEXT,
    memory_id TEXT,
    examples_json TEXT NOT NULL DEFAULT '[]',
    counterexamples_json TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    importance REAL NOT NULL DEFAULT 0.6,
    confidence REAL NOT NULL DEFAULT 0.7,
    allow_remote INTEGER NOT NULL DEFAULT 0,
    feedback_positive INTEGER NOT NULL DEFAULT 0,
    feedback_negative INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    activated TEXT,
    retired TEXT
  );
  CREATE INDEX IF NOT EXISTS teachings_status ON teachings(status);
  CREATE INDEX IF NOT EXISTS teachings_agent ON teachings(agent_id, status);
  CREATE INDEX IF NOT EXISTS teachings_kind ON teachings(kind, status);

  CREATE TABLE IF NOT EXISTS teaching_events (
    id TEXT PRIMARY KEY,
    teaching_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}',
    created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS teaching_events_teaching ON teaching_events(teaching_id, created);

  CREATE TABLE IF NOT EXISTS teaching_evals (
    id TEXT PRIMARY KEY,
    teaching_id TEXT NOT NULL,
    agent_id TEXT,
    task TEXT NOT NULL,
    expected TEXT,
    match TEXT NOT NULL DEFAULT 'text',
    mode TEXT NOT NULL,
    passed INTEGER NOT NULL,
    score REAL NOT NULL,
    model TEXT,
    output_preview TEXT,
    detail_json TEXT NOT NULL DEFAULT '{}',
    created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS teaching_evals_teaching ON teaching_evals(teaching_id, created);
  `,

  // Media creation hub: hashed asset registry, versioned media graphs, generation jobs
  `
  CREATE TABLE IF NOT EXISTS media_assets (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    mime TEXT NOT NULL,
    title TEXT,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    artifact_path TEXT NOT NULL,
    source TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    duration_ms INTEGER,
    provenance_json TEXT NOT NULL DEFAULT '{}',
    meta_json TEXT NOT NULL DEFAULT '{}',
    tags_json TEXT NOT NULL DEFAULT '[]',
    created TEXT NOT NULL,
    updated TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS media_assets_kind ON media_assets(kind, created);
  CREATE INDEX IF NOT EXISTS media_assets_sha ON media_assets(sha256);
  CREATE INDEX IF NOT EXISTS media_assets_source ON media_assets(source, created);

  CREATE TABLE IF NOT EXISTS media_graphs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    format TEXT NOT NULL,
    graph_json TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    parent_id TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    validation_json TEXT NOT NULL DEFAULT '{}',
    notes TEXT NOT NULL DEFAULT '',
    created TEXT NOT NULL,
    updated TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS media_graphs_status ON media_graphs(status);
  CREATE INDEX IF NOT EXISTS media_graphs_parent ON media_graphs(parent_id);

  CREATE TABLE IF NOT EXISTS media_jobs (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    server TEXT,
    graph_id TEXT,
    prompt_id TEXT,
    client_id TEXT,
    inputs_json TEXT NOT NULL DEFAULT '{}',
    outputs_json TEXT NOT NULL DEFAULT '[]',
    error TEXT,
    actor TEXT NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    completed TEXT
  );
  CREATE INDEX IF NOT EXISTS media_jobs_status ON media_jobs(status);
  CREATE INDEX IF NOT EXISTS media_jobs_created ON media_jobs(created);
  `,

  // Weights & training: local weight inventory, download jobs, training job abstraction
  `
  CREATE TABLE IF NOT EXISTS weight_files (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    filename TEXT NOT NULL,
    format TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT,
    hash_state TEXT NOT NULL DEFAULT 'unhashed',
    source TEXT NOT NULL DEFAULT 'scan',
    arch_json TEXT NOT NULL DEFAULT '{}',
    meta_json TEXT NOT NULL DEFAULT '{}',
    ollama_tag TEXT,
    present INTEGER NOT NULL DEFAULT 1,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS weight_files_format ON weight_files(format);
  CREATE INDEX IF NOT EXISTS weight_files_sha ON weight_files(sha256);
  CREATE INDEX IF NOT EXISTS weight_files_source ON weight_files(source);

  CREATE TABLE IF NOT EXISTS download_jobs (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    dest_path TEXT NOT NULL,
    status TEXT NOT NULL,
    bytes_total INTEGER,
    bytes_done INTEGER NOT NULL DEFAULT 0,
    sha256_expected TEXT,
    sha256_actual TEXT,
    error TEXT,
    weight_id TEXT,
    actor TEXT NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    completed TEXT
  );
  CREATE INDEX IF NOT EXISTS download_jobs_status ON download_jobs(status);

  CREATE TABLE IF NOT EXISTS training_jobs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    method TEXT NOT NULL,
    base_model TEXT NOT NULL,
    dataset_id TEXT,
    spec_json TEXT NOT NULL,
    status TEXT NOT NULL,
    executor TEXT NOT NULL,
    job_dir TEXT,
    pid INTEGER,
    exit_code INTEGER,
    error TEXT,
    output_weight_id TEXT,
    actor TEXT NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    started TEXT,
    completed TEXT
  );
  CREATE INDEX IF NOT EXISTS training_jobs_status ON training_jobs(status);

  CREATE TABLE IF NOT EXISTS training_datasets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    source TEXT NOT NULL,
    example_count INTEGER NOT NULL,
    artifact_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    actor TEXT NOT NULL,
    created TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS training_datasets_created ON training_datasets(created);
  `,

  // Feeds lane: RSS/Atom/YouTube subscriptions and deduplicated read/flag items
  `
  CREATE TABLE IF NOT EXISTS feeds (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL DEFAULT 'rss',
    title TEXT NOT NULL DEFAULT '',
    site_url TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    item_count INTEGER NOT NULL DEFAULT 0,
    last_polled TEXT,
    last_error TEXT,
    error_count INTEGER NOT NULL DEFAULT 0,
    meta_json TEXT NOT NULL DEFAULT '{}',
    actor TEXT NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS feeds_status ON feeds(status);

  CREATE TABLE IF NOT EXISTS feed_items (
    id TEXT PRIMARY KEY,
    feed_id TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    guid TEXT,
    title TEXT NOT NULL DEFAULT '',
    link TEXT,
    author TEXT,
    published TEXT,
    summary TEXT NOT NULL DEFAULT '',
    thumbnail TEXT,
    media_url TEXT,
    media_kind TEXT,
    read INTEGER NOT NULL DEFAULT 0,
    flagged INTEGER NOT NULL DEFAULT 0,
    first_seen TEXT NOT NULL,
    UNIQUE(feed_id, dedupe_key)
  );
  CREATE INDEX IF NOT EXISTS feed_items_feed ON feed_items(feed_id, first_seen);
  CREATE INDEX IF NOT EXISTS feed_items_read ON feed_items(read, first_seen);
  CREATE INDEX IF NOT EXISTS feed_items_published ON feed_items(published);
  `,
  `
  CREATE TABLE IF NOT EXISTS creations (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'other',
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    metadata TEXT,
    source TEXT NOT NULL DEFAULT 'manual',
    project TEXT,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS creations_kind ON creations(kind, updated);
  CREATE INDEX IF NOT EXISTS creations_project ON creations(project);

  CREATE TABLE IF NOT EXISTS snapshots (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL DEFAULT '',
    root TEXT NOT NULL DEFAULT '',
    file_count INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    manifest_sha256 TEXT NOT NULL,
    manifest TEXT NOT NULL,
    export_path TEXT,
    actor TEXT NOT NULL,
    created TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS companion_invites (
    code TEXT PRIMARY KEY,
    created TEXT NOT NULL,
    expires TEXT NOT NULL,
    used TEXT,
    actor TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS companion_sessions (
    id TEXT PRIMARY KEY,
    token_sha256 TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL DEFAULT '',
    created TEXT NOT NULL,
    last_seen TEXT,
    revoked TEXT,
    actor TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS ouroboros_projects (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    verify_command TEXT NOT NULL,
    pass_pattern TEXT,
    fail_pattern TEXT,
    created TEXT NOT NULL,
    actor TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ouroboros_cycles (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    started TEXT NOT NULL,
    finished TEXT NOT NULL,
    verdict TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    mutation_label TEXT,
    files TEXT NOT NULL DEFAULT '[]',
    baseline_json TEXT NOT NULL DEFAULT '{}',
    after_json TEXT NOT NULL DEFAULT '{}',
    rolled_back INTEGER NOT NULL DEFAULT 0,
    actor TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ouroboros_cycles_project ON ouroboros_cycles(project_id, started);
  `,
  // v22: continuous deployment targets + cycles
  `
  CREATE TABLE IF NOT EXISTS deploy_targets (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    verify_command TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    source_ref TEXT NOT NULL DEFAULT '',
    restart_command TEXT,
    pass_pattern TEXT,
    fail_pattern TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created TEXT NOT NULL,
    actor TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS deploy_cycles (
    id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    started TEXT NOT NULL,
    finished TEXT NOT NULL,
    verdict TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    pre_state TEXT NOT NULL DEFAULT '',
    post_state TEXT NOT NULL DEFAULT '',
    metrics_json TEXT NOT NULL DEFAULT '{}',
    rolled_back INTEGER NOT NULL DEFAULT 0,
    restart TEXT NOT NULL DEFAULT 'none',
    actor TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS deploy_cycles_target ON deploy_cycles(target_id, started);
  `,

  // v23: capture studio scenes + recordings
  `
  CREATE TABLE IF NOT EXISTS studio_scenes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    fps INTEGER NOT NULL,
    sources_json TEXT NOT NULL DEFAULT '[]',
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    actor TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS studio_recordings (
    id TEXT PRIMARY KEY,
    scene_id TEXT NOT NULL,
    started TEXT NOT NULL,
    finished TEXT,
    status TEXT NOT NULL DEFAULT 'recording',
    output_file TEXT,
    bytes INTEGER,
    sha256 TEXT,
    duration_ms INTEGER,
    frames_captured INTEGER NOT NULL DEFAULT 0,
    probe_json TEXT NOT NULL DEFAULT '{}',
    error TEXT,
    actor TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS studio_recordings_scene ON studio_recordings(scene_id, started);
  `,

  // v24: media editing jobs
  `
  CREATE TABLE IF NOT EXISTS edit_jobs (
    id TEXT PRIMARY KEY,
    operation TEXT NOT NULL,
    inputs_json TEXT NOT NULL DEFAULT '[]',
    params_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'running',
    created TEXT NOT NULL,
    finished TEXT,
    output_asset_id TEXT,
    output_files_json TEXT NOT NULL DEFAULT '[]',
    probe_json TEXT NOT NULL DEFAULT '{}',
    command_json TEXT NOT NULL DEFAULT '[]',
    error TEXT,
    actor TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS edit_jobs_created ON edit_jobs(created);
  `,

  // v25: hosted services — supervised long-running child processes
  `
  CREATE TABLE IF NOT EXISTS hosted_services (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    command TEXT NOT NULL,
    args_json TEXT NOT NULL DEFAULT '[]',
    cwd TEXT NOT NULL,
    env_json TEXT NOT NULL DEFAULT '{}',
    port INTEGER,
    health_path TEXT,
    restart_policy TEXT NOT NULL DEFAULT 'never',
    max_restarts INTEGER NOT NULL DEFAULT 5,
    state TEXT NOT NULL DEFAULT 'registered',
    pid INTEGER,
    exit_code INTEGER,
    exit_signal TEXT,
    restart_count INTEGER NOT NULL DEFAULT 0,
    last_exit TEXT,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    actor TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS hosted_services_state ON hosted_services(state);
  `,

  // v26: hosted mailboxes — local SMTP/IMAP mail hosting
  `
  CREATE TABLE IF NOT EXISTS hosted_mailboxes (
    id TEXT PRIMARY KEY,
    address TEXT NOT NULL UNIQUE,
    display_name TEXT,
    credential_hash TEXT NOT NULL,
    quota_bytes INTEGER NOT NULL DEFAULT 52428800,
    created TEXT NOT NULL,
    actor TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS hosted_messages (
    id TEXT PRIMARY KEY,
    mailbox_id TEXT NOT NULL,
    folder TEXT NOT NULL DEFAULT 'INBOX',
    uid INTEGER NOT NULL,
    message_id_header TEXT,
    from_addr TEXT NOT NULL,
    to_addrs_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT,
    flags_json TEXT NOT NULL DEFAULT '[]',
    size INTEGER NOT NULL,
    raw TEXT NOT NULL,
    created TEXT NOT NULL,
    FOREIGN KEY (mailbox_id) REFERENCES hosted_mailboxes(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS hosted_messages_mailbox ON hosted_messages(mailbox_id, folder, uid);
  CREATE UNIQUE INDEX IF NOT EXISTS hosted_messages_uid ON hosted_messages(mailbox_id, folder, uid);
  `,

  // v27: timeline editing — multi-track timelines compiling to ffmpeg filter_complex
  `
  CREATE TABLE IF NOT EXISTS timelines (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    width INTEGER NOT NULL DEFAULT 1280,
    height INTEGER NOT NULL DEFAULT 720,
    fps INTEGER NOT NULL DEFAULT 30,
    created TEXT NOT NULL,
    actor TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS timeline_clips (
    id TEXT PRIMARY KEY,
    timeline_id TEXT NOT NULL,
    track TEXT NOT NULL,             -- 'video' | 'audio'
    track_index INTEGER NOT NULL DEFAULT 0,
    asset_ref TEXT NOT NULL,         -- media asset id or absolute file path
    in_ms INTEGER NOT NULL DEFAULT 0,
    out_ms INTEGER,                  -- null means to end of source
    position_ms INTEGER NOT NULL DEFAULT 0,
    transition_ms INTEGER NOT NULL DEFAULT 0,  -- xfade overlap with the NEXT video clip
    volume REAL NOT NULL DEFAULT 1.0,
    created TEXT NOT NULL,
    FOREIGN KEY (timeline_id) REFERENCES timelines(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS timeline_clips_tl ON timeline_clips(timeline_id, track, position_ms);
  `,

  // v28: TLS termination — reverse proxies fronting loopback backends with local-CA certs
  `
  CREATE TABLE IF NOT EXISTS tls_proxies (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    cert_name TEXT NOT NULL,
    listen_port INTEGER NOT NULL,
    backend_host TEXT NOT NULL,
    backend_port INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'listening',
    created TEXT NOT NULL,
    actor TEXT NOT NULL
  );
  `,
  // v29: NLE depth — overlay compositing, titles, speed ramps on timeline clips
  `
  ALTER TABLE timeline_clips ADD COLUMN speed REAL NOT NULL DEFAULT 1.0;
  ALTER TABLE timeline_clips ADD COLUMN overlay_x INTEGER;
  ALTER TABLE timeline_clips ADD COLUMN overlay_y INTEGER;
  ALTER TABLE timeline_clips ADD COLUMN title_text TEXT;
  ALTER TABLE timeline_clips ADD COLUMN title_size INTEGER NOT NULL DEFAULT 48;
  ALTER TABLE timeline_clips ADD COLUMN title_color TEXT NOT NULL DEFAULT 'white';
  `,
  // v30: transition types beyond fade (wipe/slide/dissolve/radial — validated allowlist)
  `
  ALTER TABLE timeline_clips ADD COLUMN transition_type TEXT NOT NULL DEFAULT 'fade';
  `,
  // v31: per-clip color correction (ffmpeg eq passthrough — brightness/contrast/saturation/gamma,
  // null = untouched). Exact per-pixel arithmetic, pixel-proven in the verification chain.
  `
  ALTER TABLE timeline_clips ADD COLUMN color_brightness REAL;
  ALTER TABLE timeline_clips ADD COLUMN color_contrast REAL;
  ALTER TABLE timeline_clips ADD COLUMN color_saturation REAL;
  ALTER TABLE timeline_clips ADD COLUMN color_gamma REAL;
  `,
  // v32: TLS proxy bind host — loopback-first binding is the honest default; a wide bind
  // is an explicit operator choice and the row must record which one truthfully
  `
  ALTER TABLE tls_proxies ADD COLUMN listen_host TEXT NOT NULL DEFAULT '0.0.0.0';
  `,
  // v33: Model Command Center — managed llama.cpp runtimes, remote endpoint registry,
  // and exact agent-to-model-backend bindings. No secrets live here; api_key_ref points
  // at the encrypted vault and endpoint rows never contain bearer tokens.
  `
  CREATE TABLE IF NOT EXISTS model_runtimes (
    id TEXT PRIMARY KEY,
    weight_id TEXT,
    model_path TEXT NOT NULL,
    runtime TEXT NOT NULL DEFAULT 'llama.cpp',
    status TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    pid INTEGER,
    endpoint TEXT,
    alias TEXT NOT NULL,
    config_json TEXT NOT NULL DEFAULT '{}',
    log_path TEXT,
    last_error TEXT,
    actor TEXT NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    started TEXT,
    stopped TEXT
  );
  CREATE INDEX IF NOT EXISTS model_runtimes_status ON model_runtimes(status);
  CREATE INDEX IF NOT EXISTS model_runtimes_weight ON model_runtimes(weight_id);

  CREATE TABLE IF NOT EXISTS model_endpoints (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    driver TEXT NOT NULL,
    url TEXT NOT NULL,
    protocol TEXT NOT NULL DEFAULT 'openai-compat',
    api_key_ref TEXT,
    source TEXT NOT NULL DEFAULT 'manual',
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'unprobed',
    models_json TEXT NOT NULL DEFAULT '[]',
    last_error TEXT,
    last_probed TEXT,
    meta_json TEXT NOT NULL DEFAULT '{}',
    actor TEXT NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS model_endpoints_status ON model_endpoints(status);
  CREATE INDEX IF NOT EXISTS model_endpoints_driver ON model_endpoints(driver);

  CREATE TABLE IF NOT EXISTS model_agent_bindings (
    agent_id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    model TEXT,
    runtime_id TEXT,
    endpoint_id TEXT,
    backend_label TEXT NOT NULL,
    actor TEXT NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS model_agent_bindings_profile ON model_agent_bindings(profile_id);
  `,
  // v34: Internet exposure — public gateway with virtual host routing and ACME certificates
  `
  CREATE TABLE IF NOT EXISTS gateway_vhosts (
    id TEXT PRIMARY KEY,
    domain TEXT NOT NULL UNIQUE,
    backend_host TEXT NOT NULL DEFAULT '127.0.0.1',
    backend_port INTEGER NOT NULL,
    cert_source TEXT NOT NULL DEFAULT 'local-ca',
    cert_name TEXT NOT NULL,
    name TEXT NOT NULL,
    created TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT 'operator'
  );
  `,
];

export class Store {
  constructor(dbPath) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.path = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.#migrate();
    this.cache = new Map();
  }

  #migrate() {
    this.db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    const row = this.db.prepare('SELECT version FROM schema_version').get();
    const version = row ? row.version : 0;
    if (!row) this.db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
    for (let i = version; i < MIGRATIONS.length; i++) {
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATIONS[i]);
        this.db.prepare('UPDATE schema_version SET version = ?').run(i + 1);
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw new Error(`Migration ${i + 1} failed: ${e.message}`);
      }
    }
  }

  schemaVersion() {
    return this.get('SELECT version FROM schema_version')?.version ?? 0;
  }

  #stmt(sql) {
    let s = this.cache.get(sql);
    if (!s) { s = this.db.prepare(sql); this.cache.set(sql, s); }
    return s;
  }

  run(sql, ...params) { return this.#stmt(sql).run(...params.map(norm)); }
  get(sql, ...params) { return this.#stmt(sql).get(...params.map(norm)); }
  all(sql, ...params) { return this.#stmt(sql).all(...params.map(norm)); }

  /** Run fn inside a transaction; nested calls join the outer transaction. */
  tx(fn) {
    if (this.inTx) return fn();
    this.inTx = true;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.inTx = false;
    }
  }

  kvGet(key, fallback = null) {
    const row = this.get('SELECT value FROM kv WHERE key = ?', key);
    return row ? JSON.parse(row.value) : fallback;
  }
  kvSet(key, value) {
    this.run('INSERT INTO kv (key, value, updated) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated',
      key, JSON.stringify(value), new Date().toISOString());
  }

  close() {
    this.cache.clear();
    try { this.db.close(); } catch { /* already closed */ }
  }
}

function norm(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v !== null && typeof v === 'object' && !(v instanceof Uint8Array)) return JSON.stringify(v);
  return v;
}

/** Parse JSON columns on a row in place. */
export function hydrate(row, jsonCols = []) {
  if (!row) return row;
  const out = { ...row };
  for (const c of jsonCols) {
    if (typeof out[c] === 'string') { try { out[c] = JSON.parse(out[c]); } catch { /* keep string */ } }
  }
  return out;
}
