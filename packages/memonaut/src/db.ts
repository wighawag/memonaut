import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

/**
 * Bump when the schema or the extraction rules change. The index is a derived
 * cache over files that are still on disk, and a full rebuild costs well under
 * a minute, so a version mismatch simply throws the DB away rather than
 * carrying migration code forever.
 */
export const SCHEMA_VERSION = 1;

export type DB = DatabaseSync;

/**
 * How long a connection waits for a writer to finish before giving up.
 *
 * Several processes share this index by design: the human's CLI, a pi
 * extension flushing on shutdown, and any number of concurrent agents, each of
 * which syncs before it queries. Without a busy timeout SQLite returns
 * SQLITE_BUSY on the FIRST contended write, which surfaces to an agent as a
 * failed recall. A warm catch-up takes ~120 ms and a cold build ~35 s, so 5 s
 * covers every realistic overlap except a first-ever build, which is exactly
 * the case where failing fast and reporting it is the honest answer.
 */
const BUSY_TIMEOUT_MS = 5_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- One transcript file. Also the unit of incremental indexing: (size, mtime,
-- head_hash, offset) is the watermark, and it is written LAST so a crash can
-- only ever cause re-work, never a silent gap.
CREATE TABLE IF NOT EXISTS file(
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,
  session_uuid TEXT,
  cwd TEXT,
  project TEXT,
  name TEXT,
  parent_path TEXT,
  parent_id INTEGER,
  lineage_id INTEGER,
  lineage_depth INTEGER NOT NULL DEFAULT 0,
  orphaned INTEGER NOT NULL DEFAULT 0,
  private INTEGER NOT NULL DEFAULT 0,
  started TEXT,
  last_activity TEXT,
  entry_count INTEGER NOT NULL DEFAULT 0,
  size INTEGER,
  mtime INTEGER,
  head_hash TEXT,
  offset INTEGER NOT NULL DEFAULT 0,
  indexed_at INTEGER
);
CREATE INDEX IF NOT EXISTS file_lineage ON file(lineage_id);
CREATE INDEX IF NOT EXISTS file_activity ON file(last_activity DESC);
CREATE INDEX IF NOT EXISTS file_uuid ON file(session_uuid);

-- One entry, stored ONCE per lineage even when N forks copied it. Keyed by
-- (lineage_id, entry_key) because entry keys are 8 hex chars and collide across
-- unrelated transcripts.
CREATE TABLE IF NOT EXISTS entry(
  id INTEGER PRIMARY KEY,
  lineage_id INTEGER NOT NULL,
  entry_key TEXT NOT NULL,
  role TEXT,
  tool TEXT,
  ts TEXT,
  first_file INTEGER,
  byte_offset INTEGER,
  byte_len INTEGER,
  UNIQUE(lineage_id, entry_key)
);
CREATE INDEX IF NOT EXISTS entry_ts ON entry(ts);

