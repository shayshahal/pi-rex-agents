// rex_agent watch: the background wait against a fake Rex (test/fake-rex.ts) with real transcript files,
// and the tool's notices through a recording Pi. Proves which run a watch reports and that each watch
// starts exactly one turn; not a live Rex or a live Pi (scripts/live-check.ts is that).
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerRexAgent, watchNotice } from '../index.ts';
import { abortableSleep, findAgent, listAgents, promptAgent, startAgent, watchAgent, type Deps } from '../src/agents.ts';
import { FakeRex } from './fake-rex.ts';

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`  ok ${name}`); }

const root = mkdtempSync(join(tmpdir(), 'pi rex watch '));
const sessions = join(root, 'pi-sessions');
const sessionIdOf = (argv: readonly string[]) => argv[argv.indexOf('--session-id') + 1];
function answer(id: string, text: string) {
	const dir = join(sessions, 'C--work-app');
	mkdirSync(dir, { recursive: true });
	appendFileSync(join(dir, `2026-11-30T10-00-00-000Z_${id}.jsonl`), `${JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`);
}
function setup() {
	const rex = new FakeRex();
	const deps: Deps = {
		rex, store: mkdtempSync(join(root, 'store ')), callerBlock: 'block:caller', sleep: abortableSleep, pollMs: 20,
		launcher: () => ({ argv: ['node.exe', 'C:/pi/cli.js'], promptByArgv: true }), transcriptRoot: sessions,
	};
	return { rex, deps };
}
const base = { cwd: 'C:/work/app', timeoutMs: 3000, placement: 'tab' } as const;

/** A Pi that records the messages the tool sends, and runs the tool like Pi does. */
function recordingPi(deps: Deps) {
	const sent: { content: string; options: unknown }[] = [];
	const handlers = new Map<string, () => void>();
	let tool: { execute: (...a: unknown[]) => Promise<{ content: { text: string }[] }> } | null = null;
	registerRexAgent({
		on: ((e: string, h: () => void) => { handlers.set(e, h); }) as never,
		registerTool: ((t: typeof tool) => { tool = t; }) as never,
		sendMessage: ((m: { content: string }, options: unknown) => { sent.push({ content: m.content, options }); }) as never,
	}, deps);
	const run = async (params: Record<string, unknown>) => (await tool!.execute('id', params, undefined, undefined, { cwd: 'C:/work/app' })).content[0].text;
	return { sent, run, shutdown: () => handlers.get('session_shutdown')?.() };
}

