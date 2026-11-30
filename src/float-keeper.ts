// Keeps this Pi's floating agents minimized while they are not in use. Rex leaves a float open when focus
// leaves it, so clicking back into the conversation would leave the agent covering it (or hidden behind
// a main pane that is itself a float). The keeper follows the session's view changes (every focus change
// is one) and minimizes each float agent that is open but not focused. It runs only while float agents
// exist: started when one is opened, stopped when none are left or Pi exits.
import { minimizeUnfocusedFloats, type Deps } from './agents.ts';

export type FloatKeeper = {
	/** Starts following the session if it isn't already, and runs one pass now. */
	ensure(): void;
	stop(): void;
	/** Resolves once no pass is running or waiting: for the selfchecks. */
	settled(): Promise<void>;
};

export function floatKeeper(deps: Deps, session: () => Promise<string>, o: { debounceMs?: number; onError?: (e: unknown) => void } = {}): FloatKeeper {
	const debounceMs = o.debounceMs ?? 0;
	let following: AbortController | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let running: Promise<void> | null = null;
	let again = false;

	const stop = () => {
		following?.abort();
		following = null;
		if (timer) clearTimeout(timer);
		timer = null;
	};
	const pass = () => {
		if (running) { again = true; return; } // a view change during a pass gets one more pass after it
		running = (async () => {
			try {
				const { floats } = await minimizeUnfocusedFloats(deps, await session(), following?.signal);
				if (floats === 0) stop();
			} catch (e) {
				if (!following?.signal.aborted) o.onError?.(e);
			} finally {
				running = null;
				if (again && following) { again = false; schedule(); }
			}
		})();
	};
	// A pass runs as soon as the view changes. Rex restores a float and focuses it in one change, so no
	// burst needs waiting out (a 150 ms wait here only delayed every minimize, 2026-11-30); events during a
	// pass get one more pass after it.
	const schedule = () => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => { timer = null; pass(); }, debounceMs);
	};

	return {
		ensure() {
			if (!following) {
				const c = new AbortController();
				following = c;
				void session().then((s) => deps.rex.follow(s, (e) => { if (e.name === 'session_view_changed') schedule(); }, c.signal))
					.catch((e) => { if (following === c) { following = null; o.onError?.(e); } });
			}
			schedule();
		},
		stop,
		async settled() {
			while (timer || running) {
				if (running) await running;
				else await new Promise((r) => setTimeout(r, debounceMs));
			}
		},
	};
}
