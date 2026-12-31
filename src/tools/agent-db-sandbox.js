// Agent Shared SQLite Database Sandbox (OpenBot agent-database-host parity).
// Enforces:
//   - MAX_OPEN_DBS = 8 concurrent open DB handles
//   - MAX_DB_BYTES = 256 MiB file size cap
//   - node:sqlite setAuthorizer callback blocking ATTACH, DETACH, load_extension,
//     readfile, writefile, TEMP triggers/tables/views/indexes, and unauthorized PRAGMAs,
//     while permitting FTS5/RTREE virtual tables and creator-owned DDL.
import { DatabaseSync, constants as SQLITE } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_OPEN_DBS = 8;
export const MAX_DB_BYTES = 256 * 1024 * 1024;

const BLOCKED_FUNCTIONS = new Set([
  'load_extension',
  'readfile',
  'writefile',
  'edit',
  'fts3_tokenizer',
]);

const ALLOWED_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'database_list',
  'collation_list',
  'page_count',
  'page_size',
]);

const ALLOWED_VTABLES = new Set(['fts5', 'rtree', 'rtree_i32']);

function sanitizeDbName(name) {
  const s = String(name || '').trim();
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(s)) {
    throw new Error(`Invalid agent database name "${name}": use [a-zA-Z][a-zA-Z0-9_-]{0,63}`);
  }
  return s;
}

function sanitizeTableName(name) {
  const s = String(name || '').trim();
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(s)) {
    throw new Error(`Invalid table name "${name}"`);
  }
  return s;
}

export class AgentDbSandbox {
  constructor({ cfg = null, home = null, ledger = null } = {}) {
    const baseHome = home || cfg?.home || path.join(process.cwd(), 'data');
    this.rootDir = path.join(baseHome, 'agent_dbs');
    fs.mkdirSync(this.rootDir, { recursive: true });
    this.ownersFile = path.join(this.rootDir, '.owners.json');
    this.ledger = ledger;
    this.openDbs = new Map(); // dbName -> { db, filePath, openedAt }
    this.activeActor = 'system';
    this.owners = this.#loadOwners();
  }

