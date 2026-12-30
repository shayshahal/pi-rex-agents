// The Inbox port: reading what a session waits on from `plannotator inbox call … read_thread`, through a
// fake CLI run by node. Not the live Inbox (scripts/live-check.ts does not cover it either).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeWait, plannotatorInbox, waitOf, waitsOnPerson } from '../src/inbox.ts';

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`  ok ${name}`); }

const root = mkdtempSync(join(tmpdir(), 'pi rex inbox '));
/** A fake `plannotator`: records its argv and the session variables it sees, prints `out`, exits `code`. */
function fakeCli(out: string, code = 0) {
	const dir = mkdtempSync(join(root, 'cli '));
	const seen = join(dir, 'seen.json');
	const script = join(dir, 'fake.mjs');
	writeFileSync(script, `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2), pi: process.env.PI_SESSION_ID ?? null }));
process.stdout.write(${JSON.stringify(out)}); process.exit(${code});`);
	return { port: plannotatorInbox({ command: process.execPath, commandArgs: [script] }), seen: () => JSON.parse(readFileSync(seen, 'utf8')) as { argv: string[]; pi: string | null } };
}
const rows = (...q: { open?: number; picked?: number; actions?: number }[]) => JSON.stringify({ project: {}, threads: q.map((questions, i) => ({ thread_id: `t${i}`, questions })), total: q.length });

try {
	await check('waitOf counts open and picked questions and open action items, and the threads holding them', () => {
		assert.deepEqual(waitOf(JSON.parse(rows({ open: 2 }, { open: 0, picked: 1 }, { open: 0, actions: 1 }, { open: 0 }))), { questions: 3, actions: 1, threads: 3 });
		assert.deepEqual(waitOf({ threads: [] }), { questions: 0, actions: 0, threads: 0 });
		assert.equal(waitOf({ nope: 1 }), null);
		assert.equal(waitOf(null), null);
	});

	await check('waitsOnPerson only when something is open; describeWait names it', () => {
		assert.equal(waitsOnPerson(null), false);
		assert.equal(waitsOnPerson({ questions: 0, actions: 0, threads: 0 }), false);
		assert.equal(waitsOnPerson({ questions: 0, actions: 1, threads: 1 }), true);
		assert.equal(describeWait({ questions: 2, actions: 0, threads: 1 }), '2 questions in 1 Plannotator Inbox thread');
		assert.equal(describeWait({ questions: 1, actions: 1, threads: 2 }), '1 question and 1 action item in 2 Plannotator Inbox threads');
	});

	await check('the port asks read_thread as the agent\'s session, in its folder, with this shell\'s session left out', async () => {
		const { port, seen } = fakeCli(rows({ open: 1 }));
		process.env.PI_SESSION_ID = 'parent-session';
		try {
			assert.deepEqual(await port({ sessionId: 'agent-session', cwd: 'C:/work/app' }), { questions: 1, actions: 0, threads: 1 });
		} finally { delete process.env.PI_SESSION_ID; }
		const s = seen();
		assert.deepEqual(s.argv.slice(0, 5), ['inbox', 'call', '--session', 'agent-session', 'read_thread']);
		assert.deepEqual(JSON.parse(s.argv[5]), { project_path: 'C:/work/app', limit: 100 });
		assert.equal(s.pi, null, 'PI_SESSION_ID would make plannotator refuse with session_mismatch');
	});

	await check('a refusal, bad output or a missing CLI reads as unknown (null)', async () => {
		assert.equal(await fakeCli('', 1).port({ sessionId: 's', cwd: 'C:/x' }), null);
		assert.equal(await fakeCli('not json').port({ sessionId: 's', cwd: 'C:/x' }), null);
		assert.equal(await plannotatorInbox({ command: join(root, 'no-such-plannotator.exe') })({ sessionId: 's', cwd: 'C:/x' }), null);
	});

	console.log(`${passed} inbox checks green; a fake plannotator CLI, not the live Inbox`);
} finally {
	rmSync(root, { recursive: true, force: true });
}
