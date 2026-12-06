// placement 'float': agents as minimized floating windows in the caller's own tab, against a fake Rex
// (test/fake-rex.ts) with real transcript files. Proves where a float opens, how it is found again (by
// its block, whatever its label becomes) and that closing it never touches the caller's tab; not a live
// Rex (scripts/live-check.ts --float is that).
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortableSleep, closeAgent, findAgent, floatsToMinimize, interruptAgent, listAgents, promptAgent, startAgent, type AgentRecord, type Deps } from '../src/agents.ts';
import { floatKeeper } from '../src/float-keeper.ts';
import { parseRexEventLine } from '../src/rex-cli.ts';
import { FakeRex } from './fake-rex.ts';

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`  ok ${name}`); }

const root = mkdtempSync(join(tmpdir(), 'pi rex float '));
const sessions = join(root, 'pi-sessions');
const sessionIdOf = (argv: readonly string[]) => argv[argv.indexOf('--session-id') + 1];
function answer(id: string, text: string) {
	const dir = join(sessions, 'C--work-app');
	mkdirSync(dir, { recursive: true });
	appendFileSync(join(dir, `2026-11-30T10-00-00-000Z_${id}.jsonl`), `${JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`);
}
function setup(callerBlock = 'block:caller') {
	const rex = new FakeRex();
	const store = mkdtempSync(join(root, 'store '));
	const deps: Deps = {
		rex, store, callerBlock, sleep: abortableSleep, pollMs: 20,
		launcher: () => ({ argv: ['node.exe', 'C:/pi/cli.js'], promptByArgv: true }), transcriptRoot: sessions,
	};
	return { rex, deps, store };
}
const base = { cwd: 'C:/work/app', wait: true, timeoutMs: 3000, placement: 'float' } as const;

