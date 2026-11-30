// The Rex CLI as a port. Everything this package does to Rex goes through `RexPort`, so the agent
// logic runs against a fake Rex in the selfchecks and against the real `rex` here. The CLI, not the
// rex-sdk, because the CLI is what Rex ships and documents for agents, and it needs no dependency.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

/** One `rex events --json` line, reduced to what the agent layer reads. */
export type RexBlockEvent = {
	/** The block it came from; '' for `session_view_changed`, which is about the whole session. */
	readonly block: string;
	/** `program_status_changed`, `child_exited`, `block_closed`, or `session_view_changed` (any layout or
	 * focus change, measured 2026-11-30: focusing a pane sends one). */
	readonly name: string;
	/** For `program_status_changed`: the record id ('' is the root record) and the record. */
	readonly recordId?: string;
	readonly record?: StatusRecord | null;
};

/** A Program Status record (OSC 7501) as Rex reports it. */
export type StatusRecord = {
	readonly id?: string | null;
	readonly state: string;
	readonly kind?: string | null;
	readonly app?: string | null;
	readonly msg?: string | null;
	readonly updated_at?: string | null;
};

export type RexPort = {
	/** Runs `rex <args>` and parses its JSON output. Rejects with Rex's own error text. */
	json(args: readonly string[], signal?: AbortSignal): Promise<unknown>;
	/** Runs `rex <args>` with `input` on stdin (for `rex send`) and returns its output as text. */
	run(args: readonly string[], input?: string, signal?: AbortSignal): Promise<string>;
	/** Follows one Rex session's block events (and its view changes) until `signal` aborts. Resolves once `rex events` has started,
	 * which can be before Rex delivers to it: callers re-read the status too. */
	follow(session: string, onEvent: (event: RexBlockEvent) => void, signal: AbortSignal): Promise<void>;
};

const REX = process.env.PI_REX_AGENTS_REX ?? 'rex';

function exec(args: readonly string[], input: string | undefined, signal: AbortSignal | undefined): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(REX, [...args], { shell: false, windowsHide: true, signal, stdio: ['pipe', 'pipe', 'pipe'] });
		let out = '';
		let err = '';
		child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
		child.stderr.setEncoding('utf8').on('data', (d: string) => { err += d; });
		child.on('error', reject);
		child.on('close', (code) => code === 0 ? resolve(out) : reject(new Error(`rex ${args.slice(0, 3).join(' ')} failed (${code}): ${err.trim() || out.trim()}`)));
		child.stdin.end(input ?? '');
	});
}

/** Pure: one `rex events --json` line → the block event it carries, or null for anything else. */
export function parseRexEventLine(line: string): RexBlockEvent | null {
	let raw: unknown;
	try { raw = JSON.parse(line); } catch { return null; /* a partial or non-JSON line carries no event */ }
	const event = (raw as { type?: string; payload?: { event?: { type?: string; payload?: Record<string, unknown> } } })?.payload?.event;
	if ((raw as { type?: string })?.type !== 'session_event' || !event?.payload) return null;
	const p = event.payload;
	if (event.type === 'session_view_changed') return { block: '', name: 'session_view_changed' };
	const block = typeof p.block_id === 'string' ? p.block_id : null;
	if (!block) return null;
	if (event.type === 'block_closed') return { block, name: 'block_closed' };
	if (event.type !== 'block_event' || typeof p.name !== 'string') return null;
	if (p.name === 'program_status_changed') {
		const body = p.payload as { id?: string; record?: StatusRecord | null } | undefined;
		return { block, name: p.name, recordId: body?.id ?? '', record: body?.record ?? null };
	}
	return p.name === 'child_exited' ? { block, name: p.name } : null;
}

export const rexCli: RexPort = {
	async json(args, signal) {
		const out = await exec([...args], undefined, signal);
		return out.trim() ? JSON.parse(out) : null;
	},
	run(args, input, signal) {
		return exec([...args], input, signal);
	},
	follow(session, onEvent, signal) {
		return new Promise((resolve, reject) => {
			const child = spawn(REX, ['events', '-s', session, '--json'], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
			signal.addEventListener('abort', () => child.kill(), { once: true });
			child.on('error', reject);
			child.on('spawn', () => resolve());
			createInterface({ input: child.stdout }).on('line', (line) => {
				const event = parseRexEventLine(line);
				if (event) onEvent(event);
			});
		});
	},
};
