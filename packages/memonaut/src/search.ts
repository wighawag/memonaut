import type {DB} from './db.js';
import {matcher} from './glob.js';
import type {ChunkKind, SearchHit, ThreadRef} from './model.js';
import {KIND_WEIGHT} from './model.js';

export interface FileRecord {
	id: number;
	path: string;
	source: string;
	session_uuid: string | null;
	cwd: string | null;
	project: string | null;
	name: string | null;
	parent_id: number | null;
	lineage_id: number | null;
	lineage_depth: number;
	orphaned: number;
	private: number;
	started: string | null;
	last_activity: string | null;
	entry_count: number;
}

export interface SearchQuery {
	/** FTS5 MATCH expression (see `docs/QUERIES.md`). */
	text: string;
	cwd?: string[];
	project?: string[];
	role?: string[];
	tool?: string[];
	kind?: ChunkKind[];
	since?: string;
	until?: string;
	includePrivate?: boolean;
	limit?: number;
	/** Threads listed per group; the total is always reported. */
	threadLimit?: number;
	/** Disable the recency nudge and rank purely on bm25 x kind weight. */
	noRecency?: boolean;
	/** Pass the query to FTS5 verbatim, never fall back to quoting. */
	raw?: boolean;
	/**
	 * How hits are ordered BEFORE `limit` is applied. Default `relevance`.
	 *
	 * `recent` orders by the matched entry's own `ts`, newest first (null `ts`
	 * last), and represents each lineage by its NEWEST matching entry rather than
	 * its best-scoring one. `score` is still filled in (the same bm25 x kind x
	 * recency formula, for that newest chunk) but is informative only: it plays
	 * no part in the order. `noRecency` affects that score and nothing else.
	 */
	order?: SearchOrder;
}

export type SearchOrder = 'relevance' | 'recent';

export const SEARCH_ORDERS: readonly SearchOrder[] = ['relevance', 'recent'];

export interface SearchOutcome {
	hits: SearchHit[];
	/** The MATCH expression actually used, after any quoting fallback. */
	usedQuery: string;
	/**
	 * Total groups found before `limit` was applied. Under `relevance` it counts
	 * the groups in the over-fetched window, so it is a lower bound; under
	 * `recent` every match is grouped, so it is exact (as on the regex path).
	 */
	scanned: number;
	quotedFallback: boolean;
}

export function loadFiles(db: DB): Map<number, FileRecord> {
	const rows = db
		.prepare(
			`SELECT id, path, source, session_uuid, cwd, project, name, parent_id, lineage_id,
              lineage_depth, orphaned, private, started, last_activity, entry_count
       FROM file`,
		)
		.all() as unknown as FileRecord[];
	const out = new Map<number, FileRecord>();
	for (const row of rows) out.set(Number(row.id), row);
	return out;
}

