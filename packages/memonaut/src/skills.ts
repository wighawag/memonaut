import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {resolvePackageResource} from './resources.js';

/**
 * Installing the agent skill that ships with this package.
 *
 * pi loads the skill itself from `memonaut-pi` (its `pi.skills` entry), so this command exists for
 * every other agent: the skill is the same file, and `~/.agents/skills/<name>` is where agents that
 * are not pi look for it. One directory, no fan-out to twenty agent-specific locations, and the
 * report names every path written.
 */

export interface Skill {
	name: string;
	description: string;
	from: string;
}

export type Scope = 'user' | 'project';

/** Where skills live, by convention. `project` keeps them beside the code that needs them. */
export function destinationFor(scope: Scope, cwd = process.cwd()): string {
	return scope === 'user'
		? path.join(os.homedir(), '.agents', 'skills')
		: path.join(cwd, '.agents', 'skills');
}

export function skillsSource(): string | undefined {
	return resolvePackageResource('skills/');
}

/** Name and description come from the SKILL.md front matter, so there is one source of truth. */
export function availableSkills(): Skill[] {
	const root = skillsSource();
	if (!root) return [];
	const skills: Skill[] = [];
	for (const entry of fs.readdirSync(root, {withFileTypes: true})) {
		if (!entry.isDirectory()) continue;
		const manifest = path.join(root, entry.name, 'SKILL.md');
		if (!fs.existsSync(manifest)) continue;
		const text = fs.readFileSync(manifest, 'utf8');
		skills.push({
			name: /^name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? entry.name,
			description: /^description:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? '',
			from: path.join(root, entry.name),
		});
	}
	return skills.sort((a, b) => a.name.localeCompare(b.name));
}

export interface Installed {
	name: string;
	to: string;
	replaced: boolean;
}

/**
 * Copies rather than symlinks, so an installed skill survives `node_modules` being deleted.
 *
 * The cost is that upgrading the package does not upgrade the installed skill, which is why the
 * report says `replaced` versus `installed`: a skill that is quietly stale is worse than one you
 * know you have to refresh.
 */
export function installSkills(scope: Scope, cwd = process.cwd()): Installed[] {
	const destination = destinationFor(scope, cwd);
	const installed: Installed[] = [];
	for (const skill of availableSkills()) {
		const to = path.join(destination, skill.name);
		const replaced = fs.existsSync(to);
		if (replaced) fs.rmSync(to, {recursive: true, force: true});
		fs.mkdirSync(destination, {recursive: true});
		fs.cpSync(skill.from, to, {recursive: true});
		installed.push({name: skill.name, to, replaced});
	}
	return installed;
}

export function isInstalled(
	skill: Skill,
	scope: Scope,
	cwd = process.cwd(),
): boolean {
	return fs.existsSync(path.join(destinationFor(scope, cwd), skill.name));
}
