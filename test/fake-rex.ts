// A fake Rex for the selfchecks: windows, one block each, a root status record per block, and an event
// stream. Agents are scripted: `onCreate` runs when a tab opens, `onEnter` when Enter is sent to it.
import type { RexBlockEvent, RexPort, StatusRecord } from '../src/rex-cli.ts';

/** `exit` ends the tab; `fail` ends only its program, leaving the tab open with `screen` on it, as Rex
 * does for a program that fails. `quiet` sends no event for it. */
export type Step = { readonly after: number; readonly record?: Partial<StatusRecord> | null; readonly exit?: boolean; readonly fail?: { code: number; screen: string; quiet?: boolean }; readonly run?: () => void };
export type Script = (block: string, argv: readonly string[]) => readonly Step[];

export class FakeRex implements RexPort {
	/** Starts with the caller's own tab: a real session always has it. */
	readonly windows = new Map<string, { label: string; block: string; argv: string[]; cwd: string }>([['window:caller', { label: 'pi', block: 'block:caller', argv: ['pi'], cwd: 'C:/work/app' }]]);
	/** Floating layers: one block each, in a tab, created through session.new_layer. */
	readonly floats = new Map<string, { window: string; block: string; label: string; argv: string[]; cwd: string; state: 'normal' | 'minimized'; focus: unknown }>();
	/** The focused block per tab, when it isn't the tab's own block. */
	readonly focused = new Map<string, string>();
	readonly status = new Map<string, StatusRecord | null>();
	readonly calls: string[][] = [];
	readonly sends: { block: string; input: string }[] = [];
	readonly keys: { block: string; keys: string[] }[] = [];
	readonly exits = new Map<string, number>();
	readonly screens = new Map<string, string>();
	private readonly listeners = new Set<(e: RexBlockEvent) => void>();
	private n = 0;
	/** When true, status changes are not sent as events, so only polling sees them. */
	dropEvents = false;
	/** When true, `session inspect` answers with no tabs at all. */
	inspectEmpty = false;
	/** When set, `rex send` fails with this message. */
	failSend: string | null = null;
	onCreate: Script = () => [];
	onEnter: Script = () => [];

	readonly session = 'session:test';

	report(block: string, record: Partial<StatusRecord> | null, app = 'pi') {
		const full = record === null ? null : { id: null, app, updated_at: new Date().toISOString(), ...record, state: record.state ?? 'idle' } as StatusRecord;
		this.status.set(block, full);
		if (!this.dropEvents) this.emit({ block, name: 'program_status_changed', recordId: '', record: full });
	}
	/** What a click in the Rex app does: focus a block in its tab, which Rex announces as a view change. */
	focus(window: string, block: string) { this.focused.set(window, block); this.emit({ block: '', name: 'session_view_changed' }); }
	emit(e: RexBlockEvent) { for (const l of [...this.listeners]) l(e); }

	private play(block: string, steps: readonly Step[], app: string) {
		for (const s of steps) setTimeout(() => {
			if (!this.status.has(block)) return; // closed meanwhile
			s.run?.();
			if (s.exit) { this.status.delete(block); this.emit({ block, name: 'child_exited' }); return; }
			if (s.fail) {
				this.status.set(block, null); this.exits.set(block, s.fail.code); this.screens.set(block, s.fail.screen);
				if (!s.fail.quiet) this.emit({ block, name: 'child_exited' });
				return;
			}
			if (s.record !== undefined) this.report(block, s.record, app);
		}, s.after);
	}
	private appOf(_argv: readonly string[]) { return 'pi'; }

