import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

/**
 * Finding files that ship beside the package rather than inside `dist`.
 *
 * A published install carries `skills/` next to `dist/`, staged there at build time. A checkout
 * keeps the same directory at the repo root, three levels above `packages/memonaut/dist`. Both are
 * searched instead of one being made canonical, so `recall skills` behaves the same whether it is
 * run from a global install, from the workspace, or through `tsx src/cli.ts`.
 */
const ROOTS = ['../', '../../../'];

export function resolvePackageResource(relative: string): string | undefined {
	for (const root of ROOTS) {
		try {
			const candidate = fileURLToPath(
				new URL(`${root}${relative}`, import.meta.url),
			);
			if (fs.existsSync(candidate)) return candidate;
		} catch {
			continue;
		}
	}
	return undefined;
}
