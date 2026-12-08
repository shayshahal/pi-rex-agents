// What an agent still waits on in the Plannotator Inbox: questions and action items it asked the person
// that are not answered yet. closeWhenDone keeps such an agent open, because the person's reply comes back
// only to the Pi session that asked, and only while it runs (2026-12-08: two round agents asked in the
// Inbox, closeWhenDone closed them at the end of that turn, and Shay's answers reached no one).
//
// Read through Plannotator's scripting command, `plannotator inbox call --session <id> read_thread`, which
// lists the threads that session sent in, each with its open questions, picked-but-unsent answers and
// open action items. No Plannotator, no Inbox, or any error reads as "unknown" (null): the caller then
// closes as before.
import { execFile } from 'node:child_process';
import { resolveOnPath } from './agents.ts';

export type InboxWait = {
	/** Questions still waiting on the person: open, or picked and not sent yet. */
	readonly questions: number;
	/** Action items (`:::action`) still open. */
	readonly actions: number;
	/** Threads holding them. */
	readonly threads: number;
};

/** How the agent layer asks; null when it cannot tell. */
export type InboxPort = (agent: { readonly sessionId: string; readonly cwd: string }, signal?: AbortSignal) => Promise<InboxWait | null>;

type ThreadRow = { questions?: { open?: number; picked?: number; actions?: number } | null };

/** Pure: what the rows of `read_thread` (the thread list) say the session waits on. */
export function waitOf(result: unknown): InboxWait | null {
	const threads = (result as { threads?: unknown } | null)?.threads;
	if (!Array.isArray(threads)) return null;
	let questions = 0, actions = 0, holding = 0;
	for (const t of threads as ThreadRow[]) {
		const q = (t.questions?.open ?? 0) + (t.questions?.picked ?? 0);
		const a = t.questions?.actions ?? 0;
		questions += q; actions += a;
		if (q + a > 0) holding++;
	}
	return { questions, actions, threads: holding };
}

/** Pure: whether anything still waits on the person. */
export const waitsOnPerson = (w: InboxWait | null | undefined): w is InboxWait => Boolean(w && w.questions + w.actions > 0);

/** Pure: one line for the parent. */
export function describeWait(w: InboxWait): string {
	const parts = [w.questions ? `${w.questions} question${w.questions === 1 ? '' : 's'}` : '', w.actions ? `${w.actions} action item${w.actions === 1 ? '' : 's'}` : ''].filter(Boolean);
	return `${parts.join(' and ')} in ${w.threads} Plannotator Inbox thread${w.threads === 1 ? '' : 's'}`;
}

// The variables a shell uses to name its own agent session. `inbox call --session` refuses when the shell
// names another one (session_mismatch), and this runs in the parent's shell, so they are left out.
const SESSION_VARS = ['PI_SESSION_ID', 'PI_SESSION_FILE', 'PLANNOTATOR_SESSION_PROJECT', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'DSH_PLANNOTATOR_SESSION_ID', 'T3CODE_THREAD_ID'];

/** The Inbox as Plannotator's CLI on PATH reports it. `command` and `commandArgs` replace the CLI (the
 * selfcheck runs a fake one through node). */
export function plannotatorInbox(o: { command?: string; commandArgs?: readonly string[]; timeoutMs?: number } = {}): InboxPort {
	return (agent, signal) => new Promise((resolve) => {
		const command = o.command ?? resolveOnPath('plannotator') ?? 'plannotator';
		const env = { ...process.env };
		for (const v of SESSION_VARS) delete env[v];
		const args = [...(o.commandArgs ?? []), 'inbox', 'call', '--session', agent.sessionId, 'read_thread', JSON.stringify({ project_path: agent.cwd, limit: 100 })];
		execFile(command, args, { env, timeout: o.timeoutMs ?? 10_000, windowsHide: true, ...(signal ? { signal } : {}) }, (error, stdout) => {
			if (error) return resolve(null);
			try { resolve(waitOf(JSON.parse(stdout))); } catch { resolve(null); }
		});
	});
}
