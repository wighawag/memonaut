import os from 'node:os';
import type {SearchHit, ThreadRef} from './model.js';

const HOME = os.homedir();

export interface Style {
	bold(s: string): string;
	dim(s: string): string;
	hit(s: string): string;
	label(s: string): string;
}

export function makeStyle(enabled: boolean): Style {
	if (!enabled) {
		const plain = (s: string) => s;
		return {bold: plain, dim: plain, hit: plain, label: plain};
	}
	return {
		bold: (s) => `\u001b[1m${s}\u001b[0m`,
		dim: (s) => `\u001b[2m${s}\u001b[0m`,
		hit: (s) => `\u001b[43m\u001b[30m${s}\u001b[0m`,
		label: (s) => `\u001b[36m${s}\u001b[0m`,
	};
}

export function colorsEnabled(
	stream: NodeJS.WriteStream = process.stdout,
): boolean {
	if (process.env.NO_COLOR !== undefined) return false;
	if (process.env.FORCE_COLOR !== undefined) return true;
	return Boolean(stream.isTTY);
}

export function tildify(p: string | null | undefined): string {
	if (!p) return '';
	return p.startsWith(HOME) ? '~' + p.slice(HOME.length) : p;
}

export function shortTime(ts: string | null | undefined): string {
	if (!ts) return '?';
	return ts.slice(0, 16).replace('T', ' ');
}

export function relativeTime(
	ts: string | null | undefined,
	now = Date.now(),
): string {
	if (!ts) return '?';
	const t = Date.parse(ts);
	if (Number.isNaN(t)) return '?';
	const s = Math.max(0, (now - t) / 1000);
	if (s < 90) return 'just now';
	const m = s / 60;
	if (m < 90) return `${Math.round(m)}m ago`;
	const h = m / 60;
	if (h < 36) return `${Math.round(h)}h ago`;
	const d = h / 24;
	if (d < 8) return `${Math.round(d)}d ago`;
	// Past a week, "2mo ago" stops distinguishing anything. Sibling forks are
	// usually minutes apart, and the whole point of listing them is to tell them
	// apart, so show the actual moment instead.
	return shortTime(ts);
}

/** Collapse a snippet to one line and paint the FTS5 highlight markers. */
export function renderSnippet(snippet: string, style: Style): string {
	const flat = snippet.replace(/\s+/g, ' ').trim();
	return flat.replace(/\u0001([^\u0002]*)\u0002/g, (_m, inner: string) =>
		style.hit(inner),
	);
}

/**
 * Label a thread with something you can act on.
 *
 * Sibling forks are created within the same second, so a truncated session UUID
 * does NOT distinguish them (five of the twelve threads in one measured family
 * share the first eight hex chars). The file id always does, and it is exactly
 * what `recall show <id>` takes.
 */
function threadLabel(thread: ThreadRef): string {
	if (thread.name) return `#${thread.fileId} ${thread.name}`;
	const base = thread.path.split('/').pop() ?? thread.path;
	const uuid = /([0-9a-f]{8}-[0-9a-f]{4})/.exec(base);
	return `#${thread.fileId} ${uuid ? uuid[1] : base.replace(/\.jsonl$/, '')}`;
}

export interface RenderOptions {
	style: Style;
	now?: number;
	showPath?: boolean;
}

export function renderHit(hit: SearchHit, opts: RenderOptions): string {
	const {style} = opts;
	const now = opts.now ?? Date.now();
	const primary = hit.threads[0];
	const project = primary?.project ?? '?';
	const lines: string[] = [];

	const head = [
		style.bold(project),
		style.dim('·'),
		style.label(hit.role + (hit.tool ? `:${hit.tool}` : '')),
		style.dim(shortTime(hit.ts)),
	].join(' ');
	lines.push(head);
	lines.push('  ' + renderSnippet(hit.snippet, style));

	const shared = hit.threadTotal > 1;
	const meta: string[] = [];
	if (shared)
		meta.push(
			`matched in shared history · carried by ${hit.threadTotal} threads`,
		);
	if (hit.otherHits > 0)
		meta.push(
			`${hit.otherHits} more match${hit.otherHits === 1 ? '' : 'es'} in this lineage`,
		);
	// The regex path reads the original transcripts, so it can match text no
	// full-text query could reach: a kind the tier excludes (tool output is 42%
	// of the bytes), or text past where a chunk was truncated. Saying so is the
	// difference between a surprising result and an informative one. A match on
	// the JSON scaffolding is NOT that, and has to say something else: the
	// content around it is very probably indexed.
	if (hit.matchedIn === 'transcript') {
		const what = hit.kind ? `this ${hit.kind} text` : 'this text';
		meta.push(`read from the transcript · ${what} is not indexed`);
	} else if (hit.matchedIn === 'structure') {
		meta.push('matched the transcript JSON, not the message text');
	}
	if (meta.length) lines.push('  ' + style.dim(meta.join(' · ')));

	for (const thread of hit.threads) {
		const bits = [
			style.dim(shared ? '↳' : ' '),
			threadLabel(thread),
			style.dim(`last ${relativeTime(thread.lastActivity, now)}`),
			style.dim(`+${thread.after} after`),
		];
		if (opts.showPath) bits.push(style.dim(tildify(thread.path)));
		lines.push('  ' + bits.join(' '));
	}
	const hidden = hit.threadTotal - hit.threads.length;
	if (hidden > 0)
		lines.push(
			'  ' +
				style.dim(
					`+ ${hidden} more thread${hidden === 1 ? '' : 's'} (--threads all)`,
				),
		);

	return lines.join('\n');
}

export function renderTable(rows: Array<Record<string, unknown>>): string {
	if (rows.length === 0) return '(no rows)';
	const columns = Object.keys(rows[0]);
	const widths = columns.map((c) =>
		Math.max(
			c.length,
			...rows.map(
				(r) =>
					String(r[c] ?? '')
						.replace(/\s+/g, ' ')
						.slice(0, 60).length,
			),
		),
	);
	const line = (cells: string[]) =>
		cells.map((c, i) => c.padEnd(widths[i])).join('  ');
	const out = [line(columns), line(widths.map((w) => '-'.repeat(w)))];
	for (const row of rows) {
		out.push(
			line(
				columns.map((c) =>
					String(row[c] ?? '')
						.replace(/\s+/g, ' ')
						.slice(0, 60),
				),
			),
		);
	}
	return out.join('\n');
}
