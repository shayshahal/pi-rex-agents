// Live check against the real Rex and real Pi: run from a terminal inside Rex.
//   node scripts/live-resume.ts [cwd]
// Starts a Pi agent as a float in this tab with closeWhenDone and a code word to remember, checks that
// it closed itself once it answered, then resumes it with a prompt asking for the word: the answer
// proves it reopened its own conversation. Closes it at the end.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortableSleep, callerSession, closeAgent, findClosed, listAgents, machineLauncher, resumeAgent, startAgent, type Deps } from '../src/agents.ts';
import { rexCli } from '../src/rex-cli.ts';

if (!process.env.REX_BLOCK) throw new Error('Run this inside a Rex terminal.');
const cwd = process.argv[2] ?? process.cwd();
const deps: Deps = { rex: rexCli, store: mkdtempSync(join(tmpdir(), 'rex-agents-resume ')), callerBlock: process.env.REX_BLOCK, sleep: abortableSleep, pollMs: 2000, launcher: machineLauncher };
const session = await callerSession(deps);
const model = 'opencode-go/mimo-v2.6-flash';
const word = `PELICAN-${Math.floor(Math.random() * 900 + 100)}`;
const timeoutMs = 180_000;
try {
	const first = await startAgent(deps, session, { name: 'live-resume', cwd, model, closeWhenDone: true, prompt: `Remember the code word ${word}. Reply only OK.`, wait: true, timeoutMs });
	assert.equal(first.closed, true, `closed itself when done (status ${first.status.state}, note ${first.note})`);
	assert.ok(first.agent.layer, 'started as a float by default');
	assert.deepEqual((await listAgents(deps, session)).map((a) => a.name), []);
	assert.ok(findClosed(deps, session, 'live-resume'));
	const again = await resumeAgent(deps, session, { name: 'live-resume', closeWhenDone: false, prompt: 'What code word did I give you? Reply with it only.', wait: true, timeoutMs });
	assert.equal(again.agent.sessionId, first.agent.sessionId);
	assert.match(again.answer ?? '', new RegExp(word), `remembers the word; answered ${JSON.stringify(again.answer)}`);
	assert.equal(again.closed, undefined, 'closeWhenDone:false on resume keeps it open');
	console.log(`live resume check green: closed itself when done, resumed with its conversation (${word})`);
} finally {
	for (const a of await listAgents(deps, session)) await closeAgent(deps, a).catch(() => {});
}
