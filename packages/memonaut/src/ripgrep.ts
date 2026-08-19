import {spawn} from 'node:child_process';

/**
 * Thin wrapper around `rg --json`.
 *
 * Regex over the raw transcripts is a genuinely different capability from the
 * FTS index (see `docs/DESIGN.md`): FTS5 tokenises, so it can never do
 * substring-inside-identifier or true regex, and the raw files hold text the
 * index deliberately does not (tool output is 42% of the bytes). Rather than
 * reimplement a scanner over 2 GB of JSONL in JavaScript, this shells out to
 * the tool that already does it well, and refuses to pretend when it is absent.
 */

export const DEFAULT_RG = 'rg';

export function ripgrepBinary(env = process.env): string {
	return env.MEMONAUT_RG?.trim() || DEFAULT_RG;
}

export class RipgrepMissingError extends Error {
	readonly binary: string;
	constructor(binary: string) {
		super(
			[
				`regex search needs ripgrep, and \`${binary}\` was not found.`,
				'  install it:  apt install ripgrep · brew install ripgrep · cargo install ripgrep',
				'  or point MEMONAUT_RG at the binary.',
			].join('\n'),
		);
		this.name = 'RipgrepMissingError';
		this.binary = binary;
	}
}

export class RipgrepError extends Error {
	constructor(message: string) {
		super(`ripgrep: ${message}`);
		this.name = 'RipgrepError';
	}
}

/** One matching line, as rg reported it. */
export interface RipgrepMatch {
	/** Path exactly as it was handed to rg, so it can be looked up in the index. */
	path: string;
	/** The whole matching line, which for a transcript is one complete JSON entry. */
	line: string;
	/** Byte offset of the line within the file. */
	offset: number;
	/** The literal text the pattern matched. A literal, whatever the pattern was. */
	needle: string;
}

export interface RipgrepOptions {
	pattern: string;
	ignoreCase?: boolean;
	/** `-F`: the pattern is a literal string, not a regex. */
	fixed?: boolean;
	/** `-m`: per-file cap. 0 disables it. */
	maxPerFile?: number;
	binary?: string;
}

/**
 * argv budget per invocation.
 *
 * `ARG_MAX` is ~2 MB on Linux and 256 KB on macOS, and a transcript path is
 * ~110 bytes, so batching by both count and byte length keeps every platform
 * far away from E2BIG.
 */
const BATCH_FILES = 400;
const BATCH_BYTES = 96_000;

function decode(field: {text?: string; bytes?: string} | undefined): string {
	if (!field) return '';
	if (typeof field.text === 'string') return field.text;
	if (typeof field.bytes === 'string')
		return Buffer.from(field.bytes, 'base64').toString('utf8');
	return '';
}

function batches(paths: string[]): string[][] {
	const out: string[][] = [];
	let current: string[] = [];
	let bytes = 0;
	for (const p of paths) {
		if (
			current.length > 0 &&
			(current.length >= BATCH_FILES || bytes + p.length + 1 > BATCH_BYTES)
		) {
			out.push(current);
			current = [];
			bytes = 0;
		}
		current.push(p);
		bytes += p.length + 1;
	}
	if (current.length) out.push(current);
	return out;
}

function baseArgs(opts: RipgrepOptions): string[] {
	const args = [
		'--json',
		// Errors about files that vanished between the index scan and now are not
		// the user's problem; a real pattern error still reaches stderr.
		'--no-messages',
		// The user's ripgrep config must not change what a search means here.
		'--no-config',
		// Explicit paths already come from the index, which is the only ignore
		// list that matters. --text stops a transcript being silently skipped as
		// binary; they are JSON, so there is nothing to blow up on.
		'--no-ignore',
		'--text',
	];
	if (opts.ignoreCase) args.push('-i');
	if (opts.fixed) args.push('-F');
	// Explicitly finite: a NaN cap must not take the same branch as the
	// documented "0 means all", or a mistyped flag silently removes the bound.
	if (Number.isFinite(opts.maxPerFile) && (opts.maxPerFile as number) > 0)
		args.push('-m', String(opts.maxPerFile));
	// -e, so a pattern starting with `-` is a pattern and not a flag.
	args.push('-e', opts.pattern);
	return args;
}

