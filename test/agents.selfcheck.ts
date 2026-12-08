// The agent layer against a fake Rex (test/fake-rex.ts) and real transcript files in a temp folder.
// Proves the lifecycle rules, prompt delivery and the list of agents; not a live Rex or a live agent
// (scripts/live-check.ts is that).
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	abortableSleep, agentArgv, closeAgent, findAgent, findClosed, listClosed, resumeAgent, interruptAgent, isSettled, listAgents, promptAgent, promptFitsArgv, resolveOnPath,
	shimScript, startAgent, statusOf, waitForAgent, type Deps, type Launch,
} from '../src/agents.ts';
import { FakeRex } from './fake-rex.ts';

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`  ok ${name}`); }

const root = mkdtempSync(join(tmpdir(), 'pi rex agents '));
const sessions = join(root, 'pi-sessions');
const sessionIdOf = (argv: readonly string[]) => argv[argv.indexOf('--session-id') + 1];
/** Appends an answer to the agent's transcript, in Pi's format. */
function answer(id: string, text: string) {
	const dir = join(sessions, 'C--work-app');
	mkdirSync(dir, { recursive: true });
	appendFileSync(join(dir, `2026-11-29T10-00-00-000Z_${id}.jsonl`), `${JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`);
}

const piLaunch: Launch = { argv: ['node.exe', 'C:/pi/dist/bundle/cli.js'], promptByArgv: true };
function setup(o: { launch?: Launch; callerBlock?: string } = {}) {
	const rex = new FakeRex();
	const store = mkdtempSync(join(root, 'store '));
	const deps: Deps = {
		rex, store, callerBlock: o.callerBlock ?? 'block:caller', sleep: abortableSleep, pollMs: 20,
		launcher: () => o.launch ?? piLaunch,
		transcriptRoot: sessions,
	};
	return { rex, deps, store };
}
const base = { cwd: 'C:/work/app', wait: true, timeoutMs: 3000, placement: 'tab' } as const;