try {
	await check('a float opens minimized in the caller\'s tab, without focus, with the argv intact, and answers like a tab agent', async () => {
		const { rex, deps } = setup();
		rex.onCreate = (_b, argv) => [{ after: 10, record: { state: 'working' } }, { after: 40, run: () => answer(sessionIdOf(argv), 'from the float'), record: { state: 'done' } }];
		const o = await startAgent(deps, rex.session, { ...base, name: 'fl', prompt: 'it\'s "quoted" %PATH%' }, undefined);
		assert.deepEqual([o.status.state, o.answer], ['done', 'from the float']);
		assert.equal(rex.windows.size, 1, 'no new tab');
		const [layer, f] = [...rex.floats][0];
		assert.deepEqual([f.window, f.label, f.state, f.focus, f.cwd], ['window:caller', 'agent:fl', 'minimized', false, 'C:/work/app']);
		assert.equal(f.argv.at(-1), 'it\'s "quoted" %PATH%');
		assert.deepEqual([o.agent.window, o.agent.layer, o.agent.block], ['window:caller', layer, f.block]);
	});

	await check('a float is found by its block even after Pi relabels its pane; names stay unique across tabs and floats', async () => {
		const { rex, deps } = setup();
		await startAgent(deps, rex.session, { ...base, name: 'one', wait: false }, undefined);
		await startAgent(deps, rex.session, { ...base, name: 'two', wait: false }, undefined);
		for (const f of rex.floats.values()) f.label = `app · ${f.label.slice('agent:'.length)}`; // what pane-label does
		assert.deepEqual((await listAgents(deps, rex.session)).map((a) => a.name).sort(), ['one', 'two']);
		await assert.rejects(startAgent(deps, rex.session, { ...base, name: 'one', wait: false }, undefined), /already exists/);
		await assert.rejects(startAgent(deps, rex.session, { ...base, placement: 'tab', name: 'two', wait: false }, undefined), /already exists/);
		await startAgent(deps, rex.session, { ...base, placement: 'tab', name: 'three', wait: false }, undefined);
		await assert.rejects(startAgent(deps, rex.session, { ...base, name: 'three', wait: false }, undefined), /already exists/);
	});

	await check('prompt and interrupt reach the float\'s block', async () => {
		const { rex, deps } = setup();
		rex.onCreate = (_b, argv) => [{ after: 5, run: () => answer(sessionIdOf(argv), 'first'), record: { state: 'done' } }];
		const { agent } = await startAgent(deps, rex.session, { ...base, name: 'p', prompt: 'go' }, undefined);
		rex.onEnter = (_b, argv) => [{ after: 10, record: { state: 'working' } }, { after: 40, run: () => answer(sessionIdOf(argv), 'second'), record: { state: 'done' } }];
		const o = await promptAgent(deps, await findAgent(deps, rex.session, 'p'), 'again', { wait: true, timeoutMs: 3000 });
		assert.equal(o.answer, 'second');
		assert.equal(rex.sends.at(-1)!.block, agent.block);
		await interruptAgent(deps, agent);
		assert.deepEqual(rex.keys, [{ block: agent.block, keys: ['escape'] }]);
	});

	await check('close removes only the float\'s layer and its record; a float closed elsewhere drops out of the list', async () => {
		const { rex, deps, store } = setup();
		const { agent: a } = await startAgent(deps, rex.session, { ...base, name: 'a', wait: false }, undefined);
		await startAgent(deps, rex.session, { ...base, name: 'b', wait: false }, undefined);
		await closeAgent(deps, a);
		assert.equal(rex.windows.has('window:caller'), true, 'the caller\'s tab stays');
		assert.equal(rex.calls.some((c) => c[0] === 'window' && c[1] === 'close'), false);
		assert.deepEqual((await listAgents(deps, rex.session)).map((x) => x.name), ['b']);
		rex.floats.clear(); // the user closed it in Rex
		assert.deepEqual(await listAgents(deps, rex.session), []);
		assert.deepEqual(readdirSync(store).filter((f) => f.endsWith('.json')), [], 'records of closed floats are removed');
	});

	await check('a float needs the caller\'s own tab; a caller Rex cannot find gets a clear error and no float', async () => {
		const { rex, deps } = setup('block:somewhere-else');
		await assert.rejects(startAgent(deps, rex.session, { ...base, name: 'lost', wait: false }, undefined), /needs this Pi's own Rex tab/);
		assert.equal(rex.floats.size, 0);
	});

	await check('start without placement opens a float in the caller\'s tab, or a tab when Rex cannot find the caller', async () => {
		const { placement: _, ...unplaced } = base;
		const here = setup();
		const { agent: f } = await startAgent(here.deps, here.rex.session, { ...unplaced, name: 'df', wait: false }, undefined);
		assert.ok(f.layer, 'a float');
		assert.equal(here.rex.windows.size, 1, 'no new tab');
		const lost = setup('block:somewhere-else');
		const { agent: t } = await startAgent(lost.deps, lost.rex.session, { ...unplaced, name: 'dt', wait: false }, undefined);
		assert.equal(t.layer, undefined, 'a tab');
		assert.equal(lost.rex.floats.size, 0);
	});
	await check('a float to minimize is open and not the focused pane of its tab; tab agents never are', () => {
		const a = (name: string, layer?: string): AgentRecord => ({ name, sessionId: name, window: 'window:1', block: `block:${name}`, rexSession: 's', cwd: '.', startedAt: '', ...(layer ? { layer } : {}) });
		const windows = [{ window_id: 'window:1', focused_block_id: 'block:main', layers: [
			{ layer_id: 'l:open', state: null, blocks: [{ block_id: 'block:open' }] },
			{ layer_id: 'l:min', state: 'minimized', blocks: [{ block_id: 'block:min' }] },
		] }];
		assert.deepEqual(floatsToMinimize(windows, [a('open', 'l:open'), a('min', 'l:min'), a('tab')]).map((x) => x.name), ['open']);
		assert.deepEqual(floatsToMinimize([{ ...windows[0], focused_block_id: 'block:open' }], [a('open', 'l:open')]), []);
	});

	await check('rex events: a session view change is read as one, with no block', () => {
		const line = JSON.stringify({ type: 'session_event', payload: { session_id: 's', event: { type: 'session_view_changed', payload: { revision: 850 } } } });
		assert.deepEqual(parseRexEventLine(line), { block: '', name: 'session_view_changed' });
	});

	await check('the keeper: an opened float stays open while focused, is minimized when focus leaves, and the keeper stops with the last float', async () => {
		const { rex, deps } = setup();
		const { agent } = await startAgent(deps, rex.session, { ...base, name: 'k', wait: false }, undefined);
		const keeper = floatKeeper(deps, async () => rex.session, { debounceMs: 10 });
		keeper.ensure();
		await keeper.settled();
		const f = rex.floats.get(agent.layer!)!;
		assert.equal(f.state, 'minimized');
		f.state = 'normal'; rex.focus('window:caller', agent.block); // the user clicks its chip
		await abortableSleep(30); await keeper.settled();
		assert.equal(f.state, 'normal', 'left open while the user is in it');
		rex.focus('window:caller', 'block:caller'); // the user clicks back into the conversation
		await abortableSleep(30); await keeper.settled();
		assert.equal(f.state, 'minimized');
		assert.equal(rex.following, 1, 'one event stream while a float exists');
		await closeAgent(deps, agent);
		rex.focus('window:caller', 'block:caller');
		await abortableSleep(30); await keeper.settled();
		assert.equal(rex.following, 0, 'the keeper stops once no float is left');
	});

	await check('the keeper started with no floats stops after one look; Pi exiting stops it', async () => {
		const { rex, deps } = setup();
		const keeper = floatKeeper(deps, async () => rex.session, { debounceMs: 10 });
		keeper.ensure();
		await abortableSleep(30); await keeper.settled();
		assert.equal(rex.following, 0);
		await startAgent(deps, rex.session, { ...base, name: 'z', wait: false }, undefined);
		keeper.ensure();
		await abortableSleep(30); await keeper.settled();
		assert.equal(rex.following, 1);
		keeper.stop();
		assert.equal(rex.following, 0);
	});
} finally {
	rmSync(root, { recursive: true, force: true });
}
console.log(`${passed} float checks green; a fake Rex, not a live one`);