-- The fan-out edge: which threads carry this entry. A match in shared history
-- resolves to every fork that inherited it.
CREATE TABLE IF NOT EXISTS membership(
  entry_id INTEGER NOT NULL,
  file_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY(entry_id, file_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS membership_file ON membership(file_id);

CREATE TABLE IF NOT EXISTS chunk(
  id INTEGER PRIMARY KEY,
  entry_id INTEGER NOT NULL,
  part INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunk_entry ON chunk(entry_id);

CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
  text,
  content='chunk',
  content_rowid='id',
  tokenize="unicode61 remove_diacritics 2 tokenchars '_-.$'"
);

CREATE TRIGGER IF NOT EXISTS chunk_ai AFTER INSERT ON chunk BEGIN
  INSERT INTO chunk_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS chunk_ad AFTER DELETE ON chunk BEGIN
  INSERT INTO chunk_fts(chunk_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS chunk_au AFTER UPDATE ON chunk BEGIN
  INSERT INTO chunk_fts(chunk_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO chunk_fts(rowid, text) VALUES (new.id, new.text);
END;
`;

export interface OpenOptions {
	readOnly?: boolean;
	/** Throw instead of rebuilding when the schema version differs. */
	noRebuild?: boolean;
	/**
	 * Leave `query_only` off on a read-only connection, so TEMP objects can be
	 * created. The index file itself is still unwritable, because that comes
	 * from opening it read-only, not from the pragma.
	 *
	 * This exists for one caller: the SQL tool shadows the real tables with temp
	 * views so arbitrary queries cannot reach private transcripts.
	 */
	writableTemp?: boolean;
}

export function getMeta(db: DB, key: string): string | undefined {
	const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
		{value?: string} | undefined;
	return row?.value;
}

export function setMeta(db: DB, key: string, value: string): void {
	db.prepare(
		'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
	).run(key, value);
}

/**
 * Open the index, creating it if needed.
 *
 * The DB file is created 0600: it concentrates every secret that ever passed
 * through a transcript, so it must never be world-readable.
 */
export function openDb(dbPath: string, opts: OpenOptions = {}): DB {
	if (opts.readOnly) {
		if (!fs.existsSync(dbPath)) {
			throw new Error(`no index at ${dbPath}. Run \`recall index\` first.`);
		}
		const db = new DatabaseSync(dbPath, {readOnly: true});
		if (!opts.writableTemp) db.exec('PRAGMA query_only = 1');
		// Readers do not block on writers under WAL, but they do contend with
		// checkpointing, so the timeout matters here too.
		db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
		return db;
	}

	fs.mkdirSync(path.dirname(dbPath), {recursive: true});
	const fresh = !fs.existsSync(dbPath);
	const db = new DatabaseSync(dbPath);
	db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
	db.exec('PRAGMA journal_mode = WAL');
	db.exec('PRAGMA synchronous = NORMAL');
	db.exec('PRAGMA foreign_keys = OFF');
	db.exec(SCHEMA);
	if (fresh) {
		try {
			fs.chmodSync(dbPath, 0o600);
		} catch {
			/* best effort */
		}
	}

	const version = getMeta(db, 'schema_version');
	if (version !== undefined && Number(version) !== SCHEMA_VERSION) {
		if (opts.noRebuild) {
			throw new Error(
				`index schema is v${version}, this build expects v${SCHEMA_VERSION}. Run \`recall index --full\`.`,
			);
		}
		dropAll(db);
		db.exec(SCHEMA);
	}
	setMeta(db, 'schema_version', String(SCHEMA_VERSION));
	return db;
}

export function dropAll(db: DB): void {
	db.exec(`
    DROP TRIGGER IF EXISTS chunk_ai;
    DROP TRIGGER IF EXISTS chunk_ad;
    DROP TRIGGER IF EXISTS chunk_au;
    DROP TABLE IF EXISTS chunk_fts;
    DROP TABLE IF EXISTS chunk;
    DROP TABLE IF EXISTS membership;
    DROP TABLE IF EXISTS entry;
    DROP TABLE IF EXISTS file;
    DROP TABLE IF EXISTS meta;
  `);
}

/**
 * Drop all content for a whole lineage.
 *
 * Re-ingestion is a LINEAGE-level operation, never a file-level one: a forked
 * file's membership rows point at entries owned by its parent, so re-reading
 * one file in isolation would leave dangling references. Lineages are tiny
 * (the vast majority are a single file; the largest measured is twelve), so
 * this costs nothing and removes a whole class of bug.
 */
export function clearLineage(db: DB, lineageId: number): void {
	db.prepare(
		'DELETE FROM chunk WHERE entry_id IN (SELECT id FROM entry WHERE lineage_id = ?)',
	).run(lineageId);
	db.prepare('DELETE FROM entry WHERE lineage_id = ?').run(lineageId);
	db.prepare(
		'DELETE FROM membership WHERE file_id IN (SELECT id FROM file WHERE lineage_id = ?)',
	).run(lineageId);
	db.prepare(
		'UPDATE file SET offset = 0, entry_count = 0, size = NULL, mtime = NULL, head_hash = NULL WHERE lineage_id = ?',
	).run(lineageId);
}

/** Remove a file that is no longer on disk, and anything only it owned. */
export function deleteFile(db: DB, fileId: number): void {
	db.prepare(
		'DELETE FROM chunk WHERE entry_id IN (SELECT id FROM entry WHERE first_file = ?)',
	).run(fileId);
	db.prepare('DELETE FROM entry WHERE first_file = ?').run(fileId);
	db.prepare('DELETE FROM membership WHERE file_id = ?').run(fileId);
	db.prepare('DELETE FROM file WHERE id = ?').run(fileId);
}
