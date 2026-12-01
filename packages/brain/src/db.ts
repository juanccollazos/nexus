/**
 * SQLite storage layout for the Company Brain (bitemporal property graph).
 *
 * - kg_nodes            identity + pointer to the current version (UNIQUE(type, key))
 * - kg_node_versions    append-only versions (valid_from / valid_to, status, changeset, provenance)
 * - kg_edges            edges are never deleted: retracting closes them (valid_to)
 * - kg_changesets       every proposed change set (applied AND rejected) with issues/stats/touched ids
 * - kg_fts              FTS5 index over label + flattened properties of the current version of active nodes
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kg_nodes (
  id              TEXT PRIMARY KEY,
  type            TEXT NOT NULL,
  key             TEXT NOT NULL,
  current_version INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('active','superseded','retracted')),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (type, key)
);
CREATE INDEX IF NOT EXISTS kg_nodes_key ON kg_nodes(key);
CREATE INDEX IF NOT EXISTS kg_nodes_type_status ON kg_nodes(type, status);

CREATE TABLE IF NOT EXISTS kg_node_versions (
  node_id      TEXT NOT NULL REFERENCES kg_nodes(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  label        TEXT NOT NULL,
  properties   TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('active','superseded','retracted')),
  valid_from   TEXT NOT NULL,
  valid_to     TEXT,
  changeset_id TEXT,
  provenance   TEXT NOT NULL,
  PRIMARY KEY (node_id, version)
);
CREATE INDEX IF NOT EXISTS kg_node_versions_cs ON kg_node_versions(changeset_id);

CREATE TABLE IF NOT EXISTS kg_edges (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  from_id      TEXT NOT NULL REFERENCES kg_nodes(id) ON DELETE CASCADE,
  to_id        TEXT NOT NULL REFERENCES kg_nodes(id) ON DELETE CASCADE,
  properties   TEXT NOT NULL,
  valid_from   TEXT NOT NULL,
  valid_to     TEXT,
  changeset_id TEXT,
  provenance   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS kg_edges_from ON kg_edges(from_id, valid_to);
CREATE INDEX IF NOT EXISTS kg_edges_to ON kg_edges(to_id, valid_to);
CREATE INDEX IF NOT EXISTS kg_edges_triple ON kg_edges(type, from_id, to_id, valid_to);

CREATE TABLE IF NOT EXISTS kg_changesets (
  id         TEXT PRIMARY KEY,
  seq        INTEGER NOT NULL UNIQUE,
  author     TEXT NOT NULL,
  run_id     TEXT,
  summary    TEXT NOT NULL,
  ops        TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('applied','rejected')),
  issues     TEXT NOT NULL,
  stats      TEXT NOT NULL,
  touched    TEXT NOT NULL,
  provenance TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS kg_changesets_run ON kg_changesets(run_id);
CREATE INDEX IF NOT EXISTS kg_changesets_status ON kg_changesets(status, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS kg_fts USING fts5(
  node_id UNINDEXED,
  type UNINDEXED,
  key,
  label,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);
`;

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA_SQL);
  return db;
}
