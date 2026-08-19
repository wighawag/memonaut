/**
 * Shared vocabulary.
 *
 * The domain has three nouns that are easy to conflate, so they are named
 * apart here and used consistently everywhere else:
 *
 * - **file**: one transcript file on disk (a pi `.jsonl` session).
 * - **entry**: one message/event inside a transcript. An entry is identified by
 *   `(lineage, entryKey)`, NEVER by `entryKey` alone (see `lineage`).
 * - **thread**: a file read as a root-to-leaf path. Forking copies a prefix of
 *   entries into a new file, so ONE entry can belong to MANY threads.
 *
 * A **lineage** is a fork family: a root file plus every file transitively
 * forked from it. Entry ids are only 8 hex chars and DO collide across
 * unrelated transcripts (38 measured collisions in a 463k-entry corpus), so the
 * lineage is what makes an entry key meaningful.
 */

/** How much of a transcript gets indexed. See `docs/DESIGN.md`. */
export type Tier = 'slim' | 'default' | 'full';

export const TIERS: Tier[] = ['slim', 'default', 'full'];

/** Kinds of extracted text, used for weighting and for `--kind` filters. */
export type ChunkKind =
	| 'user'
	| 'assistant'
	| 'thinking'
	| 'toolCall'
	| 'toolResult'
	| 'bash'
	| 'summary'
	| 'name';

/** Lowest tier at which each chunk kind is indexed. */
export const KIND_TIER: Record<ChunkKind, Tier> = {
	user: 'slim',
	assistant: 'slim',
	summary: 'slim',
	name: 'slim',
	thinking: 'default',
	toolCall: 'default',
	bash: 'default',
	toolResult: 'full',
};

/** Relevance multipliers applied on top of bm25. */
export const KIND_WEIGHT: Record<ChunkKind, number> = {
	name: 3,
	user: 2.5,
	summary: 2,
	assistant: 1.5,
	bash: 1,
	toolCall: 0.6,
	thinking: 0.5,
	toolResult: 0.4,
};

/** The header line of a transcript file. */
export interface TranscriptHeader {
	/** Session UUID as recorded by the producing agent. */
	sessionUuid?: string;
	/** Working directory the session ran in. Authoritative; the folder name is lossy. */
	cwd?: string;
	/** Absolute path of the file this one was forked from, if any. */
	parentPath?: string;
	started?: string;
	version?: number;
}

/** One message/event parsed out of a transcript. */
export interface ParsedEntry {
	/** Producer-assigned id, unique only within a lineage. */
	entryKey: string;
	parentKey: string | null;
	role: string;
	tool: string | null;
	ts: string | null;
	byteOffset: number;
	byteLength: number;
	/** Set when the entry names the session (`session_info`). */
	sessionName?: string;
	chunks: ExtractedChunk[];
}

export interface ExtractedChunk {
	kind: ChunkKind;
	text: string;
}

/** A transcript file plus everything the indexer learned from its header. */
export interface FileMeta {
	path: string;
	source: string;
	header: TranscriptHeader;
	size: number;
	mtime: number;
	/** Cheap fingerprint of the first bytes; guards the append-only assumption. */
	headHash: string;
	private: boolean;
}

export interface SearchHit {
	entryId: number;
	entryKey: string;
	lineageId: number;
	role: string;
	tool: string | null;
	ts: string | null;
	/**
	 * Which extracted text this hit is about. Always set on the full-text path,
	 * where a hit IS a chunk. Absent on the regex path when the match landed
	 * outside any extracted text (see `matchedIn`), because inventing a kind
	 * there would be a guess presented as a fact.
	 */
	kind?: ChunkKind;
	snippet: string;
	score: number;
	/** Threads carrying this entry, most recently active first (may be capped). */
	threads: ThreadRef[];
	/** How many threads carry this entry in total, before any display cap. */
	threadTotal: number;
	/** Further matches in the same lineage that were folded into this group. */
	otherHits: number;
	/**
	 * Regex path only: where the matched bytes actually live.
	 *
	 * - `index`: in extracted text that is also indexed, so a full-text query
	 *   could in principle have found it too.
	 * - `transcript`: in what someone actually said or ran, but NOT in the index.
	 *   Either the tier excludes that kind (tool output, by default) or the text
	 *   sits past where the chunk was truncated. This is the whole reason to
	 *   reach for a regex search.
	 * - `structure`: in the transcript's JSON scaffolding, a key, an id or an
	 *   escape sequence, rather than in anything anyone wrote. Distinct from
	 *   `transcript` on purpose: the content around it may well be indexed, and
	 *   claiming otherwise would be exactly the dishonesty the flag exists to
	 *   prevent.
	 */
	matchedIn?: 'index' | 'transcript' | 'structure';
}

export interface ThreadRef {
	fileId: number;
	path: string;
	name: string | null;
	cwd: string | null;
	project: string | null;
	lastActivity: string | null;
	entryCount: number;
	/** Position of the matched entry within this thread. */
	seq: number;
	/** Entries this thread accumulated after the matched entry. */
	after: number;
	/** True when this thread is the lineage root (not itself a fork). */
	isRoot: boolean;
}
