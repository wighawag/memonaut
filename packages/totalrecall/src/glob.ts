import os from 'node:os';
import path from 'node:path';

/**
 * Tiny glob matcher for path filters. No dependency, no surprises.
 *
 * - `~` expands to the home directory.
 * - `**` crosses path separators, `*` and `?` do not.
 * - A pattern with NO wildcard matches the path itself or anything under it,
 *   so `~/.agent-runner` behaves the way people expect without a trailing `/**`.
 */
export function expandTilde(pattern: string): string {
	if (pattern === '~') return os.homedir();
	if (pattern.startsWith('~/'))
		return path.join(os.homedir(), pattern.slice(2));
	return pattern;
}

const SPECIAL = /[.+^${}()|[\]\\]/g;

export function globToRegExp(pattern: string): RegExp {
	const expanded = expandTilde(pattern);
	let out = '';
	for (let i = 0; i < expanded.length; i++) {
		const c = expanded[i];
		if (c === '*') {
			if (expanded[i + 1] === '*') {
				// `**/` should also match zero directories, so `/a/**/b` matches `/a/b`.
				if (expanded[i + 2] === '/') {
					out += '(?:.*/)?';
					i += 2;
				} else {
					out += '.*';
					i += 1;
				}
			} else {
				out += '[^/]*';
			}
		} else if (c === '?') {
			out += '[^/]';
		} else {
			out += c.replace(SPECIAL, '\\$&');
		}
	}
	return new RegExp(`^${out}$`);
}

export interface Matcher {
	(value: string | null | undefined): boolean;
	readonly empty: boolean;
}

/** Build a matcher for a list of patterns. An empty list matches nothing. */
export function matcher(patterns: string[]): Matcher {
	const compiled = patterns.map((p) => {
		const expanded = expandTilde(p);
		const hasWildcard = /[*?]/.test(expanded);
		return hasWildcard
			? {kind: 'glob' as const, re: globToRegExp(p)}
			: {kind: 'prefix' as const, value: expanded.replace(/\/+$/, '')};
	});
	const fn = ((value: string | null | undefined) => {
		if (!value) return false;
		const normalized = value.length > 1 ? value.replace(/\/+$/, '') : value;
		for (const c of compiled) {
			if (c.kind === 'glob') {
				if (c.re.test(value) || c.re.test(normalized)) return true;
			} else if (
				normalized === c.value ||
				normalized.startsWith(c.value + '/')
			) {
				return true;
			}
		}
		return false;
	}) as {(value: string | null | undefined): boolean; empty: boolean};
	fn.empty = patterns.length === 0;
	return fn as Matcher;
}
