import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {
	availableSkills,
	destinationFor,
	installSkills,
	isInstalled,
	skillsSource,
} from '../src/skills.js';

describe('skill install', () => {
	let cwd: string;

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memonaut-skills-'));
	});
	afterEach(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});

	it('finds the skill shipped beside the package', () => {
		expect(skillsSource()).toBeDefined();
		const skills = availableSkills();
		// Name and description come from the front matter, not the directory name.
		expect(skills.map((s) => s.name)).toContain('memonaut');
		expect(skills.every((s) => s.description.length > 0)).toBe(true);
	});

	it('copies the skill in, and says when it replaced one', () => {
		const skills = availableSkills();
		expect(isInstalled(skills[0]!, 'project', cwd)).toBe(false);

		const first = installSkills('project', cwd);
		expect(first).toHaveLength(skills.length);
		expect(first.every((entry) => entry.replaced)).toBe(false);
		for (const entry of first) {
			expect(fs.existsSync(path.join(entry.to, 'SKILL.md'))).toBe(true);
		}
		expect(isInstalled(skills[0]!, 'project', cwd)).toBe(true);

		// A copy, not a symlink: it has to survive node_modules being deleted.
		expect(fs.lstatSync(first[0]!.to).isSymbolicLink()).toBe(false);

		const second = installSkills('project', cwd);
		expect(second.every((entry) => entry.replaced)).toBe(true);
	});

	it('scopes to ~/.agents/skills unless asked for the project', () => {
		expect(destinationFor('user', cwd)).toBe(
			path.join(os.homedir(), '.agents', 'skills'),
		);
		expect(destinationFor('project', cwd)).toBe(
			path.join(cwd, '.agents', 'skills'),
		);
	});
});
