// Live check against the real Rex: run from a terminal inside Rex.
//   node scripts/live-float-focus.ts
// Opens a Pi agent as a float in this tab and runs the float keeper. Then it does what a user does with
// clicks: it opens the float with focus (as clicking its chip does), focuses this pane again, and checks
// that the keeper minimized the float. Closes the float at the end.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortableSleep, callerSession, closeAgent, machineLauncher, startAgent, type Deps } from '../src/agents.ts';
import { floatKeeper } from '../src/float-keeper.ts';
import { rexCli } from '../src/rex-cli.ts';

if (!process.env.REX_BLOCK) throw new Error('Run this inside a Rex terminal.');
const me = process.env.REX_BLOCK;
const store = mkdtempSync(join(tmpdir(), 'rex-agents-float-live '));
const deps: Deps = { rex: rexCli, store, callerBlock: me, launcher: machineLauncher, sleep: abortableSleep, pollMs: 2000 };
const session = await callerSession(deps);
const keeper = floatKeeper(deps, async () => session, { onError: (e) => console.error('keeper:', e) });
type View = { windows: { window_id: string; focused_block_id?: string; layers?: { layer_id: string; state?: string | null }[] }[] };
const layerState = async (layer: string) => {
	const view = await rexCli.json(['session', 'inspect', session, '--json']) as View;
	return view.windows.flatMap((w) => w.layers ?? []).find((l) => l.layer_id === layer)?.state ?? 'normal';
};
const setLayer = (layer: string, state: string, focus: boolean) =>
	rexCli.json(['api', 'call', 'session.set_layer_state', JSON.stringify({ session_id: session, layer_id: layer, state, focus })]);
try {
	const { agent } = await startAgent(deps, session, { name: 'live-float-focus', placement: 'float', cwd: process.cwd(), wait: false, timeoutMs: 60_000, onPlaced: () => keeper.ensure() });
	await abortableSleep(1500); await keeper.settled();
	console.log(`opened: ${await layerState(agent.layer!)}`);
	assert.equal(await layerState(agent.layer!), 'minimized');

	await setLayer(agent.layer!, 'normal', true); // clicking its chip
	await abortableSleep(1500); await keeper.settled();
	console.log(`after opening it with focus: ${await layerState(agent.layer!)}`);
	assert.equal(await layerState(agent.layer!), 'normal', 'stays open while focused');

	await rexCli.run(['focus', me]); // clicking back into this pane
	await abortableSleep(1500); await keeper.settled();
	console.log(`after focusing this pane: ${await layerState(agent.layer!)}`);
	assert.equal(await layerState(agent.layer!), 'minimized', 'minimized once focus left it');

	await closeAgent(deps, agent);
	await abortableSleep(1500); await keeper.settled();
	console.log('live float focus check green: open while focused, minimized when focus leaves, closed');
} finally {
	keeper.stop();
	rmSync(store, { recursive: true, force: true });
}
