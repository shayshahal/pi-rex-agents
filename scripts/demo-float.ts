// Hands-on demo: opens a Pi agent as a float in the caller's tab and keeps the float keeper running for
// a few minutes, so a person can click its chip and click away. Closes the float at the end.
//   REX_BLOCK=<pane> node scripts/demo-float.ts [minutes] [count] [first number]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortableSleep, callerSession, closeAgent, machineLauncher, startAgent, type Deps } from '../src/agents.ts';
import { floatKeeper } from '../src/float-keeper.ts';
import { rexCli } from '../src/rex-cli.ts';

if (!process.env.REX_BLOCK) throw new Error('Run this inside a Rex terminal.');
const minutes = Number(process.argv[2] ?? 4);
const store = mkdtempSync(join(tmpdir(), 'rex-agents-float-demo '));
const deps: Deps = { rex: rexCli, store, callerBlock: process.env.REX_BLOCK, launcher: machineLauncher, sleep: abortableSleep, pollMs: 2000 };
const session = await callerSession(deps);
const keeper = floatKeeper(deps, async () => session, { onError: (e) => console.error('keeper:', e) });
const count = Number(process.argv[3] ?? 1);
const first = Number(process.argv[4] ?? 1);
const agents = [];
for (let i = first; i < first + count; i++) {
	const name = count === 1 && first === 1 ? 'float-demo' : `float-demo-${i}`;
	agents.push((await startAgent(deps, session, { name, placement: 'float', cwd: process.cwd(), wait: false, timeoutMs: 60_000, onPlaced: () => keeper.ensure() })).agent);
}
console.log(`${agents.map((a) => a.name).join(', ')} open for ${minutes} min`);
try { await abortableSleep(minutes * 60_000); } finally {
	for (const agent of agents) await closeAgent(deps, agent).catch(() => {});
	keeper.stop();
	rmSync(store, { recursive: true, force: true });
	console.log('float-demo closed');
}
