// Pi agents in their own Rex tabs: start, prompt, wait, read, interrupt, close.
//
// Rex has no idea what an agent is, so this module keeps its own list: each agent is a background tab
// labelled `agent:<name>` in the caller's Rex session, plus a small record file (session id) next to
// it. An agent's lifecycle is the root Program Status record (OSC 7501) Pi reports itself; extra
// records (wf's round badge, id=wf) are ignored. Pi only: Shay does not want subagents to open other
// harnesses (2026-11-29), so no other program can be started from here.
//
// Measured on Windows, 2026-11-29 (spike in the "rex subagents" Inbox thread):
//   - Pi: idle at startup without a prompt, then working → done; aborted → idle.
//   - A prompt on the command line arrives intact for Pi's node entry, but NOT through pi.CMD, where
//     cmd expands %VARS%; so Pi starts as `node <cli.js>`.
//   - A pasted (bracketed) multi-line follow-up arrives as typed.
//
// An agent can also be a minimized floating window in the caller's own tab (placement 'float'), which
// Rex shows as a chip in that tab's corner. Measured 2026-11-30: session.new_layer passes the argv
// through untouched (quotes, %VARS%), keeps focus where it was with focus:false, and minimizes with
// set_layer_state. A float has no tab of its own, so it is found by its block id, not by a label: the
// pane-label extension in the agent relabels its pane to `<project> · <name>`.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { describeWait, waitsOnPerson, type InboxPort, type InboxWait } from './inbox.ts';
import type { RexBlockEvent, RexPort, StatusRecord } from './rex-cli.ts';
import { readAnswer } from './transcripts.ts';

export const AGENT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
export const TAB_PREFIX = 'agent:';
/** The `app` Pi reports; a root record from another program is not the agent's. */
export const AGENT_APP = 'pi';

export type AgentRecord = {
	readonly name: string;
	readonly sessionId: string;
	readonly window: string;
	readonly block: string;
	readonly rexSession: string;
	readonly cwd: string;
	readonly startedAt: string;
	/** The floating layer holding the agent, for placement 'float'; `window` is then the caller's tab. */
	readonly layer?: string;
	/** How many answers its transcript held when it was last prompted (0 at start), so a watch can tell
	 * this prompt's answer from the previous one. Absent in records written before watch existed. */
	readonly answersAtPrompt?: number;
	/** Close the agent once its parent sees it finish with a new answer (start/prompt with wait, wait, watch). */
	readonly closeWhenDone?: boolean;
	/** What it was started with, so resume reopens it the same way. */
	readonly model?: string;
	readonly extraArgs?: readonly string[];
};

/** A closed agent that resume can reopen: its Pi session (transcript) and how it was started. */
export type ClosedAgent = Pick<AgentRecord, 'name' | 'sessionId' | 'rexSession' | 'cwd' | 'startedAt' | 'closeWhenDone' | 'model' | 'extraArgs'> & { readonly closedAt: string };

export type AgentState = 'working' | 'blocked' | 'done' | 'idle' | 'error' | 'starting' | 'exited';
export type AgentStatus = { readonly state: AgentState; readonly kind?: string; readonly message?: string };
export type Settled = { readonly status: AgentStatus; readonly timedOut: boolean };

export type Placement = 'tab' | 'float';
/** Where a floating agent sits in the caller's tab while it is not minimized: the right half, near the top. */
const FLOAT_BOUNDS = [0.5, 0.05, 0.48, 0.6] as const;

export type Launch = { readonly argv: readonly string[]; readonly promptByArgv: boolean };

export type Deps = {
	readonly rex: RexPort;
	/** Directory holding one record file per agent tab. */
	readonly store: string;
	/** The block this Pi runs in (REX_BLOCK); never closed or interrupted. */
	readonly callerBlock: string | undefined;
	/** How to start Pi on this machine. */
	readonly launcher: () => Launch;
	readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** How often a wait re-reads the status, in case the event stream missed a change. */
	readonly pollMs: number;
	/** Where Pi's transcripts live; undefined uses Pi's default. */
	readonly transcriptRoot?: string;
	/** What an agent still waits on in the Plannotator Inbox; closeWhenDone keeps such an agent open.
	 * Undefined: nothing is checked, and a finished agent closes. */
	readonly inbox?: InboxPort;
};

export const defaultStore = () => join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'), 'rex-agents');

export const abortableSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
	if (signal?.aborted) return reject(signal.reason);
	const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
	const onAbort = () => { clearTimeout(t); reject(signal?.reason); };
	signal?.addEventListener('abort', onAbort, { once: true });
});

// ── launching ───────────────────────────────────────────────────────────────────────────────────