/**
 * Run rg over `paths`, calling `onMatch` for each matching line.
 *
 * Output is consumed as it arrives, so at most ONE record is ever held: a
 * single transcript line can be megabytes (a base64 image), and `--json` echoes
 * the whole line back, so accumulating rg's output is not an option. What
 * `onMatch` then does with that one line is its own business, and runs inline
 * on this handler. Returning `false` stops the scan and kills rg.
 */
export async function ripgrep(
	paths: string[],
	opts: RipgrepOptions,
	onMatch: (match: RipgrepMatch) => boolean | void,
): Promise<void> {
	if (paths.length === 0) return;
	const binary = opts.binary ?? ripgrepBinary();
	const args = baseArgs(opts);
	let stop = false;
	for (const batch of batches(paths)) {
		if (stop) return;
		await runOne(binary, [...args, '--', ...batch], (match) => {
			const keepGoing = onMatch(match);
			if (keepGoing === false) {
				stop = true;
				return false;
			}
			return true;
		});
	}
}

function runOne(
	binary: string,
	args: string[],
	onMatch: (match: RipgrepMatch) => boolean,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(binary, args, {stdio: ['ignore', 'pipe', 'pipe']});
		let stderr = '';
		let buffer = '';
		let killed = false;
		let settled = false;

		const finish = (err?: Error) => {
			if (settled) return;
			settled = true;
			if (err) reject(err);
			else resolve();
		};

		child.on('error', (err) => {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === 'ENOENT') finish(new RipgrepMissingError(binary));
			else finish(err);
		});
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => {
			if (stderr.length < 4096) stderr += chunk;
		});
		child.stdout.setEncoding('utf8');
		child.stdout.on('error', () => {
			/* EPIPE after an early kill */
		});
		child.stdout.on('data', (chunk: string) => {
			if (killed) return;
			buffer += chunk;
			let nl: number;
			while ((nl = buffer.indexOf('\n')) >= 0) {
				const line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				if (!line) continue;
				let record: RgRecord;
				try {
					record = JSON.parse(line) as RgRecord;
				} catch {
					continue;
				}
				if (record.type !== 'match') continue;
				const data = record.data;
				const sub = data.submatches?.[0];
				const match: RipgrepMatch = {
					path: decode(data.path),
					line: decode(data.lines),
					offset: Number(data.absolute_offset ?? 0),
					needle: decode(sub?.match),
				};
				if (!onMatch(match)) {
					killed = true;
					buffer = '';
					child.kill();
					return;
				}
			}
		});
		child.on('close', (code) => {
			if (killed) return finish();
			// 0 = matches, 1 = no matches. 2 is "something went wrong", which with
			// --no-messages is usually just a transcript that was deleted since the
			// index last saw it; a real complaint (a bad pattern) reaches stderr.
			if (code !== null && code >= 2 && stderr.trim())
				return finish(new RipgrepError(stderr.trim()));
			finish();
		});
	});
}

interface RgRecord {
	type: string;
	data: {
		path?: {text?: string; bytes?: string};
		lines?: {text?: string; bytes?: string};
		absolute_offset?: number;
		submatches?: Array<{
			match?: {text?: string; bytes?: string};
			start: number;
			end: number;
		}>;
	};
}

/** True when a usable ripgrep is on PATH. For tests and for `--help` honesty. */
export async function ripgrepAvailable(
	binary = ripgrepBinary(),
): Promise<boolean> {
	try {
		await new Promise<void>((resolve, reject) => {
			const child = spawn(binary, ['--version'], {stdio: 'ignore'});
			child.on('error', reject);
			child.on('close', (code) =>
				code === 0 ? resolve() : reject(new Error(String(code))),
			);
		});
		return true;
	} catch {
		return false;
	}
}
