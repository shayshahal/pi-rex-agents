// Pi extension: the rex_agent tool. Starts Pi and Claude Code subagents in their own background Rex
// tabs, so the user can watch each one live, and lets this Pi prompt them, wait on the status they
// report, and read their answers from their transcripts. Registers nothing outside Rex.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
	AGENT_KINDS, abortableSleep, answerOf, callerSession, closeAgent, currentStatus, defaultStore, findAgent, interruptAgent,
	listAgents, machineLauncher, promptAgent, startAgent, waitForAgent, type AgentRecord, type AgentStatus, type Deps, type Outcome,
} from './src/agents.ts';
import { rexCli } from './src/rex-cli.ts';

// A plain string enum ({ type: 'string', enum }), which every provider accepts, unlike anyOf/const.
const StringEnum = <const T extends readonly string[]>(values: T, o: { description?: string } = {}) =>
	Type.Unsafe<T[number]>({ type: 'string', enum: [...values], ...o });

const STATES = ['working', 'blocked', 'done', 'idle', 'error', 'exited'] as const;
const DEFAULT_TIMEOUT_S = 30 * 60;

const describeStatus = (s: AgentStatus) => `${s.state}${s.kind ? ` (${s.kind})` : ''}${s.message ? `: ${s.message}` : ''}`;
const describeAgent = (a: AgentRecord, s: AgentStatus) => `${a.name} [${a.kind}] tab agent:${a.name}: ${describeStatus(s)}`;

function formatOutcome(o: Outcome): string {
	const lines = [describeAgent(o.agent, o.status)];
	if (o.timedOut) lines.push('Timed out before the agent settled; it is still running. Call wait again or check its tab.');
	if (o.note) lines.push(o.note);
	if (o.answer !== undefined) lines.push(o.answer === null ? 'No answer in its transcript yet.' : `\nAnswer:\n${o.answer}`);
	return lines.join('\n');
}

export default function rexAgents(pi: ExtensionAPI): void {
	if (!process.env.REX_BLOCK) return; // only a Pi running inside Rex can open tabs next to itself
	const deps: Deps = {
		rex: rexCli,
		store: defaultStore(),
		callerBlock: process.env.REX_BLOCK,
		launcher: machineLauncher,
		sleep: abortableSleep,
		pollMs: 2000,
	};
	let session: Promise<string> | null = null;
	const mySession = () => (session ??= callerSession(deps).catch((e) => { session = null; throw e; }));

	pi.registerTool({
		name: 'rex_agent',
		label: 'Rex Agent',
		description:
			'Run Pi or Claude Code subagents in their own background Rex tabs (tab name agent:<name>), where the user can watch them live. ' +
			'start opens the tab and gives the first prompt; prompt sends a follow-up; wait waits for the agent to finish (done), stop (idle), or need the user (blocked); ' +
			'result reads its last answer from its transcript; list/get show status; interrupt presses Escape in its tab; close ends it. ' +
			'start and prompt wait by default and include the answer when the agent finishes. Focus never moves.',
		promptSnippet: 'Start Pi or Claude Code subagents in visible Rex tabs, prompt them, wait for them, and read their answers',
		promptGuidelines: [
			'Use rex_agent only when the user asks for a subagent in Rex, a visible or separate agent tab, or a skill tells you to; it is not the default way to delegate.',
			'A blocked agent is waiting on the user (a folder-trust or permission prompt): tell the user to answer it in the agent\'s tab. Never answer it by sending keys yourself.',
			'Answers come from the agent\'s transcript. For long work, ask the agent to write its report to a file and read the file.',
		],
		parameters: Type.Object({
			action: StringEnum(['start', 'prompt', 'wait', 'result', 'list', 'get', 'interrupt', 'close'] as const, { description: 'What to do' }),
			name: Type.Optional(Type.String({ pattern: '^[a-z][a-z0-9_-]{0,31}$', description: 'Agent name; its tab is agent:<name>. Required except for list.' })),
			kind: Type.Optional(StringEnum(AGENT_KINDS, { description: 'For start: pi (default) or claude' })),
			prompt: Type.Optional(Type.String({ description: 'For start (optional first prompt) and prompt (required)' })),
			cwd: Type.Optional(Type.String({ description: 'For start: working directory; defaults to this session\'s' })),
			model: Type.Optional(Type.String({ description: 'For start: passed as --model' })),
			args: Type.Optional(Type.Array(Type.String(), { description: 'For start: extra command-line arguments for the agent' })),
			wait: Type.Optional(Type.Boolean({ description: 'For start and prompt: wait for the agent to settle (default true)' })),
			until: Type.Optional(Type.Array(StringEnum(STATES), { description: 'For wait: states that end the wait; default done, blocked, error, or idle after working' })),
			timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, description: `For start, prompt and wait: give up waiting after this long (default ${DEFAULT_TIMEOUT_S})` })),
		}),
		async execute(_id, params, signal, onUpdate, ctx) {
			const s = await mySession();
			const timeoutMs = (params.timeoutSeconds ?? DEFAULT_TIMEOUT_S) * 1000;
			const wait = params.wait !== false;
			const named = async () => {
				if (!params.name) throw new Error(`'name' is required for ${params.action}`);
				return findAgent(deps, s, params.name);
			};
			const text = (t: string, details: unknown = {}) => ({ content: [{ type: 'text' as const, text: t }], details });
			switch (params.action) {
				case 'list': {
					const agents = await listAgents(deps, s);
					if (!agents.length) return text('No agents in this Rex session.');
					const rows = await Promise.all(agents.map(async (a) => describeAgent(a, await currentStatus(deps, a))));
					return text(rows.join('\n'), { agents });
				}
				case 'get': {
					const a = await named();
					return text(describeAgent(a, await currentStatus(deps, a)), { agent: a });
				}
				case 'start': {
					if (!params.name) throw new Error("'name' is required for start");
					if (params.prompt !== undefined && wait) onUpdate?.({ content: [{ type: 'text', text: `Started agent:${params.name}; waiting for it…` }], details: {} });
					const o = await startAgent(deps, s, { kind: params.kind ?? 'pi', name: params.name, cwd: params.cwd ?? ctx.cwd, prompt: params.prompt, model: params.model, extraArgs: params.args, wait, timeoutMs }, signal);
					return text(formatOutcome(o), o);
				}
				case 'prompt': {
					if (!params.prompt) throw new Error("'prompt' is required for prompt");
					const a = await named();
					if (wait) onUpdate?.({ content: [{ type: 'text', text: `Prompted ${a.name}; waiting for it…` }], details: {} });
					const o = await promptAgent(deps, a, params.prompt, { wait, timeoutMs }, signal);
					return text(formatOutcome(o), o);
				}
				case 'wait': {
					const a = await named();
					onUpdate?.({ content: [{ type: 'text', text: `Waiting for ${a.name}…` }], details: {} });
					const r = await waitForAgent(deps, a, { until: params.until, timeoutMs }, signal);
					const done = r.status.state === 'done' || r.status.state === 'idle' || r.status.state === 'exited';
					return text(formatOutcome({ agent: a, status: r.status, timedOut: r.timedOut, ...(done ? answerOf(deps, a) : {}),
						...(r.status.state === 'blocked' ? { note: 'The agent is waiting on the user. Ask the user to answer it in the agent\'s tab.' } : {}) }), r);
				}
				case 'result': {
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
					await closeAgent(deps, a, signal);
					return text(`Closed agent:${a.name}. Its transcript stays on disk.`);
				}
				default:
					throw new Error(`Unknown action: ${String(params.action)}`);
			}
		},
	});
}