/** The first file `command` resolves to on PATH, with Windows' PATHEXT order; null when absent. */
export function resolveOnPath(command: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
	const exts = platform === 'win32' ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : [''];
	for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
		for (const ext of exts) {
			const file = join(dir, command + ext);
			// On Windows an extensionless file (a shell script for Git Bash) is not what CreateProcess runs.
			if (platform === 'win32' && ext === '') continue;
			if (existsSync(file)) return file;
		}
	}
	return null;
}

/** Pure: a prompt can ride on the command line unless a batch shim would re-parse it, or it looks like a flag or @file. */
export const promptFitsArgv = (prompt: string, launch: Launch) => launch.promptByArgv && !/^[-@]/.test(prompt);

/** Pure: the script a Windows node shim (`pi.CMD` from pnpm or npm) runs, from the shim's text; null when
 * it is not one. Both write the script as "%~dp0\…\cli.js" (pnpm) or "%dp0%\…" (npm). */
export function shimScript(shimFile: string, text: string): string | null {
	const m = /"%~?dp0%?\\([^"]+\.(?:c|m)?js)"/i.exec(text);
	return m ? join(dirname(shimFile), m[1]) : null;
}

/** How this machine starts Pi: as `node <its cli.js>`, never through `pi.CMD`, whose cmd parsing
 * expands %VARS% in a prompt. The script comes from the `pi` on PATH, so an agent runs the Pi installed
 * now: the running Pi's own entry (process.argv[1]) is gone once Pi updates (seen 2026-11-29:
 * MODULE_NOT_FOUND for the old pnpm folder), so it is only the fallback. */
export function machineLauncher(): Launch {
	const shim = process.platform === 'win32' ? resolveOnPath('pi') : null;
	const fromShim = shim && /\.cmd$/i.test(shim) ? shimScript(shim, readFileSync(shim, 'utf8')) : null;
	const entry = [fromShim, process.argv[1]].find((f) => f && /cli\.(c|m)?js$/.test(f) && existsSync(f));
	if (entry) return { argv: [process.execPath, entry], promptByArgv: true };
	return { argv: ['pi'], promptByArgv: process.platform !== 'win32' };
}

/** Pure: the command line that starts an agent. */
export function agentArgv(launch: Launch, o: { name: string; sessionId: string; model?: string; extraArgs?: readonly string[]; prompt?: string }): string[] {
	const model = o.model ? ['--model', o.model] : [];
	return [...launch.argv, '--session-id', o.sessionId, '--name', o.name, ...model, ...(o.extraArgs ?? []), ...(o.prompt !== undefined ? [o.prompt] : [])];
}

// ── status ──────────────────────────────────────────────────────────────────────────────────────

/** Pure: the agent's lifecycle from its root Program Status record. */
export function statusOf(record: StatusRecord | null | undefined): AgentStatus {
	if (!record || (record.app && record.app !== AGENT_APP)) return { state: 'starting' };
	const state = (['working', 'blocked', 'done', 'idle', 'error'] as const).find((s) => s === record.state);
	if (!state) return { state: 'starting' };
	return { state, ...(record.kind ? { kind: record.kind } : {}), ...(record.msg ? { message: record.msg } : {}) };
}

/** Pure: whether a wait is over. Without `until`, done/blocked/error settle at once, and idle only after
 * the agent was seen working (Pi is idle at startup, before its prompt arrives). With `afterWorking`, no
 * state counts until the agent was seen working, so a stale `done` from the last run is ignored. */
export function isSettled(status: AgentStatus, seenWorking: boolean, o: { until?: readonly AgentState[]; afterWorking?: boolean } = {}): boolean {
	if (status.state === 'exited') return true;
	if (o.afterWorking && !seenWorking) return false;
	if (o.until?.length) return o.until.includes(status.state);
	return status.state === 'done' || status.state === 'blocked' || status.state === 'error' || (status.state === 'idle' && seenWorking);
}

async function readRoot(deps: Deps, block: string): Promise<StatusRecord | null | 'gone'> {
	try {
		const out = await deps.rex.json(['block', 'call', 'program_status', '-b', block]) as { records?: StatusRecord[] } | null;
		return out?.records?.find((r) => r.id == null || r.id === '') ?? null;
	} catch (e) {
		if (/not found|no such|unknown block/i.test(String(e))) return 'gone';
		throw e;
	}
}

/** The agent's status. Without a record of its own, the tab's process decides between still starting
 * and exited: a failed agent leaves its tab open (Rex keeps a tab whose program failed) with no child. */
export async function currentStatus(deps: Deps, agent: AgentRecord): Promise<AgentStatus> {
	const root = await readRoot(deps, agent.block);
	if (root === 'gone') return { state: 'exited' };
	const status = statusOf(root);
	if (status.state !== 'starting') return status;
	const proc = await deps.rex.json(['block', 'call', 'process', '-b', agent.block]).catch(() => null) as { child?: unknown; last_exit?: { exit_code?: number } | null } | null;
	if (proc && !proc.child && proc.last_exit) return { state: 'exited', message: `exit code ${proc.last_exit.exit_code ?? '?'}` };
	return status;
}