  #loadOwners() {
    if (!fs.existsSync(this.ownersFile)) return {};
    try { return JSON.parse(fs.readFileSync(this.ownersFile, 'utf8')); } catch { return {}; }
  }

  #saveOwners() {
    fs.writeFileSync(this.ownersFile, JSON.stringify(this.owners, null, 2));
  }

  #getOwner(dbName, tableName) {
    return this.owners?.[dbName]?.[String(tableName).toLowerCase()] || null;
  }

  #setOwner(dbName, tableName, actor) {
    const key = String(tableName).toLowerCase();
    // Ignore FTS5/RTREE internal shadow tables if base table is owned
    this.owners[dbName] ??= {};
    if (!this.owners[dbName][key]) {
      this.owners[dbName][key] = actor;
      this.#saveOwners();
    }
  }

  #clearOwner(dbName, tableName) {
    const key = String(tableName).toLowerCase();
    if (this.owners[dbName]) {
      delete this.owners[dbName][key];
      this.#saveOwners();
    }
  }

  #installAuthorizer(db, dbName) {
    // fail-closed with a clear error: setAuthorizer landed in Node v24.10.0 and was never
    // backported to the v22 line — without it this sandbox would run UNENFORCED, which is
    // never acceptable for a security boundary. Refuse loudly instead of degrading silently.
    if (typeof db.setAuthorizer !== 'function') {
      throw new Error(`agent-db-sandbox requires node:sqlite setAuthorizer — added in Node v24.10.0; this runtime is ${process.version}. The sandbox refuses to run unenforced — upgrade Node.`);
    }
    db.enableLoadExtension(false);
    db.setAuthorizer((action, arg1, arg2, dbCtx) => {
      // Block ATTACH / DETACH
      if (action === SQLITE.SQLITE_ATTACH || action === SQLITE.SQLITE_DETACH) {
        return SQLITE.SQLITE_DENY;
      }
      // Block TEMP triggers, TEMP tables, TEMP views, TEMP indexes, and triggers in temp schema
      if (
        action === SQLITE.SQLITE_CREATE_TEMP_TRIGGER ||
        action === SQLITE.SQLITE_DROP_TEMP_TRIGGER ||
        action === SQLITE.SQLITE_CREATE_TEMP_TABLE ||
        action === SQLITE.SQLITE_DROP_TEMP_TABLE ||
        action === SQLITE.SQLITE_CREATE_TEMP_INDEX ||
        action === SQLITE.SQLITE_DROP_TEMP_INDEX ||
        action === SQLITE.SQLITE_CREATE_TEMP_VIEW ||
        action === SQLITE.SQLITE_DROP_TEMP_VIEW
      ) {
        return SQLITE.SQLITE_DENY;
      }
      if ((action === SQLITE.SQLITE_CREATE_TRIGGER || action === SQLITE.SQLITE_DROP_TRIGGER) && String(dbCtx).toLowerCase() === 'temp') {
        return SQLITE.SQLITE_DENY;
      }
      // Block dangerous SQL functions (load_extension, readfile, writefile, edit, fts3_tokenizer)
      if (action === SQLITE.SQLITE_FUNCTION) {
        const fn = String(arg2 || '').toLowerCase();
        if (BLOCKED_FUNCTIONS.has(fn)) return SQLITE.SQLITE_DENY;
      }
      // Block unauthorized PRAGMAs
      if (action === SQLITE.SQLITE_PRAGMA) {
        const pragma = String(arg1 || '').toLowerCase();
        if (!ALLOWED_PRAGMAS.has(pragma)) return SQLITE.SQLITE_DENY;
      }
      // Virtual tables: allow only FTS5 and RTREE
      if (action === SQLITE.SQLITE_CREATE_VTABLE || action === SQLITE.SQLITE_DROP_VTABLE) {
        const mod = String(arg2 || '').toLowerCase();
        if (action === SQLITE.SQLITE_CREATE_VTABLE && !ALLOWED_VTABLES.has(mod)) {
          return SQLITE.SQLITE_DENY;
        }
        if (action === SQLITE.SQLITE_DROP_VTABLE) {
          const owner = this.#getOwner(dbName, arg1);
          if (owner && this.activeActor !== 'system' && this.activeActor !== 'admin' && owner !== this.activeActor) {
            return SQLITE.SQLITE_DENY;
          }
        }
      }
      // Creator-owned DDL enforcement on DROP_TABLE / ALTER_TABLE
      if (action === SQLITE.SQLITE_DROP_TABLE || action === SQLITE.SQLITE_ALTER_TABLE) {
        const tbl = String(arg1 || '');
        const owner = this.#getOwner(dbName, tbl);
        if (owner && this.activeActor !== 'system' && this.activeActor !== 'admin' && owner !== this.activeActor) {
          return SQLITE.SQLITE_DENY;
        }
      }
      return SQLITE.SQLITE_OK;
    });
  }

  #getDb(name) {
    const dbName = sanitizeDbName(name);
    if (this.openDbs.has(dbName)) {
      const entry = this.openDbs.get(dbName);
      entry.lastUsed = Date.now();
      return { dbName, ...entry };
    }
    if (this.openDbs.size >= MAX_OPEN_DBS) {
      throw new Error(`MAX_OPEN_DBS (${MAX_OPEN_DBS}) cap reached; close an existing agent database first`);
    }
    const filePath = path.join(this.rootDir, `${dbName}.sqlite`);
    if (fs.existsSync(filePath) && fs.statSync(filePath).size > MAX_DB_BYTES) {
      throw new Error(`Agent database "${dbName}" exceeds MAX_DB_BYTES (${MAX_DB_BYTES})`);
    }
    const db = new DatabaseSync(filePath);
    // Configure safe defaults before enabling the strict authorizer
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    this.#installAuthorizer(db, dbName);
    const entry = { db, filePath, openedAt: Date.now(), lastUsed: Date.now() };
    this.openDbs.set(dbName, entry);
    return { dbName, ...entry };
  }

  #checkSizeLimit(filePath) {
    if (fs.existsSync(filePath) && fs.statSync(filePath).size >= MAX_DB_BYTES) {
      throw new Error(`Agent database reached MAX_DB_BYTES (${MAX_DB_BYTES})`);
    }
  }

  listDbs() {
    const files = fs.readdirSync(this.rootDir).filter((f) => f.endsWith('.sqlite'));
    return files.map((f) => {
      const name = f.replace(/\.sqlite$/, '');
      const st = fs.statSync(path.join(this.rootDir, f));
      return { name, bytes: st.size, open: this.openDbs.has(name) };
    });
  }

  listTables(dbName) {
    const { db, dbName: safeName } = this.#getDb(dbName);
    const rows = db.prepare(
      "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all();
    return rows.map((r) => ({
      name: r.name,
      type: r.type,
      owner: this.#getOwner(safeName, r.name),
      sql: r.sql,
    }));
  }

  queryData(dbName, sql, params = [], { agentId = 'system', limit = 500 } = {}) {
    const { db } = this.#getDb(dbName);
    const trimmed = String(sql || '').trim();
    if (!/^(SELECT|WITH|EXPLAIN|PRAGMA)\b/i.test(trimmed)) {
      throw new Error('queryData only permits read-only SELECT/WITH/PRAGMA queries');
    }
    const prevActor = this.activeActor;
    this.activeActor = agentId || 'system';
    try {
      const stmt = db.prepare(trimmed);
      const rows = Array.isArray(params) ? stmt.all(...params) : stmt.all(params);
      return rows.slice(0, Math.min(2000, Math.max(1, limit | 0)));
    } finally {
      this.activeActor = prevActor;
    }
  }

  executeData(dbName, sql, params = [], { agentId = 'system' } = {}) {
    const { db, dbName: safeName, filePath } = this.#getDb(dbName);
    this.#checkSizeLimit(filePath);
    const trimmed = String(sql || '').trim();
    const actor = agentId || 'system';
    const prevActor = this.activeActor;
    this.activeActor = actor;
    try {
      const before = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all().map((r) => r.name),
      );
      let result;
      if (params && ((Array.isArray(params) && params.length > 0) || (!Array.isArray(params) && Object.keys(params).length > 0))) {
        const stmt = db.prepare(trimmed);
        result = Array.isArray(params) ? stmt.run(...params) : stmt.run(params);
      } else {
        db.exec(trimmed);
        result = { changes: 0, lastInsertRowid: 0 };
      }
      const after = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all().map((r) => r.name);
      const afterSet = new Set(after);
      for (const tbl of after) {
        if (!before.has(tbl) && !tbl.startsWith('sqlite_')) {
          this.#setOwner(safeName, tbl, actor);
        }
      }
      for (const tbl of before) {
        if (!afterSet.has(tbl)) {
          this.#clearOwner(safeName, tbl);
        }
      }
      this.ledger?.append('agent_db.execute', { db: safeName, agentId: actor, changes: result.changes ?? 0 }, actor);
      return {
        ok: true,
        db: safeName,
        changes: result.changes ?? 0,
        lastInsertRowid: result.lastInsertRowid ?? 0,
      };
    } finally {
      this.activeActor = prevActor;
    }
  }

  deleteTable(dbName, tableName, { agentId = 'system' } = {}) {
    const safeTable = sanitizeTableName(tableName);
    const { db, dbName: safeName } = this.#getDb(dbName);
    const owner = this.#getOwner(safeName, safeTable);
    const actor = agentId || 'system';
    if (owner && actor !== 'system' && actor !== 'admin' && owner !== actor) {
      throw new Error(`Permission denied: table "${safeTable}" is owned by "${owner}", not "${actor}"`);
    }
    const prevActor = this.activeActor;
    this.activeActor = actor;
    try {
      db.exec(`DROP TABLE IF EXISTS "${safeTable}"`);
      this.#clearOwner(safeName, safeTable);
      this.ledger?.append('agent_db.delete_table', { db: safeName, table: safeTable, agentId: actor }, actor);
      return { ok: true, db: safeName, deleted: safeTable };
    } finally {
      this.activeActor = prevActor;
    }
  }

  closeDb(dbName) {
    const safeName = sanitizeDbName(dbName);
    const entry = this.openDbs.get(safeName);
    if (!entry) return false;
    try { entry.db.close(); } catch { /* already closed */ }
    this.openDbs.delete(safeName);
    return true;
  }

  closeAll() {
    for (const [name, entry] of this.openDbs.entries()) {
      try { entry.db.close(); } catch { /* already closed */ }
      this.openDbs.delete(name);
    }
  }
}