try {
	await check('watch after prompt: the previous run\'s done is ignored; the new run\'s answer is reported', async () => {
		const { rex, deps } = setup();
		rex.onCreate = (_b, argv) => [{ after: 5, run: () => answer(sessionIdOf(argv), 'first'), record: { state: 'done' } }];
		const { agent } = await startAgent(deps, rex.session, { ...base, name: 'a', wait: true }, undefined);
		await abortableSleep(30);
		rex.onEnter = (_b, argv) => [{ after: 20, record: { state: 'working' } }, { after: 150, run: () => answer(sessionIdOf(argv), 'second'), record: { state: 'done' } }];
		await promptAgent(deps, agent, 'again', { wait: false, timeoutMs: 3000 });
		const o = await watchAgent(deps, await findAgent(deps, rex.session, 'a'), { timeoutMs: 3000 });
		assert.deepEqual([o.status.state, o.answer, o.timedOut], ['done', 'second', false]);
	});

	await check('watch of a run that already finished settles at once with its answer', async () => {
		const { rex, deps } = setup();
		rex.onCreate = (_b, argv) => [{ after: 5, record: { state: 'working' } }, { after: 10, run: () => answer(sessionIdOf(argv), 'quick'), record: { state: 'done' } }];
		await startAgent(deps, rex.session, { ...base, name: 'q', prompt: 'go', wait: false }, undefined);
		await abortableSleep(80);
		const started = Date.now();
		const o = await watchAgent(deps, await findAgent(deps, rex.session, 'q'), { timeoutMs: 3000 });
		assert.deepEqual([o.status.state, o.answer], ['done', 'quick']);
		assert.ok(Date.now() - started < 500);
	});

	await check('through the tool, start closes a finished agent by default; closeWhenDone: false keeps it open', async () => {
		const { rex, deps } = setup();
		const { run } = recordingPi(deps);
		rex.onCreate = (_b, argv) => [{ after: 5, record: { state: 'working' } }, { after: 20, run: () => answer(sessionIdOf(argv), 'done'), record: { state: 'done' } }];
		const closed = await run({ action: 'start', name: 'dflt', prompt: 'go', placement: 'tab' });
		assert.match(closed, /Closed it \(closeWhenDone\)/);
		const kept = await run({ action: 'start', name: 'keep', prompt: 'go', placement: 'tab', closeWhenDone: false });
		assert.doesNotMatch(kept, /Closed it/);
		assert.deepEqual((await listAgents(deps, rex.session)).map((a) => a.name), ['keep']);
	});

	await check('an agent kept open for the Inbox is watched again: the reply\'s run is reported, and then it closes', async () => {
		const { rex, deps: plain } = setup();
		let waits = { questions: 1, actions: 0, threads: 1 };
		const deps: Deps = { ...plain, inbox: async () => waits };
		rex.onCreate = (_b, argv) => [{ after: 5, record: { state: 'working' } }, { after: 60, run: () => answer(sessionIdOf(argv), 'asked'), record: { state: 'done' } }];
		await startAgent(deps, rex.session, { ...base, name: 'ib', prompt: 'go', wait: false, closeWhenDone: true }, undefined);
		const pi = recordingPi(deps);
		await pi.run({ action: 'watch', name: 'ib' });
		await abortableSleep(300);
		assert.equal(pi.sent.length, 1);
		assert.match(pi.sent[0].content, /ib has settled[\s\S]*Kept it open \(closeWhenDone\)[\s\S]*Watching it again/);
		const agent = await findAgent(deps, rex.session, 'ib');
		await abortableSleep(200);
		assert.equal(pi.sent.length, 1, 'the done of the run it already reported does not settle the new watch');
		// The person answers; the Inbox wakes the agent in its tab (no prompt through rex_agent), and it finishes.
		waits = { questions: 0, actions: 0, threads: 0 };
		rex.report(agent.block, { state: 'working' });
		await abortableSleep(30);
		answer(agent.sessionId, 'built it');
		rex.report(agent.block, { state: 'done' });
		await abortableSleep(300);
		assert.equal(pi.sent.length, 2);
		assert.match(pi.sent[1].content, /ib has settled[\s\S]*Closed it \(closeWhenDone\)[\s\S]*Answer:\nbuilt it/);
		assert.doesNotMatch(pi.sent[1].content, /Watching it again/);
		assert.deepEqual((await listAgents(deps, rex.session)).map((a) => a.name), []);
		assert.equal(rex.following, 0);
	});

	await check('start with wait reports the kept agent and starts the watch itself', async () => {
		const { rex, deps: plain } = setup();
		const deps: Deps = { ...plain, inbox: async () => ({ questions: 0, actions: 1, threads: 1 }) };
		const pi = recordingPi(deps);
		rex.onCreate = (_b, argv) => [{ after: 5, record: { state: 'working' } }, { after: 20, run: () => answer(sessionIdOf(argv), 'please deploy'), record: { state: 'done' } }];
		const reply = await pi.run({ action: 'start', name: 'sw', prompt: 'go', placement: 'tab' });
		assert.match(reply, /Kept it open \(closeWhenDone\): it waits on the person, with 1 action item[\s\S]*Watching it again/);
		assert.deepEqual((await listAgents(deps, rex.session)).map((a) => a.name), ['sw']);
		pi.shutdown();
		await abortableSleep(30);
		assert.equal(rex.following, 0, 'the watch it started stops with Pi');
	});

	await check('watch reports an agent that stops for the user, and one that exits', async () => {
		const { rex, deps } = setup();
		rex.onCreate = () => [{ after: 5, record: { state: 'working' } }, { after: 40, record: { state: 'blocked', kind: 'question', msg: 'Which file?' } }];
		await startAgent(deps, rex.session, { ...base, name: 'b', prompt: 'go', wait: false }, undefined);
		const blocked = await watchAgent(deps, await findAgent(deps, rex.session, 'b'), { timeoutMs: 3000 });
		assert.deepEqual([blocked.status.state, blocked.status.message], ['blocked', 'Which file?']);
		assert.match(blocked.note!, /waiting on the user/);
		rex.onCreate = () => [{ after: 5, record: { state: 'working' } }, { after: 40, exit: true }];
		await startAgent(deps, rex.session, { ...base, name: 'x', prompt: 'go', wait: false }, undefined);
		const exited = await watchAgent(deps, await findAgent(deps, rex.session, 'x'), { timeoutMs: 3000 });
		assert.equal(exited.status.state, 'exited');
	});

	await check('the tool returns at once; each watch starts exactly one turn, as a follow-up', async () => {
		const { rex, deps } = setup();
		rex.onCreate = (_b, argv) => [{ after: 5, record: { state: 'working' } }, { after: 120, run: () => answer(sessionIdOf(argv), 'all done'), record: { state: 'done' } }];
		await startAgent(deps, rex.session, { ...base, name: 'w', prompt: 'go', wait: false }, undefined);
		const pi = recordingPi(deps);
		const reply = await pi.run({ action: 'watch', name: 'w' });
		assert.match(reply, /^Watching w\. /);
		assert.equal(pi.sent.length, 0, 'nothing is sent before the agent settles');
		await abortableSleep(400);
		assert.equal(pi.sent.length, 1);
		assert.match(pi.sent[0].content, /^rex_agent watch: w has settled\. \(An automatic notice[\s\S]*Answer:\nall done/);
		assert.deepEqual(pi.sent[0].options, { triggerTurn: true, deliverAs: 'followUp' });
		assert.equal(rex.following, 0, 'the event stream is closed after the notice');
	});

	await check('a second watch of the same agent replaces the first; close and Pi exiting cancel a watch', async () => {
		const { rex, deps } = setup();
		rex.onCreate = (_b, argv) => [{ after: 5, record: { state: 'working' } }, { after: 150, run: () => answer(sessionIdOf(argv), 'one'), record: { state: 'done' } }];
		await startAgent(deps, rex.session, { ...base, name: 'r', prompt: 'go', wait: false }, undefined);
		const pi = recordingPi(deps);
		await pi.run({ action: 'watch', name: 'r' });
		await pi.run({ action: 'watch', name: 'r' });
		await abortableSleep(400);
		assert.equal(pi.sent.length, 1, 'one notice, from the second watch');

		rex.onCreate = () => [{ after: 5, record: { state: 'working' } }];
		await startAgent(deps, rex.session, { ...base, name: 'c', prompt: 'go', wait: false }, undefined);
		await startAgent(deps, rex.session, { ...base, name: 's', prompt: 'go', wait: false }, undefined);
		await pi.run({ action: 'watch', name: 'c' });
		await pi.run({ action: 'watch', name: 's' });
		await pi.run({ action: 'close', name: 'c' });
		pi.shutdown();
		await abortableSleep(100);
		assert.equal(pi.sent.length, 1, 'no notice for a closed agent or after Pi exits');
		assert.equal(rex.following, 0, 'every event stream is closed');
	});

	await check('a notice keeps only the start of a long answer and says how to read the rest; a timeout says so', () => {
		const agent = { name: 'big', sessionId: 'S', window: 'window:1', block: 'block:1', rexSession: 's', cwd: '.', startedAt: '' };
		const long = watchNotice({ agent, status: { state: 'done' }, answer: 'x'.repeat(10_000) });
		assert.ok(long.length < 5000);
		assert.match(long, /\[cut: the rest is in its transcript; read it with rex_agent result\]/);
		assert.match(watchNotice({ agent, status: { state: 'working' }, timedOut: true }), /has not finished yet; the watch gave up waiting/);
	});
} finally {
	rmSync(root, { recursive: true, force: true });
}
console.log(`${passed} watch checks green; a fake Rex and a recording Pi, not live ones`);