/** The end of the agent's screen, for an agent that exited before answering: its error is there. */
export async function screenTail(deps: Deps, agent: AgentRecord, lines = 15): Promise<string | null> {
	const out = await deps.rex.run(['capture', '-b', agent.block, '--trim']).catch(() => null);
	return out ? out.trimEnd().split(/\r?\n/).slice(-lines).join('\n') : null;
}

/** Waits until the agent settles (see isSettled), it exits, or `timeoutMs` passes. Follows Rex's events
 * for speed and re-reads the status every `pollMs`, so a change the stream missed is still seen. */
export type WaitOptions = {
	readonly until?: readonly AgentState[];
	readonly afterWorking?: boolean;
	readonly timeoutMs: number;
	/** Give up early when the agent has not been seen working by then. */
	readonly acceptMs?: number;
	/** A done or error counts as having worked when this says the transcript holds a new answer: a
	 * fast run can finish between two reads and leave no working state to see. Not a timestamp: Pi
	 * re-reports done with a fresh time when its session is renamed. */
	readonly answeredSince?: () => boolean;
};

export async function waitForAgent(deps: Deps, agent: AgentRecord, o: WaitOptions, signal?: AbortSignal): Promise<Settled & { seenWorking: boolean }> {
	const stop = new AbortController();
	const onAbort = () => stop.abort(signal?.reason);
	signal?.addEventListener('abort', onAbort, { once: true });
	let status: AgentStatus = { state: 'starting' };
	let seenWorking = false;
	let wake: () => void = () => {};
	const update = (next: AgentStatus) => {
		status = next;
		// Blocked counts as having worked: nothing prompts an agent that is already blocked (promptAgent
		// refuses, and a watch of a blocked agent settles at once), so a blocked state is always this run's.
		if (next.state === 'working' || next.state === 'blocked') seenWorking = true;
		if (!seenWorking && (next.state === 'done' || next.state === 'error' || next.state === 'idle') && o.answeredSince?.()) seenWorking = true;
		wake();
	};
	const onEvent = (e: RexBlockEvent) => {
		if (e.block !== agent.block) return;
		if (e.name === 'child_exited' || e.name === 'block_closed') update({ state: 'exited' });
		else if (e.name === 'program_status_changed' && e.recordId === '') update(statusOf(e.record));
	};
	try {
		await deps.rex.follow(agent.rexSession, onEvent, stop.signal);
		const deadline = Date.now() + o.timeoutMs;
		const acceptBy = o.acceptMs === undefined ? Infinity : Date.now() + o.acceptMs;
		update(await currentStatus(deps, agent));
		for (;;) {
			// Armed before the checks, so an event that lands between them still wakes this wait.
			const woke = new Promise<void>((resolve) => { wake = resolve; });
			if (isSettled(status, seenWorking, o)) return { status, timedOut: false, seenWorking };
			if (!seenWorking && Date.now() >= acceptBy) return { status, timedOut: true, seenWorking };
			const left = (seenWorking ? deadline : Math.min(deadline, acceptBy)) - Date.now();
			if (left <= 0) return { status, timedOut: true, seenWorking };
			await Promise.race([woke, deps.sleep(Math.min(deps.pollMs, left), stop.signal)]);
			if (signal?.aborted) throw signal.reason;
			// A woken wait already has the event's status; a timed-out sleep re-reads it.
			const polled = await currentStatus(deps, agent);
			if (polled.state !== status.state || polled.state === 'exited') update(polled);
		}
	} finally {
		wake = () => {};
		signal?.removeEventListener('abort', onAbort);
		stop.abort();
	}
}

// ── the list of agents ──────────────────────────────────────────────────────────────────────────