try {
	await check('status comes from the root record of the agent\'s own app; anything else is starting', () => {
		assert.deepEqual(statusOf({ state: 'blocked', kind: 'question', app: 'pi', msg: 'Pick one' }), { state: 'blocked', kind: 'question', message: 'Pick one' });
		assert.equal(statusOf({ state: 'done', app: 'claude-code' }).state, 'starting');
		assert.equal(statusOf(null).state, 'starting');
		assert.equal(statusOf({ state: 'clear', app: 'pi' }).state, 'starting');
	});

	await check('settling: idle counts only after working; afterWorking ignores a stale done; until narrows', () => {
		assert.equal(isSettled({ state: 'idle' }, false), false); // Pi idle at startup, before its prompt
		assert.equal(isSettled({ state: 'idle' }, true), true); // interrupted after working
		for (const state of ['done', 'blocked', 'error', 'exited'] as const) assert.equal(isSettled({ state }, false), true);
		assert.equal(isSettled({ state: 'done' }, false, { afterWorking: true }), false);
		assert.equal(isSettled({ state: 'exited' }, false, { afterWorking: true }), true);
		assert.equal(isSettled({ state: 'done' }, true, { until: ['blocked'] }), false);
	});

	await check('argv: Pi runs through its own entry with session id and name; the prompt is the last item, verbatim', () => {
		const p = 'it\'s "quoted" $HOME & 100% %PATH% <ok> `tick`\nline two';
		const argv = agentArgv(piLaunch, { name: 'rev', sessionId: 'S', model: 'm', extraArgs: ['--thinking', 'high'], prompt: p });
		assert.deepEqual(argv, ['node.exe', 'C:/pi/dist/bundle/cli.js', '--session-id', 'S', '--name', 'rev', '--model', 'm', '--thinking', 'high', p]);
		assert.equal(promptFitsArgv('-rf', piLaunch), false); // would be read as a flag
		assert.equal(promptFitsArgv('@notes.md please', piLaunch), false); // would be read as a file
		assert.equal(promptFitsArgv('fine', { argv: ['pi.cmd'], promptByArgv: false }), false); // cmd would expand %VARS%
	});

	await check('PATH lookup on Windows follows PATHEXT and skips extensionless scripts', () => {
		const a = mkdtempSync(join(root, 'path a ')); const b = mkdtempSync(join(root, 'path b '));
		writeFileSync(join(a, 'pi'), '#!/bin/sh'); writeFileSync(join(a, 'pi.cmd'), '@echo off'); writeFileSync(join(b, 'pi.exe'), '');
		const env = { PATH: [a, b].join(process.platform === 'win32' ? ';' : ':'), PATHEXT: '.COM;.EXE;.BAT;.CMD' };
		assert.equal(resolveOnPath('pi', env, 'win32')?.toLowerCase(), join(a, 'pi.cmd').toLowerCase());
		assert.equal(resolveOnPath('nope', env, 'win32'), null);
	});

	await check('the script behind a Windows node shim: pnpm (%~dp0) and npm (%dp0%) layouts', () => {
		const pnpm = String.raw`@IF EXIST "%~dp0\node.exe" (` + '\r\n' + String.raw`  "%~dp0\node.exe"  "%~dp0\..\global\v11\1080c\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js" %*` + '\r\n)';
		assert.equal(shimScript(join('C:', 'pnpm', 'bin', 'pi.CMD'), pnpm), join('C:', 'pnpm', 'bin', '..', 'global', 'v11', '1080c', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js'));
		const npm = String.raw`"%_prog%"  "%dp0%\node_modules\pi\dist\cli.js" %*`;
		assert.equal(shimScript(join('C:', 'npm', 'pi.cmd'), npm), join('C:', 'npm', 'node_modules', 'pi', 'dist', 'cli.js'));
		assert.equal(shimScript('C:/x/pi.cmd', '@echo off\r\necho hi'), null);
	});

	await check('start: an agent that fails to launch comes back exited with the end of its tab, even with no exit event', async () => {
		const { rex, deps } = setup();
		rex.onCreate = () => [{ after: 10, fail: { code: 1, quiet: true, screen: "node:internal/modules/cjs/loader:1607\n  throw err;\nError: Cannot find module 'C:\old\cli.js'\n  code: 'MODULE_NOT_FOUND'" } }];
		const o = await startAgent(deps, rex.session, { ...base, name: 'broken', prompt: 'hi', timeoutMs: 2000 }, undefined);
		assert.deepEqual([o.status.state, o.status.message, o.timedOut], ['exited', 'exit code 1', false]);
		assert.match(o.note!, /exited before it answered[\s\S]*Cannot find module/);
	});

	await check('start: a background tab agent:<name> in the session and cwd; waits for done and returns the answer', async () => {
		const { rex, deps, store } = setup();
		rex.onCreate = (_b, argv) => [{ after: 10, record: { state: 'working' } }, { after: 40, run: () => answer(sessionIdOf(argv), 'LGTM'), record: { state: 'done' } }];
		const o = await startAgent(deps, rex.session, { ...base, name: 'rev', prompt: 'Review the diff' }, undefined);
		assert.equal(o.status.state, 'done'); assert.equal(o.answer, 'LGTM'); assert.equal(o.timedOut, false);
		const call = rex.calls.find((c) => c[0] === 'window')!;
		assert.deepEqual(call.slice(0, 10), ['window', 'new', 'agent:rev', '-s', 'session:test', '-c', 'C:/work/app', '--focus=false', '--json', '--']);
		assert.equal(call.at(-1), 'Review the diff');
		assert.equal(readdirSync(store).length, 1);
		assert.equal(rex.following, 0, 'the event stream is closed after the wait');
	});

	await check('start: an agent that stops for the user comes back blocked with its message, and no answer', async () => {
		const { rex, deps } = setup();
		rex.onCreate = () => [{ after: 10, record: { state: 'blocked', kind: 'question', msg: 'Which file?' } }];
		const o = await startAgent(deps, rex.session, { ...base, name: 'cl', prompt: 'hi' }, undefined);
		assert.deepEqual([o.status.state, o.status.message, o.answer], ['blocked', 'Which file?', undefined]);
		assert.match(o.note!, /answer it in the agent's tab/);
	});

	await check('start: idle before the agent works does not settle; done after it does', async () => {
		const { rex, deps } = setup();
		rex.onCreate = (_b, argv) => [{ after: 5, record: { state: 'idle' } }, { after: 40, record: { state: 'working' } }, { after: 70, run: () => answer(sessionIdOf(argv), 'ok'), record: { state: 'done' } }];
		const o = await startAgent(deps, rex.session, { ...base, name: 'cl', prompt: 'hi' }, undefined);
		assert.deepEqual([o.status.state, o.answer], ['done', 'ok']);
	});

	await check('start without a safe argv: waits for the UI, then pastes the prompt (bracketed) and presses Enter', async () => {
		const { rex, deps } = setup({ launch: { argv: ['pi.cmd'], promptByArgv: false } });
		rex.onCreate = () => [{ after: 10, record: { state: 'idle' } }];
		rex.onEnter = (_b, argv) => [{ after: 10, record: { state: 'working' } }, { after: 30, run: () => answer(sessionIdOf(argv), 'pasted ok'), record: { state: 'done' } }];
		const o = await startAgent(deps, rex.session, { ...base, name: 'p', prompt: 'line 1\r\nline 2 \x1b[201~ end' }, undefined);
		assert.deepEqual(rex.sends.map((s) => s.input), ['\x1b[200~line 1\nline 2 [201~ end\x1b[201~', '\r']);
		assert.equal(rex.windows.get('window:1')!.argv.includes('line 1'), false);
		assert.equal(o.answer, 'pasted ok');
	});

	await check('prompt: a stale done is ignored until the agent works again, then the new answer is returned', async () => {
		const { rex, deps } = setup();
		rex.onCreate = (_b, argv) => [{ after: 5, run: () => answer(sessionIdOf(argv), 'first'), record: { state: 'done' } }];
		const { agent } = await startAgent(deps, rex.session, { ...base, name: 'a', wait: false }, undefined);
		await abortableSleep(30);
		rex.onEnter = (_b, argv) => [{ after: 30, record: { state: 'working' } }, { after: 60, run: () => answer(sessionIdOf(argv), 'second'), record: { state: 'done' } }];
		const o = await promptAgent(deps, agent, 'again', { wait: true, timeoutMs: 3000 });
		assert.equal(o.answer, 'second');
	});

	await check('prompt: a run fast enough to show no working state, with the event stream silent, still settles', async () => {
		const { rex, deps } = setup();
		rex.onCreate = () => [{ after: 5, record: { state: 'idle' } }];
		const { agent } = await startAgent(deps, rex.session, { ...base, name: 'f', wait: false }, undefined);
		await abortableSleep(20);
		rex.dropEvents = true;
		rex.onEnter = (_b, argv) => [{ after: 1, run: () => answer(sessionIdOf(argv), 'quick'), record: { state: 'done' } }];
		const o = await promptAgent(deps, agent, 'fast', { wait: true, timeoutMs: 3000 });
		assert.deepEqual([o.status.state, o.answer], ['done', 'quick']);
	});

	await check('prompt: done re-reported without a new answer (Pi renaming its session) does not settle; the real run does', async () => {
		const { rex, deps } = setup();
		rex.onCreate = (_b, argv) => [{ after: 5, run: () => answer(sessionIdOf(argv), 'first'), record: { state: 'done' } }];
		const { agent } = await startAgent(deps, rex.session, { ...base, name: 'rn', wait: false }, undefined);
		await abortableSleep(30);
		let finished = false;
		rex.onEnter = (_b, argv) => [
			{ after: 5, record: { state: 'done', msg: 'renamed session' } },
			{ after: 60, record: { state: 'working' } },
			{ after: 90, run: () => answer(sessionIdOf(argv), 'second') }, // the answer lands while it still works
			{ after: 200, run: () => { finished = true; }, record: { state: 'done' } },
		];
		const o = await promptAgent(deps, agent, 'again', { wait: true, timeoutMs: 3000 });
		assert.equal(finished, true, 'returned only once the run reported done');
		assert.deepEqual([o.answer, o.status.message], ['second', undefined]);
	});

	await check('prompt: an agent that reports done before its transcript has the answer still returns the new answer', async () => {
		const { rex, deps } = setup();
		rex.onCreate = (_b, argv) => [{ after: 5, run: () => answer(sessionIdOf(argv), 'first'), record: { state: 'done' } }];
		const { agent } = await startAgent(deps, rex.session, { ...base, name: 'lag', wait: false }, undefined);
		await abortableSleep(30);
		rex.onEnter = (_b, argv) => [{ after: 5, record: { state: 'working' } }, { after: 20, record: { state: 'done' } }, { after: 400, run: () => answer(sessionIdOf(argv), 'late') }];
		const o = await promptAgent(deps, agent, 'again', { wait: true, timeoutMs: 3000 });
		assert.deepEqual([o.answer, o.note], ['late', undefined]);
	});

	await check('prompt: refused while working or waiting on the user; an ignored prompt is an error, not a hang', async () => {
		const { rex, deps } = setup();
		const { agent } = await startAgent(deps, rex.session, { ...base, name: 'w', wait: false }, undefined);
		rex.report(agent.block, { state: 'working' });
		await assert.rejects(promptAgent(deps, agent, 'x', { wait: true, timeoutMs: 1000 }), /still working/);
		rex.report(agent.block, { state: 'blocked', kind: 'question', msg: 'Which file?' });
		await assert.rejects(promptAgent(deps, agent, 'x', { wait: true, timeoutMs: 1000 }), /waiting on the user \(Which file\?\)/);
		rex.report(agent.block, { state: 'idle' });
		await assert.rejects(promptAgent(deps, agent, 'x', { wait: true, timeoutMs: 1000, acceptMs: 100 }), /did not start working/);
	});

	await check('wait: wf\'s child record is ignored; an exit ends the wait; a timeout says so', async () => {
		const { rex, deps } = setup();
		const { agent } = await startAgent(deps, rex.session, { ...base, name: 'x', wait: false }, undefined);
		rex.report(agent.block, { state: 'working' });
		rex.emit({ block: agent.block, name: 'program_status_changed', recordId: 'wf', record: { id: 'wf', state: 'blocked', app: 'wf' } });
		const timed = await waitForAgent(deps, agent, { timeoutMs: 80 });
		assert.deepEqual([timed.status.state, timed.timedOut], ['working', true]);
		setTimeout(() => { rex.status.delete(agent.block); rex.emit({ block: agent.block, name: 'child_exited' }); }, 20);
		const ended = await waitForAgent(deps, agent, { timeoutMs: 2000 });
		assert.deepEqual([ended.status.state, ended.timedOut], ['exited', false]);
	});

	await check('wait: an aborted tool call stops the wait and closes the event stream', async () => {
		const { rex, deps } = setup();
		const { agent } = await startAgent(deps, rex.session, { ...base, name: 'ab', wait: false }, undefined);
		rex.report(agent.block, { state: 'working' });
		const ac = new AbortController();
		setTimeout(() => ac.abort(new Error('user pressed Escape')), 30);
		await assert.rejects(waitForAgent(deps, agent, { timeoutMs: 5000 }, ac.signal), /Escape/);
		assert.equal(rex.following, 0);
	});

	await check('list: an answer with no tabs at all is an error, and every record is kept', async () => {
		const { rex, deps, store } = setup();
		await startAgent(deps, rex.session, { ...base, name: 'kept', wait: false }, undefined);
		rex.inspectEmpty = true;
		await assert.rejects(listAgents(deps, rex.session), /returned no tabs/);
		assert.equal(readdirSync(store).length, 1);
		rex.inspectEmpty = false;
		assert.deepEqual((await listAgents(deps, rex.session)).map((a) => a.name), ['kept']);
	});

	await check('prompt: a failed send reports the send error and stops the wait and its event stream at once', async () => {
		const { rex, deps } = setup();
		rex.onCreate = () => [{ after: 5, record: { state: 'idle' } }];
		const { agent } = await startAgent(deps, rex.session, { ...base, name: 'sendfail', wait: false }, undefined);
		await abortableSleep(20);
		let unhandled: unknown = null;
		const onUnhandled = (e: unknown) => { unhandled = e; };
		process.on('unhandledRejection', onUnhandled);
		rex.failSend = 'rex send failed (1): block not found';
		const started = Date.now();
		await assert.rejects(promptAgent(deps, agent, 'x', { wait: true, timeoutMs: 60_000 }), /rex send failed/);
		assert.ok(Date.now() - started < 1000, 'returned at once, not at the wait timeout');
		assert.equal(rex.following, 0, 'the event stream is closed');
		await abortableSleep(50);
		process.off('unhandledRejection', onUnhandled);
		assert.equal(unhandled, null);
	});

	await check('closeWhenDone closes an agent that finished with an answer, and keeps it for resume; a blocked one stays open', async () => {
		const { rex, deps } = setup();
		rex.onCreate = (_b, argv) => [{ after: 10, record: { state: 'working' } }, { after: 40, run: () => answer(sessionIdOf(argv), 'all done'), record: { state: 'done' } }];
		const o = await startAgent(deps, rex.session, { ...base, name: 'cwd1', prompt: 'go', closeWhenDone: true, model: 'm', extraArgs: ['--thinking', 'high'] }, undefined);
		assert.deepEqual([o.answer, o.closed], ['all done', true]);
		assert.equal(rex.windows.has(o.agent.window), false, 'its tab is closed');
		assert.deepEqual((await listAgents(deps, rex.session)).map((a) => a.name), []);
		const c = findClosed(deps, rex.session, 'cwd1')!;
		assert.deepEqual([c.sessionId, c.cwd, c.model, c.extraArgs, c.closeWhenDone], [o.agent.sessionId, 'C:/work/app', 'm', ['--thinking', 'high'], true]);
		rex.onCreate = () => [{ after: 10, record: { state: 'working' } }, { after: 30, record: { state: 'blocked', msg: 'Pick one' } }];
		const b = await startAgent(deps, rex.session, { ...base, name: 'cwd2', prompt: 'go', closeWhenDone: true }, undefined);
		assert.equal(b.status.state, 'blocked');
		assert.equal(b.closed, undefined);
		assert.equal(rex.windows.has(b.agent.window), true, 'a blocked agent stays open');
	});

	await check('closeWhenDone keeps open an agent that waits on the person in the Inbox, and takes its answers as the next run\'s start', async () => {
		const { rex, deps: plain } = setup();
		const asked: string[] = [];
		let waits: { questions: number; actions: number; threads: number } | null = { questions: 1, actions: 0, threads: 1 };
		const deps: Deps = { ...plain, inbox: async (a) => { asked.push(`${a.sessionId}@${a.cwd}`); return waits; } };
		rex.onCreate = (_b, argv) => [{ after: 10, record: { state: 'working' } }, { after: 40, run: () => answer(sessionIdOf(argv), 'asked in the Inbox'), record: { state: 'done' } }];
		const o = await startAgent(deps, rex.session, { ...base, name: 'ask', prompt: 'go', closeWhenDone: true }, undefined);
		assert.deepEqual([o.answer, o.closed, o.keptForInbox], ['asked in the Inbox', undefined, { questions: 1, actions: 0, threads: 1 }]);
		assert.match(o.note!, /Kept it open \(closeWhenDone\): it waits on the person, with 1 question in 1 Plannotator Inbox thread/);
		assert.deepEqual(asked, [`${o.agent.sessionId}@C:/work/app`]);
		assert.equal(rex.windows.has(o.agent.window), true, 'still open, so the reply can wake it');
		const live = await findAgent(deps, rex.session, 'ask');
		assert.equal(live.answersAtPrompt, 1, 'the next run starts after the answer it just gave');
		// Nothing open (answered), or the Inbox cannot tell: it closes as before.
		waits = { questions: 0, actions: 0, threads: 0 };
		rex.onCreate = (_b, argv) => [{ after: 10, record: { state: 'working' } }, { after: 40, run: () => answer(sessionIdOf(argv), 'done'), record: { state: 'done' } }];
		assert.equal((await startAgent(deps, rex.session, { ...base, name: 'ans', prompt: 'go', closeWhenDone: true }, undefined)).closed, true);
		waits = null;
		assert.equal((await startAgent(deps, rex.session, { ...base, name: 'unk', prompt: 'go', closeWhenDone: true }, undefined)).closed, true);
		const throws: Deps = { ...plain, inbox: async () => { throw new Error('inbox down'); } };
		assert.equal((await startAgent(throws, rex.session, { ...base, name: 'thr', prompt: 'go', closeWhenDone: true }, undefined)).closed, true);
		// Without closeWhenDone the Inbox is not asked at all.
		asked.length = 0;
		await startAgent(deps, rex.session, { ...base, name: 'opn', prompt: 'go' }, undefined);
		assert.deepEqual(asked, []);
	});

	await check('resume reopens a closed agent with its Pi session, folder, model and arguments, and reads only the new answer', async () => {
		const { rex, deps } = setup();
		rex.onCreate = (_b, argv) => [{ after: 10, record: { state: 'working' } }, { after: 40, run: () => answer(sessionIdOf(argv), 'first'), record: { state: 'done' } }];
		const { agent } = await startAgent(deps, rex.session, { ...base, name: 'res', prompt: 'go', model: 'm' }, undefined);
		await closeAgent(deps, agent);
		await assert.rejects(resumeAgent(deps, rex.session, { name: 'nope', wait: true, timeoutMs: 3000 }), /No closed agent named nope/);
		const argvs: string[][] = [];
		rex.onCreate = (_b, argv) => { argvs.push([...argv]); return [{ after: 10, record: { state: 'working' } }, { after: 40, run: () => answer(sessionIdOf(argv), 'second'), record: { state: 'done' } }]; };
		const o = await resumeAgent(deps, rex.session, { name: 'res', prompt: 'again', wait: true, timeoutMs: 3000, placement: 'tab' }, undefined);
		assert.equal(o.answer, 'second');
		assert.equal(sessionIdOf(argvs[0]), agent.sessionId, 'the same Pi session');
		assert.deepEqual(argvs[0].slice(argvs[0].indexOf('--model'), argvs[0].indexOf('--model') + 2), ['--model', 'm']);
		assert.equal(o.agent.cwd, 'C:/work/app');
		assert.equal(findClosed(deps, rex.session, 'res'), null, 'open again, so no longer listed as closed');
		await assert.rejects(resumeAgent(deps, rex.session, { name: 'res', wait: false, timeoutMs: 3000 }), /still open/);
		await closeAgent(deps, o.agent);
		await startAgent(deps, rex.session, { ...base, name: 'res', wait: false }, undefined);
		assert.equal(findClosed(deps, rex.session, 'res'), null, 'a new agent of the same name replaces the closed one');
	});

	await check('list: names are unique per session; closed and renamed tabs drop out; close and interrupt guard the caller', async () => {
		const { rex, deps, store } = setup();
		const { agent: one } = await startAgent(deps, rex.session, { ...base, name: 'one', wait: false }, undefined);
		const { agent: two } = await startAgent(deps, rex.session, { ...base, name: 'two', wait: false }, undefined);
		await assert.rejects(startAgent(deps, rex.session, { ...base, name: 'one', wait: false }, undefined), /already exists/);
		await assert.rejects(startAgent(deps, rex.session, { ...base, name: 'Bad Name', wait: false }, undefined), /lowercase/);
		assert.deepEqual((await listAgents(deps, rex.session)).map((a) => a.name).sort(), ['one', 'two']);
		rex.windows.get(two.window)!.label = 'renamed';
		assert.deepEqual((await listAgents(deps, rex.session)).map((a) => a.name), ['one']);
		await interruptAgent(deps, one);
		assert.deepEqual(rex.keys, [{ block: one.block, keys: ['escape'] }]);
		await closeAgent(deps, one);
		assert.equal(rex.windows.has(one.window), false);
		await assert.rejects(findAgent(deps, rex.session, 'one'), /one is closed: .*resume one reopens it/);
		rex.windows.delete(two.window);
		await listAgents(deps, rex.session);
		assert.deepEqual(readdirSync(store).filter((f) => f.endsWith('.json')), [], 'records of closed tabs are removed');
		assert.deepEqual(listClosed(deps, rex.session).map((c) => c.name).sort(), ['one', 'two'], 'and kept for resume');
		const self = setup({ callerBlock: 'block:1' });
		const { agent: me } = await startAgent(self.deps, self.rex.session, { ...base, name: 'me', wait: false }, undefined);
		await assert.rejects(closeAgent(self.deps, me), /Refusing/);
		await assert.rejects(interruptAgent(self.deps, me), /Refusing/);
	});
} finally {
	rmSync(root, { recursive: true, force: true });
}
assert.equal(existsSync(root), false);
console.log(`${passed} agent checks green; a fake Rex, not a live one`);
