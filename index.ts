// Pi extension: the rex_agent tool. Starts Pi subagents (only Pi) as floats in this Pi's Rex tab or in
// their own background tabs, so the user can watch each one live, and lets this Pi prompt them, wait on the status they
// report, and read their answers from their transcripts. Registers nothing outside Rex.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
	abortableSleep, answerCountOf, answerOf, callerSession, closeAgent, closeIfDone, currentStatus, findClosed, listClosed, resumeAgent, defaultStore, findAgent, interruptAgent,
	listAgents, machineLauncher, promptAgent, startAgent, waitForAgent, watchAgent, type AgentRecord, type AgentStatus, type Deps, type Outcome,
} from './src/agents.ts';
import { plannotatorInbox } from './src/inbox.ts';
import { rexCli } from './src/rex-cli.ts';
import { floatKeeper } from './src/float-keeper.ts';

// A plain string enum ({ type: 'string', enum }), which every provider accepts, unlike anyOf/const.
const StringEnum = <const T extends readonly string[]>(values: T, o: { description?: string } = {}) =>
	Type.Unsafe<T[number]>({ type: 'string', enum: [...values], ...o });

const STATES = ['working', 'blocked', 'done', 'idle', 'error', 'exited'] as const;
const DEFAULT_TIMEOUT_S = 30 * 60;
const DEFAULT_WATCH_S = 6 * 60 * 60;
/** A watch notice carries the start of the answer only, so a supervisor of many agents keeps a small
 * context; the result action reads the rest. */
const WATCH_ANSWER_LIMIT = 4000;
const WATCH_AGAIN = 'Watching it again: a notice comes when it settles after the person answers. You can end your turn now.';

const describeStatus = (s: AgentStatus) => `${s.state}${s.kind ? ` (${s.kind})` : ''}${s.message ? `: ${s.message}` : ''}`;
const describeAgent = (a: AgentRecord, s: AgentStatus) => `${a.name} ${a.layer ? 'float in this tab' : `tab agent:${a.name}`}: ${describeStatus(s)}`;

function formatOutcome(o: Outcome): string {
	const lines = [describeAgent(o.agent, o.status)];
	if (o.timedOut) lines.push('Timed out before the agent settled; it is still running. Call wait again or check its tab.');
	if (o.note) lines.push(o.note);
	if (o.answer !== undefined) lines.push(o.answer === null ? 'No answer in its transcript yet.' : `\nAnswer:\n${o.answer}`);
	return lines.join('\n');
}

/** The message a watch adds to this Pi's conversation when its agent settles; it starts a turn. */
export function watchNotice(o: Outcome): string {
	const cut = o.answer && o.answer.length > WATCH_ANSWER_LIMIT
		? { ...o, answer: `${o.answer.slice(0, WATCH_ANSWER_LIMIT)}\n[cut: the rest is in its transcript; read it with rex_agent result]` } : o;
	const head = o.timedOut
		? `rex_agent watch: ${o.agent.name} has not finished yet; the watch gave up waiting. Watch it again, or check its tab.`
		: `rex_agent watch: ${o.agent.name} has settled.`;
	return `${head} (An automatic notice from a watch you set, not a message from the user.)\n${formatOutcome(cut)}`;
}

export default function rexAgents(pi: ExtensionAPI): void {
	if (!process.env.REX_BLOCK) return; // only a Pi running inside Rex can open tabs next to itself
	registerRexAgent(pi, {
		rex: rexCli,
		store: defaultStore(),
		callerBlock: process.env.REX_BLOCK,
		launcher: machineLauncher,
		sleep: abortableSleep,
		pollMs: 2000,
		inbox: plannotatorInbox(),
	});
}