// A tab agent's record is named after its tab, as before floats existed; a float shares the caller's
// tab, so its record is named after its block.
const recordKey = (agent: Pick<AgentRecord, 'window' | 'block' | 'layer'>) => (agent.layer ? agent.block : agent.window);
const recordFile = (deps: Deps, key: string) => join(deps.store, `${key.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);

function saveRecord(deps: Deps, agent: AgentRecord) {
	mkdirSync(deps.store, { recursive: true });
	writeFileSync(recordFile(deps, recordKey(agent)), JSON.stringify(agent, null, '\t'));
}

// A closed agent keeps one record per name and Rex session under closed/, so resume can reopen it.
// A new agent of the same name replaces it.
const closedFile = (deps: Deps, session: string, name: string) => join(deps.store, 'closed', `${`${session}_${name}`.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);

/** Forgets a live agent whose tab or float is gone, keeping what resume needs. */
function retire(deps: Deps, agent: AgentRecord) {
	const closed: ClosedAgent = { name: agent.name, sessionId: agent.sessionId, rexSession: agent.rexSession, cwd: agent.cwd, startedAt: agent.startedAt,
		...(agent.closeWhenDone ? { closeWhenDone: true } : {}), ...(agent.model ? { model: agent.model } : {}), ...(agent.extraArgs?.length ? { extraArgs: agent.extraArgs } : {}),
		closedAt: new Date().toISOString() };
	mkdirSync(join(deps.store, 'closed'), { recursive: true });
	writeFileSync(closedFile(deps, agent.rexSession, agent.name), JSON.stringify(closed, null, '\t'));
	rmSync(recordFile(deps, recordKey(agent)), { force: true });
}

/** The closed agents of `session` that resume can reopen, oldest first. */
export function listClosed(deps: Deps, session: string): ClosedAgent[] {
	const dir = join(deps.store, 'closed');
	if (!existsSync(dir)) return [];
	return readdirSync(dir).filter((f) => f.endsWith('.json')).flatMap((f) => {
		try { return [JSON.parse(readFileSync(join(dir, f), 'utf8')) as ClosedAgent]; } catch { return []; }
	}).filter((c) => c.rexSession === session).sort((a, b) => a.closedAt.localeCompare(b.closedAt));
}

export function findClosed(deps: Deps, session: string, name: string): ClosedAgent | null {
	return listClosed(deps, session).find((c) => c.name === name) ?? null;
}

function loadRecords(deps: Deps): AgentRecord[] {
	if (!existsSync(deps.store)) return [];
	return readdirSync(deps.store).filter((f) => f.endsWith('.json')).flatMap((f) => {
		try { return [JSON.parse(readFileSync(join(deps.store, f), 'utf8')) as AgentRecord]; }
		catch { return []; /* a record being written by another Pi; it is read on the next call */ }
	});
}

type RexLayer = { layer_id: string; kind?: string; state?: string | null; blocks?: { block_id: string; label?: string | null }[] | null };
type RexWindow = { window_id: string; label?: string | null; focused_block_id?: string | null; layers?: RexLayer[] | null };

/** Pure: every block in the session's tabs, with the tab and layer it sits in. */
function blocksOf(windows: readonly RexWindow[]): Map<string, { window: string; layer: string; kind?: string }> {
	const blocks = new Map<string, { window: string; layer: string; kind?: string }>();
	for (const w of windows) for (const l of w.layers ?? []) for (const b of l.blocks ?? []) blocks.set(b.block_id, { window: w.window_id, layer: l.layer_id, kind: l.kind });
	return blocks;
}

/** The session's tabs. A session always holds at least the caller's own tab, so an answer with none is
 * a bad answer, never "every agent closed": it throws rather than let listAgents drop every record. */
async function sessionWindows(deps: Deps, session: string): Promise<RexWindow[]> {
	const out = await deps.rex.json(['session', 'inspect', session, '--json']) as { windows?: RexWindow[] } | null;
	if (!out?.windows?.length) throw new Error(`rex session inspect ${session} returned no tabs; try again`);
	return out.windows;
}

/** The caller's Rex session. Windows sets REX_BLOCK but not REX_SESSION, so ask Rex when it is missing. */
export async function callerSession(deps: Deps, env: NodeJS.ProcessEnv = process.env): Promise<string> {
	if (env.REX_SESSION) return env.REX_SESSION;
	const who = await deps.rex.json(['whoami', '--json']) as { session_id?: string } | null;
	if (!who?.session_id) throw new Error('Not inside a Rex session: rex whoami reports no session');
	return who.session_id;
}

/** Agents in `session`: tabs labelled agent:<name>, and floats whose block is still in its layer, that
 * have a record. Records of closed tabs and floats are removed. */
export async function listAgents(deps: Deps, session: string): Promise<AgentRecord[]> {
	return agentsIn(deps, session, await sessionWindows(deps, session));
}

function agentsIn(deps: Deps, session: string, windows: readonly RexWindow[]): AgentRecord[] {
	const live = new Map(windows.map((w) => [w.window_id, w]));
	const blocks = blocksOf(windows);
	const agents: AgentRecord[] = [];
	for (const record of loadRecords(deps)) {
		if (record.rexSession !== session) continue;
		if (record.layer) {
			if (blocks.get(record.block)?.layer === record.layer) agents.push(record);
			else retire(deps, record);
			continue;
		}
		const w = live.get(record.window);
		if (!w) { retire(deps, record); continue; }
		if (w.label === `${TAB_PREFIX}${record.name}`) agents.push(record);
	}
	return agents;
}

export async function findAgent(deps: Deps, session: string, name: string): Promise<AgentRecord> {
	const agent = (await listAgents(deps, session)).find((a) => a.name === name);
	if (agent) return agent;
	// A float whose program exits is removed by Rex with it, so an agent that failed at startup only shows
	// as closed (2026-12-07: audit-perm exited within seconds and its parent saw "No agent named").
	const closed = findClosed(deps, session, name);
	if (closed) {
		const lived = Math.round((Date.parse(closed.closedAt) - Date.parse(closed.startedAt)) / 1000);
		throw new Error(`${name} is closed: its tab or float was closed, or its program exited (${lived}s after it started${lived < 30 ? ', so it probably failed to start' : ''}). resume ${name} reopens it with its conversation, and a prompt if it never got one.`);
	}
	throw new Error(`No agent named ${name} in this Rex session. A renamed tab is no longer tracked.`);
}

// ── actions ─────────────────────────────────────────────────────────────────────────────────────

export type Outcome = {
	readonly agent: AgentRecord;
	readonly status: AgentStatus;
	readonly timedOut?: boolean;
	/** The agent's last answer, when it settled after working. */
	readonly answer?: string | null;
	readonly transcript?: string | null;
	/** Something the parent should know: a prompt not sent, an agent waiting on the user. */
	readonly note?: string;
	/** The agent was closed because it finished with closeWhenDone. */
	readonly closed?: boolean;
	/** closeWhenDone kept the agent open: it waits on the person in the Plannotator Inbox. */
	readonly keptForInbox?: InboxWait;
};

const ANSWER_LIMIT = 50_000;
export const answerCountOf = (deps: Deps, agent: Pick<AgentRecord, 'sessionId'>) => readAnswer(agent.sessionId, deps.transcriptRoot).count;

export function answerOf(deps: Deps, agent: Pick<AgentRecord, 'sessionId'>): { answer: string | null; transcript: string | null } {
	const { answer, transcript } = readAnswer(agent.sessionId, deps.transcriptRoot);
	if (answer && answer.length > ANSWER_LIMIT) return { answer: `[answer cut to its last ${ANSWER_LIMIT} characters; the full text is in ${transcript}]\n${answer.slice(-ANSWER_LIMIT)}`, transcript };
	return { answer, transcript };
}

function blockedNote(status: AgentStatus): string | undefined {
	if (status.state !== 'blocked') return undefined;
	return `The agent is waiting on the user${status.message ? `: ${status.message}` : ''}. Ask the user to answer it in the agent's tab; do not answer it for them.`;
}

/** An agent can report done a moment before its transcript has the answer (seen 2026-11-29 while two
 * agents ran), so the answer is read once the transcript holds more answers than before the prompt. */
async function settledOutcome(deps: Deps, agent: AgentRecord, s: Settled & { seenWorking: boolean }, answersBefore: number, signal?: AbortSignal): Promise<Outcome> {
	const withAnswer = s.seenWorking && (s.status.state === 'done' || s.status.state === 'idle' || s.status.state === 'exited');
	if (s.status.state === 'exited' && !s.seenWorking) {
		const tail = await screenTail(deps, agent);
		return { agent, status: s.status, timedOut: s.timedOut, note: `The agent exited before it answered.${tail ? ` The end of its tab:\n${tail}` : ''}` };
	}
	const note = blockedNote(s.status);
	if (!withAnswer) return { agent, status: s.status, timedOut: s.timedOut, ...(note ? { note } : {}) };
	for (let waited = 0; answerCountOf(deps, agent) <= answersBefore && waited < ANSWER_GRACE_MS; waited += 100) await deps.sleep(100, signal);
	const fresh = answerCountOf(deps, agent) > answersBefore;
	const outcome: Outcome = { agent, status: s.status, timedOut: s.timedOut, ...answerOf(deps, agent),
		...(fresh ? {} : { note: 'Its transcript has no new answer for this prompt (it may have been interrupted); the answer shown is the previous one.' }) };
	return fresh ? closeIfDone(deps, outcome, signal) : outcome;
}

/** With closeWhenDone, closes an agent that finished (done, or idle after working) with a new answer.
 * Its answer is already in the outcome, and resume reopens it. A close that fails leaves it open.
 *
 * An agent that asked the person something in the Plannotator Inbox stays open: the reply comes back only
 * to the Pi session that asked, and only while it runs. Its record then takes the answers it has now as
 * the start of its next run, so a watch reports the run the reply starts, not this one again. */
export async function closeIfDone(deps: Deps, o: Outcome, signal?: AbortSignal): Promise<Outcome> {
	if (!o.agent.closeWhenDone || (o.status.state !== 'done' && o.status.state !== 'idle')) return o;
	const waits = deps.inbox ? await deps.inbox(o.agent, signal).catch(() => null) : null;
	if (waitsOnPerson(waits)) {
		const agent: AgentRecord = { ...o.agent, answersAtPrompt: answerCountOf(deps, o.agent) };
		saveRecord(deps, agent);
		return { ...o, agent, keptForInbox: waits, note: [o.note, `Kept it open (closeWhenDone): it waits on the person, with ${describeWait(waits)}. The person's reply there wakes it; it closes once it finishes with nothing left to ask.`].filter(Boolean).join('\n') };
	}
	try { await closeAgent(deps, o.agent, signal); }
	catch (e) { return { ...o, note: [o.note, `closeWhenDone could not close it: ${e instanceof Error ? e.message : String(e)}`].filter(Boolean).join('\n') }; }
	return { ...o, closed: true, note: [o.note, `Closed it (closeWhenDone). resume ${o.agent.name} reopens it with its conversation.`].filter(Boolean).join('\n') };
}
const ANSWER_GRACE_MS = 5000;

const sanitizePaste = (text: string) => text.replace(/\r\n?/g, '\n').replace(/\x1b/g, '');

/** Sends a follow-up prompt: a bracketed paste, then Enter. Refuses while the agent works or waits on the user. */
export async function promptAgent(deps: Deps, agent: AgentRecord, text: string, o: { wait: boolean; timeoutMs: number; acceptMs?: number }, signal?: AbortSignal): Promise<Outcome> {
	const before = await currentStatus(deps, agent);
	if (before.state === 'working') throw new Error(`${agent.name} is still working; wait for it first.`);
	if (before.state === 'blocked') throw new Error(`${agent.name} is waiting on the user${before.message ? ` (${before.message})` : ''}; it cannot take a prompt until that is answered in its tab.`);
	if (before.state === 'exited') throw new Error(`${agent.name} has exited.`);
	const answers = answerCountOf(deps, agent);
	saveRecord(deps, { ...agent, answersAtPrompt: answers });
	// The wait starts before the prompt is sent, so it cannot miss the agent starting to work; if sending
	// fails, the wait (and its `rex events` process) is stopped here instead of running to its timeout.
	const stopWait = new AbortController();
	const waitSignal = signal ? AbortSignal.any([signal, stopWait.signal]) : stopWait.signal;
	const accepted = waitForAgent(deps, agent, { answeredSince: () => answerCountOf(deps, agent) > answers, afterWorking: true, timeoutMs: o.wait ? o.timeoutMs : (o.acceptMs ?? 10_000), acceptMs: o.acceptMs ?? 10_000, until: o.wait ? undefined : ['working', 'blocked', 'done', 'idle', 'error'] }, waitSignal);
	try {
		await deps.rex.run(['send', '-b', agent.block], `\x1b[200~${sanitizePaste(text)}\x1b[201~`, signal);
		await deps.sleep(300, signal); // a TUI that sees Enter inside the paste's burst can take it as a newline
		await deps.rex.run(['send', '-b', agent.block], '\r', signal);
	} catch (e) {
		stopWait.abort(e);
		await accepted.catch(() => { /* stopped by the failed send, which is the error to report */ });
		throw e;
	}
	const s = await accepted;
	if (!s.seenWorking && s.status.state !== 'exited') throw new Error(`${agent.name} did not start working within ${(o.acceptMs ?? 10_000) / 1000}s of the prompt (status: ${s.status.state}). Check its tab.`);
	return o.wait ? settledOutcome(deps, agent, s, answers, signal) : { agent, status: s.status };
}

export type StartOptions = {
	readonly name: string;
	readonly cwd: string;
	readonly prompt?: string;
	readonly model?: string;
	readonly extraArgs?: readonly string[];
	readonly wait: boolean;
	readonly timeoutMs: number;
	/** 'float': a minimized floating window in the caller's tab. 'tab': a background tab. Unset: a float
	 * when the caller's own tab is in the session, otherwise a tab. */
	readonly placement?: Placement;
	/** Called once the agent's tab or float exists, before any wait. */
	readonly onPlaced?: (agent: AgentRecord) => void;
	/** Close it once the parent sees it finish; resume reopens it. */
	readonly closeWhenDone?: boolean;
};

export type ResumeOptions = Pick<StartOptions, 'name' | 'prompt' | 'wait' | 'timeoutMs' | 'placement' | 'onPlaced'> & {
	/** Unset keeps what the agent was started with. */
	readonly closeWhenDone?: boolean;
};

/** Opens the agent in a background tab `agent:<name>`, or as a minimized float in the caller's tab, and
 * gives it the prompt if there is one. A closed agent of the same name can no longer be resumed. */
export async function startAgent(deps: Deps, session: string, o: StartOptions, signal?: AbortSignal): Promise<Outcome> {
	if (!AGENT_NAME.test(o.name)) throw new Error(`Agent names are lowercase letters, digits, - and _, starting with a letter, at most 32: ${o.name}`);
	const windows = await sessionWindows(deps, session);
	if (windows.some((w) => w.label === `${TAB_PREFIX}${o.name}`) || agentsIn(deps, session, windows).some((a) => a.name === o.name)) {
		throw new Error(`An agent named ${o.name} already exists in this Rex session; pick another name or close it.`);
	}
	rmSync(closedFile(deps, session, o.name), { force: true });
	return launchAgent(deps, session, windows, { ...o, sessionId: randomUUID(), answersBefore: 0 }, signal);
}

/** Reopens a closed agent with its Pi session, so it keeps its conversation: same folder, model and
 * arguments, as a float by default. Gives it the prompt if there is one. */
export async function resumeAgent(deps: Deps, session: string, o: ResumeOptions, signal?: AbortSignal): Promise<Outcome> {
	const windows = await sessionWindows(deps, session);
	if (agentsIn(deps, session, windows).some((a) => a.name === o.name)) throw new Error(`${o.name} is still open; send it a prompt instead.`);
	if (windows.some((w) => w.label === `${TAB_PREFIX}${o.name}`)) throw new Error(`A tab agent:${o.name} is open but not tracked; close or rename it first.`);
	const closed = findClosed(deps, session, o.name);
	if (!closed) throw new Error(`No closed agent named ${o.name} in this Rex session to resume.`);
	const outcome = await launchAgent(deps, session, windows, {
		name: o.name, cwd: closed.cwd, model: closed.model, extraArgs: closed.extraArgs, prompt: o.prompt, wait: o.wait, timeoutMs: o.timeoutMs,
		placement: o.placement, onPlaced: o.onPlaced, closeWhenDone: o.closeWhenDone ?? closed.closeWhenDone,
		sessionId: closed.sessionId, answersBefore: answerCountOf(deps, closed),
	}, signal);
	// Its live record replaces the closed one, unless closeWhenDone already closed it again (a newer one).
	const live = findClosed(deps, session, o.name);
	if (live && live.closedAt === closed.closedAt) rmSync(closedFile(deps, session, o.name), { force: true });
	return outcome;
}

async function launchAgent(deps: Deps, session: string, windows: readonly RexWindow[], o: StartOptions & { sessionId: string; answersBefore: number }, signal?: AbortSignal): Promise<Outcome> {
	const launch = deps.launcher();
	const byArgv = o.prompt !== undefined && promptFitsArgv(o.prompt, launch);
	const { sessionId, answersBefore } = o;
	const argv = agentArgv(launch, { name: o.name, sessionId, model: o.model, extraArgs: o.extraArgs, prompt: byArgv ? o.prompt : undefined });
	const placement = o.placement ?? (deps.callerBlock && blocksOf(windows).has(deps.callerBlock) ? 'float' : 'tab');
	const placed = placement === 'float'
		? await openFloat(deps, session, windows, o.name, o.cwd, argv, signal)
		: await openTab(deps, session, o.name, o.cwd, argv, signal);
	const agent: AgentRecord = { name: o.name, sessionId, ...placed, rexSession: session, cwd: o.cwd, startedAt: new Date().toISOString(), answersAtPrompt: answersBefore,
		...(o.closeWhenDone ? { closeWhenDone: true } : {}), ...(o.model ? { model: o.model } : {}), ...(o.extraArgs?.length ? { extraArgs: o.extraArgs } : {}) };
	saveRecord(deps, agent);
	o.onPlaced?.(agent);
	if (o.prompt === undefined) return { agent, status: await currentStatus(deps, agent) };
	if (byArgv) {
		if (!o.wait) return { agent, status: await currentStatus(deps, agent) };
		const answered = () => answerCountOf(deps, agent) > answersBefore; // any answer past the ones it had is this prompt's
		return settledOutcome(deps, agent, await waitForAgent(deps, agent, { answeredSince: answered, timeoutMs: o.timeoutMs }, signal), answersBefore, signal);
	}
	// The prompt goes in by paste once the agent's UI is up.
	const ready = await waitForAgent(deps, agent, { until: ['idle', 'done', 'blocked', 'error'], timeoutMs: 60_000 }, signal);
	if (ready.status.state !== 'idle' && ready.status.state !== 'done') {
		return { agent, status: ready.status, timedOut: ready.timedOut, note: `The prompt was not sent: the agent is ${ready.status.state}${ready.status.message ? ` (${ready.status.message})` : ''}. ${ready.status.state === 'blocked' ? 'Once the user answers it in the tab, send the prompt with the prompt action.' : ''}`.trim() };
	}
	return promptAgent(deps, agent, o.prompt, { wait: o.wait, timeoutMs: o.timeoutMs }, signal);
}

/** Waits in the background for the agent's current run to end: done or idle with a new answer, blocked on
 * the user, an error, or an exit. A done left over from an earlier prompt does not count: the run is the
 * one after the agent's last prompt (`answersAtPrompt`), so a run that finished before the watch began
 * settles at once, and one that has not started yet is waited for. */
export async function watchAgent(deps: Deps, agent: AgentRecord, o: { timeoutMs: number }, signal?: AbortSignal): Promise<Outcome> {
	const baseline = agent.answersAtPrompt ?? answerCountOf(deps, agent);
	const answered = () => answerCountOf(deps, agent) > baseline;
	const s = await waitForAgent(deps, agent, { afterWorking: true, answeredSince: answered, timeoutMs: o.timeoutMs }, signal);
	return settledOutcome(deps, agent, s, baseline, signal);
}

async function openTab(deps: Deps, session: string, name: string, cwd: string, argv: readonly string[], signal?: AbortSignal) {
	const created = await deps.rex.json(['window', 'new', `${TAB_PREFIX}${name}`, '-s', session, '-c', cwd, '--focus=false', '--json', '--', ...argv], signal) as { window_id?: string; block_ids?: string[] } | null;
	const window = created?.window_id;
	const block = created?.block_ids?.[0];
	if (!window || !block) throw new Error(`rex window new returned no window or block: ${JSON.stringify(created)}`);
	return { window, block };
}

/** A minimized floating window in the caller's tab. It starts labelled agent:<name>; Pi relabels it. */
async function openFloat(deps: Deps, session: string, windows: readonly RexWindow[], name: string, cwd: string, argv: readonly string[], signal?: AbortSignal) {
	const caller = deps.callerBlock ? blocksOf(windows).get(deps.callerBlock) : undefined;
	if (!caller) throw new Error('placement float needs this Pi\'s own Rex tab, and it was not found in the session; use placement tab.');
	const created = await deps.rex.json(['api', 'call', 'session.new_layer', JSON.stringify({
		session_id: session, window_id: caller.window, focus: false, bounds: FLOAT_BOUNDS,
		layout: { block: { flavor: 'com.superlogical.terminal.shell', label: `${TAB_PREFIX}${name}`, options: { command: argv, cwd } } },
	})], signal) as { layer_id?: string; block_ids?: string[] } | null;
	const layer = created?.layer_id;
	const block = created?.block_ids?.[0];
	if (!layer || !block) throw new Error(`session.new_layer returned no layer or block: ${JSON.stringify(created)}`);
	// Minimizing only hides it: a failure leaves the agent running in plain sight, so it is not fatal.
	await deps.rex.json(['api', 'call', 'session.set_layer_state', JSON.stringify({ session_id: session, layer_id: layer, state: 'minimized' })], signal).catch(() => {});
	return { window: caller.window, block, layer };
}

/** Pure: the float agents to minimize: still open (not minimized) and not the focused pane of their tab.
 * Rex never minimizes a float that loses focus (measured 2026-11-30); it stays open over the tab, or
 * goes behind a main pane that is itself a full-size float. */
export function floatsToMinimize(windows: readonly RexWindow[], agents: readonly AgentRecord[]): AgentRecord[] {
	const byWindow = new Map(windows.map((w) => [w.window_id, w]));
	return agents.filter((a) => {
		if (!a.layer) return false;
		const w = byWindow.get(a.window);
		const layer = w?.layers?.find((l) => l.layer_id === a.layer);
		return Boolean(w && layer && layer.state !== 'minimized' && w.focused_block_id !== a.block);
	});
}

/** Minimizes this session's float agents that lost focus. Returns how many float agents are left, so a
 * caller can stop watching once there are none. */
export async function minimizeUnfocusedFloats(deps: Deps, session: string, signal?: AbortSignal): Promise<{ minimized: string[]; floats: number }> {
	const windows = await sessionWindows(deps, session);
	const floats = agentsIn(deps, session, windows).filter((a) => a.layer);
	const minimized: string[] = [];
	for (const a of floatsToMinimize(windows, floats)) {
		await deps.rex.json(['api', 'call', 'session.set_layer_state', JSON.stringify({ session_id: session, layer_id: a.layer, state: 'minimized' })], signal)
			.then(() => minimized.push(a.name), () => { /* closed meanwhile; the next pass sees it gone */ });
	}
	return { minimized, floats: floats.length };
}

/** Interrupts the agent's current run, as Escape does in its tab. */
export async function interruptAgent(deps: Deps, agent: AgentRecord, signal?: AbortSignal): Promise<void> {
	if (agent.block === deps.callerBlock) throw new Error('Refusing to interrupt the pane this Pi runs in.');
	await deps.rex.run(['send-key', '-b', agent.block, 'escape'], undefined, signal);
}

/** Closes the agent's tab or float, ending the agent. Its transcript stays on disk, and resume reopens it. */
export async function closeAgent(deps: Deps, agent: AgentRecord, signal?: AbortSignal): Promise<void> {
	if (agent.block === deps.callerBlock) throw new Error('Refusing to close the pane this Pi runs in.');
	if (agent.layer) await deps.rex.json(['api', 'call', 'session.close_layer', JSON.stringify({ session_id: agent.rexSession, layer_id: agent.layer })], signal);
	else await deps.rex.run(['window', 'close', agent.window, '-s', agent.rexSession], undefined, signal);
	retire(deps, agent);
}
