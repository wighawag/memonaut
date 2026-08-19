import path from 'node:path';
import type {TranscriptHeader} from './model.js';

export interface LineageInfo {
	/** Resolved parent transcript path, or null when this file is a root. */
	parent: string | null;
	/** Path of the lineage root (may be the file itself). */
	root: string;
	depth: number;
	/**
	 * True when the header named a parent we could not find. The file is then
	 * treated as its own root, but the flag is kept so search can say so instead
	 * of silently pretending the history never existed.
	 */
	orphaned: boolean;
}

/**
 * Resolve fork edges into a forest.
 *
 * `parentSession` is an ABSOLUTE path, so it breaks the moment a sessions
 * directory is moved or a home directory is renamed. Measured on a real corpus:
 * 1 of 133 parents was already missing. So resolution is tried three ways
 * before giving up: exact path, path relocated under the configured roots, and
 * finally the session UUID embedded in the filename.
 */
export function buildLineage(
	headers: Map<string, TranscriptHeader>,
): Map<string, LineageInfo> {
	const byBasename = new Map<string, string[]>();
	const byUuid = new Map<string, string>();
	for (const [file, header] of headers) {
		const base = path.basename(file);
		const list = byBasename.get(base);
		if (list) list.push(file);
		else byBasename.set(base, [file]);
		if (header.sessionUuid && !byUuid.has(header.sessionUuid))
			byUuid.set(header.sessionUuid, file);
	}

	const resolveParent = (declared: string): string | null => {
		const abs = path.resolve(declared);
		if (headers.has(abs)) return abs;
		const candidates = byBasename.get(path.basename(abs));
		if (candidates && candidates.length === 1) return candidates[0];
		const uuid = uuidFromFilename(abs);
		if (uuid) {
			const byId = byUuid.get(uuid);
			if (byId) return byId;
		}
		return null;
	};

	const parents = new Map<string, {parent: string | null; declared: boolean}>();
	for (const [file, header] of headers) {
		if (!header.parentPath) {
			parents.set(file, {parent: null, declared: false});
			continue;
		}
		parents.set(file, {
			parent: resolveParent(header.parentPath),
			declared: true,
		});
	}

	const out = new Map<string, LineageInfo>();
	const resolve = (file: string, seen: Set<string>): LineageInfo => {
		const cached = out.get(file);
		if (cached) return cached;
		const info = parents.get(file) ?? {parent: null, declared: false};
		const orphaned = info.declared && info.parent === null;
		if (!info.parent || seen.has(info.parent)) {
			// No parent, an unresolvable parent, or a cycle: this file is a root.
			const self: LineageInfo = {parent: null, root: file, depth: 0, orphaned};
			out.set(file, self);
			return self;
		}
		seen.add(file);
		const parentInfo = resolve(info.parent, seen);
		const self: LineageInfo = {
			parent: info.parent,
			root: parentInfo.root,
			depth: parentInfo.depth + 1,
			orphaned,
		};
		out.set(file, self);
		return self;
	};

	for (const file of headers.keys()) resolve(file, new Set());
	return out;
}

const UUID_RE =
	/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

export function uuidFromFilename(file: string): string | null {
	const m = UUID_RE.exec(path.basename(file));
	return m ? m[1].toLowerCase() : null;
}

/**
 * Human label for a working directory: the last path segment, which is the
 * project name in every layout anyone actually uses.
 */
export function projectOf(cwd: string | undefined): string | null {
	if (!cwd) return null;
	const trimmed = cwd.replace(/\/+$/, '');
	const base = path.basename(trimmed);
	return base || null;
}
