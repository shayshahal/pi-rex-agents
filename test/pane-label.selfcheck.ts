// The pane label Pi keeps on its Rex pane: the pure label, the project lookup against real folders, and
// the extension against a recording Rex port. Not a live Rex sidebar.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { paneLabelExtension } from '../pane-label.ts';
import { paneLabel, projectOf } from '../src/pane-label.ts';
import type { RexPort } from '../src/rex-cli.ts';

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`  ok ${name}`); }

const root = mkdtempSync(join(tmpdir(), 'pane label '));
try {
	await check('the label is the project, then the Pi session name on one line', () => {
		assert.equal(paneLabel('jeweleryx', 'Start Svelte Dev Server'), 'jeweleryx · Start Svelte Dev Server');
		assert.equal(paneLabel('jeweleryx', '  two\nlines  '), 'jeweleryx · two lines');
		assert.equal(paneLabel('jeweleryx', undefined), 'jeweleryx');
		assert.equal(paneLabel('jeweleryx', '   '), 'jeweleryx');
	});

	await check('the project is the Git checkout\'s folder, from any folder inside it; outside Git, the folder itself', () => {
		const repo = join(root, 'my-app');
		execFileSync('git', ['init', '-q', repo]);
		mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
		assert.equal(projectOf(join(repo, 'src', 'deep')), 'my-app');
		const plain = join(root, 'plain folder');
		mkdirSync(plain);
		assert.equal(projectOf(plain), 'plain folder');
	});

	await check('the extension labels the pane at start, follows renames, skips repeats, and clears it on exit', async () => {
		const runs: string[][] = [];
		const rex = { run: async (args: readonly string[]) => { runs.push([...args]); return ''; } } as unknown as RexPort;
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		let name: string | undefined = 'First';
		paneLabelExtension(rex, 'block:me')({ on: ((e: string, h: (event: unknown, ctx: unknown) => unknown) => { handlers.set(e, h); }) as never, getSessionName: () => name });
		const cwd = join(root, 'my-app', 'src');
		handlers.get('session_start')!({}, { cwd, mode: 'tui' });
		name = 'Renamed';
		handlers.get('session_info_changed')!({ name }, { cwd });
		handlers.get('session_info_changed')!({ name }, { cwd });
		await handlers.get('session_shutdown')!({}, { cwd });
		assert.deepEqual(runs, [
			['block', 'rename', 'block:me', 'my-app · First'],
			['block', 'rename', 'block:me', 'my-app · Renamed'],
			['block', 'rename', 'block:me', ''],
		]);
	});

	await check('print mode never relabels the pane it was started from', async () => {
		const runs: string[][] = [];
		const rex = { run: async (args: readonly string[]) => { runs.push([...args]); return ''; } } as unknown as RexPort;
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		paneLabelExtension(rex, 'block:parent')({ on: ((e: string, h: (event: unknown, ctx: unknown) => unknown) => { handlers.set(e, h); }) as never, getSessionName: () => 'x' });
		handlers.get('session_start')!({}, { cwd: root, mode: 'print' });
		handlers.get('session_info_changed')!({ name: 'y' }, { cwd: root });
		await handlers.get('session_shutdown')!({}, { cwd: root });
		assert.deepEqual(runs, []);
	});
} finally {
	rmSync(root, { recursive: true, force: true });
}
console.log(`${passed} pane label checks green; a recording Rex port, not the live sidebar`);
