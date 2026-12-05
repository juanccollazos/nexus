/** SQLite persistence for core (node:sqlite, synchronous). One file: <data>/nexus.db. */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export type Db = DatabaseSync;

const SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  view TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_defs (
  id TEXT NOT NULL,
  version INTEGER NOT NULL,
  hash TEXT NOT NULL,
  yaml TEXT NOT NULL,
  definition TEXT NOT NULL,
  source TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (id, version)
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  root_run_id TEXT NOT NULL,
  parent_run_id TEXT,
  parent_node_id TEXT,
  workflow_id TEXT NOT NULL,
  workflow_version INTEGER NOT NULL,
  status TEXT NOT NULL,
  incident_id TEXT,
  summary TEXT NOT NULL,
  inputs TEXT NOT NULL,
  output TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_root ON runs(root_run_id);
CREATE INDEX IF NOT EXISTS runs_created ON runs(created_at);
CREATE TABLE IF NOT EXISTS node_states (
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  view TEXT NOT NULL,
  child_run_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, node_id)
);
CREATE TABLE IF NOT EXISTS node_tasks (
  task_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  root_run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  agent_id TEXT,
  iteration INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  input TEXT,
  output TEXT,
  summary TEXT,
  error TEXT,
  llm TEXT,
  started_at TEXT,
  ended_at TEXT,
  seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS node_tasks_root ON node_tasks(root_run_id, seq);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  root_run_id TEXT,
  run_id TEXT,
  to_agent TEXT NOT NULL,
  from_agent TEXT NOT NULL,
  status TEXT NOT NULL,
  target_run_id TEXT,
  target_node_id TEXT,
  source_run_id TEXT,
  source_node_id TEXT,
  envelope TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_root ON messages(root_run_id, seq);
CREATE INDEX IF NOT EXISTS messages_to ON messages(to_agent, status);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  ts TEXT NOT NULL,
  run_id TEXT,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_run ON events(run_id, seq);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  root_run_id TEXT NOT NULL,
  approval TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approvals_root ON approvals(root_run_id);
CREATE TABLE IF NOT EXISTS merge_tokens (
  token_hash TEXT PRIMARY KEY,
  root_run_id TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  granted_to TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS context_packets (
  id TEXT PRIMARY KEY,
  root_run_id TEXT,
  node_id TEXT,
  agent_id TEXT NOT NULL,
  packet TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS context_packets_root ON context_packets(root_run_id);
CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  client_id TEXT,
  signature TEXT NOT NULL,
  view TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS incidents_sig ON incidents(signature);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workflow_drafts (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  workflow_id TEXT,
  base_version INTEGER,
  status TEXT NOT NULL,
  head_revision INTEGER NOT NULL,
  published_version INTEGER,
  author TEXT,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_draft_revisions (
  draft_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  origin TEXT NOT NULL,
  status TEXT NOT NULL,
  prompt TEXT,
  yaml TEXT,
  hash TEXT,
  design TEXT,
  validation TEXT,
  run_id TEXT,
  error TEXT,
  author TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (draft_id, revision)
);
CREATE INDEX IF NOT EXISTS workflow_draft_revisions_run ON workflow_draft_revisions(run_id);
`;

/**
 * Additive migrations for databases created by an older schema (CREATE TABLE IF NOT EXISTS does not add
 * columns). v1 → v2: workflow_defs.provenance (workflow builder, ADR-0008).
 */
function migrate(db: DatabaseSync) {
  const cols = db.prepare('PRAGMA table_info(workflow_defs)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'provenance')) db.exec('ALTER TABLE workflow_defs ADD COLUMN provenance TEXT');
}

export function openDb(file: string): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
  return db;
}

/** Runs fn inside a transaction (synchronous). */
export function tx<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Monotonic sequence for ordering rows created within the same millisecond. */
let seqCounter = 0;
export const nextSeq = () => Date.now() * 1000 + (seqCounter = (seqCounter + 1) % 1000);