/** Quote every token, turning a hostile string into a valid FTS5 AND query. */
export function quoteQuery(text: string): string {
	const tokens = text.match(/[^\s]+/g) ?? [];
	const quoted = tokens.map((t) => '"' + t.replace(/"/g, '""') + '"');
	return quoted.join(' ');
}

/**
 * Which transcripts a query is allowed to see.
 *
 * Visibility is decided per THREAD, because a lineage can in principle span
 * working directories; the lineage set is only a prefilter. Both the FTS and
 * the regex path go through here, so `private` and the cwd/project filters
 * cannot drift apart between them.
 */
export function visibleSets(
	files: Map<number, FileRecord>,
	query: Pick<SearchQuery, 'cwd' | 'project' | 'includePrivate'>,
): {files: Set<number>; lineages: Set<number>; totalLineages: Set<number>} {
	const cwdMatch = query.cwd && query.cwd.length ? matcher(query.cwd) : null;
	const projectMatch =
		query.project && query.project.length ? new Set(query.project) : null;
	const visibleFiles = new Set<number>();
	const visibleLineages = new Set<number>();
	const totalLineages = new Set<number>();
	for (const file of files.values()) {
		if (file.lineage_id !== null) totalLineages.add(Number(file.lineage_id));
		if (!query.includePrivate && file.private) continue;
		if (cwdMatch && !cwdMatch(file.cwd)) continue;
		if (projectMatch && !(file.project && projectMatch.has(file.project)))
			continue;
		visibleFiles.add(Number(file.id));
		if (file.lineage_id !== null) visibleLineages.add(Number(file.lineage_id));
	}
	return {
		files: visibleFiles,
		lineages: visibleLineages,
		totalLineages,
	};
}

function inList(
	column: string,
	values: string[] | undefined,
): {sql: string; args: string[]} {
	if (!values || values.length === 0) return {sql: '', args: []};
	const placeholders = values.map(() => '?').join(', ');
	return {sql: ` AND ${column} IN (${placeholders})`, args: values};
}

function recencyBoost(ts: string | null, now: number): number {
	if (!ts) return 1;
	const t = Date.parse(ts);
	if (Number.isNaN(t)) return 1;
	const ageDays = Math.max(0, (now - t) / 86_400_000);
	// A gentle nudge, not a sort: 1.25x for today, ~1.0x after a year.
	return 1 + 0.25 * Math.exp(-ageDays / 120);
}

interface RawHit {
	entry_id: number;
	entry_key: string;
	lineage_id: number;
	role: string;
	tool: string | null;
	ts: string | null;
	kind: ChunkKind;
	bm: number;
	snip: string;
}

export function search(
	db: DB,
	query: SearchQuery,
	now = Date.now(),
): SearchOutcome {
	const limit = query.limit ?? 20;
	const threadLimit = query.threadLimit ?? 3;
	const files = loadFiles(db);

	const {
		files: visibleFiles,
		lineages: visibleLineages,
		totalLineages,
	} = visibleSets(files, query);

	const clauses: string[] = [];
	const args: unknown[] = [];
	for (const part of [
		inList('e.role', query.role),
		inList('e.tool', query.tool),
		inList('c.kind', query.kind),
	]) {
		if (part.sql) {
			clauses.push(part.sql);
			args.push(...part.args);
		}
	}
	if (query.since) {
		clauses.push(' AND e.ts >= ?');
		args.push(query.since);
	}
	if (query.until) {
		clauses.push(' AND e.ts <= ?');
		args.push(query.until);
	}
	// Only push the lineage set into SQL when it actually narrows things down;
	// a 3,000-element IN list to exclude nothing is a waste.
	if (
		visibleLineages.size > 0 &&
		visibleLineages.size < totalLineages.size * 0.5
	) {
		const ids = [...visibleLineages];
		clauses.push(` AND e.lineage_id IN (${ids.map(() => '?').join(', ')})`);
		args.push(...ids);
	}

	const ordering = query.order ?? 'relevance';
	if (!SEARCH_ORDERS.includes(ordering))
		throw new Error(
			`unknown search order "${String(ordering)}": expected ${SEARCH_ORDERS.join(' or ')}`,
		);

	// Runs a MATCH statement, retrying once as quoted literal tokens when FTS5
	// cannot parse the query. Both orderings go through here so they agree on
	// `usedQuery` and `quotedFallback`.
	let usedQuery = query.text;
	let quotedFallback = false;
	const runMatch = <T>(sql: string, tail: unknown[]): T[] => {
		const run = (): T[] =>
			db
				.prepare(sql)
				.all(usedQuery, ...(args as never[]), ...(tail as never[])) as T[];
		try {
			return run();
		} catch (err) {
			if (query.raw)
				throw new Error(`invalid FTS5 query: ${(err as Error).message}`);
			usedQuery = quoteQuery(query.text);
			quotedFallback = true;
			if (!usedQuery) throw new Error('empty query');
			return run();
		}
	};

	const memberStmt = db.prepare(
		'SELECT file_id, seq FROM membership WHERE entry_id = ?',
	);

	if (ordering === 'recent')
		return searchRecent(db, query, now, {
			clauses,
			runMatch,
			memberStmt,
			files,
			visibleFiles,
			visibleLineages,
			limit,
			threadLimit,
			usedQuery: () => usedQuery,
			quotedFallback: () => quotedFallback,
		});

	// Over-fetch: grouping by lineage and re-weighting by kind both collapse rows.
	const fetch = Math.min(2000, Math.max(200, limit * 20));

	const sql = `
    SELECT e.id AS entry_id, e.entry_key, e.lineage_id, e.role, e.tool, e.ts,
           c.kind AS kind,
           bm25(chunk_fts) AS bm,
           snippet(chunk_fts, 0, '\u0001', '\u0002', '…', 14) AS snip
    FROM chunk_fts
    JOIN chunk c ON c.id = chunk_fts.rowid
    JOIN entry e ON e.id = c.entry_id
    WHERE chunk_fts MATCH ?${clauses.join('')}
    ORDER BY bm
    LIMIT ?
  `;

	const rows = runMatch<RawHit>(sql, [fetch]);

	const groups = new Map<number, SearchHit>();
	// Lineages in first-seen order; not to be confused with `query.order`.
	const groupOrder: number[] = [];
	for (const row of rows) {
		const kind = row.kind;
		const score = scoreOf(row, query, now);

		const lineageId = Number(row.lineage_id);
		const existing = groups.get(lineageId);
		if (existing) {
			existing.otherHits++;
			if (score > existing.score) {
				// A better hit in the same lineage takes over the group, keeping the
				// count of everything it displaced.
				const otherHits = existing.otherHits;
				const replaced = buildHit(
					row,
					kind,
					score,
					memberStmt,
					files,
					visibleFiles,
					threadLimit,
				);
				if (replaced) {
					replaced.otherHits = otherHits;
					groups.set(lineageId, replaced);
				}
			}
			continue;
		}
		const hit = buildHit(
			row,
			kind,
			score,
			memberStmt,
			files,
			visibleFiles,
			threadLimit,
		);
		if (!hit) continue;
		groups.set(lineageId, hit);
		groupOrder.push(lineageId);
	}

	const hits = groupOrder
		.map((id) => groups.get(id))
		.filter((h): h is SearchHit => Boolean(h))
		.sort((a, b) => b.score - a.score);

	return {
		hits: hits.slice(0, limit),
		usedQuery,
		scanned: hits.length,
		quotedFallback,
	};
}

function scoreOf(
	row: Pick<RawHit, 'kind' | 'bm' | 'ts'>,
	query: SearchQuery,
	now: number,
): number {
	const weight = KIND_WEIGHT[row.kind] ?? 1;
	return (
		-Number(row.bm) * weight * (query.noRecency ? 1 : recencyBoost(row.ts, now))
	);
}

interface RecentContext {
	clauses: string[];
	runMatch: <T>(sql: string, tail: unknown[]) => T[];
	memberStmt: ReturnType<DB['prepare']>;
	files: Map<number, FileRecord>;
	visibleFiles: Set<number>;
	visibleLineages: Set<number>;
	limit: number;
	threadLimit: number;
	usedQuery: () => string;
	quotedFallback: () => boolean;
}

/**
 * `order: 'recent'`: newest matching entry per lineage, newest lineage first.
 *
 * Two steps, because FTS5 refuses `bm25()` and `snippet()` inside an aggregate
 * and the relevance path's `LIMIT fetch` cannot be reused: ordered by time, one
 * busy lineage (an agent session repeating a term) can own the first 2,000
 * rows and crowd the page down to a single conversation. So step one walks
 * EVERY match as bare ids ordered by `e.ts`, which costs what the relevance
 * query costs anyway (bm25 ordering also has to visit every match), and step
 * two computes snippet and score for just the `limit` chosen chunks.
 */
function searchRecent(
	db: DB,
	query: SearchQuery,
	now: number,
	ctx: RecentContext,
): SearchOutcome {
	const ids = ctx.runMatch<{
		chunk_id: number;
		entry_id: number;
		lineage_id: number;
	}>(
		`
    SELECT c.id AS chunk_id, e.id AS entry_id, e.lineage_id
    FROM chunk_fts
    JOIN chunk c ON c.id = chunk_fts.rowid
    JOIN entry e ON e.id = c.entry_id
    WHERE chunk_fts MATCH ?${ctx.clauses.join('')}
    ORDER BY e.ts IS NULL, e.ts DESC, e.id DESC, c.id
  `,
		[],
	);

	interface Group {
		chunkId: number;
		threads: ThreadRef[];
		otherHits: number;
	}
	const groups = new Map<number, Group>();
	// Lineages newest first; not to be confused with `query.order`.
	const groupOrder: number[] = [];
	for (const row of ids) {
		const lineageId = Number(row.lineage_id);
		// Cheap prefilter: a lineage with no visible thread can never be a hit,
		// and checking membership for each of its matches would be pure waste.
		if (!ctx.visibleLineages.has(lineageId)) continue;
		const existing = groups.get(lineageId);
		if (existing) {
			// Rows arrive newest first, so the first visible one stays the
			// representative and everything after it only counts.
			existing.otherHits++;
			continue;
		}
		const threads = collectThreads(
			Number(row.entry_id),
			ctx.memberStmt,
			ctx.files,
			ctx.visibleFiles,
		);
		if (threads.length === 0) continue;
		groups.set(lineageId, {
			chunkId: Number(row.chunk_id),
			threads,
			otherHits: 0,
		});
		groupOrder.push(lineageId);
	}

	const detailStmt = db.prepare(`
    SELECT e.id AS entry_id, e.entry_key, e.lineage_id, e.role, e.tool, e.ts,
           c.kind AS kind,
           bm25(chunk_fts) AS bm,
           snippet(chunk_fts, 0, '\u0001', '\u0002', '…', 14) AS snip
    FROM chunk_fts
    JOIN chunk c ON c.id = chunk_fts.rowid
    JOIN entry e ON e.id = c.entry_id
    WHERE chunk_fts MATCH ? AND chunk_fts.rowid = ?
  `);
	const usedQuery = ctx.usedQuery();
	const hits: SearchHit[] = [];
	// Walks past a lineage whose chunk cannot be re-read rather than slicing
	// first, so the page still fills to `limit` when more lineages exist.
	for (const lineageId of groupOrder) {
		if (hits.length >= ctx.limit) break;
		const group = groups.get(lineageId)!;
		// BigInt, never a JS number: node:sqlite binds a number as a REAL, and FTS5
		// (SQLite 3.51.2, Node 24) then drops `rowid = ?` WITHOUT applying it, so
		// the statement returns every match and `.get()` hands back the wrong
		// chunk. Measured: number -> all rows, BigInt -> the one row.
		const row = detailStmt.get(usedQuery, BigInt(group.chunkId)) as unknown as
			RawHit | undefined;
		if (!row) continue;
		const hit = makeHit(
			row,
			row.kind,
			scoreOf(row, query, now),
			group.threads,
			ctx.threadLimit,
		);
		hit.otherHits = group.otherHits;
		hits.push(hit);
	}

	return {
		hits,
		usedQuery,
		scanned: groupOrder.length,
		quotedFallback: ctx.quotedFallback(),
	};
}

/**
 * Fan one entry back out to every visible thread that carries it.
 *
 * Shared by the FTS and the regex path, because they must produce identical
 * thread lists: an entry is stored once and `membership` is what turns it back
 * into "the twelve threads that inherited this".
 */
export function collectThreads(
	entryId: number,
	memberStmt: ReturnType<DB['prepare']>,
	files: Map<number, FileRecord>,
	visibleFiles: Set<number>,
): ThreadRef[] {
	const members = memberStmt.all(entryId) as unknown as Array<{
		file_id: number;
		seq: number;
	}>;
	const threads: ThreadRef[] = [];
	for (const m of members) {
		const fileId = Number(m.file_id);
		if (!visibleFiles.has(fileId)) continue;
		const file = files.get(fileId);
		if (!file) continue;
		threads.push({
			fileId,
			path: file.path,
			name: file.name,
			cwd: file.cwd,
			project: file.project,
			lastActivity: file.last_activity,
			entryCount: Number(file.entry_count),
			seq: Number(m.seq),
			after: Math.max(0, Number(file.entry_count) - Number(m.seq) - 1),
			isRoot: Number(file.lineage_id) === fileId,
		});
	}
	// Every visible thread that inherited this entry is a result. Most recently
	// active first: when a fork family matches on shared history, the thread you
	// touched last is the one you almost always mean.
	threads.sort((a, b) =>
		(b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''),
	);
	return threads;
}

function buildHit(
	row: RawHit,
	kind: ChunkKind,
	score: number,
	memberStmt: ReturnType<DB['prepare']>,
	files: Map<number, FileRecord>,
	visibleFiles: Set<number>,
	threadLimit: number,
): SearchHit | null {
	const threads = collectThreads(
		Number(row.entry_id),
		memberStmt,
		files,
		visibleFiles,
	);
	if (threads.length === 0) return null;
	return makeHit(row, kind, score, threads, threadLimit);
}

function makeHit(
	row: RawHit,
	kind: ChunkKind,
	score: number,
	threads: ThreadRef[],
	threadLimit: number,
): SearchHit {
	return {
		entryId: Number(row.entry_id),
		entryKey: row.entry_key,
		lineageId: Number(row.lineage_id),
		role: row.role,
		tool: row.tool,
		ts: row.ts,
		kind,
		snippet: row.snip,
		score,
		threads:
			threadLimit < 0 ? threads : threads.slice(0, Math.max(threadLimit, 1)),
		threadTotal: threads.length,
		otherHits: 0,
	};
}

/** Resolve a user-supplied reference to a thread: file id, uuid prefix, or path. */
export function resolveThread(db: DB, ref: string): FileRecord | null {
	if (/^\d+$/.test(ref)) {
		const byId = db
			.prepare('SELECT * FROM file WHERE id = ?')
			.get(Number(ref)) as unknown as FileRecord | undefined;
		if (byId) return byId;
	}
	const byPath = db
		.prepare('SELECT * FROM file WHERE path = ?')
		.get(ref) as unknown as FileRecord | undefined;
	if (byPath) return byPath;
	const byUuid = db
		.prepare(
			'SELECT * FROM file WHERE session_uuid LIKE ? ORDER BY last_activity DESC LIMIT 1',
		)
		.get(ref + '%') as unknown as FileRecord | undefined;
	if (byUuid) return byUuid;
	const byName = db
		.prepare(
			'SELECT * FROM file WHERE name = ? ORDER BY last_activity DESC LIMIT 1',
		)
		.get(ref) as unknown as FileRecord | undefined;
	return byName ?? null;
}

export interface ThreadEntry {
	seq: number;
	entryId: number;
	entryKey: string;
	role: string;
	tool: string | null;
	ts: string | null;
	/** True when this entry was inherited from an ancestor rather than written here. */
	shared: boolean;
	/** Transcript that first recorded this entry, and where it lives verbatim. */
	ownerPath: string | null;
	byteOffset: number;
	byteLength: number;
	texts: Array<{kind: ChunkKind; text: string}>;
}

/**
 * Read one thread back in order.
 *
 * `ownerPath` + byte range is the pointer back to the source transcript. The
 * index deliberately stores tool output truncated (or not at all), so anything
 * that needs full fidelity re-reads those bytes instead of trusting the cache.
 */
export function readThread(
	db: DB,
	fileId: number,
	from = 0,
	limit = 50,
): ThreadEntry[] {
	const rows = db
		.prepare(
			`SELECT m.seq AS seq, e.id AS entry_id, e.entry_key, e.role, e.tool, e.ts,
              e.first_file, e.byte_offset, e.byte_len, f.path AS owner_path
       FROM membership m
       JOIN entry e ON e.id = m.entry_id
       LEFT JOIN file f ON f.id = e.first_file
       WHERE m.file_id = ? AND m.seq >= ?
       ORDER BY m.seq LIMIT ?`,
		)
		.all(fileId, from, limit) as unknown as Array<{
		seq: number;
		entry_id: number;
		entry_key: string;
		role: string;
		tool: string | null;
		ts: string | null;
		first_file: number;
		byte_offset: number;
		byte_len: number;
		owner_path: string | null;
	}>;
	const chunkStmt = db.prepare(
		'SELECT kind, text FROM chunk WHERE entry_id = ? ORDER BY part',
	);
	return rows.map((r) => ({
		seq: Number(r.seq),
		entryId: Number(r.entry_id),
		entryKey: r.entry_key,
		role: r.role,
		tool: r.tool,
		ts: r.ts,
		shared: Number(r.first_file) !== fileId,
		ownerPath: r.owner_path,
		byteOffset: Number(r.byte_offset),
		byteLength: Number(r.byte_len),
		texts: chunkStmt.all(r.entry_id) as unknown as Array<{
			kind: ChunkKind;
			text: string;
		}>,
	}));
}

export interface IndexStatsRow {
	files: number;
	lineages: number;
	forks: number;
	entries: number;
	memberships: number;
	chunks: number;
	privateFiles: number;
	orphans: number;
	projects: number;
	oldest: string | null;
	newest: string | null;
}

export function indexStats(db: DB): IndexStatsRow {
	const one = <T>(sql: string): T => db.prepare(sql).get() as unknown as T;
	const counts = one<{
		files: number;
		lineages: number;
		forks: number;
		privateFiles: number;
		orphans: number;
		projects: number;
		oldest: string | null;
		newest: string | null;
	}>(`SELECT COUNT(*) AS files,
             COUNT(DISTINCT lineage_id) AS lineages,
             SUM(CASE WHEN parent_id IS NOT NULL THEN 1 ELSE 0 END) AS forks,
             SUM(private) AS privateFiles,
             SUM(orphaned) AS orphans,
             COUNT(DISTINCT project) AS projects,
             MIN(started) AS oldest,
             MAX(last_activity) AS newest
      FROM file`);
	const entries = one<{n: number}>('SELECT COUNT(*) AS n FROM entry').n;
	const memberships = one<{n: number}>(
		'SELECT COUNT(*) AS n FROM membership',
	).n;
	const chunks = one<{n: number}>('SELECT COUNT(*) AS n FROM chunk').n;
	return {
		...counts,
		entries: Number(entries),
		memberships: Number(memberships),
		chunks: Number(chunks),
	};
}
