// Live check against the real Rex and real Pi: run from a terminal inside Rex.
//   node scripts/live-check.ts [cwd]
// Starts two Pi agents in background tabs, one per way a prompt gets in: `pi` on PATH (on Windows a
// .cmd shim, so its prompt is pasted once the UI is up) and the machine launcher (`node <cli.js>`, the
// prompt on the command line). Waits for both, sends each a multi-line follow-up, reads the answers
// from their transcripts, and closes both tabs.
import assert from 'node:assert/strict';
import { abortableSleep, callerSession, closeAgent, listAgents, machineLauncher, promptAgent, startAgent, type Deps } from '../src/agents.ts';
import { rexCli } from '../src/rex-cli.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.REX_BLOCK) throw new Error('Run this inside a Rex terminal.');
const cwd = process.argv[2] ?? process.cwd();
const store = mkdtempSync(join(tmpdir(), 'rex-agents-live '));
const base = { rex: rexCli, store, callerBlock: process.env.REX_BLOCK, sleep: abortableSleep, pollMs: 2000 };
const pasted: Deps = { ...base, launcher: () => ({ argv: ['pi'], promptByArgv: process.platform !== 'win32' }) };
const onArgv: Deps = { ...base, launcher: machineLauncher };
const session = await callerSession(onArgv);
const tricky = 'it\'s "quoted" $HOME & 100% %PATH% <ok> `tick`';
const timeoutMs = 180_000;
const model = 'openai/gpt-6.2-sol';
try {
	const [viaPaste, viaArgv] = await Promise.all([
		startAgent(pasted, session, { name: 'live-paste', cwd, model, prompt: `Reply with exactly this line and nothing else: ${tricky}`, wait: true, timeoutMs }),
		startAgent(onArgv, session, { name: 'live-argv', cwd, model, prompt: `Reply with exactly this line and nothing else: ${tricky}`, wait: true, timeoutMs }),
	]);
	for (const o of [viaPaste, viaArgv]) console.log(`${o.agent.name}: ${o.status.state}${o.note ? ` — ${o.note}` : ''}\n  answer: ${JSON.stringify(o.answer)}`);
	assert.equal(viaPaste.answer, tricky, 'the pasted prompt arrived verbatim');
	assert.equal(viaArgv.answer, tricky, 'the prompt on the command line arrived verbatim');
	assert.deepEqual((await listAgents(onArgv, session)).map((a) => a.name).sort(), ['live-argv', 'live-paste']);
	const follow = 'Second task, two lines.\nReply with exactly: LINE-ONE then a space then LINE-TWO';
	const again = await Promise.all([viaPaste.agent, viaArgv.agent].map((a) => promptAgent(onArgv, a, follow, { wait: true, timeoutMs })));
	for (const o of again) console.log(`${o.agent.name} follow-up: ${o.status.state}, answer ${JSON.stringify(o.answer)}`);
	for (const o of again) assert.equal(o.answer, 'LINE-ONE LINE-TWO');
	console.log('live check green: two Pi agents in background tabs, both prompt paths verbatim, follow-ups, answers from transcripts');
} finally {
	for (const a of await listAgents(onArgv, session).catch(() => [])) await closeAgent(onArgv, a).catch(() => {});
	rmSync(store, { recursive: true, force: true });
}