/** The rex_agent tool on any Rex (the selfchecks pass a fake one). */
export function registerRexAgent(pi: Pick<ExtensionAPI, 'on' | 'registerTool' | 'sendMessage'>, deps: Deps): void {
	let session: Promise<string> | null = null;
	const mySession = () => (session ??= callerSession(deps).catch((e) => { session = null; throw e; }));
	// One watch per agent, by its block (floats share the caller's tab); a new watch of the same agent replaces the old one.
	const watches = new Map<string, AbortController>();
	const stopWatch = (block: string) => { watches.get(block)?.abort(); watches.delete(block); };
	// Float agents are minimized whenever focus leaves them. Checked once on this Pi's first rex_agent call
	// (floats may be left from before a /reload), and after every float start.
	const keeper = floatKeeper(deps, mySession);
	let keeperChecked = false;
	pi.on('session_shutdown', () => { for (const c of watches.values()) c.abort(); watches.clear(); keeper.stop(); });
	const notify = (content: string, details: unknown) =>
		pi.sendMessage({ customType: 'rex-agent-watch', content, display: true, details }, { triggerTurn: true, deliverAs: 'followUp' });
	/** Watches the agent in the background; the notice starts a turn. An agent kept open for the Inbox is
	 * watched again, so the run the person's reply starts is reported too. */
	const armWatch = (a: AgentRecord, timeoutMs: number) => {
		stopWatch(a.block);
		const c = new AbortController();
		watches.set(a.block, c);
		// Not awaited: the tool returns now and the notice arrives as its own message later.
		void watchAgent(deps, a, { timeoutMs }, c.signal).then(
			(o) => {
				if (watches.get(a.block) !== c) return;
				watches.delete(a.block);
				if (o.keptForInbox && !o.timedOut) armWatch(o.agent, timeoutMs);
				notify(watchNotice(o.keptForInbox && !o.timedOut ? { ...o, note: `${o.note}\n${WATCH_AGAIN}` } : o), o);
			},
			(e) => { if (c.signal.aborted || watches.get(a.block) !== c) return; watches.delete(a.block); notify(`rex_agent watch: watching ${a.name} failed: ${e instanceof Error ? e.message : String(e)}`, {}); },
		);
	};
	/** An outcome whose agent was kept open for the Inbox gets a watch, whatever action returned it. */
	const followKept = (o: Outcome): Outcome => {
		if (!o.keptForInbox) return o;
		armWatch(o.agent, DEFAULT_WATCH_S * 1000);
		return { ...o, note: `${o.note}\n${WATCH_AGAIN}` };
	};

	pi.registerTool({
		name: 'rex_agent',
		label: 'Rex Agent',
		description:
			'Run Pi subagents as minimized floating windows in this tab (the default), or with placement tab in their own background Rex tabs (tab name agent:<name>), where the user can watch them live. ' +
			'start opens the tab and gives the first prompt; prompt sends a follow-up; wait waits for the agent to finish (done), stop (idle), or need the user (blocked); ' +
			'result reads its last answer from its transcript; list/get show status; interrupt presses Escape in its tab; close ends it; ' +
			'resume reopens a closed agent with its whole conversation (same folder, model and arguments), optionally with a prompt. ' +
			'start closes the agent once you see it finish with an answer (from start or prompt with wait, wait, or watch), unless closeWhenDone is false; resume brings it back with its conversation. ' +
			'start and prompt wait by default and include the answer when the agent finishes. ' +
			'watch returns at once and adds a message to this conversation (starting a turn) when the agent finishes, needs the user, or exits. Focus never moves.',
		promptSnippet: 'Start Pi subagents in visible Rex tabs, prompt them, wait for them, and read their answers',
		promptGuidelines: [
			'Use rex_agent only when the user asks for a subagent in Rex, a visible or separate agent tab, or a skill tells you to; it is not the default way to delegate.',
			'A blocked agent is waiting on the user (a question or permission prompt): tell the user to answer it in the agent\'s tab. Never answer it by sending keys yourself.',
			'A finished agent closes once you see its answer (closeWhenDone, the default), so it does not hold its folder open; send a follow-up with resume and a prompt. Pass closeWhenDone: false only when you will prompt it again right away. An agent that asked the person something in the Plannotator Inbox stays open instead, so their reply can wake it, and is watched again: do not close it yourself.',
			'Answers come from the agent\'s transcript. For long work, ask the agent to write its report to a file and read the file.',
			'To supervise several agents, start or prompt each with wait:false, then watch each, and end your turn: a notice wakes you as each one settles. Do not call wait in a loop.',
		],
		parameters: Type.Object({
			action: StringEnum(['start', 'prompt', 'wait', 'watch', 'result', 'list', 'get', 'interrupt', 'close', 'resume'] as const, { description: 'What to do' }),
			name: Type.Optional(Type.String({ pattern: '^[a-z][a-z0-9_-]{0,31}$', description: 'Agent name; its tab is agent:<name>. Required except for list.' })),
			prompt: Type.Optional(Type.String({ description: 'For start and resume (optional first prompt) and prompt (required)' })),
			cwd: Type.Optional(Type.String({ description: 'For start: working directory; defaults to this session\'s' })),
			model: Type.Optional(Type.String({ description: 'For start: passed as --model' })),
			placement: Type.Optional(StringEnum(['tab', 'float'] as const, { description: 'For start and resume: float (default) opens a minimized floating window in this tab, shown as a chip in its corner; tab opens a background tab agent:<name>. Without it, start opens a tab only when this Pi\'s own tab cannot be found.' })),
			closeWhenDone: Type.Optional(Type.Boolean({ description: 'For start and resume: close the agent once you see it finish with an answer (default true for start); resume reopens it. resume keeps the start setting unless given.' })),
			args: Type.Optional(Type.Array(Type.String(), { description: 'For start: extra command-line arguments for the agent' })),
			wait: Type.Optional(Type.Boolean({ description: 'For start and prompt: wait for the agent to settle (default true)' })),
			until: Type.Optional(Type.Array(StringEnum(STATES), { description: 'For wait: states that end the wait; default done, blocked, error, or idle after working' })),
			timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, description: `For start, prompt and wait: give up waiting after this long (default ${DEFAULT_TIMEOUT_S}); for watch, default ${DEFAULT_WATCH_S}` })),
		}),
		async execute(_id, params, signal, onUpdate, ctx) {
			const s = await mySession();
			if (!keeperChecked) { keeperChecked = true; keeper.ensure(); }
			const timeoutMs = (params.timeoutSeconds ?? (params.action === 'watch' ? DEFAULT_WATCH_S : DEFAULT_TIMEOUT_S)) * 1000;
			const wait = params.wait !== false;
			const named = async () => {
				if (!params.name) throw new Error(`'name' is required for ${params.action}`);
				return findAgent(deps, s, params.name);
			};
			const text = (t: string, details: unknown = {}) => ({ content: [{ type: 'text' as const, text: t }], details });
			switch (params.action) {
				case 'list': {
					const agents = await listAgents(deps, s);
					const live = new Set(agents.map((a) => a.name));
					const closed = listClosed(deps, s).filter((c) => !live.has(c.name));
					if (!agents.length && !closed.length) return text('No agents in this Rex session.');
					const rows = await Promise.all(agents.map(async (a) => describeAgent(a, await currentStatus(deps, a))));
					if (closed.length) rows.push(`Closed, can be resumed: ${closed.map((c) => c.name).join(', ')}`);
					return text(rows.join('\n'), { agents, closed });
				}
				case 'get': {
					const a = await named();
					return text(describeAgent(a, await currentStatus(deps, a)), { agent: a });
				}
				case 'start': {
					if (!params.name) throw new Error("'name' is required for start");
					if (params.prompt !== undefined && wait) onUpdate?.({ content: [{ type: 'text', text: `Started agent:${params.name}; waiting for it…` }], details: {} });
					const o = await startAgent(deps, s, { name: params.name, cwd: params.cwd ?? ctx.cwd, prompt: params.prompt, model: params.model, extraArgs: params.args, wait, timeoutMs, placement: params.placement,
						// Default on (2026-12-07): an opt-in was not used — six audit agents stayed open after
						// their watches reported them done, each holding the worktree it ran in.
						closeWhenDone: params.closeWhenDone ?? true, onPlaced: (a) => { if (a.layer) keeper.ensure(); } }, signal);
					return text(formatOutcome(followKept(o)), o);
				}
				case 'resume': {
					if (!params.name) throw new Error("'name' is required for resume");
					if (params.prompt !== undefined && wait) onUpdate?.({ content: [{ type: 'text', text: `Resumed ${params.name}; waiting for it…` }], details: {} });
					const o = await resumeAgent(deps, s, { name: params.name, prompt: params.prompt, wait, timeoutMs, placement: params.placement,
						closeWhenDone: params.closeWhenDone, onPlaced: (a) => { if (a.layer) keeper.ensure(); } }, signal);
					return text(formatOutcome(followKept(o)), o);
				}
				case 'prompt': {
					if (!params.prompt) throw new Error("'prompt' is required for prompt");
					const a = await named();
					if (wait) onUpdate?.({ content: [{ type: 'text', text: `Prompted ${a.name}; waiting for it…` }], details: {} });
					const o = await promptAgent(deps, a, params.prompt, { wait, timeoutMs }, signal);
					return text(formatOutcome(followKept(o)), o);
				}
				case 'wait': {
					const a = await named();
					onUpdate?.({ content: [{ type: 'text', text: `Waiting for ${a.name}…` }], details: {} });
					const r = await waitForAgent(deps, a, { until: params.until, timeoutMs }, signal);
					const done = r.status.state === 'done' || r.status.state === 'idle' || r.status.state === 'exited';
					const settled: Outcome = { agent: a, status: r.status, timedOut: r.timedOut, ...(done ? answerOf(deps, a) : {}),
						...(r.status.state === 'blocked' ? { note: 'The agent is waiting on the user. Ask the user to answer it in the agent\'s tab.' } : {}) };
					// It finished this run when its transcript holds an answer past the ones it had at its last prompt.
					const answered = answerCountOf(deps, a) > (a.answersAtPrompt ?? Infinity);
					const o = answered && !r.timedOut ? await closeIfDone(deps, settled, signal) : settled;
					return text(formatOutcome(followKept(o)), o);
				}
				case 'watch': {
					const a = await named();
					armWatch(a, timeoutMs);
					return text(`Watching ${a.name}. A notice will start a new turn when it finishes, needs the user, or exits (within ${Math.round(timeoutMs / 60000)} min). You can end your turn now.`);
				}
				case 'result': {
					if (!params.name) throw new Error("'name' is required for result");
					const live = (await listAgents(deps, s)).find((x) => x.name === params.name);
					const gone = live ? null : findClosed(deps, s, params.name);
					if (gone) {
						const r = answerOf(deps, gone);
						return text([`${gone.name} is closed; resume reopens it.`, r.answer === null ? 'No answer in its transcript.' : `\nAnswer:\n${r.answer}`].join('\n'), r);
					}
					const a = await named();
					const r = answerOf(deps, a);
					return text(formatOutcome({ agent: a, status: await currentStatus(deps, a), ...r }), r);
				}
				case 'interrupt': {
					const a = await named();
					await interruptAgent(deps, a, signal);
					return text(`Pressed Escape in agent:${a.name}.`);
				}
				case 'close': {
					const a = await named();
					stopWatch(a.block);
					await closeAgent(deps, a, signal);
					return text(`Closed agent:${a.name}. Its transcript stays on disk; resume reopens it.`);
				}
				default:
					throw new Error(`Unknown action: ${String(params.action)}`);
			}
		},
	});
}
