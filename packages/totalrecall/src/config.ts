import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {expandTilde} from './glob.js';
import type {Tier} from './model.js';
import {TIERS} from './model.js';

export interface SourceConfig {
	/** Short label stored on every file row, so multi-source indexes stay legible. */
	id: string;
	/** Only `pi` for now. The adapter seam is here so other agents can be added. */
	kind: 'pi';
	root: string;
}

export interface Config {
	sources: SourceConfig[];
	/** cwd globs that are never read, never stored. */
	ignore: string[];
	/** cwd globs that are indexed but hidden from agents unless asked for. */
	private: string[];
	tier: Tier;
	/** Bytes kept per tool result (tier `full` only). */
	toolResultHeadBytes: number;
	/** Bytes kept per tool call argument blob. */
	toolArgsHeadBytes: number;
	configDir: string;
	dataDir: string;
	dbPath: string;
	configPath: string;
	/** True when a config file was actually found on disk. */
	loaded: boolean;
}

export const DEFAULT_TIER: Tier = 'default';

function xdg(envVar: string, fallback: string): string {
	const v = process.env[envVar];
	if (v && v.trim()) return v;
	return path.join(os.homedir(), fallback);
}

export function defaultConfigDir(env = process.env): string {
	if (env.TOTALRECALL_CONFIG_DIR) return env.TOTALRECALL_CONFIG_DIR;
	return path.join(xdg('XDG_CONFIG_HOME', '.config'), 'totalrecall');
}

export function defaultDataDir(env = process.env): string {
	if (env.TOTALRECALL_DATA_DIR) return env.TOTALRECALL_DATA_DIR;
	return path.join(xdg('XDG_DATA_HOME', '.local/share'), 'totalrecall');
}

export function defaultSources(): SourceConfig[] {
	return [
		{id: 'pi', kind: 'pi', root: path.join(os.homedir(), '.pi/agent/sessions')},
	];
}

/**
 * Load config, filling in defaults. Every path is resolved here so nothing
 * downstream ever has to think about `~` or XDG again.
 */
export function loadConfig(env = process.env): Config {
	const configDir = defaultConfigDir(env);
	const dataDir = defaultDataDir(env);
	const configPath = path.join(configDir, 'config.json');

	let raw: Record<string, unknown> = {};
	let loaded = false;
	if (fs.existsSync(configPath)) {
		try {
			raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<
				string,
				unknown
			>;
			loaded = true;
		} catch (err) {
			throw new Error(
				`config at ${configPath} is not valid JSON: ${(err as Error).message}`,
			);
		}
	}

	const sources =
		Array.isArray(raw.sources) && raw.sources.length
			? (raw.sources as SourceConfig[])
			: defaultSources();

	const tier =
		typeof raw.tier === 'string' && TIERS.includes(raw.tier as Tier)
			? (raw.tier as Tier)
			: DEFAULT_TIER;

	return {
		sources: sources.map((s) => ({
			...s,
			root: path.resolve(expandTilde(s.root)),
		})),
		ignore: (raw.ignore as string[]) ?? [],
		private: (raw.private as string[]) ?? [],
		tier,
		toolResultHeadBytes: (raw.toolResultHeadBytes as number) ?? 4096,
		toolArgsHeadBytes: (raw.toolArgsHeadBytes as number) ?? 2048,
		configDir,
		dataDir,
		dbPath: env.TOTALRECALL_DB ?? path.join(dataDir, 'index.db'),
		configPath,
		loaded,
	};
}

/** Write a starter config, never clobbering an existing one. */
export function writeStarterConfig(config: Config): string {
	fs.mkdirSync(config.configDir, {recursive: true});
	if (fs.existsSync(config.configPath)) return config.configPath;
	const starter = {
		sources: defaultSources(),
		ignore: ['/tmp/**'],
		private: [],
		tier: DEFAULT_TIER,
		toolResultHeadBytes: 4096,
		toolArgsHeadBytes: 2048,
	};
	fs.writeFileSync(
		config.configPath,
		JSON.stringify(starter, null, '\t') + '\n',
		{mode: 0o600},
	);
	return config.configPath;
}