	async json(args: readonly string[]): Promise<unknown> {
		this.calls.push([...args]);
		const [a, b, c] = args;
		if (a === 'whoami') return { session_id: this.session };
		if (a === 'session' && b === 'inspect') {
			if (this.inspectEmpty) return { windows: [] };
			return { windows: [...this.windows].map(([id, w]) => ({
				window_id: id, label: w.label, focused_block_id: this.focused.get(id) ?? w.block,
				layers: [
					{ layer_id: `layer:tiled-${id}`, kind: 'tiled', blocks: [{ block_id: w.block, label: null }] },
					...[...this.floats].filter(([, f]) => f.window === id).map(([lid, f]) => ({ layer_id: lid, kind: 'floating', state: f.state === 'minimized' ? 'minimized' : null, blocks: [{ block_id: f.block, label: f.label }] })),
				],
			})) };
		}
		if (a === 'api' && b === 'call') {
			const req = JSON.parse(args[3]) as Record<string, any>;
			if (c === 'session.new_layer') {
				if (!this.windows.has(req.window_id)) throw new Error(`window ${req.window_id} not found`);
				const block = `block:f${++this.n}`;
				const layer = `layer:f${this.n}`;
				const spec = req.layout.block;
				this.floats.set(layer, { window: req.window_id, block, label: spec.label, argv: [...spec.options.command], cwd: spec.options.cwd, state: 'normal', focus: req.focus });
				this.status.set(block, null);
				this.play(block, this.onCreate(block, spec.options.command), 'pi');
				return { layer_id: layer, block_ids: [block], revision: this.n };
			}
			if (c === 'session.set_layer_state') {
				const f = this.floats.get(req.layer_id);
				if (!f) throw new Error('layer not found');
				f.state = req.state;
				if (req.focus) this.focused.set(f.window, f.block);
				this.emit({ block: '', name: 'session_view_changed' });
				return { revision: 1 };
			}
			if (c === 'session.close_layer') {
				const f = this.floats.get(req.layer_id);
				if (!f) throw new Error('layer not found');
				this.floats.delete(req.layer_id);
				this.status.delete(f.block);
				this.emit({ block: f.block, name: 'block_closed' });
				return { revision: 1 };
			}
		}
		if (a === 'window' && b === 'new') {
			const id = `window:${++this.n}`;
			const block = `block:${this.n}`;
			const argv = args.slice(args.indexOf('--') + 1);
			const cwd = args[args.indexOf('-c') + 1];
			this.windows.set(id, { label: c, block, argv: [...argv], cwd });
			this.status.set(block, null);
			this.play(block, this.onCreate(block, argv), this.appOf(argv));
			return { window_id: id, block_ids: [block] };
		}
		if (a === 'block' && b === 'call' && c === 'process') {
			const block = args[args.indexOf('-b') + 1];
			if (this.exits.has(block)) return { last_exit: { exit_code: this.exits.get(block), error: 'exit status' } };
			return { last_exit: null, child: { pid: 1, name: 'node.exe' } };
		}
		if (a === 'block' && b === 'call' && c === 'program_status') {
			const block = args[args.indexOf('-b') + 1];
			if (!this.status.has(block)) throw new Error(`rex block call failed (1): block ${block} not found`);
			const root = this.status.get(block);
			// wf's round badge rides along as a child record; it must never count as the agent's state.
			return { records: [...(root ? [root] : []), { id: 'wf', state: 'blocked', kind: 'permission', app: 'wf' }] };
		}
		throw new Error(`fake rex: unexpected json call ${args.join(' ')}`);
	}

	async run(args: readonly string[], input?: string): Promise<string> {
		this.calls.push([...args]);
		const block = args[args.indexOf('-b') + 1];
		if (args[0] === 'capture') return this.screens.get(block) ?? '';
		if (args[0] === 'send' && this.failSend) throw new Error(this.failSend);
		if (args[0] === 'send') {
			this.sends.push({ block, input: input ?? '' });
			if (input === '\r') {
				const w = [...this.windows.values(), ...this.floats.values()].find((x) => x.block === block);
				this.play(block, this.onEnter(block, w?.argv ?? []), this.appOf(w?.argv ?? []));
			}
			return '';
		}
		if (args[0] === 'send-key') { this.keys.push({ block, keys: args.slice(3) }); return ''; }
		if (args[0] === 'window' && args[1] === 'close') {
			const w = this.windows.get(args[2]);
			if (!w) throw new Error('window not found');
			this.windows.delete(args[2]);
			this.status.delete(w.block);
			this.emit({ block: w.block, name: 'block_closed' });
			return '';
		}
		throw new Error(`fake rex: unexpected run call ${args.join(' ')}`);
	}

	async follow(_session: string, onEvent: (e: RexBlockEvent) => void, signal: AbortSignal): Promise<void> {
		this.listeners.add(onEvent);
		signal.addEventListener('abort', () => this.listeners.delete(onEvent), { once: true });
	}
	get following() { return this.listeners.size; }
}