export function registerAgentDbTools(registry, agentDb) {
  registry.register({
    name: 'list_tables',
    category: 'data',
    description: 'List tables and views in a shared agent SQLite database.',
    params: {
      type: 'object',
      required: ['db'],
      properties: { db: { type: 'string', maxLength: 64 } },
    },
    run: ({ db }) => agentDb.listTables(db),
  });

  registry.register({
    name: 'query_data',
    category: 'data',
    description: 'Execute a read-only SQL query against a sandboxed agent SQLite database.',
    params: {
      type: 'object',
      required: ['db', 'sql'],
      properties: {
        db: { type: 'string', maxLength: 64 },
        sql: { type: 'string', maxLength: 20000 },
        params: { type: 'array', maxItems: 64 },
      },
    },
    run: ({ db, sql, params = [] }, ctx) => agentDb.queryData(db, sql, params, { agentId: ctx.agentId || 'system' }),
  });

  registry.register({
    name: 'execute_data',
    category: 'data',
    description: 'Execute DDL/DML SQL against a sandboxed agent SQLite database (creator-owned DDL, FTS5/RTREE allowed, ATTACH/load_extension/TEMP triggers blocked).',
    params: {
      type: 'object',
      required: ['db', 'sql'],
      properties: {
        db: { type: 'string', maxLength: 64 },
        sql: { type: 'string', maxLength: 40000 },
        params: { type: 'array', maxItems: 64 },
      },
    },
    run: ({ db, sql, params = [] }, ctx) => agentDb.executeData(db, sql, params, { agentId: ctx.agentId || 'system' }),
  });

  registry.register({
    name: 'delete_table',
    category: 'data',
    description: 'Drop a creator-owned table from an agent SQLite database.',
    params: {
      type: 'object',
      required: ['db', 'table'],
      properties: {
        db: { type: 'string', maxLength: 64 },
        table: { type: 'string', maxLength: 64 },
      },
    },
    run: ({ db, table }, ctx) => agentDb.deleteTable(db, table, { agentId: ctx.agentId || 'system' }),
  });
}
