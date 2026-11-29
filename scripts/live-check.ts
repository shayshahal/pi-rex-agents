// Live check against the real Rex and real agents: run from a terminal inside Rex.
//   node scripts/live-check.ts [cwd]
// Starts a Pi agent through `pi` on PATH (on Windows a .cmd shim, so its prompt goes in by paste) and a
// Claude Code agent (prompt on the command line), each in a background tab; waits for both, sends each
// a multi-line follow-up, reads the answers from their transcripts, and closes both tabs.
import assert from 'node:assert/strict';
import { abortableSleep, callerSession, closeAgent, listAgents, machineLauncher, promptAgent, startAgent, type Deps } from '../src/agents.ts';
import { rexCli } from '../src/rex-cli.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.REX_BLOCK) throw new Error('Run this inside a Rex terminal.');
const cwd = process.argv[2] ?? process.cwd();
const store = mkdtempSync(join(tmpdir(), 'rex-agents-live '));
const deps: Deps = {
	rex: rexCli, store, callerBlock: process.env.REX_BLOCK, sleep: abortableSleep, pollMs: 2000,
	launcher: (kind) => kind === 'pi' ? { argv: ['pi'], promptByArgv: process.platform !== 'win32' } : machineLauncher(kind),
};
const session = await callerSession(deps);
const tricky = 'it\'s "quoted" $HOME & 100% %PATH% <ok> `tick`';
const timeoutMs = 180_000;
try {
	const [pi, claude] = await Promise.all([
		startAgent(deps, session, { kind: 'pi', name: 'live-pi', cwd, model: 'openai/gpt-6.2-sol', prompt: `Reply with exactly this line and nothing else: ${tricky}`, wait: true, timeoutMs }),
		startAgent(deps, session, { kind: 'claude', name: 'live-claude', cwd, model: 'haiku', prompt: `Reply with exactly this line and nothing else: ${tricky}`, wait: true, timeoutMs }),
	]);
	for (const o of [pi, claude]) console.log(`${o.agent.name}: ${o.status.state}${o.note ? ` — ${o.note}` : ''}\n  answer: ${JSON.stringify(o.answer)}`);
	assert.equal(pi.answer, tricky, 'Pi got the prompt verbatim through paste');
	assert.equal(claude.answer, tricky, 'Claude got the prompt verbatim on its command line');
	assert.deepEqual((await listAgents(deps, session)).map((a) => a.name).sort(), ['live-claude', 'live-pi']);
	const follow = 'Second task, two lines.\nReply with exactly: LINE-ONE then a space then LINE-TWO';
	const [pi2, claude2] = await Promise.all([pi.agent, claude.agent].map((a) => promptAgent(deps, a, follow, { wait: true, timeoutMs })));
	for (const o of [pi2, claude2]) console.log(`${o.agent.name} follow-up: ${o.status.state}, answer ${JSON.stringify(o.answer)}`);
	assert.equal(pi2.answer, 'LINE-ONE LINE-TWO');
	assert.equal(claude2.answer, 'LINE-ONE LINE-TWO');
	console.log('live check green: two agents in background tabs, prompts verbatim, follow-ups, answers from transcripts');
} finally {
	for (const a of await listAgents(deps, session).catch(() => [])) await closeAgent(deps, a).catch(() => {});
	rmSync(store, { recursive: true, force: true });
}
